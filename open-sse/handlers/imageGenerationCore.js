import { createErrorResult, parseUpstreamError, formatProviderError, upstreamErrorDetails } from "../utils/error.js";
import { DEFAULT_ERROR_MESSAGES, HTTP_STATUS } from "../config/runtimeConfig.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { getExecutor } from "../executors/index.js";
import { getImageAdapter } from "./imageProviders/index.js";
import { urlToBase64 } from "./imageProviders/_base.js";

function serializeRequestBody(requestBody) {
  if (typeof FormData !== "undefined" && requestBody instanceof FormData) return requestBody;
  if (typeof requestBody === "string") return requestBody;
  return JSON.stringify(requestBody);
}

/**
 * Core image generation handler — orchestrator only.
 * Provider-specific URL/headers/body/parse/normalize live in `./imageProviders/{id}.js`.
 *
 * @param {object} options
 * @param {object} options.body - Request body { model, prompt, n, size, ... }
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {object} [options.log] - Logger
 * @param {boolean} [options.streamToClient] - Pipe SSE to client (codex)
 * @param {boolean} [options.waitForImage] - Delay SSE commit until a combo member returns an image
 * @param {boolean} [options.binaryOutput] - Return raw image bytes
 * @param {AbortSignal} [options.signal] - Shared image request deadline and cancellation
 * @param {function} [options.onCredentialsRefreshed]
 * @param {function} [options.onRequestSuccess]
 * @param {function} [options.onQuotaError] - Record a quota failure after live SSE commits
 * @param {function} [options.onUsage] - Receives exact provider-reported usage when available
 * @returns {Promise<{ success: boolean, response: Response, status?: number, error?: string }>}
 */
export async function handleImageGenerationCore({
  body,
  modelInfo,
  credentials,
  log,
  streamToClient = false,
  waitForImage = false,
  binaryOutput = false,
  signal,
  onCredentialsRefreshed,
  onRequestSuccess,
  onQuotaError,
  onUsage,
}) {
  signal?.throwIfAborted();
  const { provider, model } = modelInfo;

  if (!body.prompt) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Missing required field: prompt");
  }

  const adapter = getImageAdapter(provider);
  if (!adapter) {
    return createErrorResult(
      HTTP_STATUS.BAD_REQUEST,
      `Provider '${provider}' does not support image generation`
    );
  }

  const onImageSuccess = async (image, operationSignal = signal) => {
    operationSignal?.throwIfAborted();
    if (onRequestSuccess) await onRequestSuccess();
    operationSignal?.throwIfAborted();
    if (provider === "codex" && image?.usage && onUsage) await onUsage(image.usage);
    operationSignal?.throwIfAborted();
  };

  // Executor-delegating adapters: skip manual URL/headers/body, use the proven executor flow
  if (adapter.useExecutor && adapter.executeViaExecutor) {
    try {
      log?.debug?.("IMAGE", `${provider.toUpperCase()} | ${model} | prompt="${body.prompt.slice(0, 50)}..." (executor)`);
      const responseBody = await adapter.executeViaExecutor(model, body, credentials, log, signal);
      signal?.throwIfAborted();
      const normalized = adapter.normalize(responseBody, body.prompt);
      const finalBody = (normalized.created && Array.isArray(normalized.data)) ? normalized : responseBody;

      if (binaryOutput) {
        const first = finalBody.data?.[0];
        let b64 = first?.b64_json;
        if (!b64 && first?.url) {
          try { b64 = await urlToBase64(first.url, signal); } catch {}
          signal?.throwIfAborted();
        }
        if (b64) {
          await onImageSuccess(finalBody);
          const buf = Buffer.from(b64, "base64");
          const fmt = (body.output_format || "png").toLowerCase();
          const mime = fmt === "jpeg" || fmt === "jpg" ? "image/jpeg" : fmt === "webp" ? "image/webp" : "image/png";
          return {
            success: true,
            response: new Response(buf, {
              headers: { "Content-Type": mime, "Content-Disposition": `inline; filename="image.${fmt === "jpeg" ? "jpg" : fmt}"`, "Access-Control-Allow-Origin": "*" },
            }),
          };
        }
      }

      await onImageSuccess(finalBody);
      return {
        success: true,
        response: new Response(JSON.stringify(finalBody), {
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        }),
      };
    } catch (error) {
      signal?.throwIfAborted();
      const status = error.status || HTTP_STATUS.BAD_GATEWAY;
      const errMsg = formatProviderError(error, provider, model, status);
      log?.debug?.("IMAGE", `Executor error: ${errMsg}`);
      return createErrorResult(status, errMsg, error.resetsAtMs);
    }
  }

  let url;
  let headers;
  let requestBody;

  try {
    url = adapter.buildUrl(model, credentials, body);
    requestBody = await adapter.buildBody(model, body, signal);
    headers = adapter.buildHeaders(credentials, requestBody, model, body);
  } catch (error) {
    signal?.throwIfAborted();
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, error.message || `Invalid ${provider} image request`);
  }

  log?.debug?.("IMAGE", `${provider.toUpperCase()} | ${model} | prompt="${body.prompt.slice(0, 50)}..."`);

  const fetchImage = (target, requestHeaders, payload) => {
    signal?.throwIfAborted();
    return fetch(target, { method: "POST", headers: requestHeaders, body: serializeRequestBody(payload), signal });
  };
  let providerResponse;
  try {
    providerResponse = await fetchImage(url, headers, requestBody);
    signal?.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.BAD_GATEWAY);
    log?.debug?.("IMAGE", `Fetch error: ${errMsg}`);
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg);
  }

  // Handle 401/403 — try token refresh (skipped for noAuth providers)
  const executor = getExecutor(provider);
  if (
    !executor?.noAuth &&
    !adapter.noAuth &&
    (providerResponse.status === HTTP_STATUS.UNAUTHORIZED ||
      providerResponse.status === HTTP_STATUS.FORBIDDEN)
  ) {
    const newCredentials = await refreshWithRetry(
      () => executor.refreshCredentials(credentials, log),
      3,
      log,
      signal
    );

    if (newCredentials?.accessToken || newCredentials?.apiKey) {
      log?.info?.("TOKEN", `${provider.toUpperCase()} | refreshed for image generation`);
      if (onCredentialsRefreshed) await onCredentialsRefreshed(newCredentials);
      signal?.throwIfAborted();
      Object.assign(credentials, newCredentials);

      try {
        const retryBody = await adapter.buildBody(model, body, signal);
        const retryHeaders = adapter.buildHeaders(credentials, retryBody, model, body);
        const retryUrl = adapter.buildUrl(model, credentials, body);
        const response = await fetchImage(retryUrl, retryHeaders, retryBody);
        void providerResponse.body?.cancel().catch(() => {});
        providerResponse = response;
        url = retryUrl;
        requestBody = retryBody;
        headers = retryHeaders;
      } catch {
        signal?.throwIfAborted();
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`);
      }
    } else {
      log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
    }
  }

  const imageFailure = (status, message, details, resetsAtMs) => {
    const retryAfter = Number.isSafeInteger(resetsAtMs) ? Math.ceil((resetsAtMs - Date.now()) / 1000) : 0;
    const retryHeaders = retryAfter > 0
      ? { "Retry-After": String(retryAfter), "Access-Control-Expose-Headers": "Retry-After" }
      : null;
    if (retryHeaders && details) details.resets_at = resetsAtMs / 1000;
    return createErrorResult(status, message, retryHeaders ? resetsAtMs : undefined, retryHeaders, details);
  };

  let parsed;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    let failure, upstreamMessage;
    if (!providerResponse.ok) {
      const quotaExecutor = provider === "codex" ? executor : null;
      if (attempt === 0 && adapter.buildFallbackBody && providerResponse.status === HTTP_STATUS.BAD_REQUEST) {
        upstreamMessage = await providerResponse.clone().text().catch(() => "");
      }
      const { statusCode, message, resetsAtMs, details } = await parseUpstreamError(providerResponse, quotaExecutor, { quotaOnly: true });
      signal?.throwIfAborted();
      const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
      log?.debug?.("IMAGE", `Provider error: ${errMsg}`);
      const errorDetails = adapter.errorDetails?.(details, upstreamMessage || message, statusCode);
      failure = imageFailure(statusCode, errMsg, errorDetails, resetsAtMs);
    } else {
      try {
        parsed = adapter.parseResponse
          ? await adapter.parseResponse(providerResponse, {
              headers, log, streamToClient, waitForImage, onImageSuccess, onQuotaError, signal, url, requestBody, model, body,
            })
          : await providerResponse.json();
        signal?.throwIfAborted();
        if (parsed?.sseResponse) return { success: true, response: parsed.sseResponse };
        break;
      } catch (error) {
        signal?.throwIfAborted();
        const details = adapter.errorDetails ? upstreamErrorDetails(error) : null;
        const status = (details && error.status) || HTTP_STATUS.BAD_GATEWAY;
        upstreamMessage = error.message;
        // Buffered request errors expose machine fields, not arbitrary upstream text.
        const message = status === HTTP_STATUS.BAD_REQUEST ? DEFAULT_ERROR_MESSAGES[status] : upstreamMessage;
        failure = imageFailure(status, message || `Invalid response from ${provider}`, details, details ? error.resetsAtMs : undefined);
      }
    }

    // ponytail: One alternate host per account; expand only if more hosts need retry.
    const fallbackBody = attempt === 0 && adapter.buildFallbackBody?.(requestBody, failure.status, upstreamMessage || failure.error, failure.details);
    if (!fallbackBody) return failure;
    log?.warn?.("IMAGE", `${provider.toUpperCase()} | ${model} | retrying with fallback request`);
    try {
      headers = adapter.buildHeaders(credentials, fallbackBody, model, body);
      providerResponse = await fetchImage(url, headers, fallbackBody);
      requestBody = fallbackBody;
    } catch {
      signal?.throwIfAborted();
      log?.warn?.("IMAGE", `${provider.toUpperCase()} | fallback request failed`);
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, DEFAULT_ERROR_MESSAGES[HTTP_STATUS.BAD_GATEWAY]);
    }
  }

  signal?.throwIfAborted();

  // Normalize → OpenAI-compatible shape
  const normalized = adapter.normalize(parsed, body.prompt);

  // Already in OpenAI shape? skip re-normalize
  const finalBody = (normalized.created && Array.isArray(normalized.data)) ? normalized : parsed;

  // Binary output: decode first b64_json (or fetch url) into raw bytes
  if (binaryOutput) {
    const first = finalBody.data?.[0];
    let b64 = first?.b64_json;
    if (!b64 && first?.url) {
      try { b64 = await urlToBase64(first.url, signal); } catch {}
      signal?.throwIfAborted();
    }
    if (b64) {
      const buf = Buffer.from(b64, "base64");
      const fmt = (body.output_format || "png").toLowerCase();
      const mime = fmt === "jpeg" || fmt === "jpg" ? "image/jpeg" : fmt === "webp" ? "image/webp" : "image/png";
      await onImageSuccess(finalBody);
      return {
        success: true,
        response: new Response(buf, {
          headers: {
            "Content-Type": mime,
            "Content-Disposition": `inline; filename="image.${fmt === "jpeg" ? "jpg" : fmt}"`,
            "Access-Control-Allow-Origin": "*",
            ...(provider === "codex" && finalBody.usage && {
              "X-Image-Usage": JSON.stringify(finalBody.usage),
              "Access-Control-Expose-Headers": "X-Image-Usage",
            }),
          },
        }),
      };
    }
  }

  await onImageSuccess(finalBody);
  return {
    success: true,
    response: new Response(JSON.stringify(finalBody), {
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    }),
  };
}

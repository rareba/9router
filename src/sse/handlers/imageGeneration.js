import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { getSettings } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import { getKeyAccessContext, enforceKeyAccess } from "../services/keyAccess.js";
import { handleImageGenerationCore } from "open-sse/handlers/imageGenerationCore.js";
import { getImageAdapter } from "open-sse/handlers/imageProviders/index.js";
import { withImageSignal } from "open-sse/handlers/imageProviders/_base.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { CODEX_IMAGE_TIMEOUT_MS, ERROR_TYPES, HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { handleComboChat } from "open-sse/services/combo.js";
import * as log from "../utils/logger.js";
import { saveRequestUsage } from "@/lib/usageDb.js";

// Providers that don't require credentials (noAuth)
const NO_AUTH_PROVIDERS = new Set(["sdwebui", "comfyui", "veoaifree-web"]);

function recordImageRequestUsage({ provider, model, connectionId, apiKey, endpoint, usage }) {
  if (!usage || typeof usage !== "object") return;
  const promptTokens = usage.prompt_tokens;
  const completionTokens = usage.completion_tokens;
  if (!Number.isSafeInteger(promptTokens) || promptTokens < 0 ||
      !Number.isSafeInteger(completionTokens) || completionTokens < 0) {
    return;
  }

  saveRequestUsage({
    provider,
    model,
    connectionId: connectionId || undefined,
    apiKey: apiKey || undefined,
    endpoint: endpoint || null,
    tokens: usage,
    status: "success",
  }).catch(() => {});
}

/**
 * Handle image generation request
 * @param {Request} request
 */
export async function handleImageGeneration(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  const url = new URL(request.url);
  const preferredConnectionId = request.headers.get("x-connection-id") || null;
  const binaryOutput = url.searchParams.get("response_format") === "binary";
  const wantsStream = !binaryOutput && (request.headers.get("accept") || "").includes("text/event-stream");
  const modelStr = body?.model;

  const apiKey = extractApiKey(request);
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    const valid = await isValidApiKey(apiKey);
    if (!valid) return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
  }

  if (typeof modelStr !== "string" || !modelStr) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  if (typeof body.prompt !== "string" || !body.prompt) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing required field: prompt");

  // Per-key access control: requested target, before combo expansion.
  const keyAccessDenied = await enforceKeyAccess(await getKeyAccessContext(request), modelStr);
  if (keyAccessDenied) return keyAccessDenied;

  const deadline = AbortSignal.timeout(CODEX_IMAGE_TIMEOUT_MS);
  const signal = AbortSignal.any([request.signal, deadline]);
  const generate = async (input, target) => {
    const modelInfo = await getModelInfo(target);
    if (!modelInfo.provider) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
    const modelSignal = modelInfo.provider === "codex" ? signal : undefined;
    return withImageSignal(modelSignal, () => handleSingleModelImage(input, modelInfo, {
      wantsStream, binaryOutput, preferredConnectionId, apiKey, endpoint: url.pathname, signal: modelSignal,
    }));
  };

  // Share a deadline across Codex combo members, not one timer per fallback.
  const comboModels = await getComboModels(modelStr);
  try {
    if (!comboModels) return await generate(body, modelStr);
    const comboStrategies = settings.comboStrategies || {};
    const comboStrategy = comboStrategies[modelStr]?.fallbackStrategy || settings.comboStrategy || "fallback";
    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    log.info("IMAGE", `Combo "${modelStr}" with ${comboModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return await handleComboChat({
      body,
      models: comboModels,
      handleSingleModel: generate,
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      signal,
      imageResponse: true,
    });
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) throw error;
    return signal.reason === deadline.reason
      ? errorResponse(HTTP_STATUS.GATEWAY_TIMEOUT, "Codex image generation deadline exceeded")
      : errorResponse(HTTP_STATUS.REQUEST_TIMEOUT, "Image request cancelled", null, { code: "request_cancelled" });
  }
}

async function handleSingleModelImage(body, { provider, model }, { wantsStream, binaryOutput, preferredConnectionId, apiKey, endpoint, signal }) {
  // noAuth providers — no credential needed
  if (NO_AUTH_PROVIDERS.has(provider)) {
    const result = await handleImageGenerationCore({
      body,
      modelInfo: { provider, model },
      credentials: null,
      binaryOutput,
    });
    if (result.success) return result.response;
    return errorResponse(result.status || HTTP_STATUS.BAD_GATEWAY, result.error || "Image generation failed");
  }

  // Credentialed providers — fallback loop
  const excludeConnectionIds = new Set();
  let lastFailure = null;

  while (true) {
    signal?.throwIfAborted();
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { preferredConnectionId });
    signal?.throwIfAborted();

    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastFailure?.error || credentials.lastError || "Unavailable";
        const status = lastFailure?.status || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        const details = provider === "codex" ? lastFailure?.details || {} : null;
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, null, details);
      }
      return lastFailure?.response || errorResponse(lastFailure?.status || HTTP_STATUS.BAD_REQUEST, lastFailure?.error || `No credentials for provider: ${provider}`);
    }

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);
    signal?.throwIfAborted();

    // Skip accounts the adapter knows cannot generate images (e.g. ChatGPT Free on codex)
    // without locking them: they stay usable for chat.
    const adapter = getImageAdapter(provider);
    if (adapter?.canUseCredentials && !adapter.canUseCredentials(refreshedCredentials)) {
      log.info("IMAGE", `[${provider}/${model}] skip connection ${credentials.connectionId.slice(0, 8)}: plan not entitled to image generation`);
      excludeConnectionIds.add(credentials.connectionId);
      lastFailure ||= { status: HTTP_STATUS.FORBIDDEN, error: "No account entitled to image generation (ChatGPT Free plans are not supported)" };
      continue;
    }

    const result = await handleImageGenerationCore({
      body,
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      streamToClient: wantsStream,
      binaryOutput,
      signal,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          accessToken: newCreds.accessToken,
          refreshToken: newCreds.refreshToken,
          providerSpecificData: newCreds.providerSpecificData,
          testStatus: "active"
        });
      },
      onUsage: (usage) => {
        recordImageRequestUsage({
          provider,
          model,
          connectionId: credentials.connectionId,
          apiKey,
          endpoint,
          usage,
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // Cookies that rotate on use (Clerk `__client`) are mutated in place by
        // the executor — persist the new value so the chain does not drift.
        if (refreshedCredentials.apiKey && refreshedCredentials.apiKey !== credentials.apiKey) {
          await updateProviderCredentials(credentials.connectionId, { apiKey: refreshedCredentials.apiKey });
        }
      }
    });

    signal?.throwIfAborted();
    if (result.success) return result.response;

    const code = result.details?.code || ERROR_TYPES[result.status]?.code;
    if (provider === "codex" && [code, result.details?.type].some((value) =>
      ["model_not_found", "model_not_supported", "unsupported_model"].includes(value))) return result.response;

    const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, result.resetsAtMs);
    if (!shouldFallback) return result.response;
    excludeConnectionIds.add(credentials.connectionId);
    lastFailure = result;
  }
}

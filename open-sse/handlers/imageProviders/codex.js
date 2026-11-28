// Codex OAuth image generation: native Images API for GPT Image, Responses SSE for edits.
import { randomUUID } from "node:crypto";
import { nowSec, withImageSignal } from "./_base.js";
import { PROVIDERS } from "../../config/providers.js";
import { PROVIDER_MEDIA } from "../../providers/index.js";
import { CODEX_CLI_VERSION } from "../../config/appConstants.js";
import { HTTP_STATUS, MAX_CODEX_IMAGE_PREVIEW_BYTES } from "../../config/runtimeConfig.js";
import { buildErrorBody, isQuotaError, parseQuotaError, upstreamErrorDetails } from "../../utils/error.js";

const CODEX_RESPONSES_URL = PROVIDERS["codex"].baseUrl;
// Codex OAuth image generation uses the native Images endpoint. The Responses
// image_generation path has returned unsupported `complexity=medium` errors for
// GPT Image models, for edits too. Reference-image requests go to the native
// Images edits endpoint, the same one Codex CLI uses. Native has ignored explicit
// n/size/format controls, so preserve Responses for those requests and older virtual models.
const CODEX_IMAGES_GENERATIONS_URL = PROVIDER_MEDIA.codex.imageConfig.baseUrl;
const CODEX_IMAGES_EDITS_URL = CODEX_IMAGES_GENERATIONS_URL.replace(/\/generations$/, "/edits");
const CODEX_USER_AGENT = `codex_cli_rs/${CODEX_CLI_VERSION}`;
const CODEX_ORIGINATOR = "codex_cli_rs";
const CODEX_MODEL_SUFFIX = "-image";
const CODEX_REF_DETAIL = "high";
// Only drives the image_generation tool call. Some ChatGPT accounts reject gpt-6-sol
// ("model is not supported when using Codex with a ChatGPT account"), so retry once on gpt-5.6-terra.
const CODEX_IMAGES_MAIN_MODEL = "gpt-6-sol";
const CODEX_IMAGES_FALLBACK_MAIN_MODEL = "gpt-5.6-terra";
const CODEX_MODEL_UNSUPPORTED_RE = /model is not supported when using Codex/i;
const UNSUPPORTED_MODEL_CODES = new Set(["model_not_found", "model_not_supported", "unsupported_model"]);
const VALIDATION_CODES = new Set(["invalid_request_error", "bad_request", "invalid_value", "unsupported_parameter"]);
const isUnsupportedModel = (details) => !isQuotaError(details) && UNSUPPORTED_MODEL_CODES.has(details?.code ?? details?.type);
const CODEX_TOOL_IMAGE_MODELS = new Set([
  "gpt-image-1.5",
  "gpt-image-2",
  "gpt-image-2.5",
  "gpt-image-2.5-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.6-flare",
  "gpt-image-2.6-sunburst",
]);

function decodeOpenAIAuthClaims(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = (4 - (b64.length % 4)) % 4;
    const payload = JSON.parse(Buffer.from(b64 + "=".repeat(pad), "base64").toString("utf8"));
    return payload?.["https://api.openai.com/auth"] || null;
  } catch {
    return null;
  }
}

function decodeAccountId(idToken) {
  return decodeOpenAIAuthClaims(idToken)?.chatgpt_account_id || null;
}

// Token claims first: the stored chatgptPlanType is only set at OAuth/import time and goes stale on plan changes.
function resolveChatgptPlanType(creds) {
  return decodeOpenAIAuthClaims(creds?.accessToken)?.chatgpt_plan_type
    || decodeOpenAIAuthClaims(creds?.idToken)?.chatgpt_plan_type
    || creds?.providerSpecificData?.chatgptPlanType
    || null;
}

function stripImageSuffix(model) {
  return model.endsWith(CODEX_MODEL_SUFFIX) ? model.slice(0, -CODEX_MODEL_SUFFIX.length) : model;
}

function resolveCodexImageModels(model) {
  if (CODEX_TOOL_IMAGE_MODELS.has(model)) {
    return { responsesModel: CODEX_IMAGES_MAIN_MODEL, toolModel: model };
  }
  return { responsesModel: stripImageSuffix(model), toolModel: null };
}

function hasImageRefs({ image, images }) {
  return Boolean((Array.isArray(image) ? image.length : image) || (Array.isArray(images) && images.length));
}

function hasNativeOutputControls(model, body) {
  // Native Codex has been observed returning one auto-sized PNG even when n,
  // size, or output_format requests something else. Do not silently reroute
  // those requests to a transport that cannot honor their output controls.
  return CODEX_TOOL_IMAGE_MODELS.has(model)
    && (body.n ?? 1) === 1
    && (!body.size || body.size === "auto")
    && (!body.output_format || body.output_format.toLowerCase() === "png")
    && (!body.background || ["auto", "opaque"].includes(body.background))
    && (!body.quality || ["auto", "low", "medium", "high"].includes(body.quality))
    && (body.output_compression ?? undefined) === undefined;
}

function collectImageRefs({ image, images }) {
  const list = images ?? [];
  if (!Array.isArray(list)) throw new Error("images must be an array");
  const single = image === "" ? [] : [].concat(image ?? []);
  return [...list, ...single].map((ref) => {
    const url = typeof ref === "string" ? ref : ref?.image_url;
    if (typeof url !== "string" || !url.trim()) throw new Error("Each image reference must be a string or an object with an image_url string");
    return toDataUrl(url.trim());
  });
}

// Same shape as Codex CLI's ImageEditRequest (codex-rs/codex-api/src/images.rs).
function buildNativeEditBody(model, body, refs) {
  return {
    model,
    prompt: body.prompt,
    images: refs.map((image_url) => ({ image_url })),
    n: 1,
    size: "auto",
    quality: body.quality || "auto",
    background: body.background || "auto",
  };
}

function buildNativeGenerationBody(model, body) {
  return {
    model,
    prompt: body.prompt,
    n: 1,
    size: "auto",
    quality: body.quality || "auto",
    background: body.background || "auto",
    output_format: "png",
  };
}

function toDataUrl(input) {
  if (/^data:image\//i.test(input) || /^https?:\/\//i.test(input)) return input;
  return `data:image/png;base64,${input}`;
}

function buildContent(prompt, refs, detail = CODEX_REF_DETAIL) {
  const content = [];
  refs.forEach((url, index) => {
    content.push({ type: "input_text", text: `<image name=image${index + 1}>` });
    content.push({ type: "input_image", image_url: url, detail });
    content.push({ type: "input_text", text: "</image>" });
  });
  content.push({ type: "input_text", text: prompt });
  return content;
}

function codexErrorDetails(error, message, status) {
  const details = upstreamErrorDetails(error);
  if (!details.code && (isQuotaError(details) || isUnsupportedModel(details))) details.code = details.type;
  const code = details.code ?? details.type;
  if (status === HTTP_STATUS.BAD_REQUEST && !isQuotaError(details) &&
      (!code || VALIDATION_CODES.has(code)) && (!details.param || details.param === "model") &&
      CODEX_MODEL_UNSUPPORTED_RE.test(message)) {
    details.code = "model_not_supported";
  }
  return details;
}

function streamError(data, fallback) {
  const error = data?.error ?? data?.response?.error ?? data?.response?.status_details?.error ?? data?.item?.error ?? data;
  const details = codexErrorDetails(error);
  const quota = parseQuotaError(error);
  const upstreamMessage = typeof error === "string" ? error : error?.message;
  const message = quota?.message ?? ((typeof upstreamMessage === "string" && upstreamMessage) ||
    (typeof data?.message === "string" && data.message) || fallback);
  const badRequest = isUnsupportedModel(details) || VALIDATION_CODES.has(details.type) || VALIDATION_CODES.has(details.code);
  return Object.assign(new Error(message), details, {
    status: quota?.status ?? (badRequest ? HTTP_STATUS.BAD_REQUEST : HTTP_STATUS.BAD_GATEWAY),
    resetsAtMs: quota?.resetsAtMs,
  });
}

function buildFallbackBody(requestBody, status, message, details) {
  if (status !== HTTP_STATUS.BAD_REQUEST ||
      requestBody?.model !== CODEX_IMAGES_MAIN_MODEL || !requestBody.tools?.[0]?.model ||
      !isUnsupportedModel(details) ||
      (details.param !== "model" && !CODEX_MODEL_UNSUPPORTED_RE.test(message))) return null;
  return { ...requestBody, model: CODEX_IMAGES_FALLBACK_MAIN_MODEL };
}

function normalizeResponsesUsage(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = raw.input_tokens ?? raw.prompt_tokens;
  const output = raw.output_tokens ?? raw.completion_tokens;
  if (!Number.isSafeInteger(input) || input < 0 || !Number.isSafeInteger(output) || output < 0) return null;

  const usage = {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: Number.isSafeInteger(raw.total_tokens) && raw.total_tokens >= 0 ? raw.total_tokens : input + output,
  };
  const cached = raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens;
  const reasoning = raw.output_tokens_details?.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens;
  if (Number.isSafeInteger(cached) && cached >= 0) usage.cached_tokens = cached;
  if (Number.isSafeInteger(reasoning) && reasoning >= 0) usage.reasoning_tokens = reasoning;
  return usage;
}

const sseHeaders = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  "Access-Control-Allow-Origin": "*",
};
const responsesSseHeaders = { ...sseHeaders, "Connection": "keep-alive", "X-Accel-Buffering": "no" };
const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const imageEvents = (send) => ({
  onProgress: (data) => send("progress", data),
  onPartialImage: (data) => send("partial_image", data),
});

async function parseStream(response, log, callbacks, signal) {
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  let images = [];
  let upstreamError;
  let assistantText = "";
  let lastEvent;
  let bytesReceived = 0;
  let lastProgressLogMs = 0;
  let usage;

  function addImage(item, outputIndex, position) {
    const id = typeof item.id === "string" && item.id ? item.id : undefined;
    const index = Number.isSafeInteger(outputIndex) && outputIndex >= 0 ? outputIndex : undefined;
    const match = images.find((image) => id && image.id ? id === image.id : index !== undefined && index === image.index);
    // Older frames may lack both identifiers; reconcile anonymous snapshot items by order, never by bytes.
    const atPosition = images[position];
    const existing = match ?? (atPosition?.id === undefined && atPosition?.index === undefined ? atPosition : undefined);
    if (existing) {
      existing.id ??= id;
      existing.index ??= index;
      existing.b64_json = item.result;
    } else {
      images.push({ id, index, b64_json: item.result });
    }
  }

  try {
    signal?.throwIfAborted();
    read: while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      bytesReceived += value.byteLength;
      buffer += decoder.decode(value, { stream: true });

      let separator;
      while ((separator = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);

        let eventName;
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        const dataStr = dataLines.join("\n");
        if (dataStr === "[DONE]") break read;
        let data;
        try { data = JSON.parse(dataStr); } catch {}
        eventName ||= data?.type;
        if (!eventName) continue;
        if (eventName !== lastEvent) {
          log?.info?.("IMAGE", `codex progress: ${eventName}`);
          lastEvent = eventName;
        }

        const now = Date.now();
        if (callbacks.onProgress && now - lastProgressLogMs > 200) {
          lastProgressLogMs = now;
          callbacks.onProgress({ stage: eventName, bytesReceived });
        }
        if (eventName === "error" || eventName === "response.failed") {
          throw streamError(data, `Codex upstream failed (${eventName})`);
        }
        if (eventName === "response.image_generation_call.partial_image" && typeof data?.partial_image_b64 === "string" && data.partial_image_b64) {
          callbacks.onPartialImage?.({ b64_json: data.partial_image_b64, index: data.partial_image_index });
        }
        if (eventName === "response.output_text.delta" && typeof data?.delta === "string") assistantText += data.delta;
        if (eventName === "response.output_item.done") {
          const item = data?.item;
          if (item?.type === "image_generation_call") {
            if (typeof item.result === "string" && item.result) addImage(item, data.output_index ?? item.output_index);
            else if (item.error) upstreamError = streamError(item, "Codex image generation failed");
          } else if (item?.type === "message" && Array.isArray(item.content)) {
            assistantText = item.content
              .map((part) => (typeof part === "string" ? part : part?.text || part?.output_text))
              .filter(Boolean)
              .join(" ") || assistantText;
          }
        }
        if (eventName === "response.completed" || eventName === "response.done") {
          usage = normalizeResponsesUsage(data?.response?.usage ?? data?.usage);
          const output = data?.response?.output ?? data?.output;
          if (Array.isArray(output)) {
            const snapshot = output.flatMap((item, index) =>
              item?.type === "image_generation_call" && typeof item.result === "string" && item.result ? [{ item, index }] : []);
            // ponytail: Trust snapshot order when it covers the observed image count; merge sparse snapshots by identity.
            if (snapshot.length >= images.length) {
              images = snapshot.map(({ item }) => ({ b64_json: item.result }));
            } else {
              snapshot.forEach(({ item, index }, position) => addImage(item, item.output_index ?? index, position));
            }
          }
          break read;
        }
      }
    }
    if (!images.length) throw upstreamError ?? new Error(assistantText
      ? `Codex returned text instead of an image: "${assistantText.trim().slice(0, 300)}"`
      : "Codex completed without an image. No upstream image result was provided.");
    images.sort((a, b) => (a.index ?? Infinity) - (b.index ?? Infinity));
    return { created: nowSec(), data: images.map(({ b64_json }) => ({ b64_json })), ...(usage && { usage }) };
  } finally {
    cancel();
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function buildSseResponse(response, { log, onImageSuccess, onQuotaError, signal: requestSignal }) {
  const client = new AbortController();
  const signal = requestSignal ? AbortSignal.any([requestSignal, client.signal]) : client.signal;
  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      const send = (event, data) => controller.enqueue(enc.encode(frame(event, data)));
      try {
        const result = await withImageSignal(signal, async () => {
          const image = await parseStream(response, log, imageEvents(send), signal);
          await onImageSuccess(image, signal);
          return image;
        });
        signal.throwIfAborted();
        send("done", result);
      } catch (error) {
        let status = error?.status ?? HTTP_STATUS.BAD_GATEWAY;
        let message = error?.message;
        let details = upstreamErrorDetails(error);
        if (!signal.aborted && status === HTTP_STATUS.RATE_LIMITED) {
          const { resetsAtMs } = error;
          if (resetsAtMs) details.resets_at = resetsAtMs / 1000;
          try {
            await withImageSignal(signal, () => onQuotaError?.({ status, error: message, resetsAtMs, details }));
          } catch {
            if (!signal.aborted) log?.warn?.("IMAGE", "Could not save Codex image cooldown");
          }
        }
        if (client.signal.aborted) return;
        if (signal.aborted && signal.reason?.name === "TimeoutError") {
          status = HTTP_STATUS.GATEWAY_TIMEOUT;
          message = "Codex image generation deadline exceeded";
          details = null;
        } else if (signal.aborted) {
          status = HTTP_STATUS.REQUEST_TIMEOUT;
          message = "Image request cancelled";
          details = { code: "request_cancelled" };
        }
        send("error", buildErrorBody(status, message, details).error);
      } finally {
        if (!client.signal.aborted) controller.close();
      }
    },
    cancel(reason) { client.abort(reason); },
  });
  return new Response(stream, { headers: responsesSseHeaders });
}

export default {
  stream: true,
  // ChatGPT Free accounts have the image_generation tool stripped server-side
  // (upstream returns 400 "Tool choice 'image_generation' must be specified with 'tools' parameter").
  // Unknown plan is allowed so accounts without plan claims keep working.
  canUseCredentials: (creds) => resolveChatgptPlanType(creds) !== "free",
  buildUrl: (model, creds, body = {}) => {
    if (!hasNativeOutputControls(model, body)) return CODEX_RESPONSES_URL;
    return hasImageRefs(body) ? CODEX_IMAGES_EDITS_URL : CODEX_IMAGES_GENERATIONS_URL;
  },
  buildHeaders: (creds, requestBody) => {
    const accountId = creds?.providerSpecificData?.chatgptAccountId || decodeAccountId(creds?.idToken);
    return {
      "accept": requestBody?.prompt && !requestBody?.input
        ? "application/json"
        : "text/event-stream, application/json",
      "authorization": `Bearer ${creds?.accessToken || ""}`,
      "chatgpt-account-id": accountId || "",
      "content-type": "application/json",
      "originator": CODEX_ORIGINATOR,
      "session_id": randomUUID(),
      "user-agent": CODEX_USER_AGENT,
      "version": CODEX_CLI_VERSION,
      "x-client-request-id": randomUUID(),
    };
  },
  buildBody: (model, body) => {
    const refs = collectImageRefs(body);
    if (hasNativeOutputControls(model, body)) {
      return refs.length ? buildNativeEditBody(model, body, refs) : buildNativeGenerationBody(model, body);
    }
    const detail = body.image_detail || CODEX_REF_DETAIL;
    const { responsesModel, toolModel } = resolveCodexImageModels(model);
    const imgTool = { type: "image_generation", output_format: (body.output_format || "png").toLowerCase() };
    if (toolModel) {
      imgTool.action = refs.length > 0 ? "edit" : "generate";
      imgTool.model = toolModel;
    }
    if (body.size && body.size !== "") imgTool.size = body.size;
    if (body.quality && body.quality !== "") imgTool.quality = body.quality;
    // The ChatGPT Codex backend currently rejects every explicit complexity level.
    // Omit it so GPT Image 2.6 uses its supported upstream default.
    if (body.background && body.background !== "") imgTool.background = body.background;
    return {
      model: responsesModel,
      instructions: "",
      input: [{ type: "message", role: "user", content: buildContent(body.prompt, refs, detail) }],
      tools: [imgTool],
      tool_choice: toolModel ? { type: "image_generation" } : "auto",
      parallel_tool_calls: false,
      prompt_cache_key: randomUUID(),
      stream: true,
      store: false,
      reasoning: null,
    };
  },
  // Only tool-hosted GPT Image requests may change the host; explicit *-image models stay pinned.
  buildFallbackBody,
  errorDetails: codexErrorDetails,
  isUnsupportedModel,
  async parseResponse(response, options) {
    const { log, streamToClient, waitForImage, onImageSuccess, requestBody, signal } = options;
    if (requestBody?.prompt && !requestBody?.input) {
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error("Codex Images API returned invalid JSON.");
      }
      const data = Array.isArray(payload?.data) ? payload.data : [];
      if (!data.some((item) => [item?.b64_json, item?.url].some((value) => typeof value === "string" && value))) {
        throw streamError(payload, "Codex Images API returned no image.");
      }
      const usage = normalizeResponsesUsage(payload.usage);
      const result = { created: payload.created || nowSec(), data, ...(usage && { usage }) };
      if (streamToClient) {
        await onImageSuccess(result, signal);
        return { sseResponse: new Response(frame("done", result), { headers: sseHeaders }) };
      }
      return result;
    }

    if (!streamToClient) return parseStream(response, log, {}, signal);
    if (!waitForImage) return { sseResponse: buildSseResponse(response, options) };

    // ponytail: Drop previews beyond the replay budget; stream live only if combos can commit early.
    const encoder = new TextEncoder();
    const frames = [];
    let remaining = MAX_CODEX_IMAGE_PREVIEW_BYTES;
    const result = await parseStream(response, log, imageEvents((event, data) => {
      if (!remaining || (data.b64_json?.length ?? 0) > remaining) return;
      const chunk = encoder.encode(frame(event, data));
      if (chunk.byteLength > remaining) return;
      remaining -= chunk.byteLength;
      frames.push(chunk);
    }), signal);
    await onImageSuccess(result, signal);
    frames.push(encoder.encode(frame("done", result)));
    return { sseResponse: new Response(ReadableStream.from(frames), { headers: responsesSseHeaders }) };
  },
  normalize: (responseBody) => responseBody,
};

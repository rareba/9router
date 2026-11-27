// Codex OAuth image generation: native Images API for GPT Image, Responses SSE for edits.
import { randomUUID } from "node:crypto";
import { nowSec, withImageSignal } from "./_base.js";
import { PROVIDERS } from "../../config/providers.js";
import { PROVIDER_MEDIA } from "../../providers/index.js";
import { CODEX_CLI_VERSION } from "../../config/appConstants.js";
import { HTTP_STATUS } from "../../config/runtimeConfig.js";
import { buildErrorBody, upstreamErrorDetails } from "../../utils/error.js";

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
  return Boolean((Array.isArray(image) ? image.length : image) || images?.length);
}

function hasNativeOutputControls(model, body) {
  // Native Codex has been observed returning one auto-sized PNG even when n,
  // size, or output_format requests something else. Do not silently reroute
  // those requests to a transport that cannot honor their output controls.
  return CODEX_TOOL_IMAGE_MODELS.has(model)
    && (body.n == null || body.n === 1)
    && (!body.size || body.size === "auto")
    && (!body.output_format || body.output_format.toLowerCase() === "png")
    && (!body.background || ["auto", "opaque"].includes(body.background))
    && (!body.quality || ["auto", "low", "medium", "high"].includes(body.quality))
    && body.output_compression == null;
}

function collectImageRefs({ image, images }) {
  if (images != null && !Array.isArray(images)) throw new Error("images must be an array");
  const single = image == null || image === "" ? [] : [].concat(image);
  return [...(images || []), ...single].map((ref) => {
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

function codexErrorDetails(error, message) {
  const details = upstreamErrorDetails(error);
  if (details.type === "usage_limit_reached") details.code ||= details.type;
  if (CODEX_MODEL_UNSUPPORTED_RE.test(message) && details.code !== "model_not_found") details.code = "model_not_supported";
  return details;
}

function extractStreamError(data) {
  if (!data) return null;
  if (typeof data === "string") return data;
  if (data.error?.message) return data.error.message;
  if (data.response?.error?.message) return data.response.error.message;
  if (data.item?.error?.message) return data.item.error.message;
  if (data.response?.status_details?.error?.message) return data.response.status_details.error.message;
  if (typeof data.error === "string") return data.error;
  if (typeof data.message === "string") return data.message;
  return null;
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

function nativeImageSseResponse(result) {
  return new Response(`event: done\ndata: ${JSON.stringify(result)}\n\n`, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

async function parseStream(response, log, callbacks = {}, signal) {
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  let images = [];
  let upstreamError = null;
  let assistantText = "";
  let lastEvent = null;
  let bytesReceived = 0;
  let lastProgressLogMs = 0;
  let usage = null;

  try {
    signal?.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      bytesReceived += value?.byteLength || 0;
      buffer += decoder.decode(value, { stream: true });

      let sepIdx;
      while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);

        const lines = block.split("\n");
        let eventName = null;
        let dataStr = "";
        for (const line of lines) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
        }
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

        if ((eventName === "error" || eventName === "response.failed") && dataStr) {
          let data;
          try { data = JSON.parse(dataStr); } catch {}
          const error = data?.error || data?.response?.error || data?.response?.status_details?.error || data;
          const message = extractStreamError(data) || `Codex upstream failed (${eventName})`;
          throw Object.assign(new Error(message), codexErrorDetails(error, message));
        }

        if (eventName === "response.image_generation_call.partial_image" && dataStr) {
          try {
            const data = JSON.parse(dataStr);
            if (callbacks.onPartialImage && data?.partial_image_b64) {
              callbacks.onPartialImage({ b64_json: data.partial_image_b64, index: data.partial_image_index });
            }
          } catch {}
        }

        if (eventName === "response.output_text.delta" && dataStr) {
          try {
            assistantText += JSON.parse(dataStr)?.delta || "";
          } catch {}
        }

        if (eventName === "response.output_item.done" && dataStr) {
          try {
            const data = JSON.parse(dataStr);
            const item = data?.item;
            if (item?.type === "image_generation_call") {
              if (item.result) images.push({ b64_json: item.result });
              else upstreamError = extractStreamError(item) || upstreamError;
            } else if (item?.type === "message") {
              assistantText = item.content
                ?.map((part) => (typeof part === "string" ? part : part?.text || part?.output_text))
                .filter(Boolean)
                .join(" ") || assistantText;
            }
          } catch {}
        }

        if ((eventName === "response.completed" || eventName === "response.done") && dataStr) {
          try {
            const data = JSON.parse(dataStr);
            usage = normalizeResponsesUsage(data?.response?.usage ?? data?.usage) || usage;
            const output = data?.response?.output || data?.output || [];
            const finalImages = output.filter((item) => item?.type === "image_generation_call" && item.result)
              .map((item) => ({ b64_json: item.result }));
            // Completed output repeats the earlier done items; do not append it.
            if (finalImages.length >= images.length) images = finalImages;
          } catch {}
        }
      }
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  if (!images.length) throw new Error(upstreamError || (assistantText
    ? `Codex returned text instead of an image: "${assistantText.trim().slice(0, 300)}"`
    : "Codex completed without an image. No upstream image result was provided."));
  return { created: nowSec(), data: images, ...(usage && { usage }) };
}

// SSE Response that pipes codex progress + partial + done events to client
function buildSseResponse(providerResponse, { log, onRequestSuccess, onUsage, signal: requestSignal }) {
  const client = new AbortController();
  const signal = requestSignal ? AbortSignal.any([requestSignal, client.signal]) : client.signal;
  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      const send = (event, data) => {
        controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      try {
        const result = await withImageSignal(signal, async () => {
          const result = await parseStream(providerResponse, log, {
            onProgress: (info) => send("progress", info),
            onPartialImage: (info) => send("partial_image", info),
          }, signal);
          if (result.usage && onUsage) await onUsage(result.usage);
          signal.throwIfAborted();
          if (onRequestSuccess) await onRequestSuccess();
          return result;
        });
        if (!client.signal.aborted) send("done", result);
      } catch (err) {
        if (!client.signal.aborted) {
          const cancelled = signal.aborted && signal.reason?.name !== "TimeoutError";
          const status = cancelled ? HTTP_STATUS.REQUEST_TIMEOUT : signal.aborted ? HTTP_STATUS.GATEWAY_TIMEOUT : HTTP_STATUS.BAD_GATEWAY;
          send("error", buildErrorBody(status, err?.message, cancelled ? { code: "request_cancelled" } : upstreamErrorDetails(err)).error);
        }
      } finally {
        if (!client.signal.aborted) controller.close();
      }
    },
    cancel(reason) { client.abort(reason); },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
      "Access-Control-Allow-Origin": "*",
    },
  });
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
  // Only for tool-hosted GPT Image requests: a *-image virtual model was asked for by name.
  buildFallbackBody: (requestBody, status, errorText) => {
    const isHostedToolRequest = requestBody?.model === CODEX_IMAGES_MAIN_MODEL && requestBody.tools?.[0]?.model;
    if (status !== 400 || !isHostedToolRequest || !CODEX_MODEL_UNSUPPORTED_RE.test(errorText)) return null;
    return { ...requestBody, model: CODEX_IMAGES_FALLBACK_MAIN_MODEL };
  },
  errorDetails: codexErrorDetails,
  async parseResponse(response, options) {
    const { log, streamToClient, onRequestSuccess, onUsage, requestBody, signal } = options;
    if (requestBody?.prompt && !requestBody?.input) {
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error("Codex Images API returned invalid JSON.");
      }
      const data = Array.isArray(payload?.data) ? payload.data : [];
      if (!data.some((item) => item?.b64_json || item?.url)) {
        const error = payload?.error;
        const message = error?.message || "Codex Images API returned no image.";
        throw Object.assign(new Error(message), codexErrorDetails(error, message));
      }
      const usage = normalizeResponsesUsage(payload.usage);
      const result = { created: payload.created || nowSec(), data, ...(usage && { usage }) };
      if (usage && onUsage) await onUsage(usage);
      signal?.throwIfAborted();
      if (streamToClient) {
        if (onRequestSuccess) await onRequestSuccess();
        return { sseResponse: nativeImageSseResponse(result) };
      }
      return result;
    }

    if (streamToClient) return { sseResponse: buildSseResponse(response, options) };
    const result = await parseStream(response, log, {}, signal);
    if (result.usage && onUsage) await onUsage(result.usage);
    return result;
  },
  normalize: (responseBody) => responseBody,
};

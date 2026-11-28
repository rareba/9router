import { ERROR_TYPES, DEFAULT_ERROR_MESSAGES, QUOTA_ERROR_CODES } from "../config/errorConfig.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";

/**
 * Build OpenAI-compatible error response body
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @param {object} [details] - Validated public error fields
 * @returns {object} Error response object
 */
export function buildErrorBody(statusCode, message, details = null) {
  const errorInfo = ERROR_TYPES[statusCode] || 
    (statusCode >= 500 
      ? { type: "server_error", code: "internal_server_error" }
      : { type: "invalid_request_error", code: "" });

  return {
    error: {
      message: message || DEFAULT_ERROR_MESSAGES[statusCode] || "An error occurred",
      type: errorInfo.type,
      code: errorInfo.code,
      ...upstreamErrorDetails(details),
      ...(Number.isFinite(details?.resets_at) && details.resets_at > 0 && { resets_at: details.resets_at }),
    }
  };
}

/**
 * Create error Response object (for non-streaming)
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @returns {Response} HTTP Response object
 */
export function errorResponse(statusCode, message, extraHeaders = null, details = null) {
  return new Response(JSON.stringify(buildErrorBody(statusCode, message, details)), {
    status: statusCode,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      ...extraHeaders
    }
  });
}

/**
 * Write error to SSE stream (for streaming)
 * @param {WritableStreamDefaultWriter} writer - Stream writer
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 */
export async function writeStreamError(writer, statusCode, message) {
  const errorBody = buildErrorBody(statusCode, message);
  const encoder = new TextEncoder();
  await writer.write(encoder.encode(`data: ${JSON.stringify(errorBody)}\n\n`));
}

export function upstreamErrorDetails(error) {
  const details = {};
  for (const key of ["code", "type", "param"]) {
    const value = error?.[key];
    if (typeof value === "string" && /^[\w.[\]-]{1,128}$/.test(value)) details[key] = value;
  }
  return details;
}

export const isQuotaError = (error) => QUOTA_ERROR_CODES.has(error?.code) || QUOTA_ERROR_CODES.has(error?.type);

export function parseQuotaError(error, upstreamStatus) {
  const status = HTTP_STATUS.RATE_LIMITED;
  if (upstreamStatus !== status && !isQuotaError(error)) return null;
  const now = Date.now();
  const absolute = typeof error?.resets_at === "number" ? Math.ceil(error.resets_at * 1000) : 0;
  const relative = typeof error?.resets_in_seconds === "number" ? now + Math.ceil(error.resets_in_seconds * 1000) : 0;
  const resetsAtMs = [absolute, relative].find((ms) => Number.isSafeInteger(ms) && ms > now);
  const message = typeof error?.message === "string" && error.message.trim() ? error.message : DEFAULT_ERROR_MESSAGES[status];
  return { status, message, resetsAtMs };
}

/**
 * Parse upstream provider error response
 * @param {Response} response - Fetch response from provider
 * @param {object} [executor] - Optional executor with parseError() override for provider-specific parsing
 * @param {object} [options] - Set quotaOnly to restrict executor overrides to quota failures
 * @returns {Promise<{statusCode: number, message: string, resetsAtMs?: number, details: object}>}
 */
export async function parseUpstreamError(response, executor = null, { quotaOnly = false } = {}) {
  let bodyText = "";
  try {
    bodyText = await response.text();
  } catch {
    bodyText = "";
  }

  let json;
  try { json = JSON.parse(bodyText); } catch {}
  const details = upstreamErrorDetails(json?.error ?? json);

  // Let executor-specific parser extract provider-specific fields (e.g. codex resetsAtMs)
  const quota = response.status === HTTP_STATUS.RATE_LIMITED || isQuotaError(details);
  if (typeof executor?.parseError === "function" && (!quotaOnly || quota)) {
    try {
      const parsed = executor.parseError(response, bodyText);
      if (parsed && typeof parsed === "object") {
        const msg = parsed.message || DEFAULT_ERROR_MESSAGES[response.status] || `Upstream error: ${response.status}`;
        return { statusCode: parsed.status || response.status, message: msg, resetsAtMs: parsed.resetsAtMs, details };
      }
    } catch { /* fall through to default parsing */ }
  }

  const message = json?.error?.message || json?.message || json?.error || bodyText;
  const messageStr = typeof message === "string" ? message : JSON.stringify(message);
  const finalMessage = messageStr || DEFAULT_ERROR_MESSAGES[response.status] || `Upstream error: ${response.status}`;

  return { statusCode: response.status, message: finalMessage, details };
}

/**
 * Create error result for chatCore handler
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @param {number} [resetsAtMs] - Optional precise cooldown expiry (ms epoch) for provider-specific quota errors
 * @returns {{ success: false, status: number, error: string, response: Response, resetsAtMs?: number, details?: object }}
 */
export function createErrorResult(statusCode, message, resetsAtMs, extraHeaders = null, details = null) {
  return {
    success: false,
    status: statusCode,
    error: message,
    resetsAtMs,
    ...(details && { details }),
    response: errorResponse(statusCode, message, extraHeaders, details)
  };
}

/**
 * Create unavailable response when all accounts are rate limited
 * @param {number} statusCode - Original error status code
 * @param {string} message - Error message (without retry info)
 * @param {string} retryAfter - ISO timestamp when earliest account becomes available
 * @param {string} retryAfterHuman - Human-readable retry info e.g. "reset after 30s"
 * @returns {Response}
 */
export function unavailableResponse(statusCode, message, retryAfter, retryAfterHuman, extraHeaders = null, details = null) {
  const retryAfterSec = Math.max(Math.ceil((new Date(retryAfter).getTime() - Date.now()) / 1000), 1);
  if (details) return errorResponse(statusCode, message, { ...extraHeaders, "Retry-After": String(retryAfterSec), "Access-Control-Expose-Headers": "Retry-After" }, details);
  const msg = `${message} (${retryAfterHuman})`;
  return new Response(
    JSON.stringify({ error: { message: msg } }),
    {
      status: statusCode,
      headers: {
        ...extraHeaders,
        "Content-Type": "application/json",
        // Intentionally mis-cased to prevent duplicate headers
        "retry-after": String(retryAfterSec)
      }
    }
  );
}

/**
 * Format provider error with context
 * @param {Error} error - Original error
 * @param {string} provider - Provider name
 * @param {string} model - Model name
 * @param {number|string} statusCode - HTTP status code or error code
 * @returns {string} Formatted error message
 */
export function formatProviderError(error, provider, model, statusCode) {
  const code = statusCode || error.code || "FETCH_FAILED";
  const message = error.message || "Unknown error";
  // Expose low-level cause (e.g. UND_ERR_SOCKET, ECONNRESET, ETIMEDOUT) for diagnosing fetch failures
  const causeCode = error.cause?.code;
  const causeMsg = error.cause?.message;
  const causeStr = causeCode || causeMsg ? ` (cause: ${[causeCode, causeMsg].filter(Boolean).join(": ")})` : "";
  return `[${code}]: ${message}${causeStr}`;
}

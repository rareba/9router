// Shared helpers for image provider adapters
import { setTimeout as delay } from "node:timers/promises";
import { fetchImageAsBase64 } from "../../translator/concerns/image.js";

export { withImageSignal } from "../../utils/withImageSignal.js";

export const POLL_INTERVAL_MS = 1500;
export const POLL_TIMEOUT_MS = 120000;

export const sleep = (ms, signal) => delay(ms, undefined, { signal });

// Map OpenAI size to provider-specific aspect ratio
export function sizeToAspectRatio(size) {
  if (!size || typeof size !== "string") return "1:1";
  const map = {
    "1024x1024": "1:1",
    "1024x1792": "9:16",
    "1792x1024": "16:9",
    "1024x1536": "2:3",
    "1536x1024": "3:2",
  };
  return map[size] || "1:1";
}

export async function urlToBase64(url, signal) {
  const image = await fetchImageAsBase64(url, { signal, followRedirects: true });
  signal?.throwIfAborted();
  if (!image) throw new Error("Failed to fetch a public image");
  return image.url.slice(image.url.indexOf(",") + 1);
}

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}

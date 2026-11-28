// Build a base64 data URI from mime + base64 payload
export function encodeDataUri(mimeType, base64) {
  return `data:${mimeType};base64,${base64}`;
}

// Parse a base64 data URI → { mimeType, base64 }, or null if not a data URI.
// [\s\S] tolerates newlines inside the base64 payload.
const DATA_URI_RE = /^data:([^;]+);base64,([\s\S]+)$/;
export function parseDataUri(url) {
  if (typeof url !== "string") return null;
  const m = url.match(DATA_URI_RE);
  return m ? { mimeType: m[1], base64: m[2] } : null;
}

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { MAX_IMAGE_BYTES, MAX_IMAGE_REDIRECTS, FETCH_TIMEOUT_MS, IMAGE_SIGNATURES, BLOCKED_HOSTS, NON_PUBLIC_IMAGE_SUBNETS } from "../../config/mediaConfig.js";
import { fetchPinned } from "../../utils/proxyFetch.js";
import { withImageSignal } from "../../utils/withImageSignal.js";

const blocked = new BlockList();
for (const [family, ranges] of Object.entries(NON_PUBLIC_IMAGE_SUBNETS)) {
  for (const range of ranges) {
    const [address, prefix] = range.split("/");
    blocked.addSubnet(address, Number(prefix), family);
  }
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

function isPublicIp({ address, family }) {
  if (isIP(address) !== family) return false;
  if (family === 4) return !blocked.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

async function resolvePinnedIps(hostname) {
  if (BLOCKED_HOSTS.has(hostname.replace(/\.$/, ""))) return null;
  const address = hostname.replace(/^\[|\]$/g, "");
  const family = isIP(address);
  const records = family ? [{ address, family }] : await lookup(hostname, { all: true });
  return records.length && records.every(isPublicIp) ? records : null;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// Verify buffer magic bytes match a known image signature; return its mime or null.
function detectImageMime(buf) {
  for (const { sig, offset, mime, verifyWebp } of IMAGE_SIGNATURES) {
    if (buf.length < offset + sig.length) continue;
    let match = true;
    for (let i = 0; i < sig.length; i++) {
      if (buf[offset + i] !== sig[i]) { match = false; break; }
    }
    if (!match) continue;
    // WEBP: RIFF....WEBP — bytes 8..11 must be "WEBP".
    if (verifyWebp && !(buf.length >= 12 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50)) continue;
    return mime;
  }
  return null;
}

/**
 * Fetch a remote image URL and return it as a base64 data URI.
 * Hardened against SSRF (private/metadata IPs), memory DoS (size cap),
 * and disguised non-image payloads (magic-byte verification).
 * Returns null on any failure or rejection.
 *
 * @param {string} imageUrl - HTTP(S) URL of the image
 * @param {object} options - { signal, timeoutMs, maxBytes, followRedirects }
 * @returns {Promise<{url: string, mimeType: string}|null>}
 */
export async function fetchImageAsBase64(imageUrl, options = {}) {
  const { signal, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_IMAGE_BYTES, followRedirects = false } = options;
  if (typeof imageUrl !== "string") return null;

  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const fetchSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let url = new URL(imageUrl);
    let response;
    for (let hop = 0; ; hop++) {
      if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
      const addresses = await withImageSignal(fetchSignal, () => resolvePinnedIps(url.hostname));
      if (!addresses) return null;
      response = await fetchPinned(url, addresses, fetchSignal);
      if (response.ok) break;
      void response.body?.cancel().catch(() => {});
      const location = REDIRECT_STATUSES.has(response.status) && response.headers.get("location");
      if (!followRedirects || !location || hop >= MAX_IMAGE_REDIRECTS) return null;
      url = new URL(location, url);
    }
    if (!response.body) return null;

    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }

    const buf = Buffer.concat(chunks, total);
    const mimeType = detectImageMime(buf);
    return mimeType ? { url: encodeDataUri(mimeType, buf.toString("base64")), mimeType } : null;
  } catch {
    return null;
  }
}

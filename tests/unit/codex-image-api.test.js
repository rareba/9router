import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";

const state = vi.hoisted(() => ({}));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({}),
  getProviderConnections: async ({ provider }) => state.accounts.filter((account) => account.provider === provider),
  getProviderConnectionById: async (id) => state.accounts.find((account) => account.id === id),
  updateProviderConnection: async (id, update) => {
    state.updates.push(update);
    return Object.assign(state.accounts.find((account) => account.id === id), update);
  },
  getComboByName: async (name) => name === "image-combo" ? { models: state.models } : null,
  getModelAliases: async () => state.aliases,
  getProviderNodes: async () => [],
  getProxyPools: async () => [],
  validateApiKey: async () => null,
}));
vi.mock("@/models", () => ({ getProxyPoolById: async () => null }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: async ({ tokens }) => state.usage.push(tokens) }));
vi.mock("open-sse/translator/concerns/image.js", () => ({ fetchImageAsBase64: (...args) => state.download(...args) }));
vi.mock("open-sse/executors/index.js", async () => {
  const { CodexExecutor } = await import("../../open-sse/executors/codex.js");
  const codex = new CodexExecutor();
  return { getExecutor: (provider) => provider === "codex" ? codex : null };
});

import { POST } from "../../src/app/api/v1/images/generations/route.js";
import { getExecutor } from "open-sse/executors/index.js";
import { withImageSignal } from "open-sse/handlers/imageProviders/_base.js";
import { refreshWithRetry } from "open-sse/services/tokenRefresh.js";
import { buildErrorBody } from "open-sse/utils/error.js";

const account = (id) => ({ id, provider: "codex", providerSpecificData: { chatgptAccountId: id } });
const data = ["first", "second"].map((text) => ({ b64_json: Buffer.from(text).toString("base64") }));
const upstreamUsage = { input_tokens: 12, output_tokens: 34, total_tokens: 46 };
const usage = { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 };
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const native = () => Response.json({ created: 123, data, usage: upstreamUsage });
const event = (type, body) => `event: ${type}\ndata: ${JSON.stringify(body)}\n\n`;
const readEvent = async (response, type) => {
  const frame = (await response.text()).split("\n\n").find((block) => block.startsWith(`event: ${type}\n`));
  assert.ok(frame, `missing ${type} event`);
  return JSON.parse(frame.split("\ndata: ")[1]);
};
const items = data.map(({ b64_json }) => ({ type: "image_generation_call", result: b64_json }));
const completed = () => new Response(items.map((item) => event("response.output_item.done", { item })).join("") +
  event("response.completed", { response: { output: items, usage: upstreamUsage } }));
const post = (body = {}, options = {}) => POST(new Request(`http://localhost/v1/images/generations${options.binary ? "?response_format=binary" : ""}`, {
  method: "POST",
  headers: options.stream ? { Accept: "text/event-stream" } : {},
  signal: options.signal,
  body: JSON.stringify({ model: "cx/gpt-image-2.5", prompt: "draw a cat", ...body }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  Object.assign(state, { accounts: [account("a")], models: [], aliases: {}, replies: [], calls: [], updates: [], usage: [] });
  state.download = () => assert.fail("Unexpected image download");
  vi.stubGlobal("fetch", async (target, init) => {
    state.calls.push({ target, ...init, body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body });
    assert.ok(state.replies.length, `unexpected upstream call: ${target}`);
    return state.replies.shift()(init);
  });
});

test("native edits forward arrays of references, return all images and persist reported usage", async () => {
  state.replies.push(native);
  const response = await post({ images: ["YQ==", { image_url: "https://example.invalid/image.png" }], image: ["Yg=="] });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { created: 123, data, usage });
  assert.match(state.calls[0].target, /\/images\/edits$/);
  assert.deepEqual(state.calls[0].body.images.map(({ image_url }) => image_url), [
    "data:image/png;base64,YQ==", "https://example.invalid/image.png", "data:image/png;base64,Yg==",
  ]);
  assert.deepEqual(state.usage, [usage]);
  assert.equal((await post({ images: [{ image_url: 123 }] })).status, 400);
  assert.equal(state.calls.length, 1);
});

test("native SSE done and binary carry the same usage without changing image bytes", async () => {
  state.replies.push(native, native, () => Response.json({ data }));
  assert.deepEqual(await readEvent(await post({}, { stream: true }), "done"), { created: 123, data, usage });
  const binary = await post({}, { binary: true, stream: true });
  assert.equal(binary.headers.get("content-type"), "image/png");
  assert.equal(binary.headers.get("access-control-expose-headers"), "X-Image-Usage");
  assert.deepEqual(JSON.parse(binary.headers.get("x-image-usage")), usage);
  assert.equal(await binary.text(), "first");
  assert.equal((await post({}, { binary: true })).headers.get("x-image-usage"), null);
  assert.deepEqual(state.usage, [usage, usage]);
});

test("Responses delivers all images once in JSON and in a combo stream", async () => {
  const model = "cx/gpt-6-sol-image";
  state.models = [model, "cx/gpt-image-2.5"];
  state.replies.push(completed, completed);
  const result = await (await post({ model, images: ["YQ==", "Yg=="] })).json();
  assert.deepEqual({ data: result.data, usage: result.usage }, { data, usage });
  assert.deepEqual(state.calls[0].body.input[0].content.filter(({ type }) => type === "input_image")
    .map(({ image_url }) => image_url), ["data:image/png;base64,YQ==", "data:image/png;base64,Yg=="]);
  const done = await readEvent(await post({ model: "image-combo" }, { stream: true }), "done");
  assert.deepEqual({ data: done.data, usage: done.usage }, { data, usage });
  assert.equal(state.calls.length, 2);
});

test("quota errors expose the provider reset across account and combo exhaustion", async () => {
  const now = 1_700_000_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  state.accounts.push(account("b"));
  state.models = ["cx/gpt-image-2.5"];
  const resets_at = now / 1000 + 73;
  const error = { type: "usage_limit_reached", message: "Quota exhausted" };
  state.replies.push(
    () => Response.json({ error: { ...error, resets_at } }, { status: 429 }),
    () => Response.json({ error: { ...error, resets_in_seconds: 90 } }, { status: 429 }),
  );
  const response = await post({ model: "image-combo" });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "73");
  assert.equal(response.headers.get("access-control-expose-headers"), "Retry-After");
  const { error: reported } = await response.json();
  assert.equal(reported.code, "usage_limit_reached");
  assert.equal(reported.resets_at, resets_at);
  assert.deepEqual(state.calls.map(({ headers }) => headers["chatgpt-account-id"]), ["a", "b"]);
  const later = await post();
  assert.equal(later.headers.get("retry-after"), "73");
  assert.equal((await later.json()).error.resets_at, resets_at);
  assert.equal(state.calls.length, 2);
});

test("unsupported models do not cycle or lock accounts; combo model fallback stays enabled", async () => {
  state.accounts.push(account("b"));
  state.models = ["cx/gpt-6-sol-image", "cx/gpt-image-2.5"];
  const error = { message: "Model unavailable", code: "unsupported_model", type: "invalid_request_error", param: "model" };
  const rejected = () => Response.json({ error }, { status: 404 });
  state.replies.push(rejected, rejected, native);
  const response = await post({ model: state.models[0] });
  assert.equal(response.status, 404);
  const { error: reported } = await response.json();
  assert.deepEqual({ ...reported, message: error.message }, error);
  assert.equal(state.calls.length, 1);
  assert.equal((await post({ model: "image-combo" })).status, 200);
  assert.deepEqual(state.calls.map(({ headers }) => headers["chatgpt-account-id"]), ["a", "a", "a"]);
});

test("response.failed machine fields survive both JSON and SSE", async () => {
  const error = { message: "Invalid image", type: "invalid_request_error", code: "invalid_value", param: "input[0]" };
  const failed = () => new Response(event("response.failed", { response: { error } }));
  state.replies.push(failed, failed);
  const body = { model: "cx/gpt-6-sol-image" };
  assert.deepEqual(await readEvent(await post(body, { stream: true }), "error"), error);
  const response = await post(body);
  assert.equal(response.status, 502);
  const { message, ...fields } = (await response.json()).error;
  assert.doesNotMatch(message, /Invalid image/);
  assert.deepEqual(fields, { type: error.type, code: error.code, param: error.param });
});

function deadline() {
  const controller = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  return () => controller.abort(new DOMException("Deadline expired", "TimeoutError"));
}

test("deadline covers account fallback and a stalled upstream body", async () => {
  state.accounts.push(account("b"));
  const expire = deadline();
  state.replies.push(
    () => Response.json({ error: { message: "Rate limit" } }, { status: 429 }),
    () => new Response(new ReadableStream({ pull: expire }, { highWaterMark: 0 })),
  );
  const response = await post();
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error.code, "gateway_timeout");
  assert.deepEqual(state.calls.map(({ headers }) => headers["chatgpt-account-id"]), ["a", "b"]);
  assert.ok(state.calls.every(({ signal }) => signal?.aborted));
});

test("deadline after SSE headers emits a terminal error and cancels the upstream reader", async () => {
  const expire = deadline();
  let cancelled = false;
  state.replies.push(() => new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  const response = await post({ model: "cx/gpt-6-sol-image" }, { stream: true });
  expire();
  assert.equal((await readEvent(response, "error")).code, "gateway_timeout");
  assert.ok(cancelled);
});

test.each([false, true])("a bare alias cooldown cannot extend the Codex deadline (earlier quota failure: %s)", async (limited) => {
  const expire = deadline();
  state.aliases = { "image-alias": "cx/gpt-image-2.5" };
  state.models = ["image-alias", "cx/gpt-6-sol-image"];
  if (limited) {
    state.models.unshift("cx/gpt-5.6-terra-image");
    state.replies.push(() => Response.json({ error: { type: "usage_limit_reached", resets_in_seconds: 73 } }, { status: 429 }));
  }
  state.replies.push(() => {
    setImmediate(expire);
    return Response.json({ error: { message: "Request not allowed" } }, { status: 503 });
  }, native);
  const response = await post({ model: "image-combo" });
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error.code, "gateway_timeout");
  assert.equal(response.headers.get("Retry-After"), null);
  assert.equal(state.calls.length, limited ? 2 : 1);
});

test("cancelling the downstream SSE body cancels upstream without marking success", async () => {
  const client = new AbortController();
  const cancelled = deferred();
  const reading = deferred();
  state.accounts[0].lastError = "previous failure";
  state.replies.push(() => new Response(new ReadableStream({
    pull() { reading.resolve(); },
    cancel() { cancelled.resolve(); },
  }, { highWaterMark: 0 })));
  const response = await post({ model: "cx/gpt-6-sol-image" }, { stream: true, signal: client.signal });
  await reading.promise;
  await response.body.cancel();
  await cancelled.promise;
  assert.equal(client.signal.aborted, false);
  assert.equal(state.calls.length, 1);
  assert.deepEqual(state.usage, []);
  assert.deepEqual(state.updates, []);
});

test("a completed stream returns without EOF and deduplicates by identity, not bytes", async () => {
  let cancelled = false;
  const [first, second] = [{ ...items[0], id: "a" }, { ...items[0] }];
  state.replies.push(() => new Response(new ReadableStream({
    start(controller) {
      const frames = [first, first, second, second].map((item) => event("response.output_item.done", {
        item, ...(item === second && { output_index: 1 }),
      }));
      frames.push(event("response.completed", { response: { output: [first, second], usage: upstreamUsage } }));
      controller.enqueue(new TextEncoder().encode(frames.join("")));
    },
    cancel() { cancelled = true; },
  })));
  const response = await post({ model: "cx/gpt-6-sol-image" });
  const result = await response.json();
  assert.deepEqual(result.data, [data[0], data[0]]);
  assert.deepEqual(result.usage, usage);
  assert.ok(cancelled);
});

test("deadline aborts a stalled URL-backed binary download without recording usage", async () => {
  const expire = deadline();
  const started = deferred();
  let cancelled = false;
  const url = "https://example.invalid/image.png";
  state.replies.push(() => Response.json({ data: [{ url }], usage: upstreamUsage }));
  state.download = (target, { signal }) => new Promise((resolve) => {
    assert.equal(target, url);
    signal.addEventListener("abort", () => { cancelled = true; resolve(null); }, { once: true });
    started.resolve();
  });
  const pending = post({}, { binary: true });
  await started.promise;
  expire();
  assert.equal((await pending).status, 504);
  assert.equal(state.calls.length, 1);
  assert.ok(cancelled);
  assert.deepEqual(state.usage, []);
});

test("combo falls through an HTTP 200 SSE rejection and replays the successful member", async () => {
  state.models = ["cx/gpt-6-sol-image", "cx/gpt-5.6-terra-image"];
  const error = { code: "unsupported_model", message: "Unavailable model" };
  const partial = event("response.image_generation_call.partial_image", { partial_image_b64: "YQ==", partial_image_index: 0 });
  state.replies.push(
    () => new Response(event("response.failed", { response: { error } })),
    async () => new Response(partial + await completed().text()),
  );
  const response = await post({ model: "image-combo" }, { stream: true });
  const output = await response.text();
  assert.equal(response.status, 200);
  assert.match(output, /event: partial_image/);
  assert.match(output, /event: done/);
  assert.doesNotMatch(output, /event: error/);
  assert.deepEqual(state.calls.map(({ body }) => body.model), ["gpt-6-sol", "gpt-5.6-terra"]);
  assert.deepEqual(state.usage, [usage]);
});

test("exhausted combo keeps the earliest member's quota envelope", async () => {
  const now = 1_700_000_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  state.models = ["cx/gpt-image-2.5", "cx/gpt-6-sol-image"];
  for (const seconds of [90, 30]) {
    state.replies.push(() => Response.json({ error: { type: "usage_limit_reached", resets_in_seconds: seconds } }, { status: 429 }));
  }
  const response = await post({ model: "image-combo" });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "30");
  assert.equal((await response.json()).error.resets_at, now / 1000 + 30);
});

test("exhausted combo reports remaining time to the earliest reset after a slow member", async () => {
  const start = 1_700_000_000_000;
  let now = start;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  state.models = ["cx/gpt-image-2.5", "cx/gpt-6-sol-image"];
  const limited = (resets_in_seconds) => Response.json({ error: { type: "usage_limit_reached", resets_in_seconds } }, { status: 429 });
  state.replies.push(() => limited(90), () => {
    now += 40_000;
    return limited(75);
  });
  const response = await post({ model: "image-combo" });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "50");
  assert.equal((await response.json()).error.resets_at, start / 1000 + 90);
});

test("structured quota codes outrank unsupported-model wording; generic 404 still rotates", async () => {
  state.accounts.push(account("b"), account("c"));
  state.replies.push(
    () => Response.json({ error: { code: "rate_limit_exceeded", message: "model is not supported when using Codex" } }, { status: 429 }),
    () => Response.json({ error: { message: "Not found" } }, { status: 404 }),
    native,
  );
  assert.equal((await post()).status, 200);
  assert.deepEqual(state.calls.map(({ headers }) => headers["chatgpt-account-id"]), ["a", "b", "c"]);
});

test("account locks never persist or replay an upstream message", async () => {
  vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
  const message = "upstream-only test marker";
  state.replies.push(() => Response.json({ error: { message, code: "rate_limit_exceeded" } }, { status: 429 }));
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await post();
    assert.equal(response.status, 429);
    const { error } = await response.json();
    assert.equal(error.code, "rate_limit_exceeded");
    assert.match(error.message, /Rate limit exceeded/);
    assert.doesNotMatch(error.message, /upstream-only test marker/);
  }
  assert.equal(state.calls.length, 1);
  const stored = state.accounts[0];
  assert.equal(stored.lastError, "Rate limit exceeded");
  assert.equal(stored["error_modelLock_gpt-image-2.5"].message, stored.lastError);
  assert.deepEqual(buildErrorBody(429, message, { code: "limited", message: "untrusted", extra: "ignore", resets_at: 123 }).error, {
    message, code: "limited", type: "rate_limit_error", resets_at: 123,
  });
});

for (const [modelSeconds, accountSeconds, code] of [[-10, 90, "account_limit"], [30, 90, "account_limit"], [90, 30, "model_limit"]]) {
  test(`uses the blocking lock (model ${modelSeconds}s, account ${accountSeconds}s)`, async () => {
    const now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const connection = state.accounts[0];
    for (const [key, seconds, lockCode] of [["modelLock_gpt-image-2.5", modelSeconds, "model_limit"], ["modelLock___all", accountSeconds, "account_limit"]]) {
      const until = new Date(now + seconds * 1000).toISOString();
      connection[key] = until;
      connection[`error_${key}`] = { until, status: 429, details: { code: lockCode } };
    }
    const response = await post();
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("Retry-After"), "90");
    assert.equal((await response.json()).error.code, code);
    assert.equal(state.calls.length, 0);
  });
}

test("a lock without matching error metadata returns 503, not another model's 401", async () => {
  const now = 1_700_000_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  const connection = state.accounts[0];
  Object.assign(connection, {
    "modelLock_gpt-image-2.5": new Date(now + 45_000).toISOString(),
    "modelLock_gpt-6-sol-image": new Date(now + 120_000).toISOString(),
    errorCode: 401,
    lastError: "different model authentication error",
  });
  for (const stale of [false, true]) {
    if (stale) connection["error_modelLock_gpt-image-2.5"] = { until: new Date(now - 1000).toISOString(), status: 401 };
    const response = await post();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Retry-After"), "45");
    const { error } = await response.json();
    assert.equal(error.code, "service_unavailable");
    assert.doesNotMatch(error.message, /different model authentication error/);
  }
  assert.equal(state.calls.length, 0);
});

test("retry timing ignores a locked Free account but includes an attempted paid account", async () => {
  let now = 1_700_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const free = account("free");
  free.providerSpecificData.chatgptPlanType = "free";
  free["modelLock_gpt-image-2.5"] = new Date(now + 5000).toISOString();
  state.accounts[0].providerSpecificData.chatgptPlanType = "plus";
  state.accounts.unshift(free);
  state.replies.push(() => Response.json({ error: { type: "usage_limit_reached", resets_in_seconds: 73 } }, { status: 429 }));
  const response = await post();
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "73");
  assert.deepEqual(state.calls.map(({ headers }) => headers["chatgpt-account-id"]), ["a"]);

  now += 73_000;
  state.replies.push(native);
  assert.equal((await post()).status, 200);
  assert.deepEqual(state.calls.map(({ headers }) => headers["chatgpt-account-id"]), ["a", "a"]);
});

test("capped locks keep provider resets; combo ranking and Retry-After use local expiry", async () => {
  const start = 1_700_000_000_000;
  let now = start;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  state.models = ["cx/gpt-image-2.5", "cx/gpt-6-sol-image"];
  const upstreamReset = start / 1000 + 5 * 3600;
  const limited = (resets_at) => Response.json({ error: { type: "usage_limit_reached", message: "Quota exhausted", resets_at } }, { status: 429 });
  state.replies.push(() => limited(upstreamReset), () => {
    now += 60_000;
    return limited(start / 1000 + 3600);
  });
  for (const model of ["image-combo", "cx/gpt-image-2.5"]) {
    const response = await post({ model });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("Retry-After"), "1740");
    assert.equal((await response.json()).error.resets_at, upstreamReset);
  }
  assert.equal(state.calls.length, 2);
});

test("synchronous abort and throw are both observed", async () => {
  const controller = new AbortController();
  await assert.rejects(withImageSignal(controller.signal, () => {
    controller.abort();
    throw new Error("after abort");
  }), { name: "AbortError" });
});

test("aborting OAuth backoff settles without waiting for another attempt", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const pending = refreshWithRetry(async () => {
    attempts++;
    return null;
  }, 2, null, controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  assert.equal(await Promise.race([pending, new Promise((resolve) => setImmediate(resolve, "pending"))]), null);
  assert.equal(attempts, 1);
});

test("cancelled waiter does not retry or discard shared OAuth rotation", async () => {
  Object.assign(state.accounts[0], { accessToken: "old", refreshToken: "original", lastRefreshAt: new Date().toISOString() });
  const client = new AbortController();
  const joined = deferred();
  const rotation = deferred();
  const executor = getExecutor("codex");
  const refresh = executor.refreshCredentials.bind(executor);
  let waiters = 0;
  vi.spyOn(executor, "refreshCredentials").mockImplementation((...args) => {
    const pending = refresh(...args);
    if (++waiters === 2) joined.resolve();
    return pending;
  });
  const unauthorized = () => Response.json({ error: { message: "Expired" } }, { status: 401 });
  const bothRequests = deferred();
  state.replies.push(() => bothRequests.promise.then(unauthorized), () => {
    bothRequests.resolve();
    return unauthorized();
  }, () => rotation.promise, native);
  const cancelled = post({}, { signal: client.signal });
  const survivor = post();
  try {
    await joined.promise;
    client.abort();
    assert.equal((await cancelled).status, 408);
  } finally {
    rotation.resolve(Response.json({ access_token: "fresh", refresh_token: "rotated", expires_in: 3600 }));
  }
  const response = await survivor;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { created: 123, data, usage });
  assert.deepEqual(state.calls.map(({ body, headers }) => body?.grant_type ?? headers.authorization), [
    "Bearer old", "Bearer old", "refresh_token", "Bearer fresh",
  ]);
  assert.equal(state.accounts[0].refreshToken, "rotated");
});

test("client cancellation does not retry and cancels a running stream", async () => {
  const client = new AbortController();
  let cancelled = false;
  state.replies.push(() => new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  const response = await post({ model: "cx/gpt-6-sol-image" }, { stream: true, signal: client.signal });
  client.abort();
  assert.equal((await readEvent(response, "error")).code, "request_cancelled");
  assert.ok(cancelled);
  assert.equal(state.calls.length, 1);
});

test("only Codex members share the deadline, starting after non-Codex attempts", async () => {
  const timers = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    timers.push(controller);
    return controller.signal;
  });
  const expire = () => timers.forEach((controller) => controller.abort(new DOMException("Deadline expired", "TimeoutError")));
  state.accounts.push({ id: "openai", provider: "openai" });
  state.models = ["openai/gpt-image-1", "cx/gpt-image-2.5", "cx/gpt-6-sol-image", "openai/gpt-image-2"];
  state.replies.push(() => {
    expire();
    return Response.json({ error: { message: "Unsupported parameter" } }, { status: 400 });
  }, () => {
    expire();
    return native();
  }, native);
  const response = await post({ model: "image-combo" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { created: 123, data, usage: upstreamUsage });
  assert.deepEqual(state.calls.map(({ body }) => body.model), ["gpt-image-1", "gpt-image-2.5", "gpt-image-2"]);
  assert.equal(state.calls[2].signal, undefined);
});

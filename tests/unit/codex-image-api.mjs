import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { beforeEach, mock, test } from "node:test";

// Node 24+: node --experimental-test-module-mocks --test tests/unit/codex-image-api.mjs
const root = new URL("../../", import.meta.url);
const url = (path) => new URL(path, root).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/models") specifier = "@/models/index.js";
    if (specifier.startsWith("@/")) {
      specifier = url(`src/${specifier.slice(2)}${specifier.endsWith(".js") ? "" : ".js"}`);
    } else if (specifier.startsWith("open-sse/")) {
      specifier = url(specifier);
    }
    return nextResolve(specifier, context);
  },
});

const state = {};
const stub = (path, exports) => mock.module(url(path), { exports });
const empty = async () => null;
stub("src/lib/localDb.js", {
  getSettings: async () => ({}),
  getProviderConnections: async ({ provider }) => state.accounts.filter((account) => account.provider === provider),
  getProviderConnectionById: async (id) => state.accounts.find((account) => account.id === id),
  updateProviderConnection: async (id, update) => Object.assign(state.accounts.find((account) => account.id === id), update),
  getComboByName: async (name) => name === "image-combo" ? { models: state.models } : null,
  getModelAliases: async () => ({}),
  getProviderNodes: async () => [],
  getProxyPools: async () => [],
  validateApiKey: empty,
});
stub("src/models/index.js", { getProxyPoolById: empty });
stub("src/lib/db/repos/apiKeysRepo.js", { getApiKeyByKey: empty });
stub("src/lib/db/repos/combosRepo.js", { getCombos: async () => [] });
stub("src/lib/usageDb.js", { saveRequestUsage: async ({ tokens }) => state.usage.push(tokens) });
stub("open-sse/translator/concerns/image.js", { fetchImageAsBase64: assert.fail });
const { CodexExecutor } = await import("../../open-sse/executors/codex.js");
const codex = new CodexExecutor();
stub("open-sse/executors/index.js", { getExecutor: (provider) => provider === "codex" ? codex : null });
const { POST } = await import("../../src/app/api/v1/images/generations/route.js");

const account = (id) => ({ id, provider: "codex", providerSpecificData: { chatgptAccountId: id } });
const data = ["first", "second"].map((text) => ({ b64_json: Buffer.from(text).toString("base64") }));
const upstreamUsage = { input_tokens: 12, output_tokens: 34, total_tokens: 46 };
const usage = { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 };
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

beforeEach((t) => {
  Object.assign(state, { accounts: [account("a")], models: [], replies: [], calls: [], usage: [] });
  t.mock.method(globalThis, "fetch", async (target, init) => {
    state.calls.push({ target, ...init, body: JSON.parse(init.body) });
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

test("quota errors expose the provider reset across account and combo exhaustion", async (t) => {
  const now = 1_700_000_000_000;
  t.mock.method(Date, "now", () => now);
  state.accounts.push(account("b"));
  state.models = ["cx/gpt-image-2.5"];
  const resets_at = now / 1000 + 73;
  const error = { type: "usage_limit_reached", message: "Quota exhausted" };
  state.replies.push(
    () => Response.json({ error: { ...error, resets_at } }, { status: 429 }),
    () => Response.json({ error: { ...error, resets_in_seconds: 73 } }, { status: 429 }),
  );
  const response = await post({ model: "image-combo" });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "73");
  assert.equal(response.headers.get("access-control-expose-headers"), "Retry-After");
  const { error: reported } = await response.json();
  assert.equal(reported.code, "usage_limit_reached");
  assert.equal(reported.resets_at, resets_at);
  assert.deepEqual(state.calls.map(({ headers }) => headers["chatgpt-account-id"]), ["a", "b"]);
  assert.equal((await post()).headers.get("retry-after"), "73");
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
  assert.match(message, /Invalid image/);
  assert.deepEqual({ ...fields, message: error.message }, error);
});

function deadline(t) {
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  return () => controller.abort(new DOMException("Deadline expired", "TimeoutError"));
}

test("deadline covers account fallback and a stalled upstream body", { timeout: 2000 }, async (t) => {
  state.accounts.push(account("b"));
  const expire = deadline(t);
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

test("deadline after SSE headers emits a terminal error and cancels the upstream reader", { timeout: 2000 }, async (t) => {
  const expire = deadline(t);
  let cancelled = false;
  state.replies.push(() => new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  const response = await post({ model: "cx/gpt-6-sol-image" }, { stream: true });
  expire();
  assert.equal((await readEvent(response, "error")).code, "gateway_timeout");
  assert.ok(cancelled);
});

test("a combo cooldown cannot extend the Codex deadline", { timeout: 2000 }, async (t) => {
  const expire = deadline(t);
  state.models = ["cx/gpt-image-2.5", "cx/gpt-6-sol-image"];
  state.replies.push(() => {
    t.mock.method(console, "log", (line) => {
      if (line.includes("waiting 5000ms before next")) expire();
    });
    return Response.json({ error: { message: "Request not allowed" } }, { status: 503 });
  });
  const response = await post({ model: "image-combo" });
  assert.equal(response.status, 504);
  assert.equal(state.calls.length, 1);
});

test("client cancellation does not retry and cancels a running stream", { timeout: 2000 }, async () => {
  const client = new AbortController();
  let cancelled = false;
  state.replies.push(() => new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  const response = await post({ model: "cx/gpt-6-sol-image" }, { stream: true, signal: client.signal });
  client.abort();
  assert.equal((await readEvent(response, "error")).code, "request_cancelled");
  assert.ok(cancelled);
  assert.equal(state.calls.length, 1);
});

test("non-Codex combo keeps its response shape and ignores the Codex deadline", async (t) => {
  deadline(t)();
  state.accounts.push({ id: "openai", provider: "openai" });
  state.models = ["openai/gpt-image-1"];
  state.replies.push(native);
  const response = await post({ model: "image-combo" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { created: 123, data, usage: upstreamUsage });
  assert.equal(state.calls[0].signal, undefined);
});

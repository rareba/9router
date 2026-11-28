import { once } from "node:events";
import { createServer } from "node:http";
import { setImmediate, setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatGptWebExecutor } from "open-sse/executors/chatgpt-web.js";
import { GeminiWebExecutor } from "open-sse/executors/gemini-web.js";
import { MuseWebExecutor } from "open-sse/executors/muse-web.js";
import { UcWebExecutor } from "open-sse/executors/uc-web.js";
import { VeoAiFreeWebExecutor } from "open-sse/executors/veoaifree-web.js";
import { resetGeminiBrowserLeaseForTests } from "open-sse/executors/gemini-web/browserLease.js";
import { handleImageGenerationCore } from "open-sse/handlers/imageGenerationCore.js";
import { shutdownPool } from "open-sse/services/browserPool.js";
import { runWithBrowserAbort } from "open-sse/utils/browserAbort.js";

const load = vi.hoisted(() => vi.fn());
vi.mock("open-sse/services/lazyRuntime.js", () => ({ loadRuntimeDep: load }));
vi.mock("open-sse/services/obscura.js", () => ({ connectObscuraBrowser: async () => null }));

const nativeFetch = globalThis.fetch;
const credentials = { apiKey: "fixture", connectionId: "fixture" };
const conversationId = "12345678-1234-1234-1234-123456789abc";
let server;

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function start(run) {
  const controller = new AbortController();
  return {
    controller,
    finished: run(controller.signal).then(() => "completed", (error) => error?.name || error),
  };
}

async function cancel({ controller, finished }, at) {
  expect(await Promise.race([at.then(() => "started"), finished])).toBe("started");
  await setImmediate();
  controller.abort();
  const timer = new AbortController();
  try {
    expect(await Promise.race([finished, setTimeout(750, "still running", { signal: timer.signal })])).toBe("AbortError");
  } finally {
    timer.abort();
  }
}

function browserFor(context) {
  const browser = {
    isConnected: () => !browser.closed,
    newContext: vi.fn(async () => context),
    close: async () => { browser.closed = true; },
  };
  load.mockResolvedValue({ chromium: { launch: async () => browser } });
  return browser;
}

function pageWithBlockedStep() {
  const started = deferred();
  const closed = deferred();
  const page = {
    on() {},
    url: () => "about:blank",
    isClosed: () => Boolean(page.closed),
    close: async () => { page.closed = true; closed.resolve(); },
  };
  const block = async () => {
    started.resolve();
    await closed.promise;
    throw new Error("page closed");
  };
  return { page, started, block };
}

async function stalledBody(sendHeaders = true) {
  const headers = deferred();
  const requested = deferred();
  const disconnected = deferred();
  server = createServer((req, res) => {
    res.on("close", disconnected.resolve);
    if (sendHeaders) {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.write("partial image");
    }
    requested.resolve();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/image`;
  return {
    url,
    headers: headers.promise,
    requested: requested.promise,
    disconnected: disconnected.promise,
    async fetch(init) {
      const res = await nativeFetch(url, { signal: init.signal });
      headers.resolve();
      return res;
    },
  };
}

beforeEach(() => {
  load.mockReset().mockRejectedValue(new Error("unexpected runtime load"));
  vi.stubEnv("NINEROUTER_BROWSER_POOL", "true");
  vi.stubGlobal("fetch", (url) => { throw new Error(`unexpected fixture URL: ${url}`); });
});

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    server = undefined;
  }
  await shutdownPool("test");
  await resetGeminiBrowserLeaseForTests();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function chatGptFetch({ browser, image, submitted }) {
  vi.stubGlobal("fetch", async (url, init) => {
    switch (new URL(url).pathname) {
      case "/api/auth/session": return Response.json({ accessToken: "fixture" });
      case "/backend-api/sentinel/chat-requirements/prepare": return Response.json({ prepare_token: "fixture" });
      case "/backend-api/sentinel/chat-requirements":
        return browser ? new Response("Turnstile required", { status: 403 }) : Response.json({});
      case "/backend-api/f/conversation/prepare": return Response.json({});
      case "/backend-api/f/conversation":
        submitted?.resolve();
        return new Response(JSON.stringify({ conversation_id: conversationId, ...(image && { asset: "file-service://fixture" }) }));
      case "/backend-api/files/fixture/download": return Response.json({ url: "https://fixture.invalid/image" });
      case "/image": return image.fetch(init);
      default: throw new Error(`unexpected fixture URL: ${url}`);
    }
  });
}

it.each(["run", "close"])("browser cancellation rejects while %s is stalled", async (phase) => {
  const running = deferred();
  const resumeRun = deferred();
  const closing = deferred();
  const resumeClose = deferred();
  const cleanupFinished = deferred();
  const close = vi.fn(async () => {
    closing.resolve();
    await resumeClose.promise;
    cleanupFinished.resolve();
    if (phase === "run") throw new Error("late close failure");
  });
  const request = start((signal) => runWithBrowserAbort(signal, { close }, async () => {
    running.resolve();
    if (phase === "run") {
      await resumeRun.promise;
      throw new Error("late run failure");
    }
    return "image";
  }, { keepOpen: phase === "run" }));
  try {
    await cancel(request, (phase === "run" ? running : closing).promise);
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    resumeRun.resolve();
    resumeClose.resolve();
  }
  await cleanupFinished.promise;
  await setImmediate();
  expect(close).toHaveBeenCalledTimes(1);
});

it.each([false, true])("browser success preserves resource ownership with keepOpen=%s", async (keepOpen) => {
  const controller = new AbortController();
  let closed = false;
  const close = vi.fn(async () => {
    await setImmediate();
    closed = true;
  });
  await expect(runWithBrowserAbort(controller.signal, { close }, () => "image", { keepOpen })).resolves.toBe("image");
  expect(closed).toBe(!keepOpen);
  controller.abort();
  await setImmediate();
  expect(close).toHaveBeenCalledTimes(keepOpen ? 0 : 1);
});

it("ChatGPT Web abandons a shared launch wait without cancelling a surviving request", async () => {
  chatGptFetch({ browser: true });
  const { page, started, block } = pageWithBlockedStep();
  page.goto = block;
  const context = { newPage: vi.fn(async () => page), close: page.close };
  const browser = browserFor(context);
  const launched = deferred();
  const launchStarted = deferred();
  load.mockResolvedValue({ chromium: { launch: () => { launchStarted.resolve(); return launched.promise; } } });
  const run = (signal) => new ChatGptWebExecutor().generateMedia({ prompt: "paper boat", credentials, signal });
  const first = start(run);
  const second = start(run);
  try {
    await cancel(first, launchStarted.promise);
    expect(context.newPage).not.toHaveBeenCalled();
    launched.resolve(browser);
    await cancel(second, started.promise);
    expect(context.newPage).toHaveBeenCalledTimes(1);
    expect(page.closed).toBe(true);
    expect(browser.isConnected()).toBe(true);
  } finally {
    launched.resolve(browser);
    first.controller.abort();
    second.controller.abort();
  }
});

it.each(["browser", "context"])("Gemini Web disposes a %s that finishes acquiring after abort", async (phase) => {
  const acquiring = deferred();
  const acquired = deferred();
  const closed = deferred();
  const context = { newPage: vi.fn(), close: async () => closed.resolve() };
  const browser = browserFor(context);
  const acquire = () => { acquiring.resolve(); return acquired.promise; };
  if (phase === "browser") {
    browser.close = async () => closed.resolve();
    load.mockResolvedValue({ chromium: { launch: acquire } });
  } else {
    browser.newContext.mockImplementation(acquire);
  }
  const request = start((signal) => new GeminiWebExecutor().generateMedia({
    prompt: "paper boat", credentials: { apiKey: "__Secure-1PSID=fixture" }, signal,
  }));
  try {
    await cancel(request, acquiring.promise);
  } finally {
    acquired.resolve(phase === "browser" ? browser : context);
  }
  await closed.promise;
  expect(context.newPage).not.toHaveBeenCalled();
  if (phase === "context") expect(browser.isConnected()).toBe(true);
});

it.each(["navigation", "readiness", "download"])("Gemini Web cancels %s and closes its private context", async (phase) => {
  const { page, started, block } = pageWithBlockedStep();
  page.goto = phase === "navigation" ? block : async () => {};
  page.locator = () => ({ count: async () => 1 });
  page.waitForSelector = phase === "readiness" ? block : async () => ({ click: async () => {} });
  page.keyboard = { insertText: async () => {}, press: async () => {} };
  page.waitForTimeout = async () => {};
  page.evaluate = async (script, url) => url ? block() : {
    count: 1, images: [{ src: "blob:fixture", w: 128, h: 128 }],
  };
  const close = vi.fn(page.close);
  browserFor({ addCookies: async () => {}, newPage: async () => page, close });
  await cancel(start((signal) => handleImageGenerationCore({
    body: { prompt: "paper boat" }, modelInfo: { provider: "gemini-web" },
    credentials: { apiKey: "__Secure-1PSID=fixture" }, signal,
  })), started.promise);
  expect(page.closed).toBe(true);
  expect(close).toHaveBeenCalledTimes(1);
});

it.each(["navigation", "readiness", "input download"])("Muse Web closes its page on abort during %s", async (phase) => {
  const image = phase === "input download" ? await stalledBody() : null;
  vi.stubGlobal("fetch", (url, init) => {
    if (new URL(url).pathname === "/api/session") return Promise.resolve(Response.json({}));
    if (url === "https://fixture.invalid/image" && image) return image.fetch(init);
    throw new Error(`unexpected fixture URL: ${url}`);
  });
  const { page, started, block } = pageWithBlockedStep();
  page.goto = phase === "navigation" ? block : async () => {};
  page.evaluate = phase === "readiness" ? block : async () => ({ ready: true });
  browserFor({ addCookies: async () => {}, newPage: async () => page, close: page.close });
  await cancel(start((signal) => new MuseWebExecutor().generateMedia({
    kind: "video", prompt: "paper boat", credentials: { apiKey: "hatch_sess=fixture" },
    images: image ? ["https://fixture.invalid/image"] : undefined, signal,
  })), image?.headers ?? started.promise);
  expect(page.closed).toBe(true);
  if (image) await image.disconnected;
});

it("ChatGPT Web stops the image polling wait", async () => {
  const submitted = deferred();
  chatGptFetch({ submitted });
  await cancel(start((signal) => new ChatGptWebExecutor().generateMedia({ prompt: "paper boat", credentials, signal })), submitted.promise);
});

it("UC stops waiting to poll the image URL", async () => {
  const submitted = deferred();
  vi.stubGlobal("fetch", async (url) => {
    const path = new URL(url).pathname;
    if (path === "/v1/client") return Response.json({ sessions: [{ id: "fixture", status: "active" }] });
    if (path === "/v1/client/sessions/fixture/tokens") return Response.json({ jwt: "fixture" });
    if (path !== "/v2/image-gen") throw new Error(`unexpected fixture URL: ${url}`);
    submitted.resolve();
    return Response.json({ url: "https://fixture.invalid/image" });
  });
  await cancel(start((signal) => new UcWebExecutor().generateMedia({
    prompt: "paper boat", credentials: { apiKey: "__client=fixture" }, signal,
  })), submitted.promise);
});

it.each(["chatgpt-web", "veoaifree-web"])("%s abort disconnects a response body after headers", async (provider) => {
  const image = await stalledBody();
  if (provider === "chatgpt-web") {
    chatGptFetch({ image });
  } else {
    vi.stubGlobal("fetch", (url, init) => {
      if (new URL(url).pathname === "/") return Promise.resolve(new Response('"nonce":"abc"'));
      if (new URL(url).pathname === "/wp-admin/admin-ajax.php") return image.fetch(init);
      throw new Error(`unexpected fixture URL: ${url}`);
    });
  }
  await cancel(start((signal) => handleImageGenerationCore({
    body: { prompt: "paper boat" }, modelInfo: { provider }, credentials, signal,
  })), image.headers);
  await image.disconnected;
});

it("Grok abandons runtime acquisition without issuing the cancelled HTTP request", async () => {
  const { grokTlsFetch } = await import("open-sse/services/grokTlsClient.js");
  const loading = deferred();
  const loaded = deferred();
  const fetch = vi.fn();
  load.mockImplementation(() => { loading.resolve(); return loaded.promise; });
  try {
    await cancel(start((signal) => grokTlsFetch("https://fixture.invalid/image", { signal })), loading.promise);
  } finally {
    loaded.resolve({ createSession: async () => ({ fetch }) });
  }
  await setImmediate();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["headers", "body"])("Grok abort disconnects a stalled %s read", async (phase) => {
  vi.resetModules();
  const { grokTlsFetch } = await import("open-sse/services/grokTlsClient.js");
  const wreq = await import("wreq-js");
  const fixture = await stalledBody(phase === "body");
  const headers = deferred();
  let session;
  load.mockResolvedValue({
    async createSession(options) {
      session = await wreq.createSession(options);
      return {
        async fetch(url, init) {
          const response = await session.fetch(url, init);
          headers.resolve();
          return response;
        },
      };
    },
  });
  try {
    await cancel(start((signal) => grokTlsFetch(fixture.url, { signal })),
      phase === "body" ? headers.promise : fixture.requested);
    await fixture.disconnected;
  } finally {
    await session?.close();
  }
});

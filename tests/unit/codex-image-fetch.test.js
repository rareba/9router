import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import net from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import * as proxyFetchModule from "../../open-sse/utils/proxyFetch.js";

const records = vi.hoisted(() => [{ address: "93.184.216.34", family: 4 }]);
vi.mock("node:dns/promises", () => ({ lookup: async () => records }));

const HOST = "image.example";
const LOOPBACK = "127.0.0.1";
const JPEG = Buffer.alloc(1024 * 1024, "fixture");
JPEG.set([0xff, 0xd8, 0xff]);
const INLINED = `data:image/jpeg;base64,${JPEG.toString("base64")}`;
const DATA_URI = "data:image/png;base64,iVBORw0KGgo=";
const requests = [];
const server = createServer((req, res) => {
  requests.push(req.url);
  if (req.url === "/broken.jpg") res.destroy();
  else res.end(JPEG);
});
const url = (path = "/image.jpg") => `http://${HOST}:${server.address().port}${path}`;
const connect = net.connect;

beforeAll(async () => {
  server.listen(0, LOOPBACK);
  await once(server, "listening");
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  requests.length = 0;
  vi.stubEnv("NO_PROXY", HOST);
  vi.stubEnv("no_proxy", HOST);
  vi.spyOn(net, "connect").mockImplementation((options) => {
    assert.equal(options.host, HOST);
    assert.equal(Number(options.port), server.address().port);
    // Translate only the validated fixture address at the socket boundary.
    return connect({ ...options, lookup(host, opts, done) {
      options.lookup(host, opts, (err, address, family) => {
        if (err) return done(err);
        assert.deepEqual(opts.all ? address : [{ address, family }], records);
        done(null, opts.all ? [{ address: LOOPBACK, family: 4 }] : LOOPBACK, 4);
      });
    } });
  });
});
afterEach(() => {
  server.closeAllConnections();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function imageBody(url, detail) {
  return { input: [{ role: "user", content: [{ type: "image_url", image_url: { url, detail } }] }] };
}

it("downloads a 1 MiB remote image and inlines its bytes and detail", async () => {
  const body = imageBody(url(), "high");
  await new CodexExecutor().prefetchImages(body);
  expect(body.input[0].content).toEqual([{ type: "input_image", image_url: INLINED, detail: "high" }]);
  expect(requests).toEqual(["/image.jpg"]);
});

it("passes through an existing data URI without downloading it", async () => {
  const body = imageBody(DATA_URI);
  await new CodexExecutor().prefetchImages(body);
  expect(body.input[0].content).toEqual([{ type: "input_image", image_url: DATA_URI, detail: "auto" }]);
  expect(requests).toEqual([]);
});

it("keeps the original URL when the image connection fails", async () => {
  const original = url("/broken.jpg");
  const body = imageBody(original);
  await new CodexExecutor().prefetchImages(body);
  expect(body.input[0].content).toEqual([{ type: "input_image", image_url: original, detail: "auto" }]);
  expect(requests).toEqual(["/broken.jpg"]);
});

it("sends inlined image bytes to the Codex upstream", async () => {
  const sent = [];
  vi.spyOn(proxyFetchModule, "proxyAwareFetch").mockImplementation(async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response();
  });
  await new CodexExecutor().execute({
    model: "gpt-5.3-codex",
    body: imageBody(url()),
    stream: true,
    credentials: {},
  });
  expect(sent).toHaveLength(1);
  expect(sent[0].input[0].content).toEqual([{ type: "input_image", image_url: INLINED, detail: "auto" }]);
  expect(requests).toEqual(["/image.jpg"]);
});

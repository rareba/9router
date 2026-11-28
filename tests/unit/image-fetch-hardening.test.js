import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import net from "node:net";
import tls from "node:tls";
import forge from "node-forge";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { urlToBase64 } from "../../open-sse/handlers/imageProviders/_base.js";
import { fetchImageAsBase64 } from "../../open-sse/translator/concerns/image.js";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup }));

const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const LOOPBACK = "127.0.0.1";
const PRIMARY = "image.example";
const CDN = "cdn.example";
const publicIps = { [PRIMARY]: "93.184.216.34", [CDN]: "93.184.216.35" };
const connect = net.connect;
const sockets = new Set();
const routes = new Map();
const requests = [];
const dials = [];
const tunnels = [];
let securePort;
function serveImage(req, res) {
  requests.push(req.headers.host + req.url);
  const reply = routes.get(req.url);
  if (reply) reply(res);
  else res.end(PNG);
}
const server = createServer(serveImage);
const port = () => server.address().port;
const url = (host = PRIMARY, path = "/image.png") => `http://${host}:${port()}${path}`;
const redirect = (target) => (res) => res.writeHead(302, { Location: target }).end();

server.on("connection", (socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
});
server.on("connect", (req, socket, head) => {
  tunnels.push(req.url);
  const originPort = [port(), securePort].find((port) => port &&
    Object.values(publicIps).some((address) => req.url === `${address}:${port}`));
  if (!originPort || req.headers.host !== req.url) {
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    return;
  }
  // Serve the synthetic origin locally; never dial the CONNECT authority.
  const origin = connect(originPort, LOOPBACK, () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) origin.write(head);
    socket.pipe(origin).pipe(socket);
  });
  origin.on("error", () => socket.destroy());
  socket.on("close", () => origin.destroy());
});

beforeAll(async () => {
  server.listen(0, LOOPBACK);
  await once(server, "listening");
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  routes.clear();
  requests.length = dials.length = tunnels.length = 0;
  lookup.mockReset().mockImplementation(async (host) => [{ address: publicIps[host] || "10.0.0.1", family: 4 }]);
  for (const name of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
    vi.stubEnv(name, "");
  }
  vi.spyOn(net, "connect").mockImplementation((options) => {
    assert.equal(Number(options.port), port());
    if (options.host === LOOPBACK) return connect(options);
    assert.equal(typeof options.lookup, "function", "direct transport must pin DNS");
    return connect({
      ...options,
      // Observe the address handed to TCP, then route only the fixture locally.
      lookup(host, opts, done) {
        options.lookup(host, opts, (error, address, family) => {
          if (error) return done(error);
          const records = opts.all ? address : [{ address, family }];
          dials.push(...records.map((record) => record.address));
          if (!publicIps[host] || records.some((record) => record.address !== publicIps[host])) {
            return done(new Error("Unexpected fixture address"));
          }
          done(null, opts.all ? [{ address: LOOPBACK, family: 4 }] : LOOPBACK, 4);
        });
      },
    });
  });
});
afterEach(() => {
  for (const socket of sockets) socket.destroy();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([false, true])("downloads through validated redirect hops (proxy: %s)", async (proxy) => {
  if (proxy) vi.stubEnv("HTTP_PROXY", url(LOOPBACK, "/"));
  routes.set("/start", redirect(url(CDN, "/image.png?version=2")));
  await expect(urlToBase64(url(PRIMARY, "/start"))).resolves.toBe(PNG.toString("base64"));
  expect(requests).toEqual([`${PRIMARY}:${port()}/start`, `${CDN}:${port()}/image.png?version=2`]);
  expect(dials).toEqual(proxy ? [] : Object.values(publicIps));
  expect(tunnels).toEqual(proxy ? Object.values(publicIps).map((address) => `${address}:${port()}`) : []);
});

it.each([false, true])("refuses a redirect to a nonpublic destination (proxy: %s)", async (proxy) => {
  if (proxy) vi.stubEnv("HTTP_PROXY", url(LOOPBACK, "/"));
  routes.set("/start", redirect(url("private.example")));
  await expect(urlToBase64(url(PRIMARY, "/start"))).rejects.toThrow();
  expect(requests).toEqual([`${PRIMARY}:${port()}/start`]);
  expect(dials).toEqual(proxy ? [] : [publicIps[PRIMARY]]);
  expect(tunnels).toEqual(proxy ? [`${publicIps[PRIMARY]}:${port()}`] : []);
});

it("uses origin TLS identity after CONNECT and does not retry a certificate failure", async () => {
  const { pki } = forge;
  const keys = pki.rsa.generateKeyPair(2048);
  const certificate = pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  certificate.setSubject([{ name: "commonName", value: PRIMARY }]);
  certificate.setIssuer(certificate.subject.attributes);
  certificate.setExtensions([{ name: "subjectAltName", altNames: [{ type: 2, value: PRIMARY }] }]);
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 60_000);
  certificate.sign(keys.privateKey, forge.md.sha256.create());
  const cert = pki.certificateToPem(certificate);
  const names = [];
  const origin = createHttpsServer({ cert, key: pki.privateKeyToPem(keys.privateKey) }, (req, res) => {
    names.push(req.socket.servername);
    serveImage(req, res);
  });
  try {
    origin.listen(0, LOOPBACK);
    await once(origin, "listening");
    securePort = origin.address().port;
    vi.stubEnv("HTTPS_PROXY", url(LOOPBACK, "/"));
    // Trust the fixture certificate without disabling real TLS verification.
    const tlsConnect = tls.connect;
    const handshake = vi.spyOn(tls, "connect").mockImplementation((options) => {
      assert.ok(options.socket, "fixture TLS must use the CONNECT tunnel");
      return tlsConnect({ ...options, ca: cert });
    });
    await expect(urlToBase64(`https://${PRIMARY}:${securePort}/image.png`)).resolves.toBe(PNG.toString("base64"));
    await expect(urlToBase64(`https://${CDN}:${securePort}/image.png`)).rejects.toThrow();
    expect(handshake).toHaveBeenCalledTimes(2);
    expect(tunnels).toEqual(Object.values(publicIps).map((address) => `${address}:${securePort}`));
    expect(names).toEqual([PRIMARY]);
    expect(requests).toEqual([`${PRIMARY}:${securePort}/image.png`]);
  } finally {
    securePort = undefined;
    await new Promise((resolve) => {
      origin.close(resolve);
      origin.closeAllConnections();
    });
  }
});

it("stops a redirect loop", async () => {
  routes.set("/loop", (res) => requests.length <= 21 ? redirect("/loop")(res) : res.end(PNG));
  await expect(urlToBase64(url(PRIMARY, "/loop"))).rejects.toThrow();
  expect(requests).toHaveLength(21);
});

it("rejects unsafe or mixed DNS records before connecting", async () => {
  const publicRecord = { address: publicIps[PRIMARY], family: 4 };
  for (const records of [[{ address: "::1", family: 6 }], [publicRecord, { address: "10.0.0.1", family: 4 }]]) {
    lookup.mockResolvedValueOnce(records);
    await expect(fetchImageAsBase64(url())).resolves.toBeNull();
  }
  for (const target of [url(LOOPBACK), url("localhost"), url("169.254.169.254"), "ftp://image.example/image.png", "data:image/png;base64,cc"]) {
    await expect(fetchImageAsBase64(target)).resolves.toBeNull();
  }
  expect(dials).toEqual([]);
  expect(requests).toEqual([]);
});

it("rejects an oversized image, non-image bytes, and a failed HTTP response", async () => {
  routes.set("/large", (res) => res.end(Buffer.concat([PNG, Buffer.alloc(128)])));
  routes.set("/text", (res) => res.end("not a picture"));
  routes.set("/missing", (res) => res.writeHead(404).end(PNG));
  await expect(fetchImageAsBase64(url(PRIMARY, "/large"), { maxBytes: 100 })).resolves.toBeNull();
  await expect(urlToBase64(url(PRIMARY, "/text"))).rejects.toThrow();
  await expect(urlToBase64(url(PRIMARY, "/missing"))).rejects.toThrow();
  expect(requests).toHaveLength(3);
});

it("does not go direct when an unsupported proxy is configured", async () => {
  vi.stubEnv("HTTP_PROXY", `socks5://${LOOPBACK}:${port()}`);
  await expect(urlToBase64(url())).rejects.toThrow();
  expect(dials).toEqual([]);
  expect(tunnels).toEqual([]);
  expect(requests).toEqual([]);
});

it("applies the deadline while reading an unfinished image body", async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  routes.set("/stalled", (res) => {
    res.write(PNG);
    deadline.abort(new DOMException("Image deadline expired", "TimeoutError"));
  });
  await expect(fetchImageAsBase64(url(PRIMARY, "/stalled"))).resolves.toBeNull();
  expect(requests).toEqual([`${PRIMARY}:${port()}/stalled`]);
});

it("cancels a download while DNS is pending", async () => {
  const client = new AbortController();
  const started = new Promise((resolve) => lookup.mockImplementationOnce(() => {
    resolve();
    return new Promise(() => {});
  }));
  const pending = urlToBase64(url(), client.signal);
  await started;
  client.abort();
  await expect(pending).rejects.toBe(client.signal.reason);
  expect(requests).toEqual([]);
});

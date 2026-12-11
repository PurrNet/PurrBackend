import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createOutboundHttp, isPublicAddress, OutboundError, outboundUrlProblem, type Resolve } from "../src/outbound/http.ts";

// A certificate for "functions.example.test" made only for these tests (test/fixtures/outbound). Its key is public:
// it proves nothing anywhere else.
const CERT = readFileSync(new URL("./fixtures/outbound/test-only.pem", import.meta.url), "utf8");
const KEY = readFileSync(new URL("./fixtures/outbound/test-only.key", import.meta.url), "utf8");
const HOST = "functions.example.test";

type Handler = (body: string, request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) => void;

async function startServer(handler: Handler): Promise<{ server: Server; port: number; requests: number }> {
  const state = { server: undefined as unknown as Server, port: 0, requests: 0 };
  state.server = createServer({ cert: CERT, key: KEY }, (request, response) => {
    state.requests++;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => handler(Buffer.concat(chunks).toString("utf8"), request, response));
  });
  await new Promise<void>((resolve) => state.server.listen(0, "127.0.0.1", resolve));
  state.port = (state.server.address() as AddressInfo).port;
  return state;
}

function stop(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

/** A resolver that answers loopback and counts its lookups; the test lets loopback through on purpose. */
function loopbackResolver(): { resolve: Resolve; lookups: string[] } {
  const lookups: string[] = [];
  return {
    lookups,
    resolve: async (host) => {
      lookups.push(host);
      return [{ address: "127.0.0.1", family: 4 }];
    },
  };
}

const allowLoopback = (address: string) => address === "127.0.0.1";

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof OutboundError, `expected an OutboundError, got ${String(error)}`);
    return error.reason;
  }
  assert.fail("expected a refusal");
}

test("private, loopback, link-local and other non-public addresses are never public", () => {
  for (const address of [
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255",
    "192.0.0.8", "192.0.2.1", "192.168.1.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1",
    "240.0.0.1", "255.255.255.255",
    "::", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "fc00::1",
    "fdaa:0:1::2", "fe80::1", "fec0::1", "ff02::1", "2001:db8::1", "2001::1", "2002:a00:1::1", "3fff::1",
    "not an address", "",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test("ordinary public addresses are public", () => {
  for (const address of ["8.8.8.8", "1.1.1.1", "66.241.124.66", "172.32.0.1", "2a09:8280:1::213:7eb2:0", "2606:4700::1111"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test("only https URLs without credentials, on 443 or a port above 1024, are called", async () => {
  const outbound = createOutboundHttp({ resolve: async () => [{ address: "8.8.8.8", family: 4 }] });
  const call = (url: string) => outbound({ method: "POST", url, body: "{}" });
  assert.equal(await refusal(call("http://functions.example.test/purr")), "scheme");
  assert.equal(await refusal(call("ftp://functions.example.test/purr")), "scheme");
  assert.equal(await refusal(call("https://user:pass@functions.example.test/purr")), "credentials");
  assert.equal(await refusal(call("https://functions.example.test:22/purr")), "port");
  assert.equal(await refusal(call("https://functions.example.test:1024/purr")), "port");
  assert.equal(await refusal(call("not a url")), "invalid_url");
});

test("a name that resolves to a private address is refused before any connection", async () => {
  const outbound = createOutboundHttp({ resolve: async () => [{ address: "10.0.0.5", family: 4 }] });
  assert.equal(await refusal(outbound({ method: "POST", url: "https://functions.example.test/purr" })), "blocked_address");
});

test("a name with one private address among public ones is refused (no picking the good one)", async () => {
  const outbound = createOutboundHttp({
    resolve: async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ],
  });
  assert.equal(await refusal(outbound({ method: "POST", url: "https://functions.example.test/purr" })), "blocked_address");
});

test("an address written in the URL is checked like a resolved one", async () => {
  const outbound = createOutboundHttp({ resolve: async () => assert.fail("a literal address needs no lookup") });
  for (const url of ["https://127.0.0.1/purr", "https://[::1]/purr", "https://[::ffff:10.0.0.1]/purr", "https://169.254.169.254/"]) {
    assert.equal(await refusal(outbound({ method: "GET", url })), "blocked_address", url);
  }
});

test("a name that does not resolve is refused as unresolvable", async () => {
  const outbound = createOutboundHttp({ resolve: async () => [] });
  assert.equal(await refusal(outbound({ method: "GET", url: "https://functions.example.test/" })), "unresolvable");
  const failing = createOutboundHttp({
    resolve: async () => {
      throw new Error("ENOTFOUND");
    },
  });
  assert.equal(await refusal(failing({ method: "GET", url: "https://functions.example.test/" })), "unresolvable");
});

test("the connection goes to the address that was checked: the name is looked up once (no DNS rebinding)", async () => {
  const target = await startServer((body, request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ got: body, host: request.headers.host }));
  });
  try {
    const { resolve, lookups } = loopbackResolver();
    const outbound = createOutboundHttp({ resolve, isAllowed: allowLoopback, ca: CERT });
    const answer = await outbound({
      method: "POST",
      url: `https://${HOST}:${target.port}/purr`,
      headers: { "content-type": "application/json" },
      body: '{"a":1}',
    });
    assert.equal(answer.status, 200);
    assert.deepEqual(JSON.parse(answer.body.toString("utf8")), { got: '{"a":1}', host: `${HOST}:${target.port}` });
    assert.deepEqual(lookups, [HOST]);
  } finally {
    await stop(target.server);
  }
});

test("the certificate is checked against the name, not the address", async () => {
  const target = await startServer((_body, _request, response) => response.end("ok"));
  try {
    const outbound = createOutboundHttp({
      resolve: async () => [{ address: "127.0.0.1", family: 4 }],
      isAllowed: allowLoopback,
      ca: CERT,
    });
    assert.equal(await refusal(outbound({ method: "GET", url: `https://other.example.test:${target.port}/` })), "connect_failed");
  } finally {
    await stop(target.server);
  }
});

test("a certificate the system does not trust is refused", async () => {
  const target = await startServer((_body, _request, response) => response.end("ok"));
  try {
    const outbound = createOutboundHttp({ resolve: loopbackResolver().resolve, isAllowed: allowLoopback });
    assert.equal(await refusal(outbound({ method: "GET", url: `https://${HOST}:${target.port}/` })), "connect_failed");
  } finally {
    await stop(target.server);
  }
});

test("a redirect is answered as it came, never followed", async () => {
  const target = await startServer((_body, _request, response) => {
    response.writeHead(302, { location: "https://169.254.169.254/latest/meta-data/" });
    response.end();
  });
  try {
    const outbound = createOutboundHttp({ resolve: loopbackResolver().resolve, isAllowed: allowLoopback, ca: CERT });
    const answer = await outbound({ method: "GET", url: `https://${HOST}:${target.port}/` });
    assert.equal(answer.status, 302);
    assert.equal(target.requests, 1);
  } finally {
    await stop(target.server);
  }
});

test("an answer larger than the cap is refused, whether it says so up front or not", async () => {
  const declared = await startServer((_body, _request, response) => {
    response.writeHead(200, { "content-length": "2000" });
    response.end("x".repeat(2000));
  });
  const streamed = await startServer((_body, _request, response) => {
    response.writeHead(200);
    response.write("x".repeat(600));
    response.end("x".repeat(600));
  });
  try {
    const outbound = createOutboundHttp({ resolve: loopbackResolver().resolve, isAllowed: allowLoopback, ca: CERT, maxBytes: 1000 });
    assert.equal(await refusal(outbound({ method: "GET", url: `https://${HOST}:${declared.port}/` })), "too_large");
    assert.equal(await refusal(outbound({ method: "GET", url: `https://${HOST}:${streamed.port}/` })), "too_large");
  } finally {
    await stop(declared.server);
    await stop(streamed.server);
  }
});

test("an endpoint that does not answer in time is given up on", async () => {
  const target = await startServer(() => {
    // never answers
  });
  try {
    const outbound = createOutboundHttp({ resolve: loopbackResolver().resolve, isAllowed: allowLoopback, ca: CERT, timeoutMs: 200 });
    const started = Date.now();
    assert.equal(await refusal(outbound({ method: "GET", url: `https://${HOST}:${target.port}/` })), "timeout");
    assert.ok(Date.now() - started < 2000);
  } finally {
    await stop(target.server);
  }
});

test("a call may ask for its own deadline and cap, never beyond the helper's hard limits", async () => {
  const slow = await startServer((_body, _request, response) => setTimeout(() => response.end("x".repeat(1500)), 400));
  const fast = await startServer((_body, _request, response) => response.end("x".repeat(1500)));
  try {
    const outbound = createOutboundHttp({ resolve: loopbackResolver().resolve, isAllowed: allowLoopback, ca: CERT, timeoutMs: 5000, maxBytes: 4000 });
    const slowUrl = `https://${HOST}:${slow.port}/`;
    const fastUrl = `https://${HOST}:${fast.port}/`;
    assert.equal(await refusal(outbound({ method: "GET", url: slowUrl, timeoutMs: 150 })), "timeout", "its own, shorter deadline");
    assert.equal((await outbound({ method: "GET", url: slowUrl })).body.length, 1500, "the helper's deadline otherwise");
    assert.equal(await refusal(outbound({ method: "GET", url: fastUrl, maxBytes: 1000 })), "too_large", "its own, smaller cap");
    assert.equal((await outbound({ method: "GET", url: fastUrl })).body.length, 1500, "the helper's cap otherwise");
    const capped = createOutboundHttp({ resolve: loopbackResolver().resolve, isAllowed: allowLoopback, ca: CERT, timeoutMs: 150, maxBytes: 1000 });
    assert.equal(await refusal(capped({ method: "GET", url: slowUrl, timeoutMs: 60_000 })), "timeout", "never longer than the helper's");
    assert.equal(await refusal(capped({ method: "GET", url: fastUrl, maxBytes: 1_000_000 })), "too_large", "never larger than the helper's");
  } finally {
    await stop(slow.server);
    await stop(fast.server);
  }
});

test("local development lets plain http reach this machine, and nothing else changes", async () => {
  const local = await new Promise<import("node:http").Server>((resolve) => {
    const server = createHttpServer((_request, response) => response.end("local"));
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
  try {
    const port = (local.address() as AddressInfo).port;
    const strict = createOutboundHttp();
    assert.equal(await refusal(strict({ method: "GET", url: `http://127.0.0.1:${port}/` })), "scheme");
    assert.equal(await refusal(strict({ method: "GET", url: `https://127.0.0.1:${port}/` })), "blocked_address");
    const dev = createOutboundHttp({ localDevelopment: true });
    assert.equal((await dev({ method: "GET", url: `http://127.0.0.1:${port}/` })).body.toString(), "local");
    assert.equal((await dev({ method: "GET", url: `http://localhost:${port}/` })).body.toString(), "local");
    // Still never another machine over http, nor a private address by any scheme.
    assert.equal(await refusal(dev({ method: "GET", url: "http://example.com/" })), "scheme");
    assert.equal(await refusal(dev({ method: "GET", url: "http://10.0.0.5/" })), "scheme");
    assert.equal(await refusal(dev({ method: "GET", url: "https://10.0.0.5/" })), "blocked_address");
    assert.equal(outboundUrlProblem(`http://127.0.0.1:${port}/`), "scheme");
    assert.equal(outboundUrlProblem(`http://127.0.0.1:${port}/`, { localDevelopment: true }), null);
    assert.equal(outboundUrlProblem("http://example.com/", { localDevelopment: true }), "scheme");
  } finally {
    await new Promise((resolve) => local.close(resolve));
  }
});

test("a refusal never carries the URL, its query or a header", async () => {
  const outbound = createOutboundHttp({ resolve: async () => [{ address: "10.0.0.1", family: 4 }] });
  try {
    await outbound({ method: "GET", url: "https://functions.example.test/purr?token=hunter2", headers: { authorization: "Bearer hunter2" } });
    assert.fail("expected a refusal");
  } catch (error) {
    assert.ok(!String((error as Error).message).includes("hunter2"));
    assert.ok(!String((error as Error).message).includes("functions.example.test"));
  }
});

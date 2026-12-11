import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { App } from "../src/app.ts";
import { startServer } from "../src/server.ts";

// Stopping the HTTP server on a deploy: a request already running is answered, within a bound.

/** An app whose every request waits until `release` is called. */
function slowApp() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const app = {
    fetch: async () => {
      started();
      await released;
      return new Response(JSON.stringify({ done: true }), { headers: { "content-type": "application/json" } });
    },
  } as unknown as App;
  return { app, release, running };
}

function get(port: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/", agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

test("stopping the server lets a request already running finish and answer", async () => {
  const { app, release, running } = slowApp();
  const { server, stop } = await startServer(app, { port: 0, host: "127.0.0.1" });
  const port = (server.address() as AddressInfo).port;
  const answer = get(port);
  await running;
  const stopped = stop(5_000);
  // The handler is still working after the signal: its answer must still reach the client.
  setTimeout(release, 100);
  const response = await answer;
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { done: true });
  await stopped;
  assert.equal(server.listening, false);
});

test("a failure outside the app tells the caller whom to tell: PurrNet support on PurrNet's deployment, the operator otherwise", async (t) => {
  t.mock.method(console, "error", () => {});
  const broken = { fetch: async () => { throw new Error("boom"); } } as unknown as App;
  const expected = {
    purrnet: "Something went wrong on our side, not in your request. Send it again; if it keeps failing, tell PurrNet support",
    operator: "Something went wrong on our side, not in your request. Send it again; if it keeps failing, tell the operator of this backend",
  };
  for (const support of ["purrnet", "operator", undefined] as const) {
    const { server, stop } = await startServer(broken, { port: 0, host: "127.0.0.1", ...(support ? { support } : {}) });
    const response = await get((server.address() as AddressInfo).port);
    await stop(1_000);
    assert.deepEqual([response.status, JSON.parse(response.body)], [500, { error: expected[support ?? "operator"], code: "internal_error" }], String(support));
  }
});

test("stopping the server takes no new connections", async () => {
  const { app, release } = slowApp();
  const { server, stop } = await startServer(app, { port: 0, host: "127.0.0.1" });
  const port = (server.address() as AddressInfo).port;
  release();
  await stop(1_000);
  await assert.rejects(get(port));
});

test("a request still running past the drain is cut off, so the process can end in time", async () => {
  const { app, release, running } = slowApp();
  const { server, stop } = await startServer(app, { port: 0, host: "127.0.0.1" });
  const port = (server.address() as AddressInfo).port;
  const answer = get(port);
  await running;
  const startedAt = Date.now();
  await stop(200);
  assert.ok(Date.now() - startedAt < 2_000, "stop waited no longer than its drain");
  await assert.rejects(answer);
  release();
});

/** An app that answers with the path it was asked for and the client address it was given. */
function echoApp() {
  return {
    fetch: async (request: Request, info: { address: string }) =>
      new Response(JSON.stringify({ path: new URL(request.url).pathname, address: info.address }), { headers: { "content-type": "application/json" } }),
  } as unknown as App;
}

function send(port: number, headers: Record<string, string>, path = "/health"): Promise<{ path: string; address: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve(JSON.parse(body)));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

test("the Host header never changes which path the app runs", async () => {
  const { server, stop } = await startServer(echoApp(), { port: 0, host: "127.0.0.1" });
  const { port } = server.address() as AddressInfo;
  try {
    assert.equal((await send(port, { host: "x/api/admin/policy?" })).path, "/health");
    assert.equal((await send(port, { host: "evil.test" }, "/api/admin/policy")).path, "/api/admin/policy");
  } finally {
    await stop(100);
  }
});

/** A server whose app answers every request with `body()`; returns its port and stop. */
async function serving(body: () => ReadableStream<Uint8Array>) {
  const app = { fetch: async () => new Response(body(), { headers: { "content-type": "application/octet-stream" } }) } as unknown as App;
  const running = await startServer(app, { port: 0, host: "127.0.0.1" });
  return { port: (running.server.address() as AddressInfo).port, stop: running.stop };
}

function getBytes(port: number): Promise<{ bytes: Buffer; complete: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const req = httpRequest({ host: "127.0.0.1", port, path: "/", agent: false }, (res) => {
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ bytes: Buffer.concat(chunks), complete: res.complete }));
      res.on("error", () => resolve({ bytes: Buffer.concat(chunks), complete: false }));
      res.on("aborted", () => resolve({ bytes: Buffer.concat(chunks), complete: false }));
    });
    req.on("error", () => resolve({ bytes: Buffer.concat(chunks), complete: false }));
    req.end();
  });
}

test("answering a request aborts nothing: no exception is built per response", async () => {
  // stream.pipeline aborted an AbortController at the end of every response, building a DOMException with a stack
  // trace each time: about 3% of the backend's CPU in a stress run (README, "Stress tests").
  const { port, stop } = await serving(() => new Response(JSON.stringify({ ok: true })).body!);
  const original = AbortController.prototype.abort;
  let aborts = 0;
  AbortController.prototype.abort = function (this: AbortController, reason?: unknown) {
    aborts++;
    return original.call(this, reason);
  };
  try {
    for (let i = 0; i < 5; i++) assert.equal((await get(port)).body, JSON.stringify({ ok: true }));
    assert.equal(aborts, 0);
  } finally {
    AbortController.prototype.abort = original;
    await stop(100);
  }
});

test("a large streamed body arrives whole and in order", async () => {
  const chunk = (i: number) => new Uint8Array(64 * 1024).fill(i % 251);
  let i = 0;
  const { port, stop } = await serving(
    () =>
      new ReadableStream({
        pull(controller) {
          if (i === 80) return controller.close(); // 5 MiB
          controller.enqueue(chunk(i++));
        },
      }),
  );
  try {
    const { bytes, complete } = await getBytes(port);
    assert.equal(complete, true);
    assert.equal(bytes.length, 80 * 64 * 1024);
    for (let n = 0; n < 80; n++) assert.equal(bytes[n * 64 * 1024], n % 251, `chunk ${n}`);
  } finally {
    await stop(100);
  }
});

test("a client that goes away stops the body being read", async () => {
  let cancelled!: () => void;
  const wasCancelled = new Promise<void>((resolve) => (cancelled = resolve));
  const { port, stop } = await serving(
    () =>
      new ReadableStream({
        pull: (controller) => controller.enqueue(new Uint8Array(16 * 1024)), // never ends: a long download
        cancel: () => cancelled(),
      }),
  );
  try {
    await new Promise<void>((resolve) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/", agent: false }, (res) => {
        res.once("data", () => {
          req.destroy();
          resolve();
        });
      });
      req.on("error", () => {});
      req.end();
    });
    await Promise.race([wasCancelled, new Promise((_, reject) => setTimeout(() => reject(new Error("the body was still read after the client left")), 3000))]);
  } finally {
    await stop(100);
  }
});

test("a body that fails part way is cut off, never finished with an error of ours appended", async () => {
  let sent = false;
  const { port, stop } = await serving(
    () =>
      new ReadableStream({
        pull(controller) {
          if (sent) return controller.error(new Error("storage went away"));
          sent = true;
          controller.enqueue(new TextEncoder().encode("partial"));
        },
      }),
  );
  try {
    const { bytes, complete } = await getBytes(port);
    assert.equal(complete, false, "a cut-off body must not look complete");
    assert.ok(!bytes.toString().includes("internal_error"), bytes.toString());
  } finally {
    await stop(100);
  }
});

test("a forwarded client address is one address: a value the client added to the chain never becomes its own key", async () => {
  const { server, stop } = await startServer(echoApp(), { port: 0, host: "127.0.0.1", clientIpHeader: "x-forwarded-for" });
  const { port } = server.address() as AddressInfo;
  try {
    assert.equal((await send(port, { "x-forwarded-for": "203.0.113.7" })).address, "203.0.113.7");
    // The proxy appends what it saw: the client's own entries come first and are never the key.
    assert.equal((await send(port, { "x-forwarded-for": "evil-123, 198.51.100.1, 203.0.113.7" })).address, "203.0.113.7");
    assert.equal((await send(port, { "x-forwarded-for": "2001:db8::1" })).address, "2001:db8::1");
    // Not an address: the connection's own address, never the text.
    for (const value of ["evil-123", "203.0.113.7, not-an-ip", "", "1.2.3.4.5"]) {
      assert.equal((await send(port, { "x-forwarded-for": value })).address, "127.0.0.1", value);
    }
  } finally {
    await stop(100);
  }
});

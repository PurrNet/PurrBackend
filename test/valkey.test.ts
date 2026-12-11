import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { after, test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import type { RateLimiter } from "../src/ports.ts";
import { createValkeyClient, parseReply, RespError, type ValkeyClient } from "../src/valkey/client.ts";
import { createValkeyRateLimiter, rateLimitKey } from "../src/valkey/rate-limiter.ts";

// The Valkey limiter without a Valkey: the protocol reader, and what happens
// when the server is gone, slow or wrong. The contract against a real Valkey
// is in production.test.ts (`npm run test:integration`).

const servers: Server[] = [];
const sockets: Socket[] = [];
const clients: ValkeyClient[] = [];
after(() => {
  // A server that never answers keeps its sockets open: end everything, or the run never exits.
  for (const client of clients) client.close();
  for (const socket of sockets) socket.destroy();
  for (const server of servers) server.close();
});

function client(options: Parameters<typeof createValkeyClient>[0]): ValkeyClient {
  const c = createValkeyClient(options);
  clients.push(c);
  return c;
}

/** A TCP server that hands every connection to `onConnection`. */
async function fakeServer(onConnection: (socket: Socket, received: string[]) => void): Promise<{ url: string; received: string[] }> {
  const received: string[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("data", (chunk) => received.push(chunk.toString("utf8")));
    socket.on("error", () => {});
    onConnection(socket, received);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { url: `redis://127.0.0.1:${port}`, received };
}

function countingFallback(): { limiter: RateLimiter; calls: () => number } {
  const memory = createMemoryRateLimiter();
  let calls = 0;
  return {
    calls: () => calls,
    limiter: {
      check(subject, limit, windowMs) {
        calls++;
        return memory.check(subject, limit, windowMs);
      },
    },
  };
}

test("the RESP reader reads every reply type and waits for a whole reply", () => {
  const read = (text: string) => parseReply(Buffer.from(text));
  assert.deepEqual(read("+OK\r\n"), { value: "OK", next: 5 });
  assert.equal(read(":42\r\n")?.value, 42);
  assert.equal(read("$5\r\nhello\r\n")?.value, "hello");
  assert.equal(read("$-1\r\n")?.value, null);
  assert.deepEqual(read("*2\r\n:3\r\n:1500\r\n")?.value, [3, 1500]);
  const error = read("-NOSCRIPT No matching script\r\n")?.value;
  assert.ok(error instanceof RespError && error.message.startsWith("NOSCRIPT"));
  for (const partial of ["", "+OK", "$5\r\nhel", "*2\r\n:3\r\n"]) assert.equal(read(partial), null, partial);
});

test("the RESP reader refuses replies no command of ours could get", () => {
  for (const bad of ["?what\r\n", "$999999999\r\n", "*99999\r\n", ":1e400\r\n"]) {
    assert.throws(() => parseReply(Buffer.from(bad)), Error, bad);
  }
});

test("a key never contains the subject, and is the same short shape for any subject", () => {
  const key = rateLimitKey("purr-backend:", "player:project:abc:scope:production:steam:7656119", 60_000);
  assert.match(key, /^purr-backend:rl:60000:[0-9a-f]{40}$/);
  assert.doesNotMatch(key, /steam|player|abc/);
  assert.equal(rateLimitKey("p:", "x".repeat(10_000), 1000).length, rateLimitKey("p:", "y", 1000).length);
  assert.notEqual(rateLimitKey("p:", "a", 1000), rateLimitKey("p:", "a", 2000));
});

test("with Valkey unreachable, requests are still limited, by this process", async () => {
  const fake = await fakeServer((socket) => socket.destroy());
  const fallback = countingFallback();
  const warnings: string[] = [];
  const limiter = createValkeyRateLimiter(client({ url: fake.url, tls: "off" }), {
    prefix: "t:",
    fallback: fallback.limiter,
    warn: (m) => warnings.push(m),
  });
  assert.equal((await limiter.check("s", 2, 60_000)).limited, false);
  assert.equal((await limiter.check("s", 2, 60_000)).limited, false);
  assert.equal((await limiter.check("s", 2, 60_000)).limited, true, "never unlimited");
  assert.equal(fallback.calls(), 3);
  assert.equal(warnings.length, 1, "one warning, not one per request");
});

test("a Valkey that does not answer costs one timeout, then is left alone while the breaker is open", async () => {
  let connections = 0;
  const fake = await fakeServer(() => {
    connections++; // accepts and never answers
  });
  const fallback = countingFallback();
  let at = 1_000_000;
  const limiter = createValkeyRateLimiter(client({ url: fake.url, tls: "off", commandTimeoutMs: 100 }), {
    prefix: "t:",
    fallback: fallback.limiter,
    now: () => at,
    warn: () => {},
  });
  const started = Date.now();
  assert.equal((await limiter.check("s", 5, 60_000)).limited, false);
  assert.ok(Date.now() - started < 1_000, "bounded by the command timeout");
  for (let i = 0; i < 5; i++) await limiter.check("s", 5, 60_000);
  assert.equal(connections, 1, "nothing more is sent while the breaker is open");
  assert.equal(fallback.calls(), 6);
  at += 31_000;
  await limiter.check("s", 5, 60_000);
  assert.equal(connections, 2, "tried again once the breaker closes");
});

test("a Valkey that stops answering mid-window never hands the instance a fresh budget", async () => {
  // A burst that slows Valkey (or this instance) past the command timeout trips the breaker; the process's own
  // limiter must go on from what this instance already counted in the window, not from zero, or the burst's own
  // slowness doubles its budget (seen on production, 2026-11-28: 678 of 700 requests passed a limit of 600).
  let answered = 0;
  const fake = await fakeServer((socket) => {
    socket.on("data", () => {
      if (answered >= 3) return; // then silent: every later command times out
      answered++;
      socket.write(`*2\r\n:${answered}\r\n:60000\r\n`);
    });
  });
  const limiter = createValkeyRateLimiter(client({ url: fake.url, tls: "off", commandTimeoutMs: 100 }), {
    prefix: "t:",
    fallback: createMemoryRateLimiter(),
    warn: () => {},
  });
  for (let i = 0; i < 3; i++) assert.equal((await limiter.check("s", 3, 60_000)).limited, false, `request ${i + 1}, in Valkey`);
  assert.equal((await limiter.check("s", 3, 60_000)).limited, true, "the 4th, after Valkey stopped answering, is over the limit");
  assert.equal((await limiter.check("other", 3, 60_000)).limited, false, "another subject still has its budget");
});

/** Waits until `ready()` is true, failing after `ms`. */
async function until(ready: () => boolean, ms = 2_000): Promise<void> {
  const started = Date.now();
  while (!ready()) {
    if (Date.now() - started > ms) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A Valkey that, once `answering` is set, answers PING and the limit script (a count of 1). Before: no answer. */
async function lateValkey(): Promise<{ url: string; received: string[]; answer: () => void; connections: () => number }> {
  let answering = false;
  let connections = 0;
  const fake = await fakeServer((socket) => {
    connections++;
    socket.on("data", (chunk) => {
      if (!answering) return;
      const text = chunk.toString("utf8");
      socket.write(text.includes("PING") ? "+PONG\r\n" : "*2\r\n:1\r\n:60000\r\n");
    });
  });
  return { ...fake, answer: () => (answering = true), connections: () => connections };
}

test("right after a start, before Valkey answers, requests are limited by this process without waiting on it", async () => {
  // A new Fly machine could not reach the private network for its first minute: the first request waited for the
  // connect timeout, then Valkey was skipped for the breaker's 30 s (production log, 2026-11-23).
  const valkey = await lateValkey();
  const fallback = countingFallback();
  const limiter = createValkeyRateLimiter(client({ url: valkey.url, tls: "off", commandTimeoutMs: 2_000 }), {
    prefix: "t:",
    fallback: fallback.limiter,
    warn: () => {},
    info: () => {},
    warmUp: { retryMs: 20, giveUpMs: 10_000 },
  });
  const started = Date.now();
  assert.equal((await limiter.check("s", 1, 60_000)).limited, false);
  assert.equal((await limiter.check("s", 1, 60_000)).limited, true, "never unlimited");
  assert.ok(Date.now() - started < 500, "no request waits on the connection");
  assert.equal(fallback.calls(), 2);
  assert.doesNotMatch(valkey.received.join(""), /EVAL/, "nothing is counted in Valkey before it answered");
});

test("once Valkey answers the start-up PING, requests are counted there at once, not after a breaker", async () => {
  const valkey = await lateValkey();
  const fallback = countingFallback();
  const said: string[] = [];
  const limiter = createValkeyRateLimiter(client({ url: valkey.url, tls: "off", commandTimeoutMs: 50 }), {
    prefix: "t:",
    fallback: fallback.limiter,
    warn: () => {},
    info: (m) => said.push(m),
    warmUp: { retryMs: 20, giveUpMs: 10_000 },
  });
  await limiter.check("s", 5, 60_000);
  assert.equal(fallback.calls(), 1);
  valkey.answer();
  await until(() => said.length > 0);
  assert.match(said[0], /valkey reachable after [\d.]+s \(\d+ tries\)/);
  await limiter.check("s", 5, 60_000);
  // Counted in Valkey; this process counts it too (for a breaker later in the window), once.
  assert.equal(fallback.calls(), 2, "counted once more, by this process, alongside Valkey");
  assert.match(valkey.received.join(""), /EVALSHA/);
});

test("long windows are not also counted by this process while Valkey answers, so they never fill its memory", async () => {
  // The process's limiter holds at most MAX_RATE_LIMIT_SUBJECTS windows and refuses new subjects when full: a day-long
  // window per player (once-a-day activity) kept there would fill it, and a Valkey blip would then refuse everyone.
  const valkey = await lateValkey();
  valkey.answer();
  const fallback = countingFallback();
  const limiter = createValkeyRateLimiter(client({ url: valkey.url, tls: "off", commandTimeoutMs: 500 }), {
    prefix: "t:",
    fallback: fallback.limiter,
    warn: () => {},
  });
  await limiter.check("active:day", 1, 24 * 60 * 60_000);
  await limiter.check("friend-asks", 5, 60 * 60_000);
  assert.equal(fallback.calls(), 0, "hour and day windows are Valkey's alone while it answers");
  await limiter.check("network", 600, 60_000);
  assert.equal(fallback.calls(), 1, "a minute's budget is counted here too");
});

test("while Valkey answers, its count decides, not this process's own", async () => {
  // This instance's count is part of Valkey's: Valkey's answer is the one given (one budget across machines).
  const valkey = await lateValkey(); // answers every limit script with a count of 1
  valkey.answer();
  const memory = createMemoryRateLimiter();
  await memory.check("s", 1, 60_000); // this process alone would now refuse the next one
  const limiter = createValkeyRateLimiter(client({ url: valkey.url, tls: "off", commandTimeoutMs: 500 }), {
    prefix: "t:",
    fallback: memory,
    warn: () => {},
  });
  assert.equal((await limiter.check("s", 1, 60_000)).limited, false);
  assert.match(valkey.received.join(""), /EVALSHA/);
});

test("a start that never reaches Valkey gives up waiting, says so once, and then tries it per request", async () => {
  const valkey = await lateValkey();
  const fallback = countingFallback();
  const warnings: string[] = [];
  const limiter = createValkeyRateLimiter(client({ url: valkey.url, tls: "off", commandTimeoutMs: 20 }), {
    prefix: "t:",
    fallback: fallback.limiter,
    warn: (m) => warnings.push(m),
    info: () => {},
    warmUp: { retryMs: 10, giveUpMs: 100 },
  });
  await until(() => warnings.length > 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unreachable/);
  const before = valkey.connections();
  valkey.answer();
  await limiter.check("s", 5, 60_000);
  assert.ok(valkey.connections() > before || /EVALSHA/.test(valkey.received.join("")), "Valkey is asked again");
  // Decided by Valkey; counted once by this process too, for a breaker later in the window.
  assert.equal(fallback.calls(), 1);
});

test("closing the client stops the start-up retries", async () => {
  const valkey = await lateValkey();
  const c = client({ url: valkey.url, tls: "off", commandTimeoutMs: 10 });
  const warnings: string[] = [];
  createValkeyRateLimiter(c, {
    prefix: "t:",
    fallback: createMemoryRateLimiter(),
    warn: (m) => warnings.push(m),
    info: () => {},
    warmUp: { retryMs: 10, giveUpMs: 10_000 },
  });
  await until(() => valkey.connections() > 0);
  c.close();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const after = valkey.connections();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(valkey.connections(), after, "no new connection after close");
  assert.equal(warnings.length, 0);
});

test("an unexpected answer is treated as Valkey failing, not as a decision", async () => {
  const fake = await fakeServer((socket) => socket.on("data", () => socket.write("+OK\r\n")));
  const fallback = countingFallback();
  const limiter = createValkeyRateLimiter(client({ url: fake.url, tls: "off" }), {
    prefix: "t:",
    fallback: fallback.limiter,
    warn: () => {},
  });
  await limiter.check("s", 1, 60_000);
  assert.equal(fallback.calls(), 1);
});

test("the password from the URL is sent with AUTH and never shown by describe()", async () => {
  const fake = await fakeServer((socket) => socket.on("data", () => socket.write("+OK\r\n")));
  const url = fake.url.replace("redis://", "redis://limiter:hunter2-secret@") + "/3";
  const c = client({ url, tls: "off" });
  assert.equal(await c.command(["PING"]), "OK");
  const sent = fake.received.join("");
  assert.match(sent, /AUTH\r\n\$7\r\nlimiter\r\n\$14\r\nhunter2-secret/);
  assert.match(sent, /SELECT\r\n\$1\r\n3/);
  assert.doesNotMatch(c.describe(), /hunter2|limiter/);
});

test("a refused password stops the connection; nothing else is sent on it", async () => {
  const fake = await fakeServer((socket) => socket.on("data", () => socket.write("-WRONGPASS invalid username-password pair\r\n")));
  const c = client({ url: fake.url.replace("redis://", "redis://:nope@"), tls: "off" });
  await assert.rejects(c.command(["PING"]));
  assert.doesNotMatch(fake.received.join(""), /PING/);
});

test("configuration: Valkey is optional, TLS is checked off this machine, and a bad value stops the start", () => {
  assert.equal(loadConfig({}).valkey, null);
  assert.deepEqual(loadConfig({ PURR_BACKEND_VALKEY_URL: "redis://127.0.0.1:6379" }).valkey, {
    url: "redis://127.0.0.1:6379",
    tls: "off",
    prefix: "purr-backend:",
  });
  assert.equal(loadConfig({ PURR_BACKEND_VALKEY_URL: "redis://valkey.internal:6379" }).valkey?.tls, "verify");
  assert.equal(loadConfig({ PURR_BACKEND_VALKEY_URL: "rediss://127.0.0.1:6379" }).valkey?.tls, "verify");
  assert.equal(
    loadConfig({ PURR_BACKEND_VALKEY_URL: "redis://valkey.internal:6379", PURR_BACKEND_VALKEY_TLS: "off" }).valkey?.tls,
    "off"
  );
  const refused: [Record<string, string>, RegExp][] = [
    [{ PURR_BACKEND_VALKEY_URL: "not a url" }, /not a URL/],
    [{ PURR_BACKEND_VALKEY_URL: "http://127.0.0.1:6379" }, /redis:\/\//],
    [{ PURR_BACKEND_VALKEY_URL: "redis://127.0.0.1:6379/x" }, /database number/],
    [{ PURR_BACKEND_VALKEY_URL: "redis://h:6379", PURR_BACKEND_VALKEY_TLS: "maybe" }, /VALKEY_TLS/],
    [{ PURR_BACKEND_VALKEY_URL: "rediss://h:6379", PURR_BACKEND_VALKEY_TLS: "off" }, /rediss/],
    [{ PURR_BACKEND_VALKEY_URL: "redis://127.0.0.1", PURR_BACKEND_VALKEY_PREFIX: "no-colon" }, /PREFIX/],
    [{ PURR_BACKEND_VALKEY_URL: "redis://127.0.0.1", PURR_BACKEND_VALKEY_PREFIX: "a b:" }, /PREFIX/],
  ];
  for (const [env, message] of refused) assert.throws(() => loadConfig(env), message, JSON.stringify(env));
  // The password is never part of an error.
  assert.throws(() => loadConfig({ PURR_BACKEND_VALKEY_URL: "ftp://u:topsecret@h" }), (err: Error) => !err.message.includes("topsecret"));
});

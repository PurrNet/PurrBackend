import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex } from "../src/local/stores.ts";
import type { IdentityService, ObjectStorage } from "../src/ports.ts";
import { startServer } from "../src/server.ts";
import { createWebsiteIdentity } from "../src/website/identity.ts";

// What must stay true for the service to be safe to expose. A change that
// breaks one of these is a security change and needs to say so.

const KEY = "pk_pub_test";

const noStorage: ObjectStorage = {
  describe: () => "none",
  put: async () => {},
  get: async () => null,
  del: async () => {},
};

function appWith(identity?: IdentityService): { app: App; db: ReturnType<typeof openDatabase> } {
  const db = openDatabase(":memory:");
  const app = createApp({
    identity: identity ?? createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
  });
  return { app, db };
}

async function call(app: App, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, {
      method,
      headers: { authorization: `Bearer ${KEY}`, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { address: "203.0.113.7" }
  );
  const isJson = response.headers.get("content-type")?.includes("application/json");
  return { status: response.status, headers: response.headers, body: (isJson ? await response.json() : null) as any };
}

async function signIn(app: App): Promise<string> {
  const res = await call(app, "POST", "/api/lobby/auth", {}, { provider: "system-uuid", credentials: { deviceId: "d" } });
  return res.body.sessionToken;
}

test("every response forbids caching and sniffing, and /health says nothing about the setup", async () => {
  const { app } = appWith();
  const session = await signIn(app);
  const responses = [
    await call(app, "GET", "/health"),
    await call(app, "GET", "/api/player", { "x-player-session": session }),
    await call(app, "GET", "/api/player"),
    await call(app, "GET", "/api/nothing"),
  ];
  for (const { headers } of responses) {
    assert.equal(headers.get("cache-control"), "no-store");
    assert.equal(headers.get("x-content-type-options"), "nosniff");
  }
  assert.deepEqual(responses[0].body, { status: "ok" });
});

test("session tokens and passwords are not stored: only their hashes are in the database", async () => {
  const { app, db } = appWith();
  const session = await signIn(app);
  await call(app, "POST", "/api/lobby/auth", {}, {
    provider: "username-password",
    credentials: { username: "whiskers", password: "correct horse battery", mode: "register" },
  });
  const dump = JSON.stringify([
    db.prepare("SELECT * FROM player_sessions").all(),
    db.prepare("SELECT * FROM player_credentials").all(),
    db.prepare("SELECT * FROM player_accounts").all(),
  ]);
  assert.ok(!dump.includes(session), "a copy of the database must not be a set of live sessions");
  assert.ok(!dump.includes("correct horse battery"));
});

test("an over-long key or session token is refused here and never passed on to be looked up", async () => {
  const asked: unknown[] = [];
  const { app } = appWith({
    describe: () => "spy",
    async resolve(request) {
      asked.push(request);
      return { project: { projectId: "p", scope: request.scope, ownerId: "project:p:scope:production" }, keyType: "public", player: null };
    },
  });
  // 384: the longest dashboard grant the website mints (one player and a nonce in it) is 322.
  const longKey = await call(app, "GET", "/api/player", { authorization: `Bearer ${"k".repeat(385)}`, "x-player-session": "a".repeat(48) });
  assert.equal(longKey.status, 401);
  assert.equal(asked.length, 0);
  const longToken = await call(app, "GET", "/api/player", { "x-player-session": "a".repeat(129) });
  assert.deepEqual([longToken.status, longToken.body.error], [
    401,
    "Invalid or expired player session (or one of another scope): sign the player in again with POST /api/lobby/auth",
  ]);
  assert.deepEqual(asked, [{ apiKey: KEY, scope: "production", sessionToken: null }]);
});

test("an internal failure answers a bare 500: no message, path or stack reaches the caller", async (t) => {
  t.mock.method(console, "error", () => {});
  const { app } = appWith({
    describe: () => "broken",
    async resolve() {
      throw new Error("SELECT * FROM secrets failed at C:\\srv\\backend");
    },
  });
  const res = await call(app, "GET", "/api/player", { "x-player-session": "a".repeat(48) });
  assert.deepEqual([res.status, res.body], [
    500,
    {
      error: "Something went wrong on our side, not in your request. Send it again; if it keeps failing, tell the operator of this backend",
      code: "internal_error",
    },
  ]);
});

test("names that could address something else never reach a store", async () => {
  const { app } = appWith();
  const session = { "x-player-session": await signIn(app) };
  for (const name of ["a%2F..%2Fb", "..%2F..%2Fx", "a%5Cb", ".env", "..a", "-rf", "a%00b", "x".repeat(65), "na me", "CON:"]) {
    for (const area of ["data", "files"]) {
      for (const method of ["GET", "DELETE"]) {
        const res = await call(app, method, `/api/player/${area}/${name}`, session);
        assert.equal(res.status, 400, `${method} ${area}/${name}`);
      }
    }
  }
  assert.equal((await call(app, "GET", "/api/player/data/a/b", session)).status, 404);
  // Dot segments are resolved by URL parsing before routing, so `data/..` IS
  // `/api/player`: another route, behind the same checks, not a way past them.
  for (const name of ["..", "%2E%2E", "%2e%2E"]) {
    assert.equal(new URL(`http://backend.test/api/player/data/${name}`).pathname, "/api/player/");
  }
});

test("a body nested deeper than any game needs is refused as the caller's, never a 500 of ours, and logs nothing", async () => {
  const { app } = appWith();
  const session = await signIn(app);
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    const deep = `{"value":${"[".repeat(100_000)}${"]".repeat(100_000)}}`;
    const response = await app.fetch(
      new Request("http://backend.test/api/player/data/save", {
        method: "PUT",
        headers: { authorization: `Bearer ${KEY}`, "x-player-session": session },
        body: deep,
      }),
      { address: "203.0.113.7" }
    );
    const body = (await response.json()) as { code: string };
    assert.deepEqual([response.status, body.code], [400, "json_too_deep"]);
  } finally {
    console.error = original;
  }
  assert.deepEqual(errors, []);
  // Deep, but within what a game's save holds, is still taken.
  const fine = await call(app, "PUT", "/api/player/data/save", { "x-player-session": session }, { value: JSON.parse(`${"[".repeat(60)}1${"]".repeat(60)}`) });
  assert.equal(fine.status, 200);
});

test("an error of ours logs neither the query string nor the error's message, which may hold a player's data", async () => {
  const db = openDatabase(":memory:");
  const failing = createSqlitePlayerDataStore(db);
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }),
    data: { ...failing, get: async () => { throw new Error("secret-value-in-message"); } },
    files: createSqlitePlayerFileIndex(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
  });
  const session = await signIn(app);
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => logged.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(" "));
  try {
    const res = await call(app, "GET", "/api/player/data/save?token=query-secret", { "x-player-session": session });
    assert.equal(res.status, 500);
  } finally {
    console.error = original;
  }
  assert.ok(logged.length > 0, "the failure is logged");
  assert.ok(logged.every((line) => !line.includes("query-secret") && !line.includes("secret-value-in-message")), logged.join("\n"));
});

test("a display name given at sign-in is cleaned like a rename: no control characters, trimmed, at most 64", async () => {
  const { app } = appWith();
  const res = await call(app, "POST", "/api/lobby/auth", {}, {
    provider: "system-uuid",
    credentials: { deviceId: "name-test", displayName: `  Ali\nce\u0000\u001b[31m${"x".repeat(100)}  ` },
  });
  assert.equal(res.status, 200);
  const name = res.body.displayName as string;
  assert.doesNotMatch(name, /[\u0000-\u001f\u007f]/);
  assert.ok(name.startsWith("Alice"), name);
  assert.ok(name.length <= 64);
});

test("a deletion is authorized afresh before anything is erased: a session the website no longer takes erases nothing", async () => {
  let sessionValid = true;
  const identity = createWebsiteIdentity({
    websiteUrl: "https://website.test",
    sharedSecret: "s".repeat(32),
    fetch: (async (url: string) => {
      if (String(url).endsWith("/delete-player")) return Response.json({ deleted: true });
      return sessionValid
        ? Response.json({
            projectId: "p1", scope: "production", ownerId: "project:p1:scope:production", keyType: "public",
            player: { playerId: "device:alice", displayName: "Alice", provider: "device" },
          })
        : Response.json({ refused: { status: 401, error: "Session expired", code: "session_invalid" } });
    }) as unknown as typeof fetch,
  });
  const { app } = appWith(identity);
  const headers = { "x-player-session": "alice-session" };
  assert.equal((await call(app, "PUT", "/api/player/data/save", headers, { value: 1 })).status, 200);
  // The answer above is cached; the website then stops taking the session (signed out, or the account went elsewhere).
  sessionValid = false;
  const deleted = await call(app, "DELETE", "/api/player", headers);
  assert.ok(deleted.status === 401 || deleted.status === 410, `${deleted.status} ${JSON.stringify(deleted.body)}`);
  sessionValid = true;
  assert.equal((await call(app, "GET", "/api/player/data/save", headers)).body.value, 1, "nothing was erased");
});

test("/health answers 503 while the stores cannot be reached, says nothing more, and asks them at most once in a few seconds", async () => {
  const db = openDatabase(":memory:");
  let up = true;
  let asked = 0;
  let at = Date.parse("2026-11-25T12:00:00.000Z");
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    now: () => new Date(at),
    ready: async () => {
      asked++;
      if (!up) throw new Error("connection refused to db.internal:5432");
    },
  });
  assert.deepEqual([(await call(app, "GET", "/health")).status, (await call(app, "GET", "/health")).status], [200, 200]);
  assert.equal(asked, 1, "a flood of health checks never becomes a flood of database queries");
  up = false;
  at += 10_000;
  const down = await call(app, "GET", "/health");
  assert.deepEqual([down.status, down.body], [503, { status: "unavailable" }]);
  up = true;
  at += 10_000;
  assert.equal((await call(app, "GET", "/health")).status, 200);
});

test("website identity never follows a redirect with the secret, the key and the session in hand", async () => {
  const inits: RequestInit[] = [];
  const identity = createWebsiteIdentity({
    websiteUrl: "https://website.test",
    sharedSecret: "s".repeat(32),
    fetch: (async (_url: unknown, init: RequestInit) => {
      inits.push(init);
      return Response.json({ projectId: "p", scope: "production", ownerId: "project:p:scope:production", player: null });
    }) as typeof fetch,
  });
  await identity.resolve({ apiKey: "pk_pub_x", scope: "production", sessionToken: null });
  assert.equal(inits[0].redirect, "error");
});

test("website identity: a kind of key this code does not know is never read as a player's public key", async () => {
  const answer = (keyType: unknown) =>
    createWebsiteIdentity({
      websiteUrl: "https://website.test",
      sharedSecret: "s".repeat(32),
      fetch: (async () =>
        Response.json({
          projectId: "p", scope: "production", ownerId: "project:p:scope:production", keyType,
          player: { playerId: "device:a", displayName: "a", provider: "device" },
        })) as unknown as typeof fetch,
    }).resolve({ apiKey: "pk_pub_x", scope: "production", sessionToken: "s" });
  for (const keyType of ["moderation", "PUBLIC", "", 1, null]) {
    const resolved = await answer(keyType);
    assert.ok("status" in resolved && resolved.status === 503, `${String(keyType)}: ${JSON.stringify(resolved)}`);
  }
  for (const keyType of [undefined, "public"]) {
    const resolved = await answer(keyType);
    assert.ok("keyType" in resolved && resolved.keyType === "public", String(keyType));
  }
});

const SCHEMA_PATHS = [
  "payments",
  "functions",
  "functions/github",
  "functions/schedules",
  "events",
  "events/rules",
  "events/analytics",
  "stats",
  "items",
  "seasons",
  "policy",
];
const WEBSITE_SECRET = "w".repeat(48);

async function raw(app: App, method: string, path: string, headers: Record<string, string> = {}) {
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers }), { address: "203.0.113.7" });
  return { status: response.status, headers: [...response.headers].sort(), text: await response.text() };
}

test("an outsider learns nothing from the schema routes: each answers exactly like a path that does not exist", async () => {
  const asked: unknown[] = [];
  const db = openDatabase(":memory:");
  const local = createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) });
  const app = createApp({
    identity: {
      describe: () => "spy",
      async resolve(request, options) {
        asked.push(request.apiKey);
        return local.resolve(request, options);
      },
    },
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    websiteSecret: WEBSITE_SECRET,
  });
  const outsiders: Record<string, string>[] = [{}, { authorization: "Bearer pk_not_a_key" }, { authorization: "Basic abc" }, { authorization: "Bearer fg_x" }];
  for (const headers of outsiders) {
    for (const method of ["GET", "POST", "HEAD"]) {
      const unknown = await raw(app, method, "/api/schema/nothing", headers);
      assert.equal(unknown.status, 404);
      for (const name of SCHEMA_PATHS) {
        assert.deepEqual(await raw(app, method, `/api/schema/${name}`, headers), unknown, `${method} ${name} ${JSON.stringify(headers)}`);
      }
    }
  }
  // The consumers: a project's key (the MCP sends its admin key) and the website's shared secret, which is never sent on.
  asked.length = 0;
  for (const name of SCHEMA_PATHS) {
    for (const key of [KEY, WEBSITE_SECRET]) {
      const res = await raw(app, "GET", `/api/schema/${name}`, { authorization: `Bearer ${key}` });
      assert.equal(res.status, 200, `${name} with ${key === KEY ? "a key" : "the website secret"}`);
    }
  }
  assert.ok(!asked.includes(WEBSITE_SECRET), "the website's secret must never reach the identity service");
});

// While the identity service could not resolve a
// credential (unreachable, an answer of ours that failed), a schema path answered 5xx and a missing path 404, so an
// outsider with any bearer value could tell the schema paths apart. A schema request whose credential cannot be
// resolved, for whatever reason, answers exactly like a path that does not exist.
test("a schema request whose credential cannot be resolved (identity service down) answers exactly like a missing path", async () => {
  const db = openDatabase(":memory:");
  const failures: (() => Promise<never> | { status: number; error: string })[] = [
    () => ({ status: 503, error: "The identity service is unavailable" }),
    () => ({ status: 502, error: "bad gateway" }),
    () => Promise.reject(new TypeError("fetch failed")),
  ];
  for (const failure of failures) {
    const app = createApp({
      identity: { describe: () => "down", resolve: async () => failure() as never },
      data: createSqlitePlayerDataStore(db),
      files: createSqlitePlayerFileIndex(db),
      storage: noStorage,
      limiter: createMemoryRateLimiter(),
      websiteSecret: WEBSITE_SECRET,
    });
    for (const headers of [{ authorization: "Bearer pk_pub_anything" }, { authorization: "Bearer ak_anything" }]) {
      for (const method of ["GET", "POST", "HEAD"]) {
        const unknown = await raw(app, method, "/api/schema/nothing", headers);
        assert.equal(unknown.status, 404);
        if (method === "GET") assert.equal(JSON.parse(unknown.text).code, "no_such_route");
        for (const name of SCHEMA_PATHS) {
          assert.deepEqual(await raw(app, method, `/api/schema/${name}`, headers), unknown, `${method} ${name} ${failure.toString()}`);
        }
      }
    }
  }
});

test("the page a web checkout returns to names nothing: no payment, no product, no backend", async () => {
  const { app } = appWith();
  const res = await raw(app, "GET", "/payments/done");
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /pay|purr|backend|order|checkout|store/i);
});

test("http server: a forwarded client address is ignored unless the proxy's header was configured", async () => {
  const seen: string[] = [];
  const spy: App = {
    async fetch(_request, info) {
      seen.push(info?.address ?? "");
      return new Response("ok");
    },
    async flushFileDownloads() {},
    async runDueSchedules() {
      return 0;
    },
    async runDueEvents() {
      return 0;
    },
    async removeDueObjects() {
      return 0;
    },
    async checkHostedDeploys() {
      return 0;
    },
    async retryFulfillments() {
      return 0;
    },
  };
  for (const clientIpHeader of [null, "fly-client-ip"]) {
    const { server } = await startServer(spy,{ port: 0, host: "127.0.0.1", clientIpHeader });
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      await fetch(`http://127.0.0.1:${address.port}/health`, {
        headers: { "fly-client-ip": "198.51.100.9", "x-forwarded-for": "198.51.100.10" },
      });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
  assert.match(seen[0], /127\.0\.0\.1$/);
  assert.equal(seen[1], "198.51.100.9");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { startServer } from "../src/server.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createMemoryPrivacyLog, createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePrivacyLog } from "../src/local/stores.ts";
import { DatabaseBusyError, type ObjectStorage, type PlayerDataStore, type PrivacyLog } from "../src/ports.ts";

// How many requests for one player run at once (`admit` in app.ts). Found by `npm run stress` on production
// (2026-11-27): one player's burst held every database connection while it waited on its own rows, and every other
// player's request failed. The rate limit says how many a minute; this says how many at once.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ACTIVE = 2;
const WAITING = 32;

/** A data store whose reads of one player wait until `open()`: requests that reach it stay running. */
function heldStore(db: ReturnType<typeof openDatabase>) {
  const inner = createSqlitePlayerDataStore(db);
  let opened!: () => void;
  const gate = new Promise<void>((resolve) => (opened = resolve));
  const state = { heldPlayer: "", reached: 0, open: () => opened() };
  const store: PlayerDataStore = {
    ...inner,
    async list(...args: Parameters<PlayerDataStore["list"]>) {
      if (args[1] === state.heldPlayer) {
        state.reached++;
        await gate;
      }
      return inner.list(...args);
    },
  };
  return { store, state };
}

function setup(data?: (db: ReturnType<typeof openDatabase>) => PlayerDataStore, privacy?: PrivacyLog): App {
  const db = openDatabase(":memory:");
  const storage: ObjectStorage = { describe: () => "memory", put: async () => {}, get: async () => null, del: async () => {} };
  return createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"]]) }),
    ...(privacy ? { privacy } : {}),
    data: data ? data(db) : createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
    limits: { authPerMinute: 1000 },
  });
}

async function call(app: App, method: string, path: string, headers: Record<string, string>) {
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers }), { address: "203.0.113.7" });
  return { status: response.status, headers: response.headers, body: (await response.json()) as any };
}

async function signIn(app: App, deviceId: string): Promise<{ headers: Record<string, string>; playerId: string }> {
  const response = await app.fetch(
    new Request("http://backend.test/api/lobby/auth", {
      method: "POST",
      headers: { authorization: `Bearer ${PUBLIC}` },
      body: JSON.stringify({ provider: "system-uuid", credentials: { deviceId } }),
    }),
    { address: "203.0.113.7" }
  );
  const body = (await response.json()) as any;
  return { headers: { authorization: `Bearer ${PUBLIC}`, "x-player-session": body.sessionToken }, playerId: body.playerId };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test("one player's requests past 2 at once wait without reaching a store, and past the queue are refused with a retry-safe 429", async () => {
  let held!: ReturnType<typeof heldStore>;
  const app = setup((db) => (held = heldStore(db)).store);
  const alice = await signIn(app, "alice");
  held.state.heldPlayer = alice.playerId;

  const sent = Array.from({ length: ACTIVE + WAITING + 6 }, () => call(app, "GET", "/api/player/data", alice.headers));
  await settle();
  assert.equal(held.state.reached, ACTIVE, "only the first two reached the store; the rest wait holding nothing");

  held.state.open();
  const answers = await Promise.all(sent);
  const refused = answers.filter((a) => a.status === 429);
  assert.equal(answers.filter((a) => a.status === 200).length, ACTIVE + WAITING);
  assert.equal(refused.length, 6);
  for (const r of refused) {
    assert.equal(r.body.code, "too_many_concurrent_requests");
    assert.equal(r.body.limit, ACTIVE);
    assert.equal(r.headers.get("retry-after"), "1");
  }

  // The gate is free again once they were answered.
  assert.equal((await call(app, "GET", "/api/player/data", alice.headers)).status, 200);
});

test("another player is never held by one player's gate", async () => {
  let held!: ReturnType<typeof heldStore>;
  const app = setup((db) => (held = heldStore(db)).store);
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  held.state.heldPlayer = alice.playerId;

  const burst = Array.from({ length: ACTIVE + WAITING }, () => call(app, "GET", "/api/player/data", alice.headers));
  await settle();
  assert.equal((await call(app, "GET", "/api/player/data", bob.headers)).status, 200);
  held.state.open();
  await Promise.all(burst);
});

// A server's requests for a player used to wait in the player's own gate, so a
// player holding both places (two slow uploads) kept the game's server from banning, correcting or deleting them. A
// server's requests for a player have a lane of their own: the player's requests never fill it.
test("a server's requests for a player run in a lane of their own: the player's own requests never hold them", async () => {
  let held!: ReturnType<typeof heldStore>;
  const app = setup((db) => (held = heldStore(db)).store);
  const alice = await signIn(app, "alice");
  held.state.heldPlayer = alice.playerId;
  const server = { authorization: `Bearer ${SECRET}` };

  const burst = Array.from({ length: ACTIVE + 3 }, () => call(app, "GET", "/api/player/data", alice.headers));
  await settle();
  assert.equal(held.state.reached, ACTIVE, "alice's own requests fill her lane");
  const forAlice = call(app, "GET", `/api/server/players/${alice.playerId}/data`, server);
  await settle();
  assert.equal(held.state.reached, ACTIVE + 1, "the server's request for alice runs beside her two");
  // The server's own lane is bounded the same way.
  const more = Array.from({ length: ACTIVE }, () => call(app, "GET", `/api/server/players/${alice.playerId}/data`, server));
  await settle();
  assert.equal(held.state.reached, 2 * ACTIVE, "at most two of the server's at once too");

  held.state.open();
  assert.equal((await forAlice).status, 200);
  await Promise.all([...burst, ...more]);
});

// The same holds for a slow body: one that trickles in used to hold a gate place for as long as the client liked (Node's 300 s). A body
// read has a deadline: past it the answer is 408 `request_body_timeout` and the place is free again.
test("the http server cuts off a request whose headers or whole body trickle in, after the app's own body deadlines", async () => {
  const app = setup();
  const { server, stop } = await startServer(app, { port: 0, host: "127.0.0.1" });
  try {
    assert.equal(server.headersTimeout, 20_000);
    assert.equal(server.requestTimeout, 180_000);
    assert.ok(server.requestTimeout > DEFAULT_LIMITS.fileBodyReadMs, "the app answers a slow body first");
  } finally {
    await stop(0);
  }
});

test("a body that never ends is answered 408 at its deadline and frees the player's place", { timeout: 5_000 }, async () => {
  const db = openDatabase(":memory:");
  const storage: ObjectStorage = { describe: () => "memory", put: async () => {}, get: async () => null, del: async () => {} };
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
    limits: { authPerMinute: 1000, bodyReadMs: 200, fileBodyReadMs: 300 },
  });
  const alice = await signIn(app, "alice");
  const trickle = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
      },
    });
  const started = Date.now();
  const slow = await Promise.all(
    ["/api/player/data/a", "/api/player/files/b"].map(async (path) => {
      const response = await app.fetch(
        new Request(`http://backend.test${path}`, { method: "PUT", headers: alice.headers, body: trickle(), duplex: "half" } as RequestInit),
        { address: "203.0.113.7" }
      );
      return { status: response.status, body: (await response.json()) as any };
    })
  );
  for (const res of slow) assert.deepEqual([res.status, res.body.code], [408, "request_body_timeout"]);
  assert.ok(Date.now() - started < 5_000, "answered at the deadline, not when the client gave up");
  assert.equal((await call(app, "GET", "/api/player/data", alice.headers)).status, 200, "the places are free again");
});

test("a busy database answers 503 database_busy, retry-safe, and says nothing of why", async () => {
  const app = setup((db) => ({
    ...createSqlitePlayerDataStore(db),
    list: async () => {
      throw new DatabaseBusyError();
    },
  }));
  const alice = await signIn(app, "alice");
  const res = await call(app, "GET", "/api/player/data", alice.headers);
  assert.equal(res.status, 503);
  assert.equal(res.body.code, "database_busy");
  assert.equal(res.headers.get("retry-after"), "1");
  assert.doesNotMatch(JSON.stringify(res.body), /connect|pool|timeout/i);

  // A request refused that way gave its place in the gate back.
  for (let i = 0; i < ACTIVE + 1; i++) assert.equal((await call(app, "GET", "/api/player/data", alice.headers)).status, 503);
});

/**
 * A privacy log whose deletion lookups find the pool busy `times` times once a write committed: the check `noted`
 * makes after every write (whether a deletion began meanwhile). Seen on production: a grant committed, that check
 * timed out waiting for a connection, and the server was told 500 for gold it was given.
 */
function busyAfterWrite(times: number) {
  const inner = createMemoryPrivacyLog();
  const state = { armed: false, left: times };
  const privacy: PrivacyLog = {
    ...inner,
    async list(...args: Parameters<PrivacyLog["list"]>) {
      if (state.armed && state.left > 0) {
        state.left--;
        throw new DatabaseBusyError();
      }
      return inner.list(...args);
    },
  };
  const data = (db: ReturnType<typeof openDatabase>): PlayerDataStore => {
    const store = createSqlitePlayerDataStore(db);
    return {
      ...store,
      async set(...args: Parameters<PlayerDataStore["set"]>) {
        const result = await store.set(...args);
        state.armed = true;
        return result;
      },
    };
  };
  return { privacy, data };
}

/**
 * A player's write with the privacy log in the stores' database, as in production: the deletion lookups it makes are
 * counted, and `onFirstLookup` runs right after the request's first one (the session check in `requirePlayer`).
 */
function countedDeletionLookups(onFirstLookup?: (log: PrivacyLog, ownerId: string, subject: string) => Promise<void>) {
  const db = openDatabase(":memory:");
  const inner = createSqlitePrivacyLog(db);
  const state = { lookups: 0 };
  const privacy: PrivacyLog = {
    ...inner,
    async list(...args: Parameters<PrivacyLog["list"]>) {
      const found = await inner.list(...args);
      if (args[1]?.action === "account_deleted") {
        state.lookups++;
        if (state.lookups === 1 && onFirstLookup) await onFirstLookup(inner, args[0], args[1].subject!);
      }
      return found;
    },
  };
  const data = createSqlitePlayerDataStore(db);
  const storage: ObjectStorage = { describe: () => "memory", put: async () => {}, get: async () => null, del: async () => {} };
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"]]) }),
    privacy,
    data,
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
    limits: { authPerMinute: 1000 },
  });
  return { app, state, data };
}

test("a player's write reads the deletion record once before it and once after, not twice before", async () => {
  // Each read is a database round trip (13 ms in production): the session check and the write's fence read the same
  // record within the same request, before anything was written, so the write takes the check's answer.
  const { app, state, data } = countedDeletionLookups();
  const alice = await signIn(app, "alice");
  state.lookups = 0;
  const put = await app.fetch(
    new Request("http://backend.test/api/player/data/gold", { method: "PUT", headers: alice.headers, body: JSON.stringify({ value: 10 }) }),
    { address: "203.0.113.7" }
  );
  assert.equal(put.status, 200);
  assert.equal(state.lookups, 2);
  // Where the next test looks for a refused write: a write that went through is found there.
  assert.equal((await data.get(`project:p1:scope:production`, alice.playerId, "gold"))?.value, JSON.stringify(10));
});

test("a deletion that begins after the request's session check still refuses its write, and nothing is stored", async () => {
  // The write reuses the session check's read of the deletion record: the store's own fence, in the write's atomic
  // step, must be what refuses it when a deletion began in between.
  const { app, data, state } = countedDeletionLookups(async (log, ownerId, subject) => {
    await log.append(ownerId, { action: "account_deleted", actor: "player", subject, at: new Date().toISOString(), retained: {} });
  });
  const alice = await signIn(app, "alice");
  state.lookups = 0;
  const put = await app.fetch(
    new Request("http://backend.test/api/player/data/gold", { method: "PUT", headers: alice.headers, body: JSON.stringify({ value: 10 }) }),
    { address: "203.0.113.7" }
  );
  assert.equal(put.status, 409);
  assert.equal(((await put.json()) as any).code, "account_being_deleted");
  assert.equal(state.lookups, 1, "refused by the store's fence, not by a second read of the record");
  assert.equal(await data.get(`project:p1:scope:production`, alice.playerId, "gold"), null);
});

test("a write that committed is answered 200 when the check after it finds the pool busy for a moment", async () => {
  const busy = busyAfterWrite(2);
  const app = setup(busy.data, busy.privacy);
  const alice = await signIn(app, "alice");
  const put = await app.fetch(
    new Request("http://backend.test/api/player/data/gold", { method: "PUT", headers: alice.headers, body: JSON.stringify({ value: 10 }) }),
    { address: "203.0.113.7" }
  );
  assert.equal(put.status, 200);
  assert.equal((await call(app, "GET", "/api/player/data/gold", alice.headers)).body.value, 10);
});

test("an upload whose index committed keeps its bytes when the check after it fails", async () => {
  // The upload's error handler gave up the object the index had just claimed, so
  // the file was listed with no bytes behind it (503 on every download) until the player uploaded it again.
  const db = openDatabase(":memory:");
  const objects = new Map<string, Buffer>();
  const storage: ObjectStorage = {
    describe: () => "memory",
    put: async (key, data) => void objects.set(key, data),
    get: async (key) => objects.get(key) ?? null,
    del: async (keys) => keys.forEach((k) => objects.delete(k)),
  };
  const inner = createMemoryPrivacyLog();
  const state = { failing: false };
  const privacy: PrivacyLog = {
    ...inner,
    async list(...args: Parameters<PrivacyLog["list"]>) {
      if (state.failing) throw new Error("the log is gone");
      return inner.list(...args);
    },
  };
  const index = createSqlitePlayerFileIndex(db);
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"]]) }),
    privacy,
    data: createSqlitePlayerDataStore(db),
    files: {
      ...index,
      async put(...args: Parameters<typeof index.put>) {
        const result = await index.put(...args);
        state.failing = true;
        return result;
      },
    },
    storage,
    limiter: createMemoryRateLimiter(),
    limits: { authPerMinute: 1000 },
  });
  const alice = await signIn(app, "alice");
  const put = await app.fetch(new Request("http://backend.test/api/player/files/save", { method: "PUT", headers: alice.headers, body: "hello" }), {
    address: "203.0.113.7",
  });
  assert.equal(put.status, 500);
  state.failing = false;
  const got = await app.fetch(new Request("http://backend.test/api/player/files/save", { headers: alice.headers }), { address: "203.0.113.7" });
  assert.equal(got.status, 200);
  assert.equal(await got.text(), "hello");
  assert.equal(objects.size, 1);
});

test("a write that committed is never answered database_busy, which says nothing was done", async () => {
  const busy = busyAfterWrite(1_000);
  const app = setup(busy.data, busy.privacy);
  const alice = await signIn(app, "alice");
  const put = await app.fetch(
    new Request("http://backend.test/api/player/data/gold", { method: "PUT", headers: alice.headers, body: JSON.stringify({ value: 10 }) }),
    { address: "203.0.113.7" }
  );
  const body = (await put.json()) as any;
  assert.equal(put.status, 500);
  assert.equal(body.code, "internal_error");
});

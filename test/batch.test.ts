import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App, type Limits } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex } from "../src/local/stores.ts";
import type { ObjectStorage } from "../src/ports.ts";

// Changing several of a player's values as one change (POST .../data), and
// deleting a value only if it is the version the caller read
// (DELETE .../data/<key>?ifVersion=). A game that moves 100 gold into a sword
// must never end up with the gold gone and no sword, or both.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const OTHER_PUBLIC = "pk_pub_other";
const OTHER_SECRET = "sk_other";

function setup(limits: Partial<Limits> = {}): App {
  const db = openDatabase(":memory:");
  const storage: ObjectStorage = {
    describe: () => "memory",
    put: async () => {},
    get: async () => null,
    del: async () => {},
  };
  return createApp({
    identity: createLocalIdentity({
      db,
      projects: new Map([
        [PUBLIC, "p1"],
        [SECRET, "p1"],
        [OTHER_PUBLIC, "p2"],
        [OTHER_SECRET, "p2"],
      ]),
    }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
    limits,
  });
}

type Options = { key?: string; session?: string; scope?: string; body?: unknown; raw?: string };

async function call(app: App, method: string, path: string, options: Options = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.7" });
  return { status: response.status, body: (await response.json()) as any };
}

async function signIn(app: App, deviceId: string, options: { key?: string; scope?: string } = {}) {
  const res = await call(app, "POST", "/api/lobby/auth", { ...options, body: { provider: "system-uuid", credentials: { deviceId } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { session: res.body.sessionToken as string, server: `/api/server/players/${encodeURIComponent(res.body.playerId)}` };
}

async function values(app: App, session: string, options: Options = {}) {
  const res = await call(app, "GET", "/api/player/data", { ...options, session });
  return Object.fromEntries(res.body.entries.map((e: any) => [e.key, [e.value, e.version]]));
}

test("a batch writes and deletes several values as one change and answers each in order", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", "/api/player/data/gold", { session: alice.session, body: { value: 100 } });
  await call(app, "PUT", "/api/player/data/coupon", { session: alice.session, body: { value: "10% off" } });

  const res = await call(app, "POST", "/api/player/data", {
    session: alice.session,
    body: {
      operations: [
        { op: "set", key: "gold", value: 90, ifVersion: 1 },
        { op: "set", key: "sword", value: { damage: 4 }, ifVersion: 0 },
        { op: "delete", key: "coupon", ifVersion: 1 },
        { op: "delete", key: "never-there" },
      ],
    },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(
    res.body.results.map(({ updatedAt, ...rest }: any) => rest),
    [
      { op: "set", key: "gold", value: 90, version: 2, visibility: "owner" },
      { op: "set", key: "sword", value: { damage: 4 }, version: 1, visibility: "owner" },
      { op: "delete", key: "coupon", deleted: true },
      { op: "delete", key: "never-there", deleted: false },
    ]
  );
  assert.deepEqual(await values(app, alice.session), { gold: [90, 2], sword: [{ damage: 4 }, 1] });
});

test("a batch with one stale version changes nothing and names the operation and what is stored", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", "/api/player/data/gold", { session: alice.session, body: { value: 100 } });
  await call(app, "PUT", "/api/player/data/gold", { session: alice.session, body: { value: 120 } });

  const res = await call(app, "POST", "/api/player/data", {
    session: alice.session,
    body: { operations: [{ op: "set", key: "sword", value: 1 }, { op: "set", key: "gold", value: 20, ifVersion: 1 }] },
  });
  assert.deepEqual(
    [res.status, res.body.code, res.body.index, res.body.key, res.body.version],
    [409, "version_conflict", 1, "gold", 2]
  );
  assert.deepEqual(await values(app, alice.session), { gold: [120, 2] });
});

test("a batch that would pass the key limit changes nothing; one that makes room first is allowed", async () => {
  const app = setup({ maxDataKeysPerPlayer: 2 });
  const alice = await signIn(app, "alice");
  await call(app, "PUT", "/api/player/data/a", { session: alice.session, body: { value: 1 } });
  await call(app, "PUT", "/api/player/data/b", { session: alice.session, body: { value: 1 } });

  const full = await call(app, "POST", "/api/player/data", {
    session: alice.session,
    body: { operations: [{ op: "set", key: "a", value: 2 }, { op: "set", key: "c", value: 1 }] },
  });
  assert.deepEqual([full.status, full.body.code, full.body.limit], [403, "key_limit", 2]);
  assert.deepEqual(await values(app, alice.session), { a: [1, 1], b: [1, 1] });

  const swap = await call(app, "POST", "/api/player/data", {
    session: alice.session,
    body: { operations: [{ op: "delete", key: "b" }, { op: "set", key: "c", value: 1 }] },
  });
  assert.equal(swap.status, 200);
  assert.deepEqual(await values(app, alice.session), { a: [1, 1], c: [1, 1] });
});

test("a player's batch that touches a server-only or hidden value is refused whole, without telling if it exists", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", `${alice.server}/data/server.gold`, { key: SECRET, body: { value: 100 } });
  await call(app, "PUT", `${alice.server}/data/private.ban`, { key: SECRET, body: { value: true } });

  for (const target of ["server.gold", "server.never-written", "private.ban", "private.never-written"]) {
    for (const op of [{ op: "set", key: target, value: 1 }, { op: "delete", key: target }]) {
      const res = await call(app, "POST", "/api/player/data", {
        session: alice.session,
        body: { operations: [{ op: "set", key: "loadout", value: "sneaky" }, op] },
      });
      // Existing and missing names get the same answer: the refusal is about the name, never what is stored.
      assert.deepEqual([res.status, res.body.code, res.body.index, res.body.key], [403, "server_only", 1, target], `${op.op} ${target}`);
    }
  }
  assert.deepEqual(await values(app, alice.session), { "server.gold": [100, 1] });
  const stored = await call(app, "GET", `${alice.server}/data`, { key: SECRET });
  assert.deepEqual(stored.body.entries.map((e: any) => e.key), ["private.ban", "server.gold"]);
});

test("a trusted server's batch is the same change with the same answer, and may write server-only values", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const res = await call(app, "POST", `${alice.server}/data`, {
    key: SECRET,
    body: { operations: [{ op: "set", key: "server.gold", value: 90 }, { op: "set", key: "private.flag", value: true }] },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.results.map((r: any) => [r.op, r.key, r.value, r.version]), [
    ["set", "server.gold", 90, 1],
    ["set", "private.flag", true, 1],
  ]);
  // A secret key on the player route, a public key on the server route: both refused, nothing written.
  const playerRoute = await call(app, "POST", "/api/player/data", { key: SECRET, session: alice.session, body: { operations: [{ op: "set", key: "x", value: 1 }] } });
  assert.deepEqual([playerRoute.status, playerRoute.body.code], [403, "public_key_required"]);
  const serverRoute = await call(app, "POST", `${alice.server}/data`, { body: { operations: [{ op: "set", key: "x", value: 1 }] } });
  assert.deepEqual([serverRoute.status, serverRoute.body.code], [403, "secret_key_required"]);
  assert.deepEqual(await values(app, alice.session), { "server.gold": [90, 1] });
});

test("a batch reaches only the caller's own player, scope and project", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const aliceEditor = await signIn(app, "alice", { scope: "editor" });
  const aliceElsewhere = await signIn(app, "alice", { key: OTHER_PUBLIC });
  for (const [who, options] of [["bob", { session: bob.session }], ["editor", { session: aliceEditor.session, scope: "editor" }]] as const) {
    await call(app, "PUT", "/api/player/data/gold", { ...options, body: { value: who } });
  }
  await call(app, "PUT", "/api/player/data/gold", { key: OTHER_PUBLIC, session: aliceElsewhere.session, body: { value: "p2" } });

  // Alice's own gold does not exist, whatever the others hold under the same name.
  const res = await call(app, "POST", "/api/player/data", {
    session: alice.session,
    body: { operations: [{ op: "delete", key: "gold", ifVersion: 1 }] },
  });
  assert.deepEqual([res.status, res.body.code, res.body.version], [409, "version_conflict", 0]);
  assert.equal((await call(app, "POST", "/api/player/data", { session: alice.session, body: { operations: [{ op: "set", key: "gold", value: "alice" }] } })).status, 200);

  assert.deepEqual(await values(app, bob.session), { gold: ["bob", 1] });
  assert.deepEqual(await values(app, aliceEditor.session, { scope: "editor" }), { gold: ["editor", 1] });
  assert.deepEqual(await values(app, aliceElsewhere.session, { key: OTHER_PUBLIC }), { gold: ["p2", 1] });
  // Another project's secret key cannot batch into this project's player.
  const foreign = await call(app, "POST", `${alice.server}/data`, { key: OTHER_SECRET, body: { operations: [{ op: "set", key: "gold", value: "stolen" }] } });
  assert.equal(foreign.status, 200, "an id the other project does not have is that project's own (empty) player");
  assert.deepEqual(await values(app, alice.session), { gold: ["alice", 1] });
});

test("a malformed batch is refused whole with a code and the operation it is about", async () => {
  const app = setup({ maxDataValueBytes: 16 });
  const alice = await signIn(app, "alice");
  const op = (extra: object) => ({ op: "set", key: "k", value: 1, ...extra });
  const cases: [string, unknown, number, string, number | undefined][] = [
    ["no operations field", {}, 400, "invalid_body", undefined],
    ["operations is not a list", { operations: {} }, 400, "invalid_body", undefined],
    ["empty", { operations: [] }, 400, "invalid_body", undefined],
    ["too many", { operations: Array.from({ length: 26 }, (_, i) => op({ key: `k${i}` })) }, 400, "too_many_operations", undefined],
    ["an extra top-level field", { operations: [op({})], atomic: false }, 400, "unknown_field", undefined],
    ["an operation that is not an object", { operations: [op({}), 7] }, 400, "invalid_operation", 1],
    ["an unknown op", { operations: [op({ op: "increment" })] }, 400, "invalid_operation", 0],
    ["a set without value", { operations: [{ op: "set", key: "k" }] }, 400, "invalid_operation", 0],
    ["a delete with a value", { operations: [{ op: "delete", key: "k", value: 1 }] }, 400, "unknown_field", 0],
    ["a misspelled ifVersion", { operations: [op({ ifversion: 1 })] }, 400, "unknown_field", 0],
    ["a bad key", { operations: [op({ key: "../x" })] }, 400, "invalid_key", 0],
    ["a negative ifVersion", { operations: [op({ ifVersion: -1 })] }, 400, "invalid_if_version", 0],
    ["a delete with ifVersion 0", { operations: [{ op: "delete", key: "k", ifVersion: 0 }] }, 400, "invalid_if_version", 0],
    ["the same key twice", { operations: [op({}), { op: "delete", key: "k" }] }, 400, "duplicate_key", 1],
    ["a value too large", { operations: [op({ key: "a" }), op({ value: "x".repeat(20) })] }, 413, "value_too_large", 1],
  ];
  for (const [what, body, status, code, index] of cases) {
    const res = await call(app, "POST", "/api/player/data", { session: alice.session, body });
    assert.deepEqual([res.status, res.body.code, res.body.index], [status, code, index], what);
    assert.equal(typeof res.body.error, "string", what);
  }
  assert.deepEqual(await values(app, alice.session), {});
});

test("a batch spends one request of the player's budget per operation", async () => {
  const app = setup({ playerPerMinute: 10 });
  const alice = await signIn(app, "alice");
  const batch = (n: number) =>
    call(app, "POST", "/api/player/data", {
      session: alice.session,
      body: { operations: Array.from({ length: n }, (_, i) => ({ op: "set", key: `k${i}`, value: i })) },
    });
  assert.equal((await batch(8)).status, 200);
  const refused = await batch(3);
  assert.deepEqual([refused.status, refused.body.code], [429, "rate_limited"]);
  assert.ok(refused.body.retry_after_seconds >= 1);
});

test("a delete with ifVersion removes only the version the caller read", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", "/api/player/data/save", { session: alice.session, body: { value: "slot 1" } });
  await call(app, "PUT", "/api/player/data/save", { session: alice.session, body: { value: "slot 1, later" } });

  const stale = await call(app, "DELETE", "/api/player/data/save?ifVersion=1", { session: alice.session });
  assert.deepEqual([stale.status, stale.body.code, stale.body.version], [409, "version_conflict", 2]);
  const missing = await call(app, "DELETE", "/api/player/data/nothing?ifVersion=1", { session: alice.session });
  assert.deepEqual([missing.status, missing.body.code, missing.body.version], [409, "version_conflict", 0]);
  for (const bad of ["0", "-1", "1.5", "two", "", "99999999999"]) {
    const res = await call(app, "DELETE", `/api/player/data/save?ifVersion=${bad}`, { session: alice.session });
    assert.deepEqual([res.status, res.body.code], [400, "invalid_if_version"], bad);
  }
  assert.deepEqual(await values(app, alice.session), { save: ["slot 1, later", 2] });

  assert.deepEqual((await call(app, "DELETE", "/api/player/data/save?ifVersion=2", { session: alice.session })).body, { deleted: true });
  // Without ifVersion a delete stays unconditional, as before.
  assert.deepEqual((await call(app, "DELETE", "/api/player/data/save", { session: alice.session })).body, { deleted: false });

  // The same on the server route, and the player still may not delete a server-only value with it.
  await call(app, "PUT", `${alice.server}/data/server.gold`, { key: SECRET, body: { value: 5 } });
  const forbidden = await call(app, "DELETE", "/api/player/data/server.gold?ifVersion=1", { session: alice.session });
  assert.deepEqual([forbidden.status, forbidden.body.code], [403, "server_only"]);
  assert.equal((await call(app, "DELETE", `${alice.server}/data/server.gold?ifVersion=2`, { key: SECRET })).status, 409);
  assert.deepEqual((await call(app, "DELETE", `${alice.server}/data/server.gold?ifVersion=1`, { key: SECRET })).body, { deleted: true });
});

test("a write body with a field the API does not know is refused, not half-understood", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", "/api/player/data/save", { session: alice.session, body: { value: 1 } });
  // A misspelled ifVersion must not turn a guarded write into an unconditional one.
  const res = await call(app, "PUT", "/api/player/data/save", { session: alice.session, body: { value: 2, ifversion: 7 } });
  assert.deepEqual([res.status, res.body.code, res.body.field], [400, "unknown_field", "ifversion"]);
  assert.deepEqual(await values(app, alice.session), { save: [1, 1] });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App, type Limits } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex } from "../src/local/stores.ts";
import type { IdentityService, ObjectStorage } from "../src/ports.ts";
import { createWebsiteIdentity } from "../src/website/identity.ts";

// The trusted-server API: /api/server/players/<playerId>/..., authenticated by
// a project's secret key. A dedicated server or a studio's own backend uses it
// to read and write any player of its project. It answers with exactly the
// JSON the player routes answer with, and it is the one place a key alone,
// without a player's session, is enough: so most of what is pinned here is
// what that key must NOT be able to do.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const OTHER_SECRET = "sk_other";

function setup(options: { limits?: Partial<Limits>; identity?: IdentityService } = {}) {
  const db = openDatabase(":memory:");
  const objects = new Map<string, Buffer>();
  const storage: ObjectStorage = {
    describe: () => "memory",
    put: async (key, data) => void objects.set(key, data),
    get: async (key) => objects.get(key) ?? null,
    del: async (keys) => keys.forEach((key) => objects.delete(key)),
  };
  const app = createApp({
    identity:
      options.identity ??
      createLocalIdentity({
        db,
        projects: new Map([
          [PUBLIC, "p1"],
          [SECRET, "p1"],
          [OTHER_SECRET, "p2"],
        ]),
      }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
    limits: options.limits,
  });
  return { app, objects };
}

type Options = { key?: string | null; session?: string; scope?: string; body?: unknown; raw?: Buffer };

async function call(app: App, method: string, path: string, options: Options = {}) {
  const headers: Record<string, string> = {};
  if (options.key !== null) headers.authorization = `Bearer ${options.key ?? SECRET}`;
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ? new Uint8Array(options.raw) : options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.7" });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  return { status: response.status, headers: response.headers, body: (isJson ? await response.json() : null) as any, response };
}

async function signIn(app: App, deviceId: string, scope?: string): Promise<{ session: string; playerId: string; path: string }> {
  const res = await call(app, "POST", "/api/lobby/auth", { key: PUBLIC, scope, body: { provider: "system-uuid", credentials: { deviceId } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { session: res.body.sessionToken, playerId: res.body.playerId, path: `/api/server/players/${encodeURIComponent(res.body.playerId)}` };
}

test("a server reads and writes a player's data and gets the same JSON the player gets", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const written = await call(app, "PUT", "/api/player/data/loadout", { key: PUBLIC, session: alice.session, body: { value: { hat: "wizard" } } });

  // Same entry, byte for byte: one shape per concept, whoever asks.
  const read = await call(app, "GET", `${alice.path}/data/loadout`);
  assert.deepEqual([read.status, read.body], [200, written.body]);
  const listed = await call(app, "GET", `${alice.path}/data`);
  assert.deepEqual(listed.body, (await call(app, "GET", "/api/player/data", { key: PUBLIC, session: alice.session })).body);

  // The server grants something; the player sees it, with the next version.
  const granted = await call(app, "PUT", `${alice.path}/data/coins`, { body: { value: 500, ifVersion: 0 } });
  assert.deepEqual([granted.status, granted.body.version], [200, 1]);
  const seen = await call(app, "GET", "/api/player/data/coins", { key: PUBLIC, session: alice.session });
  assert.deepEqual(seen.body, granted.body);

  // Versions guard a server against a player's concurrent write just the same.
  await call(app, "PUT", "/api/player/data/coins", { key: PUBLIC, session: alice.session, body: { value: 450 } });
  const stale = await call(app, "PUT", `${alice.path}/data/coins`, { body: { value: 600, ifVersion: 1 } });
  assert.deepEqual([stale.status, stale.body.code, stale.body.version], [409, "version_conflict", 2]);

  assert.deepEqual((await call(app, "DELETE", `${alice.path}/data/coins`)).body, { deleted: true });
  assert.equal((await call(app, "GET", "/api/player/data/coins", { key: PUBLIC, session: alice.session })).status, 404);
});

test("a server reads and writes a player's files", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const bytes = Buffer.from([1, 2, 3, 255]);
  const put = await call(app, "PUT", `${alice.path}/files/replay.bin`, { raw: bytes });
  assert.deepEqual([put.status, put.body.size], [200, 4]);

  const asPlayer = await call(app, "GET", "/api/player/files/replay.bin", { key: PUBLIC, session: alice.session });
  assert.deepEqual(Buffer.from(await asPlayer.response.arrayBuffer()), bytes);
  assert.deepEqual((await call(app, "GET", `${alice.path}/files`)).body.files.map((f: any) => f.name), ["replay.bin"]);
  assert.deepEqual((await call(app, "DELETE", `${alice.path}/files/replay.bin`)).body, { deleted: true });
});

test("a public key never reaches a server route: not alone, not with a valid session, not for its own player", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  await call(app, "PUT", "/api/player/data/secret", { key: PUBLIC, session: bob.session, body: { value: "bob's" } });

  const attempts: [string, string, Options][] = [
    ["GET", `${bob.path}/data/secret`, { key: PUBLIC }],
    ["GET", `${bob.path}/data/secret`, { key: PUBLIC, session: alice.session }],
    ["GET", `${alice.path}/data`, { key: PUBLIC, session: alice.session }],
    ["PUT", `${bob.path}/data/secret`, { key: PUBLIC, session: alice.session, body: { value: "mine now" } }],
    ["PUT", `${bob.path}/files/f`, { key: PUBLIC, session: alice.session, raw: Buffer.from("x") }],
    ["DELETE", bob.path, { key: PUBLIC, session: alice.session }],
  ];
  for (const [method, path, options] of attempts) {
    const res = await call(app, method, path, options);
    assert.deepEqual([res.status, res.body.code], [403, "secret_key_required"], `${method} ${path}`);
    assert.ok(!JSON.stringify(res.body).includes("bob's"));
  }
  assert.equal((await call(app, "GET", "/api/player/data/secret", { key: PUBLIC, session: bob.session })).body.value, "bob's");
  assert.equal((await call(app, "GET", `${bob.path}/data`, { key: null })).status, 401);
  assert.equal((await call(app, "GET", `${bob.path}/data`, { key: "sk_unknown" })).status, 401);
});

test("a secret key is refused on the player routes, so one left in a game client is noticed at once", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  for (const [method, path] of [["GET", "/api/player"], ["GET", "/api/player/data"], ["PUT", "/api/player/data/k"], ["GET", "/api/player/files"], ["DELETE", "/api/player"]]) {
    const res = await call(app, method, path, { key: SECRET, session: alice.session, body: method === "PUT" ? { value: 1 } : undefined });
    assert.deepEqual([res.status, res.body.code], [403, "public_key_required"], `${method} ${path}`);
  }
});

test("a secret key stays inside its own project and scope", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", `${alice.path}/data/k`, { body: { value: "p1 production" } });

  // Another project's secret key names the same player id: it sees its own, empty, world.
  assert.equal((await call(app, "GET", `${alice.path}/data/k`, { key: OTHER_SECRET })).status, 404);
  assert.deepEqual((await call(app, "GET", `${alice.path}/data`, { key: OTHER_SECRET })).body, { entries: [] });
  await call(app, "PUT", `${alice.path}/data/k`, { key: OTHER_SECRET, body: { value: "p2" } });
  await call(app, "DELETE", alice.path, { key: OTHER_SECRET });
  assert.equal((await call(app, "GET", `${alice.path}/data/k`)).body.value, "p1 production");

  // The same key in another scope is another world too.
  assert.equal((await call(app, "GET", `${alice.path}/data/k`, { scope: "editor" })).status, 404);
});

test("the player id in the path is checked, and names are held to the same rule as on player routes", async () => {
  const { app } = setup();
  const bad = ["nocolon", ":x", "steam:", "Steam:1", "steam:a/b", "steam:a b", "steam:a%00b", "steam:..", `steam:${"x".repeat(129)}`, `${"p".repeat(33)}:1`, "steam:1:2"];
  for (const id of bad) {
    const res = await call(app, "GET", `/api/server/players/${encodeURIComponent(id)}/data`);
    assert.ok(res.status === 400 || res.status === 404, `${id} answered ${res.status}`);
    assert.notEqual(res.status, 200);
  }
  const ok = "/api/server/players/steam%3A76561198000000000";
  assert.equal((await call(app, "GET", `${ok}/data`)).status, 200);
  assert.equal((await call(app, "PUT", `${ok}/data/.env`, { body: { value: 1 } })).status, 400);
  assert.equal((await call(app, "PUT", `${ok}/files/a%2Fb`, { raw: Buffer.from("x") })).status, 400);
  assert.equal((await call(app, "GET", `${ok}/nothing`)).status, 404);
  assert.equal((await call(app, "GET", ok)).status, 405);
  assert.equal((await call(app, "GET", "/api/server/players")).status, 404);
});

test("a server can pre-provision a player who has not signed in yet, under the same limits", async () => {
  const { app } = setup({ limits: { maxDataKeysPerPlayer: 1 } });
  const path = "/api/server/players/steam%3A76561198000000000";
  assert.equal((await call(app, "PUT", `${path}/data/welcome`, { body: { value: { coins: 100 } } })).status, 200);
  const over = await call(app, "PUT", `${path}/data/second`, { body: { value: 1 } });
  assert.deepEqual([over.status, over.body.code], [403, "key_limit"]);
});

test("deleting a player through the server API removes their data and files here, and nobody else's", async () => {
  const { app, objects } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  for (const who of [alice, bob]) {
    await call(app, "PUT", `${who.path}/data/k`, { body: { value: 1 } });
    await call(app, "PUT", `${who.path}/files/f`, { raw: Buffer.from("x") });
  }
  assert.deepEqual((await call(app, "DELETE", alice.path)).body, { deleted: true, account: true, kept: 0, retained: {} });
  assert.deepEqual((await call(app, "GET", `${alice.path}/data`)).body, { entries: [] });
  assert.deepEqual((await call(app, "GET", `${alice.path}/files`)).body, { files: [] });
  assert.equal(objects.size, 1);
  assert.equal((await call(app, "GET", `${bob.path}/data/k`)).status, 200);
  // An erasure removes the account too: the old session no longer signs anybody in.
  assert.equal((await call(app, "GET", "/api/player", { key: PUBLIC, session: alice.session })).status, 401);
  assert.equal((await call(app, "GET", "/api/player", { key: PUBLIC, session: bob.session })).status, 200);
  // Erasing a player nobody has heard of is an answer, not an error.
  assert.deepEqual((await call(app, "DELETE", "/api/server/players/steam%3A1")).body, { deleted: true, account: false, kept: 0, retained: {} });
});

test("server requests have their own budget per project, apart from any player's", async () => {
  const { app } = setup({ limits: { serverPerMinute: 3, playerPerMinute: 2 } });
  const alice = await signIn(app, "alice");
  for (let i = 0; i < 3; i++) assert.equal((await call(app, "GET", `${alice.path}/data`)).status, 200);
  const limited = await call(app, "GET", `${alice.path}/data`);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  // The player is not slowed down by their game's server, nor another project's server by this one.
  assert.equal((await call(app, "GET", "/api/player/data", { key: PUBLIC, session: alice.session })).status, 200);
  assert.equal((await call(app, "GET", `${alice.path}/data`, { key: OTHER_SECRET })).status, 200);
});

test("only the exact word from the website makes a key secret", async () => {
  // A word the code does not know is an answer it cannot use (503), never a lesser key.
  for (const [keyType, expected] of [["secret", 200], ["public", 403], ["SECRET", 503], [true, 503], [undefined, 403], ["secret ", 503]] as const) {
    const identity = createWebsiteIdentity({
      websiteUrl: "https://website.test",
      sharedSecret: "s".repeat(32),
      fetch: (async () =>
        Response.json({ projectId: "p", scope: "production", ownerId: "project:p:scope:production", keyType, player: null })) as typeof fetch,
    });
    const { app } = setup({ identity });
    const res = await call(app, "GET", "/api/server/players/steam%3A1/data", { key: "sk_whatever" });
    assert.equal(res.status, expected, JSON.stringify(keyType));
  }
});

test("the local secret key is as guarded as the public one: no listening off this machine with the default", () => {
  const local = loadConfig({});
  assert.ok(local.identity.mode === "local");
  assert.equal(local.identity.projects.get("sk_local"), local.identity.projects.get("pk_pub_local"));
  const strongPublic = `pk_pub_${"x".repeat(24)}`;
  assert.throws(() => loadConfig({ HOST: "0.0.0.0", PURR_BACKEND_LOCAL_PROJECTS: `${strongPublic}=p1,sk_local=p1` }), /Refusing to listen/);
  assert.throws(() => loadConfig({ HOST: "0.0.0.0", PURR_BACKEND_LOCAL_PROJECTS: `${strongPublic}=p1,sk_short=p1` }), /Refusing to listen/);
  assert.ok(loadConfig({ HOST: "0.0.0.0", PURR_BACKEND_LOCAL_PROJECTS: `${strongPublic}=p1,sk_${"y".repeat(24)}=p1` }));
});

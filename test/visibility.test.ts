import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App, type Limits } from "../src/app.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePolicyStore } from "../src/local/stores.ts";
import type { IdentityService, KeyType, Resolved } from "../src/ports.ts";

// Visibility per key and file: whoever writes a value or a file says
// whether only its owner (and the game's servers) read it, or every signed-in player of the same project and
// scope. The access policy keeps the last word: a hidden name is never anybody else's to read, whatever its
// visibility, and a player chooses visibility only for names they may write. Another player's read answers a
// value that is not public exactly like one that does not exist.

const KEYS: Record<string, { projectId: string; keyType: KeyType }> = {
  pk_a: { projectId: "game-a", keyType: "public" },
  sk_a: { projectId: "game-a", keyType: "secret" },
  ak_a: { projectId: "game-a", keyType: "admin" },
  support_a: { projectId: "game-a", keyType: "support" },
  pk_b: { projectId: "game-b", keyType: "public" },
};
const ALICE = "steam:76561198000000001";
const BOB = "steam:76561198000000002";
const SESSIONS: Record<string, string> = { "alice-session": ALICE, "bob-session": BOB };
const ALICE_PUBLIC = `/api/players/${encodeURIComponent(ALICE)}`;
const ALICE_SERVER = `/api/server/players/${encodeURIComponent(ALICE)}`;

const identity: IdentityService = {
  describe: () => "test",
  async resolve({ apiKey, scope, sessionToken }): Promise<Resolved> {
    const key = KEYS[apiKey] ?? { projectId: "none", keyType: "public" as const };
    const playerId = sessionToken ? SESSIONS[sessionToken] : undefined;
    const player = playerId && key.keyType === "public" ? { playerId, displayName: playerId === ALICE ? "Alice" : "Bob", provider: "steam" } : null;
    // The support grant here is the one minted for Alice's view (`grantPlayer`: a hash of her id).
    const grantPlayer = key.keyType === "support" ? createHash("sha256").update(`purrnet-grant-player-v1\n${ALICE}`).digest("base64url") : null;
    return { project: { projectId: key.projectId, scope, ownerId: `project:${key.projectId}:scope:${scope}`, publisherId: "acme" }, keyType: key.keyType, player, grantPlayer };
  },
};

function setup(limits: Partial<Limits> = {}) {
  const db = openDatabase(":memory:");
  const objects = new Map<string, Buffer>();
  const data = createSqlitePlayerDataStore(db);
  const app = createApp({
    identity,
    data,
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    storage: {
      describe: () => "memory",
      put: async (key, bytes) => void objects.set(key, bytes),
      get: async (key) => objects.get(key) ?? null,
      del: async (keys) => keys.forEach((key) => objects.delete(key)),
    },
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...limits },
  });
  return { app, data };
}

type Options = { session?: string; body?: unknown; raw?: string; scope?: string; headers?: Record<string, string> };

async function call(app: App, method: string, path: string, key: string, options: Options = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${key}`, ...options.headers };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.9" });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  return { status: response.status, headers: response.headers, body: (isJson ? await response.json() : await response.text()) as any };
}

const alice = (app: App, method: string, path: string, options: Options = {}) => call(app, method, path, "pk_a", { session: "alice-session", ...options });
const bob = (app: App, method: string, path: string, options: Options = {}) => call(app, method, path, "pk_a", { session: "bob-session", ...options });
const server = (app: App, method: string, path: string, options: Options = {}) => call(app, method, path, "sk_a", options);

/** Alice's values and files: public and owner-only ones she wrote, and the server's, public and not. */
async function seed(app: App) {
  assert.equal((await alice(app, "PUT", "/api/player/data/appearance", { body: { value: { hat: "crown" }, visibility: "public" } })).status, 200);
  assert.equal((await alice(app, "PUT", "/api/player/data/settings", { body: { value: { volume: 3 } } })).status, 200);
  assert.equal((await server(app, "PUT", `${ALICE_SERVER}/data/server.rank`, { body: { value: "gold", visibility: "public" } })).status, 200);
  assert.equal((await server(app, "PUT", `${ALICE_SERVER}/data/server.coins`, { body: { value: 500 } })).status, 200);
  // Hidden by the default policy, and marked public by a careless server: it must still stay hidden.
  assert.equal((await server(app, "PUT", `${ALICE_SERVER}/data/private.ban`, { body: { value: true, visibility: "public" } })).status, 200);
  assert.equal((await alice(app, "PUT", "/api/player/files/emblem.png?visibility=public", { raw: "PNGDATA", headers: { "content-type": "image/png" } })).status, 200);
  assert.equal((await alice(app, "PUT", "/api/player/files/save.dat", { raw: "SECRET" })).status, 200);
  assert.equal((await server(app, "PUT", `${ALICE_SERVER}/files/private.log?visibility=public`, { raw: "LOG" })).status, 200);
}

// --- writing visibility --------------------------------------------------------

test("a value is owner-only by default; a write sets visibility, and a write that leaves it out keeps it", async () => {
  const { app } = setup();
  const first = await alice(app, "PUT", "/api/player/data/appearance", { body: { value: 1 } });
  assert.deepEqual([first.status, first.body.visibility], [200, "owner"]);
  assert.equal((await alice(app, "PUT", "/api/player/data/appearance", { body: { value: 2, visibility: "public" } })).body.visibility, "public");
  const again = await alice(app, "PUT", "/api/player/data/appearance", { body: { value: 3, ifVersion: 2 } });
  assert.deepEqual([again.status, again.body.visibility, again.body.version], [200, "public", 3]);
  assert.equal((await alice(app, "GET", "/api/player/data/appearance")).body.visibility, "public");
  assert.deepEqual((await alice(app, "GET", "/api/player/data")).body.entries.map((e: any) => [e.key, e.visibility]), [["appearance", "public"]]);
  assert.equal((await alice(app, "PUT", "/api/player/data/appearance", { body: { value: 4, visibility: "owner" } })).body.visibility, "owner");
});

test("a batch sets visibility per operation, and a delete takes none", async () => {
  const { app } = setup();
  const res = await alice(app, "POST", "/api/player/data", {
    body: { operations: [{ op: "set", key: "a", value: 1, visibility: "public" }, { op: "set", key: "b", value: 2 }] },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.results.map((r: any) => [r.key, r.visibility]), [["a", "public"], ["b", "owner"]]);
  const refused = await alice(app, "POST", "/api/player/data", { body: { operations: [{ op: "delete", key: "a", visibility: "owner" }] } });
  assert.deepEqual([refused.status, refused.body.code, refused.body.index], [400, "unknown_field", 0]);
});

test("a visibility that is not owner or public is refused, by name, and nothing is written", async () => {
  const { app } = setup();
  for (const visibility of ["Public", "friends", "", 1, null, true]) {
    const res = await alice(app, "PUT", "/api/player/data/k", { body: { value: 1, visibility } });
    assert.deepEqual([res.status, res.body.code, res.body.field], [400, "invalid_visibility", "visibility"], JSON.stringify(visibility));
  }
  const batch = await alice(app, "POST", "/api/player/data", { body: { operations: [{ op: "set", key: "ok", value: 1 }, { op: "set", key: "k", value: 1, visibility: "all" }] } });
  assert.deepEqual([batch.status, batch.body.code, batch.body.index, batch.body.key], [400, "invalid_visibility", 1, "k"]);
  for (const query of ["?visibility=everyone", "?visibility=", "?visibility=public&visibility=owner", "?visibilty=public"]) {
    const res = await alice(app, "PUT", `/api/player/files/f${query}`, { raw: "x" });
    assert.equal(res.status, 400, query);
    assert.ok(["invalid_visibility", "duplicate_parameter", "unknown_parameter"].includes(res.body.code), `${query}: ${res.body.code}`);
  }
  assert.deepEqual((await alice(app, "GET", "/api/player/data")).body.entries, []);
  assert.deepEqual((await alice(app, "GET", "/api/player/files")).body.files, []);
});

test("a file upload sets visibility with ?visibility=, and an upload that leaves it out keeps it", async () => {
  const { app } = setup();
  const up = await alice(app, "PUT", "/api/player/files/emblem.png?visibility=public", { raw: "one", headers: { "content-type": "image/png" } });
  assert.deepEqual([up.status, up.body.visibility], [200, "public"]);
  const again = await alice(app, "PUT", "/api/player/files/emblem.png", { raw: "two", headers: { "content-type": "image/png" } });
  assert.deepEqual([again.status, again.body.visibility], [200, "public"]);
  assert.deepEqual((await alice(app, "GET", "/api/player/files")).body.files.map((f: any) => [f.name, f.visibility]), [["emblem.png", "public"]]);
  assert.equal((await alice(app, "PUT", "/api/player/files/other", { raw: "x" })).body.visibility, "owner");
});

test("the publisher's shared data takes no visibility and shows none", async () => {
  const { app } = setup();
  const res = await call(app, "PUT", "/api/admin/publisher/data/news", "ak_a", { body: { value: "hi", visibility: "public" } });
  assert.deepEqual([res.status, res.body.code], [400, "unknown_field"]);
  const ok = await call(app, "PUT", "/api/admin/publisher/data/news", "ak_a", { body: { value: "hi" } });
  assert.equal(ok.status, 200);
  assert.equal("visibility" in ok.body, false);
  assert.equal("visibility" in (await alice(app, "GET", "/api/publisher/data/news")).body, false);
});

// --- the policy has the last word -----------------------------------------------

test("visibility cannot be set by a player on a name they may only read: server_only, and nothing changes", async () => {
  const { app } = setup();
  await seed(app);
  const res = await alice(app, "PUT", "/api/player/data/server.coins", { body: { value: 500, visibility: "public" } });
  assert.deepEqual([res.status, res.body.code], [403, "server_only"]);
  const batch = await alice(app, "POST", "/api/player/data", { body: { operations: [{ op: "set", key: "server.coins", value: 500, visibility: "public" }] } });
  assert.deepEqual([batch.status, batch.body.code, batch.body.key], [403, "server_only", "server.coins"]);
  const file = await alice(app, "PUT", "/api/player/files/server.save?visibility=public", { raw: "x" });
  assert.deepEqual([file.status, file.body.code], [403, "server_only"]);
  assert.equal((await bob(app, "GET", `${ALICE_PUBLIC}/data/server.coins`)).status, 404);
  // Nor on a hidden one, which she does not even see.
  const hidden = await alice(app, "PUT", "/api/player/data/private.ban", { body: { value: false, visibility: "owner" } });
  assert.deepEqual([hidden.status, hidden.body.code], [403, "server_only"]);
});

test("another player reads only public values, and those the policy lets players read", async () => {
  const { app } = setup();
  await seed(app);
  const listed = await bob(app, "GET", `${ALICE_PUBLIC}/data`);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.entries.map((e: any) => [e.key, e.value, e.visibility]), [
    ["appearance", { hat: "crown" }, "public"],
    ["server.rank", "gold", "public"],
  ]);
  const one = await bob(app, "GET", `${ALICE_PUBLIC}/data/appearance`);
  assert.deepEqual([one.status, one.body.value, one.body.visibility], [200, { hat: "crown" }, "public"]);
  // The same JSON the owner gets for that entry.
  assert.deepEqual(one.body, (await alice(app, "GET", "/api/player/data/appearance")).body);
});

test("another player cannot read owner-only, hidden or private.* values even when marked public, and cannot tell them from missing", async () => {
  const { app } = setup();
  await seed(app);
  const missing = await bob(app, "GET", `${ALICE_PUBLIC}/data/never-written`);
  assert.deepEqual([missing.status, missing.body.code], [404, "not_found"]);
  for (const key of ["settings", "server.coins", "private.ban"]) {
    const res = await bob(app, "GET", `${ALICE_PUBLIC}/data/${key}`);
    assert.deepEqual([res.status, res.body], [missing.status, missing.body], key);
  }
  const listed = JSON.stringify((await bob(app, "GET", `${ALICE_PUBLIC}/data`)).body);
  assert.doesNotMatch(listed, /settings|server\.coins|private\.ban|volume/);
});

test("another player cannot read owner-only or hidden files even when marked public, and cannot tell them from missing", async () => {
  const { app } = setup();
  await seed(app);
  const listed = await bob(app, "GET", `${ALICE_PUBLIC}/files`);
  assert.deepEqual(listed.body.files.map((f: any) => [f.name, f.visibility]), [["emblem.png", "public"]]);
  const missing = await bob(app, "GET", `${ALICE_PUBLIC}/files/never.bin`);
  assert.deepEqual([missing.status, missing.body.code], [404, "not_found"]);
  for (const name of ["save.dat", "private.log"]) {
    const res = await bob(app, "GET", `${ALICE_PUBLIC}/files/${name}`);
    assert.deepEqual([res.status, res.body], [missing.status, missing.body], name);
  }
});

test("a public file is downloaded by another player with the same safe headers as the owner's", async () => {
  const { app } = setup();
  await seed(app);
  const res = await bob(app, "GET", `${ALICE_PUBLIC}/files/emblem.png`);
  assert.equal(res.status, 200);
  assert.equal(res.body, "PNGDATA");
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("content-disposition"), "attachment");
  assert.equal(res.headers.get("content-security-policy"), "sandbox");
  const etag = res.headers.get("etag") ?? "";
  assert.equal((await bob(app, "GET", `${ALICE_PUBLIC}/files/emblem.png`, { headers: { "if-none-match": etag } })).status, 304);
});

test("a value made owner-only again stops being readable by other players at once", async () => {
  const { app } = setup();
  await seed(app);
  assert.equal((await alice(app, "PUT", "/api/player/data/appearance", { body: { value: { hat: "crown" }, visibility: "owner" } })).status, 200);
  assert.equal((await bob(app, "GET", `${ALICE_PUBLIC}/data/appearance`)).status, 404);
  assert.equal((await alice(app, "PUT", "/api/player/files/emblem.png?visibility=owner", { raw: "PNGDATA" })).status, 200);
  assert.equal((await bob(app, "GET", `${ALICE_PUBLIC}/files/emblem.png`)).status, 404);
});

test("a policy that hides a name hides it from other players whatever its visibility, and one that opens it shows only public values", async () => {
  const { app } = setup();
  await seed(app);
  const policy = {
    version: 1,
    data: { default: "write", rules: [{ match: "appearance", player: "none" }, { match: "private.*", player: "read" }] },
    files: { default: "none", rules: [] },
  };
  assert.equal((await call(app, "PUT", "/api/admin/policy", "ak_a", { body: policy })).status, 200);
  assert.equal((await bob(app, "GET", `${ALICE_PUBLIC}/data/appearance`)).status, 404);
  assert.deepEqual((await bob(app, "GET", `${ALICE_PUBLIC}/data`)).body.entries.map((e: any) => e.key), ["private.ban", "server.rank"]);
  assert.deepEqual((await bob(app, "GET", `${ALICE_PUBLIC}/files`)).body.files, []);
  assert.equal((await bob(app, "GET", `${ALICE_PUBLIC}/files/emblem.png`)).status, 404);
});

// --- who may use the public routes ----------------------------------------------

test("no route lets a player write or delete another player's data or files", async () => {
  const { app } = setup();
  await seed(app);
  const attempts: [string, string][] = [
    ["PUT", `${ALICE_PUBLIC}/data/appearance`],
    ["DELETE", `${ALICE_PUBLIC}/data/appearance`],
    ["POST", `${ALICE_PUBLIC}/data`],
    ["PATCH", `${ALICE_PUBLIC}/data/appearance`],
    ["PUT", `${ALICE_PUBLIC}/files/emblem.png`],
    ["DELETE", `${ALICE_PUBLIC}/files/emblem.png`],
    ["DELETE", ALICE_PUBLIC],
    ["GET", `${ALICE_PUBLIC}/export`],
    ["GET", `${ALICE_PUBLIC}/stats`],
  ];
  for (const [method, path] of attempts) {
    const res = await bob(app, method, path, { body: method === "GET" || method === "DELETE" ? undefined : { value: "hacked", operations: [] } });
    assert.ok([404, 405].includes(res.status), `${method} ${path}: ${res.status}`);
  }
  assert.deepEqual((await alice(app, "GET", "/api/player/data/appearance")).body.value, { hat: "crown" });
  assert.equal((await alice(app, "GET", "/api/player/files/emblem.png")).body, "PNGDATA");
});

test("another project or scope never reaches a player's public values", async () => {
  const { app } = setup();
  await seed(app);
  // Bob signed in to another project (or the same one's editor scope) asks for Alice by id.
  assert.deepEqual((await call(app, "GET", `${ALICE_PUBLIC}/data`, "pk_b", { session: "bob-session" })).body.entries, []);
  assert.equal((await call(app, "GET", `${ALICE_PUBLIC}/data/appearance`, "pk_b", { session: "bob-session" })).status, 404);
  assert.deepEqual((await bob(app, "GET", `${ALICE_PUBLIC}/data`, { scope: "editor" })).body.entries, []);
  assert.deepEqual((await bob(app, "GET", `${ALICE_PUBLIC}/files`, { scope: "editor" })).body.files, []);
  assert.equal((await bob(app, "GET", `${ALICE_PUBLIC}/files/emblem.png`, { scope: "editor" })).status, 404);
});

test("public reads need a signed-in player of the project: no session, a secret key, an admin key or a support grant is refused", async () => {
  const { app } = setup();
  await seed(app);
  for (const path of [`${ALICE_PUBLIC}/data`, `${ALICE_PUBLIC}/data/appearance`, `${ALICE_PUBLIC}/files`, `${ALICE_PUBLIC}/files/emblem.png`]) {
    assert.deepEqual((await call(app, "GET", path, "pk_a")).body.code, "session_required", path);
    for (const [key, code] of [["sk_a", "public_key_required"], ["ak_a", "public_key_required"], ["support_a", "public_key_required"]]) {
      const res = await call(app, "GET", path, key, { session: "bob-session" });
      assert.deepEqual([res.status, res.body.code], [403, code], `${key} ${path}`);
    }
  }
});

test("a player id that is not one is refused before anything is read", async () => {
  const { app } = setup();
  for (const id of ["not-an-id", "a:b:c d", "x".repeat(300)]) {
    const res = await bob(app, "GET", `/api/players/${encodeURIComponent(id)}/data`);
    assert.deepEqual([res.status, res.body.code], [400, "invalid_player_id"], id);
  }
  assert.equal((await bob(app, "GET", `${ALICE_PUBLIC}/data/${"k".repeat(65)}`)).body.code, "invalid_key");
  assert.equal((await bob(app, "GET", `${ALICE_PUBLIC}/files/a%2Fb`)).body.code, "invalid_file_name");
});

test("public reads spend the reader's own budget, not the player they read", async () => {
  const { app } = setup({ playerPerMinute: 3 });
  await alice(app, "PUT", "/api/player/data/appearance", { body: { value: 1, visibility: "public" } });
  for (let i = 0; i < 3; i++) assert.equal((await bob(app, "GET", `${ALICE_PUBLIC}/data/appearance`)).status, 200);
  assert.equal((await bob(app, "GET", `${ALICE_PUBLIC}/data/appearance`)).status, 429);
  // Alice spent one of hers; Bob's reading did not use up the rest.
  assert.equal((await alice(app, "GET", "/api/player/data/appearance")).status, 200);
});

// --- exports, servers, support, deletion ----------------------------------------

test("lists, exports, the server's and the support view's reads show each value's and file's visibility", async () => {
  const { app } = setup();
  await seed(app);
  const exported = await alice(app, "GET", "/api/player/export");
  assert.deepEqual(exported.body.data.map((e: any) => [e.key, e.visibility]), [
    ["appearance", "public"],
    ["server.coins", "owner"],
    ["server.rank", "public"],
    ["settings", "owner"],
  ]);
  assert.deepEqual(exported.body.files.map((f: any) => [f.name, f.visibility]), [["emblem.png", "public"], ["save.dat", "owner"]]);
  const serverList = await server(app, "GET", `${ALICE_SERVER}/data`);
  assert.equal(serverList.body.entries.find((e: any) => e.key === "private.ban").visibility, "public");
  const support = await call(app, "GET", `/api/support/players/${encodeURIComponent(ALICE)}/data/appearance`, "support_a");
  assert.equal(support.body.visibility, "public");
});

test("a value kept past an account's deletion is no longer public: a deleted player shows nothing to others", async () => {
  const { app } = setup();
  const policy = {
    version: 1,
    data: { default: "write", rules: [{ match: "server.*", player: "read", retain: "fraud_prevention" }] },
    files: { default: "write", rules: [{ match: "server.*", player: "read", retain: "legal" }] },
  };
  assert.equal((await call(app, "PUT", "/api/admin/policy", "ak_a", { body: policy })).status, 200);
  await seed(app);
  await server(app, "PUT", `${ALICE_SERVER}/files/server.receipt?visibility=public`, { raw: "R" });
  const deleted = await alice(app, "DELETE", "/api/player");
  assert.deepEqual([deleted.status, deleted.body.kept], [200, 3]);
  assert.deepEqual((await bob(app, "GET", `${ALICE_PUBLIC}/data`)).body.entries, []);
  assert.deepEqual((await bob(app, "GET", `${ALICE_PUBLIC}/files`)).body.files, []);
  // Still held, for its reason, and still the server's to read.
  const kept = await server(app, "GET", `${ALICE_SERVER}/data/server.rank`);
  assert.deepEqual([kept.status, kept.body.value, kept.body.visibility], [200, "gold", "owner"]);
});

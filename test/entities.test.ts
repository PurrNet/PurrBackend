import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createApp, type App } from "../src/app.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqliteConfigLog,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqliteStatsStore,
} from "../src/local/stores.ts";
import type { IdentityService, KeyType, Resolved } from "../src/ports.ts";

// Entities: every data, file and stat row belongs to an entity under a root, the
// player. What is pinned here is that deletion and export walk every entity the stores hold under the root,
// registered or not (the rows are seeded straight into the stores, under an id no registry names), so nothing
// under a player can be forgotten by them. The entities' own routes are in entity-routes.test.ts.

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
const OWNER = "project:game-a:scope:production";
const CHR = "chr_hero";

const identity: IdentityService = {
  describe: () => "test",
  async resolve({ apiKey, scope, sessionToken }): Promise<Resolved> {
    const key = KEYS[apiKey] ?? { projectId: "none", keyType: "public" as const };
    const playerId = sessionToken ? SESSIONS[sessionToken] : undefined;
    const player = playerId && key.keyType === "public" ? { playerId, displayName: playerId === ALICE ? "Alice" : "Bob", provider: "steam" } : null;
    return { project: { projectId: key.projectId, scope, ownerId: `project:${key.projectId}:scope:${scope}`, publisherId: "acme" }, keyType: key.keyType, player };
  },
};

function setup() {
  const db = openDatabase(":memory:");
  const objects = new Map<string, Buffer>();
  const stores = {
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    configLog: createSqliteConfigLog(db),
    stats: createSqliteStatsStore(db),
  };
  const app = createApp({
    identity,
    ...stores,
    storage: {
      describe: () => "memory",
      put: async (key, data) => void objects.set(key, data),
      get: async (key) => objects.get(key) ?? null,
      del: async (keys) => keys.forEach((key) => objects.delete(key)),
    },
    limiter: createMemoryRateLimiter(),
  });
  return { app, objects, ...stores };
}

type Options = { session?: string; body?: unknown; raw?: string; headers?: Record<string, string> };

async function call(app: App, method: string, path: string, key: string, options: Options = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${key}`, ...options.headers };
  if (options.session) headers["x-player-session"] = options.session;
  const body = options.raw ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.9" });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  return { status: response.status, headers: response.headers, body: (isJson ? await response.json() : await response.text()) as any };
}

/** Where a file of `playerId` lives in object storage (app.ts `objectKey`). */
function objectKey(playerId: string, path: string): string {
  return `players/game-a/production/${createHash("sha256").update(playerId).digest("hex").slice(0, 32)}/${path}`;
}

/** Gives Alice (and Bob) a value, a file and a stat on a character as well as on themselves, straight in the stores. */
async function withCharacters(env: ReturnType<typeof setup>) {
  await env.stats.setDefinitions(OWNER, '{"version":1,"stats":[]}', []);
  for (const player of [ALICE, BOB]) {
    for (const entity of ["", CHR]) {
      await env.data.set(OWNER, player, "level", "3", { maxKeys: 10 }, entity);
      const file = { name: "save", size: 2, contentType: "application/octet-stream", etag: "e".repeat(64), updatedAt: "2026-11-17T00:00:00.000Z" };
      await env.files.put(OWNER, player, file, undefined, entity);
      env.objects.set(objectKey(player, entity ? `${entity}/save` : "save"), Buffer.from("hi"));
      const write = { name: "kills", period: "all", keep: ["all"], aggregation: "sum" as const, value: 5 };
      await env.stats.apply(OWNER, player, [write], { at: "2026-11-17T00:00:00.000Z", definitions: '{"version":1,"stats":[]}' }, entity);
    }
  }
}

async function nothingLeftOf(env: ReturnType<typeof setup>, playerId: string) {
  assert.deepEqual(await env.data.entities(OWNER, playerId), []);
  assert.deepEqual(await env.files.entities(OWNER, playerId), []);
  assert.deepEqual(await env.stats.entities(OWNER, playerId), []);
  assert.equal(env.objects.has(objectKey(playerId, "save")), false);
  assert.equal(env.objects.has(objectKey(playerId, `${CHR}/save`)), false, "the character's blob went too");
}

async function bobUntouched(env: ReturnType<typeof setup>) {
  for (const store of [env.data, env.files, env.stats]) assert.deepEqual(await store.entities(OWNER, BOB), ["", CHR]);
  assert.equal(env.objects.has(objectKey(BOB, `${CHR}/save`)), true);
}

test("a server deleting a player removes every entity under the root, blobs included, and nothing of another player", async () => {
  const env = setup();
  await withCharacters(env);
  const res = await call(env.app, "DELETE", `/api/server/players/${encodeURIComponent(ALICE)}`, "sk_a");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await nothingLeftOf(env, ALICE);
  await bobUntouched(env);
});

test("a player deleting their account removes every entity under their root, and nothing of another player", async () => {
  const env = setup();
  await withCharacters(env);
  const res = await call(env.app, "DELETE", "/api/player", "pk_a", { session: "alice-session" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.kept, 0);
  await nothingLeftOf(env, ALICE);
  await bobUntouched(env);
});

test("a player's deletion keeps a retained name on every entity, and counts each", async () => {
  const env = setup();
  await withCharacters(env);
  const policy = { version: 1, data: { default: "write", rules: [{ match: "level", player: "read", retain: "security" }] }, files: { default: "write", rules: [] } };
  assert.equal((await call(env.app, "PUT", "/api/admin/policy", "ak_a", { body: policy })).status, 200);
  const res = await call(env.app, "DELETE", "/api/player", "pk_a", { session: "alice-session" });
  assert.deepEqual([res.status, res.body.kept, res.body.retained], [200, 2, { security: 2 }]);
  assert.equal((await env.data.get(OWNER, ALICE, "level", CHR))?.value, "3");
  assert.deepEqual(await env.files.entities(OWNER, ALICE), []);
});

test("an export lists every entity under the root; without one, its shape is what it always was", async () => {
  const env = setup();
  const before = await call(env.app, "GET", "/api/player/export", "pk_a", { session: "alice-session" });
  assert.equal(before.status, 200);
  assert.equal("entities" in before.body, false, "no entity but the player: no entities field");

  await withCharacters(env);
  const exported = await call(env.app, "GET", `/api/server/players/${encodeURIComponent(ALICE)}/export`, "sk_a");
  assert.equal(exported.status, 200);
  assert.deepEqual(exported.body.data.map((e: { key: string }) => e.key), ["level"]);
  assert.equal(exported.body.files[0].download, `/api/server/players/${encodeURIComponent(ALICE)}/files/save`);
  assert.equal(exported.body.entities.length, 1);
  const [character] = exported.body.entities;
  assert.equal(character.entityId, CHR);
  assert.deepEqual(character.data.map((e: { key: string; value: unknown }) => [e.key, e.value]), [["level", 3]]);
  assert.deepEqual(character.files.map((f: { name: string }) => f.name), ["save"]);
  assert.deepEqual(character.stats.map((s: { name: string; value: number }) => [s.name, s.value]), [["kills", 5]]);
  assert.equal(JSON.stringify(exported.body).includes(BOB), false, "nothing of another player");
});

test("the player's routes reach only the player's own entity", async () => {
  const env = setup();
  await withCharacters(env);
  await env.data.set(OWNER, ALICE, "only-on-character", "1", { maxKeys: 10 }, CHR);
  const listed = await call(env.app, "GET", "/api/player/data", "pk_a", { session: "alice-session" });
  assert.deepEqual(listed.body.entries.map((e: { key: string }) => e.key), ["level"]);
  assert.equal((await call(env.app, "GET", "/api/player/data/only-on-character", "pk_a", { session: "alice-session" })).status, 404);
  assert.equal((await call(env.app, "DELETE", "/api/player/data/level", "pk_a", { session: "alice-session" })).body.deleted, true);
  assert.equal((await env.data.get(OWNER, ALICE, "level", CHR))?.value, "3", "the character's value of the same name stays");
});

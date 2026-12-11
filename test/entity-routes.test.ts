import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App, type Limits } from "../src/app.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqliteConfigLog,
  createSqliteEntityStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
  createSqliteStatsStore,
} from "../src/local/stores.ts";
import { MAX_ENTITIES_PER_PLAYER } from "../src/policy.ts";
import type { EntityStore, IdentityService, KeyType, PlayerDataStore, PlayerFileIndex, Resolved, StatsStore } from "../src/ports.ts";

// Player entities: what a player has under their account, of the types the project's
// access policy declares, each with data, files and stats of its own. One handler for the player, the game's
// server and another player reading; the root is always the signed-in player or the one the server named.

const KEYS: Record<string, { projectId: string; keyType: KeyType }> = {
  pk_a: { projectId: "game-a", keyType: "public" },
  sk_a: { projectId: "game-a", keyType: "secret" },
  ak_a: { projectId: "game-a", keyType: "admin" },
  support_a: { projectId: "game-a", keyType: "support" },
  pk_b: { projectId: "game-b", keyType: "public" },
  sk_b: { projectId: "game-b", keyType: "secret" },
};
const ALICE = "steam:76561198000000001";
const BOB = "steam:76561198000000002";
const NOBODY = "steam:76561198000000099";
const SESSIONS: Record<string, string> = { "alice-session": ALICE, "bob-session": BOB };
const OWNER = "project:game-a:scope:production";
const SERVER_ALICE = `/api/server/players/${encodeURIComponent(ALICE)}`;
const SERVER_BOB = `/api/server/players/${encodeURIComponent(BOB)}`;
const alice = { session: "alice-session" };
const bob = { session: "bob-session" };

const identity: IdentityService = {
  describe: () => "test",
  async resolve({ apiKey, scope, sessionToken }): Promise<Resolved> {
    const key = KEYS[apiKey] ?? { projectId: "none", keyType: "public" as const };
    const playerId = sessionToken ? SESSIONS[sessionToken] : undefined;
    const player = playerId && key.keyType === "public" ? { playerId, displayName: playerId === ALICE ? "Alice" : "Bob", provider: "steam" } : null;
    // The support grant here is the leaderboard's, which names no player.
    return { project: { projectId: key.projectId, scope, ownerId: `project:${key.projectId}:scope:${scope}`, publisherId: "acme" }, keyType: key.keyType, player, grantPlayer: null };
  },
};

type SetupOptions = {
  /** Wraps the registry the app is given, to count or interleave its calls. */
  wrapEntities?: (store: EntityStore) => EntityStore;
  /** Wrap the stores the app is given, to see what it asks of them. */
  wrapData?: (store: PlayerDataStore) => PlayerDataStore;
  wrapFiles?: (store: PlayerFileIndex) => PlayerFileIndex;
  wrapStats?: (store: StatsStore) => StatsStore;
  /** Called on every call of the data, file, stat and entity stores. */
  onStoreCall?: () => void;
  /** The privacy log in the stores' database (the deployment's wiring) or, false, in memory apart from them. */
  sharedPrivacy?: boolean;
  limits?: Partial<Limits>;
};

function counted<T extends object>(store: T, onCall: (() => void) | undefined): T {
  if (!onCall) return store;
  const wrapped = {} as Record<string, unknown>;
  for (const [name, method] of Object.entries(store)) {
    wrapped[name] = typeof method === "function" ? (...args: unknown[]) => (onCall(), method.apply(store, args)) : method;
  }
  return wrapped as T;
}

function setup(options: SetupOptions = {}) {
  const db = openDatabase(":memory:");
  const objects = new Map<string, Buffer>();
  /** Run once an upload's bytes are about to be stored (its index entry is written by then). */
  const hooks: { beforeObjectPut: (() => Promise<void>) | null } = { beforeObjectPut: null };
  const stores = {
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    configLog: createSqliteConfigLog(db),
    stats: createSqliteStatsStore(db),
    entities: createSqliteEntityStore(db),
  };
  const app = createApp({
    identity,
    ...stores,
    data: counted((options.wrapData ?? ((s) => s))(stores.data), options.onStoreCall),
    files: counted((options.wrapFiles ?? ((s) => s))(stores.files), options.onStoreCall),
    stats: counted((options.wrapStats ?? ((s) => s))(stores.stats), options.onStoreCall),
    entities: counted((options.wrapEntities ?? ((s) => s))(stores.entities), options.onStoreCall),
    ...(options.sharedPrivacy === false ? {} : { privacy: createSqlitePrivacyLog(db) }),
    storage: {
      describe: () => "memory",
      put: async (key, data) => {
        await hooks.beforeObjectPut?.();
        objects.set(key, data);
      },
      get: async (key) => objects.get(key) ?? null,
      del: async (keys) => keys.forEach((key) => objects.delete(key)),
    },
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
  });
  return { app, objects, db, hooks, ...stores };
}

type Env = ReturnType<typeof setup>;
type Options = { session?: string; body?: unknown; raw?: string; scope?: string };

async function call(app: App, method: string, path: string, key: string, options: Options = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.9" });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  return { status: response.status, headers: response.headers, body: (isJson ? await response.json() : await response.text()) as any };
}

/**
 * The key of the object stored for the file at `path`: each upload has its own (`<path>~<id>`), so it is found among
 * what is stored; the bare path when there is none, which then is not there either.
 */
function objectKey(playerId: string, path: string, objects: Map<string, Buffer>): string {
  const base = `players/game-a/production/${createHash("sha256").update(playerId).digest("hex").slice(0, 32)}/${path}`;
  const found = [...objects.keys()].filter((key) => key.startsWith(`${base}~`));
  assert.ok(found.length <= 1, `one object per file: ${found.join(", ")}`);
  return found[0] ?? base;
}

const CHARACTERS = { name: "characters", player: "read", maxPerPlayer: 3, public: false };
const PETS = { name: "pets", player: "write", maxPerPlayer: 2, public: true };
const GHOSTS = { name: "ghosts", player: "none", maxPerPlayer: 1, public: true };
const RULES = [
  { match: "server.*", player: "read" },
  { match: "private.*", player: "none" },
];

/** Replaces game-a's policy: the given entity types, the usual server.* and private.* rules, plus `more` data rules. */
async function declare(env: Env, entities: unknown[], more: unknown[] = [], moreFiles: unknown[] = []) {
  const policy = { version: 1, data: { default: "write", rules: [...more, ...RULES] }, files: { default: "write", rules: [...moreFiles, ...RULES] }, entities };
  const res = await call(env.app, "PUT", "/api/admin/policy", "ak_a", { body: policy });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

/** Creates an entity as the game's server and returns its id. */
async function create(env: Env, server: string, type: string, name: string, key = "sk_a"): Promise<string> {
  const res = await call(env.app, "POST", `${server}/entities/${type}`, key, { body: { name } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.body.id, /^ent_[A-Za-z0-9_-]{22}$/);
  return res.body.id as string;
}

test("with nothing configured a project has characters, three per player, that only the game's server creates, renames and deletes", async () => {
  const env = setup();
  // The player's client lists and reads; it does not manage.
  assert.deepEqual((await call(env.app, "GET", "/api/player/entities/characters", "pk_a", alice)).body, { entities: [] });
  const byClient = await call(env.app, "POST", "/api/player/entities/characters", "pk_a", { ...alice, body: { name: "Hero" } });
  assert.deepEqual([byClient.status, byClient.body.code], [403, "server_only"]);
  const made = await call(env.app, "POST", `${SERVER_ALICE}/entities/characters`, "sk_a", { body: { name: "  Hero‮  " } });
  assert.equal(made.status, 200);
  assert.deepEqual(Object.keys(made.body), ["id", "type", "name", "createdAt"]);
  assert.deepEqual([made.body.type, made.body.name], ["characters", "Hero"], "the name is one line of plain text");
  const id = made.body.id as string;
  assert.deepEqual((await call(env.app, "GET", "/api/player/entities/characters", "pk_a", alice)).body.entities, [made.body]);
  assert.deepEqual((await call(env.app, "GET", `/api/player/entities/characters/${id}`, "pk_a", alice)).body, made.body);
  for (const [method, body] of [["PATCH", { name: "Villain" }], ["DELETE", undefined]] as const) {
    const res = await call(env.app, method, `/api/player/entities/characters/${id}`, "pk_a", { ...alice, body });
    assert.deepEqual([res.status, res.body.code], [403, "server_only"], method);
  }
  const renamed = await call(env.app, "PATCH", `${SERVER_ALICE}/entities/characters/${id}`, "sk_a", { body: { name: "Heroine" } });
  assert.deepEqual([renamed.status, renamed.body.name, renamed.body.id], [200, "Heroine", id]);
  // Three, and no more; the limit names itself.
  await create(env, SERVER_ALICE, "characters", "Two");
  await create(env, SERVER_ALICE, "characters", "Three");
  const fourth = await call(env.app, "POST", `${SERVER_ALICE}/entities/characters`, "sk_a", { body: { name: "Four" } });
  assert.deepEqual([fourth.status, fourth.body.code, fourth.body.limit, fourth.body.type], [403, "entity_limit", 3, "characters"]);
  assert.deepEqual((await call(env.app, "DELETE", `${SERVER_ALICE}/entities/characters/${id}`, "sk_a")).body, { deleted: true });
  assert.equal((await call(env.app, "GET", `${SERVER_ALICE}/entities/characters/${id}`, "sk_a")).status, 404);
  assert.equal((await call(env.app, "GET", `${SERVER_ALICE}/entities/characters`, "sk_a")).body.entities.length, 2);
});

test("a type's player access decides what the client may do: write manages, read only reads, none is exactly like a type that is not declared", async () => {
  const env = setup();
  await declare(env, [CHARACTERS, PETS, GHOSTS]);
  // write: the player's own client creates, renames and deletes.
  const pet = await call(env.app, "POST", "/api/player/entities/pets", "pk_a", { ...alice, body: { name: "Rex" } });
  assert.equal(pet.status, 200, JSON.stringify(pet.body));
  const id = pet.body.id as string;
  assert.equal((await call(env.app, "PATCH", `/api/player/entities/pets/${id}`, "pk_a", { ...alice, body: { name: "Max" } })).body.name, "Max");
  assert.deepEqual((await call(env.app, "DELETE", `/api/player/entities/pets/${id}`, "pk_a", alice)).body, { deleted: true });
  // none: for the client the type does not exist, whatever the server put there; the answer is the undeclared one's.
  const ghost = await create(env, SERVER_ALICE, "ghosts", "Boo");
  for (const [method, suffix] of [["GET", ""], ["POST", ""], ["GET", `/${ghost}`], ["DELETE", `/${ghost}`], ["GET", `/${ghost}/data`], ["GET", `/${ghost}/stats`]] as const) {
    const [hidden, undeclared] = await Promise.all(
      ["ghosts", "dragons"].map((type) => call(env.app, method, `/api/player/entities/${type}${suffix}`, "pk_a", { ...alice, body: method === "POST" ? { name: "x" } : undefined }))
    );
    assert.deepEqual([hidden.status, hidden.body], [undeclared.status, undeclared.body], `${method} ${suffix}`);
    assert.deepEqual([hidden.status, hidden.body.code], [404, "unknown_entity_type"], `${method} ${suffix}`);
  }
  // A type nobody declared does not exist for the server either: nothing is created under a made-up name.
  for (const type of ["dragons", "Characters", "a".repeat(40), "pets%2F..", "__proto__"]) {
    const res = await call(env.app, "POST", `${SERVER_ALICE}/entities/${type}`, "sk_a", { body: { name: "x" } });
    assert.deepEqual([res.status, res.body.code], [404, "unknown_entity_type"], type);
  }
  assert.deepEqual(await env.entities.list(OWNER, ALICE), [await env.entities.get(OWNER, ALICE, ghost)]);
});

test("a player's client lists the entity types it can see and what it may do with each; a type closed to it, and every type's note, is left out", async () => {
  const env = setup();
  // Nothing configured: the default type, which the client only reads.
  assert.deepEqual((await call(env.app, "GET", "/api/player/entities", "pk_a", alice)).body, {
    types: [{ name: "characters", player: "read", maxPerPlayer: 3, public: false }],
  });
  await declare(env, [{ ...CHARACTERS, description: "Heroes the server makes" }, PETS, GHOSTS]);
  const listed = await call(env.app, "GET", "/api/player/entities", "pk_a", alice);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body, {
    types: [
      { name: "characters", player: "read", maxPerPlayer: 3, public: false },
      { name: "pets", player: "write", maxPerPlayer: 2, public: true },
    ],
  });
  // What the player holds, or anyone else does, is not in it: the list is the same for every player and for none.
  await create(env, SERVER_ALICE, "characters", "Hero");
  await create(env, SERVER_ALICE, "ghosts", "Boo");
  assert.deepEqual((await call(env.app, "GET", "/api/player/entities", "pk_a", alice)).body, listed.body);
  assert.deepEqual((await call(env.app, "GET", "/api/player/entities", "pk_a", bob)).body, listed.body);
  // The game's server sees every declared type, the closed one too, in the same shape.
  const server = await call(env.app, "GET", `${SERVER_ALICE}/entities`, "sk_a");
  assert.deepEqual(server.body.types.map((t: { name: string; player: string }) => [t.name, t.player]), [
    ["characters", "read"],
    ["pets", "write"],
    ["ghosts", "none"],
  ]);
  assert.ok(server.body.types.every((t: object) => !("description" in t)), "a type's note is for whoever edits the policy");
  // None declared: none listed.
  await declare(env, []);
  assert.deepEqual((await call(env.app, "GET", "/api/player/entities", "pk_a", alice)).body, { types: [] });
});

test("the entity type list takes GET alone, no parameters, and only the key each route is for; another player's types are not a route", async () => {
  const env = setup();
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal((await call(env.app, method, "/api/player/entities", "pk_a", { ...alice, body: {} })).status, 405, method);
    assert.equal((await call(env.app, method, `${SERVER_ALICE}/entities`, "sk_a", { body: {} })).status, 405, method);
  }
  const parameter = await call(env.app, "GET", "/api/player/entities?all=1", "pk_a", alice);
  assert.deepEqual([parameter.status, parameter.body.code], [400, "unknown_parameter"]);
  assert.deepEqual((await call(env.app, "GET", "/api/player/entities", "pk_a")).body.code, "session_required");
  assert.deepEqual((await call(env.app, "GET", "/api/player/entities", "sk_a", alice)).body.code, "public_key_required");
  assert.deepEqual((await call(env.app, "GET", `${SERVER_ALICE}/entities`, "pk_a", alice)).body.code, "secret_key_required");
  assert.deepEqual((await call(env.app, "GET", `${SERVER_ALICE}/entities`, "ak_a")).body.code, "secret_key_required");
  assert.equal((await call(env.app, "GET", `/api/players/${encodeURIComponent(BOB)}/entities`, "pk_a", alice)).status, 404);
});

test("a policy nobody can read lists no entity types, to a player's client or to the game's server", async () => {
  const env = setup();
  await env.policies.set(OWNER, "{ not json");
  assert.deepEqual((await call(env.app, "GET", "/api/player/entities", "pk_a", alice)).body, { types: [] });
  assert.deepEqual((await call(env.app, "GET", `${SERVER_ALICE}/entities`, "sk_a")).body, { types: [] });
});

test("a name is 1-64 characters of plain text, a body takes only the name, and a rename of nothing is not_found", async () => {
  const env = setup();
  for (const [body, code] of [
    [{}, "invalid_entity_name"],
    [{ name: "" }, "invalid_entity_name"],
    [{ name: "   " }, "invalid_entity_name"],
    [{ name: "​​" }, "invalid_entity_name"],
    [{ name: 7 }, "invalid_entity_name"],
    [{ name: "x".repeat(65) }, "invalid_entity_name"],
    [{ name: "Hero", type: "pets" }, "unknown_field"],
    [{ name: "Hero", playerId: BOB }, "unknown_field"],
    [{ name: "Hero", id: "ent_AAAAAAAAAAAAAAAAAAAAAA" }, "unknown_field"],
  ] as const) {
    const res = await call(env.app, "POST", `${SERVER_ALICE}/entities/characters`, "sk_a", { body });
    assert.deepEqual([res.status, res.body.code], [400, code], JSON.stringify(body));
  }
  assert.deepEqual(await env.entities.list(OWNER, ALICE), []);
  const absent = "ent_AAAAAAAAAAAAAAAAAAAAAA";
  for (const [method, body] of [["PATCH", { name: "x" }], ["DELETE", undefined], ["GET", undefined]] as const) {
    const res = await call(env.app, method, `${SERVER_ALICE}/entities/characters/${absent}`, "sk_a", { body });
    assert.deepEqual([res.status, res.body.code], [404, "not_found"], method);
  }
});

test("an entity has data, files and stats of its own, held to the access policy exactly like the player's", async () => {
  const env = setup();
  const id = await create(env, SERVER_ALICE, "characters", "Hero");
  const mine = `/api/player/entities/characters/${id}`;
  const server = `${SERVER_ALICE}/entities/characters/${id}`;
  // The player writes what the policy lets players write, on the entity as on themselves.
  assert.equal((await call(env.app, "PUT", `${mine}/data/loadout`, "pk_a", { ...alice, body: { value: "sword" } })).status, 200);
  assert.equal((await call(env.app, "PUT", "/api/player/data/loadout", "pk_a", { ...alice, body: { value: "own" } })).status, 200);
  assert.equal((await call(env.app, "PUT", `${server}/data/server.level`, "sk_a", { body: { value: 7 } })).status, 200);
  assert.equal((await call(env.app, "PUT", `${server}/data/private.ban`, "sk_a", { body: { value: true } })).status, 200);
  const refused = await call(env.app, "PUT", `${mine}/data/server.level`, "pk_a", { ...alice, body: { value: 99 } });
  assert.deepEqual([refused.status, refused.body.code], [403, "server_only"]);
  assert.equal((await call(env.app, "GET", `${mine}/data/private.ban`, "pk_a", alice)).status, 404, "hidden is absent");
  assert.deepEqual((await call(env.app, "GET", `${mine}/data`, "pk_a", alice)).body.entries.map((e: any) => [e.key, e.value]), [["loadout", "sword"], ["server.level", 7]]);
  assert.deepEqual((await call(env.app, "GET", `${server}/data`, "sk_a")).body.entries.map((e: any) => e.key), ["loadout", "private.ban", "server.level"]);
  // The entity's values are its own: the player's are untouched, and the other way round.
  assert.equal((await call(env.app, "GET", "/api/player/data/loadout", "pk_a", alice)).body.value, "own");
  assert.equal((await call(env.app, "GET", "/api/player/data/server.level", "pk_a", alice)).status, 404);
  const batch = await call(env.app, "POST", `${mine}/data`, "pk_a", { ...alice, body: { operations: [{ op: "set", key: "a", value: 1 }, { op: "delete", key: "loadout" }] } });
  assert.equal(batch.status, 200, JSON.stringify(batch.body));
  // Files: the same handler, the same headers, the entity's own object key.
  assert.equal((await call(env.app, "PUT", `${mine}/files/save`, "pk_a", { ...alice, raw: "hero's save" })).status, 200);
  assert.equal(env.objects.get(objectKey(ALICE, `${id}/save`, env.objects))?.toString(), "hero's save");
  const file = await call(env.app, "GET", `${mine}/files/save`, "pk_a", alice);
  assert.deepEqual([file.status, file.body, file.headers.get("content-disposition"), file.headers.get("content-security-policy")], [200, "hero's save", "attachment", "sandbox"]);
  assert.deepEqual((await call(env.app, "PUT", `${mine}/files/server.replay`, "pk_a", { ...alice, raw: "x" })).body.code, "server_only");
  assert.deepEqual((await call(env.app, "GET", "/api/player/files", "pk_a", alice)).body.files, []);
  // The limits are the player's own, per entity.
  const small = setup({ limits: { maxDataKeysPerPlayer: 1, maxFilesPerPlayer: 1 } });
  const other = await create(small, SERVER_ALICE, "characters", "Hero");
  const base = `${SERVER_ALICE}/entities/characters/${other}`;
  assert.equal((await call(small.app, "PUT", `${SERVER_ALICE}/data/k`, "sk_a", { body: { value: 1 } })).status, 200);
  assert.equal((await call(small.app, "PUT", `${base}/data/k`, "sk_a", { body: { value: 1 } })).status, 200, "the player's key does not count against the entity");
  assert.deepEqual((await call(small.app, "PUT", `${base}/data/k2`, "sk_a", { body: { value: 1 } })).body.code, "key_limit");
  assert.equal((await call(small.app, "PUT", `${base}/files/a`, "sk_a", { raw: "x" })).status, 200);
  assert.deepEqual((await call(small.app, "PUT", `${base}/files/b`, "sk_a", { raw: "x" })).body.code, "file_limit");
});

test("another player, another scope and another project can't reach an entity: every route answers as for one that does not exist", async () => {
  const env = setup();
  await declare(env, [CHARACTERS, PETS]);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const rex = await create(env, SERVER_ALICE, "pets", "Rex");
  await call(env.app, "PUT", `${SERVER_ALICE}/entities/characters/${hero}/data/level`, "sk_a", { body: { value: 7, visibility: "public" } });
  await call(env.app, "PUT", `${SERVER_ALICE}/entities/pets/${rex}/files/photo`, "sk_a", { raw: "rex" });
  const absent = "ent_AAAAAAAAAAAAAAAAAAAAAA";
  const routes: [string, (id: string, type: string) => string, unknown][] = [
    ["GET", (id, type) => `/${type}/${id}`, undefined],
    ["PATCH", (id, type) => `/${type}/${id}`, { name: "Stolen" }],
    ["DELETE", (id, type) => `/${type}/${id}`, undefined],
    ["GET", (id, type) => `/${type}/${id}/data`, undefined],
    ["GET", (id, type) => `/${type}/${id}/data/level`, undefined],
    ["PUT", (id, type) => `/${type}/${id}/data/level`, { value: 0 }],
    ["DELETE", (id, type) => `/${type}/${id}/data/level`, undefined],
    ["GET", (id, type) => `/${type}/${id}/files`, undefined],
    ["GET", (id, type) => `/${type}/${id}/files/photo`, undefined],
    ["DELETE", (id, type) => `/${type}/${id}/files/photo`, undefined],
    ["GET", (id, type) => `/${type}/${id}/stats`, undefined],
    ["POST", (id, type) => `/${type}/${id}/stats`, { updates: [{ name: "xp", value: 1 }] }],
  ];
  // Who tries: Bob with his own session, the server naming Bob, the same keys in another scope, another project.
  const callers: [string, string, string, Options][] = [
    ["bob", "/api/player/entities", "pk_a", bob],
    ["the server naming bob", `${SERVER_BOB}/entities`, "sk_a", {}],
    ["alice in another scope", "/api/player/entities", "pk_a", { ...alice, scope: "editor" }],
    ["the server in another scope", `${SERVER_ALICE}/entities`, "sk_a", { scope: "editor" }],
    ["another project's server", `${SERVER_ALICE}/entities`, "sk_b", {}],
    ["alice in another project", "/api/player/entities", "pk_b", alice],
  ];
  for (const [who, base, key, options] of callers) {
    for (const [method, suffix, body] of routes) {
      for (const [id, type] of [[hero, "characters"], [rex, "pets"]] as const) {
        const [real, none] = await Promise.all([id, absent].map((target) => call(env.app, method, `${base}${suffix(target, type)}`, key, { ...options, body })));
        assert.deepEqual([real.status, real.body], [none.status, none.body], `${who}: ${method} ${suffix(id, type)}`);
        assert.ok(real.status === 404 || real.status === 403, `${who}: ${method} ${suffix(id, type)} -> ${real.status}`);
        assert.doesNotMatch(JSON.stringify(real.body), /Hero|Rex/);
      }
    }
  }
  // Nothing happened to either.
  assert.deepEqual((await env.entities.list(OWNER, ALICE)).map((e) => e.name).sort(), ["Hero", "Rex"]);
  assert.equal((await env.data.get(OWNER, ALICE, "level", hero))?.value, "7");
  assert.equal(env.objects.get(objectKey(ALICE, `${rex}/photo`, env.objects))?.toString(), "rex");
  assert.deepEqual(await env.entities.list(OWNER, BOB), []);
});

test("the type in the path must be the entity's own: an entity is never reached, written or deleted under another type", async () => {
  const env = setup();
  await declare(env, [CHARACTERS, PETS]);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  for (const [method, suffix, body] of [["GET", "", undefined], ["DELETE", "", undefined], ["PATCH", "", { name: "x" }], ["GET", "/data", undefined], ["PUT", "/data/k", { value: 1 }], ["GET", "/stats", undefined]] as const) {
    // "pets" lets players delete; "characters" does not. Naming the wrong type must not borrow its rules.
    for (const [base, key, options] of [["/api/player/entities/pets", "pk_a", alice], [`${SERVER_ALICE}/entities/pets`, "sk_a", {}]] as const) {
      const res = await call(env.app, method, `${base}/${hero}${suffix}`, key, { ...options, body });
      assert.deepEqual([res.status, res.body.code], [404, "not_found"], `${method} ${base}${suffix}`);
    }
  }
  assert.ok(await env.entities.get(OWNER, ALICE, hero));
});

test("an id that is not ent_-shaped is refused before any store is asked, and never addresses the player's own values", async () => {
  let storeCalls = 0;
  const env = setup({ onStoreCall: () => storeCalls++ });
  await declare(env, [CHARACTERS, PETS]);
  await call(env.app, "PUT", `${SERVER_ALICE}/data/level`, "sk_a", { body: { value: "alice's own" } });
  for (const id of ["chr_AAAAAAAAAAAAAAAAAAAAAA", "ent_", "ent_short", "ent_AAAAAAAAAAAAAAAAAAAAAAA", "ENT_AAAAAAAAAAAAAAAAAAAAAA", "ent_AAAAAAAAAAAAAAAAAAAA..", "grp_AAAAAAAAAAAAAAAAAAAAAA", "ent_AAAAAAAAAAAAAAAAAAAA%2F", "level", "%20", encodeURIComponent(ALICE)]) {
    storeCalls = 0;
    for (const [method, path, key, options] of [
      ["GET", `/api/player/entities/characters/${id}`, "pk_a", alice],
      ["DELETE", `/api/player/entities/pets/${id}`, "pk_a", alice],
      ["GET", `/api/player/entities/characters/${id}/data`, "pk_a", alice],
      ["GET", `/api/player/entities/characters/${id}/data/level`, "pk_a", alice],
      ["PUT", `/api/player/entities/characters/${id}/files/save`, "pk_a", alice],
      ["GET", `/api/player/entities/characters/${id}/stats`, "pk_a", alice],
      ["GET", `${SERVER_ALICE}/entities/characters/${id}/data/level`, "sk_a", {}],
      ["DELETE", `${SERVER_ALICE}/entities/characters/${id}`, "sk_a", {}],
      ["GET", `/api/players/${encodeURIComponent(ALICE)}/entities/pets/${id}/data/level`, "pk_a", bob],
    ] as const) {
      const res = await call(env.app, method, path, key, { ...options, raw: method === "PUT" ? "x" : undefined });
      assert.deepEqual([res.status, res.body.code], [400, "invalid_entity_id"], `${method} ${path}`);
      assert.doesNotMatch(JSON.stringify(res.body), /alice's own/, path);
    }
    assert.equal(storeCalls, 0, `no store was asked for ${JSON.stringify(id)}`);
  }
});

test("the per-type limit and the total across types hold when creates arrive at once", async () => {
  const env = setup();
  const types = Array.from({ length: 6 }, (_, i) => ({ name: `type-${i}`, player: "write", maxPerPlayer: 5, public: false }));
  await declare(env, types);
  // Twenty creates of one type at once: exactly five land.
  const one = await Promise.all(Array.from({ length: 20 }, (_, i) => call(env.app, "POST", "/api/player/entities/type-0", "pk_a", { ...alice, body: { name: `e${i}` } })));
  assert.equal(one.filter((r) => r.status === 200).length, 5);
  assert.ok(one.filter((r) => r.status !== 200).every((r) => r.status === 403 && r.body.code === "entity_limit"));
  // Thirty across every type, from the client and the server at once: the total stops at the cap, whatever the types allow.
  const all = await Promise.all(
    Array.from({ length: 30 }, (_, i) =>
      i % 2
        ? call(env.app, "POST", `/api/player/entities/type-${1 + (i % 5)}`, "pk_a", { ...alice, body: { name: `e${i}` } })
        : call(env.app, "POST", `${SERVER_ALICE}/entities/type-${1 + (i % 5)}`, "sk_a", { body: { name: `e${i}` } })
    )
  );
  assert.equal((await env.entities.list(OWNER, ALICE)).length, MAX_ENTITIES_PER_PLAYER);
  const refusals = new Set(all.filter((r) => r.status !== 200).map((r) => `${r.status} ${r.body.code}`));
  assert.ok([...refusals].every((r) => r === "403 entity_total_limit" || r === "403 entity_limit"), [...refusals].join());
  assert.ok(refusals.has("403 entity_total_limit"));
  const total = all.find((r) => r.body.code === "entity_total_limit");
  assert.equal(total?.body.limit, MAX_ENTITIES_PER_PLAYER);
  // Another player's count is their own.
  assert.equal((await call(env.app, "POST", "/api/player/entities/type-0", "pk_a", { ...bob, body: { name: "bob's" } })).status, 200);
  // Deleting one makes room for exactly one.
  const [first] = await env.entities.list(OWNER, ALICE);
  assert.equal((await call(env.app, "DELETE", `${SERVER_ALICE}/entities/${first.type}/${first.entityId}`, "sk_a")).status, 200);
  const again = await Promise.all(Array.from({ length: 4 }, () => call(env.app, "POST", `${SERVER_ALICE}/entities/type-5`, "sk_a", { body: { name: "again" } })));
  assert.equal(again.filter((r) => r.status === 200).length, 1);
});

test("deleting an entity removes everything it holds, objects included, and nothing of the player or another entity", async () => {
  const env = setup();
  await env.stats.setDefinitions(OWNER, JSON.stringify({ version: 1, stats: [{ name: "xp", aggregation: "sum", order: "desc", reset: "never", writes: "server", entity: "characters" }] }), []);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const other = await create(env, SERVER_ALICE, "characters", "Other");
  for (const base of [SERVER_ALICE, `${SERVER_ALICE}/entities/characters/${hero}`, `${SERVER_ALICE}/entities/characters/${other}`]) {
    assert.equal((await call(env.app, "PUT", `${base}/data/level`, "sk_a", { body: { value: 1 } })).status, 200);
    assert.equal((await call(env.app, "PUT", `${base}/data/private.ban`, "sk_a", { body: { value: 1 } })).status, 200);
    assert.equal((await call(env.app, "PUT", `${base}/files/save`, "sk_a", { raw: "bytes" })).status, 200);
  }
  for (const id of [hero, other]) {
    assert.equal((await call(env.app, "POST", `${SERVER_ALICE}/entities/characters/${id}/stats`, "sk_a", { body: { updates: [{ name: "xp", value: 5 }] } })).status, 200);
  }
  assert.deepEqual((await call(env.app, "DELETE", `${SERVER_ALICE}/entities/characters/${hero}`, "sk_a")).body, { deleted: true });
  assert.deepEqual(await env.data.list(OWNER, ALICE, hero), []);
  assert.deepEqual(await env.files.list(OWNER, ALICE, hero), []);
  assert.deepEqual(await env.stats.list(OWNER, ALICE, hero), []);
  assert.equal(env.objects.has(objectKey(ALICE, `${hero}/save`, env.objects)), false, "the object went with its entry");
  for (const entity of ["", other]) {
    assert.deepEqual((await env.data.list(OWNER, ALICE, entity)).map((e) => e.key), ["level", "private.ban"]);
    assert.equal(env.objects.has(objectKey(ALICE, entity ? `${entity}/save` : "save", env.objects)), true);
  }
  assert.deepEqual((await env.stats.list(OWNER, ALICE, other)).map((v) => v.value), [5]);
  // It is gone from its board too, at once.
  assert.deepEqual((await call(env.app, "GET", "/api/server/leaderboards/xp", "sk_a")).body.entries.map((e: any) => e.entityId), [other]);
});

test("nothing lands under a deleted entity: a write that was already past its checks is refused in the store's own step", async () => {
  // Each store asked directly, as a request that read the registry just before the delete would ask it.
  const env = setup();
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const base = `${SERVER_ALICE}/entities/characters/${hero}`;
  assert.equal((await call(env.app, "PUT", `${base}/data/level`, "sk_a", { body: { value: 1 } })).status, 200);
  assert.equal((await call(env.app, "DELETE", base, "sk_a")).status, 200);
  const file = { name: "save", size: 1, contentType: "application/octet-stream", etag: "e".repeat(64), updatedAt: "2026-11-18T00:00:00.000Z" };
  const write = { name: "xp", period: "all", keep: ["all"], aggregation: "sum" as const, value: 1 };
  const late = [
    () => env.data.set(OWNER, ALICE, "level", "2", { maxKeys: 10, registered: true }, hero),
    () => env.data.apply(OWNER, ALICE, [{ op: "set", key: "level", value: "2" }], { maxKeys: 10, registered: true }, hero),
    () => env.files.put(OWNER, ALICE, { ...file, registered: true }, undefined, hero),
    () => env.stats.apply(OWNER, ALICE, [write], { at: "2026-11-18T00:00:00.000Z", definitions: null, registered: true }, hero),
  ];
  for (const [i, attempt] of late.entries()) await assert.rejects(attempt(), { name: "EntityGoneError" }, `write ${i}`);
  for (const store of [env.data, env.files, env.stats]) assert.deepEqual(await store.entities(OWNER, ALICE), []);
  // Over HTTP it is the answer every route gives for an entity that is not there.
  for (const [method, path, options] of [
    ["PUT", `${base}/data/level`, { body: { value: 2 } }],
    ["POST", `${base}/data`, { body: { operations: [{ op: "set", key: "level", value: 2 }] } }],
    ["PUT", `${base}/files/save`, { raw: "x" }],
    ["POST", `${base}/stats`, { body: { updates: [{ name: "xp", value: 1 }] } }],
  ] as const) {
    const res = await call(env.app, method, path, "sk_a", options);
    assert.deepEqual([res.status, res.body.code], [404, "not_found"], `${method} ${path}`);
  }
  assert.equal(env.objects.size, 0);
});

test("an entity deleted between a write's check and the write itself: the write is refused, nothing is left, and the answer is not_found", async () => {
  // The registry answers "it exists" once more after the entity was deleted: the window a real request has.
  let deleteNow: (() => Promise<unknown>) | null = null;
  const env = setup({
    wrapEntities: (store) => ({
      ...store,
      get: async (...args) => {
        const found = await store.get(...args);
        const run = deleteNow;
        deleteNow = null;
        if (run) await run();
        return found;
      },
    }),
  });
  for (const [method, suffix, options] of [
    ["PUT", "/data/level", { body: { value: 1 } }],
    ["POST", "/data", { body: { operations: [{ op: "set", key: "level", value: 1 }] } }],
    ["PUT", "/files/save", { raw: "bytes" }],
    ["POST", "/stats", { body: { updates: [{ name: "xp", value: 1 }] } }],
  ] as const) {
    const hero = await create(env, SERVER_ALICE, "characters", "Hero");
    const base = `${SERVER_ALICE}/entities/characters/${hero}`;
    deleteNow = () => call(env.app, "DELETE", base, "sk_a");
    const res = await call(env.app, method, `${base}${suffix}`, "sk_a", options);
    assert.deepEqual([res.status, res.body.code], [404, "not_found"], `${method} ${suffix}`);
    for (const store of [env.data, env.files, env.stats]) assert.deepEqual(await store.entities(OWNER, ALICE), [], `${method} ${suffix}`);
    assert.equal(env.objects.size, 0, "no object without an entry");
    assert.deepEqual(await env.entities.list(OWNER, ALICE), []);
  }
});

test("a file whose bytes arrive after its entity was deleted is removed again: no object is left that nothing indexes", async () => {
  const env = setup();
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const base = `${SERVER_ALICE}/entities/characters/${hero}`;
  // The upload is past the index (the entity existed then); the entity is deleted, whole, before its bytes are stored.
  env.hooks.beforeObjectPut = async () => {
    env.hooks.beforeObjectPut = null;
    assert.equal((await call(env.app, "DELETE", base, "sk_a")).status, 200);
  };
  const res = await call(env.app, "PUT", `${base}/files/save`, "sk_a", { raw: "bytes" });
  assert.deepEqual([res.status, res.body.code], [404, "not_found"]);
  assert.equal(env.objects.size, 0, "the object did not outlive its entity");
  assert.deepEqual(await env.files.entities(OWNER, ALICE), []);
});

test("a player cannot delete an entity that holds something the policy keeps past account deletion; the game's server can", async () => {
  const env = setup();
  await declare(env, [PETS], [{ match: "private.ban", player: "none", retain: "fraud_prevention" }]);
  const banned = (await call(env.app, "POST", "/api/player/entities/pets", "pk_a", { ...alice, body: { name: "Banned" } })).body.id as string;
  const clean = (await call(env.app, "POST", "/api/player/entities/pets", "pk_a", { ...alice, body: { name: "Clean" } })).body.id as string;
  assert.equal((await call(env.app, "PUT", `${SERVER_ALICE}/entities/pets/${banned}/data/private.ban`, "sk_a", { body: { value: "cheating" } })).status, 200);
  const refused = await call(env.app, "DELETE", `/api/player/entities/pets/${banned}`, "pk_a", alice);
  assert.deepEqual([refused.status, refused.body.code], [409, "entity_retained"]);
  assert.doesNotMatch(JSON.stringify(refused.body), /private\.ban|cheating|fraud/, "it names nothing that is kept");
  assert.equal((await env.data.get(OWNER, ALICE, "private.ban", banned))?.value, '"cheating"');
  assert.ok(await env.entities.get(OWNER, ALICE, banned));
  assert.deepEqual((await call(env.app, "DELETE", `/api/player/entities/pets/${clean}`, "pk_a", alice)).body, { deleted: true });
  // The studio's server removes it, and everything on it.
  assert.deepEqual((await call(env.app, "DELETE", `${SERVER_ALICE}/entities/pets/${banned}`, "sk_a")).body, { deleted: true });
  assert.deepEqual(await env.data.entities(OWNER, ALICE), []);
});

test("other players read an entity's public values and files only when its type is public; otherwise it is exactly like one that does not exist", async () => {
  const env = setup();
  await declare(env, [CHARACTERS, PETS, GHOSTS]);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const rex = await create(env, SERVER_ALICE, "pets", "Rex");
  for (const [type, id] of [["characters", hero], ["pets", rex]] as const) {
    const base = `${SERVER_ALICE}/entities/${type}/${id}`;
    await call(env.app, "PUT", `${base}/data/look`, "sk_a", { body: { value: "crown", visibility: "public" } });
    await call(env.app, "PUT", `${base}/data/secret`, "sk_a", { body: { value: "mine" } });
    await call(env.app, "PUT", `${base}/data/private.note`, "sk_a", { body: { value: "hidden", visibility: "public" } });
    await call(env.app, "PUT", `${base}/files/avatar?visibility=public`, "sk_a", { raw: "png" });
    await call(env.app, "PUT", `${base}/files/save`, "sk_a", { raw: "save" });
  }
  const theirs = (type: string, id: string) => `/api/players/${encodeURIComponent(ALICE)}/entities/${type}/${id}`;
  // A public type: what was made public, and nothing the policy closes to players whatever its visibility.
  assert.deepEqual((await call(env.app, "GET", `${theirs("pets", rex)}/data`, "pk_a", bob)).body.entries.map((e: any) => e.key), ["look"]);
  assert.equal((await call(env.app, "GET", `${theirs("pets", rex)}/data/look`, "pk_a", bob)).body.value, "crown");
  assert.deepEqual((await call(env.app, "GET", `${theirs("pets", rex)}/files`, "pk_a", bob)).body.files.map((f: any) => f.name), ["avatar"]);
  assert.equal((await call(env.app, "GET", `${theirs("pets", rex)}/files/avatar`, "pk_a", bob)).body, "png");
  for (const hidden of ["/data/secret", "/data/private.note", "/files/save"]) {
    const res = await call(env.app, "GET", `${theirs("pets", rex)}${hidden}`, "pk_a", bob);
    assert.deepEqual([res.status, res.body.code], [404, "not_found"], hidden);
  }
  // A type that is not public: every read answers exactly as for an id nothing has.
  const absent = "ent_AAAAAAAAAAAAAAAAAAAAAA";
  for (const suffix of ["/data", "/data/look", "/files", "/files/avatar"]) {
    const [real, none] = await Promise.all([hero, absent].map((id) => call(env.app, "GET", `${theirs("characters", id)}${suffix}`, "pk_a", bob)));
    assert.deepEqual([real.status, real.body], [none.status, none.body], suffix);
    assert.deepEqual([real.status, real.body.code], [404, "not_found"], suffix);
  }
  // A visitor only reads values and files: nothing else of an entity has a route for them, and nothing writes.
  for (const [method, suffix] of [["GET", ""], ["GET", "/stats"], ["PUT", "/data/look"], ["DELETE", "/data/look"], ["PUT", "/files/avatar"], ["DELETE", ""], ["PATCH", ""]] as const) {
    const res = await call(env.app, method, `${theirs("pets", rex)}${suffix}`, "pk_a", { ...bob, body: method === "GET" ? undefined : { value: "defaced", name: "defaced" } });
    assert.ok(res.status === 404 || res.status === 405, `${method} ${suffix}: ${res.status}`);
  }
  assert.equal((await env.data.get(OWNER, ALICE, "look", rex))?.value, '"crown"');
  assert.equal((await call(env.app, "GET", `/api/players/${encodeURIComponent(ALICE)}/entities/pets`, "pk_a", bob)).status, 404, "another player's entities are not listed");
  // A deleted player's entity shows nothing either.
  assert.equal((await call(env.app, "DELETE", SERVER_ALICE, "sk_a")).status, 200);
  assert.equal((await call(env.app, "GET", `${theirs("pets", rex)}/data/look`, "pk_a", bob)).status, 404);
});

// --- lookup by id ---------------------------------------------------------------

test("lookup by id: a server sees any entity of its project and scope, and nothing of another's", async () => {
  const env = setup();
  await declare(env, [CHARACTERS, GHOSTS]);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const ghost = await create(env, SERVER_BOB, "ghosts", "Boo");
  assert.deepEqual((await call(env.app, "GET", `/api/server/entities/${hero}`, "sk_a")).body, { id: hero, kind: "entity", type: "characters", playerId: ALICE, name: "Hero" });
  assert.deepEqual((await call(env.app, "GET", `/api/server/entities/${ghost}`, "sk_a")).body, { id: ghost, kind: "entity", type: "ghosts", playerId: BOB, name: "Boo" });
  for (const [key, options] of [["sk_b", {}], ["sk_a", { scope: "editor" }]] as const) {
    const res = await call(env.app, "GET", `/api/server/entities/${hero}`, key, options);
    assert.deepEqual([res.status, res.body.code], [404, "not_found"], `${key} ${JSON.stringify(options)}`);
  }
  assert.equal((await call(env.app, "POST", `/api/server/entities/${hero}`, "sk_a")).status, 405);
});

test("lookup by id: a player sees their own entities, and another player's only when its type is public; hidden is exactly like absent", async () => {
  const env = setup();
  await declare(env, [CHARACTERS, PETS, GHOSTS]);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const rex = await create(env, SERVER_ALICE, "pets", "Rex");
  const ghost = await create(env, SERVER_ALICE, "ghosts", "Boo");
  const absent = "ent_AAAAAAAAAAAAAAAAAAAAAA";
  const look = (id: string, who: Options, key = "pk_a") => call(env.app, "GET", `/api/entities/${id}`, key, who);
  // Her own: the private type too, but not one closed to players' clients.
  assert.deepEqual((await look(hero, alice)).body, { id: hero, kind: "entity", type: "characters", playerId: ALICE, name: "Hero" });
  assert.deepEqual((await look(rex, alice)).body, { id: rex, kind: "entity", type: "pets", playerId: ALICE, name: "Rex" });
  // Bob: the public type only.
  assert.deepEqual((await look(rex, bob)).body, { id: rex, kind: "entity", type: "pets", playerId: ALICE, name: "Rex" });
  const none = await look(absent, bob);
  assert.deepEqual([none.status, none.body.code], [404, "not_found"]);
  for (const [id, who, why] of [
    [hero, bob, "another player's entity of a type that is not public"],
    [ghost, bob, "a type closed to players' clients, public or not"],
    [ghost, alice, "her own entity of a type closed to players' clients"],
    [rex, { ...bob, scope: "editor" }, "another scope"],
  ] as const) {
    const res = await look(id, who);
    assert.deepEqual([res.status, res.body], [none.status, none.body], why);
  }
  assert.deepEqual((await look(rex, alice, "pk_b")).status, 404, "another project");
  // Once the type is public it is seen; once it is not declared at all, nobody's client sees it.
  await declare(env, [{ ...CHARACTERS, public: true }]);
  assert.equal((await look(hero, bob)).body.name, "Hero");
  assert.deepEqual([(await look(rex, alice)).status, (await look(rex, bob)).status], [404, 404]);
});

test("lookup by id: a player id is answered from its form alone, the same whether or not it has an account or anything stored", async () => {
  let storeCalls = 0;
  const env = setup({ onStoreCall: () => storeCalls++ });
  await call(env.app, "PUT", `${SERVER_BOB}/data/level`, "sk_a", { body: { value: 1 } });
  await create(env, SERVER_BOB, "characters", "Bob's");
  storeCalls = 0;
  const answers = [];
  for (const id of [BOB, NOBODY, ALICE]) {
    const res = await call(env.app, "GET", `/api/entities/${encodeURIComponent(id)}`, "pk_a", alice);
    assert.deepEqual([res.status, res.body], [200, { id, kind: "player", playerId: id }]);
    answers.push(JSON.stringify(res.body).replaceAll(id, "<id>"));
    const asServer = await call(env.app, "GET", `/api/server/entities/${encodeURIComponent(id)}`, "sk_a");
    assert.deepEqual(asServer.body, res.body);
  }
  assert.equal(new Set(answers).size, 1, "nothing in the answer depends on the id");
  assert.equal(storeCalls, 0, "no store was asked about a player id");
});

test("lookup by id: an exact id only; a reserved group id is not_found, anything else is refused before any store is asked", async () => {
  let storeCalls = 0;
  const env = setup({ onStoreCall: () => storeCalls++ });
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  storeCalls = 0;
  const group = await call(env.app, "GET", "/api/entities/grp_AAAAAAAAAAAAAAAAAAAAAA", "pk_a", alice);
  assert.deepEqual([group.status, group.body.code], [404, "not_found"]);
  // A prefix, a name, a wildcard, a longer id, the old form: none of them finds the entity.
  for (const id of [hero.slice(0, 10), `${hero}A`, hero.toUpperCase(), "Hero", "ent_%25", "ent_*", "chr_AAAAAAAAAAAAAAAAAAAAAA", "characters", "%25", `${hero}%00`]) {
    for (const [path, key, who] of [[`/api/entities/${id}`, "pk_a", alice], [`/api/server/entities/${id}`, "sk_a", {}]] as const) {
      const res = await call(env.app, "GET", path, key, who);
      assert.deepEqual([res.status, res.body.code], [400, "invalid_id"], path);
      assert.doesNotMatch(JSON.stringify(res.body), /Hero/);
    }
  }
  assert.equal(storeCalls, 0);
  for (const path of [`/api/entities/${hero}?name=Hero`, `/api/entities/${hero}?prefix=1`]) {
    assert.equal((await call(env.app, "GET", path, "pk_a", alice)).body.code, "unknown_parameter");
  }
  for (const path of ["/api/entities", `/api/entities/${hero}/data`, "/api/server/entities"]) {
    assert.equal((await call(env.app, "GET", path, path.includes("server") ? "sk_a" : "pk_a", alice)).status, 404, path);
  }
});

test("lookups have a budget of their own per player: guessing ids runs out long before the player's requests do", async () => {
  const env = setup({ limits: { entityLookupsPerMinute: 3 } });
  for (let i = 0; i < 3; i++) assert.equal((await call(env.app, "GET", "/api/entities/ent_AAAAAAAAAAAAAAAAAAAAAA", "pk_a", alice)).status, 404);
  const limited = await call(env.app, "GET", "/api/entities/ent_AAAAAAAAAAAAAAAAAAAAAA", "pk_a", alice);
  assert.deepEqual([limited.status, limited.body.code], [429, "rate_limited"]);
  // Another player's lookups, and her own other requests, are not spent by it.
  assert.equal((await call(env.app, "GET", "/api/entities/ent_AAAAAAAAAAAAAAAAAAAAAA", "pk_a", bob)).status, 404);
  assert.equal((await call(env.app, "GET", "/api/player/data", "pk_a", alice)).status, 200);
});

// --- stats per entity type --------------------------------------------------------

const STATS = {
  version: 1,
  stats: [
    { name: "xp", aggregation: "sum", entity: "characters" },
    { name: "wins", aggregation: "sum" },
    { name: "tricks", aggregation: "max", entity: "pets", writes: "player" },
  ],
};

async function withStats(env: Env) {
  await declare(env, [CHARACTERS, PETS]);
  assert.equal((await call(env.app, "PUT", "/api/admin/stats", "ak_a", { body: STATS })).status, 200);
}

test("a stat kept per entity type is written through such an entity's stats and ranks those entities; a board of players never ranks an entity, nor the other way round", async () => {
  const env = setup();
  await withStats(env);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const mage = await create(env, SERVER_ALICE, "characters", "Mage");
  const bobs = await create(env, SERVER_BOB, "characters", "Bob's");
  const rex = await create(env, SERVER_ALICE, "pets", "Rex");
  const stats = (server: string, type: string, id: string) => `${server}/entities/${type}/${id}/stats`;
  const write = (path: string, name: string, value: number) => call(env.app, "POST", path, "sk_a", { body: { updates: [{ name, value }] } });
  assert.equal((await write(stats(SERVER_ALICE, "characters", hero), "xp", 50)).status, 200);
  assert.equal((await write(stats(SERVER_ALICE, "characters", mage), "xp", 90)).status, 200);
  assert.equal((await write(stats(SERVER_BOB, "characters", bobs), "xp", 70)).status, 200);
  assert.equal((await write(`${SERVER_ALICE}/stats`, "wins", 3)).status, 200);
  // Each level lists only its own stats.
  assert.deepEqual((await call(env.app, "GET", `/api/player/entities/characters/${hero}/stats`, "pk_a", alice)).body.stats.map((s: any) => [s.name, s.value, s.entity]), [["xp", 50, "characters"]]);
  assert.deepEqual((await call(env.app, "GET", "/api/player/stats", "pk_a", alice)).body.stats.map((s: any) => [s.name, s.value, s.entity]), [["wins", 3, null]]);
  assert.deepEqual((await call(env.app, "GET", `/api/player/entities/pets/${rex}/stats`, "pk_a", alice)).body.stats.map((s: any) => s.name), ["tricks"]);
  // A write to a stat of another level is refused by name and changes nothing, for the server too.
  for (const [path, name, entity] of [
    [`${SERVER_ALICE}/stats`, "xp", "characters"],
    [stats(SERVER_ALICE, "characters", hero), "wins", null],
    [stats(SERVER_ALICE, "pets", rex), "xp", "characters"],
    [stats(SERVER_ALICE, "characters", hero), "tricks", "pets"],
  ] as const) {
    const res = await write(path, name, 1000);
    assert.deepEqual([res.status, res.body.code, res.body.entity], [400, "stat_wrong_entity", entity], `${name} through ${path}`);
  }
  // The board of an entity stat: entities, best first, each with its type and its player.
  const board = await call(env.app, "GET", "/api/server/leaderboards/xp", "sk_a");
  assert.deepEqual(board.body.entries, [
    { rank: 1, entityId: mage, type: "characters", name: "Mage", playerId: ALICE, displayName: "Alice", value: 90 },
    { rank: 2, entityId: bobs, type: "characters", name: "Bob's", playerId: BOB, displayName: null, value: 70 },
    { rank: 3, entityId: hero, type: "characters", name: "Hero", playerId: ALICE, displayName: "Alice", value: 50 },
  ]);
  assert.equal(board.body.entity, "characters");
  // The board of a player stat: players only.
  assert.deepEqual((await call(env.app, "GET", "/api/server/leaderboards/wins", "sk_a")).body.entries, [{ rank: 1, playerId: ALICE, displayName: "Alice", value: 3 }]);
  // Rows that should not be there (written past the routes) never rank on the wrong board.
  const row = (name: string, value: number) => ({ name, period: "all", keep: ["all"], aggregation: "sum" as const, value });
  const definitions = await env.stats.getDefinitions(OWNER);
  await env.stats.apply(OWNER, BOB, [row("wins", 999)], { at: "2026-11-18T00:00:00.000Z", definitions }, bobs);
  await env.stats.apply(OWNER, BOB, [row("xp", 999)], { at: "2026-11-18T00:00:00.000Z", definitions });
  await env.stats.apply(OWNER, ALICE, [row("xp", 999)], { at: "2026-11-18T00:00:00.000Z", definitions }, rex);
  await env.stats.apply(OWNER, ALICE, [row("xp", 999)], { at: "2026-11-18T00:00:00.000Z", definitions }, "ent_unregisteredxxxxxxxxxx");
  assert.deepEqual((await call(env.app, "GET", "/api/server/leaderboards/wins", "sk_a")).body.entries.map((e: any) => e.value), [3]);
  assert.deepEqual((await call(env.app, "GET", "/api/server/leaderboards/xp", "sk_a")).body.entries.map((e: any) => e.value), [90, 70, 50]);
  // Paging is the board's own.
  const page = await call(env.app, "GET", "/api/server/leaderboards/xp?limit=2", "sk_a");
  assert.deepEqual([page.body.entries.length, page.body.next], [2, 2]);
  // The boards around one player have no meaning for it.
  for (const path of ["/api/leaderboards/xp/me", "/api/leaderboards/xp/friends"]) {
    const res = await call(env.app, "GET", path, "pk_a", alice);
    assert.deepEqual([res.status, res.body.code], [400, "entity_leaderboard"], path);
  }
});

test("players read an entity board like any board, with the entities' names only when their type is public", async () => {
  const env = setup();
  await withStats(env);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const rex = await create(env, SERVER_ALICE, "pets", "Rex");
  await call(env.app, "POST", `${SERVER_ALICE}/entities/characters/${hero}/stats`, "sk_a", { body: { updates: [{ name: "xp", value: 5 }] } });
  // A stat players write, through the player's own entity; using it stores the name the board shows.
  const mine = await call(env.app, "POST", `/api/player/entities/pets/${rex}/stats`, "pk_a", { ...alice, body: { updates: [{ name: "tricks", value: 4 }] } });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  const refused = await call(env.app, "POST", `/api/player/entities/characters/${hero}/stats`, "pk_a", { ...alice, body: { updates: [{ name: "xp", value: 1000 }] } });
  assert.deepEqual([refused.status, refused.body.code], [403, "server_only"]);
  // characters are not public: Bob sees the entry (it is a leaderboard) but no name; pets are, so he does.
  const xp = await call(env.app, "GET", "/api/leaderboards/xp", "pk_a", bob);
  assert.deepEqual(xp.body.entries, [{ rank: 1, entityId: hero, type: "characters", name: null, playerId: ALICE, displayName: "Alice", value: 5 }]);
  const tricks = await call(env.app, "GET", "/api/leaderboards/tricks", "pk_a", bob);
  assert.deepEqual(tricks.body.entries, [{ rank: 1, entityId: rex, type: "pets", name: "Rex", playerId: ALICE, displayName: "Alice", value: 4 }]);
  // A type the policy no longer declares: its stat does not exist for players, and ranks nothing for the server.
  await declare(env, [CHARACTERS]);
  assert.equal((await call(env.app, "GET", "/api/leaderboards/tricks", "pk_a", bob)).body.code, "unknown_stat");
  assert.deepEqual((await call(env.app, "GET", "/api/server/leaderboards/tricks", "sk_a")).body.entries, []);
});

test("a server's write to an undefined stat through an entity's stats creates it for that entity's type, and only a server does", async () => {
  const env = setup();
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const player = await call(env.app, "POST", `/api/player/entities/characters/${hero}/stats`, "pk_a", { ...alice, body: { updates: [{ name: "kills", value: 1 }] } });
  assert.deepEqual([player.status, player.body.code], [404, "unknown_stat"]);
  const made = await call(env.app, "POST", `${SERVER_ALICE}/entities/characters/${hero}/stats`, "sk_a", { body: { updates: [{ name: "kills", value: 4 }] } });
  assert.deepEqual([made.status, made.body.stats[0].entity, made.body.stats[0].writes], [200, "characters", "server"]);
  await call(env.app, "POST", `${SERVER_ALICE}/stats`, "sk_a", { body: { updates: [{ name: "games", value: 1 }] } });
  const { definitions } = (await call(env.app, "GET", "/api/admin/stats", "ak_a")).body;
  assert.deepEqual(definitions.stats.map((s: any) => [s.name, s.entity]), [["kills", "characters"], ["games", undefined]]);
  // What it created is one stat, and it stays of that level: the player's route cannot write it afterwards.
  assert.equal((await call(env.app, "POST", `${SERVER_ALICE}/stats`, "sk_a", { body: { updates: [{ name: "kills", value: 1 }] } })).body.code, "stat_wrong_entity");
});

test("changing what a stat is kept per removes the values it held: an entity's old value never appears among players", async () => {
  const env = setup();
  await withStats(env);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  await call(env.app, "POST", `${SERVER_ALICE}/entities/characters/${hero}/stats`, "sk_a", { body: { updates: [{ name: "xp", value: 50 }] } });
  const perPlayer = { version: 1, stats: [{ name: "xp", aggregation: "sum" }] };
  assert.equal((await call(env.app, "PUT", "/api/admin/stats", "ak_a", { body: perPlayer })).status, 200);
  assert.deepEqual(await env.stats.list(OWNER, ALICE, hero), []);
  assert.deepEqual((await call(env.app, "GET", "/api/server/leaderboards/xp", "sk_a")).body.entries, []);
});

// --- export and deletion ----------------------------------------------------------

test("an export lists every entity with what it is and what it holds, and every file's download link resolves", async () => {
  const env = setup();
  await declare(env, [CHARACTERS, GHOSTS]);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const ghost = await create(env, SERVER_ALICE, "ghosts", "Boo");
  const empty = await create(env, SERVER_ALICE, "characters", "Empty");
  await create(env, SERVER_BOB, "characters", "Bob's");
  for (const [type, id] of [["characters", hero], ["ghosts", ghost]] as const) {
    const base = `${SERVER_ALICE}/entities/${type}/${id}`;
    await call(env.app, "PUT", `${base}/data/level`, "sk_a", { body: { value: 7 } });
    await call(env.app, "PUT", `${base}/files/save`, "sk_a", { raw: "bytes" });
    await call(env.app, "PUT", `${base}/files/private.notes`, "sk_a", { raw: "hidden" });
  }
  await call(env.app, "PUT", `${SERVER_ALICE}/files/save`, "sk_a", { raw: "own" });
  for (const [path, key, who, root] of [
    ["/api/player/export", "pk_a", alice, "/api/player"],
    [`${SERVER_ALICE}/export`, "sk_a", {}, SERVER_ALICE],
  ] as const) {
    const exported = await call(env.app, "GET", path, key, who);
    assert.equal(exported.status, 200);
    const listed = Object.fromEntries(exported.body.entities.map((e: any) => [e.entityId, e]));
    // The player gets what their client can see: not the type closed to it, not the hidden file. The server all of it.
    assert.deepEqual(Object.keys(listed).sort(), (key === "sk_a" ? [hero, ghost, empty] : [hero, empty]).sort());
    assert.deepEqual([listed[hero].type, listed[hero].name, typeof listed[hero].createdAt], ["characters", "Hero", "string"]);
    assert.deepEqual(listed[hero].data.map((e: any) => [e.key, e.value]), [["level", 7]]);
    assert.deepEqual(listed[hero].files.map((f: any) => f.name), key === "sk_a" ? ["private.notes", "save"] : ["save"]);
    assert.deepEqual([listed[empty].name, listed[empty].data, listed[empty].files], ["Empty", [], []], "an entity that holds nothing is still the player's");
    assert.equal(listed[hero].files.find((f: any) => f.name === "save").download, `${root}/entities/characters/${hero}/files/save`);
    const files = [...exported.body.files, ...exported.body.entities.flatMap((e: any) => e.files)];
    for (const file of files) {
      const res = await call(env.app, "GET", file.download, key, who);
      assert.deepEqual([res.status, typeof res.body], [200, "string"], file.download);
    }
    assert.doesNotMatch(JSON.stringify(exported.body), /Bob's/, "nothing of another player");
  }
});

test("deleting a player removes every entity, what each holds and its objects, for the server and for the player; another player's stay", async () => {
  for (const [method, path, key, who] of [["DELETE", SERVER_ALICE, "sk_a", {}], ["DELETE", "/api/player", "pk_a", alice]] as const) {
    const env = setup();
    await declare(env, [CHARACTERS, PETS]);
    const ids = [await create(env, SERVER_ALICE, "characters", "Hero"), await create(env, SERVER_ALICE, "pets", "Rex")];
    const bobs = await create(env, SERVER_BOB, "characters", "Bob's");
    for (const [server, type, id] of [[SERVER_ALICE, "characters", ids[0]], [SERVER_ALICE, "pets", ids[1]], [SERVER_BOB, "characters", bobs]] as const) {
      await call(env.app, "PUT", `${server}/entities/${type}/${id}/data/level`, "sk_a", { body: { value: 1 } });
      await call(env.app, "PUT", `${server}/entities/${type}/${id}/files/save`, "sk_a", { raw: "bytes" });
    }
    const res = await call(env.app, method, path, key, who);
    assert.deepEqual([res.status, res.body.kept], [200, 0], JSON.stringify(res.body));
    assert.deepEqual(await env.entities.list(OWNER, ALICE), []);
    for (const store of [env.data, env.files, env.stats]) assert.deepEqual(await store.entities(OWNER, ALICE), []);
    for (const id of ids) {
      assert.equal(env.objects.has(objectKey(ALICE, `${id}/save`, env.objects)), false);
      assert.equal((await call(env.app, "GET", `/api/server/entities/${id}`, "sk_a")).status, 404, "no id of a deleted player's finds anything");
    }
    assert.deepEqual((await env.entities.list(OWNER, BOB)).map((e) => e.name), ["Bob's"]);
    assert.equal(env.objects.has(objectKey(BOB, `${bobs}/save`, env.objects)), true);
    // Whoever signs in under the id next starts with none, and with the whole limit.
    assert.deepEqual((await call(env.app, "GET", "/api/player/entities/characters", "pk_a", alice)).body, { entities: [] });
    for (let i = 0; i < 3; i++) await create(env, SERVER_ALICE, "characters", `new ${i}`);
  }
});

test("what the policy retains on an entity outlives the player's deletion of their account, and nothing later sweeps it", async () => {
  const env = setup();
  await declare(env, [CHARACTERS], [{ match: "private.ban", player: "none", retain: "fraud_prevention" }]);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const base = `${SERVER_ALICE}/entities/characters/${hero}`;
  await call(env.app, "PUT", `${base}/data/private.ban`, "sk_a", { body: { value: "cheating", visibility: "public" } });
  await call(env.app, "PUT", `${base}/data/level`, "sk_a", { body: { value: 7 } });
  const kept = () => env.data.get(OWNER, ALICE, "private.ban", hero);
  const deleted = await call(env.app, "DELETE", "/api/player", "pk_a", alice);
  assert.deepEqual([deleted.status, deleted.body.kept, deleted.body.retained], [200, 1, { fraud_prevention: 1 }]);
  assert.deepEqual([(await kept())?.value, (await kept())?.visibility], ['"cheating"', "owner"], "kept, and for nobody else's eyes");
  assert.equal(await env.data.get(OWNER, ALICE, "level", hero), null);
  // The entity itself is gone: no route reads or writes under its id, for anyone.
  assert.deepEqual(await env.entities.list(OWNER, ALICE), []);
  for (const [m, path, key, who] of [["GET", `${base}/data/private.ban`, "sk_a", {}], ["PUT", `${base}/data/private.ban`, "sk_a", {}], ["DELETE", base, "sk_a", {}], ["GET", `/api/player/entities/characters/${hero}/data`, "pk_a", alice]] as const) {
    assert.equal((await call(env.app, m, path, key, { ...who, body: m === "PUT" ? { value: "lifted" } : undefined })).status, 404, `${m} ${path}`);
  }
  // The account that signs in under the id next: its own entities, writes, deletes and a second account deletion
  // by the player leave it where it is.
  const next = await create(env, SERVER_ALICE, "characters", "Next");
  await call(env.app, "PUT", `${SERVER_ALICE}/entities/characters/${next}/data/private.ban`, "sk_a", { body: { value: "again" } });
  assert.equal((await call(env.app, "DELETE", `${SERVER_ALICE}/entities/characters/${next}`, "sk_a")).status, 200);
  assert.equal((await kept())?.value, '"cheating"');
  assert.equal((await call(env.app, "DELETE", "/api/player", "pk_a", alice)).status, 200);
  assert.equal((await kept())?.value, '"cheating"');
  // It is in the studio's export of the id, and the studio's own deletion of the player is what removes it.
  const exported = await call(env.app, "GET", `${SERVER_ALICE}/export`, "sk_a");
  assert.deepEqual(exported.body.entities.map((e: any) => [e.entityId, e.type, e.data.map((d: any) => d.key)]), [[hero, undefined, ["private.ban"]]]);
  assert.equal((await call(env.app, "DELETE", SERVER_ALICE, "sk_a")).status, 200);
  assert.equal(await kept(), null);
});

test("an entity created while its player's account is deleted never survives: refused in the store's own step, or removed again", async () => {
  for (const sharedPrivacy of [true, false]) {
    // The deletion runs whole between the route's checks and the registry's insert.
    let deleteNow: (() => Promise<unknown>) | null = null;
    const env = setup({
      sharedPrivacy,
      wrapEntities: (store) => ({
        ...store,
        create: async (...args) => {
          const run = deleteNow;
          deleteNow = null;
          if (run) await run();
          return store.create(...args);
        },
      }),
    });
    await call(env.app, "PUT", `${SERVER_ALICE}/data/level`, "sk_a", { body: { value: 1 } });
    deleteNow = () => call(env.app, "DELETE", SERVER_ALICE, "sk_a");
    const late = await call(env.app, "POST", `${SERVER_ALICE}/entities/characters`, "sk_a", { body: { name: "Late" } });
    // With the log in the stores' database the insert is refused; without, it lands and is removed by its write id.
    assert.deepEqual([late.status, late.body.code], sharedPrivacy ? [409, "account_being_deleted"] : [410, "account_deleted"], `shared: ${sharedPrivacy}`);
    assert.deepEqual(await env.entities.list(OWNER, ALICE), [], `shared: ${sharedPrivacy}`);
    // The next account's entity is not touched by any of it.
    const next = await create(env, SERVER_ALICE, "characters", "Next");
    assert.ok(await env.entities.get(OWNER, ALICE, next));
  }
});

test("while a player's account is being deleted, nothing is created, renamed or written on their entities", async () => {
  // The deletion's record is there and its finish is not: what every request sees while one runs.
  const env = setup();
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const subject = createHmac("sha256", "purr-backend-privacy-log:tests").update(`${OWNER}\n${ALICE}`).digest("hex");
  await createSqlitePrivacyLog(env.db).append(OWNER, { action: "account_deleted", actor: "server", subject, at: new Date().toISOString(), retained: {} });
  const base = `${SERVER_ALICE}/entities/characters`;
  for (const [method, path, options] of [
    ["POST", base, { body: { name: "New" } }],
    ["PATCH", `${base}/${hero}`, { body: { name: "Renamed" } }],
    ["PUT", `${base}/${hero}/data/level`, { body: { value: 1 } }],
    ["PUT", `${base}/${hero}/files/save`, { raw: "x" }],
  ] as const) {
    const res = await call(env.app, method, path, "sk_a", options);
    assert.deepEqual([res.status, res.body.code], [409, "account_being_deleted"], `${method} ${path}`);
  }
  assert.deepEqual((await env.entities.list(OWNER, ALICE)).map((e) => e.name), ["Hero"]);
  assert.deepEqual(await env.data.entities(OWNER, ALICE), []);
});

test("a deployment without a registry has no entities to serve and says so; a policy nobody can read declares none", async (t) => {
  const db = openDatabase(":memory:");
  const app = createApp({
    identity,
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage: { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} },
    limiter: createMemoryRateLimiter(),
  });
  for (const [path, key, who] of [["/api/player/entities/characters", "pk_a", alice], [`${SERVER_ALICE}/entities/characters`, "sk_a", {}], ["/api/server/entities/ent_AAAAAAAAAAAAAAAAAAAAAA", "sk_a", {}]] as const) {
    const res = await call(app, "GET", path, key, who);
    assert.deepEqual([res.status, res.body.code], [503, "entities_unavailable"], path);
  }
  // Deleting and exporting a player still work there.
  assert.equal((await call(app, "GET", `${SERVER_ALICE}/export`, "sk_a")).status, 200);
  assert.equal((await call(app, "DELETE", SERVER_ALICE, "sk_a")).status, 200);

  t.mock.method(console, "error", () => {});
  const env = setup();
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  await env.policies.set(OWNER, "{not json");
  const fresh = createApp({
    identity,
    data: env.data,
    files: env.files,
    policies: env.policies,
    entities: env.entities,
    storage: { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} },
    limiter: createMemoryRateLimiter(),
  });
  for (const [path, key, who] of [["/api/player/entities/characters", "pk_a", alice], [`${SERVER_ALICE}/entities/characters`, "sk_a", {}]] as const) {
    const res = await call(fresh, "GET", path, key, who);
    assert.deepEqual([res.status, res.body.code], [404, "unknown_entity_type"], path);
  }
  assert.equal((await call(fresh, "GET", `/api/entities/${hero}`, "pk_a", alice)).status, 404);
});

// --- hardening -----------------------------------------

test("a player's export holds a registered entity only while its type is declared and open to their client: a removed type, a closed one and an unreadable policy export nothing of it", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = setup();
  await declare(env, [CHARACTERS, GHOSTS]);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  const ghost = await create(env, SERVER_ALICE, "ghosts", "Boo");
  for (const [type, id] of [["characters", hero], ["ghosts", ghost]] as const) {
    await call(env.app, "PUT", `${SERVER_ALICE}/entities/${type}/${id}/data/level`, "sk_a", { body: { value: 7 } });
  }
  const mine = async () => (await call(env.app, "GET", "/api/player/export", "pk_a", alice)).body;
  assert.deepEqual((await mine()).entities.map((e: any) => e.entityId), [hero]);
  // The type is removed: to the client its entities do not exist, so the export has none of them.
  await declare(env, [GHOSTS]);
  let exported = await mine();
  assert.equal("entities" in exported, false, JSON.stringify(exported.entities));
  assert.doesNotMatch(JSON.stringify(exported), /Hero|Boo|ent_/);
  // A policy nobody can read opens nothing.
  await env.policies.set(OWNER, "{not json");
  await call(env.app, "GET", "/api/admin/policy", "ak_a");
  exported = await mine();
  assert.equal("entities" in exported, false, JSON.stringify(exported.entities));
  assert.doesNotMatch(JSON.stringify(exported), /Hero|Boo|ent_/);
  // The studio's export holds all of it, whatever the policy says.
  const all = await call(env.app, "GET", `${SERVER_ALICE}/export`, "sk_a");
  assert.deepEqual(all.body.entities.map((e: any) => e.name).sort(), ["Boo", "Hero"]);
});

test("what a deleted account's entity left under the id is never in the next account's own export; the studio's export keeps it", async () => {
  const env = setup();
  // Kept, and readable by players: the worst case for the account that signs in under the id next.
  await declare(env, [CHARACTERS], [{ match: "kept.note", player: "read", retain: "legal" }]);
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  await call(env.app, "PUT", `${SERVER_ALICE}/entities/characters/${hero}/data/kept.note`, "sk_a", { body: { value: "the old account's" } });
  assert.equal((await call(env.app, "DELETE", "/api/player", "pk_a", alice)).body.kept, 1);
  const next = await call(env.app, "GET", "/api/player/export", "pk_a", alice);
  assert.equal(next.status, 200);
  assert.equal("entities" in next.body, false, JSON.stringify(next.body.entities));
  assert.doesNotMatch(JSON.stringify(next.body), /the old account's|kept\.note/);
  const studio = await call(env.app, "GET", `${SERVER_ALICE}/export`, "sk_a");
  assert.deepEqual(studio.body.entities.map((e: any) => [e.entityId, e.data[0].value]), [[hero, "the old account's"]]);
});

test("a stat kept per a type closed to players' clients does not exist for them or for the support grant: its board, and a write naming it, answer as an unknown stat and name no type", async () => {
  const env = setup();
  await declare(env, [CHARACTERS, GHOSTS]);
  const definitions = { version: 1, stats: [{ name: "haunts", aggregation: "sum", entity: "ghosts", writes: "player" }, { name: "xp", aggregation: "sum", entity: "characters" }] };
  assert.equal((await call(env.app, "PUT", "/api/admin/stats", "ak_a", { body: definitions })).status, 200);
  const ghost = await create(env, SERVER_ALICE, "ghosts", "Boo");
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  await call(env.app, "POST", `${SERVER_ALICE}/entities/ghosts/${ghost}/stats`, "sk_a", { body: { updates: [{ name: "haunts", value: 3 }] } });
  await call(env.app, "POST", `${SERVER_ALICE}/entities/characters/${hero}/stats`, "sk_a", { body: { updates: [{ name: "xp", value: 3 }] } });
  const same = (res: any, unknown: any, what: string) => {
    assert.deepEqual([res.status, res.body.code], [404, "unknown_stat"], what);
    assert.deepEqual(JSON.stringify(res.body).replaceAll("haunts", "nothing"), JSON.stringify(unknown.body), what);
    assert.doesNotMatch(JSON.stringify(res.body), /ghosts|Boo/, what);
  };
  // The board: ghosts are public, but closed to clients comes first.
  for (const [path, key, who] of [["/api/leaderboards/", "pk_a", bob], ["/api/leaderboards/", "pk_a", alice], ["/api/support/leaderboards/", "support_a", {}]] as const) {
    const [hidden, unknown] = await Promise.all(["haunts", "nothing"].map((name) => call(env.app, "GET", `${path}${name}`, key, who)));
    same(hidden, unknown, `${key} ${path}`);
  }
  for (const suffix of ["/me", "/friends"]) {
    const [hidden, unknown] = await Promise.all(["haunts", "nothing"].map((name) => call(env.app, "GET", `/api/leaderboards/${name}${suffix}`, "pk_a", alice)));
    same(hidden, unknown, suffix);
  }
  // A write naming it, through the player's own stats or a visible entity's.
  for (const path of ["/api/player/stats", `/api/player/entities/characters/${hero}/stats`]) {
    const [hidden, unknown] = await Promise.all(["haunts", "nothing"].map((name) => call(env.app, "POST", path, "pk_a", { ...alice, body: { updates: [{ name, value: 1 }] } })));
    same(hidden, unknown, path);
  }
  // The same once the type is not declared at all.
  await declare(env, [CHARACTERS]);
  const [gone, unknown] = await Promise.all(["haunts", "nothing"].map((name) => call(env.app, "GET", `/api/leaderboards/${name}`, "pk_a", bob)));
  same(gone, unknown, "removed type");
  // The server is not held to any of it, and is told which level a stat is kept at.
  await declare(env, [CHARACTERS, GHOSTS]);
  assert.deepEqual((await call(env.app, "GET", "/api/server/leaderboards/haunts", "sk_a")).body.entries.map((e: any) => [e.name, e.value]), [["Boo", 3]]);
  assert.equal((await call(env.app, "POST", `${SERVER_ALICE}/stats`, "sk_a", { body: { updates: [{ name: "haunts", value: 1 }] } })).body.code, "stat_wrong_entity");
  // The support grant reads a board as a player does: a type that is not public shows no names.
  const support = await call(env.app, "GET", "/api/support/leaderboards/xp", "support_a");
  assert.deepEqual(support.body.entries.map((e: any) => [e.entityId, e.name]), [[hero, null]]);
  assert.deepEqual((await call(env.app, "GET", "/api/server/leaderboards/xp", "sk_a")).body.entries.map((e: any) => e.name), ["Hero"]);
});

test("a ban the server writes while the player is deleting the entity is never left behind: the entity stays, with the ban on it", async () => {
  // The server's write lands after the delete looked for kept values and before the entity's row goes.
  let writeNow: (() => Promise<unknown>) | null = null;
  const env = setup({
    wrapEntities: (store) => ({
      ...store,
      delete: async (...args) => {
        const run = writeNow;
        writeNow = null;
        if (run) await run();
        return store.delete(...args);
      },
    }),
  });
  await declare(env, [PETS], [{ match: "private.ban", player: "none", retain: "fraud_prevention" }]);
  const made = await call(env.app, "POST", "/api/player/entities/pets", "pk_a", { ...alice, body: { name: "Rex" } });
  const rex = made.body.id as string;
  await call(env.app, "PUT", `/api/player/entities/pets/${rex}/data/level`, "pk_a", { ...alice, body: { value: 3 } });
  writeNow = async () => {
    const ban = await call(env.app, "PUT", `${SERVER_ALICE}/entities/pets/${rex}/data/private.ban`, "sk_a", { body: { value: "cheating" } });
    assert.equal(ban.status, 200);
  };
  const res = await call(env.app, "DELETE", `/api/player/entities/pets/${rex}`, "pk_a", alice);
  assert.deepEqual([res.status, res.body.code], [409, "entity_retained"]);
  // Nothing was deleted: the same entity, what it held, and the ban, reachable by the server.
  assert.deepEqual((await call(env.app, "GET", `/api/player/entities/pets/${rex}`, "pk_a", alice)).body, made.body);
  assert.equal((await call(env.app, "GET", `/api/player/entities/pets/${rex}/data/level`, "pk_a", alice)).body.value, 3);
  assert.equal((await call(env.app, "GET", `${SERVER_ALICE}/entities/pets/${rex}/data/private.ban`, "sk_a")).body.value, "cheating");
  assert.equal((await env.entities.list(OWNER, ALICE)).length, 1);
});

test("a player cannot delete an entity that holds a file the policy keeps, either", async () => {
  const env = setup();
  await declare(env, [PETS], [], [{ match: "private.evidence", player: "none", retain: "legal" }]);
  const rex = (await call(env.app, "POST", "/api/player/entities/pets", "pk_a", { ...alice, body: { name: "Rex" } })).body.id as string;
  assert.equal((await call(env.app, "PUT", `${SERVER_ALICE}/entities/pets/${rex}/files/private.evidence`, "sk_a", { raw: "replay" })).status, 200);
  const refused = await call(env.app, "DELETE", `/api/player/entities/pets/${rex}`, "pk_a", alice);
  assert.deepEqual([refused.status, refused.body.code], [409, "entity_retained"]);
  assert.equal(env.objects.get(objectKey(ALICE, `${rex}/private.evidence`, env.objects))?.toString(), "replay");
  assert.ok(await env.entities.get(OWNER, ALICE, rex));
});

test("every write the app makes to an entity asks its store to find the entity registered, and a rename carries the request's fence", async () => {
  const asked: Record<string, unknown[]> = {};
  const note = (kind: string, value: unknown) => void (asked[kind] ??= []).push(value);
  const env = setup({
    wrapData: (store) => ({
      ...store,
      set: (...args) => (note(`data.set ${args[5] ? "entity" : "player"}`, args[4].registered), store.set(...args)),
      apply: (...args) => (note(`data.apply ${args[4] ? "entity" : "player"}`, args[3].registered), store.apply(...args)),
    }),
    wrapFiles: (store) => ({ ...store, put: (...args) => (note(`files.put ${args[4] ? "entity" : "player"}`, args[2].registered), store.put(...args)) }),
    wrapStats: (store) => ({ ...store, apply: (...args) => (note(`stats.apply ${args[4] ? "entity" : "player"}`, args[3].registered), store.apply(...args)) }),
    wrapEntities: (store) => ({ ...store, rename: (...args) => (note("rename", args[4]), store.rename(...args)) }),
  });
  const hero = await create(env, SERVER_ALICE, "characters", "Hero");
  for (const base of [SERVER_ALICE, `${SERVER_ALICE}/entities/characters/${hero}`]) {
    assert.equal((await call(env.app, "PUT", `${base}/data/k`, "sk_a", { body: { value: 1 } })).status, 200);
    assert.equal((await call(env.app, "POST", `${base}/data`, "sk_a", { body: { operations: [{ op: "set", key: "b", value: 1 }] } })).status, 200);
    assert.equal((await call(env.app, "PUT", `${base}/files/save`, "sk_a", { raw: "x" })).status, 200);
    assert.equal((await call(env.app, "POST", `${base}/stats`, "sk_a", { body: { updates: [{ name: base === SERVER_ALICE ? "wins" : "xp", value: 1 }] } })).status, 200);
  }
  for (const kind of ["data.set", "data.apply", "files.put", "stats.apply"]) {
    assert.deepEqual(asked[`${kind} entity`], [true], `${kind} to an entity`);
    assert.deepEqual(asked[`${kind} player`], [undefined], `${kind} to the player's own needs no registry`);
  }
  assert.equal((await call(env.app, "PATCH", `${SERVER_ALICE}/entities/characters/${hero}`, "sk_a", { body: { name: "Renamed" } })).status, 200);
  const [fence] = asked.rename as { generation?: string; writeId?: string; subject?: string }[];
  assert.deepEqual([fence?.generation, typeof fence?.writeId, typeof fence?.subject], ["", "string", "string"]);
});

test("a late request's entity is removed with everything that landed under it: values, stats, files and their objects", async () => {
  // No log in the stores' database: the create lands after the whole deletion, and other late writes after it.
  let deleteNow: (() => Promise<unknown>) | null = null;
  const env: Env = setup({
    sharedPrivacy: false,
    wrapEntities: (store) => ({
      ...store,
      create: async (ownerId, playerId, entity, options) => {
        const run = deleteNow;
        deleteNow = null;
        if (run) await run();
        const result = await store.create(ownerId, playerId, entity, options);
        if (run) {
          const id = entity.entityId;
          await env.data.set(OWNER, ALICE, "level", "1", { maxKeys: 10 }, id);
          await env.files.put(OWNER, ALICE, { name: "save", size: 1, contentType: "a/b", etag: "e".repeat(64), updatedAt: "2026-11-18T00:00:00.000Z" }, undefined, id);
          // Written to the index directly, with no object of its own: its bytes are at the key files had before.
          env.objects.set(objectKey(ALICE, `${id}/save`, env.objects), Buffer.from("x"));
          const write = { name: "xp", period: "all", keep: ["all"], aggregation: "sum" as const, value: 1 };
          await env.stats.apply(OWNER, ALICE, [write], { at: "2026-11-18T00:00:00.000Z", definitions: null }, id);
        }
        return result;
      },
    }),
  });
  deleteNow = () => call(env.app, "DELETE", SERVER_ALICE, "sk_a");
  const late = await call(env.app, "POST", `${SERVER_ALICE}/entities/characters`, "sk_a", { body: { name: "Late" } });
  assert.deepEqual([late.status, late.body.code], [410, "account_deleted"]);
  assert.deepEqual(await env.entities.list(OWNER, ALICE), []);
  for (const store of [env.data, env.files, env.stats]) assert.deepEqual(await store.entities(OWNER, ALICE), []);
  assert.equal(env.objects.size, 0);
});

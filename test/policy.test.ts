import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createMemoryPolicyStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
} from "../src/local/stores.ts";
import {
  DEFAULT_ENTITIES,
  DEFAULT_POLICY,
  MAX_ENTITIES_PER_PLAYER,
  MAX_ENTITY_TYPES,
  MAX_RULES,
  POLICY_SCHEMA,
  entityTypesOf,
  playerAccess,
  validatePolicy,
  type AccessPolicy,
} from "../src/policy.ts";
import type { ObjectStorage, PolicyStore } from "../src/ports.ts";
import { policyStoreContract } from "./contracts.ts";

// Server authority: what a player may do with their own data is a policy, a
// trusted server is never bound by it, and the policy itself is a documented
// format rather than free-form JSON.

policyStoreContract("sqlite policy store", () => createSqlitePolicyStore(openDatabase(":memory:")));
policyStoreContract("memory policy store", () => createMemoryPolicyStore());

// --- the format ---------------------------------------------------------------

test("the default policy gives server authority by naming, with nothing configured", () => {
  assert.deepEqual(validatePolicy(DEFAULT_POLICY), { ok: true, policy: DEFAULT_POLICY });
  for (const section of [DEFAULT_POLICY.data, DEFAULT_POLICY.files]) {
    assert.equal(playerAccess(section, "loadout"), "write");
    assert.equal(playerAccess(section, "server.coins"), "read");
    assert.equal(playerAccess(section, "private.ban"), "none");
    // A prefix rule covers what starts with the prefix, nothing that merely looks alike.
    assert.equal(playerAccess(section, "server"), "write");
    assert.equal(playerAccess(section, "serverish"), "write");
    assert.equal(playerAccess(section, "my.server.coins"), "write");
  }
});

test("rules are checked in order and the first match decides", () => {
  const section = {
    default: "none" as const,
    rules: [
      { match: "server.public", player: "write" as const },
      { match: "server.*", player: "read" as const },
      { match: "*", player: "write" as const },
    ],
  };
  assert.equal(playerAccess(section, "server.public"), "write");
  assert.equal(playerAccess(section, "server.coins"), "read");
  assert.equal(playerAccess(section, "anything"), "write");
  assert.equal(playerAccess({ default: "none", rules: [] }, "anything"), "none");
});

test("every field the validator accepts is documented in the published schema, and the other way round", () => {
  // Walks the schema and builds a policy that uses every property it declares...
  const described: string[] = [];
  function fill(schema: any, path: string): unknown {
    if (schema.title === undefined || schema.description === undefined) {
      assert.fail(`${path || "/"} has no title or description: an editor would have nothing to show`);
    }
    described.push(path);
    if (schema.const !== undefined) return schema.const;
    if (schema.enum) return schema.enum[0];
    if (schema.type === "string") return schema.examples?.[0] ?? "note";
    if (schema.type === "integer") return schema.minimum;
    if (schema.type === "boolean") return true;
    if (schema.type === "array") return [fill({ title: "item", description: "item", ...schema.items }, `${path}/0`)];
    if (schema.type === "object") {
      assert.equal(schema.additionalProperties, false, `${path} must not allow undeclared fields`);
      return Object.fromEntries(Object.entries(schema.properties).map(([name, child]) => [name, fill(child, `${path}/${name}`)]));
    }
    assert.fail(`${path}: a schema node this test does not understand`);
  }
  const full = fill(POLICY_SCHEMA, "") as AccessPolicy;
  // ...which the validator must accept whole,
  assert.deepEqual(validatePolicy(full), { ok: true, policy: full });
  // ...and must refuse as soon as any field the schema does not declare is added, at every level.
  for (const target of [full, full.data, full.files, full.data.rules[0], full.files.rules[0], full.friends, full.entities?.[0], full.players, full.entities?.[0]?.renameCost] as unknown as Record<string, unknown>[]) {
    target.undocumented = true;
    const result = validatePolicy(full);
    assert.ok(!result.ok && result.problems.some((p) => p.path.endsWith("/undocumented")), JSON.stringify(result));
    delete target.undocumented;
  }
  assert.ok(described.length >= 12);
  // The enum the schema publishes is exactly the one the validator knows.
  assert.deepEqual(POLICY_SCHEMA.properties.data.properties.default.enum, ["write", "read", "none"]);
  // Each access field names its three options in plain words (shown as the dropdown's options), in the enum's order.
  const accessFields = {
    "data default": POLICY_SCHEMA.properties.data.properties.default,
    "data rule": POLICY_SCHEMA.properties.data.properties.rules.items.properties.player,
    "files default": POLICY_SCHEMA.properties.files.properties.default,
    "files rule": POLICY_SCHEMA.properties.files.properties.rules.items.properties.player,
    friends: POLICY_SCHEMA.properties.friends.properties.player,
    entities: POLICY_SCHEMA.properties.entities.items.properties.player,
  };
  for (const [name, field] of Object.entries(accessFields)) {
    const options = (field as { oneOf?: { const: string; title: string; description: string }[] }).oneOf ?? [];
    assert.deepEqual(options.map((o) => o.const), ["write", "read", "none"], name);
    for (const option of options) assert.ok(option.title && option.description, `${name} ${option.const}`);
    // "read" is the one people misread: its label says who changes the value.
    assert.match(options[1].title, /server/i, name);
  }
  // Sections say what they are about, not which API route serves them.
  for (const section of ["data", "files"] as const) {
    assert.doesNotMatch(POLICY_SCHEMA.properties[section].description, /\/api\//, section);
  }
  for (const value of ["write", "read", "none"]) {
    assert.ok(validatePolicy({ version: 1, data: { default: value, rules: [] }, files: { default: value, rules: [] } }).ok);
  }
  assert.deepEqual(POLICY_SCHEMA.properties.friends.properties.mode.enum, ["mutual", "follow", "both"]);
  for (const mode of ["mutual", "follow", "both"]) {
    assert.ok(validatePolicy({ ...DEFAULT_POLICY, friends: { mode, player: "read" } }).ok);
  }
});

test("entity types are declared in the policy: left out is one server-managed type, and every bound is the validator's", () => {
  const base = { version: 1, data: { default: "write", rules: [] }, files: { default: "write", rules: [] } };
  const withTypes = (entities: unknown) => validatePolicy({ ...base, entities });
  // Left out: characters, three per player, only the server creates them, not shown to other players.
  const none = validatePolicy(base);
  assert.ok(none.ok && none.policy.entities === undefined);
  assert.deepEqual(entityTypesOf(none.ok ? none.policy : DEFAULT_POLICY), [{ name: "characters", player: "read", maxPerPlayer: 3, public: false }]);
  assert.deepEqual(DEFAULT_POLICY.entities, DEFAULT_ENTITIES);
  // An empty list is a project with no entity types, not the default.
  const empty = withTypes([]);
  assert.ok(empty.ok && entityTypesOf(empty.policy).length === 0);
  // `public` defaults to the closed choice.
  const pets = withTypes([{ name: "pets", player: "write", maxPerPlayer: 2 }]);
  assert.deepEqual(pets.ok && pets.policy.entities, [{ name: "pets", player: "write", maxPerPlayer: 2, public: false }]);

  const type = { name: "pets", player: "write", maxPerPlayer: 2, public: true };
  const refused: [unknown, string][] = [
    [{ pets: type }, "/entities"],
    [[{ ...type, name: "Pets" }], "/entities/0/name"],
    [[{ ...type, name: "pets/../x" }], "/entities/0/name"],
    [[{ ...type, name: "a".repeat(33) }], "/entities/0/name"],
    [[{ ...type, name: "" }], "/entities/0/name"],
    [[type, type], "/entities/1/name"],
    [[{ ...type, player: "admin" }], "/entities/0/player"],
    [[{ ...type, maxPerPlayer: 0 }], "/entities/0/maxPerPlayer"],
    [[{ ...type, maxPerPlayer: MAX_ENTITIES_PER_PLAYER + 1 }], "/entities/0/maxPerPlayer"],
    [[{ ...type, maxPerPlayer: 1.5 }], "/entities/0/maxPerPlayer"],
    [[{ ...type, maxPerPlayer: "3" }], "/entities/0/maxPerPlayer"],
    [[{ ...type, public: "yes" }], "/entities/0/public"],
    [[{ ...type, description: "x".repeat(201) }], "/entities/0/description"],
    [[{ ...type, children: ["pets"] }], "/entities/0/children"],
    [Array.from({ length: MAX_ENTITY_TYPES + 1 }, (_, i) => ({ ...type, name: `type-${i}` })), "/entities"],
  ];
  for (const [entities, path] of refused) {
    const result = withTypes(entities);
    assert.ok(!result.ok && result.problems.some((p) => p.path === path), `${JSON.stringify(entities).slice(0, 80)} -> ${JSON.stringify(result)}`);
  }
  assert.ok(withTypes(Array.from({ length: MAX_ENTITY_TYPES }, (_, i) => ({ ...type, name: `type-${i}`, maxPerPlayer: MAX_ENTITIES_PER_PLAYER }))).ok);
  // The schema publishes the same bounds, and says what a type multiplies.
  const schema = POLICY_SCHEMA.properties.entities;
  assert.deepEqual([schema.maxItems, schema.items.properties.maxPerPlayer.maximum], [MAX_ENTITY_TYPES, MAX_ENTITIES_PER_PLAYER]);
  assert.match(schema.items.properties.maxPerPlayer.description, /multiplies/);
});

test("the friends section is optional, and refused when it says anything the schema does not", () => {
  const { friends: _, ...without } = DEFAULT_POLICY;
  const left = validatePolicy(without);
  assert.ok(left.ok && left.policy.friends === undefined, "left out stays out; the service reads the default for it");
  const bad = validatePolicy({ ...DEFAULT_POLICY, friends: { mode: "everyone", player: "all" } });
  assert.deepEqual(
    !bad.ok && bad.problems.map((p) => p.path),
    ["/friends/mode", "/friends/player"]
  );
  assert.ok(!validatePolicy({ ...DEFAULT_POLICY, friends: "mutual" }).ok);
});

test("a bad policy is refused with where each problem is and what is allowed there", () => {
  const result = validatePolicy({
    version: 2,
    data: { default: "readonly", rules: [{ match: "a/b", player: "read" }, { match: "ok.*", player: "admin", note: "x" }, { match: "ok.*", player: "read" }, "nope"] },
    files: { rules: "all" },
    extra: true,
  });
  assert.ok(!result.ok);
  const at = Object.fromEntries(result.problems.map((p) => [p.path, p.message]));
  assert.match(at["/version"], /Must be 1/);
  assert.match(at["/extra"], /Unknown field. Allowed here: version, data, files/);
  assert.match(at["/data/default"], /"write", "read" or "none"/);
  assert.match(at["/data/rules/0/match"], /optionally ending in \*/);
  assert.match(at["/data/rules/1/player"], /"write", "read" or "none"/);
  assert.match(at["/data/rules/1/note"], /Allowed here: match, player, retain, description/);
  assert.match(at["/data/rules/2/match"], /earlier rule already/);
  assert.match(at["/data/rules/3"], /Must be an object/);
  assert.match(at["/files/default"], /"write", "read" or "none"/);
  assert.match(at["/files/rules"], /Must be a list/);

  for (const notAPolicy of [null, [], "policy", 7]) assert.equal(validatePolicy(notAPolicy).ok, false);
  const tooMany = { default: "write", rules: Array.from({ length: MAX_RULES + 1 }, (_, i) => ({ match: `k${i}`, player: "read" })) };
  assert.equal(validatePolicy({ version: 1, data: tooMany, files: { default: "write", rules: [] } }).ok, false);
  // Patterns that could be mistaken for something else are not patterns here.
  for (const match of ["", "*.sav", "a*b", "**", "ser ver", "../x", ".hidden", "x".repeat(65)]) {
    assert.equal(validatePolicy({ version: 1, data: { default: "write", rules: [{ match, player: "read" }] }, files: { default: "write", rules: [] } }).ok, false, match);
  }
});

// --- enforcement --------------------------------------------------------------

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";

function setup(policies: PolicyStore = createMemoryPolicyStore()) {
  const db = openDatabase(":memory:");
  const objects = new Map<string, Buffer>();
  const storage: ObjectStorage = {
    describe: () => "memory",
    put: async (key, data) => void objects.set(key, data),
    get: async (key) => objects.get(key) ?? null,
    del: async (keys) => keys.forEach((key) => objects.delete(key)),
  };
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"], ["sk_other", "p2"], ["ak_other", "p2"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies,
    storage,
    limiter: createMemoryRateLimiter(),
  });
  return { app, objects, policies };
}

type Options = { key?: string; session?: string; scope?: string; body?: unknown; raw?: Buffer };

async function call(app: App, method: string, path: string, options: Options = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ? new Uint8Array(options.raw) : options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.7" });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  return { status: response.status, body: (isJson ? await response.json() : null) as any };
}

async function player(app: App, deviceId = "alice", scope?: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { scope, body: { provider: "system-uuid", credentials: { deviceId } } });
  const server = `/api/server/players/${encodeURIComponent(res.body.playerId)}`;
  return { session: res.body.sessionToken as string, server };
}

test("with no policy set: a player reads what the server wrote under server.*, cannot change it, and never sees private.*", async () => {
  const { app } = setup();
  const alice = await player(app);
  const asServer = { key: SECRET };
  await call(app, "PUT", `${alice.server}/data/server.coins`, { ...asServer, body: { value: 500 } });
  await call(app, "PUT", `${alice.server}/data/private.ban`, { ...asServer, body: { value: { reason: "aimbot" } } });
  await call(app, "PUT", "/api/player/data/loadout", { session: alice.session, body: { value: "wizard" } });

  // Read-only: the value, but no way to raise it.
  assert.equal((await call(app, "GET", "/api/player/data/server.coins", { session: alice.session })).body.value, 500);
  for (const [method, body] of [["PUT", { value: 999999 }], ["PUT", { value: 999999, ifVersion: 1 }], ["DELETE", undefined]] as const) {
    const res = await call(app, method, "/api/player/data/server.coins", { session: alice.session, body });
    assert.deepEqual([res.status, res.body.code], [403, "server_only"], method);
  }
  assert.equal((await call(app, "GET", `${alice.server}/data/server.coins`, asServer)).body.value, 500);

  // Hidden: answered exactly like a key that does not exist, and absent from the list.
  const hidden = await call(app, "GET", "/api/player/data/private.ban", { session: alice.session });
  const absent = await call(app, "GET", "/api/player/data/private.nothing", { session: alice.session });
  assert.deepEqual(hidden, absent);
  assert.equal(hidden.status, 404);
  const listed = await call(app, "GET", "/api/player/data", { session: alice.session });
  assert.deepEqual(listed.body.entries.map((e: any) => e.key), ["loadout", "server.coins"]);
  assert.ok(!JSON.stringify(listed.body).includes("aimbot"));
  assert.equal((await call(app, "PUT", "/api/player/data/private.ban", { session: alice.session, body: { value: null } })).status, 403);

  // A player cannot plant a value where the server will later look.
  assert.equal((await call(app, "PUT", "/api/player/data/server.rank", { session: alice.session, body: { value: "grandmaster" } })).status, 403);
  assert.equal((await call(app, "PUT", "/api/player/data/private.note", { session: alice.session, body: { value: "x" } })).status, 403);

  // The server sees all of it.
  const all = await call(app, "GET", `${alice.server}/data`, asServer);
  assert.deepEqual(all.body.entries.map((e: any) => e.key), ["loadout", "private.ban", "server.coins"]);
});

test("files follow their own section of the policy", async () => {
  const { app, objects } = setup();
  const alice = await player(app);
  await call(app, "PUT", `${alice.server}/files/server.save`, { key: SECRET, raw: Buffer.from("authoritative") });
  await call(app, "PUT", `${alice.server}/files/private.evidence`, { key: SECRET, raw: Buffer.from("demo") });

  assert.equal((await call(app, "GET", "/api/player/files/server.save", { session: alice.session })).status, 200);
  for (const method of ["PUT", "DELETE"]) {
    const res = await call(app, method, "/api/player/files/server.save", { session: alice.session, raw: method === "PUT" ? Buffer.from("edited") : undefined });
    assert.deepEqual([res.status, res.body.code], [403, "server_only"]);
  }
  assert.equal((await call(app, "GET", "/api/player/files/private.evidence", { session: alice.session })).status, 404);
  assert.deepEqual((await call(app, "GET", "/api/player/files", { session: alice.session })).body.files.map((f: any) => f.name), ["server.save"]);
  assert.equal([...objects.values()].filter((b) => b.toString() === "edited").length, 0, "a refused upload never reaches storage");
});

// Account deletion, as the app stores require it: the whole
// account and its data. Nothing is kept unless the project's policy names a reason for it.

async function seedEverything(app: App, alice: { session: string; server: string }) {
  await call(app, "PUT", `${alice.server}/data/private.ban`, { key: SECRET, body: { value: true } });
  await call(app, "PUT", `${alice.server}/data/private.notes`, { key: SECRET, body: { value: "suspicious" } });
  await call(app, "PUT", `${alice.server}/data/server.coins`, { key: SECRET, body: { value: 5 } });
  await call(app, "PUT", `${alice.server}/files/server.save`, { key: SECRET, raw: Buffer.from("x") });
  await call(app, "PUT", `${alice.server}/files/tax.receipt`, { key: SECRET, raw: Buffer.from("x") });
  await call(app, "PUT", "/api/player/data/loadout", { session: alice.session, body: { value: 1 } });
  await call(app, "PUT", "/api/player/files/mine.sav", { session: alice.session, raw: Buffer.from("x") });
}

test("with no policy set, a player deleting their account deletes ALL of it: server-written and hidden data too", async () => {
  const { app, objects } = setup();
  const alice = await player(app);
  await seedEverything(app, alice);

  const deleted = await call(app, "DELETE", "/api/player", { session: alice.session });
  assert.deepEqual(deleted.body, { deleted: true, account: true, kept: 0, retained: {} });
  assert.equal(objects.size, 0);
  // The account is gone: the old session is worthless, not merely emptied.
  assert.equal((await call(app, "GET", "/api/player", { session: alice.session })).status, 401);
  const again = await player(app);
  assert.deepEqual((await call(app, "GET", `${again.server}/data`, { key: SECRET })).body, { entries: [] });
  assert.deepEqual((await call(app, "GET", `${again.server}/files`, { key: SECRET })).body, { files: [] });
});

test("only what the policy marks retain, for a stated reason, survives a player's deletion; the answer counts it and names nothing", async () => {
  const { app, objects } = setup();
  const alice = await player(app);
  await seedEverything(app, alice);
  const policy: AccessPolicy = {
    version: 1,
    data: {
      default: "write",
      rules: [
        { match: "private.ban", player: "none", retain: "fraud_prevention", description: "A ban must outlive the account." },
        { match: "private.*", player: "none" },
        { match: "server.*", player: "read" },
      ],
    },
    files: { default: "write", rules: [{ match: "tax.*", player: "read", retain: "legal" }, { match: "server.*", player: "read" }] },
  };
  assert.equal((await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: policy })).status, 200);

  const deleted = await call(app, "DELETE", "/api/player", { session: alice.session });
  assert.deepEqual(deleted.body, { deleted: true, account: true, kept: 2, retained: { fraud_prevention: 1, legal: 1 } });
  assert.ok(!JSON.stringify(deleted.body).includes("ban") && !JSON.stringify(deleted.body).includes("tax"));

  // Signing up again with the same identity does not lift the ban, and brings nothing else back.
  const again = await player(app);
  assert.deepEqual((await call(app, "GET", `${again.server}/data`, { key: SECRET })).body.entries.map((e: any) => e.key), ["private.ban"]);
  assert.deepEqual((await call(app, "GET", `${again.server}/files`, { key: SECRET })).body.files.map((f: any) => f.name), ["tax.receipt"]);
  assert.equal(objects.size, 1);
  assert.deepEqual((await call(app, "GET", "/api/player/data", { session: again.session })).body, { entries: [] });

  // The studio's own erasure leaves nothing, retained or not, and removes the account.
  assert.deepEqual((await call(app, "DELETE", again.server, { key: SECRET })).body, { deleted: true, account: true, kept: 0, retained: {} });
  assert.deepEqual((await call(app, "GET", `${again.server}/data`, { key: SECRET })).body, { entries: [] });
  assert.equal(objects.size, 0);
  assert.equal((await call(app, "GET", "/api/player", { session: again.session })).status, 401);
});

test("retain accepts only the reasons the stores allow, and the schema says when not to use it", () => {
  const withRetain = (retain: unknown) => ({
    version: 1,
    data: { default: "write", rules: [{ match: "x", player: "none", retain }] },
    files: { default: "write", rules: [] },
  });
  for (const reason of ["legal", "security", "fraud_prevention"]) assert.ok(validatePolicy(withRetain(reason)).ok, reason);
  for (const reason of ["analytics", "marketing", "business", true, "", null]) {
    const result = validatePolicy(withRetain(reason));
    assert.ok(!result.ok && result.problems[0].path === "/data/rules/0/retain", JSON.stringify(reason));
  }
  // Nothing is retained unless someone writes it down: the default keeps nothing.
  for (const section of [DEFAULT_POLICY.data, DEFAULT_POLICY.files]) assert.ok(section.rules.every((rule) => rule.retain === undefined));
  const schema = POLICY_SCHEMA.properties.data.properties.rules.items.properties.retain;
  assert.deepEqual(schema.enum, ["legal", "security", "fraud_prevention"]);
  assert.match(schema.description, /privacy policy/);
});

// --- export -------------------------------------------------------------------

test("a player's export is one machine-readable copy of what their client can see", async () => {
  const { app } = setup();
  const alice = await player(app);
  await seedEverything(app, alice);

  const res = await call(app, "GET", "/api/player/export", { session: alice.session });
  assert.equal(res.status, 200);
  const body = res.body;
  assert.deepEqual([body.format, body.version, body.projectId, body.scope], ["purrnet-backend-player-export", 1, "p1", "production"]);
  assert.match(body.exportedAt, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(Object.keys(body.player).sort(), ["displayName", "playerId", "provider"]);
  assert.deepEqual(body.data.map((e: any) => [e.key, e.value]), [["loadout", 1], ["server.coins", 5]]);
  assert.deepEqual(body.files.map((f: any) => [f.name, f.download]), [
    ["mine.sav", "/api/player/files/mine.sav"],
    ["server.save", "/api/player/files/server.save"],
    ["tax.receipt", "/api/player/files/tax.receipt"],
  ]);
  // Hidden data is not in a player's own export; nor is anybody else's.
  assert.ok(!JSON.stringify(body).includes("private."));
  // Every listed file really downloads from where the export says.
  for (const file of body.files) assert.equal((await call(app, "GET", file.download, { session: alice.session })).status, 200);
  assert.equal((await call(app, "GET", "/api/player/export")).status, 401);
  assert.equal((await call(app, "POST", "/api/player/export", { session: alice.session })).status, 405);
});

test("the studio's export of a player holds everything, hidden data included, and only for its own project", async () => {
  const { app } = setup();
  const alice = await player(app);
  await seedEverything(app, alice);

  const res = await call(app, "GET", `${alice.server}/export`, { key: SECRET });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.map((e: any) => e.key), ["loadout", "private.ban", "private.notes", "server.coins"]);
  assert.equal(res.body.files.length, 3);
  assert.match(res.body.files[0].download, /^\/api\/server\/players\/system-uuid%3A[a-f0-9]+\/files\/mine\.sav$/);
  assert.equal((await call(app, "GET", res.body.files[0].download, { key: SECRET })).status, 200);

  assert.equal((await call(app, "GET", `${alice.server}/export`, { session: alice.session })).status, 403);
  const other = await call(app, "GET", `${alice.server}/export`, { key: "sk_other" });
  assert.deepEqual([other.body.data, other.body.files], [[], []]);
});

// --- editing the policy -------------------------------------------------------

const STRICT: AccessPolicy = {
  version: 1,
  data: { default: "read", rules: [{ match: "settings.*", player: "write", description: "Volume, key binds." }] },
  files: { default: "none", rules: [] },
};

test("the schema is published to the project's own tooling, and says what every field means", async () => {
  const { app } = setup();
  assert.equal((await call(app, "GET", "/api/schema/policy", { key: "anything-or-nothing" })).status, 404);
  const res = await call(app, "GET", "/api/schema/policy", { key: ADMIN });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, JSON.parse(JSON.stringify(POLICY_SCHEMA)));
  assert.match(res.body.properties.data.properties.rules.items.properties.player.description, /invisible to the player/);
});

test("the policy is read, replaced and reset with the admin key, and players are held to it at once", async () => {
  const { app } = setup();
  const alice = await player(app);
  const asServer = { key: SECRET };
  const asAdmin = { key: ADMIN };

  assert.deepEqual((await call(app, "GET", "/api/admin/policy", asAdmin)).body, { policy: DEFAULT_POLICY, isDefault: true });
  assert.equal((await call(app, "PUT", "/api/player/data/coins", { session: alice.session, body: { value: 1 } })).status, 200);

  const put = await call(app, "PUT", "/api/admin/policy", { ...asAdmin, body: STRICT });
  assert.deepEqual([put.status, put.body], [200, { policy: STRICT, isDefault: false }]);
  assert.deepEqual((await call(app, "GET", "/api/admin/policy", asAdmin)).body, { policy: STRICT, isDefault: false });

  // Everything is now read-only for the player except settings.*, and files are closed.
  assert.equal((await call(app, "PUT", "/api/player/data/coins", { session: alice.session, body: { value: 2 } })).status, 403);
  assert.equal((await call(app, "GET", "/api/player/data/coins", { session: alice.session })).body.value, 1);
  assert.equal((await call(app, "PUT", "/api/player/data/settings.volume", { session: alice.session, body: { value: 7 } })).status, 200);
  assert.equal((await call(app, "PUT", "/api/player/files/slot1.sav", { session: alice.session, raw: Buffer.from("x") })).status, 403);
  // The server is never bound by it.
  assert.equal((await call(app, "PUT", `${alice.server}/data/coins`, { ...asServer, body: { value: 3 } })).status, 200);

  assert.deepEqual((await call(app, "DELETE", "/api/admin/policy", asAdmin)).body, { policy: DEFAULT_POLICY, isDefault: true });
  assert.equal((await call(app, "PUT", "/api/player/data/coins", { session: alice.session, body: { value: 4 } })).status, 200);
});

test("a policy belongs to one project and one scope", async () => {
  const { app } = setup();
  await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: STRICT });
  assert.equal((await call(app, "GET", "/api/admin/policy", { key: ADMIN, scope: "editor" })).body.isDefault, true);
  assert.equal((await call(app, "GET", "/api/admin/policy", { key: "ak_other" })).body.isDefault, true);
  const editor = await player(app, "alice", "editor");
  assert.equal((await call(app, "PUT", "/api/player/data/coins", { session: editor.session, scope: "editor", body: { value: 1 } })).status, 200);
});

test("only a secret key touches the policy; a player cannot read it or loosen it", async () => {
  const { app } = setup();
  const alice = await player(app);
  for (const [method, body] of [["GET", undefined], ["PUT", { ...DEFAULT_POLICY, data: { default: "write", rules: [] } }], ["DELETE", undefined]] as const) {
    const res = await call(app, method, "/api/admin/policy", { session: alice.session, body });
    assert.deepEqual([res.status, res.body.code], [403, "admin_key_required"], method);
  }
  assert.equal((await call(app, "PUT", "/api/player/data/server.coins", { session: alice.session, body: { value: 1 } })).status, 403);
});

test("an invalid policy changes nothing and the answer says exactly what is wrong", async () => {
  const { app } = setup();
  await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: STRICT });
  const bad = await call(app, "PUT", "/api/admin/policy", {
    key: ADMIN,
    body: { version: 1, data: { default: "write", rules: [{ match: "x.*", player: "owner" }] }, files: { default: "write", rules: [] }, admins: ["me"] },
  });
  assert.deepEqual([bad.status, bad.body.code, bad.body.schema], [400, "invalid_policy", "/api/schema/policy"]);
  assert.match(bad.body.error, /^The policy is not valid: \/admins: Unknown field.*\(and 1 more\)$/);
  assert.deepEqual(bad.body.problems.map((p: any) => p.path).sort(), ["/admins", "/data/rules/0/player"]);
  assert.deepEqual((await call(app, "GET", "/api/admin/policy", { key: ADMIN })).body.policy, STRICT);
});

test("a stored policy nobody can read locks players out instead of opening everything", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const stored of ["{not json", JSON.stringify({ version: 9 }), JSON.stringify({ ...DEFAULT_POLICY, data: { default: "everything", rules: [] } })]) {
    const policies = createMemoryPolicyStore();
    const { app } = setup(policies);
    const alice = await player(app);
    await call(app, "PUT", `${alice.server}/data/coins`, { key: SECRET, body: { value: 1 } });
    await policies.set("project:p1:scope:production", stored);
    // (A fresh app, so nothing is remembered from before the corruption.)
    const { app: fresh } = setup(policies);
    const again = await player(fresh);
    assert.equal((await call(fresh, "PUT", "/api/player/data/coins", { session: again.session, body: { value: 2 } })).status, 403, stored);
    assert.equal((await call(fresh, "GET", "/api/player/data/coins", { session: again.session })).status, 404, stored);
    // The server still works and can put a good policy back.
    assert.equal((await call(fresh, "PUT", "/api/admin/policy", { key: ADMIN, body: DEFAULT_POLICY })).status, 200);
    assert.equal((await call(fresh, "PUT", "/api/player/data/coins", { session: again.session, body: { value: 2 } })).status, 200);
  }
});

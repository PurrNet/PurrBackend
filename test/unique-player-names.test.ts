import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePolicyStore } from "../src/local/stores.ts";
import { DEFAULT_POLICY, validatePolicy } from "../src/policy.ts";

// Unique display names on a standalone backend: the policy's `players` section keeps players' names unique in a
// project scope, a rename frees the old one, and a sign-in never fails over a name.

const KEY = "pk_pub_test";
const ADMIN = "ak_admin_test";
const SECRET = "sk_secret_test";
const OWNER = "project:p1:scope:production";

function setup(players?: Record<string, unknown>) {
  const db = openDatabase(":memory:");
  let clock = Date.UTC(2026, 11, 21, 12, 0, 0);
  const policies = createSqlitePolicyStore(db);
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"], [ADMIN, "p1"], [SECRET, "p1"]]), now: () => new Date(clock) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies,
    storage: { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} },
    limiter: createMemoryRateLimiter(),
    now: () => new Date(clock),
  });
  const ready = players ? policies.set(OWNER, JSON.stringify({ ...DEFAULT_POLICY, players })) : Promise.resolve();
  return { app, ready, advance: (ms: number) => (clock += ms) };
}

async function call(app: App, method: string, path: string, options: { session?: string; key?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? KEY}` };
  if (options.session) headers["x-player-session"] = options.session;
  const body = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.7" });
  return { status: response.status, body: (await response.json()) as any };
}

async function signIn(app: App, deviceId: string, displayName?: string) {
  const result = await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId, displayName } } });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body as { sessionToken: string; displayName: string; playerId: string };
}

const rename = (app: App, session: string, displayName: string) => call(app, "PATCH", "/api/player", { session, body: { displayName } });

test("a unique display name is one player's: another's rename to it, in any case or look-alike form, is name_taken", async () => {
  const { app, ready } = setup({ uniqueNames: true });
  await ready;
  const ash = await signIn(app, "device-ash", "Ash");
  const bea = await signIn(app, "device-bea", "Bea");

  for (const name of ["Ash", "ASH", "\uff21sh", "A\u200bsh", " ash "]) {
    const taken = await rename(app, bea.sessionToken, name);
    assert.equal(taken.status, 409, name);
    assert.deepEqual([taken.body.code, taken.body.field, taken.body.pool], ["name_taken", "displayName", "players"]);
    assert.doesNotMatch(taken.body.error, /device-ash|system-uuid/, "the answer names nothing of the holder");
  }
  assert.equal((await call(app, "GET", "/api/player", { session: bea.sessionToken })).body.displayName, "Bea", "nothing changed");

  // The holder's own change of case keeps the claim; the spelling typed is the one shown.
  assert.equal((await rename(app, ash.sessionToken, "ASH")).body.displayName, "ASH");
  assert.equal((await rename(app, bea.sessionToken, "ash")).status, 409);
});

test("a rename frees the old name at once, and deleting the account frees its name", async () => {
  const { app, ready } = setup({ uniqueNames: true });
  await ready;
  const ash = await signIn(app, "device-ash", "Ash");
  const bea = await signIn(app, "device-bea", "Bea");

  assert.equal((await rename(app, ash.sessionToken, "Ember")).status, 200);
  assert.equal((await rename(app, bea.sessionToken, "Ash")).status, 200, "Ash's old name is free at once");
  assert.equal((await rename(app, ash.sessionToken, "Ash")).status, 409, "and Bea holds it now");

  assert.equal((await call(app, "DELETE", "/api/player", { session: ash.sessionToken })).status, 200);
  const cy = await signIn(app, "device-cy", "Cy");
  assert.equal((await rename(app, cy.sessionToken, "Ember")).status, 200, "a deleted account's name is free");
});

test("releaseAfter keeps a player's old name for them a while; then anyone takes it", async () => {
  const { app, ready, advance } = setup({ uniqueNames: true, releaseAfter: 3600 });
  await ready;
  const ash = await signIn(app, "device-ash", "Ash");
  const bea = await signIn(app, "device-bea", "Bea");

  await rename(app, ash.sessionToken, "Ember");
  assert.equal((await rename(app, bea.sessionToken, "Ash")).status, 409, "kept for its player");
  assert.equal((await rename(app, ash.sessionToken, "Ash")).status, 200, "its own player takes it back");
  await rename(app, ash.sessionToken, "Ember");
  advance(3600_000 + 1);
  assert.equal((await rename(app, bea.sessionToken, "Ash")).status, 200, "free once the reserve runs out");
});

test("renaming again and again keeps only the latest old name: a player never squats a trail of reserved names", async () => {
  const { app, ready } = setup({ uniqueNames: true, releaseAfter: 86400 });
  await ready;
  const ash = await signIn(app, "device-ash", "Ash");
  const bea = await signIn(app, "device-bea", "Bea");
  for (const name of ["Ember", "Flint", "Gale"]) assert.equal((await rename(app, ash.sessionToken, name)).status, 200);
  assert.equal((await rename(app, bea.sessionToken, "Flint")).status, 409, "the latest old name is still kept");
  assert.equal((await rename(app, bea.sessionToken, "Ember")).status, 200, "an earlier one is free");
  assert.equal((await rename(app, bea.sessionToken, "Ash")).status, 200, "and so is the first");
});

test("a sign-in never fails over a name: a new account whose name is taken gets it with a suffix, an old one keeps its own", async () => {
  const { app, ready } = setup({ uniqueNames: true });
  await ready;
  const ash = await signIn(app, "device-ash", "Ash");
  assert.equal(ash.displayName, "Ash");

  const second = await signIn(app, "device-other", "ash");
  assert.notEqual(second.displayName.toLowerCase(), "ash");
  assert.match(second.displayName, /^ash #[0-9a-f]{4}$/, "the name asked for, made unique");
  assert.equal((await rename(app, ash.sessionToken, second.displayName)).status, 409, "the suffixed name is claimed too");

  // An existing account signing in with someone else's name keeps the name it had.
  const bea = await signIn(app, "device-bea", "Bea");
  const again = await signIn(app, "device-bea", "Ash");
  assert.equal(again.displayName, "Bea");
  assert.equal(bea.playerId, again.playerId);
  // And with a free one, takes it, freeing its old one.
  assert.equal((await signIn(app, "device-bea", "Bee")).displayName, "Bee");
  assert.equal((await rename(app, ash.sessionToken, "Bea")).status, 200);
});

test("off by default, and turning it on keeps the duplicates there are: only names given from then on are checked", async () => {
  const { app } = setup();
  const ash = await signIn(app, "device-ash", "Ash");
  const twin = await signIn(app, "device-twin", "Ash");
  assert.equal(twin.displayName, "Ash", "no uniqueness without the flag");

  assert.equal(
    (await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: { ...DEFAULT_POLICY, players: { uniqueNames: true } } })).status,
    200
  );
  assert.equal((await signIn(app, "device-ash", "Ash")).displayName, "Ash", "a duplicate stays");
  assert.equal((await signIn(app, "device-twin", "Ash")).displayName, "Ash", "both of them");
  const bea = await signIn(app, "device-bea", "Bea");
  assert.equal((await rename(app, bea.sessionToken, "Ash")).status, 409);
  assert.equal((await rename(app, ash.sessionToken, "Ember")).status, 200);
});

test("the players section is a published part of the policy: only uniqueNames and releaseAfter, releaseAfter only with it", () => {
  assert.equal(validatePolicy({ ...DEFAULT_POLICY, players: { uniqueNames: true, releaseAfter: 60 } }).ok, true);
  for (const players of [
    { releaseAfter: 60 },
    { uniqueNames: true, releaseAfter: 0 },
    { uniqueNames: true, releaseAfter: 91 * 86400 },
    { uniqueNames: "yes" },
    { uniqueNames: true, nameGroup: "living" },
    { uniqueNames: true, renameCost: { item: "x", amount: 1 } },
    [],
  ]) {
    assert.equal(validatePolicy({ ...DEFAULT_POLICY, players }).ok, false, JSON.stringify(players));
  }
});

const serverRename = (app: App, playerId: string, body: unknown) =>
  call(app, "PATCH", `/api/server/players/${encodeURIComponent(playerId)}`, { key: SECRET, body });
const nameCheck = (app: App, session: string, query: string) => call(app, "GET", `/api/player/name-check?${query}`, { session });

test("with rename \"server\" only the game's server renames a player: the client is refused and a sign-in keeps the name", async () => {
  const { app, ready } = setup({ uniqueNames: true, rename: "server" });
  await ready;
  const ash = await signIn(app, "device-ash", "Ash");
  const bea = await signIn(app, "device-bea", "Bea");

  const refused = await rename(app, ash.sessionToken, "Ember");
  assert.deepEqual([refused.status, refused.body.code], [403, "server_only"]);
  assert.equal((await signIn(app, "device-ash", "Ember")).displayName, "Ash", "a sign-in with another name renames nothing");

  const renamed = await serverRename(app, ash.playerId, { displayName: "Ember" });
  assert.deepEqual([renamed.status, renamed.body.playerId, renamed.body.displayName], [200, ash.playerId, "Ember"]);
  assert.equal((await call(app, "GET", "/api/player", { session: ash.sessionToken })).body.displayName, "Ember");
  const taken = await serverRename(app, bea.playerId, { displayName: "ember" });
  assert.deepEqual([taken.status, taken.body.code, taken.body.field, taken.body.pool], [409, "name_taken", "displayName", "players"]);
  assert.equal((await serverRename(app, bea.playerId, { displayName: "Ash" })).status, 200, "the old name was freed");

  assert.equal((await serverRename(app, "system-uuid:nobody", { displayName: "Cy" })).body.code, "not_found");
  assert.equal((await serverRename(app, ash.playerId, { displayName: "Cy", extra: 1 })).body.code, "unknown_field");
  assert.equal((await call(app, "PATCH", `/api/server/players/${encodeURIComponent(ash.playerId)}`, { body: { displayName: "Cy" } })).status, 403, "a public key never renames");
});

test("renameCooldown spaces a player's own renames; a server's rename is free of it unless it charges, which restarts it", async () => {
  const { app, ready, advance } = setup({ renameCooldown: 3600 });
  await ready;
  const ash = await signIn(app, "device-ash", "Ash");
  assert.equal((await rename(app, ash.sessionToken, "Ember")).status, 200, "creating the account starts no cooldown");

  const waiting = await rename(app, ash.sessionToken, "Flint");
  assert.deepEqual([waiting.status, waiting.body.code, waiting.body.until], [409, "rename_cooldown", "2026-12-21T13:00:00.000Z"]);
  assert.equal((await signIn(app, "device-ash", "Flint")).displayName, "Ember", "a sign-in waits it out too, without failing");

  assert.equal((await serverRename(app, ash.playerId, { displayName: "Gale" })).status, 200, "a server's rename does not wait");
  advance(3600_000);
  assert.equal((await rename(app, ash.sessionToken, "Hail")).status, 200, "and did not restart it");

  advance(3600_000);
  assert.equal((await serverRename(app, ash.playerId, { displayName: "Iris", charge: true })).status, 200, "counted as the player's own");
  assert.equal((await serverRename(app, ash.playerId, { displayName: "Jade", charge: true })).body.code, "rename_cooldown");
  assert.equal((await rename(app, ash.sessionToken, "Jade")).body.code, "rename_cooldown");
  assert.equal((await serverRename(app, ash.playerId, { displayName: "Jade", charge: "yes" })).body.code, "invalid_charge");
  // The same name again is no rename.
  assert.equal((await rename(app, ash.sessionToken, "Iris")).status, 200);
});

test("a player checks a name before using it: free, theirs, or taken, and never more about who holds it", async () => {
  const { app, ready } = setup({ uniqueNames: true });
  await ready;
  const ash = await signIn(app, "device-ash", "Ash");
  const bea = await signIn(app, "device-bea", "Bea");

  assert.deepEqual((await nameCheck(app, bea.sessionToken, "name=ASH")).body, { name: "ASH", unique: true, available: false });
  assert.deepEqual((await nameCheck(app, bea.sessionToken, "name=Cy")).body, { name: "Cy", unique: true, available: true });
  assert.deepEqual((await nameCheck(app, ash.sessionToken, "name=ash")).body, { name: "ash", unique: true, available: true }, "its own");
  assert.equal((await nameCheck(app, bea.sessionToken, "name=%E2%80%8B")).body.code, "invalid_display_name");
  assert.equal((await nameCheck(app, bea.sessionToken, "")).body.code, "invalid_display_name");
  assert.equal((await nameCheck(app, bea.sessionToken, "name=Cy&player=x")).body.code, "unknown_parameter");

  const { app: open } = setup();
  const cy = await signIn(open, "device-cy", "Cy");
  await signIn(open, "device-dee", "Dee");
  assert.deepEqual((await nameCheck(open, cy.sessionToken, "name=Dee")).body, { name: "Dee", unique: false, available: true }, "names may repeat");
});

test("name checks and lookups have a budget of their own", async () => {
  const { app, ready } = setup({ uniqueNames: true, findByName: true });
  await ready;
  const ash = await signIn(app, "device-ash", "Ash");
  let status = 200;
  for (let i = 0; i < 31 && status === 200; i++) status = (await nameCheck(app, ash.sessionToken, `name=n${i}`)).status;
  assert.equal(status, 429);
  assert.equal((await call(app, "GET", "/api/players/by-name/Ash", { session: ash.sessionToken })).status, 429, "one budget for both");
});

test("finding a player by name is the studio's choice (findByName): off, nothing is found; on, the exact name finds its holder only", async () => {
  const { app, ready } = setup({ uniqueNames: true, releaseAfter: 3600 });
  await ready;
  const ash = await signIn(app, "device-ash", "Ash");
  const bea = await signIn(app, "device-bea", "Bea");
  const off = await call(app, "GET", "/api/players/by-name/Ash", { session: bea.sessionToken });
  assert.deepEqual([off.status, off.body.code], [403, "find_by_name_off"]);

  await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: { ...DEFAULT_POLICY, players: { uniqueNames: true, releaseAfter: 3600, findByName: true } } });
  const found = await call(app, "GET", "/api/players/by-name/%EF%BC%A1SH", { session: bea.sessionToken });
  assert.deepEqual([found.status, found.body], [200, { playerId: ash.playerId, displayName: "Ash" }]);
  assert.equal((await call(app, "GET", "/api/players/by-name/Nobody", { session: bea.sessionToken })).body.code, "not_found");

  await rename(app, ash.sessionToken, "Ember");
  assert.equal((await call(app, "GET", "/api/players/by-name/Ash", { session: bea.sessionToken })).body.code, "not_found", "a reserved name finds nobody");
  assert.equal((await call(app, "GET", "/api/players/by-name/Ember", { key: SECRET })).status, 403, "a player's route");
  assert.equal(validatePolicy({ ...DEFAULT_POLICY, players: { findByName: true } }).ok, false, "only with uniqueNames");
});

test("a studio's server sees who holds a name and frees a reservation, never a name in use", async () => {
  const { app, ready } = setup({ uniqueNames: true, releaseAfter: 3600 });
  await ready;
  const ash = await signIn(app, "device-ash", "Ash");
  const bea = await signIn(app, "device-bea", "Bea");
  await rename(app, ash.sessionToken, "Ember");

  const held = await call(app, "GET", "/api/server/names?name=ash", { key: SECRET });
  assert.deepEqual(held.body, { pool: "players", holder: { playerId: ash.playerId, entityId: null, reservedUntil: "2026-12-21T13:00:00.000Z" } });
  assert.deepEqual((await call(app, "GET", "/api/server/names?name=Ember", { key: SECRET })).body.holder, { playerId: ash.playerId, entityId: null, reservedUntil: null });
  assert.deepEqual((await call(app, "GET", "/api/server/names?name=Nobody", { key: SECRET })).body, { pool: "players", holder: null });

  const inUse = await call(app, "DELETE", "/api/server/names?name=Ember", { key: SECRET });
  assert.deepEqual([inUse.status, inUse.body.code], [409, "name_in_use"]);
  assert.equal((await call(app, "DELETE", "/api/server/names?name=Ash", { key: SECRET })).status, 200);
  assert.equal((await rename(app, bea.sessionToken, "Ash")).status, 200, "freed for anyone");
  assert.equal((await call(app, "DELETE", "/api/server/names?name=Nobody", { key: SECRET })).body.code, "not_found");

  assert.equal((await call(app, "GET", "/api/server/names?name=Ash", { session: bea.sessionToken })).status, 403, "a public key never asks");
  assert.equal((await call(app, "GET", "/api/server/names?name=Ash", { key: ADMIN })).status, 403, "nor the admin key");
});

test("the players section's new fields: rename, renameCooldown and findByName, each checked", () => {
  for (const players of [
    { rename: "server" },
    { rename: "player" },
    { renameCooldown: 60 },
    { uniqueNames: true, findByName: true },
    { uniqueNames: true, releaseAfter: 60, rename: "server", renameCooldown: 86400, findByName: true },
  ]) {
    assert.equal(validatePolicy({ ...DEFAULT_POLICY, players }).ok, true, JSON.stringify(players));
  }
  for (const players of [
    { rename: "none" },
    { renameCooldown: 0 },
    { renameCooldown: 366 * 86400 },
    { renameCooldown: 1.5 },
    { uniqueNames: true, findByName: "yes" },
    { findByName: false, uniqueNames: false, nameGroup: "x" },
  ]) {
    assert.equal(validatePolicy({ ...DEFAULT_POLICY, players }).ok, false, JSON.stringify(players));
  }
  const kept = validatePolicy({ ...DEFAULT_POLICY, players: { rename: "player", uniqueNames: true, findByName: false } });
  assert.deepEqual(kept.ok && kept.policy.players, { uniqueNames: true, rename: "player" }, "false flags are not stored");
});

test("an export shows when the player last renamed themselves and every display name they claim or keep", async () => {
  const { app, ready } = setup({ uniqueNames: true, releaseAfter: 3600, renameCooldown: 60 });
  await ready;
  const ash = await signIn(app, "device-ash", "Ash");
  const before = (await call(app, "GET", "/api/player/export", { session: ash.sessionToken })).body.player;
  assert.equal(before.renamedAt, undefined, "never renamed");
  assert.deepEqual(before.nameClaims.map((n: any) => [n.pool, n.key, n.reservedUntil]), [["players", "ash", null]]);

  await rename(app, ash.sessionToken, "Ember");
  const after = (await call(app, "GET", "/api/player/export", { session: ash.sessionToken })).body;
  assert.equal(after.player.renamedAt, "2026-12-21T12:00:00.000Z");
  assert.deepEqual(
    after.player.nameClaims.map((n: any) => [n.key, n.reservedUntil]).sort(),
    [["ash", "2026-12-21T13:00:00.000Z"], ["ember", null]]
  );
  assert.equal(after.entityNames, undefined, "the account's names are not counted twice as entities'");
});

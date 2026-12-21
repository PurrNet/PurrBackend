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
const OWNER = "project:p1:scope:production";

function setup(players?: Record<string, unknown>) {
  const db = openDatabase(":memory:");
  let clock = Date.UTC(2026, 11, 21, 12, 0, 0);
  const policies = createSqlitePolicyStore(db);
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"], [ADMIN, "p1"]]), now: () => new Date(clock) }),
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

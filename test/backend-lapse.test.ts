import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App } from "../src/app.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqliteConfigLog,
  createSqliteFriendStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
  createSqliteStatsStore,
  createSqliteTicketStore,
} from "../src/local/stores.ts";
import type { IdentityService, KeyType, Resolved } from "../src/ports.ts";
import { createWebsiteIdentity } from "../src/website/identity.ts";

// A project whose `backend` service lapsed on the website (paused, canceled or past its expiry; the retention row of
// the README's "Decisions"): read-only. The website's resolve answer says `backendLapsed: true`; every write of every
// project credential is then refused with 403 `backend_service_lapsed`, and reads and exports still work. A player's
// account deletion still works (the player's own, a server's, the dashboard's): it only removes, and it is a right.

const ALICE = "steam:76561198000000001";
const SERVER = `/api/server/players/${encodeURIComponent(ALICE)}`;
const KEYS: Record<string, KeyType> = { pk_pub_a: "public", sk_a: "secret", ak_a: "admin" };

function setup() {
  const db = openDatabase(":memory:");
  const state = { lapsed: false };
  const deleted: string[] = [];
  const identity: IdentityService = {
    describe: () => "test",
    async resolve({ apiKey, scope, sessionToken }): Promise<Resolved> {
      const keyType = KEYS[apiKey] ?? "public";
      return {
        project: { projectId: "game-a", scope, ownerId: `project:game-a:scope:${scope}`, publisherId: "acme" },
        keyType,
        player: sessionToken === "alice-session" && keyType === "public" ? { playerId: ALICE, displayName: "Alice", provider: "steam" } : null,
        ...(state.lapsed ? { backendLapsed: true as const } : {}),
      };
    },
    async deleteAccount(request) {
      deleted.push(request.playerId);
      return true;
    },
  };
  const app = createApp({
    identity,
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    privacy: createSqlitePrivacyLog(db),
    configLog: createSqliteConfigLog(db),
    stats: createSqliteStatsStore(db),
    tickets: createSqliteTicketStore(db),
    friends: createSqliteFriendStore(db),
    storage: { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} },
    limiter: createMemoryRateLimiter(),
  });
  return { app, state, deleted };
}

async function call(app: App, method: string, path: string, key: string, options: { body?: unknown; session?: string } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (options.session) headers["x-player-session"] = options.session;
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.41" });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
}

const asAlice = { session: "alice-session" };

test("while the backend service is lapsed a player's writes are refused, saying what happened and what to do; reads work", async () => {
  const { app, state } = setup();
  assert.equal((await call(app, "PUT", "/api/player/data/loadout", "pk_pub_a", { ...asAlice, body: { value: 1 } })).status, 200);
  state.lapsed = true;
  const refused = await call(app, "PUT", "/api/player/data/loadout", "pk_pub_a", { ...asAlice, body: { value: 2 } });
  assert.deepEqual([refused.status, refused.body.code], [403, "backend_service_lapsed"], JSON.stringify(refused.body));
  assert.match(refused.body.error, /lapsed/);
  assert.match(refused.body.error, /renew/);
  assert.match(refused.body.error, /PurrNet website/);
  assert.match(refused.body.error, /90 days/);
  for (const [method, path, body] of [
    ["DELETE", "/api/player/data/loadout", undefined],
    ["POST", "/api/player/stats", { updates: [{ name: "wins", value: 1 }] }],
    ["POST", "/api/player/ticket", undefined],
    ["POST", "/api/functions/anything", { args: null }],
  ] as const) {
    const res = await call(app, method, path, "pk_pub_a", { ...asAlice, body });
    assert.deepEqual([res.status, res.body.code], [403, "backend_service_lapsed"], `${method} ${path}`);
  }
  const read = await call(app, "GET", "/api/player/data/loadout", "pk_pub_a", asAlice);
  assert.deepEqual([read.status, read.body.value], [200, 1], "the value written before the lapse is still read");
  assert.equal((await call(app, "GET", "/api/player/export", "pk_pub_a", asAlice)).status, 200, "the player's export works");
  state.lapsed = false;
  assert.equal((await call(app, "PUT", "/api/player/data/loadout", "pk_pub_a", { ...asAlice, body: { value: 3 } })).status, 200, "renewed, writes work again");
});

test("while lapsed a server's and the studio's writes are refused too; their reads and exports still work", async () => {
  const { app, state } = setup();
  assert.equal((await call(app, "PUT", `${SERVER}/data/coins`, "sk_a", { body: { value: 5 } })).status, 200);
  state.lapsed = true;
  for (const [method, path, key, body] of [
    ["PUT", `${SERVER}/data/coins`, "sk_a", { value: 6 }],
    ["PUT", "/api/server/project/data/motd", "sk_a", { value: "hi" }],
    ["POST", "/api/server/functions/anything", "sk_a", { args: null }],
    ["PUT", "/api/admin/policy", "ak_a", { version: 1, rules: [] }],
    ["PUT", "/api/admin/project/data/motd", "ak_a", { value: "hi" }],
  ] as const) {
    const res = await call(app, method, path, key, { body });
    assert.deepEqual([res.status, res.body.code], [403, "backend_service_lapsed"], `${method} ${path}`);
  }
  const read = await call(app, "GET", `${SERVER}/data/coins`, "sk_a");
  assert.deepEqual([read.status, read.body.value], [200, 5]);
  assert.equal((await call(app, "GET", `${SERVER}/export`, "sk_a")).status, 200, "the studio exports a player");
  assert.equal((await call(app, "GET", "/api/admin/policy", "ak_a")).status, 200, "the studio reads its configuration");
  assert.equal((await call(app, "GET", "/api/admin/privacy-log", "ak_a")).status, 200);
});

test("while lapsed a player's account is still deleted, by the player and by the game's server", async () => {
  const { app, state, deleted } = setup();
  assert.equal((await call(app, "PUT", "/api/player/data/loadout", "pk_pub_a", { ...asAlice, body: { value: 1 } })).status, 200);
  state.lapsed = true;
  const own = await call(app, "DELETE", "/api/player", "pk_pub_a", asAlice);
  assert.equal(own.status, 200, JSON.stringify(own.body));
  const byServer = await call(app, "DELETE", SERVER, "sk_a");
  assert.equal(byServer.status, 200, JSON.stringify(byServer.body));
  assert.deepEqual(deleted, [ALICE, ALICE]);
});

test("the website's resolve answer is read strictly: backendLapsed true is lapsed, absent is not, anything else is no answer", async () => {
  const answers: unknown[] = [
    { projectId: "p", scope: "production", ownerId: "project:p:scope:production", keyType: "public", player: null, backendLapsed: true },
    { projectId: "p", scope: "production", ownerId: "project:p:scope:production", keyType: "public", player: null },
    { projectId: "p", scope: "production", ownerId: "project:p:scope:production", keyType: "public", player: null, backendLapsed: false },
    { projectId: "p", scope: "production", ownerId: "project:p:scope:production", keyType: "public", player: null, backendLapsed: "yes" },
  ];
  const identity = createWebsiteIdentity({
    websiteUrl: "https://purrnet.test",
    sharedSecret: "s".repeat(40),
    fetch: (async () => Response.json(answers.shift())) as typeof fetch,
  });
  const ask = (apiKey: string) => identity.resolve({ apiKey, scope: "production", sessionToken: null });
  const lapsed = await ask("pk_1");
  assert.ok(!("status" in lapsed) && lapsed.backendLapsed === true, JSON.stringify(lapsed));
  const live = await ask("pk_2");
  assert.ok(!("status" in live) && !("backendLapsed" in live), JSON.stringify(live));
  for (const key of ["pk_3", "pk_4"]) {
    const unreadable = await ask(key);
    assert.equal("status" in unreadable && unreadable.status, 503, `${key}: an unknown lapse state is no answer, never "not lapsed"`);
  }
});

// A GET writes nothing while lapsed, even what it would write by the way: a first friend code is claimed on its first
// read, so a lapsed project answers the code a player already holds, or none.
test("while lapsed reading a friend code claims none: the held code is answered, a player without one is told null", async () => {
  const { app, state } = setup();
  const BOB = "steam:76561198000000002";
  const held = await call(app, "GET", "/api/player/friend-code", "pk_pub_a", asAlice);
  assert.equal(held.status, 200, JSON.stringify(held.body));
  state.lapsed = true;
  assert.deepEqual(await call(app, "GET", "/api/player/friend-code", "pk_pub_a", asAlice), { status: 200, body: { code: held.body.code } });
  const none = await call(app, "GET", `/api/server/players/${encodeURIComponent(BOB)}/friend-code`, "sk_a");
  assert.deepEqual([none.status, none.body], [200, { code: null }], "no code is claimed for a player without one");
  state.lapsed = false;
  const after = await call(app, "GET", `/api/server/players/${encodeURIComponent(BOB)}/friend-code`, "sk_a");
  assert.equal(after.status, 200);
  assert.match(after.body.code, /\S/, "renewed, the first read claims one again");
});

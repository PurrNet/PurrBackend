import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createApp, type App } from "../src/app.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqliteConfigLog,
  createSqliteEntityStore,
  createSqliteFriendStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
  createSqliteStatsStore,
  createSqliteTicketStore,
} from "../src/local/stores.ts";
import type { IdentityService, KeyType, Resolved, ResolveRequest } from "../src/ports.ts";
import { createWebsiteIdentity } from "../src/website/identity.ts";

// The dashboard deleting a player: the project's owner, signed in at the website, deletes one player's account.
// The website mints an erasure grant for that one request (never a key a studio holds), the backend deletes what it
// holds of the player exactly as the player's own "delete my account" does, and then asks the website to delete the
// account, handing the same grant back. Without this, a player deleted on the dashboard left their saved data here.

const ALICE = "steam:76561198000000001";
const BOB = "steam:76561198000000002";
/** The website's binding of a grant to one player (`grantPlayer`, `backend-dashboard-grant.ts`): no id, a hash of it. */
const boundTo = (playerId: string) => createHash("sha256").update(`purrnet-grant-player-v1\n${playerId}`).digest("base64url");
// Each erasure grant names the one player it was minted to delete.
const KEYS: Record<string, { projectId: string; keyType: KeyType; grantPlayer?: string | null }> = {
  erase_a: { projectId: "game-a", keyType: "erasure", grantPlayer: boundTo(ALICE) },
  erase_b: { projectId: "game-b", keyType: "erasure", grantPlayer: boundTo(ALICE) },
  support_a: { projectId: "game-a", keyType: "support", grantPlayer: boundTo(ALICE) },
  sk_a: { projectId: "game-a", keyType: "secret" },
  ak_a: { projectId: "game-a", keyType: "admin" },
  pk_pub_a: { projectId: "game-a", keyType: "public" },
};
const SERVER = `/api/server/players/${encodeURIComponent(ALICE)}`;
const ERASE = `/api/erasure/players/${encodeURIComponent(ALICE)}`;
const ENTITY = "ent_AAAAAAAAAAAAAAAAAAAAAA";

type DataStore = ReturnType<typeof createSqlitePlayerDataStore>;

function setup(
  options: {
    privacyElsewhere?: boolean;
    wrapData?: (store: DataStore) => DataStore;
    beforeResolve?: () => void;
    deleteAnswer?: () => boolean | { status: number; error: string; code?: string };
  } = {}
) {
  const db = openDatabase(":memory:");
  const deletedAccounts: (ResolveRequest & { playerId: string })[] = [];
  const identity: IdentityService = {
    describe: () => "test",
    async resolve({ apiKey, scope, sessionToken }): Promise<Resolved> {
      options.beforeResolve?.();
      const key = KEYS[apiKey] ?? { projectId: "none", keyType: "public" as const };
      const player = sessionToken === "alice-session" && key.keyType === "public" ? { playerId: ALICE, displayName: "Alice", provider: "steam" } : null;
      return {
        project: { projectId: key.projectId, scope, ownerId: `project:${key.projectId}:scope:${scope}`, publisherId: "acme" },
        keyType: key.keyType,
        player,
        grantPlayer: key.grantPlayer ?? null,
      };
    },
    async deleteAccount(request) {
      deletedAccounts.push(request);
      return options.deleteAnswer ? options.deleteAnswer() : true;
    },
  };
  const app = createApp({
    identity,
    data: (options.wrapData ?? ((store) => store))(createSqlitePlayerDataStore(db)),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    // Not in the stores' database (the app keeps its own log, `AppDeps.privacy`): a late write lands and is removed
    // afterwards (`removeLate`) instead of refused.
    privacy: options.privacyElsewhere ? undefined : createSqlitePrivacyLog(db),
    configLog: createSqliteConfigLog(db),
    stats: createSqliteStatsStore(db),
    tickets: createSqliteTicketStore(db),
    friends: createSqliteFriendStore(db),
    entities: createSqliteEntityStore(db),
    storage: { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} },
    limiter: createMemoryRateLimiter(),
  });
  return { app, deletedAccounts };
}

async function call(app: App, method: string, path: string, key: string, options: { body?: unknown; session?: string; scope?: string; raw?: string } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.31" });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
}

async function seed(app: App) {
  await call(app, "PUT", `${SERVER}/data/loadout`, "sk_a", { body: { value: { hat: "wizard" } } });
  await call(app, "PUT", `${SERVER}/data/private.ban`, "sk_a", { body: { value: { reason: "cheating" } } });
  await call(app, "PUT", `${SERVER}/files/slot1.sav`, "sk_a", { raw: "save bytes" });
  await call(app, "POST", `${SERVER}/stats`, "sk_a", { body: { updates: [{ name: "wins", value: 3 }] } });
  await call(app, "PUT", `${SERVER}/friends/${encodeURIComponent(BOB)}`, "sk_a");
  await call(app, "POST", `${SERVER}/entities/characters`, "sk_a", { body: { name: "Hero" } });
}

test("an erasure grant deletes everything the backend holds of the player, then the account, handing the grant back", async () => {
  const { app, deletedAccounts } = setup();
  await seed(app);
  const res = await call(app, "DELETE", ERASE, "erase_a");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { deleted: true, account: true, kept: 0, retained: {} });

  const left = await call(app, "GET", `${SERVER}/export`, "sk_a");
  assert.deepEqual([left.body.data, left.body.files, left.body.stats, left.body.friends, left.body.entities ?? []], [[], [], [], [], []]);
  // Bob's side names Alice no more either.
  const bob = await call(app, "GET", `/api/server/players/${encodeURIComponent(BOB)}/friends`, "sk_a");
  assert.deepEqual(bob.body.friends, []);

  // The website is asked to delete exactly that player's account, with the grant and no session.
  assert.equal(deletedAccounts.length, 1);
  assert.deepEqual([deletedAccounts[0].apiKey, deletedAccounts[0].sessionToken, deletedAccounts[0].playerId], ["erase_a", null, ALICE]);
});

test("the website refusing the account's deletion is passed on as its refusal, never as ours to send again", async () => {
  const refusal = { status: 403, error: "This grant was already used", code: "erasure_grant_used" };
  const { app } = setup({ deleteAnswer: () => refusal });
  await seed(app);
  const res = await call(app, "DELETE", ERASE, "erase_a");
  assert.deepEqual([res.status, res.body.code], [403, "erasure_grant_used"]);
  // An outage of the website stays ours, and can be sent again.
  const down = setup({ deleteAnswer: () => ({ status: 503, error: "Identity service unavailable" }) });
  const unavailable = await call(down.app, "DELETE", ERASE, "erase_a");
  assert.deepEqual([unavailable.status, unavailable.body.code], [503, "account_not_deleted"]);
});

test("an erasure grant keeps what the access policy retains, like the player's own deletion", async () => {
  const { app } = setup();
  const policy = {
    version: 1,
    data: { default: "write", rules: [{ match: "private.ban", player: "none", retain: "fraud_prevention" }, { match: "private.*", player: "none" }] },
    files: { default: "write", rules: [] },
  };
  assert.equal((await call(app, "PUT", "/api/admin/policy", "ak_a", { body: policy })).status, 200);
  await seed(app);
  const res = await call(app, "DELETE", ERASE, "erase_a");
  assert.deepEqual([res.status, res.body.kept, res.body.retained], [200, 1, { fraud_prevention: 1 }]);
  assert.equal((await call(app, "GET", `${SERVER}/data/private.ban`, "sk_a")).status, 200);
  assert.equal((await call(app, "GET", `${SERVER}/data/loadout`, "sk_a")).status, 404);
});

test("a server write that lands after the dashboard's deletion keeps a retained name, as the deletion itself did", async () => {
  // The game's anti-cheat writes the ban while the studio deletes the player on the dashboard. The deletion keeps
  // `private.ban` (retained); the late write of the same name must be kept the same way, not deleted outright.
  let hold: (() => void) | undefined;
  let reached: (() => void) | undefined;
  const atStore = new Promise<void>((resolve) => (reached = resolve));
  const { app } = setup({
    privacyElsewhere: true,
    wrapData: (store) => ({
      ...store,
      set: async (...args) => {
        if (args[2] === "private.ban" && hold === undefined) {
          await new Promise<void>((resolve) => {
            hold = resolve;
            reached?.();
          });
        }
        return store.set(...args);
      },
    }),
  });
  const policy = {
    version: 1,
    data: { default: "write", rules: [{ match: "private.ban", player: "none", retain: "fraud_prevention" }] },
    files: { default: "write", rules: [] },
  };
  assert.equal((await call(app, "PUT", "/api/admin/policy", "ak_a", { body: policy })).status, 200);
  const late = call(app, "PUT", `${SERVER}/data/private.ban`, "sk_a", { body: { value: { reason: "cheating" } } });
  await atStore;
  assert.equal((await call(app, "DELETE", ERASE, "erase_a")).status, 200);
  hold?.();
  await late;
  const ban = await call(app, "GET", `${SERVER}/data/private.ban`, "sk_a");
  assert.equal(ban.status, 200, "the retained name is kept");
  assert.equal(ban.body.visibility, "owner", "kept as the deletion keeps it: shown to no one");
});

test("a moment's identity outage never marks a returning player's live account as deleted", async () => {
  // Alice deleted her account once and is back under the same id. Each write asks the identity service again
  // whether her session is a live account's; while it cannot answer, the write is ours to refuse (503), and the
  // next one, once it answers, goes through. A 410 here, or a remembered "deleted", would lock her out for good.
  // Counts resolves within one request: the request's own sign-in is the first and answers; every later one fails.
  let resolves = 0;
  let outage = false;
  const { app } = setup({
    beforeResolve: () => {
      if (outage && ++resolves > 1) throw new Error("website unreachable");
    },
  });
  assert.equal((await call(app, "DELETE", "/api/player", "pk_pub_a", { session: "alice-session" })).status, 200);
  const write = () => call(app, "PUT", "/api/player/data/loadout", "pk_pub_a", { session: "alice-session", body: { value: 1 } });

  outage = true;
  const during = await write();
  assert.deepEqual([during.status, during.body.code], [503, "identity_unavailable"], JSON.stringify(during.body));
  outage = false;
  assert.equal((await write()).status, 200, "nothing about the outage was remembered");
});

// The website's account deletion is told which deletion asks
// (`deletionId`, the `account_deleted` record's id, growing with each deletion of the id), so a request delayed past
// its deletion's lease can be told from a newer deletion's. The website of 2026-12-10 ignores the field.
test("the website is asked to delete the account with the id of the deletion that asks, a newer one with a newer id", async () => {
  const { app, deletedAccounts } = setup();
  await seed(app);
  assert.equal((await call(app, "DELETE", ERASE, "erase_a")).status, 200);
  await seed(app);
  assert.equal((await call(app, "DELETE", ERASE, "erase_a")).status, 200);
  const log = await call(app, "GET", "/api/admin/privacy-log", "ak_a");
  const ids = log.body.records.map((r: any) => r.id).reverse();
  assert.equal(ids.length, 2);
  assert.deepEqual(deletedAccounts.map((d) => (d as { deletionId?: unknown }).deletionId), ids);
  assert.ok(ids.every((id: unknown) => typeof id === "string" && /^\d+$/.test(id)));
});

// With the start, the website can tell the account this deletion is about from one signed up under the same id since.
test("the website is told when the deletion that asks began, as its record says", async () => {
  const { app, deletedAccounts } = setup();
  await seed(app);
  assert.equal((await call(app, "DELETE", ERASE, "erase_a")).status, 200);
  const log = await call(app, "GET", "/api/admin/privacy-log", "ak_a");
  const startedAt = (deletedAccounts[0] as { startedAt?: unknown }).startedAt;
  assert.equal(typeof startedAt, "string");
  assert.equal(startedAt, log.body.records[0].at);
});

test("an erasure grant's deletion is in the privacy log as the dashboard's", async () => {
  const { app } = setup();
  await seed(app);
  await call(app, "DELETE", ERASE, "erase_a");
  const log = await call(app, "GET", "/api/admin/privacy-log", "ak_a");
  assert.deepEqual(log.body.records.map((r: any) => [r.action, r.actor]), [["account_deleted", "dashboard"]]);
});

test("an erasure grant reaches only its own project: another project's player of the same id is untouched", async () => {
  const { app, deletedAccounts } = setup();
  await seed(app);
  const res = await call(app, "DELETE", ERASE, "erase_b");
  assert.equal(res.status, 200);
  assert.equal((await call(app, "GET", `${SERVER}/data/loadout`, "sk_a")).status, 200);
  assert.deepEqual(deletedAccounts.map((d) => d.apiKey), ["erase_b"]);
});

test("an erasure grant minted for one player deletes no other player", async () => {
  const { app, deletedAccounts } = setup();
  await seed(app);
  await call(app, "PUT", `/api/server/players/${encodeURIComponent(BOB)}/data/loadout`, "sk_a", { body: { value: { hat: "crown" } } });
  const res = await call(app, "DELETE", `/api/erasure/players/${encodeURIComponent(BOB)}`, "erase_a");
  assert.deepEqual([res.status, res.body.code], [403, "grant_other_player"]);
  // Neither Bob's data nor his account, and Alice's is untouched too.
  assert.equal((await call(app, "GET", `/api/server/players/${encodeURIComponent(BOB)}/data/loadout`, "sk_a")).status, 200);
  assert.equal((await call(app, "GET", `${SERVER}/data/loadout`, "sk_a")).status, 200);
  assert.deepEqual(deletedAccounts, []);
});

test("the erasure route takes the erasure grant and nothing else", async () => {
  const { app, deletedAccounts } = setup();
  await seed(app);
  for (const key of ["sk_a", "ak_a", "pk_pub_a", "support_a", "nope"]) {
    const res = await call(app, "DELETE", ERASE, key, { session: key === "pk_pub_a" ? "alice-session" : undefined });
    assert.deepEqual([res.status, res.body.code], [403, "erasure_grant_required"], key);
  }
  assert.equal((await call(app, "GET", `${SERVER}/data/loadout`, "sk_a")).status, 200);
  assert.deepEqual(deletedAccounts, []);
});

test("the erasure route only deletes, and only a well-formed player id", async () => {
  const { app } = setup();
  await seed(app);
  for (const method of ["GET", "PUT", "POST", "PATCH"]) {
    assert.equal((await call(app, method, ERASE, "erase_a", { body: method === "GET" ? undefined : {} })).status, 405, method);
  }
  for (const path of ["/api/erasure/players/not-an-id", "/api/erasure/players/" + encodeURIComponent("steam:") ]) {
    const res = await call(app, "DELETE", path, "erase_a");
    assert.deepEqual([res.status, res.body.code], [400, "invalid_player_id"], path);
  }
  for (const path of [`${ERASE}/data`, `${ERASE}/export`, "/api/erasure/players", "/api/erasure"]) {
    assert.equal((await call(app, "DELETE", path, "erase_a")).status, 404, path);
  }
  assert.equal((await call(app, "GET", `${SERVER}/data/loadout`, "sk_a")).status, 200);
});

test("an erasure grant is refused everywhere else: player, server, admin, support routes and sign-in", async () => {
  const { app } = setup();
  await seed(app);
  const refusals: [string, string, string][] = [
    ["GET", "/api/player/data", "public_key_required"],
    ["DELETE", "/api/player", "public_key_required"],
    ["POST", "/api/lobby/auth", "public_key_required"],
    ["GET", "/api/player/friends", "public_key_required"],
    ["GET", "/api/player/entities", "public_key_required"],
    ["GET", "/api/leaderboards/wins", "public_key_required"],
    ["GET", "/api/player/stats", "public_key_required"],
    ["POST", "/api/player/stats", "public_key_required"],
    ["GET", "/api/catalog", "public_key_required"],
    ["GET", "/api/player/inventory", "public_key_required"],
    ["POST", "/api/player/inventory", "public_key_required"],
    ["GET", `/api/player/entities/characters/${ENTITY}/inventory`, "public_key_required"],
    ["POST", `/api/player/entities/characters/${ENTITY}/inventory`, "public_key_required"],
    ["GET", "/api/player/inventory/history", "public_key_required"],
    ["GET", `/api/player/entities/characters/${ENTITY}/inventory/history`, "public_key_required"],
    ["GET", `${SERVER}/data`, "secret_key_required"],
    ["DELETE", SERVER, "secret_key_required"],
    ["GET", `${SERVER}/export`, "secret_key_required"],
    ["GET", `${SERVER}/ban`, "secret_key_required"],
    ["PUT", `${SERVER}/ban`, "secret_key_required"],
    ["DELETE", `${SERVER}/ban`, "secret_key_required"],
    ["GET", `${SERVER}/stats`, "secret_key_required"],
    ["POST", `${SERVER}/stats`, "secret_key_required"],
    ["GET", `${SERVER}/inventory`, "secret_key_required"],
    ["POST", `${SERVER}/inventory`, "secret_key_required"],
    ["GET", `${SERVER}/entities/characters/${ENTITY}/inventory`, "secret_key_required"],
    ["POST", `${SERVER}/entities/characters/${ENTITY}/inventory`, "secret_key_required"],
    ["GET", `${SERVER}/inventory/history`, "secret_key_required"],
    ["GET", `${SERVER}/entities/characters/${ENTITY}/inventory/history`, "secret_key_required"],
    ["GET", "/api/admin/policy", "admin_key_required"],
    ["GET", "/api/admin/privacy-log", "admin_key_required"],
    ["GET", "/api/admin/stats", "admin_key_required"],
    ["PUT", "/api/admin/stats", "admin_key_required"],
    ["DELETE", "/api/admin/stats", "admin_key_required"],
    ["POST", "/api/admin/stats/check", "admin_key_required"],
    ["GET", "/api/admin/items", "admin_key_required"],
    ["PUT", "/api/admin/items", "admin_key_required"],
    ["DELETE", "/api/admin/items", "admin_key_required"],
    ["POST", "/api/admin/items/check", "admin_key_required"],
    ["GET", "/api/admin/seasons", "admin_key_required"],
    ["PUT", "/api/admin/seasons", "admin_key_required"],
    ["DELETE", "/api/admin/seasons", "admin_key_required"],
    ["POST", "/api/admin/seasons/check", "admin_key_required"],
    ["GET", "/api/seasons", "public_key_required"],
    ["GET", "/api/player/passes", "public_key_required"],
    ["POST", "/api/player/passes/s1/claim", "public_key_required"],
    ["GET", `/api/player/entities/characters/${ENTITY}/passes`, "public_key_required"],
    ["GET", `${SERVER}/passes`, "secret_key_required"],
    ["POST", `${SERVER}/passes/s1/claim`, "secret_key_required"],
    ["POST", `${SERVER}/entities/characters/${ENTITY}/passes/s1/claim`, "secret_key_required"],
    ["GET", "/api/player/trades", "public_key_required"],
    ["POST", "/api/player/trades", "public_key_required"],
    ["POST", "/api/player/trades/trd_AAAAAAAAAAAAAAAAAAAAAA/accept", "public_key_required"],
    ["DELETE", "/api/player/trades/trd_AAAAAAAAAAAAAAAAAAAAAA", "public_key_required"],
    ["GET", "/api/server/trades/trd_AAAAAAAAAAAAAAAAAAAAAA", "secret_key_required"],
    ["POST", "/api/server/trades/trd_AAAAAAAAAAAAAAAAAAAAAA/approve", "secret_key_required"],
    ["POST", "/api/server/trades/trd_AAAAAAAAAAAAAAAAAAAAAA/reject", "secret_key_required"],
    ["GET", `/api/support/players/${encodeURIComponent(ALICE)}/data`, "support_grant_required"],
    ["GET", "/api/support/leaderboards/wins", "support_grant_required"],
  ];
  for (const [method, path, code] of refusals) {
    const res = await call(app, method, path, "erase_a", { body: method === "POST" || method === "PUT" ? {} : undefined });
    assert.deepEqual([res.status, res.body?.code], [403, code], `${method} ${path}`);
  }
  assert.equal((await call(app, "GET", `${SERVER}/data/loadout`, "sk_a")).status, 200);
});

test("the website's answer 'erasure' is an erasure grant that speaks for no player; nothing else is", async () => {
  // A word the code does not know is an answer it cannot use (503), never a lesser key.
  for (const [keyType, expected] of [["erasure", "erasure"], ["ERASURE", 503], ["erasure ", 503], [["erasure"], 503]] as const) {
    const identity = createWebsiteIdentity({
      websiteUrl: "https://website.test",
      sharedSecret: "s".repeat(40),
      fetch: async () =>
        Response.json({
          projectId: "game-a",
          scope: "production",
          ownerId: "project:game-a:scope:production",
          keyType,
          player: { playerId: ALICE, displayName: "Alice", provider: "steam" },
          grantPlayer: boundTo(ALICE),
        }),
    });
    const resolved = await identity.resolve({ apiKey: "ake_x", scope: "production", sessionToken: "alice-session" });
    if (expected === 503) {
      assert.ok("status" in resolved && resolved.status === 503, JSON.stringify(keyType));
      continue;
    }
    assert.ok(!("status" in resolved), JSON.stringify(resolved));
    if ("status" in resolved) continue;
    assert.equal(resolved.keyType, expected, JSON.stringify(keyType));
    if (expected === "erasure") assert.equal(resolved.player, null);
  }
});

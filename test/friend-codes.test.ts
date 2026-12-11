import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App, type Limits } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqliteConfigLog,
  createSqliteFriendStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePrivacyLog,
  createSqliteStatsStore,
  createSqliteTicketStore,
} from "../src/local/stores.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import type { FriendStore, ObjectStorage } from "../src/ports.ts";

// Friend codes: how two players find each other without either learning anything the other did not hand over.
// PlayFab and brainCloud find a player by exact name or email, which tells anyone who asks whether that name or
// email has an account. Here a player gives their code to whoever they want to be found by (in a chat, on stream),
// and the code says nothing to anyone else: it is random, and only the exact code finds its holder.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OTHER_PUBLIC = "pk_pub_other";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };
const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/;

function setup(limits: Partial<Limits> = {}, friends: (store: FriendStore) => FriendStore = (store) => store): App {
  const db = openDatabase(":memory:");
  return createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"], [OTHER_PUBLIC, "p2"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    privacy: createSqlitePrivacyLog(db),
    configLog: createSqliteConfigLog(db),
    stats: createSqliteStatsStore(db),
    tickets: createSqliteTicketStore(db),
    friends: friends(createSqliteFriendStore(db)),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...limits },
  });
}

type Options = { key?: string; session?: string; scope?: string; body?: unknown };

async function call(app: App, method: string, path: string, options: Options = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.9" });
  return { status: response.status, body: (await response.json()) as any };
}

async function signIn(app: App, deviceId: string, options: { key?: string; displayName?: string } = {}) {
  const credentials = options.displayName ? { deviceId, displayName: options.displayName } : { deviceId };
  const res = await call(app, "POST", "/api/lobby/auth", { key: options.key, body: { provider: "system-uuid", credentials } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { session: res.body.sessionToken as string, id: res.body.playerId as string };
}

type Player = { session: string; id: string };
const as = (app: App, player: Player, method: string, path: string, options: Options = {}) => call(app, method, path, { session: player.session, ...options });
const codeOf = async (app: App, player: Player) => (await as(app, player, "GET", "/api/player/friend-code")).body.code as string;
const find = (app: App, player: Player, code: string) => as(app, player, "GET", `/api/player/friend-codes/${encodeURIComponent(code)}`);

test("a player's friend code is made when first asked for, stays the same, and finds them", async () => {
  const app = setup();
  const alice = await signIn(app, "alice", { displayName: "Alice" });
  const bob = await signIn(app, "bob");
  const first = await as(app, alice, "GET", "/api/player/friend-code");
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body), ["code"]);
  assert.match(first.body.code, CODE_RE);
  assert.equal(await codeOf(app, alice), first.body.code);

  const found = await find(app, bob, first.body.code);
  assert.deepEqual([found.status, found.body], [200, { playerId: alice.id, displayName: "Alice" }]);
  // Then the friend routes as ever: the code only says who.
  assert.equal((await as(app, bob, "PUT", `/api/player/friends/${found.body.playerId}`)).body.friend.state, "outgoing");
});

test("two first asks at once make one code, and both are answered the code that is stored", async () => {
  // Both requests read "no code yet" before either writes: the race the store's claim settles.
  let release: () => void = () => {};
  const bothRead = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  const app = setup({}, (store) => ({
    ...store,
    code: async (ownerId, playerId) => {
      const held = await store.code(ownerId, playerId);
      if (++reads === 2) release();
      if (reads <= 2) await bothRead;
      return held;
    },
  }));
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const [one, two] = await Promise.all([as(app, alice, "GET", "/api/player/friend-code"), as(app, alice, "GET", "/api/player/friend-code")]);
  assert.deepEqual([one.status, two.status], [200, 200]);
  assert.match(one.body.code, CODE_RE);
  assert.equal(two.body.code, one.body.code, "both callers get the same code");
  assert.equal(await codeOf(app, alice), one.body.code, "and it is the one stored");
  assert.equal((await find(app, bob, one.body.code)).body.playerId, alice.id);
});

test("a code is read the way people type it: any case, with or without the dash, O for 0 and I or L for 1", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const code = await codeOf(app, alice);
  const typed = [code.toLowerCase(), code.replace("-", ""), ` ${code} `.trim(), code.replace(/0/g, "O").replace(/1/g, "I"), code.replace(/1/g, "l")];
  for (const t of typed) assert.equal((await find(app, bob, t)).body.playerId, alice.id, t);
});

test("a code nobody holds, and anything that is not a code, finds nobody and says nothing more", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const code = await codeOf(app, alice);
  const other = code.slice(0, 10) + (code[10] === "0" ? "1" : "0");
  const missing = await find(app, bob, other);
  assert.deepEqual([missing.status, missing.body.code], [404, "not_found"]);
  for (const bad of ["ABCDE", "ABCDE-FGHJKX", "ABCDE-FGHJU", "AB*DE-FGHJK", "x".repeat(40)]) {
    const res = await find(app, bob, bad);
    assert.deepEqual([res.status, res.body.code], [400, "invalid_friend_code"], bad);
  }
});

test("resetting gives a new code; the old one finds nobody", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const old = await codeOf(app, alice);
  const reset = await as(app, alice, "POST", "/api/player/friend-code/reset");
  assert.equal(reset.status, 200);
  assert.match(reset.body.code, CODE_RE);
  assert.notEqual(reset.body.code, old);
  assert.equal(await codeOf(app, alice), reset.body.code);
  assert.equal((await find(app, bob, old)).status, 404);
  assert.equal((await find(app, bob, reset.body.code)).body.playerId, alice.id);
});

test("a code finds only within its own project and scope", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const code = await codeOf(app, alice);
  const stranger = await signIn(app, "stranger", { key: OTHER_PUBLIC });
  assert.equal((await as(app, stranger, "GET", `/api/player/friend-codes/${code}`, { key: OTHER_PUBLIC })).status, 404);
  const signedIn = await call(app, "POST", "/api/lobby/auth", { scope: "editor", body: { provider: "system-uuid", credentials: { deviceId: "carol" } } });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  const inEditor = await call(app, "GET", `/api/player/friend-codes/${code}`, { session: signedIn.body.sessionToken, scope: "editor" });
  assert.equal(inEditor.status, 404, JSON.stringify(inEditor.body));
});

test("looking codes up has a budget of its own, so codes cannot be guessed at speed", async () => {
  const app = setup({ friendCodeLookupsPerMinute: 3 });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const code = await codeOf(app, alice);
  for (let i = 0; i < 3; i++) assert.equal((await find(app, bob, code)).status, 200);
  const over = await find(app, bob, code);
  assert.deepEqual([over.status, over.body.code], [429, "rate_limited"]);
});

test("a deleted account's code goes with it; the same id signing in again gets a new one", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const code = await codeOf(app, alice);
  assert.equal((await as(app, alice, "DELETE", "/api/player")).status, 200);
  assert.equal((await find(app, bob, code)).status, 404);
  const again = await signIn(app, "alice");
  assert.equal(again.id, alice.id);
  assert.notEqual(await codeOf(app, again), code);
});

test("the code is in the player's export", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const code = await codeOf(app, alice);
  assert.equal((await as(app, alice, "GET", "/api/player/export")).body.friendCode, code);
  const bob = await signIn(app, "bob");
  assert.equal((await as(app, bob, "GET", "/api/player/export")).body.friendCode, null);
});

test("the project's friends access holds: closed to players, only the server reads, resets and looks codes up", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const code = await codeOf(app, alice);
  assert.equal((await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: { ...DEFAULT_POLICY, friends: { mode: "mutual", player: "none" } } })).status, 200);
  for (const [method, path] of [["GET", "/api/player/friend-code"], ["POST", "/api/player/friend-code/reset"], ["GET", `/api/player/friend-codes/${code}`]] as const) {
    const res = await as(app, bob, method, path);
    assert.deepEqual([res.status, res.body.code], [403, "server_only"], `${method} ${path}`);
  }
  const server = `/api/server/players/${encodeURIComponent(alice.id)}`;
  assert.equal((await call(app, "GET", `${server}/friend-code`, { key: SECRET })).body.code, code);
  const found = await call(app, "GET", `/api/server/friend-codes/${code}`, { key: SECRET });
  assert.equal(found.body.playerId, alice.id);
  const reset = await call(app, "POST", `${server}/friend-code/reset`, { key: SECRET });
  assert.notEqual(reset.body.code, code);
});

test("friend code routes take the right key, the right methods, and no body or query", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const code = await codeOf(app, alice);
  assert.equal((await call(app, "GET", "/api/player/friend-code", { key: SECRET, session: alice.session })).body.code, "public_key_required");
  assert.equal((await call(app, "GET", `/api/server/friend-codes/${code}`)).body.code, "secret_key_required");
  assert.equal((await call(app, "GET", `/api/server/friend-codes/${code}`, { key: ADMIN })).body.code, "secret_key_required");
  assert.equal((await as(app, alice, "PUT", "/api/player/friend-code")).status, 405);
  assert.equal((await as(app, alice, "GET", "/api/player/friend-code/reset")).status, 405);
  assert.equal((await as(app, alice, "POST", `/api/player/friend-codes/${code}`)).status, 405);
  assert.equal((await as(app, alice, "POST", "/api/player/friend-code/reset", { body: { code: "AAAAA-AAAAA" } })).body.code, "unknown_field");
  assert.equal((await as(app, alice, "GET", "/api/player/friend-code?x=1")).body.code, "unknown_parameter");
  assert.equal((await as(app, alice, "GET", "/api/player/friend-codes")).status, 404);
});

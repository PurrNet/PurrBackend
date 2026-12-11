import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App, type Limits } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createMemoryFriendStore,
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

// Friends: two players agree (a request, then an answer), and either can end it. A block ends everything between
// the two and is never revealed to the one blocked. Everything is within one project and scope, and an account's
// deletion removes every row on both sides.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OTHER_PUBLIC = "pk_pub_other";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

/** The stores as a deployment wires them: one database, the privacy log in it, so every write is fenced in its own step. */
function setup(limits: Partial<Limits> = {}) {
  return setupWithDb(limits).app;
}

/** `setup`, with the database, for tests that stage what only a deletion in progress leaves behind. */
function setupWithDb(limits: Partial<Limits> = {}) {
  const db = openDatabase(":memory:");
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"], [OTHER_PUBLIC, "p2"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    privacy: createSqlitePrivacyLog(db),
    configLog: createSqliteConfigLog(db),
    stats: createSqliteStatsStore(db),
    tickets: createSqliteTicketStore(db),
    friends: createSqliteFriendStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...limits },
  });
  return { app, db };
}

type Options = { key?: string; session?: string; scope?: string; body?: unknown };

async function call(app: App, method: string, path: string, options: Options = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.8" });
  return { status: response.status, body: (await response.json()) as any };
}

async function signIn(app: App, deviceId: string, options: { key?: string; scope?: string; displayName?: string } = {}) {
  const { displayName, ...where } = options;
  const credentials = displayName ? { deviceId, displayName } : { deviceId };
  const res = await call(app, "POST", "/api/lobby/auth", { ...where, body: { provider: "system-uuid", credentials } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { session: res.body.sessionToken as string, id: res.body.playerId as string };
}

type Player = { session: string; id: string };
const as = (app: App, player: Player, method: string, path: string, options: Options = {}) =>
  call(app, method, path, { session: player.session, ...options });
/** A player's own lists, as `other:state`. */
async function lists(app: App, player: Player, options: Options = {}) {
  const friends = await as(app, player, "GET", "/api/player/friends", options);
  const blocked = await as(app, player, "GET", "/api/player/blocked", options);
  assert.equal(friends.status, 200, JSON.stringify(friends.body));
  return [...friends.body.friends, ...blocked.body.blocked].map((e: { playerId: string; state: string }) => `${e.playerId}:${e.state}`);
}

test("a request waits for the other's answer; accepting makes both friends; either one ends it for both", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");

  const asked = await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  assert.equal(asked.status, 200);
  assert.deepEqual(Object.keys(asked.body.friend).sort(), ["displayName", "playerId", "since", "state"]);
  assert.deepEqual([asked.body.friend.playerId, asked.body.friend.state], [bob.id, "outgoing"]);
  assert.deepEqual(await lists(app, alice), [`${bob.id}:outgoing`]);
  assert.deepEqual(await lists(app, bob), [`${alice.id}:incoming`]);

  const accepted = await as(app, bob, "POST", `/api/player/friends/${alice.id}/accept`);
  assert.deepEqual([accepted.status, accepted.body.friend.state], [200, "friends"]);
  assert.deepEqual(await lists(app, alice), [`${bob.id}:friends`]);
  assert.deepEqual(await lists(app, bob), [`${alice.id}:friends`]);

  const ended = await as(app, bob, "DELETE", `/api/player/friends/${alice.id}`);
  assert.deepEqual([ended.status, ended.body], [200, { removed: true }]);
  assert.deepEqual(await lists(app, alice), []);
  assert.deepEqual(await lists(app, bob), []);
});

test("asking someone who already asked you is accepting; accepting what nobody asked is not_found", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const none = await as(app, alice, "POST", `/api/player/friends/${bob.id}/accept`);
  assert.deepEqual([none.status, none.body.code], [404, "not_found"]);
  await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  const back = await as(app, bob, "PUT", `/api/player/friends/${alice.id}`);
  assert.deepEqual([back.status, back.body.friend.state], [200, "friends"]);
  assert.deepEqual(await lists(app, alice), [`${bob.id}:friends`]);
});

test("a block ends everything, and the one blocked gets the same answers as from anyone else", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const carol = await signIn(app, "carol");
  await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  await as(app, bob, "PUT", `/api/player/friends/${alice.id}`);

  const blocked = await as(app, alice, "PUT", `/api/player/blocked/${bob.id}`);
  assert.deepEqual([blocked.status, blocked.body.friend.state], [200, "blocked"]);
  assert.deepEqual(await lists(app, alice), [`${bob.id}:blocked`]);
  assert.deepEqual(await lists(app, bob), [], "the friendship is gone on bob's side, and nothing says why");

  // Bob asks alice (who blocked him) and carol (who did not): the same answer, field for field.
  const toAlice = await as(app, bob, "PUT", `/api/player/friends/${alice.id}`);
  const toCarol = await as(app, bob, "PUT", `/api/player/friends/${carol.id}`);
  assert.deepEqual([toAlice.status, toAlice.body.friend.state], [toCarol.status, toCarol.body.friend.state]);
  assert.deepEqual(Object.keys(toAlice.body.friend).sort(), Object.keys(toCarol.body.friend).sort());
  assert.deepEqual(await lists(app, alice), [`${bob.id}:blocked`], "his request never reaches alice");

  // Alice is told about her own block.
  const fromAlice = await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  assert.deepEqual([fromAlice.status, fromAlice.body.code], [409, "blocked"]);
  // Removing ends his unseen request, never her block.
  await as(app, alice, "DELETE", `/api/player/friends/${bob.id}`);
  assert.deepEqual(await lists(app, alice), [`${bob.id}:blocked`], "unfriending never lifts a block");
  assert.deepEqual(await lists(app, bob), [`${carol.id}:outgoing`], "his request to alice went; his request to carol did not");
  assert.deepEqual((await as(app, bob, "DELETE", `/api/player/blocked/${alice.id}`)).body, { removed: false }, "only alice lifts it");
  assert.deepEqual((await as(app, alice, "DELETE", `/api/player/blocked/${bob.id}`)).body, { removed: true });
  assert.deepEqual(await lists(app, alice), []);
});

test("the other player is only ever one of the same project and scope", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const bobEditor = await signIn(app, "bob", { scope: "editor" });
  const bobOther = await signIn(app, "bob", { key: OTHER_PUBLIC });
  assert.equal(bobEditor.id, bob.id, "the same player id in another scope");
  await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  await as(app, alice, "PUT", `/api/player/blocked/system-uuid:carol`);
  assert.deepEqual(await lists(app, bob), [`${alice.id}:incoming`]);
  assert.deepEqual(await lists(app, bobEditor, { scope: "editor" }), []);
  assert.deepEqual(await lists(app, bobOther, { key: OTHER_PUBLIC }), []);
  // Accepting from another scope or project finds nothing to accept.
  const fromEditor = await as(app, bobEditor, "POST", `/api/player/friends/${alice.id}/accept`, { scope: "editor" });
  assert.deepEqual([fromEditor.status, fromEditor.body.code], [404, "not_found"]);
  const fromOther = await as(app, bobOther, "POST", `/api/player/friends/${alice.id}/accept`, { key: OTHER_PUBLIC });
  assert.deepEqual([fromOther.status, fromOther.body.code], [404, "not_found"]);
  assert.deepEqual(await lists(app, alice), [`${bob.id}:outgoing`, "system-uuid:carol:blocked"]);
});

test("malformed or pointless friend requests are refused before anything is written", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const refusals: [string, string, unknown, number, string][] = [
    ["PUT", `/api/player/friends/${alice.id}`, undefined, 400, "cannot_friend_self"],
    ["PUT", `/api/player/blocked/${alice.id}`, undefined, 400, "cannot_friend_self"],
    ["PUT", "/api/player/friends/not-an-id", undefined, 400, "invalid_player_id"],
    ["PUT", `/api/player/friends/system-uuid:${"x".repeat(200)}`, undefined, 400, "invalid_player_id"],
    ["PUT", "/api/player/friends/system-uuid:bob", { note: "hi" }, 400, "unknown_field"],
    ["PUT", "/api/player/friends/system-uuid:bob", [], 400, "invalid_body"],
    ["POST", "/api/player/friends/system-uuid:bob", undefined, 405, "method_not_allowed"],
    ["GET", "/api/player/friends/system-uuid:bob", undefined, 405, "method_not_allowed"],
    ["POST", "/api/player/blocked/system-uuid:bob/accept", undefined, 404, "no_such_route"],
    ["POST", "/api/player/friends/system-uuid:bob/follow", undefined, 404, "no_such_route"],
    ["PUT", "/api/player/friends", undefined, 405, "method_not_allowed"],
  ];
  for (const [method, path, body, status, code] of refusals) {
    const res = await as(app, alice, method, path, { body });
    assert.deepEqual([res.status, res.body.code], [status, code], `${method} ${path}`);
  }
  assert.deepEqual(await lists(app, alice), []);
});

test("limits: friends plus requests sent, requests waiting for one player, and blocks", async () => {
  const app = setup({ maxFriendsPerPlayer: 1, maxFriendRequestsPerPlayer: 1, maxBlockedPerPlayer: 1 });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const carol = await signIn(app, "carol");
  await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  const second = await as(app, alice, "PUT", `/api/player/friends/${carol.id}`);
  assert.deepEqual([second.status, second.body.code, second.body.limit], [403, "friend_limit", 1]);
  // Bob's requests are full: carol's waits on her side, answered as any request, until she asks again (next tests).
  const waiting = await as(app, carol, "PUT", `/api/player/friends/${bob.id}`);
  assert.deepEqual([waiting.status, waiting.body.friend.state], [200, "outgoing"]);
  assert.deepEqual(await lists(app, bob), [`${alice.id}:incoming`]);
  await as(app, carol, "DELETE", `/api/player/friends/${bob.id}`);
  await as(app, carol, "PUT", `/api/player/blocked/system-uuid:x1`);
  const blocks = await as(app, carol, "PUT", `/api/player/blocked/system-uuid:x2`);
  assert.deepEqual([blocks.status, blocks.body.code, blocks.body.limit], [403, "blocked_limit", 1]);
});

test("deleting an account removes every friend row naming it on both sides; the export has the player's own side", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const carol = await signIn(app, "carol");
  const dave = await signIn(app, "dave");
  await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  await as(app, bob, "POST", `/api/player/friends/${alice.id}/accept`);
  await as(app, carol, "PUT", `/api/player/friends/${alice.id}`);
  await as(app, dave, "PUT", `/api/player/blocked/${alice.id}`);
  await as(app, alice, "PUT", `/api/player/blocked/system-uuid:eve`);

  const exported = await as(app, alice, "GET", "/api/player/export");
  assert.deepEqual(
    exported.body.friends.map((e: { playerId: string; state: string }) => `${e.playerId}:${e.state}`).sort(),
    [`${bob.id}:friends`, `${carol.id}:incoming`, "system-uuid:eve:blocked"].sort(),
    "her own side; dave's block of her is dave's"
  );

  assert.equal((await as(app, alice, "DELETE", "/api/player")).status, 200);
  assert.deepEqual(await lists(app, bob), []);
  assert.deepEqual(await lists(app, carol), []);
  assert.deepEqual(await lists(app, dave), [], "no row names a deleted account; dave's block is kept by subject only (next test)");

  // A new account under the same id starts with nothing.
  const again = await signIn(app, "alice");
  assert.equal(again.id, alice.id);
  assert.deepEqual(await lists(app, again), []);
});

test("deleting an account and signing in again under the same id never lifts a block", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const mallory = await signIn(app, "mallory");
  const eve = await signIn(app, "eve");
  await as(app, alice, "PUT", `/api/player/blocked/${mallory.id}`);
  await as(app, alice, "PUT", `/api/player/blocked/${eve.id}`);

  assert.equal((await as(app, mallory, "DELETE", "/api/player")).status, 200);
  assert.equal((await as(app, eve, "DELETE", "/api/player")).status, 200);
  assert.deepEqual(await lists(app, alice), [], "no row names a deleted account");
  assert.equal((await as(app, alice, "GET", "/api/player/export")).body.keptBlocks, 2, "her blocks are kept, as hers, without their ids");

  // Mallory comes back under the same id and asks: the same answer as anyone gets, and nothing reaches alice.
  const back = await signIn(app, "mallory");
  assert.equal(back.id, mallory.id);
  const asked = await as(app, back, "PUT", `/api/player/friends/${alice.id}`);
  assert.deepEqual([asked.status, asked.body.friend.state], [200, "outgoing"]);
  assert.deepEqual(await lists(app, alice), [`${mallory.id}:blocked`], "her block is back on her list, where she can lift it");
  assert.equal((await as(app, alice, "GET", "/api/player/export")).body.keptBlocks, 1);

  // Alice lifts the block she can no longer see (eve's account is gone): unblocking by the id still works.
  assert.deepEqual((await as(app, alice, "DELETE", `/api/player/blocked/${eve.id}`)).body, { removed: true });
  assert.equal((await as(app, alice, "GET", "/api/player/export")).body.keptBlocks, 0);
  const eveBack = await signIn(app, "eve");
  await as(app, eveBack, "PUT", `/api/player/friends/${alice.id}`);
  assert.deepEqual((await lists(app, alice)).sort(), [`${eve.id}:incoming`, `${mallory.id}:blocked`].sort(), "unblocked: eve's request reaches her");

  // Alice's own deletion takes her kept blocks with her.
  await as(app, alice, "PUT", `/api/player/blocked/system-uuid:x`);
  await as(app, alice, "DELETE", "/api/player");
  const aliceBack = await signIn(app, "alice");
  assert.equal((await as(app, aliceBack, "GET", "/api/player/export")).body.keptBlocks, 0);
  assert.deepEqual(await lists(app, aliceBack), []);
});

test("a game server manages one player's friends with the secret key, through the same handler; keys are not interchangeable", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const server = `/api/server/players/${alice.id}`;
  const asked = await call(app, "PUT", `${server}/friends/${bob.id}`, { key: SECRET });
  assert.deepEqual([asked.status, asked.body.friend.state], [200, "outgoing"]);
  const accepted = await call(app, "POST", `/api/server/players/${bob.id}/friends/${alice.id}/accept`, { key: SECRET });
  assert.deepEqual([accepted.status, accepted.body.friend.state], [200, "friends"]);
  const listed = await call(app, "GET", `${server}/friends`, { key: SECRET });
  assert.deepEqual(listed.body.friends.map((e: { state: string }) => e.state), ["friends"]);
  assert.deepEqual(await lists(app, alice), [`${bob.id}:friends`], "the player sees what the server did");

  const publicOnServer = await call(app, "GET", `${server}/friends`, { key: PUBLIC, session: alice.session });
  assert.deepEqual([publicOnServer.status, publicOnServer.body.code], [403, "secret_key_required"]);
  const secretOnPlayer = await call(app, "GET", "/api/player/friends", { key: SECRET, session: alice.session });
  assert.deepEqual([secretOnPlayer.status, secretOnPlayer.body.code], [403, "public_key_required"]);
  const badId = await call(app, "GET", "/api/server/players/nobody/friends", { key: SECRET });
  assert.deepEqual([badId.status, badId.body.code], [400, "invalid_player_id"]);
});

test("a request that lands after the other player's deletion keeps nothing on their side, and is answered as for any id", async () => {
  // In memory, with no privacy log in the stores' database: the write is not fenced in its own step, so it lands,
  // and the request must find out after and remove what it wrote (`writtenAfterDeletion`).
  const inner = createMemoryFriendStore();
  let release: () => void = () => {};
  let held: Promise<void> | null = null;
  let entered: () => void = () => {};
  const inWrite = new Promise<void>((resolve) => (entered = resolve));
  const friends: FriendStore = {
    ...inner,
    write: async (...args) => {
      if (held) {
        entered();
        await held;
      }
      return inner.write(...args);
    },
  };
  const app = createApp({
    identity: createLocalIdentity({ db: openDatabase(":memory:"), projects: new Map([[PUBLIC, "p1"]]) }),
    data: createSqlitePlayerDataStore(openDatabase(":memory:")),
    files: createSqlitePlayerFileIndex(openDatabase(":memory:")),
    friends,
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
  });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");

  held = new Promise<void>((resolve) => (release = resolve));
  const asking = as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  await inWrite;
  assert.equal((await as(app, bob, "DELETE", "/api/player")).status, 200);
  held = null;
  release();

  // Whether bob's account went while she asked is not hers to learn: the same answer as a request to any id. Her
  // own row stays, as one about an id nobody holds; nothing it wrote on bob's side does.
  const answer = await asking;
  assert.deepEqual([answer.status, answer.body.friend?.state], [200, "outgoing"], JSON.stringify(answer.body));
  assert.deepEqual(await lists(app, alice), [`${bob.id}:outgoing`]);
  const bobBack = await signIn(app, "bob");
  assert.deepEqual(await lists(app, bobBack), [], "the new account under bob's id inherits nothing written for the old one");
  assert.equal((await as(app, alice, "GET", "/api/player")).status, 200);
});

test("a friend write naming a player whose deletion is running is answered as for any id, and is about the id", async () => {
  const { app, db } = setupWithDb();
  await friendsSection(app, { mode: "both", player: "write" });
  const alice = await signIn(app, "alice");
  const victim = await signIn(app, "victim");
  assert.equal((await call(app, "DELETE", `/api/server/players/${victim.id}`, { key: SECRET })).status, 200);
  // As if the deletion were still running: its finish not recorded yet.
  db.prepare("UPDATE privacy_log SET finished_at = NULL WHERE action = 'account_deleted'").run();
  const never = "system-uuid:never-used";
  for (const route of ["following", "blocked"]) {
    const going = await as(app, alice, "PUT", `/api/player/${route}/${victim.id}`);
    const unused = await as(app, alice, "PUT", `/api/player/${route}/${never}`);
    assert.deepEqual([going.status, going.body.friend?.state], [unused.status, unused.body.friend?.state], `${route}: ${JSON.stringify(going.body)}`);
    assert.equal(going.status, 200);
    const undone = await as(app, alice, "DELETE", `/api/player/${route}/${victim.id}`);
    assert.deepEqual([undone.status, undone.body], [200, { removed: true }], route);
    await as(app, alice, "DELETE", `/api/player/${route}/${never}`);
  }
  await as(app, alice, "PUT", `/api/player/blocked/${never}`);
  // Her block of the id stands for whoever holds it next.
  await as(app, alice, "PUT", `/api/player/blocked/${victim.id}`);
  db.prepare("UPDATE privacy_log SET finished_at = at WHERE action = 'account_deleted'").run();
  const back = await signIn(app, "victim");
  await as(app, back, "PUT", `/api/player/friends/${alice.id}`);
  assert.deepEqual((await lists(app, alice)).sort(), [`${never}:blocked`, `${victim.id}:blocked`].sort());
});

test("no answer to anyone depends on a block, not even near the other's limit of waiting requests", async () => {
  const answers: unknown[] = [];
  for (const blocked of [false, true]) {
    const app = setup({ maxFriendRequestsPerPlayer: 2 });
    const mallory = await signIn(app, "mallory");
    const alice = await signIn(app, "alice");
    const alts = [await signIn(app, "alt1"), await signIn(app, "alt2")];
    if (blocked) await as(app, alice, "PUT", `/api/player/blocked/${mallory.id}`);
    await as(app, alts[0], "PUT", `/api/player/friends/${alice.id}`);
    const own = await as(app, mallory, "PUT", `/api/player/friends/${alice.id}`);
    const probe = await as(app, alts[1], "PUT", `/api/player/friends/${alice.id}`);
    answers.push([own.status, own.body.friend?.state, probe.status, probe.body.code ?? probe.body.friend?.state]);
  }
  assert.deepEqual(answers[0], [200, "outgoing", 200, "outgoing"]);
  assert.deepEqual(answers[1], answers[0], "a third player learns nothing of mallory's block either");
});

test("a request waits on the sender's side while the other cannot get it, and asking again delivers it", async () => {
  const app = setup({ maxFriendRequestsPerPlayer: 1 });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const carol = await signIn(app, "carol");
  // Alice's requests are full.
  await as(app, bob, "PUT", `/api/player/friends/${alice.id}`);
  assert.equal((await as(app, carol, "PUT", `/api/player/friends/${alice.id}`)).body.friend.state, "outgoing");
  assert.deepEqual(await lists(app, alice), [`${bob.id}:incoming`]);
  await as(app, alice, "DELETE", `/api/player/friends/${bob.id}`);
  await as(app, carol, "PUT", `/api/player/friends/${alice.id}`);
  assert.deepEqual(await lists(app, alice), [`${carol.id}:incoming`], "room again: asking again reaches her");

  // A block lifted: the same.
  const dave = await signIn(app, "dave");
  await as(app, dave, "PUT", `/api/player/blocked/${carol.id}`);
  await as(app, carol, "PUT", `/api/player/friends/${dave.id}`);
  await as(app, dave, "DELETE", `/api/player/blocked/${carol.id}`);
  assert.deepEqual(await lists(app, dave), []);
  assert.equal((await as(app, carol, "PUT", `/api/player/friends/${dave.id}`)).body.friend.state, "outgoing");
  assert.deepEqual(await lists(app, dave), [`${carol.id}:incoming`]);
});

test("a kept block comes back only when the id's new account deals with the blocker; the blocker learns nothing", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const mallory = await signIn(app, "mallory");
  await as(app, alice, "PUT", `/api/player/blocked/${mallory.id}`);
  await as(app, mallory, "DELETE", "/api/player");
  // Alice asks the id she once blocked: answered as for any id; whether it was the account she blocked, she is not told.
  const asked = await as(app, alice, "PUT", `/api/player/friends/${mallory.id}`);
  assert.deepEqual([asked.status, asked.body.friend.state], [200, "outgoing"]);
  assert.deepEqual(await lists(app, alice), [`${mallory.id}:outgoing`]);
  assert.equal((await as(app, alice, "GET", "/api/player/export")).body.keptBlocks, 1, "still kept, not brought back by her");

  // The id's new account deals with her: the block is back, and her request to the id is gone from both sides.
  const back = await signIn(app, "mallory");
  assert.deepEqual(await lists(app, back), [`${alice.id}:incoming`]);
  const accepted = await as(app, back, "POST", `/api/player/friends/${alice.id}/accept`);
  assert.deepEqual([accepted.status, accepted.body.code], [404, "not_found"]);
  assert.deepEqual(await lists(app, alice), [`${mallory.id}:blocked`]);
  assert.deepEqual(await lists(app, back), []);
});

test("kept blocks count toward the block limit", async () => {
  const app = setup({ maxBlockedPerPlayer: 2 });
  const alice = await signIn(app, "alice");
  for (const name of ["v1", "v2"]) {
    const victim = await signIn(app, name);
    await as(app, alice, "PUT", `/api/player/blocked/${victim.id}`);
    await as(app, victim, "DELETE", "/api/player");
  }
  assert.deepEqual(await lists(app, alice), []);
  const third = await as(app, alice, "PUT", "/api/player/blocked/system-uuid:v3");
  assert.deepEqual([third.status, third.body.code], [403, "blocked_limit"]);
});

test("a late unblock of a deleted account never lifts the block of the account that came back under the id", async () => {
  const db = openDatabase(":memory:");
  const inner = createSqliteFriendStore(db);
  let held: Promise<void> | null = null;
  let entered: () => void = () => {};
  const friends: FriendStore = {
    ...inner,
    remove: async (...args) => {
      if (held) {
        const wait = held;
        held = null;
        entered();
        await wait;
      }
      return inner.remove(...args);
    },
  };
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    privacy: createSqlitePrivacyLog(db),
    configLog: createSqliteConfigLog(db),
    stats: createSqliteStatsStore(db),
    tickets: createSqliteTicketStore(db),
    friends,
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
  });
  const alice = await signIn(app, "alice");
  const mallory = await signIn(app, "mallory");
  await as(app, alice, "PUT", `/api/player/blocked/${mallory.id}`);

  let release: () => void = () => {};
  held = new Promise<void>((resolve) => (release = resolve));
  const inRemove = new Promise<void>((resolve) => (entered = resolve));
  const unblocking = as(app, alice, "DELETE", `/api/player/blocked/${mallory.id}`);
  await inRemove;
  assert.equal((await as(app, alice, "DELETE", "/api/player")).status, 200);
  const aliceBack = await signIn(app, "alice");
  await as(app, aliceBack, "PUT", `/api/player/blocked/${mallory.id}`);
  release();

  const late = await unblocking;
  assert.ok(late.status === 409 || late.status === 410, JSON.stringify(late.body));
  assert.deepEqual(await lists(app, aliceBack), [`${mallory.id}:blocked`], "the new account's block stands");
});

test("friend writes have a budget of their own, and asking one player again and again is bounded", async () => {
  const app = setup({ friendRequestsToOnePlayerPerHour: 2 });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  for (let i = 0; i < 2; i++) {
    assert.equal((await as(app, alice, "PUT", `/api/player/friends/${bob.id}`)).status, 200);
    assert.equal((await as(app, alice, "DELETE", `/api/player/friends/${bob.id}`)).status, 200);
  }
  const third = await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  assert.deepEqual([third.status, third.body.code], [429, "rate_limited"]);
  assert.equal((await as(app, alice, "PUT", `/api/player/friends/system-uuid:someone-else`)).status, 200, "another player is another count");

  const busy = setup({ friendWritesPerMinute: 4 });
  const carol = await signIn(busy, "carol");
  for (let i = 0; i < 4; i++) assert.equal((await as(busy, carol, "PUT", `/api/player/blocked/system-uuid:x${i}`)).status, 200);
  const fifth = await as(busy, carol, "PUT", "/api/player/blocked/system-uuid:x9");
  assert.deepEqual([fifth.status, fifth.body.code], [429, "rate_limited"]);
  assert.equal((await as(busy, carol, "GET", "/api/player/friends")).status, 200, "reads are not friend writes");
  // A game server is held to its own budget, not a player's.
  assert.equal((await call(busy, "PUT", `/api/server/players/${carol.id}/blocked/system-uuid:x9`, { key: SECRET })).status, 200);
});

test("a name is only one line of plain text: no direction overrides or invisible characters", async () => {
  const app = setup();
  const alice = await signIn(app, "alice", { displayName: "Al‮ice​⁦﻿" });
  const bob = await signIn(app, "bob");
  await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  const seen = await as(app, bob, "GET", "/api/player/friends");
  assert.deepEqual(seen.body.friends.map((e: { displayName: string }) => e.displayName), ["Alice"]);
});

/** Replaces the project's access policy with the default and this friends section. */
async function friendsSection(app: App, friends: { mode: string; player: string }) {
  const res = await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: { ...DEFAULT_POLICY, friends } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

test("the project's friends section decides two-way, one-way or both, for players and servers alike", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const server = `/api/server/players/${alice.id}`;

  // Left out: two-way.
  const follow = await as(app, alice, "PUT", `/api/player/following/${bob.id}`);
  assert.deepEqual([follow.status, follow.body.code, follow.body.mode], [403, "friends_mode", "mutual"]);

  await friendsSection(app, { mode: "follow", player: "write" });
  const ask = await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  assert.deepEqual([ask.status, ask.body.code, ask.body.mode], [403, "friends_mode", "follow"]);
  const serverAsk = await call(app, "PUT", `${server}/friends/${bob.id}`, { key: SECRET });
  assert.deepEqual([serverAsk.status, serverAsk.body.code], [403, "friends_mode"], "the mode is how the game works, for its server too");
  const followed = await as(app, alice, "PUT", `/api/player/following/${bob.id}`);
  assert.deepEqual([followed.status, followed.body.friend.state], [200, "following"]);
  assert.equal((await as(app, alice, "PUT", `/api/player/blocked/system-uuid:carol`)).status, 200, "blocking works in every mode");

  await friendsSection(app, { mode: "both", player: "write" });
  assert.equal((await as(app, bob, "PUT", `/api/player/friends/${alice.id}`)).status, 200);
  assert.equal((await as(app, bob, "PUT", `/api/player/following/system-uuid:dave`)).status, 200);
});

test("player access read: players see their lists and only the server changes them; none: players see nothing", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const server = (id: string) => `/api/server/players/${id}`;

  await friendsSection(app, { mode: "mutual", player: "read" });
  for (const [method, path] of [["PUT", `/api/player/friends/${bob.id}`], ["PUT", `/api/player/blocked/${bob.id}`], ["DELETE", `/api/player/friends/${bob.id}`]]) {
    const res = await as(app, alice, method, path);
    assert.deepEqual([res.status, res.body.code], [403, "server_only"], `${method} ${path}`);
  }
  assert.equal((await call(app, "PUT", `${server(alice.id)}/friends/${bob.id}`, { key: SECRET })).status, 200);
  assert.equal((await call(app, "POST", `${server(bob.id)}/friends/${alice.id}/accept`, { key: SECRET })).status, 200);
  assert.deepEqual(await lists(app, alice), [`${bob.id}:friends`], "she sees what the server did");

  await friendsSection(app, { mode: "mutual", player: "none" });
  for (const path of ["/api/player/friends", "/api/player/blocked", "/api/player/following", "/api/player/followers", "/api/leaderboards/score/friends"]) {
    const res = await as(app, alice, "GET", path);
    assert.deepEqual([res.status, res.body.code], [403, "server_only"], path);
  }
  const listed = await call(app, "GET", `${server(alice.id)}/friends`, { key: SECRET });
  assert.deepEqual(listed.body.friends.map((e: { playerId: string }) => e.playerId), [bob.id], "the server still sees them");
});

test("a stored policy that cannot be read locks players out of friends too", async () => {
  const db = openDatabase(":memory:");
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: { get: async () => "{not json", set: async () => {}, delete: async () => false },
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
  });
  const alice = await signIn(app, "alice");
  const res = await as(app, alice, "GET", "/api/player/friends");
  assert.deepEqual([res.status, res.body.code], [403, "server_only"]);
});

test("follows: one-way, listed by the follower; followers are paged, and a blocked follower is never listed", async () => {
  const app = setup();
  await friendsSection(app, { mode: "both", player: "write" });
  const star = await signIn(app, "star");
  const fans = await Promise.all(["f1", "f2", "f3"].map((d) => signIn(app, d)));
  for (const fan of fans) assert.equal((await as(app, fan, "PUT", `/api/player/following/${star.id}`)).status, 200);
  assert.deepEqual(await lists(app, star), [], "nothing on the star's own side");
  assert.deepEqual((await as(app, fans[0], "GET", "/api/player/following")).body.following.map((e: { state: string }) => e.state), ["following"]);

  const ids = fans.map((f) => f.id).sort();
  const first = await as(app, star, "GET", "/api/player/followers?limit=2");
  assert.deepEqual(first.body.followers.map((f: { playerId: string }) => f.playerId), ids.slice(0, 2));
  assert.equal(first.body.next, ids[1]);
  const second = await as(app, star, "GET", `/api/player/followers?limit=2&after=${encodeURIComponent(first.body.next)}`);
  assert.deepEqual([second.body.followers.map((f: { playerId: string }) => f.playerId), second.body.next], [ids.slice(2), null]);
  const badCursor = await as(app, star, "GET", "/api/player/followers?after=nope");
  assert.deepEqual([badCursor.status, badCursor.body.code], [400, "invalid_cursor"]);

  // Removing a follower ends their follow; they may follow again. Blocking hides them for good.
  assert.deepEqual((await as(app, star, "DELETE", `/api/player/followers/${ids[0]}`)).body, { removed: true });
  const fan0 = fans.find((f) => f.id === ids[0])!;
  assert.deepEqual((await as(app, fan0, "GET", "/api/player/following")).body.following, []);
  await as(app, star, "PUT", `/api/player/blocked/${ids[1]}`);
  const fan1 = fans.find((f) => f.id === ids[1])!;
  const again = await as(app, fan1, "PUT", `/api/player/following/${star.id}`);
  assert.deepEqual([again.status, again.body.friend.state], [200, "following"], "the same answer as any follow");
  const left = await as(app, star, "GET", "/api/player/followers");
  assert.deepEqual(left.body.followers.map((f: { playerId: string }) => f.playerId), [ids[2]]);

  // Unfollowing is the follower's own; it never touches the other way.
  await as(app, star, "PUT", `/api/player/following/${ids[2]}`);
  const fan2 = fans.find((f) => f.id === ids[2])!;
  assert.deepEqual((await as(app, fan2, "DELETE", `/api/player/following/${star.id}`)).body, { removed: true });
  assert.deepEqual((await as(app, star, "GET", "/api/player/following")).body.following.map((e: { playerId: string }) => e.playerId), [ids[2]]);
});

test("a name is shown only for a player who made themselves known: a friend, a request received, a follower", async () => {
  const app = setup();
  await friendsSection(app, { mode: "both", player: "write" });
  const alice = await signIn(app, "alice", { displayName: "Alice" });
  const bob = await signIn(app, "bob", { displayName: "Bob" });
  const carol = await signIn(app, "carol", { displayName: "Carol" });
  for (const p of [alice, bob, carol]) await as(app, p, "GET", "/api/player/friends");

  // Naming an id tells nothing about it: no name, and the same answer as for an id nobody holds.
  const never = "system-uuid:never-used";
  for (const route of ["blocked", "following", "friends"]) {
    const known = await as(app, alice, "PUT", `/api/player/${route}/${bob.id}`);
    const unknown = await as(app, alice, "PUT", `/api/player/${route}/${never}`);
    assert.deepEqual(Object.keys(known.body.friend).sort(), Object.keys(unknown.body.friend).sort(), route);
    assert.deepEqual([known.body.friend.displayName, unknown.body.friend.displayName], [null, null], route);
    if (route !== "friends") {
      await as(app, alice, "DELETE", `/api/player/${route}/${bob.id}`);
      await as(app, alice, "DELETE", `/api/player/${route}/${never}`);
    }
  }
  const names = async (player: Player, list: string) =>
    (await as(app, player, "GET", `/api/player/${list}`)).body[list].map((e: { displayName: string | null; state?: string }) => [e.state ?? "follower", e.displayName]);
  assert.deepEqual(await names(alice, "friends"), [["outgoing", null], ["outgoing", null]], "her requests sent: no names");
  assert.deepEqual(await names(bob, "friends"), [["incoming", "Alice"]], "she asked him: she made herself known");

  const accepted = await as(app, bob, "POST", `/api/player/friends/${alice.id}/accept`);
  assert.equal(accepted.body.friend.displayName, "Alice");
  assert.deepEqual((await names(alice, "friends"))[0], ["friends", "Bob"]);

  await as(app, carol, "PUT", `/api/player/following/${alice.id}`);
  assert.deepEqual(await names(carol, "following"), [["following", null]]);
  assert.deepEqual(await names(alice, "followers"), [["follower", "Carol"]]);
  await as(app, alice, "PUT", `/api/player/blocked/${carol.id}`);
  assert.deepEqual(await names(alice, "blocked"), [["blocked", null]]);
});

test("in both modes a request keeps the follow it replaced, either way, until it is answered", async () => {
  const app = setup();
  await friendsSection(app, { mode: "both", player: "write" });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const following = async (player: Player) => (await as(app, player, "GET", "/api/player/following")).body.following.map((e: { playerId: string }) => e.playerId);

  // Bob follows alice; alice asks bob, then takes it back: bob still follows her.
  await as(app, bob, "PUT", `/api/player/following/${alice.id}`);
  await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  await as(app, alice, "DELETE", `/api/player/friends/${bob.id}`);
  assert.deepEqual(await following(bob), [alice.id]);
  // Declined instead: the same.
  await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  await as(app, bob, "DELETE", `/api/player/friends/${alice.id}`);
  assert.deepEqual(await following(bob), [alice.id]);

  // Alice follows bob, asks him, and he declines: she still follows him.
  await as(app, bob, "DELETE", `/api/player/following/${alice.id}`);
  await as(app, alice, "PUT", `/api/player/following/${bob.id}`);
  await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  await as(app, bob, "DELETE", `/api/player/friends/${alice.id}`);
  assert.deepEqual(await following(alice), [bob.id]);
  assert.deepEqual(await following(bob), []);
});

test("a list answers 304 to a poll that already has it, until something changes", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const poll = async (etag?: string) => {
    const headers: Record<string, string> = { authorization: `Bearer ${PUBLIC}`, "x-player-session": bob.session };
    if (etag) headers["if-none-match"] = etag;
    const response = await app.fetch(new Request("http://backend.test/api/player/friends", { headers }), { address: "203.0.113.8" });
    return { status: response.status, etag: response.headers.get("etag") ?? undefined, text: await response.text() };
  };
  const first = await poll();
  assert.equal(first.status, 200);
  const unchanged = await poll(first.etag);
  assert.deepEqual([unchanged.status, unchanged.text], [304, ""]);
  await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  const changed = await poll(first.etag);
  assert.equal(changed.status, 200, "a new request is news");
  assert.match(changed.text, /incoming/);
});

test("a friends leaderboard ranks the player among friends and follows only, with the full board's order", async () => {
  const app = setup();
  await friendsSection(app, { mode: "both", player: "write" });
  const [alice, bob, carol, dave, eve] = await Promise.all(["alice", "bob", "carol", "dave", "eve"].map((d) => signIn(app, d)));
  const scores: [Player, number][] = [[alice, 50], [bob, 70], [carol, 60], [dave, 100], [eve, 90]];
  for (const [player, value] of scores) {
    const res = await call(app, "POST", `/api/server/players/${player.id}/stats`, { key: SECRET, body: { updates: [{ name: "score", value }] } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  await as(app, alice, "PUT", `/api/player/friends/${bob.id}`);
  await as(app, bob, "POST", `/api/player/friends/${alice.id}/accept`);
  await as(app, alice, "PUT", `/api/player/following/${carol.id}`);
  await as(app, alice, "PUT", `/api/player/friends/${eve.id}`);
  await as(app, dave, "PUT", `/api/player/following/${alice.id}`);

  const board = await as(app, alice, "GET", "/api/leaderboards/score/friends");
  assert.equal(board.status, 200, JSON.stringify(board.body));
  assert.deepEqual(
    board.body.entries.map((e: { rank: number; playerId: string; value: number }) => [e.rank, e.playerId, e.value]),
    [[1, bob.id, 70], [2, carol.id, 60], [3, alice.id, 50]],
    "not eve (her request is not answered), not dave (he follows alice; she does not follow him)"
  );
  const unknown = await as(app, alice, "GET", "/api/leaderboards/nothing/friends");
  assert.deepEqual([unknown.status, unknown.body.code], [404, "unknown_stat"]);
  const param = await as(app, alice, "GET", "/api/leaderboards/score/friends?limit=5");
  assert.deepEqual([param.status, param.body.code], [400, "unknown_parameter"]);
});

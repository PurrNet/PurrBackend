import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex } from "../src/local/stores.ts";
import type { ObjectStorage } from "../src/ports.ts";

// Account links in local identity: several sign-in methods, one player. The
// same routes and answers as the website's /api/lobby/auth/links, so a game
// developed against a local backend behaves the same against the real one.

const KEY = "pk_pub_test";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

function setup(): App {
  const db = openDatabase(":memory:");
  return createApp({
    identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"], ["sk_test", "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
  });
}

async function call(app: App, method: string, path: string, options: { session?: string; scope?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${KEY}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }),
    { address: "203.0.113.7" }
  );
  return { status: response.status, body: (await response.json()) as any };
}

const device = (deviceId: string) => ({ provider: "system-uuid", credentials: { deviceId, displayName: "Mittens" } });
const password = (username: string, mode: "register" | "login", pass = "hunter22") => ({
  provider: "username-password",
  credentials: { username, password: pass, mode },
});

async function signIn(app: App, body: unknown, scope?: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { body, scope });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body as { sessionToken: string; playerId: string; displayName: string; provider: string };
}

test("a device player adds a username and password, and signs in with it anywhere, as the same player", async () => {
  const app = setup();
  const onPhone = await signIn(app, device("phone"));
  await call(app, "PUT", "/api/player/data/progress", { session: onPhone.sessionToken, body: { value: { level: 7 } } });

  const before = await call(app, "GET", "/api/lobby/auth/links", { session: onPhone.sessionToken });
  assert.deepEqual(before.body.links, [{ identityId: onPhone.playerId, provider: "system-uuid", primary: true, linkedAt: null }]);

  const linked = await call(app, "POST", "/api/lobby/auth/links", { session: onPhone.sessionToken, body: password("whiskers", "register") });
  assert.equal(linked.status, 200);
  assert.equal(linked.body.linked, true);
  assert.deepEqual(linked.body.links.map((l: any) => [l.provider, l.primary]), [["system-uuid", true], ["username-password", false]]);

  // On a web page, or a new device: the password signs in to the SAME player, with their progress and their name.
  const onWeb = await signIn(app, password("whiskers", "login"));
  assert.equal(onWeb.playerId, onPhone.playerId);
  assert.equal(onWeb.displayName, "Mittens");
  assert.equal(onWeb.provider, "username-password");
  assert.deepEqual((await call(app, "GET", "/api/player/data/progress", { session: onWeb.sessionToken })).body.value, { level: 7 });
  // Linking it again changes nothing.
  assert.equal((await call(app, "POST", "/api/lobby/auth/links", { session: onPhone.sessionToken, body: password("whiskers", "login") })).body.linked, false);
});

test("a username registered by a link that is refused is not kept: it is still free afterwards", async () => {
  const app = setup();
  const alice = await signIn(app, device("alice"));
  // Fill Alice's links, so the next one is refused after the username was checked.
  for (let i = 0; i < 20; i++) {
    const res = await call(app, "POST", "/api/lobby/auth/links", { session: alice.sessionToken, body: password(`alice_${i}`, "register") });
    if (res.status !== 200) {
      assert.deepEqual([res.status, res.body.code], [403, "too_many_links"]);
      // The refused link's username was never taken: someone else registers it.
      const other = await signIn(app, password(`alice_${i}`, "register"));
      assert.notEqual(other.playerId, alice.playerId);
      return;
    }
  }
  assert.fail("the link limit was never reached");
});

test("a sign-in that already has an account cannot be linked: accounts are never merged or taken", async () => {
  const app = setup();
  const alice = await signIn(app, device("alice"));
  const bob = await signIn(app, password("bobcat", "register"));
  await call(app, "PUT", "/api/player/data/secret", { session: bob.sessionToken, body: { value: "bob's" } });

  // Alice knows Bob's password (or guessed it): she still cannot pull his account into hers.
  const stolen = await call(app, "POST", "/api/lobby/auth/links", { session: alice.sessionToken, body: password("bobcat", "login") });
  assert.deepEqual([stolen.status, stolen.body.code], [409, "identity_in_use"]);
  assert.equal((await signIn(app, password("bobcat", "login"))).playerId, bob.playerId);
  assert.equal((await call(app, "GET", "/api/player/data/secret", { session: alice.sessionToken })).status, 404);

  // An identity linked to Alice cannot be linked to Bob either.
  await call(app, "POST", "/api/lobby/auth/links", { session: alice.sessionToken, body: password("alicat", "register") });
  const second = await call(app, "POST", "/api/lobby/auth/links", { session: bob.sessionToken, body: password("alicat", "login") });
  assert.deepEqual([second.status, second.body.code], [409, "identity_in_use"]);
});

test("linking proves the new sign-in in the same request, and needs a session of the account it is added to", async () => {
  const app = setup();
  const alice = await signIn(app, device("alice"));
  await signIn(app, password("taken", "register"));

  assert.equal((await call(app, "POST", "/api/lobby/auth/links", { body: password("nobody", "register") })).status, 401);
  assert.equal((await call(app, "GET", "/api/lobby/auth/links")).status, 401);
  // A wrong password links nothing.
  const wrong = await call(app, "POST", "/api/lobby/auth/links", { session: alice.sessionToken, body: password("taken", "login", "not-the-password") });
  assert.equal(wrong.status, 401);
  for (const body of [{}, { provider: 5 }, { provider: "steam" }, { provider: "__proto__" }, { provider: "system-uuid", credentials: "x" }]) {
    const res = await call(app, "POST", "/api/lobby/auth/links", { session: alice.sessionToken, body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal((await call(app, "GET", "/api/lobby/auth/links", { session: alice.sessionToken })).body.links.length, 1);
});

test("a link can be removed; the sign-in an account was created with cannot", async () => {
  const app = setup();
  const alice = await signIn(app, device("alice"));
  const other = await signIn(app, device("other"));
  await call(app, "POST", "/api/lobby/auth/links", { session: alice.sessionToken, body: password("alicat", "register") });
  const linkedId = (await call(app, "GET", "/api/lobby/auth/links", { session: alice.sessionToken })).body.links[1].identityId;

  const primary = await call(app, "DELETE", "/api/lobby/auth/links", { session: alice.sessionToken, body: { identityId: alice.playerId } });
  assert.deepEqual([primary.status, primary.body.code], [409, "primary_identity"]);
  // Another player cannot remove it.
  assert.equal((await call(app, "DELETE", "/api/lobby/auth/links", { session: other.sessionToken, body: { identityId: linkedId } })).body.unlinked, false);

  const removed = await call(app, "DELETE", "/api/lobby/auth/links", { session: alice.sessionToken, body: { identityId: linkedId } });
  assert.deepEqual([removed.body.unlinked, removed.body.links.length], [true, 1]);
  // The password existed only as a link: it no longer signs anybody in.
  assert.equal((await call(app, "POST", "/api/lobby/auth", { body: password("alicat", "login") })).status, 401);
});

test("links belong to one scope, and are capped per account", async () => {
  const app = setup();
  const alice = await signIn(app, device("alice"));
  for (let i = 0; i < 10; i++) {
    assert.equal((await call(app, "POST", "/api/lobby/auth/links", { session: alice.sessionToken, body: device(`extra-${i}`) })).status, 200);
  }
  const over = await call(app, "POST", "/api/lobby/auth/links", { session: alice.sessionToken, body: device("one-too-many") });
  assert.deepEqual([over.status, over.body.code], [403, "too_many_links"]);
  // The same device in the editor scope is its own, unlinked player there.
  assert.notEqual((await signIn(app, device("extra-0"), "editor")).playerId, alice.playerId);
  assert.equal((await signIn(app, device("extra-0"))).playerId, alice.playerId);
});

test("deleting the account removes every way into it", async () => {
  const app = setup();
  const alice = await signIn(app, device("alice"));
  await call(app, "POST", "/api/lobby/auth/links", { session: alice.sessionToken, body: password("alicat", "register") });
  await call(app, "POST", "/api/lobby/auth/links", { session: alice.sessionToken, body: device("tablet") });
  await call(app, "PUT", "/api/player/data/k", { session: alice.sessionToken, body: { value: 1 } });

  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.sessionToken })).body.account, true);
  // The password is gone, and the tablet starts a new, empty player rather than finding the old one.
  assert.equal((await call(app, "POST", "/api/lobby/auth", { body: password("alicat", "login") })).status, 401);
  const tablet = await signIn(app, device("tablet"));
  assert.notEqual(tablet.playerId, alice.playerId);
  assert.deepEqual((await call(app, "GET", "/api/player/data", { session: tablet.sessionToken })).body, { entries: [] });
});

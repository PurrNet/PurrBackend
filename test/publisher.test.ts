import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePolicyStore } from "../src/local/stores.ts";
import type { IdentityService, ObjectStorage } from "../src/ports.ts";
import { createWebsiteIdentity } from "../src/website/identity.ts";

// Publisher data: values that belong to the studio's account rather than to
// one game, read by every game of that account. News, a cross-promotion, a
// minimum version, a shared catalogue.
//
//   every game's players read it (except names under "private.")
//   every game's server reads all of it
//   only an admin key writes it: it is configuration, shared by several games
//
// Two studios here: "acme" owns the games A and B, "rival" owns the game R.

const A = { pub: "pk_pub_a", secret: "sk_a", admin: "ak_a" };
const B = { pub: "pk_pub_b", secret: "sk_b", admin: "ak_b" };
const R = { pub: "pk_pub_r", secret: "sk_r", admin: "ak_r" };
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

function setup(options: { limits?: typeof DEFAULT_LIMITS; identity?: IdentityService } = {}): App {
  const db = openDatabase(":memory:");
  const projects = new Map<string, string>();
  for (const [game, keys] of [["game-a", A], ["game-b", B], ["game-r", R]] as const) {
    for (const key of Object.values(keys)) projects.set(key, game);
  }
  projects.set("pk_pub_orphan", "game-without-publisher");
  projects.set("ak_orphan", "game-without-publisher");
  return createApp({
    identity:
      options.identity ??
      createLocalIdentity({
        db,
        projects,
        publishers: new Map([["game-a", "acme"], ["game-b", "acme"], ["game-r", "rival"], ["game-without-publisher", null]]),
      }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: options.limits,
  });
}

async function call(app: App, method: string, path: string, options: { key: string; session?: string; scope?: string; body?: unknown }) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }),
    { address: "203.0.113.11" }
  );
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
}

async function signIn(app: App, key: string, deviceId: string, scope?: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { key, scope, body: { provider: "system-uuid", credentials: { deviceId } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { key, scope, session: res.body.sessionToken as string, playerId: res.body.playerId as string };
}

const put = (app: App, key: string, name: string, value: unknown, extra: Record<string, unknown> = {}, scope?: string) =>
  call(app, "PUT", `/api/admin/publisher/data/${name}`, { key, scope, body: { value, ...extra } });

test("what one game's admin key writes, every game of the same studio reads: players and servers", async () => {
  const app = setup();
  const written = await put(app, A.admin, "news", { title: "Winter sale", games: ["a", "b"] });
  assert.deepEqual([written.status, written.body.key, written.body.version], [200, "news", 1]);
  assert.match(written.body.updatedAt, /^\d{4}-\d\d-\d\dT/);

  const inA = await signIn(app, A.pub, "alice");
  const inB = await signIn(app, B.pub, "bob");
  for (const player of [inA, inB]) {
    const one = await call(app, "GET", "/api/publisher/data/news", player);
    assert.deepEqual([one.status, one.body.value, one.body.version], [200, { title: "Winter sale", games: ["a", "b"] }, 1]);
    assert.deepEqual((await call(app, "GET", "/api/publisher/data", player)).body.entries.map((e: any) => e.key), ["news"]);
  }
  for (const secret of [A.secret, B.secret]) {
    assert.deepEqual((await call(app, "GET", "/api/server/publisher/data/news", { key: secret })).body.value, { title: "Winter sale", games: ["a", "b"] });
  }
  // The other game's admin key edits the same value; versions guard two people editing at once.
  const stale = await put(app, B.admin, "news", "second", { ifVersion: 0 });
  assert.deepEqual([stale.status, stale.body.code, stale.body.version], [409, "version_conflict", 1]);
  assert.equal((await put(app, B.admin, "news", "second", { ifVersion: 1 })).body.version, 2);
  assert.equal((await call(app, "GET", "/api/publisher/data/news", inA)).body.value, "second");
  assert.deepEqual((await call(app, "GET", "/api/admin/publisher/data", { key: A.admin })).body.entries.map((e: any) => [e.key, e.version]), [["news", 2]]);

  // A delete can be guarded the same way: it removes only the version the editor saw.
  const staleDelete = await call(app, "DELETE", "/api/admin/publisher/data/news?ifVersion=1", { key: A.admin });
  assert.deepEqual([staleDelete.status, staleDelete.body.code, staleDelete.body.version], [409, "version_conflict", 2]);
  assert.equal((await call(app, "GET", "/api/publisher/data/news", inB)).body.value, "second");
  assert.deepEqual((await call(app, "DELETE", "/api/admin/publisher/data/news?ifVersion=2", { key: A.admin })).body, { deleted: true });
  assert.equal((await call(app, "GET", "/api/publisher/data/news", inB)).status, 404);
  assert.deepEqual((await call(app, "DELETE", "/api/admin/publisher/data/news", { key: A.admin })).body, { deleted: false });
});

test("another studio's games see none of it and can change none of it", async () => {
  const app = setup();
  await put(app, A.admin, "news", "acme only");
  await put(app, A.admin, "private.partners", ["secret deal"]);
  const rival = await signIn(app, R.pub, "mallory");

  assert.equal((await call(app, "GET", "/api/publisher/data/news", rival)).status, 404);
  assert.deepEqual((await call(app, "GET", "/api/publisher/data", rival)).body, { entries: [] });
  assert.deepEqual((await call(app, "GET", "/api/server/publisher/data", { key: R.secret })).body, { entries: [] });
  assert.deepEqual((await call(app, "GET", "/api/admin/publisher/data", { key: R.admin })).body, { entries: [] });

  // Writing "news" as the rival makes the rival's own value; acme's is untouched.
  assert.equal((await put(app, R.admin, "news", "rival's")).body.version, 1);
  assert.deepEqual((await call(app, "DELETE", "/api/admin/publisher/data/private.partners", { key: R.admin })).body, { deleted: false });
  assert.equal((await call(app, "GET", "/api/server/publisher/data/news", { key: A.secret })).body.value, "acme only");
  assert.deepEqual((await call(app, "GET", "/api/server/publisher/data/private.partners", { key: B.secret })).body.value, ["secret deal"]);
});

test("names under private. are for the studio's servers: to a player they do not exist", async () => {
  const app = setup();
  await put(app, A.admin, "private.flags", { killSwitch: false });
  await put(app, A.admin, "privateer", "a public value whose name merely looks alike");
  await put(app, A.admin, "server.motd", "servers and players both read this");
  const alice = await signIn(app, A.pub, "alice");

  const hidden = await call(app, "GET", "/api/publisher/data/private.flags", alice);
  const absent = await call(app, "GET", "/api/publisher/data/private.nothing-here", alice);
  assert.deepEqual([hidden.status, hidden.body], [absent.status, absent.body], "hidden is answered exactly like absent");
  assert.equal(hidden.status, 404);
  assert.deepEqual((await call(app, "GET", "/api/publisher/data", alice)).body.entries.map((e: any) => e.key), ["privateer", "server.motd"]);
  assert.deepEqual((await call(app, "GET", "/api/server/publisher/data", { key: B.secret })).body.entries.map((e: any) => e.key), ["private.flags", "privateer", "server.motd"]);
});

test("only an admin key writes: not a player, not a game server, on any of the three paths", async () => {
  const app = setup();
  await put(app, A.admin, "news", "original");
  const alice = await signIn(app, A.pub, "alice");

  for (const method of ["PUT", "DELETE", "POST", "PATCH"]) {
    for (const [path, options] of [
      ["/api/publisher/data/news", alice],
      ["/api/server/publisher/data/news", { key: A.secret }],
    ] as const) {
      const res = await call(app, method, path, { ...options, body: method === "DELETE" ? undefined : { value: "defaced" } });
      assert.equal(res.status, 405, `${method} ${path}`);
    }
  }
  // The admin routes take an admin key and nothing else.
  for (const options of [{ key: A.secret }, { key: A.pub }, alice]) {
    for (const [method, path] of [["GET", "/api/admin/publisher/data"], ["GET", "/api/admin/publisher/data/news"], ["PUT", "/api/admin/publisher/data/news"], ["DELETE", "/api/admin/publisher/data/news"]]) {
      const res = await call(app, method, path, { ...options, body: method === "PUT" ? { value: "defaced" } : undefined });
      assert.deepEqual([res.status, res.body.code], [403, "admin_key_required"], `${method} ${path}`);
      assert.equal(res.body.entries, undefined);
      assert.equal(res.body.value, undefined);
    }
  }
  // And each read path takes only its own kind of key.
  assert.equal((await call(app, "GET", "/api/server/publisher/data", alice)).body.code, "secret_key_required");
  assert.equal((await call(app, "GET", "/api/server/publisher/data", { key: A.admin })).body.code, "secret_key_required");
  assert.equal((await call(app, "GET", "/api/publisher/data", { key: A.secret, session: alice.session })).body.code, "public_key_required");
  assert.equal((await call(app, "GET", "/api/publisher/data", { key: A.admin, session: alice.session })).body.code, "public_key_required");
  // A player route needs a signed-in player, like every other.
  assert.equal((await call(app, "GET", "/api/publisher/data", { key: A.pub })).status, 401);

  assert.equal((await call(app, "GET", "/api/publisher/data/news", alice)).body.value, "original");
});

test("publisher data is not player data: no player id reaches it, and deleting a player leaves it alone", async () => {
  const app = setup();
  await put(app, A.admin, "news", "for everyone");
  const alice = await signIn(app, A.pub, "alice");
  await call(app, "PUT", "/api/player/data/news", { ...alice, body: { value: "alice's own key of the same name" } });

  assert.equal((await call(app, "GET", "/api/publisher/data/news", alice)).body.value, "for everyone");
  assert.equal((await call(app, "GET", "/api/player/data/news", alice)).body.value, "alice's own key of the same name");
  // No player id a server can name is the publisher's row.
  for (const id of ["publisher:shared", "publisher:acme", "shared:data"]) {
    const res = await call(app, "GET", `/api/server/players/${encodeURIComponent(id)}/data`, { key: A.secret });
    assert.deepEqual(res.body, { entries: [] }, id);
    assert.equal((await call(app, "DELETE", `/api/server/players/${encodeURIComponent(id)}`, { key: A.secret })).status, 200, id);
  }
  // Her export is hers alone, and her deletion removes hers alone.
  const exported = await call(app, "GET", "/api/player/export", alice);
  assert.deepEqual(exported.body.data.map((e: any) => e.value), ["alice's own key of the same name"]);
  assert.equal((await call(app, "DELETE", "/api/player", alice)).body.account, true);
  assert.equal((await call(app, "GET", "/api/server/publisher/data/news", { key: B.secret })).body.value, "for everyone");
});

test("each scope has its own publisher data, so trying things in the editor never changes what live games read", async () => {
  const app = setup();
  await put(app, A.admin, "news", "live");
  await put(app, A.admin, "news", "draft", {}, "editor");
  const live = await signIn(app, B.pub, "bob");
  const editor = await signIn(app, B.pub, "bob", "editor");
  assert.equal((await call(app, "GET", "/api/publisher/data/news", live)).body.value, "live");
  assert.equal((await call(app, "GET", "/api/publisher/data/news", editor)).body.value, "draft");
});

test("bounds: names, value size, and how many keys a studio may hold", async () => {
  const app = setup({ limits: { ...DEFAULT_LIMITS, maxPublisherKeys: 3, maxDataValueBytes: 64 } });
  for (const name of ["has space", "-leading", "a".repeat(65), "sl%2Fash"]) {
    assert.equal((await put(app, A.admin, name, 1)).status, 400, name);
  }
  // Dot segments are resolved by URL parsing before routing: they name another path, which does not exist.
  for (const name of ["..", "%2e%2e", "../policy/x"]) assert.equal((await put(app, A.admin, name, 1)).status, 404, name);
  assert.deepEqual((await call(app, "GET", "/api/admin/publisher/data", { key: A.admin })).body, { entries: [] });
  assert.equal((await call(app, "PUT", "/api/admin/publisher/data/news", { key: A.admin, body: {} })).status, 400);
  assert.equal((await put(app, A.admin, "news", "x", { ifVersion: -1 })).status, 400);
  const big = await put(app, A.admin, "news", "x".repeat(200));
  assert.deepEqual([big.status, big.body.code], [413, "value_too_large"]);

  for (const name of ["one", "two", "three"]) assert.equal((await put(app, A.admin, name, 1)).status, 200);
  // The fourth key is refused whichever game's key asks; replacing an existing one is not.
  const full = await put(app, B.admin, "four", 1);
  assert.deepEqual([full.status, full.body.code, full.body.limit], [403, "key_limit", 3]);
  assert.equal((await put(app, B.admin, "two", 2)).status, 200);
  // Another studio has its own allowance.
  assert.equal((await put(app, R.admin, "four", 1)).status, 200);
});

test("writes are budgeted as admin calls of the project that makes them", async () => {
  const app = setup({ limits: { ...DEFAULT_LIMITS, adminPerMinute: 2 } });
  assert.equal((await put(app, A.admin, "a", 1)).status, 200);
  assert.equal((await put(app, A.admin, "b", 1)).status, 200);
  assert.equal((await put(app, A.admin, "c", 1)).status, 429);
  assert.equal((await put(app, B.admin, "c", 1)).status, 200);
});

test("a project whose publisher is not known gets no publisher data: unavailable, never somebody's", async (t) => {
  t.mock.method(console, "warn", () => {});
  const app = setup();
  await put(app, A.admin, "news", "acme's");
  const orphan = await signIn(app, "pk_pub_orphan", "nobody");
  for (const res of [
    await call(app, "GET", "/api/publisher/data", orphan),
    await call(app, "GET", "/api/publisher/data/news", orphan),
    await put(app, "ak_orphan", "news", "mine now"),
    await call(app, "GET", "/api/admin/publisher/data", { key: "ak_orphan" }),
  ]) {
    assert.deepEqual([res.status, res.body.code], [503, "publisher_unknown"]);
  }
  // Its own player data works as ever.
  assert.equal((await call(app, "PUT", "/api/player/data/k", { ...orphan, body: { value: 1 } })).status, 200);
});

test("with website identity, the publisher is whoever the website says owns the project, and only a well-formed id counts", async (t) => {
  t.mock.method(console, "warn", () => {});
  const answers: Record<string, unknown> = {};
  const identity = createWebsiteIdentity({
    websiteUrl: "https://website.test",
    sharedSecret: "s".repeat(32),
    fetch: (async (_url: string, init: RequestInit) => {
      const { apiKey } = JSON.parse(String(init.body));
      const game = apiKey.endsWith("_b") ? "game-b" : "game-a";
      return Response.json({
        projectId: game,
        scope: "production",
        ownerId: `project:${game}:scope:production`,
        keyType: apiKey.startsWith("ak_") ? "admin" : apiKey.startsWith("sk_") ? "secret" : "public",
        publisherId: answers[apiKey],
        player: null,
      });
    }) as typeof fetch,
  });
  const app = setup({ identity });
  answers[A.admin] = answers[B.secret] = "user-123";
  assert.equal((await put(app, A.admin, "news", "shared")).status, 200);
  assert.equal((await call(app, "GET", "/api/server/publisher/data/news", { key: B.secret })).body.value, "shared");

  // Anything but a plain id is "not known": never a different studio's namespace, never a crash.
  const bad = [undefined, null, "", 5, true, ["user-123"], { id: "user-123" }, "user-123:scope:editor", "a:b", "../user-123", "x".repeat(65), " user-123", "user 123"];
  for (const [i, publisherId] of bad.entries()) {
    const key = `sk_${i}_b`;
    answers[key] = publisherId;
    const res = await call(app, "GET", "/api/server/publisher/data/news", { key });
    assert.deepEqual([res.status, res.body.code], [503, "publisher_unknown"], JSON.stringify(publisherId));
  }
});

test("local identity: every local project belongs to one publisher unless the configuration says otherwise", () => {
  const plain = loadConfig({});
  assert.ok(plain.identity.mode === "local");
  assert.equal(plain.identity.publishers.size, 0);

  const mapped = loadConfig({
    PURR_BACKEND_LOCAL_PROJECTS: "pk_pub_a=game-a,pk_pub_b=game-b",
    PURR_BACKEND_LOCAL_PUBLISHERS: "game-a=acme, game-b=rival",
  });
  assert.ok(mapped.identity.mode === "local");
  assert.deepEqual([...mapped.identity.publishers], [["game-a", "acme"], ["game-b", "rival"]]);
  for (const bad of ["game-a", "game-a=", "=acme", "game-a=acme=x", "game-a=has space", "game-zzz=acme"]) {
    assert.throws(() => loadConfig({ PURR_BACKEND_LOCAL_PROJECTS: "pk_pub_a=game-a", PURR_BACKEND_LOCAL_PUBLISHERS: bad }), /PURR_BACKEND_LOCAL_PUBLISHERS/, bad);
  }
});

// Every game client reads publisher data when it starts, so an unchanged value is answered without a body.
async function conditional(app: App, path: string, options: { key: string; session?: string }, etag?: string) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (etag) headers["if-none-match"] = etag;
  const response = await app.fetch(new Request(`http://backend.test${path}`, { headers }), { address: "203.0.113.11" });
  return { status: response.status, etag: response.headers.get("etag"), text: await response.text() };
}

test("reads carry an ETag, and a client that already has the value gets 304 with no body", async () => {
  const app = setup();
  await put(app, A.admin, "news", { title: "Winter sale" });
  const player = await signIn(app, A.pub, "alice");

  for (const [path, who] of [
    ["/api/publisher/data/news", player],
    ["/api/publisher/data", player],
    ["/api/server/publisher/data/news", { key: A.secret }],
    ["/api/server/publisher/data", { key: A.secret }],
  ] as const) {
    const first = await conditional(app, path, who);
    assert.equal(first.status, 200, path);
    assert.match(first.etag ?? "", /^"[0-9a-f]{32,64}"$/, path);
    for (const header of [first.etag!, `W/${first.etag}`, `"other", ${first.etag}`]) {
      const again = await conditional(app, path, who, header);
      assert.equal(again.status, 304, `${path} ${header}`);
      assert.equal(again.text, "", path);
      assert.equal(again.etag, first.etag, path);
    }
    assert.equal((await conditional(app, path, who, '"an-older-one"')).status, 200, path);
  }
});

test("any change, even back to an earlier value, changes the ETag", async () => {
  const app = setup();
  const player = await signIn(app, A.pub, "alice");
  await put(app, A.admin, "news", { title: "one" });
  const one = (await conditional(app, "/api/publisher/data/news", player)).etag;
  const list = (await conditional(app, "/api/publisher/data", player)).etag;
  await put(app, A.admin, "news", { title: "two" });
  assert.equal((await conditional(app, "/api/publisher/data/news", player, one!)).status, 200);
  assert.equal((await conditional(app, "/api/publisher/data", player, list!)).status, 200);
  // Deleted and written again: version 1 again, and the same value as before. Still a new answer (new updatedAt).
  await call(app, "DELETE", "/api/admin/publisher/data/news", { key: A.admin });
  await new Promise((r) => setTimeout(r, 5));
  await put(app, A.admin, "news", { title: "one" });
  const reborn = await conditional(app, "/api/publisher/data/news", player, one!);
  assert.equal(reborn.status, 200);
  assert.notEqual(reborn.etag, one);
});

test("a 304 tells nobody more than the read would: hidden names, other studios and no session get no 304", async () => {
  const app = setup();
  await put(app, A.admin, "private.flags", { cheatCheck: true });
  await put(app, A.admin, "news", { title: "Winter sale" });
  const server = await conditional(app, "/api/server/publisher/data/private.flags", { key: A.secret });
  const news = await conditional(app, "/api/server/publisher/data/news", { key: A.secret });
  const player = await signIn(app, A.pub, "alice");
  const rival = await signIn(app, R.pub, "rob");
  // Even with the right ETag, a player is told the name does not exist.
  assert.equal((await conditional(app, "/api/publisher/data/private.flags", player, server.etag!)).status, 404);
  assert.equal((await conditional(app, "/api/publisher/data/news", rival, news.etag!)).status, 404);
  // A list a player gets leaves the hidden name out, so it is not the server's list and its ETag differs.
  const serverList = await conditional(app, "/api/server/publisher/data", { key: A.secret });
  assert.equal((await conditional(app, "/api/publisher/data", player, serverList.etag!)).status, 200);
  // Without a session there is no 304, whatever ETag is sent.
  assert.equal((await conditional(app, "/api/publisher/data/news", { key: A.pub }, news.etag!)).status, 401);
});

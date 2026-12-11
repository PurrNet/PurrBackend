import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, MAX_TICKETS_PER_PLAYER, TICKET_TTL_MS, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqliteTicketStore } from "../src/local/stores.ts";
import type { ObjectStorage } from "../src/ports.ts";

// Server tickets: how a game server learns which player connected. The player's client asks for a ticket
// (POST /api/player/ticket) and hands it to the server with the player id it claims; the server redeems it
// with the project's secret key (POST /api/server/tickets/verify). The player's session never leaves the
// player's device. What is pinned here is everything a ticket must NOT prove.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OTHER_PUBLIC = "pk_pub_other";
const OTHER_SECRET = "sk_other";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

function setup() {
  const db = openDatabase(":memory:");
  let clock = Date.UTC(2026, 10, 17, 12, 0, 0);
  const app = createApp({
    identity: createLocalIdentity({
      db,
      projects: new Map([
        [PUBLIC, "p1"],
        [SECRET, "p1"],
        [ADMIN, "p1"],
        [OTHER_PUBLIC, "p2"],
        [OTHER_SECRET, "p2"],
      ]),
    }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    tickets: createSqliteTicketStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    now: () => new Date(clock),
  });
  return { app, advance: (ms: number) => void (clock += ms) };
}

type Options = { key?: string; session?: string; scope?: string; body?: unknown; raw?: string };

async function call(app: App, method: string, path: string, options: Options = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.7" });
  return { status: response.status, body: (await response.json()) as any };
}

async function signIn(app: App, deviceId: string, options: { key?: string; scope?: string } = {}) {
  const res = await call(app, "POST", "/api/lobby/auth", { ...options, body: { provider: "system-uuid", credentials: { deviceId } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { session: res.body.sessionToken as string, playerId: res.body.playerId as string };
}

async function ticketFor(app: App, player: { session: string }, options: { key?: string; scope?: string } = {}) {
  const res = await call(app, "POST", "/api/player/ticket", { ...options, session: player.session });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.ticket as string;
}

const verify = (app: App, body: unknown, options: { key?: string; scope?: string } = {}) =>
  call(app, "POST", "/api/server/tickets/verify", { key: SECRET, ...options, body });

test("a server learns who connected: a player's ticket proves their id to the project's secret key, once", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");

  const issued = await call(app, "POST", "/api/player/ticket", { session: alice.session });
  assert.equal(issued.status, 200);
  assert.match(issued.body.ticket, /^pt_[A-Za-z0-9_-]{43}$/);
  assert.equal(Date.parse(issued.body.expiresAt) - Date.UTC(2026, 10, 17, 12, 0, 0), TICKET_TTL_MS);
  assert.deepEqual(Object.keys(issued.body).sort(), ["expiresAt", "ticket"], "nothing but the ticket and when it ends");

  const ok = await verify(app, { playerId: alice.playerId, ticket: issued.body.ticket });
  assert.deepEqual([ok.status, ok.body], [200, { valid: true, playerId: alice.playerId }]);

  // Replayed (by the server, or by anyone who saw it on the way): refused.
  const again = await verify(app, { playerId: alice.playerId, ticket: issued.body.ticket });
  assert.deepEqual([again.status, again.body.code], [403, "ticket_rejected"]);
});

test("a ticket never proves another player, and every refusal looks the same", async () => {
  const { app, advance } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");

  // Bob claims to be Alice with his own ticket: refused, and his ticket is not spent by the attempt.
  const bobs = await ticketFor(app, bob);
  const claimed = await verify(app, { playerId: alice.playerId, ticket: bobs });
  assert.deepEqual([claimed.status, claimed.body.code], [403, "ticket_rejected"]);
  assert.equal((await verify(app, { playerId: bob.playerId, ticket: bobs })).status, 200);

  // Unknown, expired: the same answer, word for word, as another player's.
  const unknown = await verify(app, { playerId: alice.playerId, ticket: `pt_${"A".repeat(43)}` });
  const late = await ticketFor(app, alice);
  advance(TICKET_TTL_MS);
  const expired = await verify(app, { playerId: alice.playerId, ticket: late });
  assert.deepEqual(unknown.body, claimed.body);
  assert.deepEqual(expired.body, claimed.body);
});

test("a ticket proves a player only to its own project and scope", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const ticket = await ticketFor(app, alice);

  assert.equal((await verify(app, { playerId: alice.playerId, ticket }, { key: OTHER_SECRET })).body.code, "ticket_rejected");
  assert.equal((await verify(app, { playerId: alice.playerId, ticket }, { scope: "editor" })).body.code, "ticket_rejected");
  // Not spent by those attempts: the right project and scope still redeem it.
  assert.equal((await verify(app, { playerId: alice.playerId, ticket })).status, 200);

  const inEditor = await signIn(app, "alice", { scope: "editor" });
  const editorTicket = await ticketFor(app, inEditor, { scope: "editor" });
  assert.equal((await verify(app, { playerId: inEditor.playerId, ticket: editorTicket })).body.code, "ticket_rejected");
  assert.equal((await verify(app, { playerId: inEditor.playerId, ticket: editorTicket }, { scope: "editor" })).status, 200);
});

test("only a player's session gets a ticket and only the secret key redeems one", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const ticket = await ticketFor(app, alice);

  assert.deepEqual((await call(app, "POST", "/api/player/ticket", {})).body.code, "session_required");
  assert.deepEqual((await call(app, "POST", "/api/player/ticket", { session: "nonsense" })).body.code, "session_invalid");
  for (const key of [SECRET, ADMIN]) {
    const res = await call(app, "POST", "/api/player/ticket", { key, session: alice.session });
    assert.deepEqual([res.status, res.body.code], [403, "public_key_required"], key);
  }
  for (const key of [PUBLIC, ADMIN]) {
    const res = await verify(app, { playerId: alice.playerId, ticket }, { key });
    assert.deepEqual([res.status, res.body.code], [403, "secret_key_required"], key);
  }
  assert.equal((await call(app, "GET", "/api/player/ticket", { session: alice.session })).status, 405);
  assert.equal((await call(app, "GET", "/api/server/tickets/verify", { key: SECRET })).status, 405);
  // Still unspent after all of that.
  assert.equal((await verify(app, { playerId: alice.playerId, ticket })).status, 200);
});

test("a deleted account's tickets prove nothing", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const ticket = await ticketFor(app, alice);
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  assert.equal((await verify(app, { playerId: alice.playerId, ticket })).body.code, "ticket_rejected");

  const bob = await signIn(app, "bob");
  const bobs = await ticketFor(app, bob);
  const path = `/api/server/players/${encodeURIComponent(bob.playerId)}`;
  assert.equal((await call(app, "DELETE", path, { key: SECRET })).status, 200);
  assert.equal((await verify(app, { playerId: bob.playerId, ticket: bobs })).body.code, "ticket_rejected");
});

test("a player holds a bounded number of unused tickets, and the refusal names the limit", async () => {
  const { app, advance } = setup();
  const alice = await signIn(app, "alice");
  for (let i = 0; i < MAX_TICKETS_PER_PLAYER; i++) await ticketFor(app, alice);
  const over = await call(app, "POST", "/api/player/ticket", { session: alice.session });
  assert.deepEqual([over.status, over.body.code, over.body.limit], [403, "ticket_limit", MAX_TICKETS_PER_PLAYER]);
  // Another player is not affected; expired tickets free their place.
  await ticketFor(app, await signIn(app, "bob"));
  advance(TICKET_TTL_MS);
  await ticketFor(app, alice);
});

test("ticket requests take exactly their fields, in their shape", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const ticket = await ticketFor(app, alice);

  const extra = await call(app, "POST", "/api/player/ticket", { session: alice.session, body: { playerId: "steam:1" } });
  assert.deepEqual([extra.status, extra.body.code], [400, "unknown_field"], "a client cannot ask for a ticket for someone else");
  assert.equal((await call(app, "POST", "/api/player/ticket", { session: alice.session, raw: "{}" })).status, 200);
  assert.equal((await call(app, "POST", "/api/player/ticket", { session: alice.session, raw: "not json" })).body.code, "invalid_json");
  assert.equal((await call(app, "POST", "/api/player/ticket", { session: alice.session, raw: "[]" })).body.code, "invalid_body");

  const cases: [unknown, string][] = [
    [{ playerId: alice.playerId }, "invalid_ticket"],
    [{ ticket }, "invalid_player_id"],
    [{ playerId: alice.playerId, ticket: ticket + "x" }, "invalid_ticket"],
    [{ playerId: alice.playerId, ticket: ticket.replace("pt_", "st_") }, "invalid_ticket"],
    [{ playerId: alice.playerId, ticket: 42 }, "invalid_ticket"],
    [{ playerId: "alice", ticket }, "invalid_player_id"],
    [{ playerId: alice.playerId, ticket, ifVersion: 1 }, "unknown_field"],
  ];
  for (const [body, code] of cases) {
    const res = await verify(app, body);
    assert.deepEqual([res.status, res.body.code], [400, code], JSON.stringify(body));
    assert.ok(!JSON.stringify(res.body).includes(ticket), "a refusal never echoes the ticket");
  }
  assert.equal((await verify(app, { playerId: alice.playerId, ticket })).status, 200, "none of those spent it");
});

test("a ticket is issued under the player's write fence, so one decided before a deletion never lands after it", async () => {
  const db = openDatabase(":memory:");
  const real = createSqliteTicketStore(db);
  const fences: unknown[] = [];
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    tickets: {
      ...real,
      issue: (ownerId, playerId, hash, options) => {
        fences.push(options);
        return real.issue(ownerId, playerId, hash, options);
      },
    },
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
  });
  const alice = await signIn(app, "alice");
  assert.equal((await call(app, "POST", "/api/player/ticket", { session: alice.session })).status, 200);
  assert.equal(fences.length, 1);
  const fence = fences[0] as { generation?: string; writeId?: string };
  assert.equal(fence.generation, "", "an id never deleted is generation ''");
  assert.equal(typeof fence.writeId, "string", "the request's write id reaches the store");
});

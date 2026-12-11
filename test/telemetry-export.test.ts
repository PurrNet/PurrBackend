import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePolicyStore, createSqlitePrivacyLog } from "../src/local/stores.ts";
import type { IdentityService, ObjectStorage, ResolveRequest, TelemetryExport } from "../src/ports.ts";
import { createWebsiteIdentity, telemetryExportOf } from "../src/website/identity.ts";

// A player's export includes their events in the project's Telemetry, which the website holds and copies in a job
// (the PurrNet website's player telemetry export). The backend asks with the request's own credentials, under the same rule
// as the account's deletion, passes on only a well-formed answer, and never fails the export when the website is away.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };
const READY = {
  status: "ready",
  requestedAt: "2026-11-23T10:00:00.000Z",
  readyAt: "2026-11-23T10:05:00.000Z",
  expiresAt: "2026-11-30T10:05:00.000Z",
  events: 12,
  bytes: 3400,
  download: `/api/player-exports/telemetry/11111111-2222-4333-8444-555555555555.${"a".repeat(43)}`,
};

function setup(exportTelemetry?: IdentityService["exportTelemetry"]) {
  const db = openDatabase(":memory:");
  const local = createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"]]) });
  const identity: IdentityService = exportTelemetry ? { ...local, exportTelemetry } : local;
  const app: App = createApp({
    identity,
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    privacy: createSqlitePrivacyLog(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
  });
  return app;
}

async function call(app: App, path: string, key: string, session?: string) {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (session) headers["x-player-session"] = session;
  const res = await app.fetch(new Request(`http://backend.test${path}`, { headers }), { address: "203.0.113.9" });
  return { status: res.status, body: (await res.json()) as any };
}

async function signIn(app: App) {
  const res = await app.fetch(
    new Request("http://backend.test/api/lobby/auth", {
      method: "POST",
      headers: { authorization: `Bearer ${PUBLIC}`, "content-type": "application/json" },
      body: JSON.stringify({ provider: "system-uuid", credentials: { deviceId: "alice", displayName: "alice" } }),
    }),
    { address: "203.0.113.9" }
  );
  const body = (await res.json()) as any;
  return { session: body.sessionToken as string, playerId: body.playerId as string };
}

test("a player's export carries the Telemetry part, asked for with their own session; a server's names the player", async () => {
  const asked: (ResolveRequest & { playerId: string })[] = [];
  const app = setup(async (request) => {
    asked.push(request);
    return READY as TelemetryExport;
  });
  const alice = await signIn(app);
  const own = await call(app, "/api/player/export", PUBLIC, alice.session);
  assert.equal(own.status, 200);
  assert.deepEqual(own.body.telemetry, READY);
  assert.deepEqual([asked[0].sessionToken, asked[0].playerId, asked[0].apiKey], [alice.session, alice.playerId, PUBLIC]);
  const server = await call(app, `/api/server/players/${encodeURIComponent(alice.playerId)}/export`, SECRET);
  assert.equal(server.status, 200);
  assert.deepEqual([asked[1].sessionToken, asked[1].playerId, asked[1].apiKey], [null, alice.playerId, SECRET]);
});

test("the website away or refusing never fails the export: its Telemetry part says unavailable; no Telemetry is null", async () => {
  for (const answer of [
    async () => ({ status: 503 as const, error: "down" }),
    async () => {
      throw new Error("boom");
    },
  ]) {
    const app = setup(answer);
    const alice = await signIn(app);
    const res = await call(app, "/api/player/export", PUBLIC, alice.session);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.telemetry, { status: "unavailable" });
  }
  const local = setup();
  const alice = await signIn(local);
  assert.equal((await call(local, "/api/player/export", PUBLIC, alice.session)).body.telemetry, null);
});

test("only a well-formed answer from the website is passed on, its download made a link on the website's address", () => {
  const site = "https://purrnet.test";
  assert.deepEqual(telemetryExportOf(READY, site), { ...READY, download: `${site}${READY.download}` });
  assert.deepEqual(telemetryExportOf({ status: "preparing", requestedAt: READY.requestedAt }, site), { status: "preparing", requestedAt: READY.requestedAt });
  assert.deepEqual(telemetryExportOf({ status: "busy", extra: 1 }, site), { status: "busy" });
  assert.deepEqual(telemetryExportOf({ status: "unavailable" }, site), { status: "unavailable" });
  for (const bad of [
    null,
    { status: "ready" },
    { ...READY, download: "https://evil.test/x" },
    { ...READY, download: "/api/other/route" },
    { ...READY, download: `${READY.download}/../x` },
    { ...READY, events: -1 },
    { status: "preparing" },
    { status: "done" },
  ]) {
    assert.equal(telemetryExportOf(bad, site), null, JSON.stringify(bad));
  }
});

test("the website client sends the shared secret and the credentials, and passes a refusal on", async () => {
  const sent: { url: string; auth: string | null; body: any }[] = [];
  let reply: unknown = { export: READY };
  const identity = createWebsiteIdentity({
    websiteUrl: "https://purrnet.test",
    sharedSecret: "s".repeat(40),
    fetch: (async (url: string | URL, init?: RequestInit) => {
      sent.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
      return Response.json(reply);
    }) as typeof fetch,
  });
  const request = { apiKey: PUBLIC, scope: "production", sessionToken: "tok", playerId: "device:a" };
  const ready = await identity.exportTelemetry!(request);
  assert.equal((ready as { download: string }).download, `https://purrnet.test${READY.download}`);
  assert.deepEqual([sent[0].url, sent[0].auth, sent[0].body], ["https://purrnet.test/api/internal/backend/telemetry-export", `Bearer ${"s".repeat(40)}`, request]);
  reply = { refused: { status: 401, error: "Invalid or expired player session" } };
  assert.deepEqual(await identity.exportTelemetry!(request), { status: 401, error: "Invalid or expired player session", code: undefined });
  reply = { export: { status: "ready", download: "https://evil.test" } };
  assert.equal(((await identity.exportTelemetry!(request)) as { status: number }).status, 503);
});

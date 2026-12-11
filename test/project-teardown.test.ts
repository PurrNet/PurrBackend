import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { sweepHostedFunctions } from "../src/hosting/sweep.ts";
import { hostedFunctionName } from "../src/hosting/owner-name.ts";
import { createSqliteEventStore } from "../src/local/events.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createSqliteProjectPurge } from "../src/local/project-purge.ts";
import { createSqliteScheduleStore } from "../src/local/schedules.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqliteBanStore,
  createSqliteConfigLog,
  createSqliteEntityStore,
  createSqliteFriendStore,
  createSqliteFunctionSettingsStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
  createSqliteStatsStore,
  createSqliteTicketStore,
} from "../src/local/stores.ts";
import { HostingPlatformError, type FunctionSettingsStore, type HostingPlatform, type IdentityService, type ObjectStorage } from "../src/ports.ts";

// Teardown when the website purges a project: the website tells the backend with its
// shared secret, and the backend clears every scope's hosted state of that project, so the daily sweep stops keeping
// its function. Every row of every scope of the project goes too,
// players' data, files' bytes and the records that otherwise outlive an account included: a purged project never comes
// back. In bounded calls the website repeats until the answer is 200.

const WEBSITE_SECRET = "w".repeat(48);
const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const P10_PUBLIC = "pk_pub_p10";
const P10_SECRET = "sk_p10";

const ROW = { registry: null, signingKeys: "sealed", deployTrust: null, hostedVersions: '{"versions":[]}', secrets: "sealed", hosting: '{"on":true}' };

async function seed(settings: FunctionSettingsStore, owner: string, hosted = true) {
  const saved = await settings.put(owner, { ...ROW, hostedVersions: hosted ? ROW.hostedVersions : null }, { at: "2026-12-04T00:00:00.000Z", expected: null });
  assert.ok(saved);
}

/** Object storage in memory: what a purge must leave empty of the project's bytes. */
function memoryStorage(): ObjectStorage & { objects: Map<string, Buffer> } {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    describe: () => "memory",
    put: async (key, data) => void objects.set(key, Buffer.from(data)),
    get: async (key) => objects.get(key) ?? null,
    del: async (keys) => {
      for (const key of keys) objects.delete(key);
    },
  };
}

function setup(options: { websiteSecret?: string | null; purge?: boolean; limits?: Partial<typeof DEFAULT_LIMITS>; platform?: HostingPlatform } = {}) {
  const db = openDatabase(":memory:");
  // Everything in one database, as a deployment has it: the purge reaches every row of it.
  const settings = createSqliteFunctionSettingsStore(db);
  const schedules = createSqliteScheduleStore(db);
  const events = createSqliteEventStore(db);
  const storage = memoryStorage();
  const local = createLocalIdentity({
    db,
    projects: new Map([
      [PUBLIC, "p1"],
      [SECRET, "p1"],
      [ADMIN, "p1"],
      [P10_PUBLIC, "p10"],
      [P10_SECRET, "p10"],
    ]),
  });
  const resolved: string[] = [];
  const identity: IdentityService = {
    ...local,
    resolve: async (request) => {
      resolved.push(request.apiKey);
      return local.resolve(request);
    },
  };
  const app = createApp({
    identity,
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    privacy: createSqlitePrivacyLog(db),
    configLog: createSqliteConfigLog(db),
    tickets: createSqliteTicketStore(db),
    bans: createSqliteBanStore(db),
    stats: createSqliteStatsStore(db),
    friends: createSqliteFriendStore(db),
    entities: createSqliteEntityStore(db),
    storage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    ...(options.websiteSecret === null ? {} : { websiteSecret: options.websiteSecret ?? WEBSITE_SECRET }),
    ...(options.purge === false ? {} : { projectPurge: createSqliteProjectPurge(db) }),
    functions: {
      key: Buffer.alloc(32, 7),
      settings,
      schedules,
      events,
      http: async () => {
        throw new Error("no endpoint here");
      },
      ...(options.platform ? { platform: options.platform } : {}),
    },
  });
  return { app, db, settings, schedules, events, storage, resolved };
}

/** Rows of `owner`-ids matching `match`, in every table that has an owner id. */
function rowsWhere(db: ReturnType<typeof openDatabase>, match: (owner: string) => boolean): Record<string, number> {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);
  const counts: Record<string, number> = {};
  for (const name of names) {
    if (!(db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]).some((c) => c.name === "owner_id")) continue;
    const owners = db.prepare(`SELECT owner_id FROM "${name}"`).all() as { owner_id: string }[];
    const n = owners.filter((r) => match(r.owner_id)).length;
    if (n > 0) counts[name] = n;
  }
  return counts;
}
const ofP1 = (owner: string) => owner === "project:p1" || owner.startsWith("project:p1:");
const ofP10 = (owner: string) => owner === "project:p10" || owner.startsWith("project:p10:");

async function call(app: App, method: string, path: string, options: { key: string; session?: string; scope?: string; body?: unknown; raw?: string }) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.9" });
  const text = await response.text();
  assert.ok(response.status < 300, `${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

/** Two players of the project in `scope`, with values, a file, a ticket, a friend request, a block and an export. */
async function players(app: App, key: string, secret: string, scope: string) {
  const signIn = async (deviceId: string) =>
    (await call(app, "POST", "/api/lobby/auth", { key, scope, body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } })) as {
      sessionToken: string;
      playerId: string;
    };
  const a = await signIn(`${scope}-a`);
  const b = await signIn(`${scope}-b`);
  for (const p of [a, b]) {
    await call(app, "PUT", "/api/player/data/save", { key, scope, session: p.sessionToken, body: { value: { level: 3 } } });
    await call(app, "PUT", "/api/player/files/avatar.png", { key, scope, session: p.sessionToken, raw: "png bytes" });
    await call(app, "POST", "/api/player/ticket", { key, scope, session: p.sessionToken, body: {} });
    await call(app, "GET", "/api/player/export", { key, scope, session: p.sessionToken });
  }
  await call(app, "PUT", `/api/player/friends/${b.playerId}`, { key, scope, session: a.sessionToken, body: {} });
  await call(app, "PUT", `/api/player/blocked/${a.playerId}`, { key, scope, session: b.sessionToken, body: {} });
  await call(app, "PUT", "/api/server/project/data/motd", { key: secret, scope, body: { value: "hello" } });
  // A third player who is blocked and then deletes their account: their deletion record and the kept block outlive them.
  const c = await signIn(`${scope}-c`);
  await call(app, "PUT", `/api/player/blocked/${c.playerId}`, { key, scope, session: b.sessionToken, body: {} });
  await call(app, "DELETE", "/api/player", { key, scope, session: c.sessionToken });
}

async function teardownUntilDone(app: App, projectId: string, max = 50) {
  for (let i = 0; i < max; i++) {
    await app.removeDueObjects();
    const res = await teardown(app, { projectId });
    if (res.status === 200) return { res, calls: i + 1 };
    assert.equal(res.status, 202, res.text);
  }
  throw new Error("the teardown never finished");
}

async function teardown(app: App, body: unknown, options: { secret?: string | null; method?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.secret !== null) headers.authorization = `Bearer ${options.secret ?? WEBSITE_SECRET}`;
  const response = await app.fetch(
    new Request("http://backend.test/api/internal/projects/teardown", {
      method: options.method ?? "POST",
      headers,
      body: options.method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    { address: "203.0.113.9" }
  );
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as any, text };
}

test("the website's teardown clears every hosted scope of the project, and only that project's", async () => {
  const { app, settings } = setup();
  await seed(settings, "project:p1:scope:production");
  await seed(settings, "project:p1:scope:staging");
  await seed(settings, "project:p10:scope:production"); // a project id that starts with the same characters
  await seed(settings, "project:p2:scope:production");
  const res = await teardown(app, { projectId: "p1" });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { projectId: "p1", cleared: ["production", "staging"], remaining: 0 });
  assert.equal(await settings.get("project:p1:scope:production"), null, "registry, versions, hosting, keys and secrets gone");
  assert.equal(await settings.get("project:p1:scope:staging"), null);
  assert.deepEqual((await settings.hostedOwners()).sort(), ["project:p10:scope:production", "project:p2:scope:production"]);
});

test("after the teardown the daily sweep no longer keeps the project's function, so it is capped then deleted", async () => {
  const { app, settings } = setup();
  await seed(settings, "project:p1:scope:production");
  await seed(settings, "project:p2:scope:production");
  const kept: string[][] = [];
  const platform = { sweep: async (names: string[]) => { kept.push(names); return { capped: [], deleted: [], restored: [] }; } };
  await sweepHostedFunctions(settings, platform as never);
  assert.ok(kept[0].includes(hostedFunctionName("project:p1:scope:production")));
  assert.equal((await teardown(app, { projectId: "p1" })).status, 200);
  await sweepHostedFunctions(settings, platform as never);
  assert.deepEqual(kept[1], [hostedFunctionName("project:p2:scope:production")]);
});

/** A hosting platform that records which functions it was asked to delete, and fails for the names in `failing`. */
function deletingPlatform(failing: (name: string) => boolean = () => false) {
  const deleted: string[] = [];
  const platform: HostingPlatform = {
    publish: async () => {
      throw new HostingPlatformError();
    },
    deleteVersions: async () => {},
    baseline: () => 1,
    deleteFunction: async (name: string) => {
      deleted.push(name);
      if (failing(name)) throw new HostingPlatformError();
    },
  } as HostingPlatform;
  return { platform, deleted };
}

test("the teardown asks the hosting account to delete each torn-down scope's function at once, and no other", async () => {
  const { platform, deleted } = deletingPlatform();
  const { app, settings } = setup({ platform });
  await seed(settings, "project:p1:scope:production");
  await seed(settings, "project:p1:scope:staging");
  await seed(settings, "project:p1:scope:own-endpoint", false);
  await seed(settings, "project:p10:scope:production");
  await seed(settings, "project:p2:scope:production");
  const res = await teardown(app, { projectId: "p1" });
  assert.deepEqual([res.status, res.body], [200, { projectId: "p1", cleared: ["production", "staging"], remaining: 0 }], res.text);
  // The names are the backend's own, made from the owner ids it tore down: never anything the request carried.
  assert.deepEqual(deleted.sort(), [hostedFunctionName("project:p1:scope:production"), hostedFunctionName("project:p1:scope:staging")].sort());
  // Sent again, nothing is hosted any more: nothing more is asked.
  assert.equal((await teardown(app, { projectId: "p1" })).status, 200);
  assert.equal(deleted.length, 2);
});

// The website
// holds the project read-only by a 10-minute lease on each teardown call, so a call must never outlive it. Past
// `teardownDeadlineMs` no new work starts: 202 with what is left, and the next call goes on.
test("a teardown call starts no new work past its deadline: 202 with what is left, and the next calls finish it", async () => {
  const deleted: string[] = [];
  const platform = {
    publish: async () => {
      throw new HostingPlatformError();
    },
    deleteVersions: async () => {},
    baseline: () => 1,
    deleteFunction: async (name: string) => {
      deleted.push(name);
      await new Promise((resolve) => setTimeout(resolve, 150));
    },
  } as HostingPlatform;
  const { app, settings } = setup({ platform, limits: { teardownDeadlineMs: 100 } });
  for (const scope of ["a", "b", "c"]) await seed(settings, `project:p1:scope:${scope}`);
  const started = Date.now();
  const first = await teardown(app, { projectId: "p1" });
  const took = Date.now() - started;
  assert.equal(first.status, 202, first.text);
  assert.ok(first.body.cleared.length < 3, first.text);
  assert.ok(first.body.remaining > 0, first.text);
  assert.ok(took < 400, `${took} ms: nothing new started past the deadline`);
  const { res } = await teardownUntilDone(app, "p1");
  assert.deepEqual(res.body.remaining, 0);
  assert.equal(deleted.length, 3, "each scope's function once");
});

test("a teardown call's row deletion stops at its deadline too, between batches", async () => {
  const { app } = setup({ limits: { teardownDeadlineMs: 1 } });
  await players(app, PUBLIC, SECRET, "production");
  await players(app, PUBLIC, SECRET, "staging");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const first = await teardown(app, { projectId: "p1" });
  assert.equal(first.status, 202, first.text);
  assert.ok(first.body.remaining > 0, first.text);
  const { res } = await teardownUntilDone(app, "p1", 500);
  assert.equal(res.body.remaining, 0);
});

// A function the hosting account could not delete used to be forgotten (its
// settings row deleted) and the teardown answered 200 `remaining: 0`, so the website promised erasure while the code and
// its versions were still hosted. A failed deletion keeps its row, so the next call tries it again, and the answer
// stays 202 with something left until the function is gone.
test("a function the hosting account cannot delete keeps its row and the teardown unfinished (202) until it is deleted", async () => {
  const failingName = hostedFunctionName("project:p1:scope:production");
  let failing = true;
  const { platform, deleted } = deletingPlatform((name) => failing && name === failingName);
  const { app, settings } = setup({ platform });
  await seed(settings, "project:p1:scope:production");
  await seed(settings, "project:p1:scope:staging");
  await players(app, PUBLIC, SECRET, "production");
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  let res;
  try {
    res = await teardown(app, { projectId: "p1" });
  } finally {
    console.error = original;
  }
  assert.equal(res.status, 202, res.text);
  assert.deepEqual(res.body.cleared, ["staging"], res.text);
  assert.ok(res.body.remaining > 0, res.text);
  assert.equal(deleted.length, 2, "the other scope's function is still asked for");
  assert.ok(await settings.get("project:p1:scope:production"), "the row naming the function stays, so the next call retries it");
  assert.equal(await settings.get("project:p1:scope:staging"), null);
  assert.deepEqual(await settings.hostedOwners(), ["project:p1:scope:production"]);
  assert.ok(logged.some((line) => line.includes(failingName)), logged.join("\n"));
  assert.ok(!logged.some((line) => line.includes(WEBSITE_SECRET)));
  // Sent again while it still fails: still not done, never a 200.
  const again = await teardown(app, { projectId: "p1" });
  assert.equal(again.status, 202, again.text);
  assert.ok(again.body.remaining > 0, again.text);
  // Once the hosting account deletes it, the teardown goes on to the end.
  failing = false;
  const { res: done } = await teardownUntilDone(app, "p1");
  assert.equal(done.body.remaining, 0);
  assert.equal(await settings.get("project:p1:scope:production"), null);
  assert.equal(deleted.filter((name) => name === failingName).length, 3, "asked again on each call until it was deleted");
});

// The owners used to be tried in the same sorted order on every call, so a
// first scope whose deletion kept failing slowly (the deployer's 60 s timeout) used up each call's deadline and the
// later scopes were never reached. A scope not tried yet, or the one that failed longest ago, now goes first.
test("a scope whose deletion keeps failing slowly does not keep the later scopes from being torn down", async () => {
  const stuck = hostedFunctionName("project:p1:scope:a");
  const deleted: string[] = [];
  const platform = {
    publish: async () => {
      throw new HostingPlatformError();
    },
    deleteVersions: async () => {},
    baseline: () => 1,
    deleteFunction: async (name: string) => {
      deleted.push(name);
      if (name === stuck) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        throw new HostingPlatformError();
      }
    },
  } as HostingPlatform;
  const { app, settings } = setup({ platform, limits: { teardownDeadlineMs: 30 } });
  for (const scope of ["a", "b", "c"]) await seed(settings, `project:p1:scope:${scope}`);
  const original = console.error;
  console.error = () => {};
  try {
    for (let i = 0; i < 4; i++) assert.equal((await teardown(app, { projectId: "p1" })).status, 202);
  } finally {
    console.error = original;
  }
  assert.deepEqual(await settings.hostedOwners(), ["project:p1:scope:a"], "the later scopes were torn down");
  assert.ok(deleted.includes(hostedFunctionName("project:p1:scope:b")));
  assert.ok(deleted.includes(hostedFunctionName("project:p1:scope:c")));
  assert.ok(deleted.filter((name) => name === stuck).length >= 1, "the failing one is still asked again");
});

test("within its deadline a call goes on past a failed deletion to the other scopes", async () => {
  const stuck = hostedFunctionName("project:p1:scope:a");
  const { platform, deleted } = deletingPlatform((name) => name === stuck);
  const { app, settings } = setup({ platform });
  for (const scope of ["a", "b", "c"]) await seed(settings, `project:p1:scope:${scope}`);
  const original = console.error;
  console.error = () => {};
  let res;
  try {
    res = await teardown(app, { projectId: "p1" });
  } finally {
    console.error = original;
  }
  assert.equal(res.status, 202, res.text);
  assert.deepEqual(res.body.cleared, ["b", "c"]);
  assert.equal(deleted.length, 3);
});

test("the hosted scopes' schedules and rules stop with them; another project's stay", async () => {
  const { app, settings, schedules, events } = setup();
  for (const owner of ["project:p1:scope:production", "project:p2:scope:production"]) {
    await seed(settings, owner);
    const [projectId, scope] = [owner.split(":")[1], "production"];
    const at = { at: "2026-12-04T00:00:00.000Z", expected: null };
    assert.ok(await schedules.put(owner, { schedules: '{"version":1,"schedules":[]}', projectId, scope, states: [{ name: "tick", nextRunAt: "2026-12-05T00:00:00.000Z" }] }, at));
    assert.ok(await events.putRules(owner, { rules: '{"version":1,"rules":[]}', projectId, scope, names: ["every"] }, at));
  }
  assert.equal((await teardown(app, { projectId: "p1" })).status, 200);
  assert.equal(await schedules.get("project:p1:scope:production"), null);
  assert.equal(await events.getRules("project:p1:scope:production"), null);
  assert.ok(await schedules.get("project:p2:scope:production"));
  assert.ok(await events.getRules("project:p2:scope:production"));
});

test("a teardown is safe to send again: a project with nothing hosted left answers 200 with nothing cleared", async () => {
  const { app, settings } = setup();
  await seed(settings, "project:p1:scope:production");
  assert.deepEqual((await teardown(app, { projectId: "p1" })).body.cleared, ["production"]);
  const again = await teardown(app, { projectId: "p1" });
  assert.deepEqual([again.status, again.body], [200, { projectId: "p1", cleared: [], remaining: 0 }]);
  assert.deepEqual((await teardown(app, { projectId: "never-had-one" })).body.cleared, []);
});

test("a studio's own endpoint in another scope is not hosted code, but it is the purged project's: it goes too", async () => {
  const { app, settings } = setup();
  await seed(settings, "project:p1:scope:production");
  await seed(settings, "project:p1:scope:own-endpoint", false);
  await seed(settings, "project:p10:scope:own-endpoint", false);
  const res = await teardown(app, { projectId: "p1" });
  assert.deepEqual(res.body.cleared, ["production"], "only hosted scopes are named as torn down");
  assert.equal(await settings.get("project:p1:scope:own-endpoint"), null);
  assert.ok(await settings.get("project:p10:scope:own-endpoint"));
});

test("a purged project's players go with it: every scope's rows and file bytes, and nothing of another project", async () => {
  const { app, db, storage } = setup();
  for (const scope of ["production", "staging"]) {
    await players(app, PUBLIC, SECRET, scope);
    await players(app, P10_PUBLIC, P10_SECRET, scope);
  }
  const p1Before = rowsWhere(db, ofP1);
  const p10Before = rowsWhere(db, ofP10);
  // Values, files, tickets, friends, blocks, project data, sessions and accounts, the privacy log: many kinds.
  assert.ok(Object.keys(p1Before).length >= 8, JSON.stringify(p1Before));
  assert.deepEqual(Object.keys(p10Before).sort(), Object.keys(p1Before).sort());
  assert.equal(storage.objects.size, 8, "two files in two scopes of two projects");
  const { res } = await teardownUntilDone(app, "p1");
  assert.deepEqual(res.body, { projectId: "p1", cleared: [], remaining: 0 });
  assert.deepEqual(rowsWhere(db, ofP1), {}, "nothing of p1 is left anywhere");
  assert.deepEqual(rowsWhere(db, ofP10), p10Before, "p10 (an id that starts the same) is untouched");
  assert.equal(storage.objects.size, 4, "p1's bytes are gone, p10's kept");
  assert.equal((db.prepare("SELECT count(*) AS n FROM project_file_bytes WHERE project = 'p1'").get() as { n: number }).n, 0);
  // The records that outlive one account (its deletion record, other players' kept blocks of it) went with the project:
  // it never comes back, so there is nothing for them to guard.
  assert.ok(p1Before.privacy_log > 0 && p1Before.player_blocks_kept > 0, JSON.stringify(p1Before));
});

// A file row from before scopes (owner `project:<id>`, which the purge
// matches) queued its object, but the sweep derived keys only from scoped owners, so it stayed queued and the teardown
// answered 202 for ever. Such a row was the default scope's (the only scope there was): its key is that scope's.
test("a purge of a file row from before scopes removes its bytes and finishes", async () => {
  const { app, db, storage } = setup();
  await players(app, PUBLIC, SECRET, "production");
  await players(app, P10_PUBLIC, P10_SECRET, "production");
  for (const table of ["player_files", "file_objects_pending"]) {
    db.prepare(`UPDATE ${table} SET owner_id = 'project:p1' WHERE owner_id = 'project:p1:scope:production'`).run();
  }
  assert.equal((db.prepare("SELECT count(*) AS n FROM player_files WHERE owner_id = 'project:p1'").get() as { n: number }).n, 2);
  assert.equal(storage.objects.size, 4);
  const { res } = await teardownUntilDone(app, "p1");
  assert.deepEqual(res.body, { projectId: "p1", cleared: [], remaining: 0 });
  assert.deepEqual(rowsWhere(db, ofP1), {}, "nothing of p1 is left anywhere");
  assert.equal(storage.objects.size, 2, "p1's bytes are gone, p10's kept");
  assert.ok([...storage.objects.keys()].every((key) => key.startsWith("players/p10/")));
});

test("a purge is done in bounded calls: 202 with what is left, until the answer is 200 with nothing left", async () => {
  const { app } = setup({ limits: { teardownRowsPerCall: 5 } });
  await players(app, PUBLIC, SECRET, "production");
  const first = await teardown(app, { projectId: "p1" });
  assert.equal(first.status, 202, first.text);
  assert.equal(first.body.projectId, "p1");
  assert.ok(first.body.remaining > 0);
  const { res, calls } = await teardownUntilDone(app, "p1");
  assert.equal(res.body.remaining, 0);
  assert.ok(calls > 1, `${calls} calls`);
});

test("without a purge for its database the teardown never answers 200: the website keeps asking", async () => {
  const { app, settings } = setup({ purge: false });
  await seed(settings, "project:p1:scope:production");
  const res = await teardown(app, { projectId: "p1" });
  assert.deepEqual([res.status, res.body.code], [503, "purge_unavailable"], res.text);
});

test("only the website's shared secret is taken, compared before anything is read; no key does it and none is sent on", async () => {
  const { app, settings, resolved } = setup();
  await seed(settings, "project:p1:scope:production");
  for (const secret of [null, "", "w".repeat(47), "w".repeat(49), PUBLIC, SECRET, ADMIN]) {
    const res = await teardown(app, { projectId: "p1" }, { secret });
    assert.deepEqual([res.status, res.body.code], [401, "website_secret_invalid"], `${secret}: ${res.text}`);
    assert.ok(!res.text.includes(WEBSITE_SECRET));
  }
  assert.deepEqual(resolved, [], "the identity service is never asked");
  assert.ok(await settings.get("project:p1:scope:production"), "nothing cleared");
});

test("a deployment without website identity takes no internal call at all", async () => {
  const { app, settings } = setup({ websiteSecret: null });
  await seed(settings, "project:p1:scope:production");
  for (const secret of [WEBSITE_SECRET, ADMIN]) {
    const res = await teardown(app, { projectId: "p1" }, { secret });
    assert.deepEqual([res.status, res.body.code], [503, "internal_unavailable"], res.text);
  }
  assert.ok(await settings.get("project:p1:scope:production"));
});

test("the project id comes from the authenticated body alone, read strictly", async () => {
  const { app } = setup();
  const cases: [unknown, number, string][] = [
    [{}, 400, "invalid_project_id"],
    [{ projectId: "" }, 400, "invalid_project_id"],
    [{ projectId: "p1:scope:x" }, 400, "invalid_project_id"],
    [{ projectId: "p".repeat(65) }, 400, "invalid_project_id"],
    [{ projectId: 5 }, 400, "invalid_project_id"],
    [{ projectId: "p1", scope: "production" }, 400, "unknown_field"],
    ["[1]", 400, "invalid_body"],
    ["nope", 400, "invalid_json"],
  ];
  for (const [body, status, code] of cases) {
    const res = await teardown(app, body);
    assert.deepEqual([res.status, res.body.code], [status, code], `${JSON.stringify(body)}: ${res.text}`);
  }
  assert.equal((await teardown(app, null, { method: "GET" })).status, 405);
});

test("a store that cannot answer fails the teardown as ours, so the website tries again", async () => {
  const { app, settings } = setup();
  settings.hostedOwners = async () => {
    throw new Error("down");
  };
  const res = await teardown(app, { projectId: "p1" });
  assert.equal(res.status, 500, res.text);
  assert.equal(res.body.code, "internal_error");
});

// A publisher's data (`publisher:<id>:scope:<scope>`) belongs to no project, so a project's teardown never reaches it.
// The publisher is a website account: when it is deleted the website asks for its data to go.

async function publisherTeardown(app: App, body: unknown, options: { secret?: string | null; method?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.secret !== null) headers.authorization = `Bearer ${options.secret ?? WEBSITE_SECRET}`;
  const response = await app.fetch(
    new Request("http://backend.test/api/internal/publishers/teardown", {
      method: options.method ?? "POST",
      headers,
      body: options.method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    { address: "203.0.113.9" }
  );
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as any, text };
}

async function publisherRows(db: ReturnType<typeof openDatabase>, owners: string[], each: number) {
  const data = createSqlitePlayerDataStore(db);
  for (const owner of owners) {
    for (let i = 0; i < each; i++) {
      const set = await data.set(owner, ":publisher", `key-${i}`, '{"v":1}', { maxKeys: 100, generation: "", writeId: "w" });
      assert.equal(set.ok, true);
    }
  }
}

const ofPublisherU1 = (owner: string) => owner.startsWith("publisher:u_1:");

test("a deleted account's publisher data goes on the website's word: every scope, in bounded calls, and nothing else", async () => {
  const { app, db } = setup({ limits: { teardownRowsPerCall: 3 } });
  await publisherRows(db, ["publisher:u_1:scope:production", "publisher:u_1:scope:staging"], 4);
  await publisherRows(db, ["publisher:u_10:scope:production", "publisher:u_2:scope:production", "project:u_1:scope:production"], 2);
  await players(app, PUBLIC, SECRET, "production");
  const others = rowsWhere(db, (owner) => !ofPublisherU1(owner));
  const first = await publisherTeardown(app, { publisherId: "u_1" });
  assert.deepEqual([first.status, first.body], [202, { publisherId: "u_1", remaining: 5 }], first.text);
  let last = first;
  for (let i = 0; i < 10 && last.status === 202; i++) last = await publisherTeardown(app, { publisherId: "u_1" });
  assert.deepEqual([last.status, last.body], [200, { publisherId: "u_1", remaining: 0 }], last.text);
  assert.deepEqual(rowsWhere(db, ofPublisherU1), {}, "nothing of the publisher is left");
  assert.deepEqual(rowsWhere(db, (owner) => !ofPublisherU1(owner)), others, "another publisher's (u_10 starts the same) and the projects' rows stay");
  const again = await publisherTeardown(app, { publisherId: "u_1" });
  assert.deepEqual([again.status, again.body], [200, { publisherId: "u_1", remaining: 0 }], "safe to send again");
});

test("a publisher's teardown takes the website's shared secret alone, and its id strictly from the body", async () => {
  const { app, db, resolved } = setup();
  await publisherRows(db, ["publisher:u_1:scope:production"], 2);
  for (const secret of [null, "", "w".repeat(47), PUBLIC, SECRET, ADMIN]) {
    const res = await publisherTeardown(app, { publisherId: "u_1" }, { secret });
    assert.deepEqual([res.status, res.body.code], [401, "website_secret_invalid"], `${secret}: ${res.text}`);
  }
  assert.deepEqual(resolved, [], "the identity service is never asked");
  const cases: [unknown, number, string][] = [
    [{}, 400, "invalid_publisher_id"],
    [{ publisherId: "" }, 400, "invalid_publisher_id"],
    [{ publisherId: "u_1:scope:production" }, 400, "invalid_publisher_id"],
    [{ publisherId: "u".repeat(65) }, 400, "invalid_publisher_id"],
    [{ publisherId: 5 }, 400, "invalid_publisher_id"],
    [{ publisherId: "u_1", projectId: "p1" }, 400, "unknown_field"],
    ["nope", 400, "invalid_json"],
  ];
  for (const [body, status, code] of cases) {
    const res = await publisherTeardown(app, body);
    assert.deepEqual([res.status, res.body.code], [status, code], `${JSON.stringify(body)}: ${res.text}`);
  }
  assert.equal((await publisherTeardown(app, null, { method: "GET" })).status, 405);
  assert.equal(rowsWhere(db, ofPublisherU1).player_data, 2, "nothing was erased by a refused call");
  const none = setup({ websiteSecret: null });
  const off = await publisherTeardown(none.app, { publisherId: "u_1" });
  assert.deepEqual([off.status, off.body.code], [503, "internal_unavailable"], off.text);
  const noPurge = setup({ purge: false });
  const unable = await publisherTeardown(noPurge.app, { publisherId: "u_1" });
  assert.deepEqual([unable.status, unable.body.code], [503, "purge_unavailable"], "never a 200 the website would take as done");
});

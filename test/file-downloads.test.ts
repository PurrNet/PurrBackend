import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App, type Limits } from "../src/app.ts";
import { createFileDownloadBudget } from "../src/file-downloads.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createSqliteProjectPurge } from "../src/local/project-purge.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import * as localStores from "../src/local/stores.ts";
import type { ObjectStorage } from "../src/ports.ts";

// A project's file downloads per UTC month (README, "Default limits"): every file body served counts, whatever the
// route, the scope or the key; past the fair-use budget, 429 `file_download_budget_exceeded` until the month turns.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const OTHER = "pk_pub_other";

type CountingStorage = ObjectStorage & { gets: number };

function countingStorage(): CountingStorage {
  const objects = new Map<string, Buffer>();
  return {
    gets: 0,
    describe: () => "memory",
    async put(key, data) {
      objects.set(key, data);
    },
    async get(key) {
      this.gets++;
      return objects.get(key) ?? null;
    },
    async del(keys) {
      for (const key of keys) objects.delete(key);
    },
    async delStrict(keys) {
      for (const key of keys) objects.delete(key);
    },
  };
}

function setup(limits: Partial<Limits>, clock: { at: Date }) {
  const db = openDatabase(":memory:");
  const storage = countingStorage();
  // The SQLite counter once it exists; before it, nothing is given and the app has none of its own.
  const createDownloads = (localStores as Record<string, unknown>).createSqliteFileDownloadStore as
    | ((db: unknown) => unknown)
    | undefined;
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [OTHER, "p2"]]), now: () => clock.at }),
    data: localStores.createSqlitePlayerDataStore(db),
    files: localStores.createSqlitePlayerFileIndex(db),
    ...(createDownloads ? { fileDownloads: createDownloads(db) } : {}),
    storage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...limits },
    now: () => clock.at,
  } as Parameters<typeof createApp>[0]);
  return { app, storage, db };
}

async function call(app: App, method: string, path: string, options: { key?: string; session?: string; scope?: string; raw?: Buffer; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}`, ...options.headers };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body: options.raw ? new Uint8Array(options.raw) : undefined }), {
    address: "203.0.113.7",
  });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  // A file's body is read to the end, as a client does: until then it holds its place in flight.
  const body = isJson ? await response.json() : (await response.arrayBuffer(), null);
  return { status: response.status, headers: response.headers, body: body as any };
}

async function signIn(app: App, deviceId: string, options: { scope?: string; key?: string } = {}): Promise<{ session: string; playerId: string }> {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}`, "content-type": "application/json" };
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const response = await app.fetch(
    new Request("http://backend.test/api/lobby/auth", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "system-uuid", credentials: { deviceId } }),
    }),
    { address: "203.0.113.7" }
  );
  const body = (await response.json()) as any;
  assert.equal(response.status, 200, JSON.stringify(body));
  return { session: body.sessionToken, playerId: body.playerId };
}

async function upload(app: App, session: string, name: string, size: number, options: { scope?: string; key?: string } = {}) {
  const put = await call(app, "PUT", `/api/player/files/${name}?visibility=public`, { session, raw: Buffer.alloc(size, 7), ...options });
  assert.equal(put.status, 200, JSON.stringify(put.body));
}

/** Flushes the app's counts when it has a counter to flush to (code from before it has none). */
async function flush(app: App): Promise<void> {
  await (app as App & { flushFileDownloads?: () => Promise<void> }).flushFileDownloads?.();
}

test("file downloads past a project's monthly budget are refused 429 before storage is read, every route and scope together", async () => {
  const clock = { at: new Date("2026-12-15T12:00:00.000Z") };
  // 24 bytes: exactly three 8-byte files. A download is admitted only while it fits whole.
  const { app, storage } = setup({ maxFileBytes: 8, maxFileDownloadBytesPerProjectMonth: 24 } as Partial<Limits>, clock);
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob", { scope: "editor" });
  const carol = await signIn(app, "carol");
  await upload(app, alice.session, "a", 8);
  await upload(app, bob.session, "b", 8, { scope: "editor" });

  // A player's own file, another scope's, and a game server's read with the secret key: 24 bytes, all of project p1.
  assert.equal((await call(app, "GET", "/api/player/files/a", { session: alice.session })).status, 200);
  assert.equal((await call(app, "GET", "/api/player/files/b", { session: bob.session, scope: "editor" })).status, 200);
  assert.equal((await call(app, "GET", `/api/server/players/${encodeURIComponent(alice.playerId)}/files/a`, { key: SECRET })).status, 200);

  const getsBefore = storage.gets;
  const refused = await call(app, "GET", `/api/players/${encodeURIComponent(alice.playerId)}/files/a`, { session: carol.session });
  assert.equal(refused.status, 429, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "file_download_budget_exceeded");
  assert.equal(refused.body.limit, 24);
  assert.equal(refused.body.resetsAt, "2027-01-01T00:00:00.000Z");
  const untilJanuary = (Date.parse("2027-01-01T00:00:00.000Z") - clock.at.getTime()) / 1000;
  assert.equal(refused.headers.get("retry-after"), String(untilJanuary));
  assert.equal(refused.body.retry_after_seconds, untilJanuary);
  // What happened, the limit, when it resets, that it is a fair-use safety limit, and whom to write to.
  assert.match(refused.body.error, /downloads/);
  assert.match(refused.body.error, /24 bytes/);
  assert.match(refused.body.error, /2027-01-01T00:00:00\.000Z/);
  assert.match(refused.body.error, /fair-use safety limit/);
  assert.match(refused.body.error, /hi@purrnet\.dev/);
  assert.equal(storage.gets, getsBefore, "the refusal is decided before the object is read from storage");

  // Every route of the project is refused now, the server's too; another project's budget is its own.
  assert.equal((await call(app, "GET", "/api/player/files/a", { session: alice.session })).status, 429);
  assert.equal((await call(app, "GET", `/api/server/players/${encodeURIComponent(alice.playerId)}/files/a`, { key: SECRET })).status, 429);
  const dave = await signIn(app, "dave", { key: OTHER });
  await upload(app, dave.session, "d", 8, { key: OTHER });
  assert.equal((await call(app, "GET", "/api/player/files/d", { session: dave.session, key: OTHER })).status, 200);
  // Uploads, lists and deletes are not downloads.
  assert.equal((await call(app, "GET", "/api/player/files", { session: alice.session })).status, 200);
  await upload(app, alice.session, "c", 8);
});

test("file downloads: a 304 counts nothing toward the month's budget, and a HEAD serves no body", async () => {
  const clock = { at: new Date("2026-12-15T12:00:00.000Z") };
  const { app } = setup({ maxFileBytes: 8, maxFileDownloadBytesPerProjectMonth: 8 } as Partial<Limits>, clock);
  const alice = await signIn(app, "alice");
  await upload(app, alice.session, "a", 8);
  const etag = `"${createHash("sha256").update(Buffer.alloc(8, 7)).digest("hex")}"`;
  for (let i = 0; i < 5; i++) {
    const cached = await call(app, "GET", "/api/player/files/a", { session: alice.session, headers: { "if-none-match": etag } });
    assert.equal(cached.status, 304);
  }
  assert.notEqual((await call(app, "HEAD", "/api/player/files/a", { session: alice.session })).status, 200);
  assert.equal((await call(app, "GET", "/api/player/files/a", { session: alice.session })).status, 200, "the 304s and the HEAD used none of it");
  assert.equal((await call(app, "GET", "/api/player/files/a", { session: alice.session })).status, 429);
  // A client that has the content is still answered 304 past the budget: it costs no bytes.
  assert.equal((await call(app, "GET", "/api/player/files/a", { session: alice.session, headers: { "if-none-match": etag } })).status, 304);
});

test("file downloads: the budget is the UTC month's, and a new month starts from zero", async () => {
  const clock = { at: new Date("2026-12-31T23:59:59.000Z") };
  const { app } = setup({ maxFileBytes: 8, maxFileDownloadBytesPerProjectMonth: 8 } as Partial<Limits>, clock);
  const alice = await signIn(app, "alice");
  await upload(app, alice.session, "a", 8);
  assert.equal((await call(app, "GET", "/api/player/files/a", { session: alice.session })).status, 200);
  await flush(app);
  const refused = await call(app, "GET", "/api/player/files/a", { session: alice.session });
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("retry-after"), "1");
  assert.equal(refused.body.resetsAt, "2027-01-01T00:00:00.000Z");

  clock.at = new Date("2027-01-01T00:00:00.000Z");
  assert.equal((await call(app, "GET", "/api/player/files/a", { session: alice.session })).status, 200, "January has its own budget");
  const again = await call(app, "GET", "/api/player/files/a", { session: alice.session });
  assert.deepEqual([again.status, again.body.resetsAt], [429, "2027-02-01T00:00:00.000Z"]);
});

test("file downloads: ops are told once per project and month at 80% and at 100% of the budget", async () => {
  const clock = { at: new Date("2026-12-15T12:00:00.000Z") };
  const { app } = setup({ maxFileBytes: 8, maxFileDownloadBytesPerProjectMonth: 10 } as Partial<Limits>, clock);
  const alice = await signIn(app, "alice");
  await upload(app, alice.session, "a", 2);
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    for (let i = 0; i < 8; i++) await call(app, "GET", "/api/player/files/a", { session: alice.session });
  } finally {
    console.warn = warn;
  }
  const said = lines.filter((line) => line.includes("project=p1 file downloads at"));
  assert.equal(said.length, 2, said.join("\n"));
  assert.match(said[0], /project=p1 file downloads at 80% of the monthly fair-use budget/);
  assert.match(said[1], /project=p1 file downloads at 100% of the monthly fair-use budget/);
  assert.ok(said.every((line) => line.includes("2026-12") && line.includes("10 bytes")));
});

// Admission used to ask only whether the month was already at the
// budget, so downloads read at the same time all passed against the same remaining bytes and together went past it.
// A download now reserves its size before it is read from storage.
test("file downloads: two at once that together exceed what is left of the budget: the second is refused", async () => {
  const clock = { at: new Date("2026-12-15T12:00:00.000Z") };
  const { app } = setup({ maxFileBytes: 8, maxFileDownloadBytesPerProjectMonth: 12 } as Partial<Limits>, clock);
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  await upload(app, alice.session, "a", 8);
  const [first, second] = await Promise.all([
    call(app, "GET", `/api/players/${encodeURIComponent(alice.playerId)}/files/a`, { session: alice.session }),
    call(app, "GET", `/api/players/${encodeURIComponent(alice.playerId)}/files/a`, { session: bob.session }),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 429], JSON.stringify([first.body, second.body]));
});

test("file downloads: a download the client stops gives back the bytes it was never sent", async () => {
  const clock = { at: new Date("2026-12-15T12:00:00.000Z") };
  const { app } = setup({ maxFileBytes: 8, maxFileDownloadBytesPerProjectMonth: 8 } as Partial<Limits>, clock);
  const alice = await signIn(app, "alice");
  await upload(app, alice.session, "a", 8);
  const response = await app.fetch(
    new Request("http://backend.test/api/player/files/a", { headers: { authorization: `Bearer ${PUBLIC}`, "x-player-session": alice.session } }),
    { address: "203.0.113.7" }
  );
  assert.equal(response.status, 200);
  await response.body!.cancel();
  await flush(app);
  assert.equal((await call(app, "GET", "/api/player/files/a", { session: alice.session })).status, 200, "none of it was sent");
  assert.equal((await call(app, "GET", "/api/player/files/a", { session: alice.session })).status, 429, "a whole one was");
});

test("file downloads: a download that fails before it is sent gives back its reservation", async () => {
  const clock = { at: new Date("2026-12-15T12:00:00.000Z") };
  const { app, storage } = setup({ maxFileBytes: 8, maxFileDownloadBytesPerProjectMonth: 8 } as Partial<Limits>, clock);
  const alice = await signIn(app, "alice");
  await upload(app, alice.session, "a", 8);
  const get = storage.get;
  storage.get = async () => null;
  assert.equal((await call(app, "GET", "/api/player/files/a", { session: alice.session })).status, 503);
  storage.get = get;
  assert.equal((await call(app, "GET", "/api/player/files/a", { session: alice.session })).status, 200);
});

test("file downloads: an older month's slow read of the total never stands in for the new month's", async () => {
  const months: { month: string; resolve: (n: number) => void }[] = [];
  const store = {
    add: async () => {},
    total: (_projectId: string, month: string) => new Promise<number>((resolve) => months.push({ month, resolve })),
  };
  const clock = { at: new Date("2026-12-31T23:59:59.000Z") };
  const budget = createFileDownloadBudget({ store, limit: 100, now: () => clock.at, refreshMs: 5_000, warn: () => {} });
  const december = budget.check("p1", 10);
  clock.at = new Date("2027-01-01T00:00:01.000Z");
  const january = budget.check("p1", 10);
  months.find((m) => m.month === "2027-01")!.resolve(0);
  assert.equal((await january).allowed, true);
  // December's read answers last, with December's full total: January's is still the one this instance knows.
  months.find((m) => m.month === "2026-12")!.resolve(100);
  await december;
  const third = budget.check("p1", 10);
  await new Promise((resolve) => setImmediate(resolve));
  for (const extra of months.slice(2)) extra.resolve(0); // never left hanging, whatever the outcome
  assert.equal(months.length, 2, "January's total, known since its read, was not read again");
  assert.equal((await third).allowed, true, "January still has its own budget");
});

test("file downloads: a project's purge erases its download counters, and no other project's", async () => {
  const clock = { at: new Date("2026-12-15T12:00:00.000Z") };
  const { app, db } = setup({ maxFileBytes: 8, maxFileDownloadBytesPerProjectMonth: 1000 } as Partial<Limits>, clock);
  const alice = await signIn(app, "alice");
  const dave = await signIn(app, "dave", { key: OTHER });
  await upload(app, alice.session, "a", 8);
  await upload(app, dave.session, "d", 8, { key: OTHER });
  assert.equal((await call(app, "GET", "/api/player/files/a", { session: alice.session })).status, 200);
  assert.equal((await call(app, "GET", "/api/player/files/d", { session: dave.session, key: OTHER })).status, 200);
  await flush(app);
  const rows = () =>
    (db.prepare("SELECT owner_id, month, bytes FROM file_download_bytes ORDER BY owner_id").all() as { owner_id: string; month: string; bytes: number }[]).map(
      (r) => ({ ...r })
    );
  assert.deepEqual(rows(), [
    { owner_id: "project:p1", month: "2026-12", bytes: 8 },
    { owner_id: "project:p2", month: "2026-12", bytes: 8 },
  ]);
  // One call within its budget removes every row (the queued file objects are left to the sweep, as always).
  await createSqliteProjectPurge(db).purge("p1", 10_000);
  assert.deepEqual(rows(), [{ owner_id: "project:p2", month: "2026-12", bytes: 8 }]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, networkKey, UPLOAD_RESERVATION_MS, type App, type Limits } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePrivacyLog } from "../src/local/stores.ts";
import type { IdentityService, ObjectStorage } from "../src/ports.ts";
import { startServer } from "../src/server.ts";
import { createWebsiteIdentity } from "../src/website/identity.ts";

const KEY = "pk_pub_test";

type MemoryStorage = ObjectStorage & {
  objects: Map<string, Buffer>;
  failPuts: boolean;
  /** Deletes fail as S3 answering 503 does: `del` logs and goes on, `delStrict` throws. */
  failDeletes: boolean;
  /** Awaited before a put stores its bytes, to hold one upload while another runs. */
  beforePut: ((key: string) => Promise<void>) | null;
};

function memoryStorage(): MemoryStorage {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    failPuts: false,
    failDeletes: false,
    beforePut: null,
    describe: () => "memory",
    async put(key, data) {
      if (this.failPuts) throw new Error("storage is down");
      await this.beforePut?.(key);
      objects.set(key, data);
    },
    get: async (key) => objects.get(key) ?? null,
    async del(keys) {
      if (this.failDeletes) return;
      for (const key of keys) objects.delete(key);
    },
    async delStrict(keys) {
      if (this.failDeletes) throw new Error("storage delete failed (503)");
      for (const key of keys) objects.delete(key);
    },
  };
}

function setup(options: { limits?: Partial<Limits>; identity?: IdentityService } = {}) {
  const db = openDatabase(":memory:");
  const storage = memoryStorage();
  const app = createApp({
    identity: options.identity ?? createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
    limits: options.limits,
  });
  return { app, storage };
}

type CallOptions = { session?: string; scope?: string; key?: string | null; body?: unknown; raw?: Buffer; type?: string };

async function call(app: App, method: string, path: string, options: CallOptions = {}) {
  const headers: Record<string, string> = {};
  if (options.key !== null) headers.authorization = `Bearer ${options.key ?? KEY}`;
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  if (options.type) headers["content-type"] = options.type;
  const body = options.raw ? new Uint8Array(options.raw) : options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), {
    address: "203.0.113.7",
  });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  return { status: response.status, headers: response.headers, body: (isJson ? await response.json() : null) as any, response };
}

async function signIn(app: App, deviceId = "device-1", scope?: string): Promise<string> {
  const result = await call(app, "POST", "/api/lobby/auth", {
    scope,
    body: { provider: "system-uuid", credentials: { deviceId } },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.sessionToken;
}

test("sign-in answers in the website's shape and the session identifies the player", async () => {
  const { app } = setup();
  const signedIn = await call(app, "POST", "/api/lobby/auth", {
    body: { provider: "system-uuid", credentials: { deviceId: "device-1", displayName: "Mittens" } },
  });
  assert.equal(signedIn.status, 200);
  assert.deepEqual(Object.keys(signedIn.body).sort(), ["displayName", "expiresAt", "playerId", "provider", "sessionToken"]);

  const validated = await call(app, "GET", "/api/lobby/auth", { session: signedIn.body.sessionToken });
  assert.equal(validated.status, 200);
  assert.equal(validated.body.playerId, signedIn.body.playerId);
  assert.equal(validated.body.expiresAt, signedIn.body.expiresAt);

  const me = await call(app, "GET", "/api/player", { session: signedIn.body.sessionToken });
  assert.deepEqual(me.body, { playerId: signedIn.body.playerId, displayName: "Mittens", provider: "system-uuid" });
});

test("requests without a valid key, scope or session are refused before anything else", async () => {
  const { app } = setup();
  const session = await signIn(app);
  assert.equal((await call(app, "GET", "/api/player", { key: null, session })).status, 401);
  assert.equal((await call(app, "GET", "/api/player", { key: "pk_pub_other", session })).status, 401);
  assert.equal((await call(app, "GET", "/api/player", { scope: "no spaces", session })).status, 400);

  const missing = await call(app, "GET", "/api/player/data");
  assert.equal(missing.status, 401);
  assert.match(missing.body.error, /Missing X-Player-Session/);
  const wrong = await call(app, "GET", "/api/player/data", { session: "0".repeat(48) });
  assert.deepEqual([wrong.status, wrong.body.error], [
    401,
    "Invalid or expired player session (or one of another scope): sign the player in again with POST /api/lobby/auth",
  ]);
  // A production session is not an editor session.
  assert.equal((await call(app, "GET", "/api/player/data", { session, scope: "editor" })).status, 401);
  assert.equal((await call(app, "GET", "/api/nothing", { session })).status, 404);
});

test("player data: any JSON round-trips, versions guard concurrent writers", async () => {
  const { app } = setup();
  const session = await signIn(app);
  const value = { level: 3, items: ["yarn", "fish"], nested: { ok: true, nothing: null } };

  const created = await call(app, "PUT", "/api/player/data/loadout", { session, body: { value } });
  assert.equal(created.status, 200);
  assert.equal(created.body.version, 1);
  const read = await call(app, "GET", "/api/player/data/loadout", { session });
  assert.deepEqual(read.body.value, value);

  const stale = await call(app, "PUT", "/api/player/data/loadout", { session, body: { value: 1, ifVersion: 0 } });
  assert.deepEqual([stale.status, stale.body.code, stale.body.version], [409, "version_conflict", 1]);
  const fresh = await call(app, "PUT", "/api/player/data/loadout", { session, body: { value: null, ifVersion: 1 } });
  assert.deepEqual([fresh.status, fresh.body.version, fresh.body.value], [200, 2, null]);

  await call(app, "PUT", "/api/player/data/coins", { session, body: { value: 250 } });
  const all = await call(app, "GET", "/api/player/data", { session });
  assert.deepEqual(all.body.entries.map((e: any) => [e.key, e.value, e.version]), [["coins", 250, 1], ["loadout", null, 2]]);

  assert.deepEqual((await call(app, "DELETE", "/api/player/data/coins", { session })).body, { deleted: true });
  assert.equal((await call(app, "GET", "/api/player/data/coins", { session })).status, 404);
});

test("player data: bad input and limits are refused with a reason", async () => {
  const { app } = setup({ limits: { maxDataKeysPerPlayer: 1, maxDataValueBytes: 16 } });
  const session = await signIn(app);
  assert.equal((await call(app, "PUT", "/api/player/data/.hidden", { session, body: { value: 1 } })).status, 400);
  assert.equal((await call(app, "PUT", "/api/player/data/a%2Fb", { session, body: { value: 1 } })).status, 400);
  assert.equal((await call(app, "PUT", "/api/player/data/k", { session, body: {} })).status, 400);
  assert.equal((await call(app, "PUT", "/api/player/data/k", { session, raw: Buffer.from("{nope") })).status, 400);
  assert.equal((await call(app, "PUT", "/api/player/data/k", { session, body: { value: 1, ifVersion: -1 } })).status, 400);

  const big = await call(app, "PUT", "/api/player/data/k", { session, body: { value: "x".repeat(20) } });
  assert.deepEqual([big.status, big.body.code], [413, "value_too_large"]);
  assert.equal((await call(app, "PUT", "/api/player/data/k", { session, body: { value: 1 } })).status, 200);
  const second = await call(app, "PUT", "/api/player/data/k2", { session, body: { value: 1 } });
  assert.deepEqual([second.status, second.body.code], [403, "key_limit"]);
});

test("players of one project, and the scopes of one player, are separate", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const aliceInEditor = await signIn(app, "alice", "editor");
  await call(app, "PUT", "/api/player/data/secret", { session: alice, body: { value: "alice" } });
  await call(app, "PUT", "/api/player/files/save", { session: alice, raw: Buffer.from("alice") });

  assert.equal((await call(app, "GET", "/api/player/data/secret", { session: bob })).status, 404);
  assert.equal((await call(app, "GET", "/api/player/files/save", { session: bob })).status, 404);
  assert.deepEqual((await call(app, "GET", "/api/player/data", { session: aliceInEditor, scope: "editor" })).body, { entries: [] });
  assert.equal((await call(app, "GET", "/api/player/files/save", { session: aliceInEditor, scope: "editor" })).status, 404);
});

test("player files: bytes round-trip through object storage and are served as downloads", async () => {
  const { app, storage } = setup();
  const session = await signIn(app);
  const bytes = Buffer.from([0, 1, 2, 250, 255]);

  const put = await call(app, "PUT", "/api/player/files/slot1.sav", { session, raw: bytes, type: "application/x-save; v=1" });
  assert.equal(put.status, 200);
  assert.deepEqual([put.body.name, put.body.size, put.body.contentType], ["slot1.sav", 5, "application/x-save"]);
  assert.equal(storage.objects.size, 1);
  const [key] = storage.objects.keys();
  // The upload's own object: the name, then `~` and an id no other upload has.
  assert.match(key, /^players\/p1\/production\/[a-f0-9]{32}\/slot1\.sav~[A-Za-z0-9_-]{22}$/);

  const got = await call(app, "GET", "/api/player/files/slot1.sav", { session });
  assert.equal(got.status, 200);
  assert.deepEqual(Buffer.from(await got.response.arrayBuffer()), bytes);
  assert.equal(got.headers.get("etag"), `"${put.body.etag}"`);
  assert.equal(got.headers.get("content-type"), "application/x-save");
  assert.equal(got.headers.get("content-disposition"), "attachment");
  assert.equal(got.headers.get("x-content-type-options"), "nosniff");

  const listed = await call(app, "GET", "/api/player/files", { session });
  assert.deepEqual(listed.body.files.map((f: any) => f.name), ["slot1.sav"]);
  assert.deepEqual((await call(app, "DELETE", "/api/player/files/slot1.sav", { session })).body, { deleted: true });
  assert.equal(storage.objects.size, 0);
  assert.equal((await call(app, "GET", "/api/player/files/slot1.sav", { session })).status, 404);
});

test("player files: a listed file whose bytes are not in storage is ours to fix, a retryable 503, never a 404", async () => {
  const { app, storage } = setup();
  const session = await signIn(app);
  assert.equal((await call(app, "PUT", "/api/player/files/slot1.sav", { session, raw: Buffer.from([1, 2]) })).status, 200);
  storage.objects.clear();
  const got = await call(app, "GET", "/api/player/files/slot1.sav", { session });
  assert.deepEqual([got.status, got.body.code, got.headers.get("retry-after")], [503, "file_changing", "1"]);
});

test("player files: limits hold, and a failed upload leaves the previous file in place", async () => {
  const { app, storage } = setup({ limits: { maxFileBytes: 8, maxFilesPerPlayer: 2, maxFileBytesPerPlayer: 12 } });
  const session = await signIn(app);
  const put = (name: string, size: number) => call(app, "PUT", `/api/player/files/${name}`, { session, raw: Buffer.alloc(size, 7) });

  const tooBig = await put("a", 9);
  assert.deepEqual([tooBig.status, tooBig.body.reason], [413, "request_body_limit"]);
  assert.equal((await put("a", 8)).status, 200);
  const overBudget = await put("b", 5);
  assert.deepEqual([overBudget.status, overBudget.body.code], [403, "byte_limit"]);
  assert.equal((await put("b", 4)).status, 200);
  const tooMany = await put("c", 0);
  assert.deepEqual([tooMany.status, tooMany.body.code], [403, "file_limit"]);
  assert.equal(storage.objects.size, 2, "a refused upload never reaches storage");

  storage.failPuts = true;
  assert.equal((await put("a", 2)).status, 500);
  storage.failPuts = false;
  const listed = await call(app, "GET", "/api/player/files", { session });
  assert.deepEqual(listed.body.files.map((f: any) => [f.name, f.size]), [["a", 8], ["b", 4]]);
  assert.equal((await call(app, "GET", "/api/player/files/a", { session })).headers.get("content-length"), "8");
});

test("player files: a project's files together stay under its cap, across players and scopes, and deleting frees room", async () => {
  const { app, storage } = setup({ limits: { maxFileBytes: 8, maxFileBytesPerPlayer: 100, maxFileBytesPerProject: 20 } });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob", "editor");
  const put = (session: string, name: string, size: number, scope?: string) =>
    call(app, "PUT", `/api/player/files/${name}`, { session, scope, raw: Buffer.alloc(size, 7) });

  assert.equal((await put(alice, "a", 8)).status, 200);
  assert.equal((await put(bob, "a", 8, "editor")).status, 200);
  const full = await put(alice, "b", 5);
  assert.deepEqual([full.status, full.body.code, full.body.limit], [403, "project_storage_full", 20]);
  assert.equal(storage.objects.size, 2, "a refused upload never reaches storage");
  assert.equal((await put(alice, "b", 4)).status, 200, "exactly at the cap fits");

  assert.equal((await call(app, "DELETE", "/api/player/files/a", { session: bob, scope: "editor" })).status, 200);
  assert.equal((await put(alice, "c", 8)).status, 200, "another player's deletion freed room for the project");
});

test("account: rename, then delete removes the data, the files and the sign-in", async () => {
  const { app, storage } = setup();
  const session = await signIn(app);
  const other = await signIn(app, "someone-else");
  await call(app, "PUT", "/api/player/data/k", { session, body: { value: 1 } });
  await call(app, "PUT", "/api/player/files/f", { session, raw: Buffer.from("x") });
  await call(app, "PUT", "/api/player/files/f", { session: other, raw: Buffer.from("y") });

  assert.equal((await call(app, "PATCH", "/api/player", { session, body: { displayName: "  " } })).status, 400);
  const renamed = await call(app, "PATCH", "/api/player", { session, body: { displayName: " Sir\u0007 Pounce " } });
  assert.equal(renamed.body.displayName, "Sir Pounce");
  assert.equal((await call(app, "GET", "/api/player", { session })).body.displayName, "Sir Pounce");

  assert.deepEqual((await call(app, "DELETE", "/api/player", { session })).body, { deleted: true, account: true, kept: 0, retained: {} });
  assert.equal((await call(app, "GET", "/api/player", { session })).status, 401);
  assert.equal(storage.objects.size, 1, "only the other player's file is left");

  // The same device signs in to a fresh, empty account.
  const again = await signIn(app);
  assert.deepEqual((await call(app, "GET", "/api/player/data", { session: again })).body, { entries: [] });
  assert.deepEqual((await call(app, "GET", "/api/player/files", { session: again })).body, { files: [] });
});

test("export: one is built at a time on an instance; another meanwhile is asked to come back, and then is answered", async () => {
  const db = openDatabase(":memory:");
  const base = createSqlitePlayerDataStore(db);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let hold = true;
  let reached!: () => void;
  const holding = new Promise<void>((resolve) => (reached = resolve));
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }),
    data: {
      ...base,
      list: async (...args) => {
        if (hold) {
          hold = false;
          reached();
          await held;
        }
        return base.list(...args);
      },
    },
    files: createSqlitePlayerFileIndex(db),
    storage: memoryStorage(),
    limiter: createMemoryRateLimiter(),
  });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const first = call(app, "GET", "/api/player/export", { session: alice });
  await holding;
  const busy = await call(app, "GET", "/api/player/export", { session: bob });
  assert.deepEqual([busy.status, busy.body.code], [503, "export_busy"]);
  assert.ok(Number(busy.headers.get("retry-after")) > 0);
  release();
  assert.equal((await first).status, 200);
  assert.equal((await call(app, "GET", "/api/player/export", { session: bob })).status, 200, "answered once the first is done");
});

test("export: one still being sent holds its place until its last byte is read", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const unread = await app.fetch(
    new Request("http://backend.test/api/player/export", { headers: { authorization: `Bearer ${KEY}`, "x-player-session": alice } }),
    { address: "203.0.113.7" }
  );
  assert.equal(unread.status, 200);
  const busy = await call(app, "GET", "/api/player/export", { session: bob });
  assert.deepEqual([busy.status, busy.body.code], [503, "export_busy"], "the first is not sent yet");
  JSON.parse(await unread.text());
  assert.equal((await call(app, "GET", "/api/player/export", { session: bob })).status, 200);
});

test("account: a deletion whose file bytes storage would not remove is refused, and sent again it finishes", async () => {
  const { app, storage } = setup();
  const session = await signIn(app);
  await call(app, "PUT", "/api/player/data/k", { session, body: { value: 1 } });
  await call(app, "PUT", "/api/player/files/f", { session, raw: Buffer.from("x") });
  storage.failDeletes = true;
  const refused = await call(app, "DELETE", "/api/player", { session });
  assert.deepEqual([refused.status, refused.body.code, refused.headers.get("retry-after")], [503, "storage_unavailable", "5"]);
  // Never answered as erased with the bytes still there: the account and its session stay, so it can be sent again.
  assert.equal(storage.objects.size, 1);
  assert.equal((await call(app, "GET", "/api/player", { session })).status, 200);
  // A sweep while storage still refuses keeps the bytes queued; it never forgets them.
  assert.equal(await app.removeDueObjects(), 0);
  storage.failDeletes = false;
  assert.deepEqual((await call(app, "DELETE", "/api/player", { session })).body, { deleted: true, account: true, kept: 0, retained: {} });
  assert.equal(storage.objects.size, 0);
  assert.equal((await call(app, "GET", "/api/player", { session })).status, 401);
});

test("player files: two uploads of one name at once each answered 200 leave a file that downloads whole", async () => {
  const { app, storage } = setup();
  const session = await signIn(app);
  // The first upload's bytes are held on their way to storage while the second one runs from start to end.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const holding = new Promise<void>((resolve) => (reached = resolve));
  storage.beforePut = async () => {
    storage.beforePut = null;
    reached();
    await held;
  };
  const first = call(app, "PUT", "/api/player/files/save", { session, raw: Buffer.from("first upload") });
  await holding;
  const second = await call(app, "PUT", "/api/player/files/save", { session, raw: Buffer.from("second upload") });
  release();
  assert.deepEqual([(await first).status, second.status], [200, 200]);
  const got = await call(app, "GET", "/api/player/files/save", { session });
  assert.equal(got.status, 200, JSON.stringify(got.body));
  const listed = (await call(app, "GET", "/api/player/files", { session })).body.files;
  // Whichever came last is the file, its bytes and its index entry alike.
  assert.equal(got.headers.get("etag"), `"${listed[0].etag}"`);
  assert.equal(Buffer.from(await got.response.arrayBuffer()).toString(), "first upload");
  // The object the index no longer points at is queued, and the sweep removes it: one file, one object.
  assert.equal(await app.removeDueObjects(), 1);
  assert.equal(storage.objects.size, 1);
});

test("player files: an overwrite never waits for the replaced object's removal; the sweep does that", async () => {
  // Every save used to wait for an S3 delete (and its version listing) after committing.
  const { app, storage } = setup();
  const session = await signIn(app);
  await call(app, "PUT", "/api/player/files/a", { session, raw: Buffer.from("1") });
  const deletes = { started: 0 };
  storage.delStrict = () => {
    deletes.started++;
    return new Promise(() => {});
  };
  storage.del = storage.delStrict;
  const put = await call(app, "PUT", "/api/player/files/a", { session, raw: Buffer.from("2") });
  assert.equal(put.status, 200);
  assert.equal(deletes.started, 0, "no storage delete on the save's way");
  assert.equal(storage.objects.size, 2, "the replaced bytes wait for the sweep");
});

test("player files: bytes of a replaced or deleted file that storage would not remove are removed by a later sweep", async () => {
  const { app, storage } = setup();
  const session = await signIn(app);
  await call(app, "PUT", "/api/player/files/a", { session, raw: Buffer.from("1") });
  await call(app, "PUT", "/api/player/files/b", { session, raw: Buffer.from("2") });
  storage.failDeletes = true;
  assert.equal((await call(app, "PUT", "/api/player/files/a", { session, raw: Buffer.from("3") })).status, 200);
  assert.equal((await call(app, "DELETE", "/api/player/files/b", { session })).status, 200);
  assert.equal(storage.objects.size, 3, "the old bytes are still there, and still queued");
  storage.failDeletes = false;
  assert.equal(await app.removeDueObjects(), 2);
  assert.equal(storage.objects.size, 1);
  assert.equal((await call(app, "GET", "/api/player/files/a", { session })).status, 200);
  assert.equal(await app.removeDueObjects(), 0);
});

test("player files: an upload still in flight when the account is deleted leaves no bytes, even if its instance stops", async () => {
  // The deletion used to remove the upload's reservation while storage could still complete the
  // write; an instance that stopped before giving the upload up left those bytes outside the cleanup queue for good.
  const db = openDatabase(":memory:");
  const storage = memoryStorage();
  let clock = Date.UTC(2026, 11, 10, 12);
  const deps = {
    identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
    now: () => new Date(clock),
  };
  const app = createApp(deps);
  const session = await signIn(app);
  let land!: () => void;
  const landing = new Promise<void>((resolve) => (land = resolve));
  let sending = false;
  storage.put = async (key, data) => {
    sending = true;
    await landing;
    storage.objects.set(key, data);
    // The instance stops right after storage took the bytes: nothing of the upload's own runs after this.
    return new Promise(() => {});
  };
  void call(app, "PUT", "/api/player/files/save", { session, raw: Buffer.from("late bytes") });
  while (!sending) await new Promise((resolve) => setTimeout(resolve, 1));
  // Not answered done while the cancelled upload may still land its bytes.
  const deleted = await call(app, "DELETE", "/api/player", { session });
  assert.deepEqual([deleted.status, deleted.body.code], [503, "file_removal_pending"], JSON.stringify(deleted.body));
  assert.ok(Number(deleted.headers.get("retry-after")) >= 1 && Number(deleted.headers.get("retry-after")) <= UPLOAD_RESERVATION_MS / 1000 + 60, String(deleted.headers.get("retry-after")));
  land();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(storage.objects.size, 1, "storage completed the write after the deletion");
  // Another instance, later: its sweep finds the upload's cancelled reservation and removes the bytes.
  const restarted = createApp({ ...deps, identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }) });
  clock += UPLOAD_RESERVATION_MS + 1000;
  await restarted.removeDueObjects();
  assert.equal(storage.objects.size, 0, "no byte of the deleted account is left in storage");
  assert.equal(await restarted.removeDueObjects(), 0, "and the record is gone once the removal was confirmed");
  const again = await call(restarted, "DELETE", "/api/player", { session });
  assert.equal(again.status, 200, JSON.stringify(again.body));
});

// An upload used to read the deletion marker, then reserved its object outside any fence. A
// deletion that ran whole in between answered 200 before the reservation existed; the upload then reserved and sent its
// bytes, which stayed if its instance stopped after the PUT. The reservation is now fenced like the indexed write.
test("player files: an account deleted between an upload's check and its reservation gets no reservation and no bytes", async () => {
  for (const privacyInStores of [true, false]) {
    const db = openDatabase(":memory:");
    const storage = memoryStorage();
    const index = createSqlitePlayerFileIndex(db);
    let puts = 0;
    const realPut = storage.put.bind(storage);
    storage.put = async (key, data, type) => {
      puts++;
      return realPut(key, data, type);
    };
    let pause: (() => Promise<void>) | null = null;
    const files = {
      ...index,
      async queueObject(...args: Parameters<typeof index.queueObject>) {
        const run = args[3] !== null ? pause : null;
        pause = null;
        if (run) await run();
        return index.queueObject(...args);
      },
    };
    const app = createApp({
      identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }),
      data: createSqlitePlayerDataStore(db),
      files,
      storage,
      limiter: createMemoryRateLimiter(),
      ...(privacyInStores ? { privacy: createSqlitePrivacyLog(db) } : {}),
    });
    const session = await signIn(app);
    let deleted: Awaited<ReturnType<typeof call>> | null = null;
    pause = async () => {
      deleted = await call(app, "DELETE", "/api/player", { session });
    };
    const upload = await call(app, "PUT", "/api/player/files/save", { session, raw: Buffer.from("late bytes") });
    const label = privacyInStores ? "privacy log in the stores" : "privacy log elsewhere";
    assert.equal(deleted!.status, 200, `${label}: the deletion ran whole in the pause`);
    assert.ok([409, 410].includes(upload.status), `${label}: ${upload.status} ${JSON.stringify(upload.body)}`);
    assert.equal(puts, 0, `${label}: no byte was sent after the deletion answered done`);
    await app.removeDueObjects();
    assert.equal(storage.objects.size, 0, label);
  }
});

test("player files: a deletion sent again after a cancelled upload's reservation ran out removes its bytes itself and is done", async () => {
  const db = openDatabase(":memory:");
  const storage = memoryStorage();
  let clock = Date.UTC(2026, 11, 10, 12);
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
    now: () => new Date(clock),
  });
  const session = await signIn(app);
  let land!: () => void;
  const landing = new Promise<void>((resolve) => (land = resolve));
  let sending = false;
  storage.put = async (key, data) => {
    sending = true;
    await landing;
    storage.objects.set(key, data);
    return new Promise(() => {});
  };
  void call(app, "PUT", "/api/player/files/save", { session, raw: Buffer.from("late bytes") });
  while (!sending) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal((await call(app, "DELETE", "/api/player", { session })).body.code, "file_removal_pending");
  land();
  await new Promise((resolve) => setTimeout(resolve, 10));
  clock += UPLOAD_RESERVATION_MS + 1000;
  // No sweep ran: the deletion itself takes the cancellation that ran out, removes the bytes, and is done.
  const again = await call(app, "DELETE", "/api/player", { session });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(storage.objects.size, 0, "no byte of the deleted account is left in storage");
  assert.equal(await app.removeDueObjects(), 0);
});

test("player files: an upload refused for room leaves no bytes behind, and the previous file whole", async () => {
  const { app, storage } = setup({ limits: { maxFilesPerPlayer: 1 } });
  const session = await signIn(app);
  assert.equal((await call(app, "PUT", "/api/player/files/a", { session, raw: Buffer.from("kept") })).status, 200);
  const refused = await call(app, "PUT", "/api/player/files/b", { session, raw: Buffer.from("refused") });
  assert.deepEqual([refused.status, refused.body.code], [403, "file_limit"]);
  assert.equal(storage.objects.size, 1);
  // The refused upload's object stays queued until a sweep confirms it gone; then nothing is left to sweep.
  await app.removeDueObjects();
  assert.equal(await app.removeDueObjects(), 0);
  const got = await call(app, "GET", "/api/player/files/a", { session });
  assert.equal(Buffer.from(await got.response.arrayBuffer()).toString(), "kept");
});

test("rate limits: sign-in per network, requests per player, with Retry-After", async () => {
  const { app } = setup({ limits: { authPerMinute: 2, playerPerMinute: 3 } });
  const session = await signIn(app, "a");
  await signIn(app, "b");
  const refused = await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId: "c" } } });
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get("retry-after")) >= 1);

  for (let i = 0; i < 3; i++) assert.equal((await call(app, "GET", "/api/player", { session })).status, 200);
  assert.equal((await call(app, "GET", "/api/player", { session })).status, 429);
});

test("networkKey: IPv4 as is, IPv4-mapped as IPv4, IPv6 by /64", () => {
  assert.equal(networkKey("203.0.113.7"), "203.0.113.7");
  assert.equal(networkKey("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(networkKey("2001:db8:0:1:aaaa:bbbb:cccc:dddd"), "2001:db8:0:1::/64");
  assert.equal(networkKey("2001:0DB8::1"), "2001:db8:0:0::/64");
  assert.equal(networkKey("::1"), "0:0:0:0::/64");
  assert.equal(networkKey(""), "unknown");
});

test("browsers: preflights are answered and every response carries CORS headers", async () => {
  const { app } = setup();
  const preflight = await app.fetch(new Request("http://backend.test/api/player/data/k", { method: "OPTIONS" }));
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /x-player-session/);
  assert.equal((await call(app, "GET", "/api/player")).headers.get("access-control-allow-origin"), "*");
});

// --- website identity -------------------------------------------------------

function websiteIdentity(answer: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  let at = 1_000_000;
  const identity = createWebsiteIdentity({
    websiteUrl: "https://website.test",
    sharedSecret: "s3cret",
    now: () => at,
    fetch: (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return answer();
    }) as typeof fetch,
  });
  return { identity, calls, advance: (ms: number) => (at += ms) };
}

const WEBSITE_PLAYER = { playerId: "steam:123", displayName: "Tom", provider: "steam", expiresAt: "2099-01-01T00:00:00.000Z" };
const websiteAnswer = (player: unknown) => () =>
  Response.json({ projectId: "p9", scope: "production", ownerId: "project:p9:scope:production", player });

test("sign-in, links and the account refuse a body field they do not take, and change nothing", async () => {
  const { app } = setup();
  const signedIn = await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId: "d1" }, remember: true } });
  assert.deepEqual([signedIn.status, signedIn.body.code], [400, "unknown_field"], "sign-in");
  const session = await signIn(app, "d1");
  const renamed = await call(app, "PATCH", "/api/player", { session, body: { displayName: "New", avatar: "x" } });
  assert.deepEqual([renamed.status, renamed.body.code], [400, "unknown_field"], "rename");
  assert.notEqual((await call(app, "GET", "/api/player", { session })).body.displayName, "New");
  const linked = await call(app, "POST", "/api/lobby/auth/links", { session, body: { provider: "system-uuid", credentials: { deviceId: "d2" }, x: 1 } });
  assert.deepEqual([linked.status, linked.body.code], [400, "unknown_field"], "link");
  const unlinked = await call(app, "DELETE", "/api/lobby/auth/links", { session, body: { identityId: "nope", force: true } });
  assert.deepEqual([unlinked.status, unlinked.body.code], [400, "unknown_field"], "unlink");
});

test("website identity: asks the website once per 30 s and sends the shared secret", async () => {
  const { identity, calls, advance } = websiteIdentity(websiteAnswer(WEBSITE_PLAYER));
  const request = { apiKey: "pk_pub_x", scope: "production", sessionToken: "a".repeat(48) };
  const resolved = await identity.resolve(request);
  assert.deepEqual(resolved, {
    project: { projectId: "p9", scope: "production", ownerId: "project:p9:scope:production", publisherId: null },
    keyType: "public",
    player: WEBSITE_PLAYER,
  });
  assert.equal(calls[0].url, "https://website.test/api/internal/backend/resolve");
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, "Bearer s3cret");
  assert.deepEqual(JSON.parse(calls[0].init.body as string), request);

  await identity.resolve(request);
  assert.equal(calls.length, 1);
  await identity.resolve({ ...request, scope: "editor" });
  assert.equal(calls.length, 2, "another scope is another question");
  advance(30_001);
  await identity.resolve(request);
  assert.equal(calls.length, 3);
});

test("website identity: a fresh resolve asks the website even with an answer cached, so a deletion elsewhere is seen", async () => {
  let player: unknown = WEBSITE_PLAYER;
  const { identity, calls } = websiteIdentity(() => websiteAnswer(player)());
  const request = { apiKey: "pk_pub_x", scope: "production", sessionToken: "a".repeat(48) };
  await identity.resolve(request);
  // The account was deleted through another instance: the website no longer knows the session.
  player = null;
  assert.equal(((await identity.resolve(request)) as any).player?.playerId, "steam:123", "the cached answer");
  assert.equal(calls.length, 1);
  assert.equal(((await identity.resolve(request, { fresh: true })) as any).player, null, "the website's answer");
  assert.equal(calls.length, 2);
});

test("website identity: a support or erasure grant is asked about every time, since the website mints it for one request", async () => {
  for (const keyType of ["support", "erasure"]) {
    const { identity, calls } = websiteIdentity(() =>
      Response.json({ projectId: "p9", scope: "production", ownerId: "project:p9:scope:production", keyType, player: null, grantPlayer: "A".repeat(43) })
    );
    const request = { apiKey: "grant-for-one-request", scope: "production", sessionToken: null };
    assert.equal(((await identity.resolve(request)) as any).keyType, keyType);
    await identity.resolve(request);
    assert.equal(calls.length, 2, `${keyType}: a used grant is never answered from a cache`);
  }
});

test("website identity: a dashboard or MCP grant answered admin is asked about every time, so it never outlives its expiry", async () => {
  // A grant lives 60 s and was cached 30 s like a key, so one checked near its end still worked
  // for almost 30 s past it. Its answer says nothing of the grant's end: the website is asked each time.
  const answer = () =>
    Response.json({ projectId: "p9", scope: "production", ownerId: "project:p9:scope:production", keyType: "admin", player: null, actor: { kind: "dashboard", label: "owner" } });
  for (const apiKey of [`akd_p9~u1~production~1700000060~-~nonce~sig`, `akm_p9~u1~production~1700000060~-~nonce~sig`]) {
    const { identity, calls } = websiteIdentity(answer);
    const request = { apiKey, scope: "production", sessionToken: null };
    assert.equal(((await identity.resolve(request)) as any).keyType, "admin");
    await identity.resolve(request);
    assert.equal(calls.length, 2, `${apiKey.slice(0, 4)}: a grant is never answered from a cache`);
  }
  // A project's own admin key lives until it is revoked: still cached, as every key is.
  const { identity, calls } = websiteIdentity(answer);
  const request = { apiKey: `ak_${"c".repeat(64)}`, scope: "production", sessionToken: null };
  await identity.resolve(request);
  await identity.resolve(request);
  assert.equal(calls.length, 1);
});

test("website identity: a refusal is passed on, an outage is 503 and neither is cached", async (t) => {
  t.mock.method(console, "warn", () => {});
  const request = { apiKey: "pk_pub_x", scope: "production", sessionToken: null };
  const refused = websiteIdentity(() =>
    Response.json({ refused: { status: 403, error: "PurrNet Backend is not enabled for this project", code: "backend_not_enabled" } })
  );
  assert.deepEqual(await refused.identity.resolve(request), {
    error: "PurrNet Backend is not enabled for this project",
    status: 403,
    code: "backend_not_enabled",
  });
  await refused.identity.resolve(request);
  assert.equal(refused.calls.length, 2);
  // A grant the website minted for another scope: its own code, so the caller knows to ask for this scope's.
  const otherScope = websiteIdentity(() =>
    Response.json({ refused: { status: 403, error: "This grant is for the staging scope, not this one.", code: "grant_other_scope" } })
  );
  assert.deepEqual(await otherScope.identity.resolve(request), {
    error: "This grant is for the staging scope, not this one.",
    status: 403,
    code: "grant_other_scope",
  });

  // The website's own 401/400 mean OUR secret or body is wrong: never the player's fault.
  for (const status of [400, 401, 403]) {
    const ours = websiteIdentity(() => Response.json({ error: "Unauthorized" }, { status }));
    assert.deepEqual(await ours.identity.resolve(request), { error: "Identity service unavailable", status: 503 });
  }
  // A status the website never refuses with is not passed on as it is.
  const odd = websiteIdentity(() => Response.json({ refused: { status: 200, error: 5, code: "<script>" } }));
  assert.deepEqual(await odd.identity.resolve(request), { error: "Request refused", status: 403, code: undefined });

  const unavailable = { error: "Identity service unavailable", status: 503 };
  assert.deepEqual(await websiteIdentity(() => new Response("oops", { status: 500 })).identity.resolve(request), unavailable);
  assert.deepEqual(await websiteIdentity(() => Response.json({ nonsense: true })).identity.resolve(request), unavailable);
  assert.deepEqual(
    await websiteIdentity(() => {
      throw new Error("connection refused");
    }).identity.resolve(request),
    unavailable
  );
});

test("with website identity, data works on the website's session and sign-in points at the website", async () => {
  const { identity } = websiteIdentity(websiteAnswer(WEBSITE_PLAYER));
  const { app } = setup({ identity });
  const session = "b".repeat(48);
  assert.equal((await call(app, "PUT", "/api/player/data/k", { session, body: { value: 7 } })).status, 200);
  assert.equal((await call(app, "GET", "/api/player/data/k", { session })).body.value, 7);
  assert.equal((await call(app, "GET", "/api/player", { session })).body.playerId, "steam:123");

  assert.equal((await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid" } })).status, 404);
  assert.equal((await call(app, "PATCH", "/api/player", { session, body: { displayName: "x" } })).status, 501);
  // Deleting asks the website to delete the account too; this stub website does not answer that
  // question, so the data is gone and the caller is told to send the request again.
  const deletion = await call(app, "DELETE", "/api/player", { session });
  assert.deepEqual([deletion.status, deletion.body.code], [503, "account_not_deleted"]);
  assert.equal((await call(app, "GET", "/api/player/data/k", { session })).status, 404);
});

// --- over real HTTP ---------------------------------------------------------

test("http server: a failure of ours before the app answered is a 500 with a code, never a 400 that blames the caller", async (t) => {
  t.mock.method(console, "error", () => {});
  const broken = { fetch: async () => Promise.reject(new Error("broken")) } as unknown as App;
  const { server } = await startServer(broken, { port: 0, host: "127.0.0.1" });
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const res = await fetch(`http://127.0.0.1:${address.port}/health`);
    assert.deepEqual([res.status, ((await res.json()) as any).code], [500, "internal_error"]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("http server: a full sign-in, write and read over a socket, and an oversized chunked body is cut off", async () => {
  const { app } = setup({ limits: { maxFileBytes: 1024 } });
  const { server } = await startServer(app, { port: 0, host: "127.0.0.1" });
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;
    const headers: Record<string, string> = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };

    assert.equal((await (await fetch(`${base}/health`)).json()).status, "ok");
    const signedIn = await fetch(`${base}/api/lobby/auth`, {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "system-uuid", credentials: { deviceId: "http" } }),
    });
    headers["x-player-session"] = (await signedIn.json()).sessionToken;

    const put = await fetch(`${base}/api/player/data/k`, { method: "PUT", headers, body: JSON.stringify({ value: [1, 2] }) });
    assert.equal(put.status, 200);
    assert.deepEqual((await (await fetch(`${base}/api/player/data/k`, { headers })).json()).value, [1, 2]);

    // No Content-Length: the limit has to be enforced while the body streams in.
    const chunks = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 8; i++) controller.enqueue(new Uint8Array(512));
        controller.close();
      },
    });
    const big = await fetch(`${base}/api/player/files/big`, { method: "PUT", headers, body: chunks, duplex: "half" } as RequestInit);
    assert.equal(big.status, 413);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

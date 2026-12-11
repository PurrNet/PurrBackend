import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createFsObjectStorage } from "../src/local/fs-storage.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter, MAX_RATE_LIMIT_SUBJECTS } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createMemoryPrivacyLog,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePrivacyLog,
  createMemoryTicketStore,
  createSqliteTicketStore,
  createMemoryBanStore,
  createSqliteBanStore,
  createMemoryFriendStore,
  createSqliteFriendStore,
  createMemoryStatsStore,
  createSqliteStatsStore,
  createMemoryConfigLog,
  createSqliteConfigLog,
  createMemoryEntityStore,
  createSqliteEntityStore,
  createMemoryInventoryStore,
  createSqliteInventoryStore,
  createMemoryPaymentSettingsStore,
  createSqlitePaymentSettingsStore,
  createMemoryFunctionSettingsStore,
  createSqliteFunctionSettingsStore,
  createMemoryFunctionLogStore,
  createSqliteFunctionLogStore,
} from "../src/local/stores.ts";
import { isFailure, type ProjectContext } from "../src/ports.ts";
import {
  banStoreContract,
  deletionFenceContract,
  deletionOwnershipContract,
  functionLogStoreContract,
  entityStoreContract,
  entityWritesContract,
  eventStoreContract,
  friendStoreContract,
  functionSettingsContract,
  inventoryStoreContract,
  objectStorageContract,
  paymentOrderContract,
  paymentSettingsContract,
  playerDataStoreContract,
  playerFileIndexContract,
  privacyLogContract,
  rateLimiterContract,
  scheduleStoreContract,
  hostingNoticeStoreContract,
  hostingLiveAlertStoreContract,
  fileDownloadStoreContract,
  projectPurgeContract,
  statsStoreContract,
  ticketStoreContract,
  tradeStoreContract,
} from "./contracts.ts";
import { createMemoryScheduleStore, createSqliteScheduleStore } from "../src/local/schedules.ts";
import { createMemoryEventStore, createSqliteEventStore } from "../src/local/events.ts";

scheduleStoreContract("sqlite schedules", () => createSqliteScheduleStore(openDatabase(":memory:")));
scheduleStoreContract("memory schedules", () => createMemoryScheduleStore());
projectPurgeContract("sqlite project purge", async () => {
  const { createSqliteProjectPurge } = await import("../src/local/project-purge.ts");
  const db = openDatabase(":memory:");
  return {
    purge: createSqliteProjectPurge(db),
    data: createSqlitePlayerDataStore(db),
    configLog: createSqliteConfigLog(db),
    bans: createSqliteBanStore(db),
    async rowsOf(ownerId: string) {
      let rows = 0;
      for (const table of sqliteOwnerTables(db)) rows += Number((db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE owner_id = ?`).get(ownerId) as { n: number }).n);
      return rows;
    },
  };
});

/** The tables with an `owner_id` column: what a purge reaches. */
function sqliteOwnerTables(db: ReturnType<typeof openDatabase>): string[] {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);
  return names.filter((name) => (db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]).some((c) => c.name === "owner_id"));
}

test("every SQLite table is addressed by owner id, so a purged project's rows are all found; the one exception is named", () => {
  const db = openDatabase(":memory:");
  const all = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);
  const owned = new Set(sqliteOwnerTables(db));
  // `project_file_bytes` is per project (`project`), and the purge removes it by the project id.
  assert.deepEqual(all.filter((t) => !owned.has(t)).sort(), ["project_file_bytes"]);
});

hostingNoticeStoreContract("sqlite hosting notices", async () => {
  const { createSqliteHostingNoticeStore } = await import("../src/local/hosting-notices.ts");
  return createSqliteHostingNoticeStore(openDatabase(":memory:"));
});
hostingNoticeStoreContract("memory hosting notices", async () => {
  const { createMemoryHostingNoticeStore } = await import("../src/local/hosting-notices.ts");
  return createMemoryHostingNoticeStore();
});
hostingLiveAlertStoreContract("sqlite live check marks", async () => {
  const { createSqliteHostingLiveAlertStore } = await import("../src/local/hosting-notices.ts");
  return createSqliteHostingLiveAlertStore(openDatabase(":memory:"));
});
fileDownloadStoreContract("sqlite file download counts", async () => {
  const { createSqliteFileDownloadStore } = await import("../src/local/stores.ts");
  return createSqliteFileDownloadStore(openDatabase(":memory:"));
});
fileDownloadStoreContract("memory file download counts", async () => {
  const { createMemoryFileDownloadStore } = await import("../src/file-downloads.ts");
  return createMemoryFileDownloadStore();
});
hostingLiveAlertStoreContract("memory live check marks", async () => {
  const { createMemoryHostingLiveAlertStore } = await import("../src/local/hosting-notices.ts");
  return createMemoryHostingLiveAlertStore();
});
eventStoreContract("sqlite events", () => {
  const db = openDatabase(":memory:");
  return { events: createSqliteEventStore(db), privacy: createSqlitePrivacyLog(db) };
});
eventStoreContract("memory events", () => ({ events: createMemoryEventStore() }));

rateLimiterContract("memory rate limiter", () => createMemoryRateLimiter());
privacyLogContract("sqlite privacy log", () => createSqlitePrivacyLog(openDatabase(":memory:")));
privacyLogContract("memory privacy log", () => createMemoryPrivacyLog());
ticketStoreContract("sqlite ticket store", () => createSqliteTicketStore(openDatabase(":memory:")));
ticketStoreContract("memory ticket store", () => createMemoryTicketStore());
banStoreContract("sqlite ban store", () => {
  const db = openDatabase(":memory:");
  const count = db.prepare("SELECT COUNT(*) AS n FROM player_bans WHERE owner_id = ?");
  return { store: createSqliteBanStore(db), rows: async (ownerId: string) => Number((count.get(ownerId) as { n: number }).n) };
});
banStoreContract("memory ban store", () => ({ store: createMemoryBanStore() }));
friendStoreContract("sqlite friend store", () => createSqliteFriendStore(openDatabase(":memory:")));
friendStoreContract("memory friend store", () => createMemoryFriendStore());
statsStoreContract(
  "sqlite stats store",
  () => createSqliteStatsStore(openDatabase(":memory:")),
  () => {
    const db = openDatabase(":memory:");
    return {
      store: createSqliteStatsStore(db),
      log: createSqliteConfigLog(db),
      breakHistory: () => db.exec("CREATE TRIGGER refuse_history BEFORE INSERT ON config_log BEGIN SELECT RAISE(ABORT, 'history unavailable'); END"),
    };
  }
);
statsStoreContract(
  "memory stats store",
  () => createMemoryStatsStore(),
  () => {
    const log = createMemoryConfigLog();
    return {
      store: createMemoryStatsStore(log),
      log,
      breakHistory: () => {
        log.appendNow = () => {
          throw new Error("history unavailable");
        };
      },
    };
  }
);

const temporary: string[] = [];
async function temporaryDirectory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "purr-backend-"));
  temporary.push(dir);
  return dir;
}
after(async () => {
  for (const dir of temporary) await rm(dir, { recursive: true, force: true });
});

deletionFenceContract("sqlite stores", () => {
  const db = openDatabase(":memory:");
  return {
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    stats: createSqliteStatsStore(db),
    tickets: createSqliteTicketStore(db),
    friends: createSqliteFriendStore(db),
    functionLogs: createSqliteFunctionLogStore(db),
    privacy: createSqlitePrivacyLog(db),
  };
});
deletionOwnershipContract("sqlite stores", () => {
  const db = openDatabase(":memory:");
  return {
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    stats: createSqliteStatsStore(db),
    tickets: createSqliteTicketStore(db),
    friends: createSqliteFriendStore(db),
    functionLogs: createSqliteFunctionLogStore(db),
    entities: createSqliteEntityStore(db),
    inventory: createSqliteInventoryStore(db),
    events: createSqliteEventStore(db),
    privacy: createSqlitePrivacyLog(db),
  };
});
functionLogStoreContract("sqlite function logs", () => createSqliteFunctionLogStore(openDatabase(":memory:")));
functionLogStoreContract("memory function logs", () => createMemoryFunctionLogStore());
entityStoreContract("sqlite entity store", () => createSqliteEntityStore(openDatabase(":memory:")));
entityStoreContract("memory entity store", () => createMemoryEntityStore());
entityWritesContract("sqlite stores", () => {
  const db = openDatabase(":memory:");
  return {
    entities: createSqliteEntityStore(db),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    stats: createSqliteStatsStore(db),
    privacy: createSqlitePrivacyLog(db),
  };
});
inventoryStoreContract("sqlite inventory store", () => {
  const db = openDatabase(":memory:");
  return { inventory: createSqliteInventoryStore(db), entities: createSqliteEntityStore(db), privacy: createSqlitePrivacyLog(db) };
});
inventoryStoreContract("memory inventory store", () => {
  const entities = createMemoryEntityStore();
  return { inventory: createMemoryInventoryStore(entities), entities };
});
inventoryStoreContract("memory inventory store without a registry", () => ({ inventory: createMemoryInventoryStore() }));
paymentOrderContract("sqlite orders", () => {
  const db = openDatabase(":memory:");
  return { inventory: createSqliteInventoryStore(db), privacy: createSqlitePrivacyLog(db) };
});
paymentOrderContract("memory orders", () => ({ inventory: createMemoryInventoryStore() }));
paymentSettingsContract("sqlite payment settings", () => createSqlitePaymentSettingsStore(openDatabase(":memory:")));
paymentSettingsContract("memory payment settings", () => createMemoryPaymentSettingsStore());
functionSettingsContract("sqlite function settings", () => createSqliteFunctionSettingsStore(openDatabase(":memory:")));
functionSettingsContract("memory function settings", () => createMemoryFunctionSettingsStore());
tradeStoreContract("sqlite trades", () => {
  const db = openDatabase(":memory:");
  return { inventory: createSqliteInventoryStore(db), friends: createSqliteFriendStore(db), privacy: createSqlitePrivacyLog(db) };
});
tradeStoreContract("memory trades", () => {
  const friends = createMemoryFriendStore();
  return { inventory: createMemoryInventoryStore(undefined, friends), friends };
});
// In memory only the stats sit beside the registry (there is no memory data store or file index).
entityWritesContract("memory stores", () => {
  const entities = createMemoryEntityStore();
  return { entities, stats: createMemoryStatsStore(createMemoryConfigLog(), entities) };
});
playerDataStoreContract("sqlite data store", () => createSqlitePlayerDataStore(openDatabase(":memory:")));
playerFileIndexContract("sqlite file index", () => createSqlitePlayerFileIndex(openDatabase(":memory:")));
objectStorageContract("fs object storage", async () => createFsObjectStorage(await temporaryDirectory()));

test("fs object storage: nothing is written outside the root and no temporary file is left", async () => {
  const outer = await temporaryDirectory();
  const storage = createFsObjectStorage(join(outer, "root"));
  await storage.put("a/b.txt", Buffer.from("x"));
  assert.deepEqual(await readdir(outer), ["root"]);
  assert.deepEqual(await readdir(join(outer, "root", "a")), ["b%2Etxt"]);
});

test("sqlite: a database file is migrated once and reopens with its data", async () => {
  const path = join(await temporaryDirectory(), "nested", "backend.sqlite");
  const first = openDatabase(path);
  await createSqlitePlayerDataStore(first).set("o", "p", "k", "1", { maxKeys: 1 });
  first.close();
  const second = openDatabase(path);
  assert.equal((await createSqlitePlayerDataStore(second).get("o", "p", "k"))?.value, "1");
  second.close();
});

test("sqlite: rows written before entities become the player's own, and stay theirs alone", async () => {
  const path = join(await temporaryDirectory(), "backend.sqlite");
  // The layout the version before entities left (8 migrations).
  const old = openDatabase(path, { migrations: 8 });
  old.prepare("INSERT INTO player_data VALUES ('o', 'p', 'k', '1', 3, '2026-01-01T00:00:00.000Z')").run();
  old.prepare("INSERT INTO player_files VALUES ('o', 'p', 'save', 4, 'a/b', 'e', '2026-01-01T00:00:00.000Z')").run();
  old.prepare("INSERT INTO player_stats VALUES ('o', 'p', 'kills', 'all', 7, '2026-01-01T00:00:00.000Z')").run();
  old.close();

  const db = openDatabase(path);
  const data = createSqlitePlayerDataStore(db);
  const files = createSqlitePlayerFileIndex(db);
  const stats = createSqliteStatsStore(db);
  assert.deepEqual(await data.get("o", "p", "k"), { key: "k", value: "1", version: 3, updatedAt: "2026-01-01T00:00:00.000Z", visibility: "owner" });
  assert.equal((await files.get("o", "p", "save"))?.size, 4);
  assert.deepEqual((await stats.list("o", "p")).map((v) => v.value), [7]);
  assert.deepEqual((await stats.top("o", "kills", "all", { order: "desc", limit: 5, offset: 0 })).map((r) => r.playerId), ["p"]);
  for (const store of [data, files, stats]) assert.deepEqual(await store.entities("o", "p"), [""]);
  assert.equal(await data.get("o", "p", "k", "chr_one"), null);
  // No default: a row that names no entity is refused, never quietly made the player's.
  assert.throws(() => db.prepare("INSERT INTO player_data (owner_id, player_id, key, value, version, updated_at) VALUES ('o', 'q', 'k', '1', 1, 'x')").run());
  db.close();
});

test("memory rate limiter: limits per subject and window, then recovers", async () => {
  let at = 0;
  const limiter = createMemoryRateLimiter(() => at);
  assert.equal((await limiter.check("a", 2, 1000)).limited, false);
  assert.equal((await limiter.check("a", 2, 1000)).limited, false);
  assert.deepEqual(await limiter.check("a", 2, 1000), { limited: true, retryAfterSeconds: 1 });
  assert.equal((await limiter.check("b", 2, 1000)).limited, false);
  at = 1000;
  assert.equal((await limiter.check("a", 2, 1000)).limited, false);
});

test("memory rate limiter: a used-up budget stays used up however many other subjects come after it", async () => {
  // Full of live windows, the limiter used to drop the oldest: a flood of new subjects reset the budget it was
  // meant to hold. Full, it refuses a new subject instead (fail closed) and keeps every window it counts.
  let at = 0;
  const limiter = createMemoryRateLimiter(() => at);
  assert.equal((await limiter.check("spent", 1, 60_000)).limited, false);
  assert.equal((await limiter.check("spent", 1, 60_000)).limited, true);
  for (let i = 0; i < MAX_RATE_LIMIT_SUBJECTS; i++) await limiter.check(`other-${i}`, 10, 60_000);
  assert.equal((await limiter.check("spent", 1, 60_000)).limited, true, "the spent budget was not reset");
  const refused = await limiter.check("newcomer", 10, 60_000);
  assert.equal(refused.limited, true, "a new subject past the bound is refused, not let through");
  assert.ok(refused.retryAfterSeconds >= 1 && refused.retryAfterSeconds <= 60, String(refused.retryAfterSeconds));
  // Once the windows end, there is room again, and an ended window starts over.
  at = 60_000;
  assert.equal((await limiter.check("newcomer", 10, 60_000)).limited, false);
  assert.equal((await limiter.check("spent", 1, 60_000)).limited, false);
});

test("memory rate limiter: windows of different lengths end apart, and a short one ending makes room under a long one", async () => {
  let at = 0;
  const limiter = createMemoryRateLimiter(() => at);
  // A long window first, then the map filled with short ones: the long one must not stop the sweep of the short.
  assert.equal((await limiter.check("long", 1, 3_600_000)).limited, false);
  for (let i = 1; i < MAX_RATE_LIMIT_SUBJECTS; i++) await limiter.check(`short-${i}`, 10, 1_000);
  assert.equal((await limiter.check("newcomer", 10, 1_000)).limited, true, "full");
  at = 1_000;
  assert.equal((await limiter.check("newcomer", 10, 1_000)).limited, false, "the short windows ended and made room");
  assert.equal((await limiter.check("long", 1, 3_600_000)).limited, true, "the long window is still counted");
});

// --- local identity ---------------------------------------------------------

const KEY = "pk_pub_test";
const PROJECT: ProjectContext = { projectId: "p1", scope: "production", ownerId: "project:p1:scope:production" };

function localIdentity(now: () => Date = () => new Date()) {
  const identity = createLocalIdentity({ db: openDatabase(":memory:"), projects: new Map([[KEY, "p1"]]), now });
  assert.ok(identity.accounts);
  return { identity, accounts: identity.accounts };
}

test("local identity: an unknown key is refused, a known one names its scoped owner", async () => {
  const { identity } = localIdentity();
  assert.deepEqual(await identity.resolve({ apiKey: "nope", scope: "production", sessionToken: null }), {
    error: "This API key is not valid: unknown, mistyped or removed. Use a project key listed in PURR_BACKEND_LOCAL_PROJECTS on this backend.",
    status: 401,
    code: "invalid_api_key",
  });
  assert.deepEqual(await identity.resolve({ apiKey: KEY, scope: "editor", sessionToken: null }), {
    project: { projectId: "p1", scope: "editor", ownerId: "project:p1:scope:editor", publisherId: "local" },
    keyType: "public",
    player: null,
  });
});

test("local identity: a device signs in to the same player every time, with the website's id", async () => {
  const { identity, accounts } = localIdentity();
  const first = await accounts.signIn(PROJECT, "system-uuid", { deviceId: "device-1", displayName: "Mittens" });
  assert.ok(!isFailure(first));
  // sha256("device-1") cut to 24 hex characters, as the website's provider does.
  assert.equal(first.playerId, "system-uuid:03204de92e11fc8c528139be");
  assert.match(first.sessionToken, /^[a-f0-9]{48}$/);

  const again = await accounts.signIn(PROJECT, "system-uuid", { deviceId: "device-1" });
  assert.ok(!isFailure(again));
  assert.equal(again.playerId, first.playerId);
  assert.equal(again.displayName, "Mittens", "the saved name is reused when none is sent");

  const resolved = await identity.resolve({ apiKey: KEY, scope: "production", sessionToken: first.sessionToken });
  assert.ok(!isFailure(resolved));
  assert.equal(resolved.player?.playerId, first.playerId);
});

test("local identity: a session belongs to one scope and ends after 7 days", async () => {
  let at = new Date("2026-01-01T00:00:00Z");
  const { identity, accounts } = localIdentity(() => at);
  const session = await accounts.signIn(PROJECT, "system-uuid", { deviceId: "d" });
  assert.ok(!isFailure(session));
  assert.equal(session.expiresAt, "2026-01-08T00:00:00.000Z");

  const player = async (scope: string) => {
    const r = await identity.resolve({ apiKey: KEY, scope, sessionToken: session.sessionToken });
    assert.ok(!isFailure(r));
    return r.player;
  };
  assert.equal(await player("editor"), null);
  at = new Date("2026-01-07T23:59:59Z");
  assert.ok(await player("production"));
  at = new Date("2026-01-08T00:00:00Z");
  assert.equal(await player("production"), null);
});

test("local identity: username and password register, log in, and refuse without saying why", async () => {
  const { accounts } = localIdentity();
  const credentials = { username: "whiskers", password: "hunter22" };
  const registered = await accounts.signIn(PROJECT, "username-password", { ...credentials, mode: "register" });
  assert.ok(!isFailure(registered));
  assert.equal(registered.displayName, "whiskers");

  assert.deepEqual(await accounts.signIn(PROJECT, "username-password", { ...credentials, mode: "register" }), {
    error: 'That username is already taken in this project: pick another, or sign in with mode "login" if it is yours.',
    status: 409,
    code: "username_taken",
  });
  const loggedIn = await accounts.signIn(PROJECT, "username-password", { ...credentials, mode: "login" });
  assert.ok(!isFailure(loggedIn));
  assert.equal(loggedIn.playerId, registered.playerId);

  const refused = { error: "Invalid username or password", status: 401 };
  assert.deepEqual(
    await accounts.signIn(PROJECT, "username-password", { ...credentials, password: "wrong-one", mode: "login" }),
    refused
  );
  assert.deepEqual(
    await accounts.signIn(PROJECT, "username-password", { username: "nobody", password: "hunter22", mode: "login" }),
    refused
  );
  // The same username in another scope is another account.
  const editor = { ...PROJECT, scope: "editor", ownerId: "project:p1:scope:editor" };
  assert.deepEqual(await accounts.signIn(editor, "username-password", { ...credentials, mode: "login" }), refused);
});

test("local identity: a password sign-in racing the account's deletion issues no session and brings no account back", async () => {
  const { identity, accounts } = localIdentity();
  assert.ok(identity.deleteAccount);
  const deleteAccount = (playerId: string) => identity.deleteAccount!({ apiKey: KEY, scope: "production", sessionToken: null, playerId });
  const credentials = { username: "whiskers", password: "hunter22" };
  const registered = await accounts.signIn(PROJECT, "username-password", { ...credentials, mode: "register" });
  assert.ok(!isFailure(registered));
  // The deletion runs while the sign-in is between checking the password and issuing the session.
  const raced = await accounts.signIn(PROJECT, "username-password", { ...credentials, mode: "login" }, {
    admit: async () => {
      assert.equal(await deleteAccount(registered.playerId), true);
    },
  });
  assert.ok(isFailure(raced), "no session for a deleted account's password");
  assert.equal(raced.code, "sign_in_changed");
  assert.equal(await deleteAccount(registered.playerId), false, "the account stays gone");
  assert.deepEqual(await accounts.signIn(PROJECT, "username-password", { ...credentials, mode: "login" }), {
    error: "Invalid username or password",
    status: 401,
  });
});

// A device's sign-in has no credential or link to check again, so a deletion
// of its account while it was being admitted went unseen and the session landed under the same deterministic id. The
// account's incarnation (its row as admitted) is checked again where the session is written.
test("local identity: a device sign-in racing the account's deletion issues no session and brings no account back", async () => {
  const { identity, accounts } = localIdentity();
  const deleteAccount = (playerId: string) => identity.deleteAccount!({ apiKey: KEY, scope: "production", sessionToken: null, playerId });
  const first = await accounts.signIn(PROJECT, "system-uuid", { deviceId: "device-gone" });
  assert.ok(!isFailure(first));
  const raced = await accounts.signIn(PROJECT, "system-uuid", { deviceId: "device-gone" }, {
    admit: async () => {
      assert.equal(await deleteAccount(first.playerId), true);
    },
  });
  assert.ok(isFailure(raced), "no session for the account deleted while it was admitted");
  assert.equal(raced.code, "sign_in_changed");
  assert.equal(await deleteAccount(first.playerId), false, "the account stays gone");
  // Signing in again afterwards is a new account under the same id, admitted as such.
  const again = await accounts.signIn(PROJECT, "system-uuid", { deviceId: "device-gone" });
  assert.ok(!isFailure(again));
  assert.equal(again.playerId, first.playerId);
  // A first sign-in that another first sign-in of the same device beat to the account is no deletion: it signs in.
  const fresh = await accounts.signIn(PROJECT, "system-uuid", { deviceId: "device-new" }, {
    admit: async () => {
      assert.ok(!isFailure(await accounts.signIn(PROJECT, "system-uuid", { deviceId: "device-new" })));
    },
  });
  assert.ok(!isFailure(fresh));
});

test("local identity: a linked sign-in racing its unlinking issues no session on the account it was unlinked from", async () => {
  const { identity, accounts } = localIdentity();
  const main = await accounts.signIn(PROJECT, "system-uuid", { deviceId: "device-main" });
  assert.ok(!isFailure(main));
  const credentials = { username: "whiskers", password: "hunter22" };
  assert.equal(await accounts.link(PROJECT, main.playerId, "username-password", { ...credentials, mode: "register" }), true);
  const linked = (await accounts.listLinks(PROJECT, main.playerId)).find((l) => !l.primary);
  assert.ok(linked);
  assert.equal(await accounts.link(PROJECT, main.playerId, "system-uuid", { deviceId: "device-other" }), true);
  const other = (await accounts.listLinks(PROJECT, main.playerId)).find((l) => !l.primary && l.provider === "system-uuid");
  assert.ok(other);

  // The device's link is removed while its sign-in is being admitted: the session must not land on the main account.
  const raced = await accounts.signIn(PROJECT, "system-uuid", { deviceId: "device-other" }, {
    admit: async () => {
      assert.equal(await accounts.unlink(PROJECT, main.playerId, other.identityId), true);
    },
  });
  assert.ok(isFailure(raced), "no session on the account the sign-in was unlinked from");
  assert.equal(raced.code, "sign_in_changed");
  // The password's link removed the same way: no session on the main account either.
  const racedPassword = await accounts.signIn(PROJECT, "username-password", { ...credentials, mode: "login" }, {
    admit: async () => {
      assert.equal(await accounts.unlink(PROJECT, main.playerId, linked.identityId), true);
    },
  });
  assert.ok(isFailure(racedPassword));
  assert.equal(racedPassword.code, "sign_in_changed");
  const sessions = await identity.resolve({ apiKey: KEY, scope: "production", sessionToken: main.sessionToken });
  assert.ok(!isFailure(sessions) && sessions.player?.playerId === main.playerId, "the main account's own session is untouched");
  // Signed in again, the device lands on its own account now.
  const again = await accounts.signIn(PROJECT, "system-uuid", { deviceId: "device-other" });
  assert.ok(!isFailure(again));
  assert.notEqual(again.playerId, main.playerId);
});

test("local identity: a provider name is looked up, never an inherited property", async () => {
  const { accounts } = localIdentity();
  for (const provider of ["steam", "constructor", "__proto__", "toString"]) {
    assert.deepEqual(await accounts.signIn(PROJECT, provider, {}), {
      error: `"${provider}" is not a sign-in provider this backend knows. Use one of system-uuid, username-password.`,
      status: 400,
      code: "unknown_provider",
    });
  }
});

test("local identity: a provider that is switched off signs nobody in and links nothing, as the website answers", async () => {
  const identity = createLocalIdentity({
    db: openDatabase(":memory:"),
    projects: new Map([[KEY, "p1"]]),
    providers: ["system-uuid"],
  });
  const accounts = identity.accounts;
  assert.ok(accounts);
  const off = {
    error: 'Sign-in provider "username-password" is not enabled for this backend. Add it to PURR_BACKEND_LOCAL_PROVIDERS.',
    status: 403,
    code: "provider_not_enabled",
  };
  const credentials = { username: "whiskers", password: "hunter22", mode: "register" };
  assert.deepEqual(await accounts.signIn(PROJECT, "username-password", credentials), off);

  const session = await accounts.signIn(PROJECT, "system-uuid", { deviceId: "d" });
  assert.ok(!isFailure(session));
  assert.deepEqual(await accounts.link(PROJECT, session.playerId, "username-password", credentials), off);
  assert.deepEqual(accounts.providers(), ["system-uuid"]);
  // Still unknown, not "off", for a name that is no provider at all.
  assert.deepEqual(await accounts.signIn(PROJECT, "steam", {}), {
    error: '"steam" is not a sign-in provider this backend knows. Use one of system-uuid, username-password.',
    status: 400,
    code: "unknown_provider",
  });
});

test("local identity: rename reaches live sessions, delete ends them", async () => {
  const { identity, accounts } = localIdentity();
  const session = await accounts.signIn(PROJECT, "system-uuid", { deviceId: "d" });
  assert.ok(!isFailure(session));
  const player = async () => {
    const r = await identity.resolve({ apiKey: KEY, scope: "production", sessionToken: session.sessionToken });
    assert.ok(!isFailure(r));
    return r.player;
  };
  await accounts.rename(PROJECT, session.playerId, "Tom");
  assert.equal((await player())?.displayName, "Tom");
  await accounts.deleteAccount(PROJECT, session.playerId);
  assert.equal(await player(), null);
});

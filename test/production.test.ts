import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { DEFAULT_SCOPE } from "../src/scope.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex } from "../src/local/stores.ts";
import { createCachedObjectStorage, entryCost } from "../src/object-cache.ts";
import type {
  BanStore,
  ConfigLog,
  EntityStore,
  FriendStore,
  InventoryStore,
  FunctionLogStore,
  ObjectStorage,
  PlayerDataStore,
  PlayerFileIndex,
  PolicyStore,
  PrivacyLog,
  StatsStore,
  TicketStore,
} from "../src/ports.ts";
import { FencedError, PRIVACY_PRUNE_BATCH } from "../src/ports.ts";
import { createS3ObjectStorage } from "../src/s3/storage.ts";
import {
  banStoreContract,
  functionLogStoreContract,
  openCallStoreContract,
  configLogContract,
  deletionFenceContract,
  deletionOwnershipContract,
  entityStoreContract,
  entityWritesContract,
  eventStoreContract,
  friendStoreContract,
  inventoryStoreContract,
  objectStorageContract,
  paymentOrderContract,
  paymentSettingsContract,
  functionSettingsContract,
  scheduleStoreContract,
  hostingNoticeStoreContract,
  hostingLiveAlertStoreContract,
  fileDownloadStoreContract,
  projectPurgeContract,
  playerDataStoreContract,
  playerFileIndexContract,
  policyStoreContract,
  privacyLogContract,
  rateLimiterContract,
  statsStoreContract,
  ticketStoreContract,
  tradeStoreContract,
} from "./contracts.ts";

// The stores a deployment uses: PostgreSQL, S3, and the cache in front of S3.
// The cache and route tests need nothing. The PostgreSQL and S3 tests need
// real servers and are skipped without them: `npm run test:integration` runs
// them against the local containers named in test/integration.env.

const env = process.env;
const run = randomBytes(4).toString("hex");

// --- Valkey -----------------------------------------------------------------

const valkeyUrl = env.PURR_BACKEND_TEST_VALKEY_URL;
if (!valkeyUrl) {
  test("valkey rate limiter", { skip: "PURR_BACKEND_TEST_VALKEY_URL is not set" }, () => {});
} else {
  const { createValkeyClient } = await import("../src/valkey/client.ts");
  const { createValkeyRateLimiter } = await import("../src/valkey/rate-limiter.ts");
  const valkey = createValkeyClient({ url: valkeyUrl, tls: "off" });
  after(() => valkey.close());
  // The fallback refuses everything: the process's limiter also counts minute budgets while Valkey answers, but its
  // answer must never be the one given, so a single decision taken from it would fail the contract below.
  let fallbackDecided = 0;
  const limiter = createValkeyRateLimiter(valkey, {
    prefix: `purr-backend-test-${run}:`,
    fallback: {
      async check() {
        fallbackDecided++;
        return { limited: true, retryAfterSeconds: 999 };
      },
    },
  });
  rateLimiterContract("valkey rate limiter", () => limiter);

  test("valkey rate limiter: every decision above came from Valkey, and two instances share one budget", async () => {
    assert.ok(fallbackDecided > 0, "the process's limiter counted alongside Valkey");
    const second = createValkeyClient({ url: valkeyUrl, tls: "off" });
    const other = createValkeyRateLimiter(second, { prefix: `purr-backend-test-${run}:`, fallback: createMemoryRateLimiter() });
    const subject = `shared:${randomBytes(4).toString("hex")}`;
    assert.equal((await limiter.check(subject, 2, 60_000)).limited, false);
    assert.equal((await other.check(subject, 2, 60_000)).limited, false);
    assert.equal((await limiter.check(subject, 2, 60_000)).limited, true);
    assert.equal((await other.check(subject, 2, 60_000)).limited, true);
    second.close();
  });

  const { createValkeyOpenCalls } = await import("../src/valkey/open-calls.ts");
  openCallStoreContract("valkey open calls", () => ({
    store: createValkeyOpenCalls(valkey, { prefix: `purr-backend-test-${run}:` }),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }));

  test("valkey open calls: a call opened on one instance is open on another, and closed there too", async () => {
    const second = createValkeyClient({ url: valkeyUrl, tls: "off" });
    const here = createValkeyOpenCalls(valkey, { prefix: `purr-backend-test-${run}:` });
    const there = createValkeyOpenCalls(second, { prefix: `purr-backend-test-${run}:` });
    const callId = `call_${randomBytes(16).toString("base64url")}`;
    await here.open(callId, 30_000);
    assert.equal(await there.isOpen(callId), true);
    await there.close(callId);
    assert.equal(await here.isOpen(callId), false);
    second.close();
  });

  test("valkey open calls: a scope's calls at once are counted across instances, and never both take the last place", async () => {
    const second = createValkeyClient({ url: valkeyUrl, tls: "off" });
    const here = createValkeyOpenCalls(valkey, { prefix: `purr-backend-test-${run}:` });
    const there = createValkeyOpenCalls(second, { prefix: `purr-backend-test-${run}:` });
    const scope = `project:p-${randomBytes(6).toString("hex")}:scope:production`;
    const id = () => `call_${randomBytes(16).toString("base64url")}`;
    for (let i = 0; i < 4; i++) assert.equal(await here.admit(scope, id(), 30_000, 5), true);
    const last = await Promise.all([here.admit(scope, id(), 30_000, 5), there.admit(scope, id(), 30_000, 5)]);
    assert.deepEqual(last.filter(Boolean).length, 1, "one of the two took the fifth place");
    second.close();
  });
}

// --- PostgreSQL -------------------------------------------------------------

const databaseUrl = env.PURR_BACKEND_TEST_DATABASE_URL;
const noDatabase = databaseUrl ? false : "PURR_BACKEND_TEST_DATABASE_URL is not set";

type Postgres = {
  data: PlayerDataStore;
  files: PlayerFileIndex;
  policies: PolicyStore;
  privacy: PrivacyLog;
  configLog: ConfigLog;
  tickets: TicketStore;
  bans: BanStore;
  stats: StatsStore;
  friends: FriendStore;
  entities: EntityStore;
  inventory: InventoryStore;
  functionLogs: FunctionLogStore;
  reset(): Promise<void>;
  pool: import("pg").Pool;
};
let postgres: Promise<Postgres> | null = null;

/** The test schema's tables with an `owner_id` column: what a purge reaches. */
async function postgresOwnerTables(pool: import("pg").Pool): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT DISTINCT table_name FROM information_schema.columns
      WHERE table_schema = $1 AND column_name = 'owner_id'
        AND table_name IN (SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE')`,
    [schema]
  );
  return rows.map((r: { table_name: string }) => r.table_name);
}
const schema = `purr_test_${run}`;

function connect(): Promise<Postgres> {
  postgres ??= (async () => {
    const { default: pg } = await import("pg");
    const stores = await import("../src/postgres/stores.ts");
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 6 });
    // Twice, and at once: a second instance starting must find nothing to do and break nothing.
    await Promise.all([stores.migratePostgres(pool, schema), stores.migratePostgres(pool, schema)]);
    await stores.migratePostgres(pool, schema);
    return {
      pool,
      data: stores.createPostgresPlayerDataStore(pool, schema),
      files: stores.createPostgresPlayerFileIndex(pool, schema),
      policies: stores.createPostgresPolicyStore(pool, schema),
      privacy: stores.createPostgresPrivacyLog(pool, schema),
      configLog: stores.createPostgresConfigLog(pool, schema),
      tickets: stores.createPostgresTicketStore(pool, schema),
      bans: stores.createPostgresBanStore(pool, schema),
      stats: stores.createPostgresStatsStore(pool, schema),
      friends: stores.createPostgresFriendStore(pool, schema),
      entities: stores.createPostgresEntityStore(pool, schema),
      inventory: stores.createPostgresInventoryStore(pool, schema),
      functionLogs: stores.createPostgresFunctionLogStore(pool, schema),
      reset: async () => {
        // A test may have made the history refuse records (the stats contract); every other test needs it working.
        await pool.query(`DROP FUNCTION IF EXISTS ${schema}.refuse_history() CASCADE`);
        await pool.query(
          `TRUNCATE ${schema}.player_data, ${schema}.player_files, ${schema}.access_policies, ${schema}.privacy_log, ${schema}.config_log, ${schema}.server_tickets, ${schema}.player_bans, ` +
            `${schema}.stat_definitions, ${schema}.player_stats, ${schema}.leaderboard_names, ${schema}.player_friends, ${schema}.player_blocks_kept, ${schema}.player_friend_codes, ${schema}.player_entities, ${schema}.name_claims, ` +
            `${schema}.item_definitions, ${schema}.player_inventory, ${schema}.player_inventory_history, ${schema}.player_purchase_counts, ` +
            `${schema}.player_item_instances, ${schema}.player_season_claims, ${schema}.season_calendars, ${schema}.player_trades, ${schema}.player_trade_counts, ${schema}.player_orders, ${schema}.payment_settings, ${schema}.function_settings, ` +
            `${schema}.function_schedules, ${schema}.function_schedule_states, ${schema}.function_schedule_runs, ` +
            `${schema}.event_rules, ${schema}.event_rule_states, ${schema}.event_rule_runs, ${schema}.event_deliveries, ` +
            // TRUNCATE fires no row trigger: the files' and the data's counters and the queued objects are emptied with them.
            `${schema}.project_file_bytes, ${schema}.project_data_bytes, ${schema}.file_objects_pending, ${schema}.function_logs, ${schema}.hosting_notices, ` +
            `${schema}.hosting_live_alerts`
        );
      },
    };
  })();
  return postgres;
}

after(async () => {
  if (!postgres) return;
  const { pool } = await postgres;
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.end();
});

if (noDatabase) {
  test("postgres stores", { skip: noDatabase }, () => {});
} else {
  playerDataStoreContract("postgres data store", async () => {
    const pg = await connect();
    await pg.reset();
    return pg.data;
  });
  test("postgres: an emptied scope leaves no counter rows behind for every later check to read", async () => {
    // Rows at 0 bytes used to stay for ever and every check read them all.
    const pg = await connect();
    await pg.reset();
    const project = `race${Date.now().toString(36)}`;
    const owner = (scope: string) => `project:${project}:scope:${scope}`;
    for (let i = 0; i < 20; i++) assert.ok((await pg.data.set(owner("gone"), `p${i}`, "k", "1", { maxKeys: 10 })).ok);
    for (let i = 0; i < 20; i++) await pg.data.deleteAll(owner("gone"), `p${i}`);
    const left = await pg.pool.query(`SELECT count(*)::int AS n FROM ${schema}.project_data_bytes WHERE owner_id = $1`, [owner("gone")]);
    assert.equal(left.rows[0].n, 0, "an emptied scope's counter rows stayed");
    // Written again, it is counted again from nothing.
    const again = await pg.data.set(owner("gone"), "p0", "k", "1", { maxKeys: 10, project: { maxBytes: 1_000_000, maxScopes: 10 } });
    assert.ok(again.ok && again.projectBytes === 2, JSON.stringify(again));
  });
  test("postgres: two first writes to new scopes at once never both pass the project's scope bound", async () => {
    // Two writers both read 9 populated scopes before either committed; both must not commit (11 of 10).
    const pg = await connect();
    await pg.reset();
    const project = `scoperace${Date.now().toString(36)}`;
    const owner = (scope: string) => `project:${project}:scope:${scope}`;
    const limits = { maxBytes: 1_000_000, maxScopes: 10 };
    for (let i = 0; i < 9; i++) assert.ok((await pg.data.set(owner(`s${i}`), "p", "k", "1", { maxKeys: 10, project: limits })).ok);
    // A test-only trigger holds the first write after its check, until the test lets it go: no timing involved.
    const HOLD = 4_761_301;
    await pg.pool.query(
      `CREATE FUNCTION ${schema}.hold_scope_race() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.key = 'held' THEN PERFORM pg_advisory_lock_shared(${HOLD}); PERFORM pg_advisory_unlock_shared(${HOLD}); END IF;
         RETURN NEW;
       END $$`
    );
    await pg.pool.query(
      `CREATE TRIGGER hold_scope_race BEFORE INSERT ON ${schema}.player_data FOR EACH ROW EXECUTE FUNCTION ${schema}.hold_scope_race()`
    );
    const holder = await pg.pool.connect();
    const waiting = async () =>
      (await pg.pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).rows[0].n as number;
    const settle = (p: Promise<unknown>) => p.then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e }));
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [HOLD]);
      const first = settle(pg.data.set(owner("new-a"), "p", "held", "1", { maxKeys: 10, project: limits }));
      for (let i = 0; (await waiting()) < 1; i++) {
        assert.ok(i < 500, "the first write never reached its hold");
        await new Promise((r) => setTimeout(r, 10));
      }
      let secondDone = false;
      const second = settle(pg.data.set(owner("new-b"), "p", "k", "1", { maxKeys: 10, project: limits })).finally(() => (secondDone = true));
      // The second either finishes (the race) or waits behind the first's admission (the fix).
      for (let i = 0; !secondDone && (await waiting()) < 2; i++) {
        assert.ok(i < 500, "the second write neither finished nor waited");
        await new Promise((r) => setTimeout(r, 10));
      }
      await holder.query("SELECT pg_advisory_unlock($1)", [HOLD]);
      const [a, b] = await Promise.all([first, second]);
      assert.ok(a.ok, `the first write was refused: ${a.ok ? "" : String(a.e)}`);
      assert.ok(!b.ok, "the second write was admitted as an 11th scope while the first was not yet committed");
      assert.equal(((b as { e: unknown }).e as { reason?: string }).reason, "project_scope_limit");
      const scopes = await pg.pool.query(
        `SELECT count(DISTINCT owner_id)::int AS n FROM ${schema}.project_data_bytes WHERE project = $1 AND bytes > 0`,
        [project]
      );
      assert.equal(scopes.rows[0].n, 10);
    } finally {
      await holder.query("SELECT pg_advisory_unlock_all()");
      holder.release();
      await pg.pool.query(`DROP TRIGGER IF EXISTS hold_scope_race ON ${schema}.player_data`);
      await pg.pool.query(`DROP FUNCTION IF EXISTS ${schema}.hold_scope_race()`);
    }
  });

  playerFileIndexContract("postgres file index", async () => {
    const pg = await connect();
    await pg.reset();
    return pg.files;
  });

  privacyLogContract("postgres privacy log", async () => {
    const pg = await connect();
    await pg.reset();
    return pg.privacy;
  });

  ticketStoreContract("postgres ticket store", async () => {
    const pg = await connect();
    await pg.reset();
    return pg.tickets;
  });

  banStoreContract("postgres ban store", async () => {
    const pg = await connect();
    await pg.reset();
    const rows = async (ownerId: string) =>
      Number((await pg.pool.query(`SELECT COUNT(*) AS n FROM ${schema}.player_bans WHERE owner_id = $1`, [ownerId])).rows[0].n);
    return { store: pg.bans, rows };
  });

  // A ban or lift sweeps the owner's bans that ran out (`BanStore.set`/`lift`). Under READ COMMITTED the sweep picks its
  // rows from its snapshot: a renewal of one of them committed while the sweep waits for that row's lock must survive,
  // so the delete checks the end again on the row it deletes.
  for (const step of ["set", "lift"] as const) {
    test(`postgres ban store: a renewal committed while a ${step}'s sweep waits for the row is never swept`, async () => {
      const pg = await connect();
      await pg.reset();
      const at = (minute: number) => new Date(Date.UTC(2026, 10, 24, 12, minute)).toISOString();
      const OWNER_ID = "project:p1:scope:production";
      const [A, B] = ["a".repeat(64), "b".repeat(64)];
      await pg.bans.set(OWNER_ID, A, at(10), at(0));
      await pg.bans.set(OWNER_ID, B, null, at(0));
      const renewal = await pg.pool.connect();
      try {
        await renewal.query("BEGIN");
        await renewal.query(`UPDATE ${schema}.player_bans SET expires_at = $3 WHERE owner_id = $1 AND subject = $2`, [OWNER_ID, A, "2027-01-01T00:00:00.000Z"]);
        // The sweep sees A as ended (its snapshot) and waits for the renewal's row lock.
        const sweeping = step === "set" ? pg.bans.set(OWNER_ID, B, null, at(20)) : pg.bans.lift(OWNER_ID, B, at(20));
        for (let i = 0; i < 100; i++) {
          const waiting = await pg.pool.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%player_bans%' AND pid <> pg_backend_pid()`
          );
          if (waiting.rows[0].n > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await renewal.query("COMMIT");
        await sweeping;
      } finally {
        renewal.release();
      }
      assert.deepEqual(await pg.bans.get(OWNER_ID, A, at(20)), { expiresAt: "2027-01-01T00:00:00.000Z" }, "the renewed ban is in force");
    });
  }

  // While an older build still runs beside this one (blue-green, or a rollback), its sweep reads the same queue. Before
  // held cancellations (ea21587) a row with `due_at` NULL was due now, and the sweep forgot it after one removal: a held
  // cancellation it took early let the cancelled upload's late bytes stay for good.
  test("postgres file index: a cancellation a deletion holds is not due to the sweep of the build before held cancellations", async () => {
    const pg = await connect();
    await pg.reset();
    const OWNER_ID = "project:p1:scope:production";
    const reservedUntil = "2999-01-01T00:00:00.000Z";
    await pg.files.queueObject(OWNER_ID, "a", { entityId: "", name: "save", objectId: "o1" }, reservedUntil);
    const taken = await pg.files.pendingObjects({ ownerId: OWNER_ID, playerId: "a", limit: 10 });
    await pg.files.objectsRemoved(taken.map((p) => p.id));
    // ea21587's sweep, word for word (src/postgres/stores.ts `pendingObjects` with `at`, no player).
    const oldSweep = await pg.pool.query(
      `UPDATE ${schema}.file_objects_pending SET due_at = NULL WHERE id IN (
         SELECT id FROM ${schema}.file_objects_pending
         WHERE ($1::text IS NULL OR (owner_id = $1 AND player_id = $2)) AND ($3::timestamptz IS NULL OR due_at IS NULL OR due_at <= $3)
         ORDER BY id LIMIT $4 FOR UPDATE SKIP LOCKED
       ) RETURNING id`,
      [null, null, new Date().toISOString(), 100]
    );
    assert.equal(oldSweep.rowCount, 0, "the older sweep leaves the held cancellation alone until the reservation runs out");
    // Once it has run out, either build's sweep takes it, and the row goes when the bytes are gone.
    const due = await pg.files.pendingObjects({ at: reservedUntil, limit: 10 });
    assert.deepEqual(due.map((p) => p.objectId), ["o1"]);
  });

  // A deletion that runs whole between an upload's deletion check and its reservation
  // must leave the upload no reservation and no bytes sent; the reservation is fenced like the indexed write.
  test("postgres: an account deleted between an upload's check and its reservation gets no reservation and no bytes", async () => {
    const stores = await import("../src/postgres/stores.ts");
    const pg = await connect();
    await pg.reset();
    const objects = new Map<string, Buffer>();
    let puts = 0;
    const storage: ObjectStorage = {
      describe: () => "memory",
      async put(key, data) {
        puts++;
        objects.set(key, data);
      },
      get: async (key) => objects.get(key) ?? null,
      async del(keys) {
        for (const key of keys) objects.delete(key);
      },
    };
    const index = stores.createPostgresPlayerFileIndex(pg.pool, schema);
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
    const db = openDatabase(":memory:");
    const app = createApp({
      identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }),
      data: stores.createPostgresPlayerDataStore(pg.pool, schema),
      files,
      privacy: stores.createPostgresPrivacyLog(pg.pool, schema),
      configLog: stores.createPostgresConfigLog(pg.pool, schema),
      stats: stores.createPostgresStatsStore(pg.pool, schema),
      storage,
      limiter: createMemoryRateLimiter(),
    });
    const session = await signedIn(app);
    let deleted = 0;
    pause = async () => {
      deleted = (await call(app, "DELETE", "/api/player", session)).status;
    };
    const upload = await call(app, "PUT", "/api/player/files/save", session, Buffer.from("late bytes"));
    assert.equal(deleted, 200, "the deletion ran whole in the pause");
    assert.ok([409, 410].includes(upload.status), `${upload.status} ${JSON.stringify(upload.json)}`);
    assert.equal(puts, 0, "no byte was sent after the deletion answered done");
    await app.removeDueObjects();
    assert.equal(objects.size, 0);
  });

  friendStoreContract("postgres friend store", async () => {
    const pg = await connect();
    await pg.reset();
    return pg.friends;
  });

  statsStoreContract(
    "postgres stats store",
    async () => {
      const pg = await connect();
      await pg.reset();
      return pg.stats;
    },
    async () => {
      const pg = await connect();
      await pg.reset();
      return {
        store: pg.stats,
        log: pg.configLog,
        breakHistory: async () => {
          await pg.pool.query(
            `CREATE FUNCTION ${schema}.refuse_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'history unavailable'; END $$`
          );
          await pg.pool.query(`CREATE TRIGGER refuse_history BEFORE INSERT ON ${schema}.config_log FOR EACH ROW EXECUTE FUNCTION ${schema}.refuse_history()`);
        },
      };
    }
  );

  inventoryStoreContract("postgres inventory store", async () => {
    const pg = await connect();
    await pg.reset();
    return { inventory: pg.inventory, entities: pg.entities, privacy: pg.privacy };
  });

  paymentSettingsContract("postgres payment settings", async () => {
    const pg = await connect();
    await pg.reset();
    const stores = await import("../src/postgres/stores.ts");
    return stores.createPostgresPaymentSettingsStore(pg.pool, schema);
  });

  functionSettingsContract("postgres function settings", async () => {
    const pg = await connect();
    await pg.reset();
    const stores = await import("../src/postgres/stores.ts");
    return stores.createPostgresFunctionSettingsStore(pg.pool, schema);
  });

  scheduleStoreContract("postgres schedules", async () => {
    const pg = await connect();
    await pg.reset();
    const { createPostgresScheduleStore } = await import("../src/postgres/schedules.ts");
    return createPostgresScheduleStore(pg.pool, schema);
  });

  projectPurgeContract("postgres project purge", async () => {
    const pg = await connect();
    await pg.reset();
    const { createPostgresProjectPurge } = await import("../src/postgres/project-purge.ts");
    const purge = createPostgresProjectPurge(pg.pool, schema);
    // What other tests left under p1 in tables `reset` does not empty: gone first, so the counts here are this test's.
    await purge.purge("p1", 1_000_000);
    return {
      purge,
      data: pg.data,
      configLog: pg.configLog,
      bans: pg.bans,
      async rowsOf(ownerId: string) {
        let rows = 0;
        for (const table of await postgresOwnerTables(pg.pool)) {
          rows += Number((await pg.pool.query(`SELECT count(*) AS n FROM ${schema}."${table}" WHERE owner_id = $1`, [ownerId])).rows[0].n);
        }
        return rows;
      },
    };
  });

  test("every PostgreSQL table is addressed by owner id, so a purged project's rows are all found; the one exception is named", async () => {
    const pg = await connect();
    const all = (await pg.pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`, [schema])).rows.map(
      (r: { table_name: string }) => r.table_name
    );
    const owned = new Set(await postgresOwnerTables(pg.pool));
    // `project_file_bytes` is per project (`project`), and the purge removes it by the project id; `schema_migrations`
    // is the migrations' own bookkeeping, about no project.
    assert.deepEqual(all.filter((t: string) => !owned.has(t)).sort(), ["project_file_bytes", "schema_migrations"]);
  });

  hostingNoticeStoreContract("postgres hosting notices", async () => {
    const pg = await connect();
    await pg.reset();
    const { createPostgresHostingNoticeStore } = await import("../src/postgres/hosting-notices.ts");
    return createPostgresHostingNoticeStore(pg.pool, schema);
  });

  fileDownloadStoreContract("postgres file download counts", async () => {
    const pg = await connect();
    const stores = await import("../src/postgres/stores.ts");
    return stores.createPostgresFileDownloadStore(pg.pool, schema);
  });

  test("postgres: a project's purge erases its file download counters, every month, and no other project's", async () => {
    const pg = await connect();
    const stores = await import("../src/postgres/stores.ts");
    const { createPostgresProjectPurge } = await import("../src/postgres/project-purge.ts");
    const downloads = stores.createPostgresFileDownloadStore(pg.pool, schema);
    const [gone, kept, neighbour] = [`pd${run}`, `pd${run}x`, `pd${run}0`];
    await downloads.add([
      { projectId: gone, month: "2026-12", bytes: 10 },
      { projectId: gone, month: "2027-01", bytes: 20 },
      { projectId: kept, month: "2026-12", bytes: 30 },
      { projectId: neighbour, month: "2026-12", bytes: 40 },
    ]);
    const result = await createPostgresProjectPurge(pg.pool, schema).purge(gone, 1_000_000);
    assert.equal(result.remaining, 0);
    assert.deepEqual(
      [await downloads.total(gone, "2026-12"), await downloads.total(gone, "2027-01"), await downloads.total(kept, "2026-12"), await downloads.total(neighbour, "2026-12")],
      [0, 0, 30, 40]
    );
  });

  hostingLiveAlertStoreContract("postgres live check marks", async () => {
    const pg = await connect();
    await pg.reset();
    const { createPostgresHostingLiveAlertStore } = await import("../src/postgres/hosting-notices.ts");
    return createPostgresHostingLiveAlertStore(pg.pool, schema);
  });

  eventStoreContract("postgres events", async () => {
    const pg = await connect();
    await pg.reset();
    const { createPostgresEventStore } = await import("../src/postgres/events.ts");
    return { events: createPostgresEventStore(pg.pool, schema), privacy: pg.privacy };
  });

  paymentOrderContract("postgres orders", async () => {
    const pg = await connect();
    await pg.reset();
    return { inventory: pg.inventory, privacy: pg.privacy };
  });

  tradeStoreContract("postgres trades", async () => {
    const pg = await connect();
    await pg.reset();
    return { inventory: pg.inventory, friends: pg.friends, privacy: pg.privacy };
  });

  entityStoreContract("postgres entity store", async () => {
    const pg = await connect();
    await pg.reset();
    return pg.entities;
  });

  entityWritesContract("postgres stores", async () => {
    const pg = await connect();
    await pg.reset();
    return { entities: pg.entities, data: pg.data, files: pg.files, stats: pg.stats, privacy: pg.privacy };
  });

  deletionFenceContract("postgres stores", async () => {
    const pg = await connect();
    await pg.reset();
    return { data: pg.data, files: pg.files, stats: pg.stats, tickets: pg.tickets, friends: pg.friends, functionLogs: pg.functionLogs, privacy: pg.privacy };
  });

  deletionOwnershipContract("postgres stores", async () => {
    const pg = await connect();
    await pg.reset();
    const { createPostgresEventStore } = await import("../src/postgres/events.ts");
    return {
      data: pg.data,
      files: pg.files,
      stats: pg.stats,
      tickets: pg.tickets,
      friends: pg.friends,
      functionLogs: pg.functionLogs,
      entities: pg.entities,
      inventory: pg.inventory,
      events: createPostgresEventStore(pg.pool, schema),
      privacy: pg.privacy,
    };
  });

  // A step that waited (for its locks, or anything else) past its deletion's
  // lease erases nothing even while the record is still the newest and unfinished. The lease is checked with the
  // database's time after the locks (`clock_timestamp()`, not the transaction's start), against the record's last renewal.
  test("postgres stores: an erasing step whose deletion was last renewed longer ago than its lease removes nothing", async () => {
    const pg = await connect();
    await pg.reset();
    const { DeletionFencedError } = await import("../src/ports.ts");
    const owner = "project:p1:scope:production";
    const subject = "lease-subject-hash";
    const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
    await pg.data.set(owner, "p", "k", "1", { maxKeys: 10 });
    const stale = await pg.privacy.append(owner, { action: "account_deleted", actor: "player", subject, at: at(60_000), retained: {} });
    const fence = { ownerId: owner, subject, deletionId: stale.id, leaseMs: 15_000 };
    await assert.rejects(pg.data.deleteAll(owner, "p", fence), DeletionFencedError, "last heard of a minute ago");
    assert.equal((await pg.data.list(owner, "p")).length, 1, "nothing was removed");
    // Renewed (as `deletionLease` does before every step): the same step runs.
    assert.equal(await pg.privacy.renew(owner, stale.id, at(0), at(120_000)), true);
    await pg.data.deleteAll(owner, "p", fence);
    assert.equal((await pg.data.list(owner, "p")).length, 0);
  });

  functionLogStoreContract("postgres function logs", async () => {
    const pg = await connect();
    await pg.reset();
    return pg.functionLogs;
  });

  test("postgres: a deletion recorded while a write is in its transaction waits for it, so the write is never past it unseen", async () => {
    const pg = await connect();
    await pg.reset();
    const subject = "racing-subject";
    // A player's write in the middle of its transaction: it holds the shared side of the player's fence, as
    // `checkFence` takes it.
    const client = await pg.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [`deletion-fence\nproject:p1:scope:production\n${subject}`]);
      let recorded = false;
      const recording = pg.privacy
        .append("project:p1:scope:production", { action: "account_deleted", actor: "player", subject, at: "2026-11-18T12:00:00.000Z", retained: {} })
        .then(() => (recorded = true));
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(recorded, false, "the deletion waits for the write's transaction");
      await client.query("COMMIT");
      await recording;
      assert.equal(recorded, true);
    } finally {
      client.release();
    }
  });

  test("postgres: a write waiting on the fence sees the deletion committed meanwhile, and writes nothing", async () => {
    // The other direction of the race above, and the one a merged statement would break: in READ COMMITTED a plain
    // statement's snapshot is taken before it waits for a lock it calls, so a fence read in the same statement as its
    // lock would miss a deletion committed during the wait.
    const pg = await connect();
    await pg.reset();
    const owner = "project:p1:scope:production";
    const subject = "waiting-subject";
    // A deletion being recorded, as `PrivacyLog.append` records one: the fence's exclusive lock, then the record.
    const deleting = await pg.pool.connect();
    try {
      await deleting.query("BEGIN");
      await deleting.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`deletion-fence\n${owner}\n${subject}`]);
      await deleting.query(
        `INSERT INTO ${schema}.privacy_log (owner_id, subject, action, actor, at, retained) VALUES ($1, $2, 'account_deleted', 'player', $3, '{}')`,
        [owner, subject, "2026-11-28T12:00:00.000Z"]
      );
      // A write decided before the deletion (generation '': no deletion seen), now waiting on the fence.
      let settled = false;
      const write = pg.data
        .set(owner, "racing-player", "gold", "1", { maxKeys: 10, generation: "", writeId: "w-racing", subject })
        .finally(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(settled, false, "the write waits for the deletion's transaction");
      await deleting.query("COMMIT");
      await assert.rejects(write, (err: unknown) => err instanceof FencedError, "the write sees the deletion and is refused");
      assert.equal(await pg.data.get(owner, "racing-player", "gold"), null, "nothing was written");
    } finally {
      deleting.release();
    }
  });

  test("postgres: a fenced write takes its locks, fence and registry check in one round trip", async () => {
    // Each statement is a round trip (13 ms in production): the locks, the fence's lock and read, and the registry
    // check run as one call (`purr_write_prelude`). Pinned here so no change
    // adds one back unnoticed.
    const pg = await connect();
    await pg.reset();
    const { default: pgLib } = await import("pg");
    const stores = await import("../src/postgres/stores.ts");
    const counted = new pgLib.Pool({ connectionString: databaseUrl, max: 1 });
    const statements: string[] = [];
    const record = (client: any) => {
      if (client && !client.__counted) {
        const query = client.query.bind(client);
        client.query = (...args: any[]) => {
          statements.push(String(typeof args[0] === "string" ? args[0] : args[0]?.text).trim().replace(/\s+/g, " ").slice(0, 40));
          return query(...args);
        };
        client.__counted = true;
      }
      return client;
    };
    const connectRaw = counted.connect.bind(counted) as (cb?: (...a: any[]) => void) => any;
    (counted as any).connect = (cb?: (err: unknown, client: any, done: unknown) => void) =>
      cb ? connectRaw((err: unknown, client: any, done: unknown) => cb(err, record(client), done)) : connectRaw().then(record);
    try {
      const data = stores.createPostgresPlayerDataStore(counted, schema);
      const owner = "project:p1:scope:production";
      const fence = { generation: "", writeId: "w-count", subject: "count-subject" };

      statements.length = 0;
      assert.equal((await data.set(owner, "counted", "gold", "1", { maxKeys: 10, ...fence })).ok, true);
      assert.equal(statements.length, 6, `a new key of the player: ${JSON.stringify(statements)}`);

      await pg.pool.query(
        `INSERT INTO ${schema}.player_entities (owner_id, player_id, entity_id, type, name, created_at) VALUES ($1, 'counted', 'ent_counted', 'characters', 'Hero', NOW())`,
        [owner]
      );
      statements.length = 0;
      assert.equal((await data.set(owner, "counted", "level", "2", { maxKeys: 10, ...fence, registered: true }, "ent_counted")).ok, true);
      assert.equal(statements.length, 6, `a new key of a registered entity: ${JSON.stringify(statements)}`);
    } finally {
      await counted.end();
    }
  });

  test("postgres: a connection dropped in the middle of a transaction fails that call, never the process, and the next call works", async () => {
    // pg emits "error" on a checked-out client whose server connection ends (a restart, a failover, an
    // administrator's pg_terminate_backend); with no listener Node throws it as uncaught and the service goes down.
    const pg = await connect();
    await pg.reset();
    const { default: pgLib } = await import("pg");
    const stores = await import("../src/postgres/stores.ts");
    const { transaction } = await import("../src/postgres/pool.ts");
    const name = `purr-test-dropped-${run}`;
    // One connection: the next call works only if the broken one was discarded, not handed out again.
    const pool = new pgLib.Pool({ connectionString: databaseUrl, max: 1, application_name: name });
    pool.on("error", () => {});
    const privacy = stores.createPostgresPrivacyLog(pool, schema);
    const owner = "project:p1:scope:production";
    const deleted = (subject: string) => ({ action: "account_deleted" as const, actor: "player" as const, subject, at: "2026-11-25T12:00:00.000Z", retained: {} });
    const holder = await pg.pool.connect();
    try {
      // Dropped while a statement runs: the deletion waits for the fence a player's write holds.
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [`deletion-fence\n${owner}\nsubject-a`]);
      const waiting = privacy.append(owner, deleted("subject-a"));
      waiting.catch(() => {});
      let pid: number | undefined;
      for (let i = 0; i < 100 && pid === undefined; i++) {
        const found = await pg.pool.query("SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'", [name]);
        pid = found.rows[0]?.pid;
        if (pid === undefined) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(pid, "the deletion's transaction waits on the fence");
      await pg.pool.query("SELECT pg_terminate_backend($1)", [pid]);
      await assert.rejects(waiting, (err: unknown) => err instanceof Error && !(err instanceof FencedError));
      await holder.query("COMMIT");

      // Dropped while the transaction is idle between two statements: the error has no query to go to.
      await assert.rejects(
        transaction(pool, async (client) => {
          const own = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          await pg.pool.query("SELECT pg_terminate_backend($1)", [own]);
          await new Promise((resolve) => setTimeout(resolve, 300));
          await client.query("SELECT 1");
        })
      );

      // Still here, and the next transaction on the same pool works.
      await privacy.append(owner, deleted("subject-b"));
      assert.deepEqual((await privacy.list(owner, { subject: "subject-b", limit: 10 })).map((r) => r.subject), ["subject-b"]);
    } finally {
      holder.release();
      await pool.end();
    }
  });

  configLogContract("postgres configuration history", async () => {
    const pg = await connect();
    await pg.reset();
    return pg.configLog;
  });

  policyStoreContract("postgres policy store", async () => {
    const pg = await connect();
    await pg.reset();
    return pg.policies;
  });

  test("postgres: limits hold when many writers of one player race", async () => {
    const { data, files, reset } = await connect();
    await reset();
    const owner = "project:p1:scope:production";

    // 12 different new keys at once against a limit of 5: exactly 5 land.
    const writes = await Promise.all(
      Array.from({ length: 12 }, (_, i) => data.set(owner, "racer", `k${i}`, "1", { maxKeys: 5 }))
    );
    assert.equal(writes.filter((w) => w.ok).length, 5);
    assert.equal((await data.list(owner, "racer")).length, 5);

    // 10 writers who all read version 0: one creates the key, nine are told they lost.
    const creates = await Promise.all(
      Array.from({ length: 10 }, (_, i) => data.set(owner, "racer2", "once", String(i), { ifVersion: 0, maxKeys: 5 }))
    );
    assert.equal(creates.filter((w) => w.ok).length, 1);
    assert.equal((await data.get(owner, "racer2", "once"))?.version, 1);

    // Files: 8 uploads of 40 bytes against 100 bytes in total: two fit.
    const entry = (name: string) => ({ name, size: 40, contentType: "a/b", etag: "e".repeat(64), updatedAt: new Date().toISOString() });
    const puts = await Promise.all(
      Array.from({ length: 8 }, (_, i) => files.put(owner, "racer", entry(`f${i}`), { maxFiles: 10, maxTotalBytes: 100 }))
    );
    assert.equal(puts.filter((p) => p.ok).length, 2);
  });

  test("postgres: one player's burst never starves the pool, and a write that committed never answers 5xx", async () => {
    // Found by `npm run stress` against production (2026-11-27): 110 writes of one player at once held every
    // connection while they waited on that player's rows, everyone else timed out waiting for a connection
    // (500), and writes that had committed answered 500 too (13 grants paid twice on a retry). Production's
    // 13 ms round trips are what made the queue long; the same burst here gets 10 ms per query, and a small pool.
    const { default: pg } = await import("pg");
    const stores = await import("../src/postgres/stores.ts");
    const { guardPool } = await import("../src/postgres/pool.ts");
    await (await connect()).reset();
    const pool = guardPool(new pg.Pool({ connectionString: databaseUrl, max: 4, connectionTimeoutMillis: 1_000 }));
    pool.on("connect", (client) => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
        const later = new Promise((r) => setTimeout(r, 10)).then(() => query(...args));
        if (typeof args[args.length - 1] === "function") {
          later.catch(() => {});
          return undefined;
        }
        return later;
      };
    });
    try {
      const db = openDatabase(":memory:");
      const app = createApp({
        identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"], ["sk_test", "p1"], ["ak_test", "p1"]]) }),
        data: stores.createPostgresPlayerDataStore(pool, schema),
        files: stores.createPostgresPlayerFileIndex(pool, schema),
        privacy: stores.createPostgresPrivacyLog(pool, schema),
        configLog: stores.createPostgresConfigLog(pool, schema),
        stats: stores.createPostgresStatsStore(pool, schema),
        storage: slowStorage().storage,
        limiter: createMemoryRateLimiter(),
      });
      const signIn = async (deviceId: string) => {
        const res = await call(app, "POST", "/api/lobby/auth", {}, JSON.stringify({ provider: "system-uuid", credentials: { deviceId } }));
        return { session: { "x-player-session": res.json.sessionToken }, playerId: res.json.playerId as string };
      };
      // A sum, so the stored value counts the writes that answered 200. A stat a server's write creates is a "set"
      // (`CREATED_STAT`): every write of 1 would leave 1 however many landed.
      const defined = await call(
        app,
        "PUT",
        "/api/admin/stats",
        { authorization: "Bearer ak_test" },
        JSON.stringify({ version: 1, stats: [{ name: "games", aggregation: "sum" }] }),
      );
      assert.equal(defined.status, 200, JSON.stringify(defined.json));
      const burster = await signIn("burster");
      const bystander = await signIn("bystander");

      const burst = Array.from({ length: 60 }, (_, i) =>
        call(app, "PUT", `/api/player/data/k${i}`, burster.session, JSON.stringify({ value: i })),
      );
      const sums = Array.from({ length: 60 }, () =>
        call(
          app,
          "POST",
          `/api/server/players/${burster.playerId}/stats`,
          { authorization: "Bearer sk_test" },
          JSON.stringify({ updates: [{ name: "games", value: 1 }] }),
        ),
      );
      // Someone else playing meanwhile, one request after another as a game client does.
      const bystanderAnswers: number[] = [];
      const playing = (async () => {
        for (let i = 0; i < 5; i++) bystanderAnswers.push((await call(app, "GET", "/api/player/data", bystander.session)).status);
      })();
      const answers = await Promise.all([...burst, ...sums]);
      await playing;

      for (const a of answers) {
        assert.ok(
          a.status === 200 || (a.status === 429 && a.json?.code === "too_many_concurrent_requests") || (a.status === 503 && a.json?.code === "database_busy"),
          `${a.status} ${a.json?.code}`,
        );
      }
      assert.deepEqual(bystanderAnswers, [200, 200, 200, 200, 200], "another player is never starved by one player's burst");

      // What answered 200 is exactly what is stored: no refused request wrote, no committed one was refused.
      const stored = await call(app, "GET", "/api/player/data", burster.session);
      assert.equal(stored.json.entries.length, (await Promise.all(burst)).filter((a) => a.status === 200).length);
      const stats = await call(app, "GET", `/api/server/players/${burster.playerId}/stats`, { authorization: "Bearer sk_test" });
      const games = stats.json.stats.find((s: { name: string }) => s.name === "games")?.value ?? 0;
      const summed = (await Promise.all(sums)).filter((a) => a.status === 200).length;
      // The server's lane is its own: the player's burst never refuses every one of them (with one shared gate it
      // did, and this count was 0 = 0).
      assert.ok(summed > 0, "a game server's writes for the player get through the player's own burst");
      assert.equal(games, summed);
    } finally {
      await pool.end();
    }
  });

  test("postgres: concurrent server sums for one player all count, and concurrent writes to a new stat create it once", async () => {
    // Every write in the store at once (the gate opened wide, as many instances would send them): the sum is the
    // store's to keep atomic, never the gate's.
    const { pool, reset } = await connect();
    await reset();
    const stores = await import("../src/postgres/stores.ts");
    const db = openDatabase(":memory:");
    const configLog = stores.createPostgresConfigLog(pool, schema);
    const app = createApp({
      identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"], ["sk_test", "p1"], ["ak_test", "p1"]]) }),
      data: stores.createPostgresPlayerDataStore(pool, schema),
      files: stores.createPostgresPlayerFileIndex(pool, schema),
      privacy: stores.createPostgresPrivacyLog(pool, schema),
      configLog,
      stats: stores.createPostgresStatsStore(pool, schema),
      storage: slowStorage().storage,
      limiter: createMemoryRateLimiter(),
      limits: { ...DEFAULT_LIMITS, concurrentRequestsPerPlayer: 40 },
    });
    const admin = { authorization: "Bearer ak_test" };
    const server = { authorization: "Bearer sk_test" };
    const defined = await call(app, "PUT", "/api/admin/stats", admin, JSON.stringify({ version: 1, stats: [{ name: "games", aggregation: "sum" }] }));
    assert.equal(defined.status, 200, JSON.stringify(defined.json));
    const res = await call(app, "POST", "/api/lobby/auth", {}, JSON.stringify({ provider: "system-uuid", credentials: { deviceId: "summed" } }));
    const path = `/api/server/players/${res.json.playerId}/stats`;
    const write = (name: string) => call(app, "POST", path, server, JSON.stringify({ updates: [{ name, value: 1 }] }));
    const valueOf = async (name: string) =>
      (await call(app, "GET", path, server)).json.stats.find((s: { name: string }) => s.name === name)?.value ?? null;

    const sums = await Promise.all(Array.from({ length: 30 }, () => write("games")));
    assert.deepEqual(sums.map((a) => a.status), sums.map(() => 200), JSON.stringify(sums.find((a) => a.status !== 200)?.json));
    assert.equal(await valueOf("games"), 30, "every sum that answered 200 is counted once");

    // A stat no one defined: the first write creates it (a "set"), the others write it once it exists.
    const creating = await Promise.all(Array.from({ length: 30 }, () => write("rounds")));
    assert.deepEqual(creating.map((a) => a.status), creating.map(() => 200), JSON.stringify(creating.find((a) => a.status !== 200)?.json));
    const listed = await call(app, "GET", "/api/admin/stats", admin);
    assert.deepEqual(listed.json.definitions.stats.map((s: { name: string }) => s.name), ["games", "rounds"]);
    assert.equal(listed.json.definitions.stats[1].aggregation, "set");
    assert.equal(await valueOf("rounds"), 1);
    assert.equal(await valueOf("games"), 30, "creating another stat never touches a sum's value");
    const created = (await configLog.list([`project:p1:scope:${DEFAULT_SCOPE}`], { limit: 100 })).filter(
      (r) => r.area === "stats" && r.action === "created",
    );
    assert.deepEqual(created.map((r) => r.key), ["rounds"], "the stat is created and recorded once");
  });

  test("postgres: two instances' file downloads all count, and the month's budget holds across them once the refresh window passes", async () => {
    // README, "Default limits": each instance checks the month's total it last read (at most `FILE_DOWNLOAD_REFRESH_MS`
    // old) plus what it served itself, and adds its own counts in batches. Another instance's downloads since its last
    // flush and this one's last read are what can go past the budget; nothing that answered 200 is ever left uncounted.
    const stores = await import("../src/postgres/stores.ts");
    const { FILE_DOWNLOAD_REFRESH_MS } = (await import("../src/app.ts")) as { FILE_DOWNLOAD_REFRESH_MS?: number };
    const createDownloads = (stores as Record<string, unknown>).createPostgresFileDownloadStore as
      | ((pool: import("pg").Pool, schema: string) => unknown)
      | undefined;
    const pg = await connect();
    // A project of this run alone, so nothing another test counted is in its month.
    const project = `dl-${run}`;
    const key = `pk_dl_${run}`;
    const auth = { authorization: `Bearer ${key}` };
    const db = openDatabase(":memory:");
    const storage = slowStorage().storage;
    const clock = { at: new Date("2026-12-15T12:00:00.000Z") };
    const instance = () =>
      createApp({
        identity: createLocalIdentity({ db, projects: new Map([[key, project]]), now: () => clock.at }),
        data: stores.createPostgresPlayerDataStore(pg.pool, schema),
        files: stores.createPostgresPlayerFileIndex(pg.pool, schema),
        privacy: stores.createPostgresPrivacyLog(pg.pool, schema),
        ...(createDownloads ? { fileDownloads: createDownloads(pg.pool, schema) } : {}),
        storage,
        limiter: createMemoryRateLimiter(),
        limits: {
          ...DEFAULT_LIMITS,
          maxFileBytes: 10,
          maxFileDownloadBytesPerProjectMonth: 1000,
          playerPerMinute: 100_000,
          networkPerMinute: 100_000,
          concurrentRequestsPerPlayer: 100,
          maxFileTransfersPerPlayer: 100,
        },
        now: () => clock.at,
      } as Parameters<typeof createApp>[0]) as App & { flushFileDownloads?: () => Promise<void> };
    const a = instance();
    const b = instance();
    const signIn = await call(a, "POST", "/api/lobby/auth", auth, JSON.stringify({ provider: "system-uuid", credentials: { deviceId: "d" } }));
    const session = { ...auth, "x-player-session": signIn.json.sessionToken as string };
    assert.equal((await call(a, "PUT", "/api/player/files/save", session, Buffer.alloc(10, 1))).status, 200);
    // Read to the end, as a client does: until then a download holds its place in flight.
    const get = async (app: App) => {
      const res = await call(app, "GET", "/api/player/files/save", session);
      if (res.status === 200) await res.response.arrayBuffer();
      return res;
    };
    let served = 0;
    /** Downloads one at a time until refused (at most `max`); how many were served. */
    const until429 = async (app: App, max: number) => {
      for (let i = 0; i < max; i++) {
        const res = await get(app);
        if (res.status === 429) return i;
        assert.equal(res.status, 200, JSON.stringify(res.json));
        served++;
      }
      return max;
    };
    const stored = async () =>
      Number(
        (await pg.pool.query(`SELECT bytes FROM ${schema}.file_download_bytes WHERE owner_id = $1 AND month = '2026-12'`, [`project:${project}`]))
          .rows[0]?.bytes ?? 0
      );
    const window = FILE_DOWNLOAD_REFRESH_MS ?? 5_000;

    // 60 at once, half on each instance: 600 of 1000 bytes.
    const burst = await Promise.all(Array.from({ length: 60 }, (_, i) => get(i % 2 === 0 ? a : b)));
    assert.deepEqual(burst.map((r) => r.status), burst.map(() => 200));
    served += 60;
    await Promise.all([a.flushFileDownloads?.(), b.flushFileDownloads?.()]);

    // Past the window, `a` reads the total again: it serves exactly what is left of the budget, then refuses.
    clock.at = new Date(clock.at.getTime() + window);
    assert.equal(await until429(a, 200), 40, "a sees b's 300 bytes once its read is past the window");

    // `b` reads the total while `a`'s last 400 bytes wait for `a`'s next flush: it may serve at most those again.
    clock.at = new Date(clock.at.getTime() + window);
    const overshoot = await until429(b, 200);
    assert.ok(overshoot <= 40, `b went past the budget by at most a's unflushed bytes (${overshoot} downloads)`);
    await Promise.all([a.flushFileDownloads?.(), b.flushFileDownloads?.()]);

    // Once both flushed and the window passed, both refuse, and every byte that answered 200 is counted, exactly.
    clock.at = new Date(clock.at.getTime() + window);
    assert.equal((await get(a)).status, 429);
    assert.equal((await get(b)).status, 429);
    assert.equal(await stored(), served * 10, "no download that answered 200 is missing from the shared count");
  });

  test("postgres: text that looks like SQL is data, and timestamps come back as ISO strings", async () => {
    const { data, reset } = await connect();
    await reset();
    const nasty = `'; DROP TABLE ${schema}.player_data; --`;
    const written = await data.set(nasty, nasty, "k", JSON.stringify(nasty), { maxKeys: 5 });
    assert.ok(written.ok);
    const read = await data.get(nasty, nasty, "k");
    assert.equal(read?.value, JSON.stringify(nasty));
    assert.match(read?.updatedAt ?? "", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(read?.updatedAt, written.entry.updatedAt);
  });

  test("postgres: a role that may not create schemas migrates the schema made for it", async () => {
    // Hosted databases (Supabase) give the service a role of its own with no CREATE on the database; the
    // schema is made once for it, and starting must not need more than that.
    const { pool } = await connect();
    const { default: pg } = await import("pg");
    const stores = await import("../src/postgres/stores.ts");
    const role = `${schema}_role`;
    const own = `${schema}_own`;
    await pool.query(`CREATE ROLE ${role} NOLOGIN`);
    let restricted: import("pg").Pool | null = null;
    try {
      await pool.query(`CREATE SCHEMA ${own} AUTHORIZATION ${role}`);
      restricted = new pg.Pool({ connectionString: databaseUrl, max: 2, options: `-c role=${role}` });
      await assert.rejects(restricted.query(`CREATE SCHEMA ${own}_other`), /permission denied/);
      await Promise.all([stores.migratePostgres(restricted, own), stores.migratePostgres(restricted, own)]);
      await stores.migratePostgres(restricted, own);
      const data = stores.createPostgresPlayerDataStore(restricted, own);
      assert.ok((await data.set("o", "p", "k", "1", { maxKeys: 5 })).ok);
      assert.equal((await data.get("o", "p", "k"))?.value, "1");
    } finally {
      await restricted?.end();
      await pool.query(`DROP SCHEMA IF EXISTS ${own} CASCADE`);
      await pool.query(`DROP ROLE ${role}`);
    }
  });

  test("postgres: rows written before entities become the player's own, and stay theirs alone", async () => {
    const { pool } = await connect();
    const stores = await import("../src/postgres/stores.ts");
    const old = `${schema}_pre_entities`;
    try {
      // The layout the version before entities left (6 migrations).
      await stores.migratePostgres(pool, old, { migrations: 6 });
      await pool.query(`INSERT INTO ${old}.player_data VALUES ('o', 'p', 'k', '1', 3, '2026-01-01T00:00:00Z')`);
      await pool.query(`INSERT INTO ${old}.player_files VALUES ('o', 'p', 'save', 4, 'a/b', 'e', '2026-01-01T00:00:00Z')`);
      await pool.query(`INSERT INTO ${old}.player_stats VALUES ('o', 'p', 'kills', 'all', 7, '2026-01-01T00:00:00Z')`);
      await stores.migratePostgres(pool, old);

      const data = stores.createPostgresPlayerDataStore(pool, old);
      const files = stores.createPostgresPlayerFileIndex(pool, old);
      const stats = stores.createPostgresStatsStore(pool, old);
      assert.deepEqual(await data.get("o", "p", "k"), { key: "k", value: "1", version: 3, updatedAt: "2026-01-01T00:00:00.000Z", visibility: "owner" });
      assert.equal((await files.get("o", "p", "save"))?.size, 4);
      assert.deepEqual((await stats.list("o", "p")).map((v) => v.value), [7]);
      assert.deepEqual((await stats.top("o", "kills", "all", { order: "desc", limit: 5, offset: 0 })).map((r) => r.playerId), ["p"]);
      for (const store of [data, files, stats]) assert.deepEqual(await store.entities("o", "p"), [""]);
      assert.equal(await data.get("o", "p", "k", "chr_one"), null);
      // No default: a row that names no entity is refused, never quietly made the player's.
      await assert.rejects(
        pool.query(`INSERT INTO ${old}.player_data (owner_id, player_id, key, value, version, updated_at) VALUES ('o', 'q', 'k', '1', 1, NOW())`)
      );
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${old} CASCADE`);
    }
  });

  test("postgres: a deep leaderboard page and around-me read only what they rank, however long the board and however many ties", async () => {
    const { pool } = await connect();
    const stores = await import("../src/postgres/stores.ts");
    const deep = `${schema}_deep`;
    const owner = "project:p1:scope:production";
    const players = 500_000;
    try {
      await stores.migratePostgres(pool, deep);
      // Three values only, so ties run 166,000 players long: the case where a sort cannot stop early. Each
      // player reached their value one second after the one before, and every player has a leaderboard name.
      await pool.query(
        `INSERT INTO ${deep}.player_stats (owner_id, player_id, entity_id, name, period, value, updated_at)
         SELECT $1, 'steam:' || i, '', 'wins', 'all', i % 3, TIMESTAMPTZ '2026-11-01' + i * INTERVAL '1 second'
         FROM generate_series(1, $2::int) i`,
        [owner, players]
      );
      await pool.query(
        `INSERT INTO ${deep}.leaderboard_names (owner_id, player_id, display_name) SELECT $1, 'steam:' || i, 'Player ' || i FROM generate_series(1, $2::int) i`,
        [owner, players]
      );
      // Another project's board in the same table, and a character's value, neither of which may count.
      await pool.query(
        `INSERT INTO ${deep}.player_stats (owner_id, player_id, entity_id, name, period, value, updated_at)
         SELECT 'project:p2:scope:production', 'steam:' || i, '', 'wins', 'all', 9, TIMESTAMPTZ '2026-10-01' FROM generate_series(1, 50000) i`
      );
      await pool.query(
        `INSERT INTO ${deep}.player_stats (owner_id, player_id, entity_id, name, period, value, updated_at)
         VALUES ($1, 'steam:1', 'chr_aaaaaaaaaaaaaaaaaaaaaa', 'wins', 'all', 9, TIMESTAMPTZ '2026-10-01')`,
        [owner]
      );
      await pool.query(`VACUUM ANALYZE ${deep}.player_stats`);
      await pool.query(`VACUUM ANALYZE ${deep}.leaderboard_names`);

      // The store's own SQL, recorded as it is sent, so the plans below are of exactly what production runs.
      const sent: { text: string; values: unknown[] }[] = [];
      const recording = {
        query: (text: string, values: unknown[]) => (sent.push({ text, values }), pool.query(text, values)),
      } as unknown as import("pg").Pool;
      const stats = stores.createPostgresStatsStore(recording, deep);

      /** Every node of a plan, with the rows it read in all (per loop, times loops). */
      const nodes = (plan: any): any[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];
      async function plan(call: () => Promise<unknown>) {
        sent.length = 0;
        await call();
        const { text, values } = sent[sent.length - 1];
        const explained = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, values);
        return nodes(explained.rows[0]["QUERY PLAN"][0].Plan);
      }
      const read = (all: any[]) =>
        all.filter((n) => n["Relation Name"] === "player_stats").reduce((sum, n) => sum + n["Actual Rows"] * n["Actual Loops"], 0);
      const refuseSortsAndScans = (all: any[], what: string) => {
        const kinds = all.map((n) => n["Node Type"]);
        assert.ok(!kinds.includes("Sort") && !kinds.includes("Incremental Sort"), `${what} sorts: ${kinds.join(", ")}`);
        assert.ok(!all.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "player_stats"), `${what} scans the table: ${kinds.join(", ")}`);
      };
      const id = (i: number) => `steam:${i}`;
      const offset = 10_000;
      // What a read may touch: about as deep as it reaches, never the board (166,000 tied here). Parallel workers
      // read a little past where the leader stops them, so the bound is twice the depth, not the depth exactly.
      const depth = offset + 100;

      // Highest first: value 2 (i = 2, 5, 8, ...), earliest first within it.
      let page: Awaited<ReturnType<typeof stats.top>> = [];
      const desc = await plan(async () => (page = await stats.top(owner, "wins", "all", { order: "desc", limit: 100, offset })));
      assert.deepEqual(page.map((r) => r.playerId), Array.from({ length: 100 }, (_, k) => id(3 * (offset + k) + 2)));
      assert.equal(page[0].displayName, `Player ${3 * offset + 2}`);
      refuseSortsAndScans(desc, "a desc page");
      assert.ok(read(desc) <= 2 * depth, `a desc page read ${read(desc)} rows`);

      // Lowest first: value 0 (i = 3, 6, 9, ...).
      const asc = await plan(async () => (page = await stats.top(owner, "wins", "all", { order: "asc", limit: 100, offset })));
      assert.deepEqual(page.map((r) => r.playerId), Array.from({ length: 100 }, (_, k) => id(3 * (offset + k + 1))));
      refuseSortsAndScans(asc, "an asc page");
      assert.ok(read(asc) <= 2 * depth, `an asc page read ${read(asc)} rows`);

      // Around me: a rank inside the deepest page, and one far past it, in both orders.
      const within = offset + 1;
      for (const [order, player, rank] of [
        ["desc", 3 * 500 + 2, 501],
        ["asc", 3 * 700, 700],
        ["desc", players - 1, null],
        ["asc", players, null],
      ] as const) {
        let found: Awaited<ReturnType<typeof stats.position>> = null;
        const around = await plan(async () => (found = await stats.position(owner, id(player), "wins", "all", order, within)));
        assert.deepEqual(found, { rank, value: player % 3 }, `${order} ${player}`);
        refuseSortsAndScans(around, `around me (${order} ${player})`);
        // Two ranges, each counted no further than `within`, and the player's own row.
        assert.ok(read(around) <= 2 * (2 * within) + 1, `around me (${order} ${player}) read ${read(around)} rows`);
      }
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${deep} CASCADE`);
    }
  });

  test("postgres: the privacy sweep never deletes more than one batch in a statement", async () => {
    const pg = await connect();
    await pg.reset();
    const stores = await import("../src/postgres/stores.ts");
    const old = 2 * PRIVACY_PRUNE_BATCH + 3;
    await pg.pool.query(
      `INSERT INTO ${schema}.privacy_log (owner_id, subject, action, actor, at, retained)
       SELECT 'project:p1:scope:production', 's' || i, 'data_exported', 'server', TIMESTAMPTZ '2026-01-01', NULL FROM generate_series(1, $1::int) i`,
      [old]
    );
    const deleted: number[] = [];
    const recording = {
      query: async (text: string, values: unknown[]) => {
        const result = await pg.pool.query(text, values);
        if (/^\s*DELETE/i.test(text)) deleted.push(result.rowCount ?? 0);
        return result;
      },
    } as unknown as import("pg").Pool;
    assert.equal(await stores.createPostgresPrivacyLog(recording, schema).prune("2026-06-01T00:00:00.000Z"), old);
    assert.ok(deleted.length >= 3 && deleted.every((n) => n <= PRIVACY_PRUNE_BATCH), `statements deleted ${deleted.join(", ")}`);
  });

  test("postgres: a migration is not cut off by the statement timeout requests run under", async () => {
    const { pool } = await connect();
    const { default: pg } = await import("pg");
    const stores = await import("../src/postgres/stores.ts");
    const slow = `${schema}_slow`;
    // A timeout no migration statement fits in, set on the connection as `openPostgresPool` sets its 10 s one.
    const tight = new pg.Pool({ connectionString: databaseUrl, max: 1, statement_timeout: 1 });
    try {
      await assert.rejects(tight.query("SELECT pg_sleep(0.05)"), /statement timeout/);
      await stores.migratePostgres(tight, slow);
      const data = stores.createPostgresPlayerDataStore(pool, slow);
      assert.ok((await data.set("o", "p", "k", "1", { maxKeys: 5 })).ok);
      // The timeout was lifted for the migration's transaction only.
      await assert.rejects(tight.query("SELECT pg_sleep(0.05)"), /statement timeout/);
    } finally {
      await tight.end();
      await pool.query(`DROP SCHEMA IF EXISTS ${slow} CASCADE`);
    }
  });

  test("postgres: a schema name that is not a plain identifier is refused", async () => {
    const { pool } = await connect();
    const stores = await import("../src/postgres/stores.ts");
    for (const name of ["public; DROP TABLE x", "Mixed", "a-b", "", "x".repeat(60)]) {
      await assert.rejects(stores.migratePostgres(pool, name), /Invalid schema name/, name);
      assert.throws(() => stores.createPostgresPlayerDataStore(pool, name), /Invalid schema name/, name);
      assert.throws(() => stores.createPostgresPlayerFileIndex(pool, name), /Invalid schema name/, name);
    }
  });
}

// --- S3 ---------------------------------------------------------------------

const s3 = {
  endpoint: env.PURR_BACKEND_TEST_S3_ENDPOINT ?? "",
  region: env.PURR_BACKEND_TEST_S3_REGION ?? "us-east-1",
  bucket: `purr-test-${run}`,
  accessKeyId: env.PURR_BACKEND_TEST_S3_ACCESS_KEY_ID ?? "",
  secretAccessKey: env.PURR_BACKEND_TEST_S3_SECRET_ACCESS_KEY ?? "",
};
const noS3 = s3.endpoint && s3.accessKeyId && s3.secretAccessKey ? false : "PURR_BACKEND_TEST_S3_* is not set";

if (noS3) {
  test("s3 object storage", { skip: noS3 }, () => {});
} else {
  let bucket: Promise<void> | null = null;
  const storage = async () => {
    const created = createS3ObjectStorage(s3);
    bucket ??= created.ensureBucket();
    await bucket;
    return created;
  };

  objectStorageContract("s3 object storage", storage);
  objectStorageContract("s3 object storage behind the cache", async () =>
    createCachedObjectStorage(await storage(), { maxBytes: 1024 * 1024, maxObjectBytes: 1024 * 1024 })
  );

  test("s3: a megabyte of every byte value survives, and head reports its size", async () => {
    const store = await storage();
    const bytes = Buffer.alloc(1024 * 1024, 0);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 255;
    await store.put("players/p1/production/abc/big.bin", bytes, "application/x-save");
    const back = await store.get("players/p1/production/abc/big.bin");
    assert.ok(back);
    assert.equal(createHash("sha256").update(back).digest("hex"), createHash("sha256").update(bytes).digest("hex"));
    assert.equal((await store.head!("players/p1/production/abc/big.bin"))?.size, bytes.length);
  });

  test("s3: the wrong secret is refused by the server, so requests really are signed", async () => {
    const wrong = createS3ObjectStorage({ ...s3, secretAccessKey: "not-the-secret" });
    await storage();
    await assert.rejects(wrong.put("players/x/y/z/a", Buffer.from("x")), /storage put failed \(403\)/);
    await assert.rejects(wrong.get("players/x/y/z/a"), /storage get failed \(403\)/);
  });

  test("s3: a strict delete the server refuses throws, and says neither the key nor what S3 answered", async () => {
    const store = await storage();
    await store.put("players/x/y/z/kept", Buffer.from("x"));
    const wrong = createS3ObjectStorage({ ...s3, secretAccessKey: "not-the-secret" });
    await assert.rejects(wrong.delStrict!(["players/x/y/z/kept"]), (err: unknown) => {
      assert.ok(err instanceof AggregateError);
      const said = [err.message, ...err.errors.map((e: Error) => e.message)].join(" | ");
      assert.match(said, /storage delete failed \(403\)/);
      assert.doesNotMatch(said, /players\/x|kept|<Error>/);
      return true;
    });
    // Refused means not removed: the key is still there for the next try.
    assert.equal((await store.get("players/x/y/z/kept"))?.toString(), "x");
    // The plain delete still only logs.
    await wrong.del(["players/x/y/z/kept"]);
  });

  test("s3: erasing a key on a versioned bucket removes every version and delete marker of it, and nothing of its neighbours", async () => {
    // Backblaze B2 (and any bucket with versioning on) keeps the old content after a plain DELETE: erasure that
    // stops there leaves a player's bytes behind.
    const store = createS3ObjectStorage({ ...s3, bucket: `${s3.bucket}-v` });
    await store.ensureBucket();
    await store.ensureVersioning();
    const key = "players/p1/production/abc/save";
    await store.put(`${key}2`, Buffer.from("neighbour"));
    await store.put(`${key}/child`, Buffer.from("child"));
    for (const strict of [true, false]) {
      await store.put(key, Buffer.from("one"));
      await store.put(key, Buffer.from("two"));
      assert.equal((await store.versionsOf(key)).length, 2);
      if (strict) await store.delStrict([key]);
      else await store.del([key]);
      assert.deepEqual(await store.versionsOf(key), [], strict ? "delStrict" : "del");
      assert.equal(await store.get(key), null);
      assert.equal((await store.get(`${key}2`))?.toString(), "neighbour");
      assert.equal((await store.get(`${key}/child`))?.toString(), "child");
      assert.equal((await store.versionsOf(`${key}2`)).length, 1, "a key it is a prefix of keeps its versions");
    }
  });

  test("s3: erasing on a bucket without versioning still works and leaves nothing", async () => {
    const store = await storage();
    await store.put("players/x/y/z/plain", Buffer.from("x"));
    await store.delStrict(["players/x/y/z/plain"]);
    assert.equal(await store.get("players/x/y/z/plain"), null);
    assert.deepEqual(await store.versionsOf("players/x/y/z/plain"), []);
  });

  test("s3: ensureBucket is safe to repeat", async () => {
    const store = await storage();
    await store.ensureBucket();
    await store.ensureBucket();
  });
}

test("s3: erasure walks every page of a key's versions, deletes only that exact key's, and its errors name no key", async () => {
  const key = "players/p1/production/abc/save";
  const page = (entries: string, next: string | null) =>
    `<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult><Name>b</Name><Prefix>${key}</Prefix>` +
    `<IsTruncated>${next ? "true" : "false"}</IsTruncated>${next ?? ""}${entries}</ListVersionsResult>`;
  const version = (k: string, id: string, kind = "Version") => `<${kind}><Key>${k}</Key><VersionId>${id}</VersionId><IsLatest>false</IsLatest></${kind}>`;
  let listStatus = 200;
  let versionDeleteStatus = 204;
  const deleted: string[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method === "GET" && url.searchParams.has("versions")) {
      if (listStatus !== 200) return new Response(`<Error><Code>Nope</Code><Message>${key}</Message></Error>`, { status: listStatus });
      assert.equal(url.searchParams.get("prefix"), key);
      if (!url.searchParams.has("key-marker")) {
        return new Response(
          page(version(key, "v1") + version(key, "v2", "DeleteMarker"), `<NextKeyMarker>${key}</NextKeyMarker><NextVersionIdMarker>v2</NextVersionIdMarker>`)
        );
      }
      assert.deepEqual([url.searchParams.get("key-marker"), url.searchParams.get("version-id-marker")], [key, "v2"]);
      return new Response(
        page(version(key, "v3") + version(`${key}2`, "vx"), `<NextKeyMarker>${key}2</NextKeyMarker><NextVersionIdMarker>vx</NextVersionIdMarker>`)
      );
    }
    if (method === "DELETE") {
      const id = url.searchParams.get("versionId");
      if (id === null) return new Response(null, { status: 204 });
      assert.equal(decodeURIComponent(url.pathname), `/b/${key}`);
      deleted.push(id);
      return new Response(versionDeleteStatus === 204 ? null : `<Error><Message>${key}</Message></Error>`, { status: versionDeleteStatus });
    }
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  const store = createS3ObjectStorage({ endpoint: "http://s3.test", region: "r", bucket: "b", accessKeyId: "a", secretAccessKey: "s" }, fakeFetch);

  await store.delStrict([key]);
  assert.deepEqual(deleted, ["v1", "v2", "v3"], "every version and marker of the key, none of its neighbour's");

  const refused = async (what: string) =>
    assert.rejects(store.delStrict([key]), (err: unknown) => {
      assert.ok(err instanceof AggregateError, what);
      const said = [err.message, ...err.errors.map((e: Error) => e.message)].join(" | ");
      assert.match(said, /storage delete failed \(403\)/, what);
      assert.doesNotMatch(said, /players\/|save|Nope/, what);
      return true;
    });
  listStatus = 403;
  await refused("listing refused");
  listStatus = 200;
  versionDeleteStatus = 403;
  await refused("a version's delete refused");
  // The best-effort delete only logs.
  await store.del([key]);
  // A provider with no versioning at all (Cloudflare R2) does not implement the listing: the plain delete was all.
  listStatus = 501;
  versionDeleteStatus = 204;
  await store.delStrict([key]);
});

// --- the cache in front of object storage -------------------------------------

function slowStorage() {
  const objects = new Map<string, Buffer>();
  const calls = { get: 0, put: 0, del: 0 };
  let failPuts = false;
  const storage: ObjectStorage = {
    describe: () => "slow",
    async put(key, data) {
      calls.put++;
      if (failPuts) throw new Error("bucket is down");
      objects.set(key, data);
    },
    async get(key) {
      calls.get++;
      return objects.get(key) ?? null;
    },
    async del(keys) {
      calls.del++;
      for (const key of keys) objects.delete(key);
    },
  };
  return { storage, objects, calls, failPuts: (value: boolean) => (failPuts = value) };
}

const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

test("object cache: a read that names the content's hash is answered without the bucket", async () => {
  const slow = slowStorage();
  const cache = createCachedObjectStorage(slow.storage, { maxBytes: 1000, maxObjectBytes: 1000 });
  const data = Buffer.from("save file");

  await cache.put("k", data);
  assert.equal(slow.calls.put, 1);
  assert.deepEqual(await cache.get("k", { etag: hash(data) }), data);
  assert.deepEqual(await cache.get("k", { etag: hash(data) }), data);
  assert.equal(slow.calls.get, 0, "just written, read twice, never fetched");
  assert.deepEqual(cache.stats(), { hits: 2, misses: 0, entries: 1, bytes: entryCost("k", data) });

  // A fresh instance has nothing: the first read fetches, the second does not.
  const cold = createCachedObjectStorage(slow.storage, { maxBytes: 1000, maxObjectBytes: 1000 });
  await cold.get("k", { etag: hash(data) });
  await cold.get("k", { etag: hash(data) });
  assert.equal(slow.calls.get, 1);
});

test("object cache: it never answers with content other than the hash asked for", async () => {
  const slow = slowStorage();
  const cache = createCachedObjectStorage(slow.storage, { maxBytes: 1000, maxObjectBytes: 1000 });
  const old = Buffer.from("old");
  const fresh = Buffer.from("new!");
  await cache.put("k", old);

  // Another instance replaces the object behind this one's back.
  slow.objects.set("k", fresh);
  assert.deepEqual(await cache.get("k", { etag: hash(fresh) }), fresh, "the index names the new content: a miss, then the bucket");
  assert.deepEqual(await cache.get("k", { etag: hash(fresh) }), fresh);
  assert.equal(slow.calls.get, 1);

  // A read that names no hash is never served from memory.
  slow.objects.set("k", old);
  assert.deepEqual(await cache.get("k"), old);
  assert.equal(slow.calls.get, 2);
});

test("object cache: deletes and failed writes leave nothing behind to serve", async () => {
  const slow = slowStorage();
  const cache = createCachedObjectStorage(slow.storage, { maxBytes: 1000, maxObjectBytes: 1000 });
  const data = Buffer.from("v1");
  await cache.put("k", data);
  await cache.del(["k"]);
  assert.equal(await cache.get("k", { etag: hash(data) }), null);

  await cache.put("k", data);
  slow.failPuts(true);
  await assert.rejects(cache.put("k", Buffer.from("v2")), /bucket is down/);
  assert.equal(cache.stats().entries, 0, "after a failed overwrite the old bytes are not presented as current");
  // An object that vanished from the bucket is forgotten too.
  slow.failPuts(false);
  await cache.put("gone", data);
  slow.objects.delete("gone");
  assert.equal(await cache.get("gone"), null);
  assert.equal(cache.stats().entries, 0);
});

test("object cache: memory is bounded; the least recently used go first, and big objects are never held", async () => {
  const slow = slowStorage();
  const ten = (c: string) => Buffer.from(c.repeat(10));
  const three = 3 * entryCost("a", ten("a"));
  const cache = createCachedObjectStorage(slow.storage, { maxBytes: three, maxObjectBytes: 12 });
  await cache.put("a", ten("a"));
  await cache.put("b", ten("b"));
  await cache.put("c", ten("c"));
  await cache.get("a", { etag: hash(ten("a")) }); // a is now the most recent
  await cache.put("d", ten("d")); // over three entries' worth: b goes
  assert.deepEqual(cache.stats().bytes, three);
  slow.calls.get = 0;
  await cache.get("a", { etag: hash(ten("a")) });
  await cache.get("c", { etag: hash(ten("c")) });
  await cache.get("d", { etag: hash(ten("d")) });
  assert.equal(slow.calls.get, 0);
  await cache.get("b", { etag: hash(ten("b")) });
  assert.equal(slow.calls.get, 1);

  await cache.put("big", Buffer.alloc(13));
  assert.ok(cache.stats().bytes <= three);
  const disabled = createCachedObjectStorage(slow.storage, { maxBytes: 0, maxObjectBytes: 12 });
  await disabled.put("x", ten("x"));
  assert.deepEqual(disabled.stats().entries, 0);
});

test("object cache: every entry is charged for its key and bookkeeping, so empty objects cannot fill memory", async () => {
  // 10,000 empty objects used to be all held under a one-byte budget.
  const slow = slowStorage();
  const tiny = createCachedObjectStorage(slow.storage, { maxBytes: 1, maxObjectBytes: 1024 });
  for (let i = 0; i < 10_000; i++) await tiny.put(`empty/${i}`, Buffer.alloc(0));
  assert.equal(tiny.stats().entries, 0);
  const room = 10 * entryCost("empty/0000", Buffer.alloc(0));
  const small = createCachedObjectStorage(slow.storage, { maxBytes: room, maxObjectBytes: 1024 });
  for (let i = 0; i < 10_000; i++) await small.put(`empty/${String(i).padStart(4, "0")}`, Buffer.alloc(0));
  assert.equal(small.stats().entries, 10);
  assert.ok(small.stats().bytes <= room);
});

// --- the file route on top of it ----------------------------------------------

const KEY = "pk_pub_test";

function appOver(storage: ObjectStorage): App {
  const db = openDatabase(":memory:");
  return createApp({
    identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
  });
}

async function call(app: App, method: string, path: string, headers: Record<string, string> = {}, body?: Buffer | string) {
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, {
      method,
      headers: { authorization: `Bearer ${KEY}`, ...headers },
      body: typeof body === "string" ? body : body ? new Uint8Array(body) : undefined,
    }),
    { address: "203.0.113.7" }
  );
  const isJson = response.headers.get("content-type")?.includes("application/json");
  return { status: response.status, headers: response.headers, json: (isJson ? await response.clone().json() : null) as any, response };
}

async function signedIn(app: App): Promise<Record<string, string>> {
  const res = await call(app, "POST", "/api/lobby/auth", {}, JSON.stringify({ provider: "system-uuid", credentials: { deviceId: "d" } }));
  return { "x-player-session": res.json.sessionToken };
}

test("files: a client that already has the content gets 304 from the index alone", async () => {
  const slow = slowStorage();
  const app = appOver(slow.storage);
  const session = await signedIn(app);
  const put = await call(app, "PUT", "/api/player/files/slot1.sav", session, Buffer.from("save"));
  const etag = `"${put.json.etag}"`;

  slow.calls.get = 0;
  for (const header of [etag, `W/${etag}`, `"something-else", ${etag}`]) {
    const res = await call(app, "GET", "/api/player/files/slot1.sav", { ...session, "if-none-match": header });
    assert.equal(res.status, 304, header);
    assert.equal(res.headers.get("etag"), etag);
    assert.equal((await res.response.arrayBuffer()).byteLength, 0);
  }
  assert.equal(slow.calls.get, 0, "object storage was never asked");

  const changed = await call(app, "GET", "/api/player/files/slot1.sav", { ...session, "if-none-match": '"an-older-hash"' });
  assert.equal(changed.status, 200);
  // A 304 is as private as the file: without the session it is a 401, not a hint that the file exists.
  assert.equal((await call(app, "GET", "/api/player/files/slot1.sav", { "if-none-match": etag })).status, 401);
});

test("files: downloads after an upload are served from the cache, not the bucket", async () => {
  const slow = slowStorage();
  const app = appOver(createCachedObjectStorage(slow.storage, { maxBytes: 1024 * 1024, maxObjectBytes: 1024 * 1024 }));
  const session = await signedIn(app);
  await call(app, "PUT", "/api/player/files/slot1.sav", session, Buffer.from("save"));
  for (let i = 0; i < 5; i++) {
    const res = await call(app, "GET", "/api/player/files/slot1.sav", session);
    assert.equal(Buffer.from(await res.response.arrayBuffer()).toString(), "save");
  }
  assert.equal(slow.calls.get, 0);
});

test("files: bytes that do not match the index are never served", async (t) => {
  t.mock.method(console, "error", () => {});
  const slow = slowStorage();
  const app = appOver(slow.storage);
  const session = await signedIn(app);
  await call(app, "PUT", "/api/player/files/slot1.sav", session, Buffer.from("the real save"));
  const [key] = slow.objects.keys();

  // Changed in the bucket (corruption, tampering, or an upload replacing it right now).
  slow.objects.set(key, Buffer.from("something else"));
  slow.calls.get = 0;
  const res = await call(app, "GET", "/api/player/files/slot1.sav", session);
  assert.deepEqual([res.status, res.json.code], [503, "file_changing"]);
  assert.equal(res.headers.get("retry-after"), "1");
  assert.equal(slow.calls.get, 2, "read once more before giving up");
  assert.ok(!JSON.stringify(res.json).includes("something else"));

  // Once storage holds what the index says again, it is served.
  slow.objects.set(key, Buffer.from("the real save"));
  assert.equal((await call(app, "GET", "/api/player/files/slot1.sav", session)).status, 200);
});

// --- the one-off pass over a versioned bucket's old versions (src/prune-versions.ts) ----------------------------

if (noDatabase || noS3) {
  test("prune orphan versions", { skip: noDatabase || noS3 }, () => {});
} else {
  test("prune (postgres + s3): only every version of a key the index no longer points at goes, and only once it is old", async () => {
    const { objectKey } = await import("../src/app.ts");
    const { pruneOrphanVersions, readIndexedObjects } = await import("../src/prune-versions.ts");
    const stores = await import("../src/postgres/stores.ts");
    const pg = await connect();
    await pg.reset();
    const bucket = createS3ObjectStorage({ ...s3, bucket: `${s3.bucket}-prune` });
    await bucket.ensureBucket();
    await bucket.ensureVersioning();

    // The app writes the files, so the keys the pass computes are checked against the keys the app really uses.
    const db = openDatabase(":memory:");
    const app = createApp({
      identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }),
      data: stores.createPostgresPlayerDataStore(pg.pool, schema),
      files: stores.createPostgresPlayerFileIndex(pg.pool, schema),
      privacy: stores.createPostgresPrivacyLog(pg.pool, schema),
      configLog: stores.createPostgresConfigLog(pg.pool, schema),
      stats: stores.createPostgresStatsStore(pg.pool, schema),
      storage: bucket,
      limiter: createMemoryRateLimiter(),
    });
    const auth = await call(app, "POST", "/api/lobby/auth", {}, JSON.stringify({ provider: "system-uuid", credentials: { deviceId: "pruned" } }));
    const session = { "x-player-session": auth.json.sessionToken as string };
    const playerId = auth.json.playerId as string;
    assert.equal((await call(app, "PUT", "/api/player/files/kept", session, Buffer.from("kept one"))).status, 200);
    assert.equal((await call(app, "PUT", "/api/player/files/kept", session, Buffer.from("kept two"))).status, 200);
    assert.equal((await call(app, "PUT", "/api/player/files/other", session, Buffer.from("other"))).status, 200);

    // What deletes before 2026-11-25 left behind: versions of objects the index forgot, under the players' layout,
    // beside a key the layout does not cover.
    const p1 = { projectId: "p1", scope: "production" };
    const leftover = objectKey(p1, playerId, "kept", "an-old-upload");
    const legacy = objectKey(p1, playerId, "save");
    const elsewhere = objectKey({ projectId: "p2", scope: "editor" }, "system-uuid:someone", "x", "y");
    for (const key of [leftover, leftover, legacy, elsewhere]) await bucket.put(key, Buffer.from("old bytes"));
    await bucket.put("probe/not-a-player-key", Buffer.from("x"));
    const orphans = [leftover, legacy, elsewhere];
    const versionsBefore = new Map<string, number>();
    for (const key of orphans) versionsBefore.set(key, (await bucket.versionsOf(key)).length);
    assert.deepEqual([...versionsBefore.values()], [2, 1, 1]);

    const deps = (now: Date) => ({
      listVersions: (prefix: string) => bucket.listVersions(prefix),
      readIndex: () => readIndexedObjects(pg.pool, schema),
      deleteVersion: (key: string, versionId: string) => bucket.deleteVersion(key, versionId),
      now: () => now,
    });
    const later = new Date(Date.now() + 8 * 86_400_000);

    // A dry run, even when everything is old enough: counts, and nothing deleted.
    const dry = await pruneOrphanVersions(deps(later), { remove: false, olderThanDays: 7 });
    assert.equal(dry.refusal, null);
    assert.equal(dry.missing, 0, "every file the app wrote is found under the key computed for it");
    assert.deepEqual(dry.prefixes.find((p) => p.prefix === "players/p1/production/")?.due, { keys: 2, versions: 3, bytes: 27 });
    assert.deepEqual(dry.prefixes.find((p) => p.prefix === "players/p2/editor/")?.due, { keys: 1, versions: 1, bytes: 9 });
    for (const key of orphans) assert.equal((await bucket.versionsOf(key)).length, versionsBefore.get(key));

    // Today, everything is younger than the safety age: --delete removes nothing.
    const young = await pruneOrphanVersions(deps(new Date()), { remove: true, olderThanDays: 7 });
    assert.deepEqual(young.deleted, { keys: 0, versions: 0, bytes: 0 });
    for (const key of orphans) assert.equal((await bucket.versionsOf(key)).length, versionsBefore.get(key));

    // Once old enough, every version of each orphan goes, and nothing the index points at.
    const pruned = await pruneOrphanVersions(deps(later), { remove: true, olderThanDays: 7 });
    assert.deepEqual(pruned.deleted, { keys: 3, versions: 4, bytes: 36 });
    for (const key of orphans) assert.deepEqual(await bucket.versionsOf(key), [], "every version of an orphan is gone");
    assert.equal(Buffer.from(await (await call(app, "GET", "/api/player/files/kept", session)).response.arrayBuffer()).toString(), "kept two");
    assert.equal(Buffer.from(await (await call(app, "GET", "/api/player/files/other", session)).response.arrayBuffer()).toString(), "other");
    assert.equal((await bucket.get("probe/not-a-player-key"))?.toString(), "x", "a key outside the players' layout is never touched");
  });
}

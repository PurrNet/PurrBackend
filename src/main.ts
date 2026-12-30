import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApp, DEFAULT_LIMITS, FILE_DOWNLOAD_FLUSH_MS, PRIVACY_RECORD_RETENTION_MS } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createFsObjectStorage } from "./local/fs-storage.ts";
import { createLocalIdentity } from "./local/identity.ts";
import { createMemoryRateLimiter } from "./local/rate-limiter.ts";
import { openDatabase } from "./local/sqlite.ts";
import {
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
  createSqliteConfigLog,
  createSqliteEntityStore,
  createSqliteFriendStore,
  createSqliteInventoryStore,
  createSqlitePaymentSettingsStore,
  createSqliteFunctionSettingsStore,
  createSqliteStatsStore,
  createSqliteTicketStore,
  createSqliteBanStore,
  createSqliteFunctionLogStore,
  createSqliteFileDownloadStore,
} from "./local/stores.ts";
import { LOG_RETENTION_MS } from "./functions/logs.ts";
import { egressKeysFromSeed } from "./hosting/egress.ts";
import { createSqliteScheduleStore } from "./local/schedules.ts";
import { createSqliteEventStore } from "./local/events.ts";
import { createSqliteHostingLiveAlertStore, createSqliteHostingNoticeStore } from "./local/hosting-notices.ts";
import { createSqliteProjectPurge } from "./local/project-purge.ts";
import { FUNCTION_BOUNDS } from "./functions/registry.ts";
import { createGithubOidcVerifier, deployAudience } from "./github/oidc.ts";
import { createOutboundHttp } from "./outbound/http.ts";
import { createPaymentHttp } from "./payments/http.ts";
import { transactionMarker } from "./payments/orders.ts";
import { createCachedObjectStorage } from "./object-cache.ts";
import type {
  BanStore,
  ConfigLog,
  EntityStore,
  EventStore,
  FileDownloadStore,
  FunctionLogStore,
  FunctionSettingsStore,
  ScheduleStore,
  HostingNoticeStore,
  HostingLiveAlertStore,
  ProjectPurge,
  FriendStore,
  InventoryStore,
  ObjectStorage,
  OpenCallStore,
  PaymentSettingsStore,
  PlayerDataStore,
  PlayerFileIndex,
  PolicyStore,
  PrivacyLog,
  RateLimiter,
  StatsStore,
  TicketStore,
} from "./ports.ts";
import { createValkeyClient } from "./valkey/client.ts";
import { createValkeyRateLimiter } from "./valkey/rate-limiter.ts";
import { createValkeyOpenCalls } from "./valkey/open-calls.ts";
import { createS3ObjectStorage } from "./s3/storage.ts";
import { startServer } from "./server.ts";
import { createWebsiteIdentity } from "./website/identity.ts";
import { createWebsiteFunctionAllowance } from "./website/function-allowance.ts";
import { createWebsiteHostingAdmission } from "./website/hosting-admission.ts";
import { createWebsiteHostingNotices } from "./website/hosting-notice.ts";
import { createWebsiteOpsNotices } from "./website/ops-notice.ts";
import { createDatabaseWatch } from "./ops-watch.ts";
import { createDevHosting } from "./local/dev-hosting.ts";
import { createLambdaRuntime } from "./hosting/lambda.ts";
import { createLambdaHostingPlatform } from "./hosting/platform.ts";
import { sweepHostedFunctions } from "./hosting/sweep.ts";
import { createWebsiteUsageMeter } from "./website/usage.ts";
import { createWebsiteAnalyticsSink } from "./website/analytics.ts";

// The composition root: the only file that knows which implementation sits
// behind each port. Everything is local unless the environment says
// otherwise (`config.ts` lists and validates the settings).

const config = loadConfig(process.env);
const db = openDatabase(join(config.dataDir, "backend.sqlite"));

const identity =
  config.identity.mode === "website"
    ? createWebsiteIdentity({ websiteUrl: config.identity.websiteUrl, sharedSecret: config.identity.sharedSecret })
    : createLocalIdentity({
        db,
        projects: config.identity.projects,
        publishers: config.identity.publishers,
        providers: config.identity.providers,
      });

// The privacy log's key: one that every instance shares and that never changes,
// or old records stop matching their players. It also keys the marks a deleted
// account's payments leave (`transactionMarker`), so it is settled before the stores.
let privacyKey: string | Buffer;
if (config.privacyKey) {
  privacyKey = config.privacyKey;
} else if (config.identity.mode === "website") {
  // `loadConfig` already refuses this; never fall back to anything derived from the website secret.
  throw new Error("PURR_BACKEND_PRIVACY_KEY must be set with website identity");
} else {
  const keyFile = join(config.dataDir, "privacy.key");
  if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  privacyKey = readFileSync(keyFile, "utf8").trim();
}
const transactionMark = transactionMarker(privacyKey);

// Player data and the file index: PostgreSQL when configured, else the SQLite file.
let data: PlayerDataStore = createSqlitePlayerDataStore(db);
let files: PlayerFileIndex = createSqlitePlayerFileIndex(db);
let policies: PolicyStore = createSqlitePolicyStore(db);
let privacy: PrivacyLog = createSqlitePrivacyLog(db);
let configLog: ConfigLog = createSqliteConfigLog(db);
let tickets: TicketStore = createSqliteTicketStore(db);
// Player bans: a keyed hash of each banned id and when the ban ends, nothing else.
let bans: BanStore = createSqliteBanStore(db);
let stats: StatsStore = createSqliteStatsStore(db);
let friends: FriendStore = createSqliteFriendStore(db);
// The registry of entities, always in the database of the data, file and stat stores: they check it in their own writes.
let entities: EntityStore = createSqliteEntityStore(db);
// Inventories, in the same database as the registry and the privacy log: a change checks both in its own step.
let inventory: InventoryStore = createSqliteInventoryStore(db, undefined, { transactionMark });
// Payment settings, beside the orders' database (the secrets in them are sealed with the sealing key).
let paymentSettings: PaymentSettingsStore = createSqlitePaymentSettingsStore(db);
// Cloud code: each scope's function registry and its signing keys (sealed with the sealing key).
let functionSettings: FunctionSettingsStore = createSqliteFunctionSettingsStore(db);
// What hosted calls logged, beside the privacy log (fenced by it, deleted and exported with the player).
let functionLogs: FunctionLogStore = createSqliteFunctionLogStore(db);
// Scheduled functions: each scope's schedules, next runs and leases, and recent runs.
let schedules: ScheduleStore = createSqliteScheduleStore(db);
// Events and rules: each scope's rules and counts, and the deliveries waiting, beside the privacy log (they are fenced by it).
let events: EventStore = createSqliteEventStore(db);
// The notices of the check after a hosted deploy still to be sent to the website: kept over restarts, shared by instances.
let noticeQueue: HostingNoticeStore = createSqliteHostingNoticeStore(db);
// The live check's marks: which scope's live version is known broken, so its owner is told once by one instance.
let liveAlerts: HostingLiveAlertStore = createSqliteHostingLiveAlertStore(db);
// Each project's file downloads per UTC month, shared by every instance: the monthly fair-use budget.
let fileDownloads: FileDownloadStore = createSqliteFileDownloadStore(db);
// A purged project's rows, everywhere in the stores' database (the website's teardown).
let projectPurge: ProjectPurge = createSqliteProjectPurge(db);
let stores = "sqlite";
let closePool: () => Promise<void> = async () => {};
/** The database's size in bytes, for the operators' alert (`createDatabaseWatch`); PostgreSQL only. */
let databaseBytes: (() => Promise<number>) | null = null;
// Whether the stores answer (`/health`): the local database is in this process, so it always does.
let storesReady: () => Promise<void> = async () => {};
if (config.database) {
  const {
    createPostgresPlayerDataStore,
    createPostgresPlayerFileIndex,
    createPostgresPolicyStore,
    createPostgresPrivacyLog,
    createPostgresConfigLog,
    createPostgresTicketStore,
    createPostgresBanStore,
    createPostgresStatsStore,
    createPostgresFriendStore,
    createPostgresEntityStore,
    createPostgresInventoryStore,
    createPostgresPaymentSettingsStore,
    createPostgresFunctionSettingsStore,
    createPostgresFunctionLogStore,
    createPostgresFileDownloadStore,
    migratePostgres,
  } = await import("./postgres/stores.ts");
  const { openPostgresPool } = await import("./postgres/pool.ts");
  const pool = await openPostgresPool(config.database);
  await migratePostgres(pool, config.database.schema);
  // The whole database's size, schemas of others included: the disk is the database's, not the schema's.
  databaseBytes = async () => Number((await pool.query("SELECT pg_database_size(current_database()) AS bytes")).rows[0].bytes);
  data = createPostgresPlayerDataStore(pool, config.database.schema);
  files = createPostgresPlayerFileIndex(pool, config.database.schema);
  policies = createPostgresPolicyStore(pool, config.database.schema);
  privacy = createPostgresPrivacyLog(pool, config.database.schema);
  configLog = createPostgresConfigLog(pool, config.database.schema);
  tickets = createPostgresTicketStore(pool, config.database.schema);
  bans = createPostgresBanStore(pool, config.database.schema);
  stats = createPostgresStatsStore(pool, config.database.schema);
  friends = createPostgresFriendStore(pool, config.database.schema);
  entities = createPostgresEntityStore(pool, config.database.schema);
  inventory = createPostgresInventoryStore(pool, config.database.schema, { transactionMark });
  paymentSettings = createPostgresPaymentSettingsStore(pool, config.database.schema);
  functionSettings = createPostgresFunctionSettingsStore(pool, config.database.schema);
  functionLogs = createPostgresFunctionLogStore(pool, config.database.schema);
  fileDownloads = createPostgresFileDownloadStore(pool, config.database.schema);
  const { createPostgresScheduleStore } = await import("./postgres/schedules.ts");
  schedules = createPostgresScheduleStore(pool, config.database.schema);
  const { createPostgresEventStore } = await import("./postgres/events.ts");
  events = createPostgresEventStore(pool, config.database.schema);
  const { createPostgresHostingNoticeStore } = await import("./postgres/hosting-notices.ts");
  noticeQueue = createPostgresHostingNoticeStore(pool, config.database.schema);
  const { createPostgresHostingLiveAlertStore } = await import("./postgres/hosting-notices.ts");
  liveAlerts = createPostgresHostingLiveAlertStore(pool, config.database.schema);
  const { createPostgresProjectPurge } = await import("./postgres/project-purge.ts");
  projectPurge = createPostgresProjectPurge(pool, config.database.schema);
  stores = `postgres (schema ${config.database.schema}, tls ${config.database.tls})`;
  closePool = () => pool.end();
  storesReady = async () => {
    await pool.query("SELECT 1");
  };
}

// Files: an S3 bucket behind an in-memory cache when configured, else a folder.
const storage: ObjectStorage = config.s3
  ? createCachedObjectStorage(createS3ObjectStorage(config.s3), {
      maxBytes: config.objectCacheBytes,
      maxObjectBytes: DEFAULT_LIMITS.maxFileBytes,
    })
  : createFsObjectStorage(join(config.dataDir, "objects"));

// Rate limits: shared in Valkey when configured (falling back to this
// process's own counters whenever Valkey cannot answer), else per process.
const memoryLimiter = createMemoryRateLimiter();
let limiter: RateLimiter = memoryLimiter;
let limits = "per process (memory)";
let closeValkey: () => void = () => {};
// The hosted calls open now (a hosted grant works only while its call is): shared in Valkey when configured, with no
// fallback (an instance cannot know what another opened, so an outage refuses hosted calls), else this process's own.
let openCalls: OpenCallStore | undefined;
if (config.valkey) {
  const valkey = createValkeyClient({ url: config.valkey.url, tls: config.valkey.tls });
  openCalls = createValkeyOpenCalls(valkey, { prefix: config.valkey.prefix });
  // Connected at start: a new machine may not reach the private network at once (rate-limiter.ts, `warmUp`).
  limiter = createValkeyRateLimiter(valkey, {
    prefix: config.valkey.prefix,
    fallback: memoryLimiter,
    warmUp: { retryMs: 1_000, giveUpMs: 5 * 60_000 },
  });
  limits = `shared, ${valkey.describe()}`;
  closeValkey = () => valkey.close();
}

// Usage per project goes to the website, which owns the projects and shows every service's usage. A local run has
// no website to report to, so it counts nothing.
const usage =
  config.identity.mode === "website"
    ? createWebsiteUsageMeter({ websiteUrl: config.identity.websiteUrl, sharedSecret: config.identity.sharedSecret })
    : null;
usage?.start();

// Analytics goes to the project's Telemetry on the website; a local run has none to send to.
const analytics =
  config.identity.mode === "website"
    ? createWebsiteAnalyticsSink({ websiteUrl: config.identity.websiteUrl, sharedSecret: config.identity.sharedSecret })
    : null;
analytics?.start();

// Cloud code's monthly allowance comes from the website's plans too; a local run has no plans, so no limit.
const functionAllowance =
  config.identity.mode === "website"
    ? createWebsiteFunctionAllowance({ websiteUrl: config.identity.websiteUrl, sharedSecret: config.identity.sharedSecret })
    : null;
// So do the limits on hosted scopes (3 per project, 5 projects per free account); a local run has no plans, no limits.
const hostingAdmission =
  config.identity.mode === "website"
    ? createWebsiteHostingAdmission({ websiteUrl: config.identity.websiteUrl, sharedSecret: config.identity.sharedSecret })
    : null;
// The studio is told about an automatic rollback by the website, which mails the project's owner; a local run has no
// owner to mail, and sends nothing.
const hostingNotices =
  config.identity.mode === "website"
    ? createWebsiteHostingNotices({ websiteUrl: config.identity.websiteUrl, sharedSecret: config.identity.sharedSecret })
    : null;
// Operators are told by the website's ops alert when a project's data or the database nears its bound; a local run has
// only the log line.
const opsNotices =
  config.identity.mode === "website"
    ? createWebsiteOpsNotices({ websiteUrl: config.identity.websiteUrl, sharedSecret: config.identity.sharedSecret })
    : null;

// Hosted functions built and run on this machine (development only: config refuses it off loopback), or in the AWS
// hosting account (infra/). Without either, deploys and hosted calls answer 503 `hosting_unavailable`.
const devHosting = config.devHosting ? createDevHosting({ dataDir: config.dataDir }) : null;
const awsHosting = config.awsHosting
  ? (() => {
      const { region, accessKeyId, secretAccessKey, deployerFunction, baseline } = config.awsHosting;
      // The invoke-only key: it reaches the deployer and the hosted functions, nothing else.
      const credentials = () => ({ accessKeyId, secretAccessKey });
      return {
        runtime: createLambdaRuntime({ region, credentials }),
        platform: createLambdaHostingPlatform({ region, credentials, deployerFunction, baseline }),
      };
    })()
  : null;
const hosting = devHosting ?? awsHosting;

/** Set once a stop signal came: `/health` then says unavailable, so the platform sends nothing new here. */
let stopping = false;
const app = createApp({
  support: config.support,
  ready: async () => {
    if (stopping) throw new Error("stopping");
    await storesReady();
  },
  ...(usage ? { usage } : {}),
  ...(functionAllowance ? { functionAllowance } : {}),
  ...(hostingAdmission ? { hostingAdmission } : {}),
  ...(hostingNotices ? { hostingNotices } : {}),
  ...(opsNotices ? { opsNotices } : {}),
  // The website's own calls to /api/internal/... (a purged project's teardown) carry the same shared secret.
  ...(config.identity.mode === "website" ? { websiteSecret: config.identity.sharedSecret } : {}),
  projectPurge,
  ...(analytics ? { analytics } : {}),
  identity,
  data,
  files,
  fileDownloads,
  policies,
  privacy,
  configLog,
  tickets,
  bans,
  stats,
  friends,
  entities,
  inventory,
  privacyKey,
  storage,
  limiter,
  // The egress proxy's addresses: hosted functions' requests, held by their grants' budgets.
  hostingEgressAddresses: config.hostingEgressAddresses,
  // Payments: off (503 payments_unavailable) unless PURR_BACKEND_PAYMENTS=on, whatever the sealing key. Stores are reached only through this.
  payments: { key: config.paymentsKey, http: createPaymentHttp(), settings: paymentSettings, publicUrl: config.publicUrl, sales: config.paymentSales },
  // Cloud code: off (503 functions_unavailable) without the sealing key. Studios' endpoints are reached only through
  // the outbound helper (public addresses only, pinned to the address checked).
  functions: {
    key: config.sealingKey,
    settings: functionSettings,
    // The most any call may get: the longest function timeout and the largest result with its envelope. Each call
    // asks for its own function's, which is never more.
    http: createOutboundHttp({
      timeoutMs: FUNCTION_BOUNDS.timeoutMs.max,
      maxBytes: FUNCTION_BOUNDS.resultMaxBytes.max + 1024,
      localDevelopment: config.functionsLocalEndpoints,
    }),
    localEndpoints: config.functionsLocalEndpoints,
    // AWS hosting without the website: the deployment's own compute ceiling per project and month.
    ...(config.standaloneHostedHours !== null ? { standaloneComputeMsPerMonth: config.standaloneHostedHours * 60 * 60_000 } : {}),
    publicUrl: config.publicUrl,
    // GitHub Actions deploys with GitHub's OIDC token: checked against GitHub's published keys (fetched from GitHub).
    // For this deployment only: the audience is its public address (`deployAudience`).
    deployTokens: createGithubOidcVerifier({ audience: deployAudience(config.publicUrl) }),
    schedules,
    events,
    noticeQueue,
    liveAlerts,
    ...(openCalls ? { openCalls } : {}),
    logs: functionLogs,
    // Signs hosted calls' egress tokens; the proxy holds only the public key.
    ...(config.egressKey ? { egressKey: egressKeysFromSeed(config.egressKey).privateKey } : {}),
    ...(hosting ? { hosted: hosting.runtime, platform: hosting.platform } : {}),
  },
});

// Events: every instance looks for due deliveries every 2 s (and right after it queues one itself); the store's leases
// give each delivery to one of them. A failed look is logged and the next one tries again.
/** Background work running now (deliveries, scheduled runs, sweeps): a stop waits for it, within its deadline. */
const inFlight = new Set<Promise<unknown>>();
function track(work: Promise<unknown>): void {
  const settled = work.finally(() => inFlight.delete(settled));
  inFlight.add(settled);
}
const eventTimer = setInterval(() => {
  track(app.runDueEvents().catch((err) => console.error("[backend] event delivery:", err instanceof Error ? err.message : err)));
}, 2_000);
eventTimer.unref();

// Scheduled functions: every instance looks for due runs every 30 s; the store's leases give each run to one of them.
// One look at a time per instance; a failed look is logged and the next one tries again.
let scheduling = false;
async function runSchedules(): Promise<void> {
  if (scheduling) return;
  scheduling = true;
  try {
    await app.runDueSchedules();
  } catch (err) {
    console.error("[backend] scheduled functions:", err instanceof Error ? err.message : err);
  } finally {
    scheduling = false;
  }
}
const scheduleTimer = setInterval(() => track(runSchedules()), 30_000);
scheduleTimer.unref();

// Privacy records are kept for a fixed time, then go: swept at start and every hour. Every instance sweeps;
// a second sweep of the same rows finds nothing to do. A failed sweep is retried an hour later.
async function prunePrivacyLog(): Promise<void> {
  try {
    const removed = await privacy.prune(new Date(Date.now() - PRIVACY_RECORD_RETENTION_MS).toISOString());
    if (removed > 0) console.log(`[backend] privacy log: removed ${removed} records past their retention`);
  } catch (err) {
    console.error("[backend] privacy log sweep failed:", err instanceof Error ? err.message : err);
  }
}
// What hosted calls logged is kept seven days, whoever it was for: a line may name another player, whose deletion
// never finds it. Swept with the privacy log.
async function pruneFunctionLogs(): Promise<void> {
  try {
    const removed = await functionLogs.prune(new Date(Date.now() - LOG_RETENTION_MS).toISOString());
    if (removed > 0) console.log(`[backend] function logs: removed ${removed} entries past their retention`);
  } catch (err) {
    console.error("[backend] function log sweep failed:", err instanceof Error ? err.message : err);
  }
}
// Hosted functions no registry names (a project's leftovers, a first deploy that was never saved) are capped, then
// deleted a day later, by the deployer: ten minutes after start, so a rolling restart is settled,
// then daily. Every instance may sweep; a second sweep of the same day finds nothing new to do.
async function sweepHosting(): Promise<void> {
  if (!awsHosting) return;
  try {
    const outcome = await sweepHostedFunctions(functionSettings, awsHosting.platform);
    if (outcome && outcome.capped + outcome.deleted + outcome.restored + outcome.heldBack + outcome.skipped > 0) {
      console.log(
        `[backend] hosting sweep: capped ${outcome.capped}, deleted ${outcome.deleted}, restored ${outcome.restored}, held back ${outcome.heldBack}, skipped ${outcome.skipped} (tags unreadable)`
      );
    }
  } catch (err) {
    console.error("[backend] hosting sweep failed:", err instanceof Error ? err.message : err);
  }
}
// The check after a hosted deploy: every instance looks every 15 s for the checks it holds that are due
// (its own deploys', and those of versions whose calls it served); the settings row's compare-and-set keeps a rollback
// to one of them. The same look runs the live check: past those 10 minutes, the scopes this instance served a real call
// in the last hour are pinged about once a minute, and a broken one is told once (the mark's upsert). One look at a time
// per instance.
let checkingDeploys = false;
async function checkHostedDeploys(): Promise<void> {
  if (checkingDeploys) return;
  checkingDeploys = true;
  try {
    await app.checkHostedDeploys();
  } catch (err) {
    console.error("[backend] the check after hosted deploys:", err instanceof Error ? err.message : err);
  } finally {
    checkingDeploys = false;
  }
}
const deployCheckTimer = setInterval(() => track(checkHostedDeploys()), 15_000);
deployCheckTimer.unref();
const firstHostingSweep = setTimeout(() => track(sweepHosting()), 10 * 60_000);
firstHostingSweep.unref();
const hostingSweepTimer = setInterval(() => track(sweepHosting()), 24 * 60 * 60_000);
hostingSweepTimer.unref();
const pruneAll = () => Promise.all([prunePrivacyLog(), pruneFunctionLogs()]).then(() => {});
track(pruneAll());
const pruneTimer = setInterval(() => track(pruneAll()), 60 * 60_000);
pruneTimer.unref();

// The database's size against its capacity, hourly: the operators are told at 80% and 100% (every instance checks; the
// website posts one alert per level and month).
if (databaseBytes && opsNotices && config.database?.capacityBytes) {
  const databaseWatch = createDatabaseWatch({ capacityBytes: config.database.capacityBytes, bytes: databaseBytes, notices: opsNotices });
  track(databaseWatch.check());
  const databaseWatchTimer = setInterval(() => track(databaseWatch.check()), 60 * 60_000);
  databaseWatchTimer.unref();
}

// Files' bytes no entry points at any more (replaced, deleted, an upload that never landed): every instance sweeps
// every 30 s, one sweep at a time; what storage refuses stays queued for the next one.
let sweeping = false;
async function removeDueObjects(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    await app.removeDueObjects();
  } catch (err) {
    console.error("[backend] removing unused file objects failed:", err instanceof Error ? err.message : err);
  } finally {
    sweeping = false;
  }
}
const sweepTimer = setInterval(() => track(removeDueObjects()), 30_000);
sweepTimer.unref();

// File download bytes counted since the last flush go to the shared store: one statement for every project, every 5 s,
// and once more at shutdown. One flush at a time (the app's own); what the store refused is kept for the next one.
async function flushFileDownloads(): Promise<void> {
  try {
    await app.flushFileDownloads();
  } catch (err) {
    console.error("[backend] counting file downloads failed (kept for the next flush):", err instanceof Error ? err.message : err);
  }
}
const downloadTimer = setInterval(() => track(flushFileDownloads()), FILE_DOWNLOAD_FLUSH_MS);
downloadTimer.unref();

// Stores still owed word that a granted purchase was delivered (Google Play refunds one it never hears of): every
// instance looks once a minute; the orders' leases keep each one to one instance.
async function retryFulfillments(): Promise<void> {
  try {
    await app.retryFulfillments();
  } catch (err) {
    console.error("[backend] telling stores of deliveries again failed:", err instanceof Error ? err.message : err);
  }
}
const fulfillTimer = setInterval(() => track(retryFulfillments()), 60_000);
fulfillTimer.unref();

const server = await startServer(app, { port: config.port, host: config.host, clientIpHeader: config.clientIpHeader, support: config.support });
// Never log a key, a secret or a token: this names implementations only.
console.log(`[backend] listening on http://${config.host}:${config.port}`);
// Which region answers is what a latency report needs first (README, "Regions"); FLY_REGION is set by Fly.
console.log(`[backend] region: ${process.env.FLY_REGION?.trim() || "unknown (not on Fly)"}`);
console.log(`[backend] identity: ${identity.describe()}`);
console.log(`[backend] stores:   ${stores}`);
console.log(`[backend] storage:  ${storage.describe()}`);
console.log(`[backend] client address from: ${config.clientIpHeader ?? "socket"}`);
console.log(`[backend] rate limits: ${limits}`);
console.log(`[backend] usage: ${usage ? "reported to the website every 15s" : "not reported (local identity)"}`);
console.log(`[backend] analytics: ${analytics ? "sent to the website's Telemetry every 5s" : "not sent (local identity)"}`);
console.log(`[backend] payments: ${config.paymentsKey ? `${config.paymentSales.closing ? "closing (no new checkout starts)" : "on"}${config.publicUrl ? `, webhooks at ${config.publicUrl}` : ", no PURR_BACKEND_PUBLIC_URL (no webhooks)"}` : "off (PURR_BACKEND_PAYMENTS is not on)"}`);
console.log(
  `[backend] functions: ${config.sealingKey ? "on" : "off (no PURR_BACKEND_SEALING_KEY)"}${config.functionsLocalEndpoints ? ", local http endpoints allowed (development)" : ""}`
);
if (devHosting) {
  console.log(`[backend] hosting: built and run on this machine (development, unsandboxed)${config.egressKey ? "" : "; hosted calls off (no PURR_BACKEND_EGRESS_KEY)"}`);
}
if (config.awsHosting) {
  console.log(`[backend] hosting: AWS Lambda in ${config.awsHosting.region}${config.egressKey ? "" : "; hosted calls off (no PURR_BACKEND_EGRESS_KEY)"}`);
}

// Fly gives a stopping machine `kill_timeout` (10 s, fly.toml) after the signal. Everything below shares one deadline
// inside it: the requests already running and the background work under way finish (together, at most
// `SHUTDOWN_DRAIN_MS`), then what was counted is reported, then the stores close, all before `SHUTDOWN_DEADLINE_MS`.
const SHUTDOWN_DRAIN_MS = 6_000;
const SHUTDOWN_DEADLINE_MS = 9_000;

/** Waits for `work`, but never past `until` (milliseconds since the epoch). */
function until<T>(work: Promise<T>, deadline: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    const started = Date.now();
    stopping = true;
    // No new timed work starts while the last requests and the work under way finish.
    for (const timer of [eventTimer, scheduleTimer, pruneTimer, sweepTimer, fulfillTimer, hostingSweepTimer, deployCheckTimer, downloadTimer]) clearInterval(timer);
    clearTimeout(firstHostingSweep);
    const drained = started + SHUTDOWN_DRAIN_MS;
    const deadline = started + SHUTDOWN_DEADLINE_MS;
    void (async () => {
      await Promise.all([server.stop(SHUTDOWN_DRAIN_MS), until(Promise.allSettled([...inFlight]), drained)]);
      // What was counted since the last report goes now, or it is lost with the process.
      await until(Promise.allSettled([usage?.stop(), analytics?.stop(), devHosting?.close(), flushFileDownloads().then(flushFileDownloads)]), deadline);
      db.close();
      closeValkey();
      await until(closePool(), deadline).catch(() => {});
      if (inFlight.size > 0) console.warn(`[backend] stopped with ${inFlight.size} background task(s) still running`);
      process.exit(0);
    })();
  });
}

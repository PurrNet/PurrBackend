import { AsyncLocalStorage } from "node:async_hooks";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual, type KeyObject } from "node:crypto";
import type {
  AdminActor,
  ConfigAction,
  CatalogStackRemoval,
  ConfigArea,
  ConfigRecord,
  ConfigLog,
  DataEntry,
  DeletionFence,
  DataOperationResult,
  OwedFulfillment,
  DataOperation,
  EntityRecord,
  EntityStore,
  FileWrite,
  FileWriteResult,
  FriendEntry,
  FriendFences,
  FriendRemoval,
  FriendState,
  FriendStore,
  FriendWrite,
  IdentityService,
  InventoryApplyResult,
  InventoryChange,
  InventoryGrant,
  InventoryHistoryEntry,
  InventoryInstance,
  InventoryOperation,
  InventoryStack,
  InventoryStore,
  KeyType,
  ObjectStorage,
  Player,
  PlayerDataStore,
  PendingObject,
  PlayerFileIndex,
  PrivacyLog,
  PrivacyRecord,
  ProjectContext,
  RateLimiter,
  SeasonClaim,
  StatsStore,
  StatApplyResult,
  StatValue,
  StatWrite,
  TicketStore,
  TradeLine,
  TradeOffer,
  TradeRules,
  TradeSettleResult,
  Visibility,
  WriteFence,
} from "./ports.ts";
import { DatabaseBusyError, DeletionFencedError, EntityGoneError, FencedError, filePath, isFailure, MAX_INVENTORY_HISTORY, MAX_RANKED_PLAYERS, PLAYER_ENTITY, SEASON_CLAIM_DAYS } from "./ports.ts";
import { NameTakenError, RenameCooldownError, type EntityNaming, type NameHolder, type PlayerNaming } from "./ports.ts";
import { dataProjectOf, dataRowBytes, fileProjectOf, ProjectDataLimitError, type ProjectDataLimits } from "./ports.ts";
import {
  createMemoryConfigLog,
  createMemoryFriendStore,
  type MemoryConfigLog,
  type MemoryEntityStore,
  type MemoryFriendStore,
  createMemoryInventoryStore,
  createMemoryPolicyStore,
  createMemoryPrivacyLog,
  createMemoryStatsStore,
  createMemoryTicketStore,
  createMemoryBanStore,
  createMemoryFunctionLogStore,
} from "./local/stores.ts";
import {
  createCatalogReader,
  DEFAULT_ITEMS,
  INSTANCE_ID_RE,
  ITEMS_SCHEMA,
  MAX_INSTANCE_DATA_BYTES,
  MAX_INSTANCES_PER_REQUEST,
  MAX_ITEM_COUNT,
  MAX_PRICE_CURRENCIES,
  itemIsOf,
  itemListed,
  jsonBytes,
  itemStacksCarryOver,
  MAX_PASS_TIERS,
  MIN_OFFER_TTL,
  passesOf,
  purchasePeriodOf,
  tradingOf,
  validateItems,
  type ItemCatalog,
  type ItemDefinition,
  type PassDefinition,
} from "./items.ts";
import { newTradeId, TRADE_ID_RE, tradeStateAt } from "./trades.ts";
import { banExpiry } from "./bans.ts";
import { BAN_REASON_KEY, bundleJson, IMPORT_SOURCE_RE, LEGACY_ID_RE, MAX_IMPORT_BYTES, parseImportBundle, type ImportBundle, type ImportProblem } from "./imports.ts";
import { claimsCloseAt, passHeld } from "./passes.ts";
import {
  DEFAULT_SEASONS,
  SEASONS_SCHEMA,
  nextSeasonAt,
  previousSeasonAt,
  readSeasons,
  seasonAt,
  seasonNamed,
  seasonPeriod,
  startedChanges,
  validateSeasons,
  type Season,
  type SeasonCalendar,
} from "./seasons.ts";
import {
  DEFAULT_STATS,
  MAX_STAT_VALUE,
  MAX_STATS,
  STATS_SCHEMA,
  statPeriods,
  statIsOf,
  statValuesCarryOver,
  validateStats,
  type StatDefinition,
  type StatDefinitions,
} from "./stats.ts";
import {
  DEFAULT_POLICY,
  ENTITY_TYPE_RE,
  MAX_ENTITIES_PER_PLAYER,
  POLICY_SCHEMA,
  entityTypesOf,
  friendsOf,
  namePoolOf,
  PLAYER_NAME_POOL,
  playerAccess,
  retainReason,
  validatePolicy,
  type AccessPolicy,
  type EntityType,
  type PlayerAccess,
  type PolicyProblem,
} from "./policy.ts";
import { cleanName, MAX_NAME_LENGTH, nameKey } from "./names.ts";
import type { AnalyticsSink, BanStore, HostedComputeMonth, ResolveRequest, TelemetryExport } from "./ports.ts";
import type { DeployTokenVerifier, FunctionAllowance, FunctionSettingsRecord, HostingAdmission, HostingNotices, OpsNotices, FunctionSettingsStore, OrderFilter, OrderRecord, OrderState, PaymentOrder, PaymentSales, PaymentSettingsRecord, PaymentSettingsStore, PaymentsProblem, PolicyStore, UsageMeter } from "./ports.ts";
import type { HostingLiveAlertStore, HostingNotice, HostingNoticeClaim, HostingNoticeStore, ProjectPurge } from "./ports.ts";
import { MAX_PENDING_ORDERS, MAX_SCHEDULE_RUNS, ORDER_PENDING_MS } from "./ports.ts";
import type { ScheduleRun, ScheduleState, ScheduleStore } from "./ports.ts";
import { createMemoryScheduleStore } from "./local/schedules.ts";
import { createMemoryHostingLiveAlertStore, createMemoryHostingNoticeStore } from "./local/hosting-notices.ts";
import type { FileDownloadStore } from "./ports.ts";
import { createFileDownloadBudget, createMemoryFileDownloadStore } from "./file-downloads.ts";
import { createFileTransfers, releasingBody } from "./file-transfers.ts";
import {
  nextRunAfter,
  PAUSE_AFTER_FAILURES,
  SCHEDULE_NAME_RE,
  SCHEDULES_SCHEMA,
  timingOf,
  validateSchedules,
  type ScheduleDefinition,
  type ScheduleSet,
} from "./functions/schedules.ts";
import { MAX_RULE_RUNS, MAX_WAITING_DELIVERIES } from "./ports.ts";
import type { DeliveryClaim, EventStore, RuleRun, RuleState } from "./ports.ts";
import { createMemoryEventStore } from "./local/events.ts";
import {
  CUSTOM_EVENT_NAME_RE,
  CUSTOM_PREFIX,
  eventTypeOf,
  EVENTS_SCHEMA,
  MAX_CUSTOM_EVENT_BYTES,
  type EventEnvelope,
  type EventSource,
} from "./events/catalog.ts";
import { PAUSE_RULE_AFTER_FAILURES, RULE_NAME_RE, RULES_SCHEMA, rulesFor, validateRules, type RuleDefinition, type RuleSet } from "./events/rules.ts";
import {
  ANALYTICS_SCHEMA,
  EMPTY_ANALYTICS,
  isTracked,
  telemetryEventOf,
  tracksType,
  validateAnalytics,
  type AnalyticsSettings,
} from "./events/analytics.ts";
import { DEFAULT_SCOPE, normalizeScope, scopedOwnerId, scopedOwnerPrefix } from "./scope.ts";
import { PLAYER_ID_RE } from "./player-id.ts";
import { createMemoryFunctionSettingsStore, createMemoryPaymentSettingsStore } from "./local/stores.ts";
import {
  callersOf,
  endpointUrl,
  FUNCTION_NAME_RE,
  FUNCTIONS_SCHEMA,
  SIGNING_KEY_ID_RE,
  validateFunctions,
  type FunctionDefinition,
  type FunctionEndpoint,
  type FunctionRegistry,
  type HostedEndpoint,
} from "./functions/registry.ts";
import {
  createHostedGuard,
  HOSTED_CALLS_PER_PLAYER,
  HOSTED_CALLS_PER_SCOPE,
  HOSTED_SLOT_WAIT_MS,
  HOSTED_GUARD_DEFAULTS,
  HOSTED_UNVERIFIED_CALLS_PER_HOUR,
  type HostedGuardOptions,
  type HostedOutcome,
} from "./hosting/guard.ts";
import { createMemoryRateLimiter } from "./local/rate-limiter.ts";
import {
  deployHosted,
  endWatch,
  HOSTED_WATCH_MS,
  hostedFunctionName,
  markBroken,
  previousOf,
  readHostedVersions,
  rollbackHosted,
  withRollbackFloor,
  type BrokenAfterDeploy,
  type BrokenAfterDeployReason,
  type HostedVersion,
  type HostedVersions,
} from "./hosting/versions.ts";
import { isDeploySource, keptHosting, mayDeploy, readHostingRecord, type HostingRecord, type HostingSetting } from "./hosting/setting.ts";
import { boundedProblems, checkSource, MAX_DEPLOY_BODY_BYTES } from "./hosting/source.ts";
import { HOSTED_PLATFORM_TIMEOUT_SECONDS, HOSTED_VERSION_RE } from "./hosting/names.ts";
import {
  HostedRuntimeError,
  HostingPlatformError,
  SERVER_CALLS_SUBJECT,
  type FunctionLogEntry,
  type FunctionLogStore,
  type HostedRuntime,
  type HostingOperation,
  type HostingPlatform,
  type OpenCallStore,
} from "./ports.ts";
import { createMemoryOpenCalls } from "./local/open-calls.ts";
import { boundedLogLines, MAX_LOG_JSON_BYTES, MAX_LOGS_PER_SUBJECT } from "./functions/logs.ts";
import { egressHostsFor, isAllowableHost, MAX_ALLOWED_HOST_LENGTH, MAX_ALLOWED_HOSTS, mintEgressToken } from "./hosting/egress.ts";
import { newSigningKey, SIGNATURE_HEADER, signatureHeader, type SigningKey } from "./functions/signing.ts";
import { GRANT_PREFIX, grantKey, mintGrant, readGrant } from "./functions/grant.ts";
import { jsonStream } from "./json-stream.ts";
import { DEPLOY_TRUST_SCHEMA, trustedEntry, validateDeployTrust, type DeployTrust } from "./functions/deploy.ts";
import { OutboundError, type OutboundHttp, type OutboundRefusal } from "./outbound/http.ts";
import { openText, sealText } from "./seal.ts";
import { checkProviders, PAYMENT_PROVIDERS } from "./payments/registry.ts";
import { newOrderId, ORDER_ID_RE, paidAsAsked, PAYMENT_MISMATCH, publicOrder, transactionLedgerOf } from "./payments/orders.ts";
import { openSecrets, sealSecrets } from "./payments/seal.ts";
import {
  CLIENT_PLATFORMS,
  PaymentError,
  type BuyerTokenFormat,
  type CheckoutAsked,
  type ClientPlatform,
  type PaymentHttp,
  type PaymentProduct,
  type PaymentProvider,
  type ProviderContext,
  type VerifiedPayment,
  type WebhookEvent,
} from "./payments/types.ts";
import { itemsSchemaFor, type ProductDefinition } from "./items.ts";

export interface Limits {
  /** JSON request bodies. */
  maxJsonBodyBytes: number;
  /** One player-data value, as JSON text. */
  maxDataValueBytes: number;
  maxDataKeysPerPlayer: number;
  maxFileBytes: number;
  maxFilesPerPlayer: number;
  maxFileBytesPerPlayer: number;
  /**
   * Every player file of a project together, all scopes: the bucket is ours to pay, and accounts are cheap to make,
   * so the per-player limit alone bounds nothing. Exact, concurrent uploads included (`PlayerFileIndex`).
   */
  maxFileBytesPerProject: number;
  /**
   * Bytes of player files a project may serve per UTC month, every route, scope and key together (`FileDownloadStore`):
   * storage is capped, and this keeps a project from being used as a free file host. Past it, 429
   * `file_download_budget_exceeded` until the month turns. Checked against a total each instance reads at most every
   * `FILE_DOWNLOAD_REFRESH_MS`, so it may go over by a few seconds of the project's downloads on other instances.
   */
  maxFileDownloadBytesPerProjectMonth: number;
  /**
   * File transfers (downloads and uploads) in flight on this instance (`FileTransfers`, src/file-transfers.ts), each
   * held until its body has left or arrived: for one player (the one acted for, or the reader) at once, and in bytes
   * for one project and for the instance. A download is the whole file in memory until the client takes it, so these
   * are what bound memory. Past them, 429 (player, project) or 503 (instance).
   */
  maxFileTransfersPerPlayer: number;
  maxFileTransferBytesPerProject: number;
  maxFileTransferBytesPerInstance: number;
  /**
   * Every stored value of a project together (players', entities', project data), all scopes, as UTF-8 bytes of key
   * plus value (`ProjectDataLimits`): a secret key takes any player id and any scope, so the per-player limits alone
   * bound nothing in the shared database. 403 `project_data_full`.
   */
  maxDataBytesPerProject: number;
  /** Scopes of a project that hold any value: a new one past it is refused (403 `project_scope_limit`). */
  maxDataScopesPerProject: number;
  /** Sign-in attempts per network per minute. */
  authPerMinute: number;
  /** Requests per network per minute, before any identity work. */
  networkPerMinute: number;
  /** Requests per player per minute. */
  playerPerMinute: number;
  /**
   * Requests for one player that run at once on an instance, the player's and servers' for them together (`admit`):
   * what holds database connections. Tests that pin a store's own atomicity raise it, as several instances would.
   */
  concurrentRequestsPerPlayer: number;
  /**
   * Requests of one project running at once on an instance with a key or grant that acts for any player id, every scope
   * and player together (`admitProject`; a player's own public-key requests are bounded by their gate instead),
   * counted from the moment its key resolves until its answer is ready: well under Fly's 300 per machine (fly.toml),
   * so one project's slow uploads for many player ids never hold every place another project's requests need.
   */
  concurrentRequestsPerProject: number;
  /**
   * The same requests of one project waiting at once in its players' gates on an instance (`admit`):
   * a waiting request gives its project place back but still holds one of the machine's HTTP requests, so without this
   * a secret key's requests for many player ids queued 32 a lane for 10 s each and filled Fly's 300. Past it a request
   * is refused at once (429 `project_requests_busy`), never queued. A server's function call waiting for its function
   * takes one of these too (`whileFunctionRuns`). With `concurrentRequestsPerProject`, one project
   * holds at most 128 of a machine's requests.
   */
  queuedRequestsPerProject: number;
  /** Requests with a project's secret key per minute, per project and scope. */
  serverPerMinute: number;
  /**
   * The same requests per minute for the whole project, every scope together (each unit spent on a scope's server
   * budget is spent here too): naming another scope never brings another budget.
   */
  serverPerProjectPerMinute: number;
  /** Requests with a project's admin key per minute, per project and scope. Configuration changes are rare. */
  adminPerMinute: number;
  /** The same for the whole project, every scope together: naming another scope never brings another budget. */
  adminPerProjectPerMinute: number;
  /**
   * Requests refused per minute from one of the hosting network's addresses (`AppDeps.hostingEgressAddresses`): they
   * skip the per-network budget, so what they send that is not a hosted call's grant has a budget of its own.
   */
  hostingEgressRefusedPerMinute: number;
  /** Rows a purged project's teardown deletes per call (`ProjectPurge`); the website calls again until none are left. */
  teardownRowsPerCall: number;
  /**
   * How long one teardown call (`/api/internal/projects/teardown`, `/publishers/teardown`) may start new work, in ms:
   * past it, 202 with what is left. Well inside the website's 10-minute lease on each call (which keeps the project
   * read-only while it runs), so a call never outlives it.
   */
  teardownDeadlineMs: number;
  /** Publisher data keys per publisher and scope. */
  maxPublisherKeys: number;
  /** Project data keys per project and scope. */
  maxProjectDataKeys: number;
  /** A player's friends plus the requests they sent and are waiting on. */
  maxFriendsPerPlayer: number;
  /**
   * Friend requests waiting for one player's answer. Past it, a request waits on the sender's side until they ask
   * again (never refused: a refusal would tell the sender something of the other's side).
   */
  maxFriendRequestsPerPlayer: number;
  /** One-way follows a player holds. Followers are not limited: a well-known player may have any number. */
  maxFollowingPerPlayer: number;
  /** A player's blocks, their kept blocks (of accounts deleted since) included. */
  maxBlockedPerPlayer: number;
  /** Friend changes (ask, accept, follow, block, and every removal) per minute, per player, on top of their budget. */
  friendWritesPerMinute: number;
  /** Friend requests from one player to the same other player per hour: asking, taking it back, asking again. */
  friendRequestsToOnePlayerPerHour: number;
  /** Lookups by id (`GET /api/entities/<id>`) per minute, per player, on top of their budget. */
  entityLookupsPerMinute: number;
  /**
   * Friend code lookups (`GET /api/player/friend-codes/<code>`) per minute, per player, on top of their budget. A
   * code is 50 random bits, so this is what keeps guessing codes from ever finding anyone by chance.
   */
  friendCodeLookupsPerMinute: number;
  /**
   * Name checks and lookups by name (`GET /api/player/name-check`, `GET /api/players/by-name/<name>`) per minute, per
   * player, on top of their budget: what keeps a player from walking the names a game's players hold.
   */
  nameLookupsPerMinute: number;
  /** Trade offers made, accepted, cancelled or declined per minute, per player, on top of their budget. */
  tradeWritesPerMinute: number;
  /** Purchases a player redeems, starts or finishes per minute, on top of their budget. */
  purchasesPerMinute: number;
  /** Checkouts started in a project per minute, all its players and scopes together: each one is a call to its store. */
  checkoutsPerProjectPerMinute: number;
  /** A store's notifications per minute to one project's webhook, whatever address they come from. */
  webhooksPerMinute: number;
  /** Notifications per minute from one address to webhook ids this instance has not found yet. */
  unknownWebhooksPerMinute: number;
  /** Saves of a scope's functions per minute: each one calls the studio's endpoint (its signed ping). */
  functionChecksPerMinute: number;
  /**
   * Requests with call grants per minute for one player, on top of the project's functions budget: so one player's
   * calls (what a function does for them) never use up every other player's.
   */
  functionGrantsPerPlayerPerMinute: number;
  /** Requests with call grants for one player running at once on an instance (their own gate lane, `admit`). */
  concurrentGrantRequestsPerPlayer: number;
  /**
   * How long a request body of up to 1 MiB (JSON) may take to arrive, and one larger (a file), from the first read:
   * past it, 408 `request_body_timeout`. A body that trickles in must not hold the player's gate place for minutes.
   */
  bodyReadMs: number;
  fileBodyReadMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxJsonBodyBytes: 256 * 1024,
  maxDataValueBytes: 64 * 1024,
  maxDataKeysPerPlayer: 100,
  maxFileBytes: 5 * 1024 * 1024,
  maxFilesPerPlayer: 20,
  maxFileBytesPerPlayer: 50 * 1024 * 1024,
  // 10 GiB unless the website's plans set it.
  maxFileBytesPerProject: 10 * 1024 * 1024 * 1024,
  // 500 GiB a month: file downloads are free under fair use, and this is a safety limit, not
  // a plan. At about $0.02/GiB of egress it bounds one project to about $10 a month, 50 downloads of its whole 10 GiB of
  // storage: far above what a game's saves and replays take, far below what serving a game's content from here would.
  maxFileDownloadBytesPerProjectMonth: 500 * 1024 * 1024 * 1024,
  // A machine has 1 GiB (fly.toml) and idles near 120 MiB: 256 MiB of file bytes in flight leaves room for everything
  // else. 64 MiB per project is 12 files of the largest size at once on one instance (a game's saves are far smaller,
  // and each counts at least 64 KiB); 4 per player is twice their request gate, for a download and an upload at once.
  maxFileTransfersPerPlayer: 4,
  maxFileTransferBytesPerProject: 64 * 1024 * 1024,
  maxFileTransferBytesPerInstance: 256 * 1024 * 1024,
  // 2 GiB unless plans set it: the database is shared by every project,
  // so one project can never take it over, while ~20,000 players of 100 KiB each still fit. Players' data is small
  // JSON; bulk belongs in files, which have their own cap.
  maxDataBytesPerProject: 2 * 1024 * 1024 * 1024,
  // production, editor, staging and a few test scopes: a game needs a handful, never one per player or per build.
  maxDataScopesPerProject: 10,
  authPerMinute: 30,
  networkPerMinute: 600,
  playerPerMinute: 120,
  concurrentRequestsPerPlayer: 2,
  // A fifth of Fly's hard limit of 300 per machine (fly.toml): four projects at their cap still leave room for others.
  concurrentRequestsPerProject: 64,
  // As many again waiting in players' gates: 128 of a machine's 300 at most for one project, active and waiting.
  queuedRequestsPerProject: 64,
  serverPerMinute: 1200,
  // Three scopes at their full rate at once (production plus an editor and a staging server).
  serverPerProjectPerMinute: 3600,
  adminPerMinute: 60,
  // Three scopes at their full rate at once, as for the server budget.
  adminPerProjectPerMinute: 180,
  hostingEgressRefusedPerMinute: 600,
  teardownRowsPerCall: 5_000,
  teardownDeadlineMs: 60_000,
  maxPublisherKeys: 200,
  maxProjectDataKeys: 200,
  maxFriendsPerPlayer: 200,
  maxFriendRequestsPerPlayer: 100,
  maxFollowingPerPlayer: 500,
  maxBlockedPerPlayer: 500,
  friendWritesPerMinute: 30,
  friendRequestsToOnePlayerPerHour: 5,
  entityLookupsPerMinute: 60,
  friendCodeLookupsPerMinute: 20,
  nameLookupsPerMinute: 30,
  tradeWritesPerMinute: 20,
  purchasesPerMinute: 10,
  // Ten checkouts a second is far above any game here; it bounds what stolen sessions can make us ask a store.
  checkoutsPerProjectPerMinute: 600,
  webhooksPerMinute: 1200,
  unknownWebhooksPerMinute: 300,
  functionChecksPerMinute: 10,
  functionGrantsPerPlayerPerMinute: 120,
  concurrentGrantRequestsPerPlayer: 4,
  // 20 s for a JSON body; 150 s for up to `maxFileBytes` (5 MiB) is 35 KB/s, a slow mobile link. Under the server's
  // own `requestTimeout` (src/server.ts) and Fly's 600 s idle timeout (fly.toml).
  bodyReadMs: 20_000,
  fileBodyReadMs: 150_000,
};

export interface AppDeps {
  identity: IdentityService;
  data: PlayerDataStore;
  files: PlayerFileIndex;
  /** Whom a failure of ours tells the caller to tell (`SupportContact`, `Config.support`). Not said: "operator". */
  support?: SupportContact;
  /** Access policies. Without one, policies live in memory (tests). */
  policies?: PolicyStore;
  /**
   * That deletions and exports happened. Without one, in memory (tests). Given one, it must share its database
   * with `data`, `files`, `stats` and `tickets` (as `main.ts` wires them): those stores then check, in each write's
   * own atomic step, that no deletion of the player began since the write was decided (`WriteFence.subject`).
   */
  privacy?: PrivacyLog;
  /** Who changed the access policy or shared data. Without one, in memory (tests). */
  configLog?: ConfigLog;
  /** One-time tickets players hand to the game's server. Without one, in memory (tests). */
  tickets?: TicketStore;
  /** Player bans game servers set (README, "Player bans"). Without one, in memory (tests). */
  bans?: BanStore;
  /** Player statistics, their definitions and leaderboard names. Without one, in memory (tests). */
  stats?: StatsStore;
  /** Friends and blocks. Without one, in memory (tests). Shares its database with `privacy` like the others. */
  friends?: FriendStore;
  /**
   * Inventories and the item catalog. Without one, in memory (tests). Shares its database with `privacy` and
   * `entities` like the others: a change checks both in its own atomic step.
   */
  inventory?: InventoryStore;
  /**
   * The registry of players' entities. It must share its database with `data`, `files` and `stats`: each of
   * their writes to an entity checks, in its own atomic step, that the entity is still registered
   * (`WriteFence.registered`). There is no default for that reason: without one, the entity routes answer 503.
   */
  entities?: EntityStore;
  /**
   * The key the privacy log hashes player ids with (`privacySubject`). Keep it
   * stable: with another key, old records no longer match a player's id.
   */
  privacyKey?: string | Buffer;
  storage: ObjectStorage;
  /**
   * Each project's file downloads per UTC month, shared by every instance (`maxFileDownloadBytesPerProjectMonth`). Without
   * one, in memory (tests; one instance's own). The app adds to it only through `flushFileDownloads`.
   */
  fileDownloads?: FileDownloadStore;
  limiter: RateLimiter;
  limits?: Partial<Limits>;
  /**
   * The addresses PurrNet-hosted functions reach this service from: the egress proxy's
   * (`PURR_BACKEND_HOSTING_EGRESS_ADDRESSES`). From them only `/api/server/...` with a hosted call's grant, and
   * `/health`, outside the per-network budget.
   */
  hostingEgressAddresses?: readonly string[];
  now?: () => Date;
  /**
   * Whether the service can do its work (`/health`): throws when the stores cannot be reached. Asked at most once per
   * `READY_CHECK_MS`, so a flood of health checks never becomes a flood of database queries. Without it, always ready.
   */
  ready?: () => Promise<void>;
  /** Real-money payments. Without it, or without its key, every payment route answers 503. */
  payments?: PaymentDeps;
  /** Cloud code. Without it, or without its key, every functions route answers 503. */
  functions?: FunctionDeps;
  /** Counts each request of a project for the website's usage pages (`UsageMeter`). Without one, nothing is counted. */
  usage?: UsageMeter;
  /** Whether a project's month still allows cloud code calls (`FunctionAllowance`). Without one, there is no limit. */
  functionAllowance?: FunctionAllowance;
  /** The website's limits on hosted scopes, asked when hosting is first turned on (`HostingAdmission`). Without one, none. */
  hostingAdmission?: HostingAdmission;
  /**
   * Tells the studio what the check after a hosted deploy did (`HostingNotices`: the website mails the owner). Without
   * one (local identity), nothing is sent.
   */
  hostingNotices?: HostingNotices;
  /**
   * Tells the operators when a project's stored data reaches 80% and 100% of its bound (`OpsNotices`: the website posts
   * its ops alert). Without one (local identity), the log line alone.
   */
  opsNotices?: OpsNotices;
  /**
   * The website's shared secret (`PURR_WEBSITE_SECRET`): the one credential of the website's own calls to
   * `/api/internal/...` (a purged project's teardown). Without it (local identity), every internal route answers 503
   * `internal_unavailable`.
   */
  websiteSecret?: string;
  /**
   * A purged project's rows in the stores' database (`ProjectPurge`), for the website's teardown. Without one the
   * teardown answers 503 `purge_unavailable`, never 200: the website keeps asking rather than think the data is gone.
   */
  projectPurge?: ProjectPurge;
  /** Where analytics goes: the project's Telemetry on the website (`AnalyticsSink`). Without one, nothing is sent. */
  analytics?: AnalyticsSink;
}

export interface FunctionDeps {
  /** The sealing key: seals the signing keys' secrets. Null: functions are off (503 `functions_unavailable`). */
  key: Buffer | null;
  /** Without one, in memory (tests). */
  settings?: FunctionSettingsStore;
  /** The one way a studio's endpoint is reached (`createOutboundHttp` in main.ts; a fake in tests). */
  http?: OutboundHttp;
  /** `PURR_BACKEND_PUBLIC_URL`: told to each function as where to reach this service. Defaults to payments'. */
  publicUrl?: string | null;
  /** Checks a deploy's GitHub OIDC token (`createGithubOidcVerifier` in main.ts). Without one, deploys answer 503. */
  deployTokens?: DeployTokenVerifier;
  /** Local development only (config.ts): an endpoint may be http on this machine. Give `http` the same setting. */
  localEndpoints?: boolean;
  /** Scheduled functions: definitions, next runs and leases, run history. Without one, in memory (tests). */
  schedules?: ScheduleStore;
  /** Events and rules: rules, their states and history, the deliveries waiting. Without one, in memory (tests). */
  events?: EventStore;
  /**
   * The notices of the check after a hosted deploy still to be sent to the website (`AppDeps.hostingNotices`), kept so
   * a restart or another instance sends them. Without one, in memory (tests; lost on a restart).
   */
  noticeQueue?: HostingNoticeStore;
  /**
   * The live check's marks (`HostingLiveAlertStore`): which scope's live version is known broken, so the owner is told
   * once per breakage however many instances ping it. Without one, in memory (tests; one instance's own).
   */
  liveAlerts?: HostingLiveAlertStore;
  /**
   * Where hosted functions run (`src/hosting/lambda.ts`). Without one, a hosted scope's calls answer 503
   * `hosting_unavailable`.
   */
  hosted?: HostedRuntime;
  /**
   * Where hosted functions are built and published (step 8: the builder and deployer in the hosting account). Without
   * one, the hosting routes' deploys and rollbacks answer 503 `hosting_unavailable`.
   */
  platform?: HostingPlatform;
  /** The cap on hosted calls in flight and the platform's breaker; defaults `HOSTED_GUARD_DEFAULTS` (tests lower them). */
  hostedGuard?: Partial<Omit<HostedGuardOptions, "now">>;
  /** The waits before each new ping of a version Lambda refused as not ready; defaults `PING_RETRY_MS` (tests shorten them). */
  pingRetryMs?: number[];
  /** The wait before the check after a deploy pings a version again that answered broken; defaults 5 s (tests shorten it). */
  watchRecheckMs?: number;
  /**
   * The hosted calls open now, shared by every instance (Valkey); defaults to this process's own, which is right for
   * one instance only. A hosted grant works only while its call is open here.
   */
  openCalls?: OpenCallStore;
  /** Hosted calls at once per scope; defaults `HOSTED_CALLS_PER_SCOPE` (the approved limit, 5). */
  hostedCallsPerScope?: number;
  /** One player's hosted calls at once per scope, in this process; defaults `HOSTED_CALLS_PER_PLAYER` (2). */
  hostedCallsPerPlayer?: number;
  /**
   * A standalone deployment's hosted compute per project and UTC month, in ms (`PURR_BACKEND_STANDALONE_HOSTED_HOURS`):
   * counted in the shared rate limiter, past it 429 `hosting_compute_exceeded`.
   * Used only without `functionAllowance` (no website): the website's ceiling holds otherwise.
   */
  standaloneComputeMsPerMonth?: number;
  /** How long a rule's delivery or a schedule's run waits for a place among them; defaults `HOSTED_SLOT_WAIT_MS`. */
  hostedSlotWaitMs?: number;
  /** Hosted calls per project and hour while the allowance cannot be checked; defaults `HOSTED_UNVERIFIED_CALLS_PER_HOUR`. */
  hostedUnverifiedCallsPerHour?: number;
  /**
   * What hosted calls logged (`ctx.Log`), per player and for a scope's calls for nobody; in the stores' database.
   * Without one, in memory (tests).
   */
  logs?: FunctionLogStore;
  /**
   * Signs each hosted call's egress token (`src/hosting/egress.ts`, Ed25519; `PURR_BACKEND_EGRESS_KEY`): the hosts the
   * call may reach through the proxy. Without one, no hosted call is made (503 `hosting_unavailable`).
   */
  egressKey?: KeyObject;
}

export interface PaymentDeps {
  /** The sealing key (`PURR_BACKEND_SEALING_KEY`): seals the providers' secrets. Null: payments are off (503 `payments_unavailable`). */
  key: Buffer | null;
  /** The one way providers reach their stores (`createPaymentHttp` in main.ts; a fake in tests). */
  http: PaymentHttp;
  /** Without one, in memory (tests). */
  settings?: PaymentSettingsStore;
  /** The providers this app offers: the registry's by default. */
  providers?: readonly PaymentProvider[];
  /** `PURR_BACKEND_PUBLIC_URL`, for webhook URLs and the return page. */
  publicUrl?: string | null;
  /** The operator's switches (`PURR_BACKEND_PAYMENTS=closing` and its lists). Left out: everything tried may sell. */
  sales?: PaymentSales;
}

export interface RequestInfo {
  /** The caller's address as the server saw it. */
  address: string;
}

export interface App {
  fetch(request: Request, info?: RequestInfo): Promise<Response>;
  /**
   * Runs the scheduled functions that are due, of every project (main.ts calls it on a timer in every instance; the
   * store's leases keep a run to one of them). Resolves to how many ran.
   */
  runDueSchedules(): Promise<number>;
  /**
   * Delivers the rules' events that are due, of every project (main.ts calls it on a timer in every instance; the
   * store's leases keep a delivery to one of them). Resolves to how many deliveries were tried.
   */
  runDueEvents(): Promise<number>;
  /**
   * Removes from object storage the bytes no file entry points at any more (replaced, deleted, or an upload that
   * never landed), every player's (main.ts calls it on a timer in every instance). Resolves to how many went.
   */
  removeDueObjects(): Promise<number>;
  /**
   * Tells stores again of the deliveries they could not be told of when a receipt was granted (Google Play's consume,
   * without which Play refunds the purchase), and closes the web checkouts nobody paid at a store that never says so
   * itself (Xsolla), every owner's (main.ts calls it on a timer in every instance; the store's leases keep one to one
   * of them). Resolves to how many were tried or given up.
   */
  retryFulfillments(): Promise<number>;
  /**
   * The backend's own checks of hosted versions in the 10 minutes after their deploy that are due: main.ts
   * calls it on a timer in every instance. A version that answers broken twice in a row goes back to the version before
   * it, by one compare-and-set, so two instances never roll back twice. Resolves to how many versions were pinged.
   * The same round runs the live check (outside those 10 minutes, the scopes this instance served a real call in the
   * last hour, about once a minute each; not counted in the answer) and then sends the notices that are due.
   */
  checkHostedDeploys(): Promise<number>;
  /**
   * Adds the file download bytes counted since the last call to the shared store (`AppDeps.fileDownloads`): main.ts
   * calls it every `FILE_DOWNLOAD_FLUSH_MS` and at shutdown. Throws when the store did not take them; they are kept and
   * sent with the next call.
   */
  flushFileDownloads(): Promise<void>;
}

/**
 * How old the month's file download total an instance checks against may be (`maxFileDownloadBytesPerProjectMonth`):
 * at most one read per project per this long per instance, so a download costs no extra round trip to the pool.
 */
export const FILE_DOWNLOAD_REFRESH_MS = 5_000;
/** How often main.ts adds each instance's file download counts to the store: one statement for every project. */
export const FILE_DOWNLOAD_FLUSH_MS = 5_000;

/** A refusal with a status; thrown anywhere below `fetch` and turned into the JSON answer. */
class HttpError extends Error {
  status: number;
  extra: Record<string, unknown>;
  headers: Record<string, string>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
    this.headers = headers;
  }
}

/** A running deletion could not renew its record for `DELETION_LEASE_MS` (`deletionLease`): it erases nothing more. */
class DeletionLeaseLost extends Error {
  constructor() {
    super("a running deletion could not renew its record");
    this.name = "DeletionLeaseLost";
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Tries of a read after a committed write while the pool is busy (`afterWrite`): each waits up to the pool's timeout. */
const AFTER_WRITE_ATTEMPTS = 4;
/**
 * How long a privacy log record is kept: three years, the general limitation period for claims in Germany
 * and several other EU countries, so a studio can still show a deletion happened when it could be asked to.
 * No law names a fixed period; this is the choice, in one place.
 */
export const PRIVACY_RECORD_RETENTION_MS = 3 * 365 * 24 * 60 * 60_000;
/** How long a server ticket can be redeemed: long enough to connect to a game server, short enough not to matter if seen. */
export const TICKET_TTL_MS = 2 * 60_000;
/** Live server tickets per player: a client asking in a loop gets refused, not a table full of rows. */
export const MAX_TICKETS_PER_PLAYER = 10;
/** Stat updates in one request. Each one also spends a request of the caller's budget, like a data batch. */
export const MAX_STAT_UPDATES = 25;
/** Leaderboard entries per page, and the default. */
export const MAX_LEADERBOARD_LIMIT = 100;
const DEFAULT_LEADERBOARD_LIMIT = 10;
/** How deep a leaderboard can be paged: past this, a ranking read is a scan nobody needs. */
export const MAX_LEADERBOARD_OFFSET = 10_000;
/** Entries above and below the player on "around me", and the default. */
export const MAX_LEADERBOARD_RADIUS = 25;
const DEFAULT_LEADERBOARD_RADIUS = 5;
/** What a stat a server creates by writing it is: every default, the server's alone. An admin changes it later. */
const CREATED_STAT = { aggregation: "set", order: "desc", reset: "never", writes: "server" } as const;
/** Who the configuration history says created such a stat. Never the key itself. */
const SERVER_KEY_LABEL = "a game server (secret key)";
/** Who the history says made the backend's own changes: the check after a hosted deploy, and the live check. */
const PURRNET_LABEL = "PurrNet (its checks of hosted code)";
/**
 * Attempts at a stat write or an inventory change, or at replacing stat definitions or the item catalog, while
 * they change under it, before the caller is told to send it again.
 */
const STAT_WRITE_ATTEMPTS = 3;
/** Operations in one change to an inventory. Each one also spends a request of the caller's budget, like a data batch. */
export const MAX_INVENTORY_OPERATIONS = 25;
/** History entries one page answers at most, and when `limit` is left out. */
export const MAX_INVENTORY_HISTORY_PAGE = 100;
const DEFAULT_INVENTORY_HISTORY_PAGE = 50;
/** Settled (or expired) offers a player's list shows, newest first. */
export const SETTLED_TRADES_SHOWN = 50;

/** One operation of an inventory change as the caller sent it, before the catalog is consulted. */
type RequestedInventoryOperation =
  | {
      op: InventoryOperation["op"];
      item: string;
      /** A revoke takes none: 1. A consume by id: how many ids it names. */
      amount: number;
      /** Whether the caller sent `amount` (an instanced item is consumed by id only). */
      amountGiven: boolean;
      /** A purchase's price for one as the client showed it; given, any other catalog price refuses the request. */
      price?: Record<string, number>;
      /** A grant's data for the new instances (JSON object text): a server's alone. */
      data?: string;
      /** A consume's instance ids. */
      instances?: string[];
    }
  | { op: "update"; instance: string; data?: string; bound?: boolean; ifVersion?: number };
/** A server ticket: `pt_` and 32 random bytes, base64url. */
const TICKET_RE = /^pt_[A-Za-z0-9_-]{43}$/;

/** How a ticket is stored: its SHA-256, never the ticket. */
function ticketHash(ticket: string): string {
  return createHash("sha256").update(ticket).digest("hex");
}

/** The lists under `/api/player/` and `/api/server/players/<id>/` that the friends handler answers. */
const FRIEND_ROUTES: readonly string[] = ["friends", "following", "followers", "blocked"];

/**
 * What a route under `/api/server/players/<id>/` does for the player, named where `route` calls `requireServer`: every
 * caller names one, so a new route is a decision about grants, not a side effect.
 */
type ServerPlayerRoute =
  | "data"
  | "files"
  | "stats"
  | "inventory"
  | "purchases"
  | "entities"
  | "passes"
  | "imports"
  | "friends"
  | "ban"
  | "export"
  | "account"
  | "name"
  | "other";

/**
 * The routes a hosted function's grant may use: the player's own data, files, stats and
 * inventory, what the samples need, and renaming the player who called (decided 2026-12-21: with `players.rename`
 * "server" the studio's function decides what a rename takes, and a grant acts for the caller alone). Imports, refunds
 * and purchases, trades, friends, entities and the rest are refused until each is decided; phase 1 grants (a studio's own
 * endpoint) are not limited by this list.
 */
const HOSTED_GRANT_ROUTES: ReadonlySet<ServerPlayerRoute> = new Set<ServerPlayerRoute>(["data", "files", "stats", "inventory", "name"]);

/** The route of `/api/server/players/<id>/<rest>` for the routes `route` answers there itself; anything else is "other". */
function playerRouteOf(rest: string[]): ServerPlayerRoute {
  if (rest.length === 0) return "account";
  if (rest.length === 1 && rest[0] === "export") return "export";
  if (rest.length === 1 && rest[0] === "stats") return "stats";
  if (rest[0] === "inventory" && (rest.length === 1 || (rest.length === 2 && rest[1] === "history"))) return "inventory";
  if (rest[0] === "data" || rest[0] === "files") return rest[0];
  return "other";
}

/** Data keys and file names: 1-64 characters, starting with a letter or digit. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NAME_RULE = "1-64 characters (letters, digits, . _ -), starting with a letter or digit";
/** Operations in one change to a player's values. Each one also spends a request of the caller's budget. */
const MAX_BATCH_OPERATIONS = 25;
const CONTENT_TYPE_RE = /^[\w.+-]+\/[\w.+-]+$/;

/**
 * An entity's id: `ent_` and 16 random bytes, base64url (22 characters), as
 * `playerEntities` mints them. Opaque: what the entity is (its type, its player) is on its registry row, never
 * in the id. Nothing else names an entity: not the player's own (`''`), not a group's, not a path.
 */
const ENTITY_ID_RE = /^ent_[A-Za-z0-9_-]{22}$/;
/**
 * A friend code: 10 symbols of Crockford's base32 (no I, L, O or U, so nothing reads as another symbol), 50 random
 * bits, stored without the dash and shown as `XXXXX-XXXXX`.
 */
const FRIEND_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const FRIEND_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{10}$/;
/** A code as typed: no longer than this, before it is read. */
const MAX_TYPED_FRIEND_CODE = 16;

/** A new friend code: 10 symbols, each 5 of a random byte's bits (32 symbols, so every one equally likely). */
function newFriendCode(): string {
  return [...randomBytes(10)].map((b) => FRIEND_CODE_ALPHABET[b & 31]).join("");
}

/** A stored code as players see it, `XXXXX-XXXXX`; null stays null. */
function shownFriendCode(code: string | null): string | null {
  return code === null ? null : `${code.slice(0, 5)}-${code.slice(5)}`;
}

/**
 * A code as a person typed it, read the forgiving way Crockford's base32 is meant to be: any case, dashes and
 * spaces ignored, O read as 0 and I or L as 1. Null when it is not a code after that.
 */
function readTypedFriendCode(typed: string): string | null {
  if (typed.length > MAX_TYPED_FRIEND_CODE) return null;
  const code = typed.toUpperCase().replace(/[-\s]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return FRIEND_CODE_RE.test(code) ? code : null;
}
/** A group's id, reserved for groups: the same form under `grp_`. Nothing mints one yet. */
const GROUP_ID_RE = /^grp_[A-Za-z0-9_-]{22}$/;
/** The parts of an entity a route reaches: `/entities/<type>/<id>/data|files|stats|inventory`. */
const ENTITY_PARTS: readonly string[] = ["data", "files", "stats", "inventory", "passes"];

/** A publisher id as an identity service may give it. Anything else is "not known". */
const PUBLISHER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/**
 * Publisher data lives in the player data store under an owner id no project
 * has (`publisher:...`; a project's always starts with `project:`), so no
 * route that takes a player id can reach it. Within that owner there is one
 * row set, under this fixed id.
 */
const PUBLISHER_SUBJECT = "publisher:shared";
/** Publisher data whose name starts with this is for the studio's servers; to a player it does not exist. */
const PUBLISHER_PRIVATE_PREFIX = "private.";
/**
 * Project data (one game's shared state: PlayFab's title data) lives in the player data store under the project
 * scope's own owner id, as one row set under this subject. It starts with ":", and a player id never does
 * (`PLAYER_ID_RE`), so no route that takes a player id can name it, and `deletePlayer`/`exportPlayer` never reach it.
 */
const PROJECT_SUBJECT = ":project";
/** Project data whose name starts with this is for the game's servers; to a player it does not exist. */
const PROJECT_PRIVATE_PREFIX = "private.";

/**
 * The ledger of legacy imports lives in the player data store under an owner id no
 * project has (`imports:...`; a project's always starts with `project:`), so no player route reaches it. Per old
 * account, `legacy:<source>:<legacyId>` holds `bundle` (while it waits) and `claim` (the player it went to); per
 * player, `player:<playerId>` holds one key per source naming the old account they took.
 */
function importLedgerOwner(project: ProjectContext): string {
  return `imports:${project.projectId}:scope:${project.scope}`;
}
/**
 * Where a player's file lives: under its root, at its path there (`filePath`: the name for the player's own
 * files, `<entityId>/<name>` for another entity's), so the player's own keep the keys they always had. The
 * player id is hashed: it contains `:` and is caller-shaped. Each upload has an object of its own (`objectId`,
 * after a `~`, which no file name holds), so two uploads of one name never write the same object; `""` is the
 * key a file had before uploads got their own. Exported for the one-off pass over a bucket's old versions
 * (`src/prune-versions.ts`), which must find exactly the keys written here.
 */
export function objectKey(project: Pick<ProjectContext, "projectId" | "scope">, playerId: string, path: string, objectId = ""): string {
  const player = createHash("sha256").update(playerId).digest("hex").slice(0, 32);
  return `players/${project.projectId}/${project.scope}/${player}/${path}${objectId === "" ? "" : `~${objectId}`}`;
}

const legacySubject = (source: string, legacyId: string) => `legacy:${source}:${legacyId}`;
const importedBySubject = (playerId: string) => `player:${playerId}`;
/** The provider name of the payment order an import's items are granted with: one order per old account, ever. */
const IMPORT_ORDER_PROVIDER = "import";

/**
 * Whose data a request acts on, and who is acting: the signed-in player on
 * their own data (held to the project's access policy), a trusted server on
 * the player it named (never restricted by the policy), the studio's support
 * looking (reads only), or a "visitor": another signed-in player of the same
 * project and scope, who reads only what is public and the policy lets
 * players read, and is counted against their own budget (`readerId`).
 * `playerId` is the root and `entityId` the entity under it
 *: the player's own (`PLAYER_ENTITY`), or one of
 * the root's registered entities, which only `playerEntities` establishes.
 * Data, files and stats handlers act on exactly that entity; deletion and
 * export walk the root.
 */
type Subject = {
  project: ProjectContext;
  playerId: string;
  entityId: string;
  /** The registered type of `entityId`; absent for the player's own. Decides which stats the entity has. */
  entityType?: string;
  actor: "player" | "server" | "support" | "visitor" | "dashboard";
  /** For a visitor: the player who is reading. */
  readerId?: string;
};

/** How long an instance may keep using a policy it read. A change made on another instance takes this long to arrive. */
const POLICY_CACHE_MS = 10_000;
/** The privacy log keeps at most one export record per player per this long. */
const EXPORT_RECORD_EVERY_MS = 60 * 60_000;
/**
 * The longest a deletion takes from its `account_deleted` record to the account being gone: the identity
 * service's own timeout (5 s at the website) with room to spare. Used only where no order of records can
 * answer (`lateness`): a deletion whose finish could not be recorded counts as running for this long after it was
 * last heard of (it began, or renewed its record: `deletionLease`), and a player's session is asked about again
 * when a deletion ended this close to the request's start.
 */
export const DELETION_SPAN_MS = 30_000;
/**
 * How often a running deletion renews its record (`PrivacyLog.renew`), so it counts as running for as long as it
 * erases, however long that is, and as over `DELETION_SPAN_MS` after its instance stopped.
 */
const DELETION_RENEW_MS = DELETION_SPAN_MS / 6;
/**
 * How long a deletion goes on without a renewal it could record: past this it erases nothing more (`deletionLease`).
 * Half the span, so a step already running when the last renewal failed has the other half to end in before any
 * instance takes the deletion for over.
 */
const DELETION_LEASE_MS = DELETION_SPAN_MS / 2;
/** How long after a failed word to a store of a delivery (`PaymentProvider.fulfill`) the sweep tries it again. */
const FULFILL_RETRY_MS = 30 * 60_000;
/** How long one instance's sweep holds an owed delivery it is trying, so no other tries it at once. */
const FULFILL_LEASE_MS = 5 * 60_000;
/** After this, a store refunds a purchase it was never told of (Google Play: three days), so the sweep gives up. */
const FULFILL_WINDOW_MS = 3 * 24 * 60 * 60_000;
/** How long after a store said a payment has begun on an old checkout (`PaymentProvider.abandon`) it is asked again. */
const ABANDON_RETRY_MS = 24 * 60 * 60_000;
/** How old an unpaid checkout is given up on: past the longest a store's page still takes a payment (Xsolla: 14 days). */
const ABANDON_WINDOW_MS = 15 * 24 * 60 * 60_000;
/** How long after its checkout an order the store says is still unpaid is asked about (`settleOrder`). */
const SETTLE_WINDOW_MS = 24 * 60 * 60_000;
/** Orders one pass of the sweep takes, how many of them one project's, and how many it asks stores about at once. */
const SWEEP_ORDERS = 40;
const SWEEP_ORDERS_PER_OWNER = 10;
const SWEEP_AT_ONCE = 8;
/** Tries of a payment settings save that lost the race to another (each runs the store's setup again). */
const PAYMENT_SAVE_ATTEMPTS = 3;
/** Player exports built at once on one instance (`exportPlayer`): each may hold about a hundred megabytes. */
const MAX_EXPORTS_AT_ONCE = 1;
/** The longest an export may take to be sent before it is cut off and the next may start. */
const EXPORT_SEND_MS = 120_000;
/** How long `/health` reuses its last look at the stores (`AppDeps.ready`). */
const READY_CHECK_MS = 5_000;
/** Tries at recording a deletion's finish within the request (`recordFinish`), 100 ms then 300 ms apart. */
export const DELETION_FINISH_ATTEMPTS = 3;
/** How often a finish that could not be recorded in the request is tried again, until `DELETION_SPAN_MS`. */
const DELETION_FINISH_RETRY_MS = 1_000;
/**
 * How long an upload's object is reserved before its entry must claim it (`queueObject`): far longer than storing
 * a file of `maxFileBytes` takes. Unclaimed after this, the sweep removes it (a crash between the bytes and the entry).
 */
export const UPLOAD_RESERVATION_MS = 15 * 60_000;
/** Session checks remembered per instance (`liveSince`): one per session and deletion, the oldest dropped first. */
const MAX_SESSION_CHECKS = 10_000;
/** Records per page of the privacy log, and the most an export lists. */
const MAX_PRIVACY_PAGE = 200;
/** At most this many scopes listed (`/api/admin/scopes`); beyond, `more` says so. */
const MAX_SCOPES_LISTED = 100;
/** The configuration history keeps this many records per project (policy) and per publisher (shared data). */
const MAX_CONFIG_RECORDS = 1000;
const MAX_PLAYER_ID_LENGTH = 256;
const POLICY_CACHE_MAX = 10_000;
/** A stored policy that cannot be understood locks players out; it never opens anything up. */
const LOCKED_POLICY: AccessPolicy = {
  version: 1,
  data: { default: "none", rules: [] },
  files: { default: "none", rules: [] },
  // Spelled out: left out, a policy's friends are the open default.
  friends: { mode: "mutual", player: "none" },
  // Spelled out too: left out, a policy has the default type. Locked, a project has none, for anyone.
  entities: [],
};

/**
 * Longest project key and session token worth looking up; the website refuses longer ones as malformed. 384, not
 * 256: the website's dashboard grants carry the player they are for and a nonce (longest 322 characters).
 */
const MAX_API_KEY_LENGTH = 384;
const MAX_SESSION_TOKEN_LENGTH = 128;

// On every response. Answers hold player data and session tokens: nothing
// between the service and the game may keep a copy or guess a type.
const SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

// Any origin may call: WebGL builds run anywhere, and there is nothing for a
// hostile page to ride on. Authentication is explicit headers only, never
// cookies, so a browser attaches nothing on its own. Keep it that way: the
// day a cookie authenticates anything here, `*` becomes a hole.
const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers":
    "authorization, content-type, if-none-match, x-purr-scope, x-purr-lobby-compatibility, x-player-session, x-player-token",
  "access-control-expose-headers": "etag, retry-after, allow",
  "access-control-max-age": "600",
};

/**
 * A JSON answer above this many bytes is held whole until the client takes it, so it takes a place in flight as a file
 * download does (`holdLargeAnswer`; without it, 110 unread GETs of one player's value list took a process from
 * 127 to 1,630 MiB).
 */
const LARGE_ANSWER_BYTES = 256 * 1024;
/** The bytes of each large JSON answer (`jsonAnswer`), for `holdLargeAnswer` to hand out in pieces. */
const largeAnswers = new WeakMap<Response, Buffer>();

/** A JSON answer from its text; a large one is encoded once and its bytes kept for `holdLargeAnswer`. */
function jsonAnswer(text: string, init: ResponseInit): Response {
  // A UTF-8 encoding is at most 3 bytes a code unit: most answers are told small without encoding them.
  if (text.length * 3 <= LARGE_ANSWER_BYTES) return new Response(text, init);
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= LARGE_ANSWER_BYTES) return new Response(text, init);
  const response = new Response(bytes, init);
  largeAnswers.set(response, bytes);
  return response;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return jsonAnswer(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** `json` for a large answer: the same bytes, written out as they are sent (`jsonStream`). */
function streamedJson(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(jsonStream(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** Plain code-unit order, never a locale's: player ids and times are ASCII, so it matches the stores' binary order. */
function byteCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Whether an If-None-Match header names this ETag (weak or strong, alone or in a list). */
function matchesEtag(header: string | null, etag: string): boolean {
  return !!header && header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

/**
 * A JSON answer with an ETag over its exact bytes; 304 with no body when the
 * caller already has them. Only for answers the caller has already been
 * allowed to read in full: the 304 is decided after every check that could
 * refuse, so it tells nothing the 200 would not.
 */
function conditionalJson(request: Request, body: unknown): Response {
  const text = JSON.stringify(body);
  const etag = `"${createHash("sha256").update(text).digest("hex")}"`;
  if (matchesEtag(request.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers: { etag } });
  return jsonAnswer(text, { headers: { "content-type": "application/json", etag } });
}

/** IPv4 as is, IPv4-mapped as IPv4, IPv6 by /64: one host must not own a whole /64 of budgets. */
export function networkKey(address: string): string {
  const a = address.replace(/^::ffff:(?=\d+\.)/i, "");
  if (!a) return "unknown";
  if (!a.includes(":")) return a;
  const [head, tail = ""] = a.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = a.includes("::")
    ? [...left, ...new Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
    : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "").toLowerCase()).join(":")}::/64`;
}

/** Body bytes each request actually sent, as `readBody` received them: what usage counts (`UsageCounts.bytes`). */
const bodyBytes = new WeakMap<Request, number>();

async function readBody(request: Request, maxBytes: number): Promise<Buffer> {
  const tooLarge = () =>
    new HttpError(413, `The request body is larger than this route takes (at most ${maxBytes} bytes); send a smaller body`, {
      code: "body_too_large",
      reason: "request_body_limit",
      max_bytes: maxBytes,
    });
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) throw tooLarge();
  if (!request.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  // A body that trickles in would hold the request (and its player's gate place) as long as the client liked: past
  // its deadline (`Limits.bodyReadMs`, `fileBodyReadMs`, set per request by the app) the read stops.
  const deadlines = bodyDeadlines.get(request);
  // A body that declares its length is held to the deadline of that length: a small file's upload
  // gets the small deadline, not a 5 MiB file's 150 s. It can never send more than it declared.
  const length = declared !== null && /^\d+$/.test(declared) ? Number(declared) : maxBytes;
  const ms = deadlines ? (Math.min(length, maxBytes) > 1024 * 1024 ? deadlines.large : deadlines.small) : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late =
    ms === null
      ? null
      : new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new HttpError(408, `The request body did not arrive within ${Math.round(ms / 1000)} s; nothing was done: send it again`, {
                code: "request_body_timeout",
                limit_ms: ms,
              })
            );
          }, ms);
        });
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await (late ? Promise.race([reader.read(), late]) : reader.read());
      if (done) break;
      // Counted as it arrives: a chunked body declares no length.
      total += value.byteLength;
      bodyBytes.set(request, total);
      if (total > maxBytes) throw tooLarge();
      chunks.push(value);
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks);
}

/** The body read deadlines of a request (`Limits.bodyReadMs` up to 1 MiB, `fileBodyReadMs` above), set by `fetch`. */
const bodyDeadlines = new WeakMap<Request, { small: number; large: number }>();

async function readJsonObject(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const raw = await readBody(request, maxBytes);
  let body: unknown;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new HttpError(400, "The body is not valid JSON: send one JSON object, such as { \"value\": 1 }", { code: "invalid_json" });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "The body must be a JSON object ({ ... }), not an array, a string, a number or null", { code: "invalid_body" });
  }
  // JSON.parse takes any depth, but writing the value back out (`JSON.stringify`) recurses and runs out of stack.
  if (deeperThan(body, MAX_JSON_DEPTH)) {
    throw new HttpError(400, `The body nests objects and arrays deeper than ${MAX_JSON_DEPTH} levels, the most a request may; flatten it`, {
      code: "json_too_deep",
      limit: MAX_JSON_DEPTH,
    });
  }
  return body as Record<string, unknown>;
}

/** How deep a request's JSON may nest: far more than any save needs, far less than the stack `JSON.stringify` has. */
const MAX_JSON_DEPTH = 100;

/** Whether a parsed JSON value nests deeper than `max` objects and arrays. Without recursion: the input is the caller's. */
function deeperThan(value: unknown, max: number): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length > 0) {
    const [item, depth] = stack.pop()!;
    if (typeof item !== "object" || item === null) continue;
    if (depth > max) return true;
    for (const child of Array.isArray(item) ? item : Object.values(item)) {
      if (typeof child === "object" && child !== null) stack.push([child, depth + 1]);
    }
  }
  return false;
}

/**
 * The name the history shows for who made a change: one line, bounded.
 * It comes from the identity service, but is shown in a dashboard and so is
 * treated as text from outside: control characters out, length capped.
 */
function cleanActorLabel(value: unknown): string {
  const label = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, 80) : "";
  return label || "an admin key";
}

/** A field name safe to repeat back: the caller's own, short and plain. Anything else is not echoed. */
const ECHO_FIELD_RE = /^[A-Za-z0-9_]{1,32}$/;

/**
 * Refuses a field the route does not define. Ignoring it would be worse than
 * refusing: a misspelled `ifVersion` would turn a guarded write into a blind one.
 */
function onlyFields(body: Record<string, unknown>, allowed: readonly string[], extra: Record<string, unknown> = {}): void {
  for (const field of Object.keys(body)) {
    if (allowed.includes(field)) continue;
    const named = ECHO_FIELD_RE.test(field);
    const takes = allowed.length > 0 ? `this request takes only ${allowed.join(", ")}` : "this request takes no fields (send an empty body or {})";
    throw new HttpError(400, `Unknown field${named ? ` "${field}"` : ""}: ${takes}`, {
      code: "unknown_field",
      ...(named ? { field } : {}),
      allowed,
      ...extra,
    });
  }
}

/** Highest version a value can have: the stores keep it in a 32-bit integer. */
const MAX_VERSION = 2_147_483_647;

/** An `ifVersion` as given: absent, or an integer from `min` (0 for a write, 1 for a delete) up. */
function checkIfVersion(value: unknown, min: 0 | 1, extra: Record<string, unknown> = {}): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > MAX_VERSION) {
    const what = min === 0 ? "a non-negative integer (0 = only if the key does not exist)" : "an integer of at least 1";
    throw new HttpError(400, `ifVersion must be ${what}`, { code: "invalid_if_version", ...extra });
  }
  return value;
}

/** `?ifVersion=` of a delete: the version the caller read. Deleting what must not exist would mean nothing, so 0 is refused. */
function queryIfVersion(request: Request): number | undefined {
  const text = new URL(request.url).searchParams.get("ifVersion");
  if (text === null) return undefined;
  return checkIfVersion(/^[0-9]{1,10}$/.test(text) ? Number(text) : Number.NaN, 1);
}

/** Codes for refusals that did not name one, so every error a client sees carries one. Never more specific than the status. */
const FALLBACK_CODES: Record<number, string> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "no_such_route",
  405: "method_not_allowed",
  409: "conflict",
  413: "body_too_large",
  429: "rate_limited",
  501: "not_implemented",
  503: "unavailable",
};

/**
 * What a rate limit's message calls the budget it counts, by the budget name's first part (`spend`). Each is the
 * caller's own budget: naming it tells them what to slow down, and nothing about anyone else.
 */
const BUDGET_LABELS: Record<string, string> = {
  player: "requests for this player (a batch counts one per operation)",
  server: "server requests for this project (a batch counts one per operation)",
  "server-project": "server requests for this project, all its scopes together (a batch counts one per operation)",
  functions: "requests from function calls for this project",
  "function-grants": "requests from function calls for this player",
  admin: "admin-key requests for this project",
  "admin-project": "admin-key requests for this project, all its scopes together",
  support: "support view requests for this project",
  erasure: "player deletions from the dashboard for this project",
  auth: "sign-in requests from this network",
  network: "requests from this network",
  "friend-writes": "friend changes by this player",
  "friend-code-lookups": "friend code lookups by this player",
  "friend-asks": "friend requests from this player to the same player",
  "trade-writes": "trade changes by this player",
  purchases: "purchases started by this player",
  checkouts: "checkouts started in this project by all its players",
  deploy: "function deploys from GitHub for this project",
  "schedule-run-now": "schedule runs started by hand in this scope",
  "rule-test": "rule tests in this scope",
  "function-checks": "endpoint checks in this scope",
  hosting: "hosting requests for this project",
  "hosting-deploys": "hosted deploys in this scope",
  function: "calls of this function by this player",
  "hosting-egress": "refused requests from the hosting network",
  "entity-lookups": "entity lookups by this player",
};

/** A session token that resolves to no player: unknown, expired, signed out, or of another project or scope. */
const SESSION_INVALID_MESSAGE =
  "Invalid or expired player session (or one of another scope): sign the player in again with POST /api/lobby/auth";

/** A player's own session that belongs to an account deleted since: the id's next account starts with a new sign-in. */
const ACCOUNT_DELETED_MESSAGE = "This account was deleted and this session was its own: sign the player in again to start a new account";

/** The identity service did not answer whether a session is still its account's: ours, and passing. */
const IDENTITY_UNAVAILABLE_MESSAGE = "Our sign-in service could not be reached to check this player's session: send the request again in a moment";

/** An entity that is not there or not the caller's to see: one text for both (`noSuchEntity`, `EntityGoneError`). */
const NO_SUCH_ENTITY_MESSAGE = "No such entity of this type under this player, in this project and scope";

/** The sign-in and link bodies' fields (`POST /api/lobby/auth`, `POST /api/lobby/auth/links`). */
const PROVIDER_FIELD_MESSAGE = 'provider is required: the sign-in provider\'s name (1-32 characters), such as "steam" or "system-uuid"';
const CREDENTIALS_FIELD_MESSAGE = "credentials must be a JSON object: what the provider needs to prove the player, such as { \"deviceId\": ... }";

/**
 * Who answers for this deployment when something of ours fails: "purrnet" on PurrNet's own (website identity: it holds
 * the website's secret), "operator" on anyone else's. Not said is "operator": never send a self-hoster's players to us.
 */
export type SupportContact = "purrnet" | "operator";

/** Whom a caller tells about a failure of ours, as the end of a message: the one place that says it. */
export function supportLine(support: SupportContact): string {
  return support === "purrnet" ? "tell PurrNet support" : "tell the operator of this backend";
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What a failure of ours says: that it was ours, and what to do. Never what failed. */
export function internalErrorMessage(support: SupportContact): string {
  return `Something went wrong on our side, not in your request. Send it again; if it keeps failing, ${supportLine(support)}`;
}

/** The rule of `normalizeScope`, for the refusal of an X-Purr-Scope header that breaks it. */
const INVALID_SCOPE_MESSAGE =
  "Invalid X-Purr-Scope header: 1-64 letters, digits, '.', '_' or '-', starting with a letter or digit (left out, it is \"production\")";

/**
 * A method the route does not take: 405 with an `Allow` header naming the ones it does, for the caller as it stands
 * (a support grant on a player's data takes GET alone). `plainMessage` says them. Every 405 is built here.
 */
function methodNotAllowed(...allowed: string[]): HttpError {
  return new HttpError(405, "Method not allowed", {}, { allow: allowed.join(", ") });
}

/**
 * The text of a refusal that only said its status: an unknown path or a method a route does not take. Said once here
 * rather than at each of the routes. Only the request's own method is repeated back.
 */
function plainMessage(err: HttpError, request: Request): string {
  if (err.status === 405 && err.message === "Method not allowed") {
    const allowed = (err.headers.allow ?? "").split(", ").filter((method) => method !== "");
    if (allowed.length === 0) return `This route does not take ${request.method}: check the method against the route in the README's API list`;
    const list = allowed.length === 1 ? allowed[0] : `${allowed.slice(0, -1).join(", ")} and ${allowed[allowed.length - 1]}`;
    return `This route takes ${list}, not ${request.method}`;
  }
  if (err.status === 404 && err.message === "Not found" && err.extra.code === undefined) {
    return "No such route: check the path (and that it starts with /api/) against the README's API list";
  }
  return err.message;
}

function cleanDisplayName(value: unknown): string {
  // Control characters would let a name break a log line or a chat row.
  const name = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
  if (name.length === 0 || name.length > 64) {
    throw new HttpError(400, "displayName must be 1-64 characters, not counting control characters and spaces at either end", {
      code: "invalid_display_name",
      field: "displayName",
    });
  }
  return name;
}

/**
 * One write a request made for a player, and the player's newest deletion record just before and just after
 * it. What it wrote carries the request's write id (`RequestTrace.writeId`), so exactly that can be removed
 * again, whether or not the store's answer arrived.
 */
type Touch = {
  ownerId: string;
  playerId: string;
  /** Read before the store was asked; undefined for a leaderboard name (read after only, see `noted`). */
  before?: PrivacyRecord | null;
  /** Read once the store answered (or failed). */
  after: PrivacyRecord | null;
} & (
  | { kind: "data"; name: string; entityId: string }
  | { kind: "files"; name: string; entityId: string }
  | { kind: "stats"; entityId: string }
  /** Stacks of one holder's inventory (`InventoryStore.deleteWrittenBy`). */
  | { kind: "inventory"; entityId: string }
  | { kind: "leaderboardName"; name: string; sessionTag: string }
  | { kind: "tickets"; hash: string }
  /** Friend rows on either side of the player (`FriendStore.deleteWrittenBy`). */
  | { kind: "friends" }
  /** An entity's registry row: created, or renamed (the row is then this request's). */
  | { kind: "entity"; entityId: string }
  /** Deliveries of the player's events queued for rules (`EventStore.deleteWrittenBy`). */
  | { kind: "events" }
  /** A row of the project scope's import ledger naming the player (`importLedgerOwner`): `subject` and `name` in it. */
  | { kind: "imports"; subject: string; name: string }
);

/**
 * How a request stands to a player it writes for: as the player (their session), as a server (the secret key),
 * or "named": the other player of a friend write, whom the request does not act for but writes a row about. A
 * named player is fenced and judged like a server's (no session of theirs to ask about).
 */
type TraceActor = "player" | "server" | "named";

/** Which per-player gate a request waits in (`admit`): the player's own requests, or a server's for the player. */
type GateLane = "player" | "server" | "grant";

/** What one request did, for `writtenAfterDeletion`. */
/** One of a project's places for requests at once (`admitProject`), and whether the request holds it now. */
interface ProjectPlace {
  projectId: string;
  held: boolean;
}

interface RequestTrace {
  request: Request;
  /** Random per request: every row the request writes carries it (`WriteFence`), and only it removes them. */
  writeId: string;
  /** The players the request writes for (`TraceActor`). */
  subjects: {
    project: ProjectContext;
    playerId: string;
    actor: TraceActor;
    /** A call grant's account (`FunctionGrant.generation`): a write under any other generation is refused (410). */
    generation?: string;
  }[];
  /** Every write the request made for one of its subjects. */
  touched: Touch[];
  /** Whether a write for one of its subjects committed (set before `touched` is, which needs a read that may fail). */
  wrote: boolean;
  /** The players whose gate (`admit`) this request holds a place in, and how to give each back when it is answered. */
  admitted: Set<string>;
  /** The project's place this request holds (`admitProject`); not held while it waits in a player's gate. */
  projectPlace?: ProjectPlace;
  releases: (() => void)[];
  /** The request is itself a deletion: it removes what there is, so its own writes are not checked. */
  deleting: boolean;
  /**
   * The newest deletion record the request's session check read (`stillTheAccount`), per owner and player. The first
   * write for that player takes it instead of reading it again (`noted`): a database round trip less. Safe because the
   * store's own fence, in the write's atomic step, refuses a write a deletion began before, however long ago the
   * record was read; and when the log is elsewhere, the read after the write (never reused) catches it. Only before
   * the request's first write: any later one reads afresh.
   */
  deletionSeen: Map<string, PrivacyRecord | null>;
}

export function createApp(deps: AppDeps): App {
  const { identity, storage, limiter } = deps;
  const support: SupportContact = deps.support === "purrnet" ? "purrnet" : "operator";
  /** A scope's function settings that do not open or read here: ours, and nothing the caller can fix. */
  const functionSettingsUnreadable = () =>
    new HttpError(503, `Our side cannot read this scope's function settings right now; nothing was called or changed. ${capitalized(supportLine(support))}`, {
      code: "function_settings_unreadable",
    });
  const limits: Limits = { ...DEFAULT_LIMITS, ...deps.limits };
  /** Each project's file downloads this UTC month (`maxFileDownloadBytesPerProjectMonth`). */
  const fileDownloads = createFileDownloadBudget({
    store: deps.fileDownloads ?? createMemoryFileDownloadStore(),
    limit: limits.maxFileDownloadBytesPerProjectMonth,
    now: () => now(),
    refreshMs: FILE_DOWNLOAD_REFRESH_MS,
  });
  /** File bytes in flight on this instance (`maxFileTransfers...`). */
  const fileTransfers = createFileTransfers({
    perPlayer: limits.maxFileTransfersPerPlayer,
    perProjectBytes: limits.maxFileTransferBytesPerProject,
    perInstanceBytes: limits.maxFileTransferBytesPerInstance,
  });
  const policies = deps.policies ?? createMemoryPolicyStore();
  const privacy = deps.privacy ?? createMemoryPrivacyLog();
  /** Whether the stores can see the privacy log inside their own transactions (`AppDeps.privacy`). */
  const privacyInStores = deps.privacy !== undefined;
  /** The payment providers offered, checked once: a list that fails stops the start. */
  const paymentProviders = deps.payments?.providers ?? PAYMENT_PROVIDERS;
  checkProviders(paymentProviders);
  /**
   * Checkout providers whose store takes the payment on its own page and only tells us later (no `finish`: Stripe,
   * Xsolla). Their pending orders keep their place in a product's limit until the store says (`createOrder`): one paid
   * there can be heard days after the checkout (Stripe retries for three days), and a place released on our clock could
   * be taken by another checkout, leaving the paid one unable to grant. A checkout
   * finished through us (Steam, test) captures only in `finish`, after the limit is checked again, so its place lapses.
   */
  const heldProviders = paymentProviders.filter((p) => p.flow === "checkout" && !p.finish).map((p) => p.id);
  const paymentSales: PaymentSales = deps.payments?.sales ?? { closing: false, providers: null, closedProjects: [] };
  const paymentSettings = deps.payments?.settings ?? createMemoryPaymentSettingsStore();

  /** The request each store call belongs to: every write through the stores below is noted on it. */
  const traces = new AsyncLocalStorage<RequestTrace>();
  /** The player's newest account deletion record, or null when the id was never deleted (or long ago). */
  const newestDeletion = async (ownerId: string, playerId: string): Promise<PrivacyRecord | null> =>
    (await privacy.list(ownerId, { subject: privacySubject(ownerId, playerId), action: "account_deleted", limit: 1 }))[0] ?? null;
  type Written = Touch extends infer T ? (T extends Touch ? Omit<T, "ownerId" | "playerId" | "before" | "after"> : never) : never;
  /**
   * Whether a deletion is over: its finish recorded, or never recorded and nothing heard of it for the longest one takes
   * (since it began, or since it last renewed its record while still erasing: `deletionLease`).
   */
  const settled = (deletion: PrivacyRecord) =>
    deletion.finishedAt !== null ||
    Math.max(Date.parse(deletion.at), deletion.renewedAt === null ? 0 : Date.parse(deletion.renewedAt)) < now().getTime() - DELETION_SPAN_MS;
  /**
   * The bound `settled` draws at `at`, as the privacy log takes it (`beginDeletion`, `renew`): a deletion last heard of
   * at or after it is still running.
   */
  const runningSince = (at: Date) => new Date(at.getTime() - DELETION_SPAN_MS).toISOString();
  /**
   * Whether a player's session still resolves to the player since `deletion` (cached per session and deletion,
   * at most `MAX_SESSION_CHECKS`): a session that does is a live account's, one that does not is the deleted
   * one's. A session that cannot be checked now is "unknown" and nothing is remembered about it.
   */
  const sessionChecks = new Map<string, boolean>();
  async function liveSince(request: Request, playerId: string, deletion: PrivacyRecord): Promise<boolean | "unknown"> {
    const token = presented.get(request)?.sessionToken;
    if (!token) return false;
    const key = `${playerId}\n${deletion.id}\n${sessionTag(token)}`;
    const known = sessionChecks.get(key);
    if (known !== undefined) return known;
    const status = await sessionStatus(request, playerId);
    if (status === "unknown") return status;
    const live = status === "live";
    if (sessionChecks.size >= MAX_SESSION_CHECKS) sessionChecks.delete(sessionChecks.keys().next().value as string);
    sessionChecks.set(key, live);
    return live;
  }
  /**
   * Runs one store write. When the current request acts for this player, it first reads the player's newest
   * deletion record: while a deletion of the id is running the write is refused (409, nothing written), and a
   * player whose session no longer resolves since the last deletion is refused too (410). Otherwise the write
   * carries the generation (that record's id, or '' for an id never deleted) and the request's write id
   * (`WriteFence`), and is noted with the record read again after it. A leaderboard name (`before` false) is
   * written only when it changed, so on most requests nothing is read; it is judged after (`writtenAfterDeletion`)
   * and carries no generation (a name builds on nothing). Writes for no one's account (an admin's publisher
   * data, the deletion's own sweep) just run, unfenced.
   *
   * A named player (the other player of a friend change) is never refused: whether their account is going is not
   * the caller's to learn. While a deletion of their id runs, `closed` runs instead, which writes nothing on their
   * side (`FriendFences.otherGone`), so the caller gets the answer any id would give.
   */
  /**
   * A read that runs once a write has committed. Failing it would answer 5xx for work that was done, and a client
   * that sends a 5xx again pays twice (a grant, a sum: seen on production by `npm run stress`, 2026-11-27). A busy
   * pool is the failure that passes, so it is waited out a few times before giving up.
   */
  async function afterWrite<T>(read: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await read();
      } catch (err) {
        if (!(err instanceof DatabaseBusyError) || attempt >= AFTER_WRITE_ATTEMPTS) throw err;
      }
    }
  }

  /**
   * A deletion that lapsed without its finish recorded (`settled`, no `finishedAt`) is closed before anything of the id
   * is written: a step of it that stalled past its lease then finds its record finished in its own atomic step and
   * erases nothing (`DeletionFence`), so it never removes what the write leaves. Every write of a player's anything
   * calls it first: `noted`, and `keepCallLog` for a hosted call's log. A log that cannot record it writes nothing
   * (503 `not_recorded`; a busy pool as itself). The finish is recorded only while the record is still lapsed, in one
   * step with the deletion's renewals (`PrivacyLog.closeLapsed`): a deletion that renewed after it was read as lapsed
   * runs on, never stopped as `deletion_interrupted`, and false says so (the write waits, as for any running deletion).
   */
  async function closeLapsedDeletion(ownerId: string, seen: PrivacyRecord): Promise<boolean> {
    if (seen.finishedAt !== null) return true;
    try {
      const at = now();
      return await privacy.closeLapsed(ownerId, seen.id, at.toISOString(), runningSince(at));
    } catch (err) {
      if (err instanceof DatabaseBusyError) throw err;
      console.error("[backend] closing a lapsed account deletion failed:", err instanceof Error ? err.message : err);
      throw new HttpError(503, "The record of this player id's last deletion could not be closed, so nothing was written: send it again", {
        code: "not_recorded",
      }, { "retry-after": "1" });
    }
  }

  async function noted<T>(
    ownerId: string,
    playerId: string,
    write: (fence: WriteFence) => Promise<T>,
    describe: (result: T | undefined) => Written[],
    closed?: () => Promise<T>
  ): Promise<T> {
    const trace = traces.getStore();
    const subject = trace && !trace.deleting ? trace.subjects.find((s) => s.project.ownerId === ownerId && s.playerId === playerId) : undefined;
    if (!trace || !subject) return write({});
    if (subject.actor === "named" && !closed) throw new Error("a named player's write needs what to do while their account goes");
    const beingDeleted = () =>
      new HttpError(409, "This player's account is being deleted right now; nothing was written", { code: "account_being_deleted" }, { "retry-after": "1" });
    // The player's own request, before its first write: the session check's read (`RequestTrace.deletionSeen`).
    // Everything else, and every later write, reads afresh. The read after the write below is never reused.
    const seenKey = `${ownerId}\n${playerId}`;
    const reuse = subject.actor === "player" && !trace.wrote && trace.deletionSeen.has(seenKey);
    const seen = reuse ? trace.deletionSeen.get(seenKey)! : await newestDeletion(ownerId, playerId);
    trace.deletionSeen.delete(seenKey);
    if (seen !== null && !settled(seen)) {
      if (closed) return closed();
      throw beingDeleted();
    }
    if (seen !== null && !(await closeLapsedDeletion(ownerId, seen))) {
      if (closed) return closed();
      throw beingDeleted();
    }
    // A call grant acts for the account it was minted for, and for no later account of the same id.
    if (subject.generation !== undefined && subject.generation !== (seen?.id ?? "")) {
      throw new HttpError(410, "The account this call grant was made for was deleted; nothing was written", { code: "account_deleted" });
    }
    if (seen !== null && subject.actor === "player") {
      const live = await liveSince(trace.request, playerId, seen);
      // Ours, not the caller's: nothing is written and the request may be sent again.
      if (live === "unknown") throw new HttpError(503, IDENTITY_UNAVAILABLE_MESSAGE + "; nothing was written", { code: "identity_unavailable" });
      if (!live) throw new HttpError(410, `${ACCOUNT_DELETED_MESSAGE}; nothing was written`, { code: "account_deleted" });
    }
    // The store checks the generation again in its own atomic step when it shares the log's database.
    const fence: WriteFence = { generation: seen?.id ?? "", writeId: trace.writeId, ...(privacyInStores ? { subject: privacySubject(ownerId, playerId) } : {}) };
    let result: T | undefined;
    let refused = false;
    try {
      result = await write(fence);
      return result;
    } catch (err) {
      // A deletion began after this write was decided: nothing was written, so nothing is noted either.
      if (!(err instanceof FencedError)) throw err;
      refused = true;
      if (closed) {
        // The store checks both players' fences: a named player's deletion record that moved means theirs refused it,
        // and the change runs again with their side closed. Otherwise it was the caller's own, theirs to answer.
        const now = await newestDeletion(ownerId, playerId);
        if ((now?.id ?? null) !== (seen?.id ?? null)) return await closed();
        throw err;
      }
      throw beingDeleted();
    } finally {
      const wrote = refused ? [] : describe(result);
      if (wrote.length > 0) {
        // Before the check below, which may fail: the write happened either way.
        trace.wrote = true;
        const after = await afterWrite(() => newestDeletion(ownerId, playerId));
        for (const w of wrote) trace.touched.push({ ownerId, playerId, before: seen, after, ...w } as Touch);
      }
    }
  }
  // The app's only way to the stores' writes for a player: each is noted on its request, so a request found late
  // (`writtenAfterDeletion`) removes exactly what it wrote, and a route added later is covered too.
  /**
   * Every write to an entity other than the player's own must find the entity registered, in the store's own
   * atomic step (`WriteFence.registered`): set here, on the app's only way to those writes, so no route can
   * write under an entity that was deleted (or never was), whatever it checked before.
   */
  const inRegistry = (entityId: string): WriteFence => (entityId === PLAYER_ENTITY ? {} : { registered: true });
  /**
   * Every value written through the app counts toward its project's bound (`ProjectDataLimits`), checked by the store
   * in the write's own step: set here, on the app's only way to those writes, so every route (player, server, call
   * grant, entity, project and publisher data) is held to it, whatever it checked before.
   */
  const projectDataBound: ProjectDataLimits = { maxBytes: limits.maxDataBytesPerProject, maxScopes: limits.maxDataScopesPerProject };
  /** The bound with an import apply's credit for its staged bundle (`ProjectDataLimits.credit`); the bounds never move. */
  const boundWith = (credit: number | undefined): ProjectDataLimits => (credit && credit > 0 ? { ...projectDataBound, credit } : projectDataBound);
  /** The level each project's stored data was last logged at (80, 100), once per instance until it falls below 80%. */
  const projectDataLogged = new Map<string, number>();
  function noteProjectData(ownerId: string, bytes: number | undefined): void {
    if (bytes === undefined) return;
    const project = dataProjectOf(ownerId);
    const level = bytes >= projectDataBound.maxBytes ? 100 : bytes >= projectDataBound.maxBytes * 0.8 ? 80 : 0;
    const logged = projectDataLogged.get(project) ?? 0;
    if (level === 0) {
      projectDataLogged.delete(project);
      return;
    }
    if (level <= logged) return;
    projectDataLogged.set(project, level);
    // For the operators' alerts: the project and its numbers, nothing of what it stored.
    console.warn(`[backend] project data: ${project} holds ${bytes} of its ${projectDataBound.maxBytes} bytes (${level}%)`);
    // The website posts the alert. Never awaited: a write never waits on it. One it did not take is sent again by the
    // project's next write at this level.
    const notices = deps.opsNotices;
    if (notices) {
      void notices
        .send({ kind: "project_data", projectId: project, bytes, maxBytes: projectDataBound.maxBytes, level })
        .then((taken) => {
          if (!taken && projectDataLogged.get(project) === level) projectDataLogged.set(project, level === 100 ? 80 : 0);
        });
    }
  }
  function projectDataRefused(err: unknown, ownerId: string): never {
    if (!(err instanceof ProjectDataLimitError)) throw err;
    const raise = support === "purrnet" ? "write to hi@purrnet.dev if your game needs more" : "ask the operator of this backend if your game needs more";
    if (err.reason === "project_data_full") {
      noteProjectData(ownerId, err.limit);
      throw new HttpError(
        403,
        `This game's stored data (every player's values, entities' and project data, all scopes together) is at its cap of ${err.limit} bytes; nothing was saved. Delete values it no longer needs to make room, or ${raise}`,
        { code: "project_data_full", limit: err.limit }
      );
    }
    throw new HttpError(
      403,
      `This game already keeps data in ${err.limit} scopes, its most; nothing was saved in this one. Use one of those scopes (X-Purr-Scope), delete the data of one it no longer uses, or ${raise}`,
      { code: "project_scope_limit", limit: err.limit }
    );
  }
  const data: PlayerDataStore = {
    ...deps.data,
    set: async (...args) => {
      const [ownerId, playerId, key, value, options, entityId = PLAYER_ENTITY] = args;
      const result = await noted(
        ownerId,
        playerId,
        (fence) =>
          deps.data
            .set(ownerId, playerId, key, value, { ...options, ...fence, ...inRegistry(entityId), project: boundWith(options.project?.credit) }, entityId)
            .catch((err) => projectDataRefused(err, ownerId)),
        (result): Written[] => (result === undefined || result.ok ? [{ kind: "data", name: key, entityId }] : [])
      );
      if (result.ok) noteProjectData(ownerId, result.projectBytes);
      return result;
    },
    apply: async (...args) => {
      const [ownerId, playerId, operations, options, entityId = PLAYER_ENTITY] = args;
      const result = await noted(
        ownerId,
        playerId,
        (fence) =>
          deps.data
            .apply(ownerId, playerId, operations, { ...options, ...fence, ...inRegistry(entityId), project: boundWith(options.project?.credit) }, entityId)
            .catch((err) => projectDataRefused(err, ownerId)),
        (result): Written[] =>
          result === undefined || result.ok ? operations.flatMap((o): Written[] => (o.op === "set" ? [{ kind: "data", name: o.key, entityId }] : [])) : []
      );
      if (result.ok) noteProjectData(ownerId, result.projectBytes);
      return result;
    },
    // A delete is a write: refused while the id's deletion runs, and fenced in the store so a late one never removes
    // the next account's value. It leaves nothing to remove later. With `ifWriteId` it is `removeLate`'s own undo.
    // A deletion's own erasing step (`deletion`, `DeletionFence`) runs while writes of the id are refused, so `noted`
    // lets it through; the store checks in its step that the deletion still holds the id.
    delete: (ownerId, playerId, key, entityId = PLAYER_ENTITY, ifWriteId, fence, deletion) =>
      ifWriteId !== undefined
        ? deps.data.delete(ownerId, playerId, key, entityId, ifWriteId, fence, deletion)
        : noted(ownerId, playerId, (noted) => deps.data.delete(ownerId, playerId, key, entityId, undefined, { ...fence, ...noted }, deletion), () => []),
  };
  const files: PlayerFileIndex = {
    ...deps.files,
    put: (...args) => {
      const [ownerId, playerId, entry, limits, entityId = PLAYER_ENTITY] = args;
      return noted(ownerId, playerId, (fence) => deps.files.put(ownerId, playerId, { ...entry, ...fence, ...inRegistry(entityId) }, limits, entityId), (result): Written[] =>
        result === undefined || result.ok ? [{ kind: "files", name: entry.name, entityId }] : []
      );
    },
    // As `data.delete`.
    delete: (ownerId, playerId, name, entityId = PLAYER_ENTITY, ifWriteId, fence, deletion) =>
      ifWriteId !== undefined
        ? deps.files.delete(ownerId, playerId, name, entityId, ifWriteId, fence, deletion)
        : noted(ownerId, playerId, (noted) => deps.files.delete(ownerId, playerId, name, entityId, undefined, { ...fence, ...noted }, deletion), () => []),
    // An upload's reservation (a due time) is admitted like a write: refused while the id's deletion runs, and fenced in
    // the store under the generation the request checked, so a deletion that ran whole before it is never missed
    //. Giving one up (due now) is never refused: it only hastens a removal.
    queueObject: (ownerId, playerId, object, dueAt, fence) =>
      dueAt === null
        ? deps.files.queueObject(ownerId, playerId, object, dueAt, fence)
        : noted(ownerId, playerId, (noted) => deps.files.queueObject(ownerId, playerId, object, dueAt, { ...fence, ...noted }), () => []),
  };
  /**
   * The registry of entities, its writes noted like every other: a create or a rename is refused while the
   * player's account is being deleted, carries the request's write id, and is removed again when it turns out
   * late (`removeLate`). Null when the app was given none (`AppDeps.entities`).
   */
  const entityStore = deps.entities ?? null;
  const entities: EntityStore | null = entityStore && {
    ...entityStore,
    create: (ownerId, playerId, entity, options) =>
      noted(ownerId, playerId, (fence) => entityStore.create(ownerId, playerId, entity, { ...options, ...fence }), (result): Written[] =>
        result === undefined || result.ok ? [{ kind: "entity", entityId: entity.entityId }] : []
      ),
    rename: (ownerId, playerId, entityId, name, _fence, naming) =>
      noted(ownerId, playerId, (fence) => entityStore.rename(ownerId, playerId, entityId, name, fence, naming), (renamed): Written[] =>
        renamed === false ? [] : [{ kind: "entity", entityId }]
      ),
  };
  /** The registry, for a route that needs one: a deployment without it has no entities to serve, and says so. */
  function registryOf(): EntityStore {
    if (!entities) throw new HttpError(503, "Entities are not available on this deployment", { code: "entities_unavailable" });
    return entities;
  }
  // A stat a server creates is recorded in the history by the stats store, in the same step as the write, so the
  // two must share a database (or, in memory, the log). Given one without the other, they could not.
  if (deps.stats && !deps.configLog) throw new Error("a stats store needs the configuration history it records into (deps.configLog)");
  const configLog = deps.configLog ?? createMemoryConfigLog();
  if (!deps.stats && !("appendNow" in configLog)) {
    throw new Error("a configuration history store needs the stats store that records into it (deps.stats)");
  }
  // Not wrapped in `noted`: a ban is about the id, not one account of it, and binds the next account too (BanStore).
  const bans = deps.bans ?? createMemoryBanStore();
  /**
   * What hosted calls logged. Not wrapped in `noted`: a log is the call's, not the request's (a schedule's or a rule's
   * call has no request), so `keepCallLog` fences it itself, by the call's grant's account, with the call id as its
   * write id, and removes it again when it turns out late. `deletePlayer` and `exportPlayer` cover it.
   */
  const functionLogs = deps.functions?.logs ?? createMemoryFunctionLogStore();
  const ticketStore = deps.tickets ?? createMemoryTicketStore();
  const tickets: TicketStore = {
    ...ticketStore,
    issue: (ownerId, playerId, hash, options) =>
      noted(
        ownerId,
        playerId,
        (fence) => ticketStore.issue(ownerId, playerId, hash, { ...options, ...fence }),
        (issued) => (issued === false ? [] : [{ kind: "tickets", hash }])
      ),
  };
  const friendStore = deps.friends ?? createMemoryFriendStore();
  /**
   * A friend change (a write or a removal) is a change for both players: the one the request acts for, and the
   * other, whose side it may change and whose id the player's row names. So it is noted, and fenced, twice: neither
   * account's deletion is ever written past, and a late request removes what it left. The other player is added to
   * the request's subjects here, from the acting player's own entry, so no route can forget it. While the other's
   * account is being deleted, the change runs with their side closed (`noted`): about the id alone.
   */
  function changeForBoth<T>(
    ownerId: string,
    playerId: string,
    otherId: string,
    run: (fences: FriendFences) => Promise<T>,
    wrote: (result: T | undefined) => Written[]
  ): Promise<T> {
    const trace = traces.getStore();
    const acting = trace?.subjects.find((s) => s.project.ownerId === ownerId && s.playerId === playerId);
    if (trace && acting && !trace.subjects.some((s) => s.project.ownerId === ownerId && s.playerId === otherId)) {
      trace.subjects.push({ project: acting.project, playerId: otherId, actor: "named" });
    }
    return noted(
      ownerId,
      playerId,
      (mine) =>
        noted(
          ownerId,
          otherId,
          (theirs) => run({ ...mine, other: theirs }),
          wrote,
          () => run({ ...mine, other: {}, otherGone: true })
        ),
      wrote
    );
  }
  const friends: FriendStore = {
    ...friendStore,
    write: (ownerId, playerId, otherId, change, options) =>
      changeForBoth(ownerId, playerId, otherId, (fences) => friendStore.write(ownerId, playerId, otherId, change, { ...options, ...fences }), (result) =>
        result === undefined || result.ok ? [{ kind: "friends" }] : []
      ),
    remove: (ownerId, playerId, otherId, what, options) =>
      changeForBoth(ownerId, playerId, otherId, (fences) => friendStore.remove(ownerId, playerId, otherId, what, { ...options, ...fences }), (removed) =>
        removed === false ? [] : [{ kind: "friends" }]
      ),
    // A friend code is the player's alone: fenced once, and a late one is removed by `deleteWrittenBy` like a row.
    setCode: (ownerId, playerId, code, options) =>
      noted(ownerId, playerId, (fence) => friendStore.setCode(ownerId, playerId, code, { ...options, ...fence }), (set) =>
        set === false ? [] : [{ kind: "friends" }]
      ),
    // The same for a first code; it wrote only when it answers the code it was given (otherwise one held already).
    claimCode: (ownerId, playerId, code, options) =>
      noted(ownerId, playerId, (fence) => friendStore.claimCode(ownerId, playerId, code, { ...options, ...fence }), (held) =>
        held === code ? [{ kind: "friends" }] : []
      ),
  };
  // In memory, the stats share their one step with a registry that is in memory too (`WriteFence.registered`).
  const memoryRegistry = deps.entities && "peek" in deps.entities ? (deps.entities as MemoryEntityStore) : undefined;
  const stats = deps.stats ?? createMemoryStatsStore(configLog as MemoryConfigLog, memoryRegistry);
  const statsStore: StatsStore = {
    ...stats,
    apply: (...args) => {
      const [ownerId, playerId, writes, options, entityId = PLAYER_ENTITY] = args;
      return noted(ownerId, playerId, (fence) => stats.apply(ownerId, playerId, writes, { ...options, ...fence, ...inRegistry(entityId) }, entityId), (result): Written[] =>
        result === undefined || result.ok ? [{ kind: "stats", entityId }] : []
      );
    },
    // Every stats or leaderboard request of a player stores their name, and nearly always it is unchanged and
    // nothing is written: then nothing is read either. Only a changed name reads the deletion record, after.
    setDisplayName: async (...args) => {
      const [ownerId, playerId, name, tag] = args;
      // The name every stats and leaderboard request brings is nearly always the stored one, from the same
      // session: then nothing is written, read or fenced (one query, as storing it would have been).
      if (await stats.hasDisplayName(ownerId, playerId, name, tag)) return false;
      return noted(ownerId, playerId, (fence) => stats.setDisplayName(ownerId, playerId, name, tag, fence), (changed) =>
        changed === false ? [] : [{ kind: "leaderboardName", name, sessionTag: tag }]
      );
    },
  };
  // In memory, inventories share their one step with the memory registry too (`WriteFence.registered`), and trades
  // with the memory friend store (blocks are read, and kept blocks brought back, in the trade's own step).
  const memoryFriends = "view" in friendStore ? (friendStore as MemoryFriendStore) : undefined;
  const inventoryBase = deps.inventory ?? createMemoryInventoryStore(memoryRegistry, memoryFriends);
  /**
   * A trade reads both players' friend rows in its own atomic step, so the inventory store must share its database
   * with the friend store (as `main.ts` wires them). Given one without the other, they cannot: trades are refused
   * (503) rather than made without seeing blocks.
   */
  const tradesAvailable = deps.inventory !== undefined ? deps.friends !== undefined : memoryFriends !== undefined;
  /** What a trade wrote: stacks, history and daily counts of the player's own inventory, and offers naming them. */
  const tradeWrote = (result: { ok: boolean } | undefined): Written[] => (result === undefined || result.ok ? [{ kind: "inventory", entityId: PLAYER_ENTITY }] : []);
  const inventory: InventoryStore = {
    ...inventoryBase,
    // Part of an order the player's write made: refused while their account is being deleted, and of that order's
    // generation only. It writes no row of its own, so a late one leaves nothing to remove: it goes with the order.
    setFulfillment: (ownerId, playerId, id, fulfillment, fence) =>
      noted(ownerId, playerId, (noted) => inventoryBase.setFulfillment(ownerId, playerId, id, fulfillment, { ...fence, ...noted }), () => []),
    apply: (...args) => {
      const [ownerId, playerId, operations, options, entityId = PLAYER_ENTITY] = args;
      return noted(
        ownerId,
        playerId,
        (fence) => inventoryBase.apply(ownerId, playerId, operations, { ...options, ...fence, ...inRegistry(entityId) }, entityId),
        // A paid rename wrote the entity's row too: a late one goes like a late rename (`removeLate`).
        (result): Written[] =>
          result === undefined || result.ok
            ? [{ kind: "inventory", entityId }, ...(options.rename ? [{ kind: "entity" as const, entityId: options.rename.entityId }] : [])]
            : []
      );
    },
    // A payment order is the player's own: fenced and noted like their inventory, and removed with it (`deleteWrittenBy`).
    createOrder: (ownerId, playerId, order, options) =>
      noted(ownerId, playerId, (fence) => inventoryBase.createOrder(ownerId, playerId, order, { ...options, ...fence }), (result): Written[] =>
        result === undefined || result.ok ? [{ kind: "inventory", entityId: PLAYER_ENTITY }] : []
      ),
    recordPayment: (ownerId, playerId, id, payment, options) =>
      noted(ownerId, playerId, (fence) => inventoryBase.recordPayment(ownerId, playerId, id, payment, { ...options, ...fence }), (result): Written[] =>
        result === undefined || result.ok ? [{ kind: "inventory", entityId: PLAYER_ENTITY }] : []
      ),
    updateOrder: (ownerId, playerId, id, change, options) =>
      noted(ownerId, playerId, (fence) => inventoryBase.updateOrder(ownerId, playerId, id, change, { ...options, ...fence }), (result): Written[] =>
        result === null ? [] : [{ kind: "inventory", entityId: PLAYER_ENTITY }]
      ),
    // Writes no row, so a late one leaves nothing to remove.
    dropOrder: (ownerId, playerId, id, fence) =>
      noted(ownerId, playerId, (noted) => inventoryBase.dropOrder(ownerId, playerId, id, { ...fence, ...noted }), () => []),
    // An offer is the sender's write: it names the receiver's id as a friend request does, and writes nothing of theirs.
    offerTrade: (ownerId, offer, options) =>
      noted(ownerId, offer.from, (fence) => inventoryBase.offerTrade(ownerId, offer, { ...options, ...fence }), tradeWrote),
    /**
     * A trade writes both players' inventories: it is noted, and fenced, for both, as a friend change is
     * (`changeForBoth`): the receiver's fence spread in, the sender's as `other`. While the sender's account is being
     * deleted, nothing moves and the answer is the one its deletion leaves (the offer is gone): whether that account
     * is going is not the receiver's to learn. A server's approve acts for both players (the route notes them).
     */
    settleTrade: async (ownerId, id, options) => {
      const found = await inventoryBase.findTrade(ownerId, id);
      if (!found || (options.as !== null && found.to !== options.as)) return { ok: false, reason: "not_found" };
      const gone: TradeSettleResult = { ok: false, reason: "not_found" };
      return changeForBoth(
        ownerId,
        found.to,
        found.from,
        ({ other, otherGone, ...mine }) => (otherGone ? Promise.resolve(gone) : inventoryBase.settleTrade(ownerId, id, { ...options, ...mine, other })),
        tradeWrote
      );
    },
    // Ending an offer changes only it: noted for the player who ends it (a server's reject: for the sender).
    endTrade: async (ownerId, id, options) => {
      let by = options.as;
      if (by === null) {
        const found = await inventoryBase.findTrade(ownerId, id);
        if (!found) return { ok: false, reason: "not_found" };
        by = found.from;
      }
      return noted(ownerId, by, (fence) => inventoryBase.endTrade(ownerId, id, { ...options, ...fence }), tradeWrote);
    },
  };
  /** Who made each admin call, for the configuration history (from `resolve`, never from the request). */
  const actors = new WeakMap<Request, AdminActor | null>();

  /**
   * The history's record of a change: who `resolve` named behind an admin call, or "server_key" for the one
   * change a secret key makes (a stat created by writing it), or "purrnet" for the backend's own (an automatic
   * rollback after a deploy, or the live check finding a version in use broken). Names only, never a value or a key.
   */
  function configRecord(
    project: ProjectContext,
    change: { area: ConfigArea; action: ConfigAction; key: string | null },
    by: AdminActor | null | "server_key" | "purrnet"
  ): Omit<ConfigRecord, "id"> {
    return {
      ...change,
      projectId: project.projectId,
      actorKind:
        by === "server_key" || by === "purrnet"
          ? by
          : by?.kind === "dashboard" || by?.kind === "mcp" || by?.kind === "github_actions" || by?.kind === "editor"
            ? by.kind
            : "admin_key",
      actorLabel: by === "server_key" ? SERVER_KEY_LABEL : by === "purrnet" ? PURRNET_LABEL : cleanActorLabel(by?.label),
      at: now().toISOString(),
    };
  }

  /**
   * An admin's configuration change, recorded after it was made. The change is not
   * undone when the record cannot be written (it already reached the games);
   * the caller is told with a 503 so the gap is never silent. (A stat a server creates
   * is recorded in the same step as the write instead: see `playerStats`.)
   */
  async function recordChange(
    request: Request,
    project: ProjectContext,
    ownerId: string,
    change: { area: ConfigArea; action: ConfigAction; key: string | null }
  ): Promise<void> {
    try {
      await configLog.append(ownerId, configRecord(project, change, actors.get(request) ?? null), MAX_CONFIG_RECORDS);
    } catch (err) {
      console.error("[backend] configuration history write failed:", err instanceof Error ? err.message : err);
      throw new HttpError(
        503,
        "The change was made and is live, but our side could not add it to the configuration history; it need not be sent again",
        { code: "not_recorded" }
      );
    }
  }
  const privacyKey = deps.privacyKey ?? "purr-backend-privacy-log:tests";

  /**
   * How the privacy log names a player: a keyed hash of the owner and player
   * id. Whoever already knows a player's id (the studio, answering that
   * player) can find their records; the log alone cannot be turned back into
   * ids, not even by guessing them, without the key.
   */
  function privacySubject(ownerId: string, playerId: string): string {
    return createHmac("sha256", privacyKey).update(`${ownerId}\n${playerId}`).digest("hex");
  }

  /**
   * Which session stored a leaderboard name: a keyed hash of the session token (never the token, which is a
   * secret), so a new account under the same player id storing the very same name is told apart from the old
   * one (`removeLate`). Its own prefix keeps it apart from every `privacySubject`.
   */
  function sessionTag(sessionToken: string): string {
    return createHmac("sha256", privacyKey).update(`leaderboard-name-session\n${sessionToken}`).digest("hex").slice(0, 32);
  }

  /**
   * How a ban names its player (`BanStore`): a keyed hash of the owner and player id, so the store alone cannot be
   * turned back into ids, not even by guessing them, without the key. Its own prefix keeps it apart from every
   * `privacySubject` and `sessionTag`: the ban rows cannot be joined to the privacy log by their hashes.
   */
  function banSubject(ownerId: string, playerId: string): string {
    return createHmac("sha256", privacyKey).update(`player-ban\n${ownerId}\n${playerId}`).digest("hex");
  }

  /** The player's ban in force now, or null. An ended ban is no ban. */
  function banOf(ownerId: string, playerId: string): Promise<{ expiresAt: string | null } | null> {
    return bans.get(ownerId, banSubject(ownerId, playerId), now().toISOString());
  }

  function playerBanned(ban: { expiresAt: string | null }): HttpError {
    const until = ban.expiresAt === null ? "for good" : `until ${ban.expiresAt}`;
    return new HttpError(403, `This player is banned from the game ${until}`, { code: "player_banned", expiresAt: ban.expiresAt });
  }

  /** A record the request depends on. Failing to write it fails the request, retryably, before anything else changes. */
  async function record(
    ownerId: string,
    entry: Omit<PrivacyRecord, "id" | "finishedAt" | "renewedAt">,
    work?: () => Promise<unknown>
  ): Promise<PrivacyRecord>;
  /** An account deletion: recorded only when no other deletion of the subject runs (`beginDeletion`), else null. */
  async function record(
    ownerId: string,
    entry: Omit<PrivacyRecord, "id" | "finishedAt" | "renewedAt"> & { action: "account_deleted" },
    work: () => Promise<unknown>,
    runningSince: string
  ): Promise<PrivacyRecord | null>;
  async function record(
    ownerId: string,
    entry: Omit<PrivacyRecord, "id" | "finishedAt" | "renewedAt">,
    work: () => Promise<unknown> = async () => {},
    runningSince?: string
  ): Promise<PrivacyRecord | null> {
    try {
      await work();
      if (runningSince !== undefined) {
        const { action: _, ...deletion } = entry;
        return await privacy.beginDeletion(ownerId, deletion, runningSince);
      }
      return await privacy.append(ownerId, entry);
    } catch (err) {
      console.error("[backend] privacy log write failed:", err instanceof Error ? err.message : err);
      throw new HttpError(
        503,
        "Our side could not write the privacy log record this request needs before it runs: send it again in 2 s",
        { code: "not_recorded" },
        { "retry-after": "2" }
      );
    }
  }
  const policyCache = new Map<string, { until: number; policy: AccessPolicy; isDefault: boolean }>();
  /**
   * What each request presented, for the two operations that hand it back to the identity service: deleting an
   * account, and asking again whether a session still works (`writtenAfterDeletion`).
   */
  const presented = new WeakMap<Request, ResolveRequest>();
  /**
   * The project each request is counted for (`deps.usage`): the one the identity service resolved its key to, or the
   * one a payment webhook's id names. A request that never got that far (no key, a refused key) is nobody's.
   */
  const meteredProject = new WeakMap<Request, string>();
  /** Notes that the current request acts for the player, so what it writes of them is checked once it is done. */
  function actsFor(project: ProjectContext, playerId: string, actor: "player" | "server", generation?: string): void {
    traces.getStore()?.subjects.push({ project, playerId, actor, ...(generation !== undefined ? { generation } : {}) });
  }

  async function policyOf(ownerId: string): Promise<{ policy: AccessPolicy; isDefault: boolean }> {
    const at = Date.now();
    const cached = policyCache.get(ownerId);
    if (cached && cached.until > at) return cached;

    const stored = await policies.get(ownerId);
    let entry: { policy: AccessPolicy; isDefault: boolean };
    if (stored === null) {
      entry = { policy: DEFAULT_POLICY, isDefault: true };
    } else {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(stored);
      } catch {
        // Handled below: unreadable is invalid.
      }
      const checked = validatePolicy(parsed);
      if (!checked.ok) console.error(`[backend] the stored access policy of ${ownerId} is invalid; players are locked out until it is replaced`);
      entry = { policy: checked.ok ? checked.policy : LOCKED_POLICY, isDefault: false };
    }
    if (policyCache.size >= POLICY_CACHE_MAX) policyCache.clear();
    policyCache.set(ownerId, { until: at + POLICY_CACHE_MS, ...entry });
    return entry;
  }

  /** What the actor may do with one name. A server may do everything. */
  async function accessTo(subject: Subject, kind: "data" | "files", name: string): Promise<PlayerAccess> {
    if (subject.actor === "server") return "write";
    // Support sees every name, hidden ones included (a ban is what a player writes in about), and changes none.
    if (subject.actor === "support") return "read";
    // A visitor is a player too: whatever the policy closes to players is closed to them, and nothing is writable.
    const access = playerAccess((await policyOf(subject.project.ownerId)).policy[kind], name);
    return subject.actor === "visitor" && access === "write" ? "read" : access;
  }

  /**
   * Whether the subject may see one stored value or file. The policy has the last word: a name hidden from
   * players is nobody else's to read, whatever its visibility. A visitor sees only what its writer made public.
   */
  function readable(subject: Subject, access: PlayerAccess, visibility: Visibility): boolean {
    if (access === "none") return false;
    return subject.actor !== "visitor" || visibility === "public";
  }

  function serverOnly(what: string): HttpError {
    return new HttpError(403, `Only the game's server, with the project's secret key, can change this ${what}`, { code: "server_only" });
  }
  const now = deps.now ?? (() => new Date());

  /** The last answer of `deps.ready`, and when it was asked. One question at a time: callers meanwhile share it. */
  let readiness: { at: number; answer: Promise<boolean> } | null = null;
  function isReady(): Promise<boolean> {
    const check = deps.ready;
    if (!check) return Promise.resolve(true);
    const at = now().getTime();
    if (readiness && at - readiness.at < READY_CHECK_MS) return readiness.answer;
    const answer = check().then(
      () => true,
      (err: unknown) => {
        // The reason may name a host; the log gets the kind of error only.
        console.warn("[backend] not ready:", err instanceof Error ? err.name : "error");
        return false;
      }
    );
    readiness = { at, answer };
    return answer;
  }

  async function spend(subject: string, limit: number, cost = 1, windowMs = MINUTE): Promise<void> {
    await charge(subject, limit, cost, windowMs);
    // Every unit of a scope's server budget is one of its project's too: a scope is any name the key sends, so the
    // per-scope budget alone multiplies without bound.
    if (subject.startsWith("server:")) {
      await charge(`server-project:${fileProjectOf(subject.slice("server:".length))}`, limits.serverPerProjectPerMinute, cost, windowMs);
    }
    // The admin key's too: it writes publisher data under any scope name it sends.
    if (subject.startsWith("admin:")) {
      await charge(`admin-project:${fileProjectOf(subject.slice("admin:".length))}`, limits.adminPerProjectPerMinute, cost, windowMs);
    }
  }

  async function charge(subject: string, limit: number, cost: number, windowMs: number): Promise<void> {
    const decision = await limiter.check(subject, limit, windowMs, cost);
    if (decision.limited) {
      const what = BUDGET_LABELS[subject.slice(0, subject.indexOf(":"))] ?? "requests";
      const per = windowMs === HOUR ? "an hour" : windowMs === MINUTE ? "a minute" : `per ${Math.round(windowMs / 1000)} s`;
      throw new HttpError(
        429,
        `Too many ${what}: the limit is ${limit} ${per}. Send it again in ${decision.retryAfterSeconds} s`,
        { code: "rate_limited", retry_after_seconds: decision.retryAfterSeconds },
        { "retry-after": String(decision.retryAfterSeconds) }
      );
    }
  }

  /**
   * How many requests for one player run at once on this instance, per lane: the player's own (`player`), and a game
   * server's for them (`server`, a lane of its own, so a player holding both of their places with two slow uploads
   * cannot keep the server from banning, correcting or deleting them).
   * A burst of one player's writes waits on that player's rows while each holds a database connection: found by
   * `npm run stress` on production (2026-11-27), where 110 writes at once held the whole pool and every other
   * player's request timed out waiting for one. Past `limits.concurrentRequestsPerPlayer` a request waits here, holding nothing;
   * past the queue, or after waiting `MAX_GATE_WAIT_MS`, it is refused with a retry-safe 429 (as PlayFab's
   * ConcurrentEditError). The rate limit bounds how many a minute; this bounds how many at once, which is what
   * holds connections. Per instance, as each instance's pool is its own. Bounded memory: a gate lives only while
   * a request for its player does.
   */
  const MAX_ACTIVE_PER_PLAYER = limits.concurrentRequestsPerPlayer;
  const MAX_WAITING_PER_PLAYER = 32;
  const MAX_GATE_WAIT_MS = 10_000;
  const gates = new Map<string, { active: number; waiting: (() => void)[] }>();

  async function admit(ownerId: string, playerId: string, lane: GateLane = "player"): Promise<void> {
    const trace = traces.getStore();
    const key = `${lane}\n${ownerId}\n${playerId}`;
    if (!trace || trace.admitted.has(key)) return;
    let gate = gates.get(key);
    if (!gate) {
      gate = { active: 0, waiting: [] };
      gates.set(key, gate);
    }
    const g = gate;
    const most = lane === "grant" ? limits.concurrentGrantRequestsPerPlayer : MAX_ACTIVE_PER_PLAYER;
    const tooMany = () =>
      new HttpError(
        429,
        `At most ${most} ${lane === "grant" ? "requests of function calls" : "requests"} for one player run at once; send this one again after the others are answered`,
        { code: "too_many_concurrent_requests", limit: most },
        { "retry-after": "1" }
      );
    if (g.active < most) {
      g.active++;
    } else {
      if (g.waiting.length >= MAX_WAITING_PER_PLAYER) throw tooMany();
      // Waiting holds nothing, the project's place included (`admitProject`): taken again once it is this one's turn.
      // It still holds one of the machine's requests, so it takes one of the project's waiting places first
      // (`queuedRequestsPerProject`), or is refused before it waits.
      const place = trace.projectPlace;
      if (place) {
        takeQueuedPlace(place.projectId);
        giveProjectPlace(place);
      }
      try {
        // A request that leaves hands its place to the first waiting one: `active` already counts it.
        await new Promise<void>((resolve, reject) => {
          const turn = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            g.waiting.splice(g.waiting.indexOf(turn), 1);
            reject(tooMany());
          }, MAX_GATE_WAIT_MS);
          g.waiting.push(turn);
        });
      } finally {
        // Out of the queue, admitted or timed out: given back here and only here, once.
        if (place) giveQueuedPlace(place.projectId);
      }
    }
    trace.admitted.add(key);
    trace.releases.push(() => {
      const next = g.waiting.shift();
      if (next) next();
      else if (--g.active === 0) gates.delete(key);
    });
    // After the gate's place is the request's to give back: a refusal here leaves the gate as it found it.
    const place = trace.projectPlace;
    if (place && !place.held) {
      takeProjectPlace(place.projectId);
      place.held = true;
    }
  }

  /**
   * A project's requests running at once on this instance (`limits.concurrentRequestsPerProject`):
   * the per-player lanes bound one player, but a secret key acts for as many player ids as it likes, and small slow
   * uploads, each well inside the file bytes in flight, held all of a machine's request places. Taken when the key
   * resolves, before a body is read or a store asked, and given back when the answer is ready (a download's body after
   * that holds its place in flight instead, `takeTransfer`). Refused at once, never queued. Counted for the keys and
   * grants that act for any player id (secret, admin, support, hosting, call grants), never a player's own public-key
   * requests: those are one session's, bounded by the player's gate, and must never let one player hold the game's
   * other players out. A request waiting in a player's gate (`admit`) holds nothing and gives its place back while it
   * waits. A dashboard's erasure grant is never refused here: deleting a player is the player's right.
   */
  const projectRequests = new Map<string, number>();

  /** Takes one of the project's places (`projectRequests`), or refuses with 429 `project_requests_busy`. */
  function takeProjectPlace(projectId: string): void {
    const active = projectRequests.get(projectId) ?? 0;
    if (active >= limits.concurrentRequestsPerProject) {
      throw new HttpError(
        429,
        `At most ${limits.concurrentRequestsPerProject} requests of one game run at once on this server; nothing was done. Send it again in a second`,
        { code: "project_requests_busy", limit: limits.concurrentRequestsPerProject, retry_after_seconds: 1 },
        { "retry-after": "1" }
      );
    }
    projectRequests.set(projectId, active + 1);
  }

  function giveProjectPlace(place: ProjectPlace): void {
    if (!place.held) return;
    place.held = false;
    const left = (projectRequests.get(place.projectId) ?? 1) - 1;
    if (left <= 0) projectRequests.delete(place.projectId);
    else projectRequests.set(place.projectId, left);
  }

  /**
   * The same requests of a project waiting in its players' gates on this instance (`limits.queuedRequestsPerProject`):
   * a waiting request gives its project place back, yet still holds one of the machine's requests.
   */
  const projectQueued = new Map<string, number>();

  /** Takes one of the project's waiting places (`projectQueued`), or refuses with 429 `project_requests_busy`. */
  function takeQueuedPlace(projectId: string): void {
    const waiting = projectQueued.get(projectId) ?? 0;
    if (waiting >= limits.queuedRequestsPerProject) {
      throw new HttpError(
        429,
        `At most ${limits.queuedRequestsPerProject} requests of one game wait at once on this server for players whose requests are already running; nothing was done. Send it again in a second`,
        { code: "project_requests_busy", limit: limits.queuedRequestsPerProject, retry_after_seconds: 1 },
        { "retry-after": "1" }
      );
    }
    projectQueued.set(projectId, waiting + 1);
  }

  function giveQueuedPlace(projectId: string): void {
    const left = (projectQueued.get(projectId) ?? 1) - 1;
    if (left <= 0) projectQueued.delete(projectId);
    else projectQueued.set(projectId, left);
  }

  /**
   * Runs `work`, a function call's wait for its function, with the request's project place moved to one of the
   * project's waiting places: the function's own requests with its call grant take places from the
   * same pool, so a call that held its place while it waited left them 429 at saturation, its callbacks refused while
   * it held the place they needed. A waiting place keeps the project's requests on the machine bounded as before
   * (`queuedRequestsPerProject`); none free, the call is refused before its function is called. Not taken again after:
   * what is left is writing a small answer.
   */
  async function whileFunctionRuns<T>(work: () => Promise<T>): Promise<T> {
    const place = traces.getStore()?.projectPlace;
    if (!place?.held) return work();
    takeQueuedPlace(place.projectId);
    giveProjectPlace(place);
    try {
      return await work();
    } finally {
      giveQueuedPlace(place.projectId);
    }
  }

  function admitProject(projectId: string, keyType?: KeyType): void {
    const trace = traces.getStore();
    if (!trace || trace.projectPlace || keyType === "erasure" || keyType === "public") return;
    takeProjectPlace(projectId);
    const place: ProjectPlace = { projectId, held: true };
    trace.projectPlace = place;
    trace.releases.push(() => giveProjectPlace(place));
  }

  /** The budget a subject's requests are counted against: the player's own, or the project's server budget. */
  function budgetOf(subject: Subject, request?: Request): { name: string; limit: number } {
    // A function's call grant has a budget of its own (`requireFunctionGrant`), for its batches' extra units too.
    if (subject.actor === "server" && request && viaGrant.has(request)) {
      return { name: `functions:${subject.project.ownerId}`, limit: limits.serverPerMinute };
    }
    if (subject.actor === "server") return { name: `server:${subject.project.ownerId}`, limit: limits.serverPerMinute };
    // A visitor's reads are theirs, never charged to the player they read.
    const player = subject.actor === "visitor" ? subject.readerId : subject.playerId;
    if (!player) throw new Error("a visitor without a reader");
    return { name: `player:${subject.project.ownerId}:${player}`, limit: limits.playerPerMinute };
  }

  /** Requests of a project whose backend service lapsed: what a read would write by the way is not written. */
  const lapsedRequests = new WeakSet<Request>();

  /**
   * What a project whose `backend` service lapsed on the website may still do (the retention rule, README "Decisions"):
   * read and export, with any of its credentials, and delete a player (the player's own deletion, a server's, the
   * dashboard's erasure grant), which only removes and is the player's right. Every other request writes, whoever sends
   * it: players, a game server's secret key (its writes are the players' game going on), the admin key and the hosting
   * grant (the studio's configuration and deploys), so nothing new is kept that the erasure 90 days into the lapse would
   * have to find, and renewing the service is the one way back. Decided by the method: anything not GET or HEAD writes.
   */
  function whileLapsed(request: Request, keyType: KeyType): boolean {
    if (request.method === "GET" || request.method === "HEAD") return true;
    if (request.method !== "DELETE") return false;
    if (keyType === "erasure") return true;
    const parts = new URL(request.url).pathname.split("/").filter(Boolean);
    if (keyType === "public") return parts.length === 2 && parts[0] === "api" && parts[1] === "player";
    return keyType === "secret" && parts.length === 4 && parts[0] === "api" && parts[1] === "server" && parts[2] === "players";
  }

  /** The project's backend service lapsed on the website: read-only until the studio renews it. */
  function backendServiceLapsed(name?: string): HttpError {
    return new HttpError(
      403,
      `${name === undefined ? "Nothing was written" : `"${name}" was not called`}: this project's PurrNet Backend service has ` +
        "lapsed (paused, canceled or expired on the PurrNet website), so the project is read-only. Reads and exports still " +
        "work, and players can still delete their accounts. The studio renews the backend service on the PurrNet website " +
        "to write again; 90 days into the lapse the project's backend data is erased",
      { code: "backend_service_lapsed" }
    );
  }

  /**
   * The website's gate does not let the backend serve the project (off the allowlist, never enabled, switched off), as
   * the allowance answer says (`notServed`): for a grant or a worker's run, which never meet `resolve`.
   */
  function backendNotEnabled(name?: string): HttpError {
    return new HttpError(
      403,
      `${name === undefined ? "Nothing was done" : `"${name}" was not called`}: PurrNet Backend is not enabled for this ` +
        "project, so none of its cloud code runs and its call grants act no more (its schedules and rules wait, unpaused). " +
        "Its owner enables it on the project's Services page on the PurrNet website",
      { code: "backend_not_enabled" }
    );
  }

  /** The project (and the player, when a valid session was sent) behind a request. */
  async function resolve(
    request: Request
  ): Promise<{
    project: ProjectContext;
    keyType: KeyType;
    player: Player | null;
    actor?: AdminActor | null;
    grantOperation?: HostingOperation;
    standaloneHosting?: true;
    hadToken: boolean;
  }> {
    // A deploy's GitHub token is taken by the functions admin routes alone (`requireDeployToken`), and never sent on:
    // refused here, before anything else is read.
    if (request.headers.has("x-purr-deploy")) throw deployNotAllowed();
    const authorization = request.headers.get("authorization") ?? "";
    const apiKey = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
    if (!apiKey || apiKey.length > MAX_API_KEY_LENGTH) {
      throw new HttpError(
        401,
        "Missing or malformed Authorization header. Send 'Authorization: Bearer <key>': the project's public key (pk_...) from a game client, its secret key (sk_...) from a game server.",
        { code: "missing_api_key" }
      );
    }
    // A function's call grant is this service's own credential: never sent on to the identity service, and taken by
    // `requireServer` alone. Anywhere else it is refused here.
    if (apiKey.startsWith(GRANT_PREFIX)) throw grantNotAccepted();
    const scope = normalizeScope(request.headers.get("x-purr-scope"));
    if (!scope) throw new HttpError(400, INVALID_SCOPE_MESSAGE, { code: "invalid_scope" });
    const sent = request.headers.get("x-player-session") || null;
    // An over-long token cannot be a session; it is not passed on to be looked up.
    const sessionToken = sent && sent.length <= MAX_SESSION_TOKEN_LENGTH ? sent : null;

    const resolved = await identity.resolve({ apiKey, scope, sessionToken });
    if (isFailure(resolved)) {
      // What the identity service said, or what this lookup is about: the key (401), the identity service (5xx).
      const code =
        resolved.code ?? (resolved.status === 401 ? "invalid_api_key" : resolved.status >= 500 ? "identity_unavailable" : undefined);
      throw new HttpError(resolved.status, resolved.error, code ? { code } : {});
    }
    if (resolved.backendLapsed === true) {
      // Read-only, for every credential of the project (`whileLapsed`); a GET's incidental writes are skipped too.
      lapsedRequests.add(request);
      if (!whileLapsed(request, resolved.keyType)) throw backendServiceLapsed();
    }
    admitProject(resolved.project.projectId, resolved.keyType);
    presented.set(request, { apiKey, scope, sessionToken });
    meteredProject.set(request, resolved.project.projectId);
    return { ...resolved, hadToken: sent !== null };
  }

  /**
   * A secret or admin key on a player route means it is sitting in a game
   * client, where anyone can read it. Refusing it here is how that gets
   * noticed on the first request instead of after the game ships. Only the
   * exact answer "public" passes: a kind of key this code has never heard of
   * is not a player's key either.
   */
  function requirePublicKey(keyType: KeyType): void {
    if (keyType === "public") return;
    const which =
      keyType === "admin"
        ? "An admin key"
        : keyType === "support"
          ? "A support grant"
          : keyType === "erasure"
            ? "An erasure grant"
            : keyType === "hosting"
              ? "A hosting grant"
              : "A secret key";
    throw new HttpError(403, `${which} must never be used from a game client. Use the project's public key here.`, {
      code: "public_key_required",
    });
  }

  /**
   * A signed-in player, with the project's public key. A banned player is refused (403 `player_banned`) on every
   * route but the two a ban must never take from them (`whileBanned`): their account's deletion and their export,
   * which the app stores and data protection law require and which lift nothing (the ban outlives the account).
   */
  async function requirePlayer(
    request: Request,
    options: { whileBanned?: boolean; ungated?: boolean } = {}
  ): Promise<{ project: ProjectContext; player: Player }> {
    const { project, keyType, player, hadToken } = await resolve(request);
    requirePublicKey(keyType);
    if (!player) {
      throw new HttpError(
        401,
        hadToken
          ? SESSION_INVALID_MESSAGE
          : "Missing X-Player-Session header. Sign the player in with POST /api/lobby/auth first and send the sessionToken it returns.",
        { code: hadToken ? "session_invalid" : "session_required" }
      );
    }
    const budget = budgetOf({ project, playerId: player.playerId, entityId: PLAYER_ENTITY, actor: "player" });
    await spend(budget.name, budget.limit);
    if (!options.ungated) await admit(project.ownerId, player.playerId);
    if (!options.whileBanned) {
      const ban = await banOf(project.ownerId, player.playerId);
      if (ban) throw playerBanned(ban);
    }
    await stillTheAccount(request, project.ownerId, player.playerId);
    actsFor(project, player.playerId, "player");
    // A lapsed project is read-only: a read raises no event (its rules would call code, and its analytics are writes).
    if (!lapsedRequests.has(request)) await notePlayerActive(project, player.playerId);
    return { project, player };
  }

  /**
   * Whether the session is still the account the player id holds now, for reads as much as writes (`noted` asks the
   * same before a write). An identity answer may be cached (the website's client keeps one 30 s, and a deletion clears
   * only the cache of the instance that ran it), so a deleted account's session can still resolve to the id elsewhere,
   * where the id's next account may already hold data. An id never deleted costs one read of the privacy log. After a
   * deletion, a session that no longer resolves since (asked afresh) is the deleted account's (410). While one runs the
   * account may still be there (a game polling as it goes is answered), so each request asks afresh and nothing is
   * remembered; once it is over the answer is remembered per session and deletion (`liveSince`). Writes are refused
   * while it runs all the same (`noted`).
   */
  async function stillTheAccount(request: Request, ownerId: string, playerId: string): Promise<void> {
    const seen = await newestDeletion(ownerId, playerId);
    if (seen !== null) {
      const live = settled(seen) ? await liveSince(request, playerId, seen) : await sessionStatus(request, playerId).then((s) => (s === "unknown" ? s : s === "live"));
      if (live === "unknown") throw new HttpError(503, IDENTITY_UNAVAILABLE_MESSAGE, { code: "identity_unavailable" }, { "retry-after": "2" });
      if (!live) throw new HttpError(410, ACCOUNT_DELETED_MESSAGE, { code: "account_deleted" });
    }
    // For the request's first write for this player (`RequestTrace.deletionSeen`): a check that passed, before any write.
    const trace = traces.getStore();
    if (trace && !trace.deleting && !trace.wrote) trace.deletionSeen.set(`${ownerId}\n${playerId}`, seen);
  }

  /**
   * A trusted server acting on one player of its project: a secret key, and
   * the player id from the path. No session: the key is the authority, and
   * it never reaches past its own project and scope.
   */
  async function requireSecretKey(request: Request): Promise<ProjectContext> {
    const { project, keyType } = await resolve(request);
    if (keyType !== "secret") {
      throw new HttpError(403, "This route needs the project's secret key (sk_...), sent from your game server only, never from a game client.", {
        code: "secret_key_required",
      });
    }
    const budget = budgetOf({ project, playerId: "", entityId: PLAYER_ENTITY, actor: "server" });
    await spend(budget.name, budget.limit);
    return project;
  }

  /**
   * The studio's tooling changing the project's configuration: an admin key,
   * and nothing else. Not the secret key: a game server holds that one, and a
   * game server that is broken into must not be able to rewrite the access
   * policy it is supposed to enforce. The budget is spent only once the key
   * is known to be an admin key, so no other key can use it up.
   */
  async function requireAdminKey(request: Request): Promise<ProjectContext> {
    const { project, keyType, actor } = await resolve(request);
    if (keyType !== "admin") {
      throw new HttpError(403, "This route needs the project's admin key (ak_...), from the studio's own tooling only.", {
        code: "admin_key_required",
      });
    }
    await spend(`admin:${project.ownerId}`, limits.adminPerMinute);
    actors.set(request, actor ?? null);
    return project;
  }

  /**
   * Where a project's publisher data lives: one namespace per publisher and
   * scope, the same for every project of that publisher. The publisher comes
   * from the identity service only. When it did not name one (or named
   * something that is not a plain id), there is no publisher data: answering
   * from a guessed or shared namespace would hand one studio another's.
   */
  function publisherOwner(project: ProjectContext): string {
    const id = project.publisherId;
    if (typeof id !== "string" || !PUBLISHER_ID_RE.test(id)) {
      console.warn(`[backend] no publisher is known for ${project.ownerId}; publisher data is unavailable to it`);
      throw new HttpError(503, "Publisher data is not available for this project right now: our sign-in service did not name the publisher it belongs to", {
        code: "publisher_unknown",
      });
    }
    return `publisher:${id}:scope:${project.scope}`;
  }

  async function requireServer(request: Request, playerId: string | undefined, route: ServerPlayerRoute): Promise<Subject & { actor: "server" }> {
    const grantToken = /^Bearer\s+(fg_\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    const viaToken = grantToken !== undefined ? await requireFunctionGrant(request, grantToken, playerId, route) : null;
    const project = viaToken?.project ?? (await requireSecretKey(request));
    if (playerId === undefined || !PLAYER_ID_RE.test(playerId)) {
      throw new HttpError(400, "Invalid player id: expected <provider>:<id>, e.g. steam:76561198000000000", { code: "invalid_player_id" });
    }
    // A call grant's requests wait in a lane of their own: the player's call is
    // not gated (it holds no connection while the function runs), so without one a call fanning out its writes held as
    // many connections as it sent. Apart from the player's and the server's lanes, so neither can be held by it.
    await admit(project.ownerId, playerId, viaToken ? "grant" : "server");
    actsFor(project, playerId, "server", viaToken?.generation);
    return { project, playerId, entityId: PLAYER_ENTITY, actor: "server" };
  }

  function deployNotAllowed(): HttpError {
    return new HttpError(403, "A deploy's GitHub token reads and replaces the functions (GET and PUT /api/admin/functions) and nothing else", {
      code: "deploy_not_allowed",
    });
  }

  function grantNotAccepted(): HttpError {
    return new HttpError(403, "A function's call grant (fg_...) works only on /api/server/players/<the player who called>/..., and never for that player's deletion or export. Use the project's secret key for anything else.", {
      code: "function_grant_not_accepted",
    });
  }

  /** A call grant whose project the website cannot say now is served by the backend: ours, a 503, nothing done. */
  function grantStandingUnavailable(): HttpError {
    return new HttpError(
      503,
      "Nothing was done: the PurrNet website could not say now whether this project may use the backend, and a " +
        "function's call grant acts only on its answer. Send the request again shortly",
      { code: "function_allowance_unavailable" },
      { "retry-after": "5" }
    );
  }

  /** Requests made with a call grant: the few server routes a grant may not use refuse them (`refuseGrant`). */
  const viaGrant = new WeakSet<Request>();
  /** Requests made with a grant a rule's call was minted with: what they write sets off no rules (`raiseEvents`). */
  const viaRuleGrant = new WeakSet<Request>();

  function refuseGrant(request: Request): void {
    if (viaGrant.has(request)) throw grantNotAccepted();
  }

  /**
   * A studio's function acting for the one player who called it: a call grant this service minted for that call
   * (`src/functions/grant.ts`), checked here and nowhere else. It names its project, scope and player; the path must
   * name the same player, and an `X-Purr-Scope` sent with it the same scope. An invalid, expired or forged grant is
   * one answer. Its writes are a server's (fenced the same way), on a budget of its own so functions never use up the
   * game servers' budget.
   */
  async function requireFunctionGrant(
    request: Request,
    token: string,
    playerId: string | undefined,
    route: ServerPlayerRoute
  ): Promise<{ project: ProjectContext; generation: string }> {
    const grant = functionGrantKey ? readGrant(functionGrantKey, token, now().getTime()) : null;
    const invalid = () =>
      new HttpError(401, "The call grant (fg_...) is not valid, or it expired: a grant works only while the function call it came with runs", {
        code: "function_grant_invalid",
      });
    if (!grant) throw invalid();
    if (grant.hosted) {
      // Hosted code may keep a grant past its call (a static field, a task left running): it ends with the call
      //. Unknown is refused, never taken as open.
      let open: boolean;
      try {
        open = await openCalls.isOpen(grant.callId);
      } catch (err) {
        console.error("[backend] a hosted grant's call could not be checked:", err instanceof Error ? err.message : "error");
        throw hostingUnavailable();
      }
      if (!open) throw invalid();
      // What hosted code may reach for its player is a list: a route not on it is refused until decided.
      if (!HOSTED_GRANT_ROUTES.has(route)) {
        throw new HttpError(403, "A hosted function's call grant works only on the player's own data, files, stats and inventory", {
          code: "hosted_grant_not_accepted",
        });
      }
    }
    const sentScope = request.headers.get("x-purr-scope");
    if (sentScope !== null && normalizeScope(sentScope) !== grant.scope) {
      throw new HttpError(403, "The call grant is for another scope than the X-Purr-Scope header names: leave the header out with a grant", {
        code: "function_grant_invalid_scope",
      });
    }
    if (playerId !== grant.playerId) {
      throw new HttpError(403, "The call grant acts only for the player who called the function: the path must name that player's id", {
        code: "function_grant_other_player",
      });
    }
    const project: ProjectContext = { projectId: grant.projectId, scope: grant.scope, ownerId: scopedOwnerId(grant.projectId, grant.scope), publisherId: null };
    admitProject(project.projectId);
    // The player's share first: past it, nothing is spent of the project's, which every other player's calls share.
    await spend(`function-grants:${project.ownerId}:${grant.playerId}`, limits.functionGrantsPerPlayerPerMinute);
    await spend(`functions:${project.ownerId}`, limits.serverPerMinute);
    meteredProject.set(request, project.projectId);
    // Minted for an account that has since been deleted: it reads nothing of the id's next account either. (Writes are
    // checked again in their own step, `noted`, for a deletion that starts after this.)
    if (((await newestDeletion(project.ownerId, grant.playerId))?.id ?? "") !== grant.generation) {
      throw new HttpError(410, "The account this call grant was made for was deleted; the grant no longer acts for this player id", {
        code: "account_deleted",
      });
    }
    // A grant never meets `resolve`, so the lapse and a deletion reach it only through the website's allowance answer
    //: lapsed, it reads and writes nothing new (`whileLapsed`); deleted, it does nothing. And
    // it acts only on the website's positive word that the backend serves the project:
    // the billing fallback (`unverified`: no answer now, on a fresh or evicted instance too, or an answer without
    // `backendServes`) is no word on the gate, so the grant waits (503), as a schedule's run does.
    if (deps.functionAllowance) {
      const month = await deps.functionAllowance.check(project.projectId);
      if (!month.allowed && "deleted" in month) {
        throw new HttpError(403, "Nothing was done: this project was deleted on PurrNet, so its functions' call grants act no more", {
          code: "project_deleted",
        });
      }
      // Taken off the website's gate since its call was checked: `resolve` refuses every key of it, reads included.
      if (!month.allowed && "notServed" in month) throw backendNotEnabled();
      if (!month.allowed && "lapsed" in month) {
        lapsedRequests.add(request);
        if (!whileLapsed(request, "secret")) throw backendServiceLapsed();
      }
      if ("unverified" in month && month.unverified === true) throw grantStandingUnavailable();
    }
    viaGrant.add(request);
    if (grant.fromRule) viaRuleGrant.add(request);
    return { project, generation: grant.generation };
  }

  /**
   * A support grant, and nothing else, with the support budget spent, minted for exactly what the route names: one
   * player's view (`playerId`), or no player at all (the leaderboard, `null`). The website binds each grant to its
   * player (`grantPlayer`, a hash of the id); a grant for one player never opens another's, and a grant for the
   * leaderboard opens no player.
   */
  async function requireSupportGrant(request: Request, playerId: string | null = null): Promise<ProjectContext> {
    const { project, keyType, grantPlayer }: { project: ProjectContext; keyType: KeyType; grantPlayer?: string | null } = await resolve(request);
    if (keyType !== "support") {
      throw new HttpError(403, "This route is for the support view of the PurrNet dashboard only: no project key opens it.", {
        code: "support_grant_required",
      });
    }
    await spend(`support:${project.ownerId}`, limits.adminPerMinute);
    if (playerId !== null && !PLAYER_ID_RE.test(playerId)) {
      throw new HttpError(400, "Invalid player id: expected <provider>:<id>, e.g. steam:76561198000000000", { code: "invalid_player_id" });
    }
    // The website's binding, `backend-dashboard-grant.ts`. Absent (undefined) matches nothing.
    const bound = playerId === null ? null : createHash("sha256").update(`purrnet-grant-player-v1\n${playerId}`).digest("base64url");
    if (grantPlayer !== bound) {
      throw new HttpError(403, "This support grant was made for another view (another player, or the leaderboard): open this view from the dashboard.", {
        code: "grant_other_player",
      });
    }
    return project;
  }

  /**
   * The project's owner looking at one player's saved data from the
   * dashboard, to help them: a support grant the website minted for this one
   * request, and nothing else. Read only, and each look is recorded.
   */
  async function requireSupport(request: Request, playerId: string | undefined): Promise<Subject> {
    // No id is never "no player": "" is refused as an invalid id.
    const project = await requireSupportGrant(request, playerId ?? "");
    return { project, playerId: playerId!, entityId: PLAYER_ENTITY, actor: "support" };
  }

  /**
   * The project's owner deleting one player on the dashboard: an erasure grant the website minted for this one
   * request, and nothing else. It deletes exactly as the player's own deletion does (what the access policy
   * retains is kept), and the account with it: the backend hands the same grant back to the website, which
   * checks it again before deleting the account. A credential that names the player with no session, like a
   * server's: the request's writes are fenced as a server's are.
   */
  async function requireErasure(request: Request, playerId: string | undefined): Promise<Subject & { actor: "dashboard" }> {
    const { project, keyType, grantPlayer }: { project: ProjectContext; keyType: KeyType; grantPlayer?: string | null } = await resolve(request);
    if (keyType !== "erasure") {
      throw new HttpError(403, "This route is for deleting a player from the PurrNet dashboard only: no project key opens it.", {
        code: "erasure_grant_required",
      });
    }
    await spend(`erasure:${project.ownerId}`, limits.adminPerMinute);
    if (playerId === undefined || !PLAYER_ID_RE.test(playerId)) {
      throw new HttpError(400, "Invalid player id: expected <provider>:<id>, e.g. steam:76561198000000000", { code: "invalid_player_id" });
    }
    // Minted to delete one player (the website's binding, as in `requireSupportGrant`): never another. The website
    // takes the grant once here and once more for the account, never again (single use, its `backend_grant_uses`).
    if (grantPlayer !== createHash("sha256").update(`purrnet-grant-player-v1\n${playerId}`).digest("base64url")) {
      throw new HttpError(403, "This erasure grant was made for another player: start this player's deletion from the dashboard.", {
        code: "grant_other_player",
      });
    }
    actsFor(project, playerId, "server");
    return { project, playerId, entityId: PLAYER_ENTITY, actor: "dashboard" };
  }

  /**
   * That the studio looked at a player's data: one privacy log record per
   * player per hour (the browser loads the data and the file list together).
   * The player sees it in their export, and it goes with their account. A
   * look that cannot be recorded is refused before anything is shown.
   */
  async function recordView(subject: Subject): Promise<void> {
    const { project, playerId } = subject;
    const subjectHash = privacySubject(project.ownerId, playerId);
    const at = now();
    const previous = await privacy.list(project.ownerId, { subject: subjectHash, limit: 20 });
    const last = previous.find((r) => r.action === "data_viewed");
    if (last && at.getTime() - Date.parse(last.at) < EXPORT_RECORD_EVERY_MS) return;
    await record(project.ownerId, { action: "data_viewed", actor: "support", subject: subjectHash, at: at.toISOString(), retained: null });
  }

  async function asPlayer(request: Request): Promise<Subject & { actor: "player" }> {
    const { project, player } = await requirePlayer(request);
    return { project, playerId: player.playerId, entityId: PLAYER_ENTITY, actor: "player" };
  }

  // --- entities: what a player has under their account, each with data, files and stats of its own ---

  /** An entity that is not there, or not the caller's to see: one answer for both, wherever it comes from. */
  function noSuchEntity(): HttpError {
    return new HttpError(404, NO_SUCH_ENTITY_MESSAGE, { code: "not_found" });
  }

  /**
   * The entity type a route names, as the project's access policy declares it. A type the policy does not
   * declare does not exist, for a server too; one whose `player` access is "none" does not exist for a player's
   * client (their own or a visitor's), answered exactly like an undeclared one.
   */
  async function entityTypeFor(subject: Subject, name: string | undefined): Promise<EntityType> {
    const declared = name !== undefined && ENTITY_TYPE_RE.test(name) ? entityTypesOf((await policyOf(subject.project.ownerId)).policy) : [];
    const type = declared.find((t) => t.name === name);
    if (!type || (subject.actor !== "server" && type.player === "none")) {
      throw new HttpError(404, "No such entity type in this project and scope: types are declared in the access policy's \"entities\"", {
        code: "unknown_entity_type",
      });
    }
    return type;
  }

  /**
   * The entity types there are, as the subject may know them (`GET /api/player/entities`,
   * `GET /api/server/players/<id>/entities`): a player's client sees the types not closed to it, with what it may
   * do with each, so a game knows whether to offer "New character" without trying; a server sees every declared
   * type. The policy's types only: nothing any player holds, and not a type's `description` (a note for whoever
   * edits the policy). The same for every player of the project and scope.
   */
  async function entityTypeList(request: Request, subject: Subject & { actor: "player" | "server" }): Promise<Response> {
    if (request.method !== "GET") throw methodNotAllowed("GET");
    queryOf(request, []);
    const types = entityTypesOf((await policyOf(subject.project.ownerId)).policy).filter((t) => subject.actor === "server" || t.player !== "none");
    return json({ types: types.map((t) => ({ name: t.name, player: t.player, maxPerPlayer: t.maxPerPlayer, public: t.public })) });
  }

  /** An entity's name: one line of plain text, 1-64 characters, cleaned like a leaderboard name. */
  function entityNameOf(value: unknown): string {
    const name = typeof value === "string" && value.length <= MAX_NAME_LENGTH ? cleanName(value) : null;
    // A name of nothing but ignorable characters would be one key ("") shared by every such name.
    if (name === null || nameKey(name) === "") {
      throw new HttpError(400, "name must be 1-64 characters of plain text", { code: "invalid_entity_name", field: "name" });
    }
    return name;
  }

  /** How giving an entity of `type` the name `name` at `at` claims it (`EntityNaming`). */
  function namingOf(type: EntityType, name: string, at: Date): EntityNaming {
    return { pool: namePoolOf(type), key: nameKey(name), at: at.toISOString(), releaseAfterMs: (type.releaseAfter ?? 0) * 1000 };
  }

  /** How the project keeps players' display names (the policy's `players`), now. */
  async function playerNamingOf(ownerId: string): Promise<PlayerNaming> {
    const players = (await policyOf(ownerId)).policy.players;
    return {
      keyOf: (name) => nameKey(name) || null,
      unique: players?.uniqueNames === true,
      at: now().toISOString(),
      releaseAfterMs: (players?.releaseAfter ?? 0) * 1000,
      selfRename: players?.rename !== "server",
      cooldownMs: (players?.renameCooldown ?? 0) * 1000,
    };
  }

  /** The refusal of a rename sooner than the cooldown allows: when the next one may happen, nothing else. */
  function renameCooldown(err: RenameCooldownError, what: string): HttpError {
    return new HttpError(409, `${what} was renamed less than the rename cooldown ago: the next rename is allowed at ${err.until}; nothing was changed`, {
      code: "rename_cooldown",
      until: err.until,
    });
  }

  /**
   * Renames a player's account (their own rename, or a server's), its name claimed in the same step when names are
   * unique; `own` holds it to the cooldown and restarts it. False when there is no such account.
   */
  async function renamePlayer(project: ProjectContext, playerId: string, value: unknown, own: boolean): Promise<string | null> {
    if (!identity.accounts) throw new HttpError(501, "Account changes are made at the PurrNet website", { code: "managed_by_website" });
    const displayName = cleanDisplayName(value);
    const names = await playerNamingOf(project.ownerId);
    if (names.unique && names.keyOf(displayName) === null) {
      throw new HttpError(400, "displayName must have something to show: it is only invisible characters", {
        code: "invalid_display_name",
        field: "displayName",
      });
    }
    try {
      return (await identity.accounts.rename(project, playerId, displayName, names, own)) ? displayName : null;
    } catch (err) {
      if (err instanceof RenameCooldownError) throw renameCooldown(err, "This player");
      if (!(err instanceof NameTakenError)) throw err;
      // The caller's own input and the pool; nothing of who holds it.
      throw new HttpError(409, "This name is taken in this game: displayName must be one no other player holds; nothing was changed", {
        code: "name_taken",
        field: "displayName",
        pool: PLAYER_NAME_POOL,
      });
    }
  }

  /** The refusal of a name another entity of the pool holds: the caller's own input and the pool, nothing of the holder. */
  function nameTaken(type: EntityType): HttpError {
    const pool = namePoolOf(type) ?? `type:${type.name}`;
    const shared = type.nameGroup !== undefined ? ` (name group "${type.nameGroup}")` : ` (${type.name})`;
    return new HttpError(409, `This name is taken in this game${shared}: name must be one no other entity holds; nothing was changed`, {
      code: "name_taken",
      field: "name",
      pool,
    });
  }

  /**
   * Renames one of the player's entities, paying `type.renameCost` from the player's own inventory in the same step
   * when `paid`; `false` when there is no such entity. Refused, nothing changes: `name_taken`, `rename_item_required`
   * (the player lacks the item), `rename_cost_unavailable` (the catalog cannot take it: the studio's to fix).
   */
  async function renameEntity(subject: Subject, type: EntityType, entityId: string, name: string, paid: boolean): Promise<boolean> {
    const { project, playerId } = subject;
    const owner = project.ownerId;
    const cost = paid ? type.renameCost : undefined;
    // A paid rename is the player's own: it waits out the type's cooldown and restarts it, in the rename's own step.
    const naming = (at: Date): EntityNaming => {
      const given = namingOf(type, name, at);
      return paid ? { ...given, playerRename: { cooldownMs: (type.renameCooldown ?? 0) * 1000 } } : given;
    };
    try {
      if (!cost) return await registryOf().rename(owner, playerId, entityId, name, undefined, naming(now()));
      const unavailable = () =>
        new HttpError(409, `Renaming ${type.name} costs "${cost.item}", which the item catalog cannot take now (missing, or not a plain item kept per player); nothing was changed`, {
          code: "rename_cost_unavailable",
          item: cost.item,
        });
      for (let attempt = 0; attempt < 3; attempt++) {
        const { catalog, stored, unreadable } = await itemCatalogOf(owner);
        const definition = unreadable ? undefined : catalog.items.find((i) => i.name === cost.item);
        if (!definition || renameCostProblem(definition, catalog) !== null) throw unavailable();
        const at = now();
        const operation: InventoryOperation = { op: "consume", item: cost.item, amount: cost.amount, maxStack: definition.maxStack, ref: `rename:${entityId}` };
        const result = await inventory.apply(owner, playerId, [operation], {
          at: at.toISOString(),
          definitions: stored,
          actor: subject.actor === "server" ? "server" : "player",
          rename: { entityId, name, naming: naming(at) },
        });
        if (result.ok) {
          // The player's own inventory changed, as any consume of it says.
          const left = result.stacks.find((s) => s.item === cost.item)?.count ?? 0;
          await raiseEvents(project, playerId, subject.actor === "server" ? "server" : "player", [
            { type: "inventory.changed", entity: null, data: { op: "consume", item: cost.item, delta: -cost.amount, count: left } },
          ]);
          return true;
        }
        if (result.reason === "insufficient_items") {
          throw new HttpError(402, `Renaming ${type.name} takes ${cost.amount} "${cost.item}" from the player's inventory, and the player has fewer; nothing was changed`, {
            code: "rename_item_required",
            item: cost.item,
            amount: cost.amount,
          });
        }
        if (result.reason !== "definitions_changed") throw unavailable();
      }
      throw new HttpError(409, "The item catalog changed while this was written; nothing was changed: send it again", { code: "definitions_changed" });
    } catch (err) {
      if (err instanceof NameTakenError) throw nameTaken(type);
      if (err instanceof RenameCooldownError) throw renameCooldown(err, "This entity");
      if (err instanceof EntityGoneError) return false;
      throw err;
    }
  }

  /** An entity as every route answers it, whoever asks: what the registry holds, never what the entity holds. */
  function entityResponse(record: EntityRecord) {
    return { id: record.entityId, type: record.type, name: record.name, createdAt: record.createdAt };
  }

  /**
   * Removes what one entity holds: its stats, and its values and files except those `policy` retains (none: a
   * server asked, nothing is kept). What is kept is set back to the owner's eyes only, and `keep` hears of it.
   * Each removed entry's object is queued in the same step and removed at the end; what storage refuses then is
   * the sweep's (an account's deletion makes sure of the rest itself: `removePlayerObjects`).
   */
  async function eraseContents(
    project: ProjectContext,
    playerId: string,
    entityId: string,
    policy: AccessPolicy | null,
    keep: (reason: string) => void,
    deletion?: DeletionFence
  ): Promise<void> {
    const owner = project.ownerId;
    for (const file of await files.list(owner, playerId, entityId)) {
      const reason = policy ? retainReason(policy.files, file.name) : null;
      if (reason) {
        keep(reason);
        // A step of the deletion like the deletes beside it: never once another deletion holds the id.
        if (file.visibility !== "owner") await files.setVisibility(owner, playerId, file.name, "owner", entityId, undefined, deletion);
      } else {
        // Its object is queued by the store in the same step, and removed below (or by the sweep).
        await files.delete(owner, playerId, file.name, entityId, undefined, undefined, deletion);
      }
    }
    await removeObjectsNow(project, playerId);
    for (const entry of await data.list(owner, playerId, entityId)) {
      const reason = policy ? retainReason(policy.data, entry.key) : null;
      if (reason) {
        keep(reason);
        if (entry.visibility !== "owner") await data.setVisibility(owner, playerId, entry.key, "owner", entityId, undefined, deletion);
      } else {
        await data.delete(owner, playerId, entry.key, entityId, undefined, undefined, deletion);
      }
    }
  }

  /**
   * A player's entities (`/api/player/entities/<type>...`), a server's view of one player's
   * (`/api/server/players/<id>/entities/<type>...`), or another player reading one's public values and files
   * (`/api/players/<id>/entities/<type>/<entityId>/data|files`): one handler, the subject decides whose. The
   * root is always the subject's player, so an id reaches only an entity registered under that player, in the
   * subject's own project and scope; the type in the path must be the entity's own.
   *
   *   GET    <type>                        the player's entities of the type
   *   POST   <type>            { name }    create one (per-type and total limits, in the store)
   *   GET    <type>/<id>                   the entity: id, type, name, createdAt
   *   PATCH  <type>/<id>       { name }    rename
   *   DELETE <type>/<id>                   delete it and everything it holds
   *   ...    <type>/<id>/data[/<key>]      its values: `playerData`, held to the access policy like the player's own
   *   ...    <type>/<id>/files[/<name>]    its files: `playerFiles`, likewise
   *   ...    <type>/<id>/stats             the stats kept per entity of this type: `playerStats`
   *
   * The type's `player` access is about the entities themselves: a player's client creates, renames and deletes
   * only with "write", lists and reads with "read", and with "none" the type does not exist for it. A visitor
   * reaches only data and files, only of a `public` type; anything else is `not_found`, exactly like an entity
   * that does not exist. The id's shape is checked before any store is asked.
   */
  async function playerEntities(
    request: Request,
    subject: Subject & { actor: "player" | "server" | "visitor" },
    rest: string[],
    /** Run before the entity's stats are used: a player's own request stores their leaderboard name. */
    beforeStats: () => Promise<void> = async () => {}
  ): Promise<Response> {
    const [typeName, entityId, part, name] = rest;
    if (entityId !== undefined && !ENTITY_ID_RE.test(entityId)) {
      throw new HttpError(400, "Invalid entity id: expected ent_ and 22 letters, digits, _ or -", { code: "invalid_entity_id" });
    }
    if (part !== undefined && !ENTITY_PARTS.includes(part)) throw new HttpError(404, "Not found");
    if (rest.length > (part === "stats" ? 3 : part === "passes" ? 5 : 4)) throw new HttpError(404, "Not found");
    // An inventory has one route under it: its history.
    if (part === "inventory" && name !== undefined && name !== "history") throw new HttpError(404, "Not found");
    // Another player reads values and files, nothing else: for them no other entity route exists.
    if (subject.actor === "visitor" && part !== "data" && part !== "files") throw new HttpError(404, "Not found");
    const registry = registryOf();
    const { project, playerId } = subject;
    const owner = project.ownerId;
    const type = await entityTypeFor(subject, typeName);
    /** Creating, renaming and deleting: a player's client only where the type lets it. */
    const manages = () => {
      if (subject.actor === "player" && type.player !== "write") {
        throw new HttpError(
          403,
          `In this game only the game's server creates, renames and deletes ${type.name} (the access policy gives players "${type.player}", not "write")`,
          { code: "server_only" }
        );
      }
    };

    if (entityId === undefined) {
      if (request.method === "GET") {
        queryOf(request, []);
        return json({ entities: (await registry.list(owner, playerId, type.name)).map(entityResponse) });
      }
      if (request.method !== "POST") throw methodNotAllowed("GET", "POST");
      manages();
      const body = await readJsonObject(request, limits.maxJsonBodyBytes);
      onlyFields(body, ["name"]);
      const at = now();
      const entity: EntityRecord = {
        entityId: `ent_${randomBytes(16).toString("base64url")}`,
        type: type.name,
        name: entityNameOf(body.name),
        createdAt: at.toISOString(),
      };
      // Both limits, and a unique name, are checked in the store, in the same step as the insert: creates at once
      // never pass one together. Naming one at its creation is free.
      const naming = namePoolOf(type) === null ? {} : { naming: namingOf(type, entity.name, at) };
      const result = await registry
        .create(owner, playerId, entity, { maxOfType: type.maxPerPlayer, maxTotal: MAX_ENTITIES_PER_PLAYER, ...naming })
        .catch((err: unknown) => {
          throw err instanceof NameTakenError ? nameTaken(type) : err;
        });
      if (result.ok) return json(entityResponse(result.entity));
      if (result.reason === "type_limit") {
        throw new HttpError(
          403,
          `A player may have at most ${type.maxPerPlayer} ${type.name} (maxPerPlayer in the access policy): delete one first, or raise the limit`,
          { code: "entity_limit", limit: type.maxPerPlayer, type: type.name }
        );
      }
      throw new HttpError(403, `A player may have at most ${MAX_ENTITIES_PER_PLAYER} entities of all types together: delete one first`, {
        code: "entity_total_limit",
        limit: MAX_ENTITIES_PER_PLAYER,
      });
    }

    // To another player, an entity of a type that is not public does not exist: no store is asked about it.
    if (subject.actor === "visitor" && !type.public) throw noSuchEntity();
    const record = await registry.get(owner, playerId, entityId);
    if (!record || record.type !== type.name) throw noSuchEntity();
    const entity: Subject = { ...subject, entityId, entityType: type.name };
    if (part === "data") return playerData(request, entity, name);
    if (part === "files") return playerFiles(request, entity, name);
    if (part === "stats") {
      await beforeStats();
      return playerStats(request, entity);
    }
    if (part === "inventory") return name === "history" ? inventoryHistory(request, entity) : playerInventory(request, entity);
    if (part === "passes") return playerPasses(request, entity, rest.slice(3));

    if (request.method === "GET") {
      queryOf(request, []);
      return json(entityResponse(record));
    }
    if (request.method === "PATCH") {
      manages();
      const body = await readJsonObject(request, limits.maxJsonBodyBytes);
      // A server's rename is free unless it asks to charge the player (`renameCost`); a player's always pays.
      onlyFields(body, subject.actor === "server" ? ["name", "charge"] : ["name"]);
      if (body.charge !== undefined && typeof body.charge !== "boolean") {
        throw new HttpError(400, "charge must be true or false, or left out (a server's rename is free unless it is true)", { code: "invalid_charge", field: "charge" });
      }
      const renamed = entityNameOf(body.name);
      // The same name exactly: nothing to change, and nothing to pay.
      if (renamed === record.name) return json(entityResponse(record));
      const paid = subject.actor === "player" || body.charge === true;
      if (!(await renameEntity(subject, type, entityId, renamed, paid))) throw noSuchEntity();
      return json(entityResponse({ ...record, name: renamed }));
    }
    if (request.method === "DELETE") {
      manages();
      queryOf(request, []);
      await readNoFields(request);
      // A player's own delete never removes what the policy keeps past an account's deletion (a ban written on
      // a character): while the entity holds such a thing, only the game's server deletes it. The refusal says
      // no more than the answer to deleting the account does (it counts what is kept, by reason).
      const policy = subject.actor === "player" ? (await policyOf(owner)).policy : null;
      const retained = () =>
        new HttpError(409, "This entity holds a value or file the access policy keeps (retain); only the game's server can delete it", {
          code: "entity_retained",
        });
      const holdsRetained = async () => {
        if (!policy) return false;
        const values = await data.list(owner, playerId, entityId);
        const stored = await files.list(owner, playerId, entityId);
        return values.some((v) => retainReason(policy.data, v.key)) || stored.some((f) => retainReason(policy.files, f.name));
      };
      if (await holdsRetained()) throw retained();
      // The row first: from here on every write to the entity is refused in its own step (`WriteFence.registered`),
      // so what it holds is removed with nothing landing behind.
      if (!(await registry.delete(owner, playerId, entityId))) throw noSuchEntity();
      // Looked at again now that nothing more can land: a server's write (a ban) may have landed between the
      // first look and the row going. Then the entity is put back as it was (same id, name and time; past the
      // limits, since it is no new entity) and the delete is refused: the ban is never left under a dead id
      // for the player to walk away from.
      if (await holdsRetained()) {
        const unbounded = { maxOfType: Number.MAX_SAFE_INTEGER, maxTotal: Number.MAX_SAFE_INTEGER };
        // Its name back with it when nobody took it meanwhile; otherwise without a claim, as an entity from before the
        // type kept names unique: the ban matters more than the name.
        const naming = namePoolOf(type) === null ? {} : { naming: namingOf(type, record.name, now()) };
        const restored = await registry
          .create(owner, playerId, record, { ...unbounded, ...naming })
          .catch((err: unknown) => (err instanceof NameTakenError ? registry.create(owner, playerId, record, unbounded) : Promise.reject(err)));
        if (!restored.ok) throw new Error("a deleted entity could not be restored");
        throw retained();
      }
      try {
        await statsStore.deleteEntity(owner, playerId, entityId);
        await inventory.deleteEntity(owner, playerId, entityId);
        await eraseContents(project, playerId, entityId, policy, () => {});
      } catch (err) {
        // What is left is under an id nothing reaches or writes any more; it goes with the player's account.
        console.error("[backend] removing what a deleted entity held failed:", err instanceof Error ? err.message : err);
        throw new HttpError(
          500,
          "The entity was deleted, but our side could not remove all it held; nothing reaches what is left, and it goes with the player's account",
          { code: "deletion_incomplete" }
        );
      }
      return json({ deleted: true });
    }
    throw methodNotAllowed("GET", "PATCH", "DELETE");
  }

  /**
   * What an id is (`GET /api/entities/<id>` for a signed-in player, `GET /api/server/entities/<id>` for a
   * server): `{ id, kind, type?, playerId?, name? }`. The kind comes from the id's form alone. An exact id only:
   * no prefix, no name, nothing to enumerate; and only ever within the caller's own project and scope.
   *
   * - A player id (`<provider>:<id>`) is answered from its form, for everyone, without asking anything: whether
   *   the id has an account is never the answer to naming it (as with friends).
   * - A group id (`grp_...`) is reserved: `not_found` until groups exist.
   * - An entity id is looked up. A server sees any entity of its project and scope. A player sees their own
   *   (unless its type is closed to players' clients) and another player's only when its type is `public`;
   *   everything else is `not_found`, exactly like an id nothing has.
   */
  async function lookup(request: Request, project: ProjectContext, reader: string | null, id: string | undefined): Promise<Response> {
    if (request.method !== "GET") throw methodNotAllowed("GET");
    queryOf(request, []);
    if (id !== undefined && id.length <= MAX_PLAYER_ID_LENGTH && PLAYER_ID_RE.test(id)) return json({ id, kind: "player", playerId: id });
    const nothing = () => new HttpError(404, "Nothing has this id", { code: "not_found" });
    if (id !== undefined && GROUP_ID_RE.test(id)) throw nothing();
    if (id === undefined || !ENTITY_ID_RE.test(id)) {
      throw new HttpError(400, "Invalid id: expected a player id (<provider>:<id>) or an entity id (ent_ and 22 letters, digits, _ or -)", {
        code: "invalid_id",
      });
    }
    const registry = registryOf();
    // Read before the lookup, found or not: the work is the same for an id that is hidden and one nothing has.
    const types = reader === null ? null : entityTypesOf((await policyOf(project.ownerId)).policy);
    const found = await registry.find(project.ownerId, id);
    if (!found) throw nothing();
    if (types !== null) {
      const type = types.find((t) => t.name === found.type);
      if (!type || type.player === "none" || (found.playerId !== reader && !type.public)) throw nothing();
    }
    return json({ id, kind: "entity", type: found.type, playerId: found.playerId, name: found.name });
  }

  /**
   * A signed-in player reading another player's public values and files (`/api/players/<playerId>/...`). Their
   * own session and public key, their own budget; the player read comes from the path and only ever within the
   * reader's own project and scope. Reads only.
   */
  async function asVisitor(request: Request, playerId: string | undefined): Promise<Subject> {
    const { project, player } = await requirePlayer(request);
    if (request.method !== "GET") throw methodNotAllowed("GET");
    if (playerId === undefined || !PLAYER_ID_RE.test(playerId)) {
      throw new HttpError(400, "Invalid player id: expected <provider>:<id>, e.g. steam:76561198000000000", { code: "invalid_player_id" });
    }
    return { project, playerId, entityId: PLAYER_ENTITY, actor: "visitor", readerId: player.playerId };
  }

  /**
   * Deletes a player: everything this service holds for them, then their
   * account. This is the deletion the app stores require of a game with
   * accounts: the whole account and its data,
   * not a deactivation, not an emptied profile.
   *
   * When the PLAYER asks, the only things left are those the project's policy
   * marks `retain`, each for a stated reason (a legal duty, security, fraud
   * prevention: a ban that deleting and signing up again must not lift). The
   * answer counts them by reason and never names them. When the studio's
   * SERVER asks, nothing is left.
   *
   * Data first, account last: if the account cannot be deleted the request
   * fails and can simply be sent again, while the reverse order would leave
   * data nobody can reach. Index before blob: a blob with no index entry is
   * unreachable, an entry with no blob would be a lie.
   *
   * Everything under the player's root goes, every entity of it (the player's
   * own values, and whatever later belongs to them), in the same pass.
   */
  async function deletePlayer(request: Request, subject: Subject & { actor: "player" | "server" | "dashboard" }): Promise<Response> {
    const { project, playerId } = subject;
    const owner = project.ownerId;
    // Authorized afresh before anything is erased: the answer that let this request in may be a cached one, and the
    // website may since have stopped taking the session or the key. Erasing first and being refused the account after
    // would leave an account with its data gone.
    await authorizedAfresh(request, subject);
    const trace = traces.getStore();
    if (trace) trace.deleting = true;
    // What the first pass keeps for its reasons; the second keeps the same things again and is not counted.
    const retained: Record<string, number> = {};
    let kept = 0;
    // A ban in force outlives the account, whoever asks (BanStore): it binds whoever signs in under the id next. It is
    // counted as kept for fraud prevention, named nowhere, and left as it is.
    if (await banOf(owner, playerId)) {
      retained.fraud_prevention = 1;
      kept++;
    }

    // Recorded before anything is erased: from here every write for the id is refused (it is a deletion running), so
    // nothing lands between the passes, and it is the generation every later write of the id carries. What it kept is
    // added when it finishes. The player's export records go with the account; this record is the one thing that stays.
    const subjectHash = privacySubject(owner, playerId);
    // One deletion of an id erases at a time, and holds it by one record: the log records this one only if no other
    // deletion of the id runs, in the same atomic step (`PrivacyLog.beginDeletion`). A deletion that gives way publishes
    // nothing, so the running one's record stays the id's newest, and writes stay refused for as long as it renews it,
    // however long it erases (otherwise a newer record that gave way could run out while the older one still
    // erased, and reopen writes). Sent again once the other one is over, it runs.
    const at = now();
    const deletion = await record(
      owner,
      { action: "account_deleted", actor: subject.actor, subject: subjectHash, at: at.toISOString(), retained: {} },
      () => privacy.forgetExports(owner, subjectHash),
      runningSince(at)
    );
    if (deletion === null) {
      throw new HttpError(409, `This player's account is being deleted already; send the request again in ${Math.ceil(DELETION_SPAN_MS / 1000)} s`, { code: "account_being_deleted" }, {
        "retry-after": String(Math.ceil(DELETION_SPAN_MS / 1000)),
      });
    }
    // Renewed while it erases, so no instance takes it for over before it is (`settled`); every step asks it first.
    const lease = deletionLease(owner, deletion);
    try {
      return await runDeletion(request, subject, deletion, lease, retained, kept);
    } finally {
      lease.stop();
    }
  }

  /**
   * Keeps a running deletion's record renewed (`PrivacyLog.renew`) every `DELETION_RENEW_MS`, on a timer and at every
   * step that asks (`check`), so the deletion counts as running for as long as it erases. A step is let through only
   * while the last renewal recorded is younger than `DELETION_LEASE_MS`: once the log has refused it for that long,
   * other instances may soon take the deletion for over and let the id's next account write, so nothing more is
   * erased (`DeletionLeaseLost`).
   */
  function deletionLease(ownerId: string, deletion: PrivacyRecord): { check(): Promise<void>; stop(): void } {
    let renewedAt = Date.parse(deletion.at);
    let stopped = false;
    // The log refused a renewal: the record lapsed (every instance may have taken the deletion for over, and the id's
    // next account may write) or a newer deletion holds the id. Never taken back (so a stalled worker cannot
    // renew a lapsed record and resume erasing).
    let lost = false;
    const renew = async () => {
      if (lost) return;
      const at = new Date(now().getTime());
      try {
        if (await privacy.renew(ownerId, deletion.id, at.toISOString(), runningSince(at))) renewedAt = Math.max(renewedAt, at.getTime());
        else lost = true;
      } catch (err) {
        console.error("[backend] renewing a running account deletion failed:", err instanceof Error ? err.message : err);
      }
    };
    const timer = setInterval(() => {
      if (!stopped) void renew();
    }, DELETION_RENEW_MS);
    timer.unref();
    return {
      // Before every step: the log confirms, in its own atomic step, that this deletion still holds the id (renewing it),
      // so a step never starts on a lease that lapsed or that another deletion took over.
      async check() {
        await renew();
        if (lost || now().getTime() - renewedAt > DELETION_LEASE_MS) throw new DeletionLeaseLost();
      },
      stop() {
        stopped = true;
        clearInterval(timer);
      },
    };
  }

  async function runDeletion(
    request: Request,
    subject: Subject & { actor: "player" | "server" | "dashboard" },
    deletion: PrivacyRecord,
    lease: { check(): Promise<void> },
    retained: Record<string, number>,
    keptBefore: number
  ): Promise<Response> {
    const { project, playerId } = subject;
    const owner = project.ownerId;
    let kept = keptBefore;
    let account = false;
    try {
      await erase(
        subject,
        (reason) => {
          retained[reason] = (retained[reason] ?? 0) + 1;
          kept++;
        },
        lease.check,
        deletion
      );
      // The last moment to stop with the account still there: past it, the id's next account may sign in.
      await lease.check();
      const credentials = presented.get(request);
      if (identity.deleteAccount && credentials) {
        const deleted = await identity.deleteAccount({
          apiKey: credentials.apiKey,
          scope: credentials.scope,
          // A server names the player; a player is whoever their session says.
          sessionToken: subject.actor === "player" ? credentials.sessionToken : null,
          playerId,
          // Which deletion asks (its `account_deleted` record, growing with each deletion of the id), so the website can
          // refuse a request delayed past a newer deletion's. A website
          // that does not know the field ignores it.
          deletionId: deletion.id,
          // When it began: the website leaves an account created after it alone, so a request that arrives late never
          // deletes the one the id has signed up since.
          startedAt: deletion.at,
        });
        if (isFailure(deleted) && deleted.status < 500) {
          // The identity service refused it (a used grant, a session it no longer takes): sending it again never helps.
          throw new HttpError(deleted.status, `The data was deleted but the account was not: ${deleted.error}`, { code: deleted.code ?? "account_not_deleted" });
        }
        if (isFailure(deleted)) {
          throw new HttpError(
            deleted.status === 503 ? 503 : 502,
            "The data was deleted, but our sign-in service could not delete the account itself: send the request again",
            { code: "account_not_deleted" },
            { "retry-after": "2" }
          );
        }
        account = deleted;
      }
    } catch (err) {
      // Stopped before the account went: it and its session still work, and the request is to be sent again. The
      // deletion is finished as it stands, so the retry is not taken for a deletion still running (and refused).
      await recordFinish(owner, deletion.id, now().toISOString(), retained);
      if (err instanceof DeletionLeaseLost) {
        throw new HttpError(503, "The deletion stopped before the account was deleted, because our side could not keep its record current: send it again", {
          code: "deletion_interrupted",
        }, { "retry-after": "2" });
      }
      throw err;
    }
    // The account is gone at `goneAt`. That is recorded once the second pass below is done (`recordFinish`, which
    // tries again when the log refuses): until then every write for the id is refused, so the pass meets only the
    // deleted account's rows. Not recorded at all, the deletion counts as running for at most `DELETION_SPAN_MS`.
    const goneAt = now().toISOString();
    // Again, now that no session can start another request: a request that was already running when the first
    // pass did (the game still polling a leaderboard, saving) may have written something of the player since. A
    // request that writes after this pass finds the deletion record above once it is done, and removes what it
    // wrote itself (`writtenAfterDeletion`). This pass comes before the finish is recorded: until then every write
    // for the id is refused (`noted`), so all it can find is the deleted account's, never a new account's.
    try {
      await erase(subject, () => {}, lease.check, deletion);
    } catch (err) {
      console.error("[backend] the second pass of an account deletion failed:", err instanceof Error ? err.message : err);
      throw new HttpError(500, "The account was deleted, but our side could not remove something written while it was being deleted; the game's server can send the deletion again to finish it", {
        code: "deletion_incomplete",
      });
    } finally {
      // The account is gone either way: holding writes back longer would not finish the pass (a server's DELETE does).
      await recordFinish(owner, deletion.id, goneAt, retained);
    }
    // Last: the studio's rules may want to erase what they keep about the player elsewhere. The id and nothing else,
    // with no grant, queued under this deletion (`stillSameAccount`) and gone once delivered or given up.
    if (await wantsEvent(owner, "player.deleted")) {
      const source = subject.actor === "player" ? "player" : subject.actor === "server" ? "server" : "backend";
      await raiseEvents(project, playerId, source, [{ type: "player.deleted", data: {} }]);
    }
    return json({ deleted: true, account, kept, retained });
  }

  /**
   * The credentials of a deletion asked about again, uncached: a player's session must still be the player's, a
   * server's key still the project's secret key. An erasure grant is never cached, so it needs no second look. An
   * identity service that cannot answer is ours (503), and nothing is erased.
   */
  async function authorizedAfresh(request: Request, subject: Subject & { actor: "player" | "server" | "dashboard" }): Promise<void> {
    if (subject.actor === "dashboard") return;
    const credentials = presented.get(request);
    if (!credentials) throw new Error("a deletion without the credentials it was asked with");
    let again: Awaited<ReturnType<IdentityService["resolve"]>>;
    try {
      again = await identity.resolve(credentials, { fresh: true });
    } catch {
      again = { status: 503, error: "unavailable" };
    }
    if (isFailure(again) && again.status >= 500) {
      throw new HttpError(503, "Our sign-in service could not be reached to check the credentials again; nothing was deleted: send it again", { code: "identity_unavailable" }, { "retry-after": "2" });
    }
    const same = !isFailure(again) && again.project.ownerId === subject.project.ownerId &&
      (subject.actor === "player" ? again.keyType === "public" && again.player?.playerId === subject.playerId : again.keyType === "secret");
    if (!same) {
      throw new HttpError(401, "The session or key stopped being valid while the deletion started; nothing was deleted: sign in again (or use a current key) and send it again", {
        code: "credentials_changed",
      });
    }
  }

  /**
   * Removes everything held for the player except what the policy retains (a server's request retains nothing):
   * the body of `deletePlayer`, run before the account goes and once more after. Doing it twice deletes nothing
   * twice; what is retained is retained again, and `keep` hears of it each time.
   */
  async function erase(
    subject: Subject & { actor: "player" | "server" | "dashboard" },
    keep: (reason: string) => void,
    // Asked before every step: a deletion that lost its lease (`deletionLease`) erases nothing more.
    step: () => Promise<void>,
    deletion: PrivacyRecord
  ): Promise<void> {
    // The lease is checked before a step starts; a step that then stalls past it must still erase nothing once the
    // deletion no longer holds the id. Every erasing step carries the deletion, and a store that shares its database
    // with the privacy log checks that in the step's own atomic step (`DeletionFence`), as a write checks its fence.
    const fence: DeletionFence | undefined = privacyInStores
      ? {
          ownerId: subject.project.ownerId,
          subject: privacySubject(subject.project.ownerId, subject.playerId),
          deletionId: deletion.id,
          // A step that waited past the lease erases nothing either (checked by the database's clock after its locks).
          leaseMs: DELETION_LEASE_MS,
        }
      : undefined;
    try {
      await eraseSteps(subject, keep, step, fence);
    } catch (err) {
      if (err instanceof DeletionFencedError) throw new DeletionLeaseLost();
      throw err;
    }
  }

  async function eraseSteps(
    subject: Subject & { actor: "player" | "server" | "dashboard" },
    keep: (reason: string) => void,
    step: () => Promise<void>,
    deletion: DeletionFence | undefined
  ): Promise<void> {
    const { project, playerId } = subject;
    const owner = project.ownerId;
    // First: from here on, no ticket proves this player to a game server.
    await step();
    await tickets.deleteAll(owner, playerId, deletion);
    // No rule's function is called about them any more: every delivery of their events waiting goes. (One queued late
    // is of the old generation, and the worker drops it before calling; one already running writes as a game server
    // naming the player would, fenced the same way.)
    await step();
    await eventStore.deletePlayer(owner, playerId, deletion);
    // What hosted calls for them logged. (A call answering later is of the old account, and removes its own: `keepCallLog`.)
    await step();
    await functionLogs.deleteAll(owner, playerId, deletion);
    // Nor is anything more of theirs sent to the project's Telemetry from here; what was sent goes with the website's
    // erasure of the account, which starts minutes after the account is gone, later than anything waiting here.
    deps.analytics?.forget(project.projectId, playerId);
    // Stats and the leaderboard name are the player's, whoever asks; no policy rule keeps them. Nor their
    // inventory: every stack, of the player and of each of their entities.
    await step();
    await statsStore.deleteAll(owner, playerId, deletion);
    await step();
    await inventory.deleteAll(owner, playerId, deletion);
    // Friends, requests and blocks, the player's and every other player's row about them: nothing names a deleted
    // account. Another player's block of them is kept as that player's, by the privacy subject alone, so deleting
    // an account and coming back under the same id never lifts a block (README, "Friends").
    await step();
    await friends.deleteAll(owner, playerId, { subject: privacySubject(owner, playerId), maxKept: limits.maxBlockedPerPlayer, deletion });
    // The player's entities, before what they hold: once a row is gone every write to that entity is refused in
    // its own step (`WriteFence.registered`), so nothing lands behind the passes below. An entity never outlives
    // its player, whoever asks and whatever it holds.
    await step();
    if (entities) await entities.deleteAll(owner, playerId, deletion);
    // Which old accounts (PlayFab, ...) they took: the mapping names them, so it goes with them.
    await step();
    await forgetImports(project, playerId, deletion);

    if (subject.actor === "server") {
      await step();
      await files.deleteAll(owner, playerId, deletion);
      await step();
      await data.deleteAll(owner, playerId, deletion);
    } else {
      const { policy } = await policyOf(owner);
      // What is kept is kept for its reason, never to be shown: a deleted player shows nothing to other players.
      // A name the policy retains is kept on every entity that holds it. On an entity other than the player's own
      // it stays under the root and the entity's id with no entity left: no route reads or writes it, and nothing
      // but the studio's own deletion of the player (`deleteAll`) removes it. It is in the studio's export.
      const held = new Set([...(await files.entities(owner, playerId)), ...(await data.entities(owner, playerId))]);
      for (const entity of held) {
        await step();
        await eraseContents(project, playerId, entity, policy, keep, deletion);
      }
    }
    // Last, the bytes: every removed entry's object was queued in the same step as the entry went, and each one is
    // confirmed gone from storage before it is forgotten. Any left refuses the deletion (503): sent again, it finds
    // them still queued and tries again, so it is never answered as done with the player's bytes still stored.
    await step();
    await removePlayerObjects(project, playerId, deletion);
  }

  /**
   * Records that a deletion finished at `at`. Tried `DELETION_FINISH_ATTEMPTS` times in the request (a short
   * wait between), then, if the log still refuses, again every `DELETION_FINISH_RETRY_MS` after the request has
   * answered, until `DELETION_SPAN_MS` has passed: by then a late check treats the deletion as over anyway. The
   * retries hold nothing open (the timer does not keep the process alive). In production the log and the stores
   * share one database, so while the log refuses, the writes the fallback guards against fail too.
   */
  async function recordFinish(ownerId: string, id: string, at: string, retained: Record<string, number>): Promise<void> {
    const tryOnce = () =>
      privacy.finish(ownerId, id, at, retained).then(
        () => true,
        (err: unknown) => {
          console.error("[backend] recording when an account deletion finished failed:", err instanceof Error ? err.message : err);
          return false;
        }
      );
    for (let attempt = 0; attempt < DELETION_FINISH_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 100 * 3 ** (attempt - 1)));
      if (await tryOnce()) return;
    }
    const until = Date.now() + DELETION_SPAN_MS;
    const again = () => {
      const timer = setTimeout(async () => {
        if (!(await tryOnce()) && Date.now() < until) again();
      }, DELETION_FINISH_RETRY_MS);
      timer.unref();
    };
    again();
  }

  /**
   * Whether `request`, now done, wrote something of a player whose account was deleted while it ran; if so, what
   * it wrote is removed again, and the request is answered `account_deleted`.
   *
   * Why this closes the window `deletePlayer` leaves: its `account_deleted` record is written before the account
   * goes and before the second pass. A write the second pass did not see committed after that pass began, so
   * after the record was written; this check reads the log after the write committed, so it sees the record.
   * Every store is covered this way, the object storage too, with no lock between instances.
   *
   * What can be late is narrow, because `noted` already refused every write that began while a deletion of the id
   * was running, and every player write whose session no longer resolves since the last deletion. Left: a
   * write that began before a deletion started (its record appeared during the write) and so carries the older
   * generation; it can never mix with the next account's rows (`WriteFence`), and is removed by its write id.
   * A player's such write is not late while their session still resolves: the account is not gone yet, and the
   * deletion's second pass covers it. A leaderboard name is judged by its session alone (`lateness`).
   */
  async function writtenAfterDeletion(request: Request, trace: RequestTrace): Promise<boolean> {
    if (trace.deleting || trace.touched.length === 0) return false;
    let own = false;
    for (const t of trace.touched) {
      const subject = trace.subjects.find((s) => s.project.ownerId === t.ownerId && s.playerId === t.playerId);
      if (!subject || t.after === null || !(await lateness(request, t, subject.actor))) continue;
      try {
        // The other player of a friend change: only what it left on their own side goes. The caller's rows about
        // the id stay, as rows about an id nobody holds, and the answer is the one any id gets: whether that
        // account went while the request ran is not the caller's to learn. The other player of a trade: what it
        // moved into or out of their inventory, as their deletion would have removed it (`removeLate`).
        if (subject.actor === "named" && t.kind === "friends") await friends.deleteWrittenBy(t.ownerId, t.playerId, trace.writeId, "own");
        // The dashboard's deletion is the player's own deletion run for them (`retain` honoured, as in `erase`):
        // only a server's deletion keeps nothing.
        else await removeLate(subject.project, t, t.after.actor === "server" ? "server" : "player", trace.writeId);
      } catch (err) {
        console.error("[backend] removing a write that landed after an account deletion failed:", err instanceof Error ? err.message : err);
        throw new HttpError(500, "The account was deleted while this request ran, and our side could not remove what the request wrote", {
          code: "deletion_incomplete",
        });
      }
      if (subject.actor !== "named") own = true;
    }
    return own;
  }

  /**
   * Whether one write, with a deletion record after it, belongs to a deleted account. No clocks: a write that
   * read a record before it (`before` defined) is late only when a new deletion appeared during it, and then,
   * for a player, only when their session no longer resolves. A leaderboard name (no `before`) is late when the
   * player's session no longer resolves since that deletion; answers are cached only for a deletion that is
   * over, since a session that resolves while one runs may stop resolving a moment later.
   */
  async function lateness(request: Request, t: Touch, actor: TraceActor): Promise<boolean> {
    const after = t.after;
    if (after === null) return false;
    if (t.before !== undefined) {
      if ((t.before?.id ?? null) === after.id) return false;
      // Only a player has a session of their own to ask about; a server's or a named player's write is late outright.
      return actor !== "player" || !(await stillSignedIn(request, t.playerId));
    }
    if (actor !== "player") return false;
    // A session that cannot be checked now counts as late: what a deleted account may have written goes.
    return settled(after) ? (await liveSince(request, t.playerId, after)) !== true : !(await stillSignedIn(request, t.playerId));
  }

  /** Whether the request's session still resolves to the player: then it is a live account's, not a deleted one's. */
  async function stillSignedIn(request: Request, playerId: string): Promise<boolean> {
    return (await sessionStatus(request, playerId)) === "live";
  }

  /**
   * The request's session asked about again: "live" when it resolves to the player, "gone" when the identity
   * service answered and it does not, "unknown" when the identity service could not answer (it threw, or a 5xx).
   * Only an answer is ever remembered: a moment's outage must never mark a live account as deleted.
   */
  async function sessionStatus(request: Request, playerId: string): Promise<"live" | "gone" | "unknown"> {
    const credentials = presented.get(request);
    if (!credentials) return "gone";
    let again: Awaited<ReturnType<IdentityService["resolve"]>>;
    try {
      // Fresh: a deletion clears only the cache of the instance that ran it, and this check is about that deletion.
      again = await identity.resolve(credentials, { fresh: true });
    } catch {
      return "unknown";
    }
    if (isFailure(again)) return again.status >= 500 ? "unknown" : "gone";
    return again.player?.playerId === playerId ? "live" : "gone";
  }

  /**
   * Removes one late write as the deletion removed it: the player's own deletion keeps what their policy
   * retains (set back to the owner's eyes only), a server's keeps nothing. Only rows still carrying the
   * request's `writeId` go, atomically, whether or not the store's answer arrived: a row written since is
   * someone else's, and being of a newer generation it never built on this one (`WriteFence`).
   */
  async function removeLate(project: ProjectContext, t: Touch, by: "player" | "server", writeId: string): Promise<void> {
    const owner = project.ownerId;
    const playerId = t.playerId;
    const policy = by === "player" ? (await policyOf(owner)).policy : null;
    switch (t.kind) {
      case "data":
        // Kept, but only the row this write left: one written since is the next account's, visibility and all.
        if (policy && retainReason(policy.data, t.name)) await data.setVisibility(owner, playerId, t.name, "owner", t.entityId, writeId);
        else await data.delete(owner, playerId, t.name, t.entityId, writeId);
        return;
      case "files":
        if (policy && retainReason(policy.files, t.name)) {
          await files.setVisibility(owner, playerId, t.name, "owner", t.entityId, writeId);
        } else if (await files.delete(owner, playerId, t.name, t.entityId, writeId)) {
          // Only when the entry was this write's: its own object, queued by the store in the same step, goes now.
          await removeObjectsNow(project, playerId);
        }
        return;
      case "stats":
        await statsStore.deleteWrittenBy(owner, playerId, writeId, t.entityId);
        return;
      case "inventory":
        // The stacks this request left, while still its own: a stack changed since is a newer write's, and being
        // of a newer generation it never built on this one. No policy keeps a stack.
        await inventory.deleteWrittenBy(owner, playerId, writeId, t.entityId);
        return;
      case "leaderboardName":
        // While it is still this name from this session: the same name stored since by another session (a new
        // account under the same id) is that account's own.
        await statsStore.deleteDisplayName(owner, playerId, { displayName: t.name, sessionTag: t.sessionTag });
        return;
      case "tickets":
        // Taking it is removing it: a ticket proves the player to a game server; this one, and only this one.
        await tickets.redeem(owner, playerId, t.hash, now().toISOString());
        return;
      case "friends":
        // Both sides of what this request wrote about the player, while still its own: no policy keeps a friend.
        await friends.deleteWrittenBy(owner, playerId, writeId, "both");
        return;
      case "entity":
        // The row this request created (or renamed), while still its own; then what the entity held, as the
        // deletion removed it. No row removed means the deletion took it already, with everything under it.
        if (entities && (await entities.delete(owner, playerId, t.entityId, writeId))) {
          await statsStore.deleteEntity(owner, playerId, t.entityId);
          await inventory.deleteEntity(owner, playerId, t.entityId);
          await eraseContents(project, playerId, t.entityId, policy, () => {});
        }
        return;
      case "events":
        // The deliveries this request queued for the player: their events are a deleted account's.
        await eventStore.deleteWrittenBy(owner, playerId, writeId);
        return;
      case "imports":
        // The ledger row this request left about the player (a claim, their index), while still its own.
        await deps.data.delete(importLedgerOwner(project), t.subject, t.name, PLAYER_ENTITY, writeId);
        return;
    }
  }

  /**
   * A copy of what is held about a player, in one machine-readable document:
   * what a studio hands over for a data access or portability request. A
   * player gets what their client can see; the studio's server gets all of it.
   * File contents are not inlined: each file lists where to download it.
   *
   * It walks every entity under the player's root, so nothing they own can be
   * left out by a feature that forgot to add itself here. The player's own
   * values keep the shape they always had; any other entity is listed under
   * `entities`, which is there only when there is one.
   */
  /**
   * A player's export, one at a time on this instance. An export holds everything of the player in memory (up to about
   * a hundred megabytes with every entity full); two or three at once could exhaust the instance's memory, and every
   * request on it would fail. The next is asked to come back in a moment (503 `export_busy`), never queued.
   */
  async function exportPlayer(
    request: Request,
    subject: Subject & { actor: "player" | "server" },
    profile: { displayName?: string; provider?: string }
  ): Promise<Response> {
    if (exporting >= MAX_EXPORTS_AT_ONCE) {
      throw new HttpError(503, `This server is already building as many exports as it builds at once (${MAX_EXPORTS_AT_ONCE}): ask again in 5 s`, {
        code: "export_busy",
      }, { "retry-after": "5" });
    }
    exporting++;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        exporting--;
      }
    };
    try {
      const response = await buildExport(request, subject, profile);
      if (!response.body) {
        release();
        return response;
      }
      // The export is held until its last byte is sent (or the caller goes away), not only until it is built; and
      // never longer than `EXPORT_SEND_MS`, so a caller that stops reading cannot keep every other export waiting.
      const reader = response.body.getReader();
      const cutOff = setTimeout(() => {
        release();
        void reader.cancel(new Error("the export took too long to send")).catch(() => {});
      }, EXPORT_SEND_MS);
      cutOff.unref?.();
      const finish = () => {
        clearTimeout(cutOff);
        release();
      };
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              finish();
              controller.close();
            } else {
              controller.enqueue(value);
            }
          } catch (err) {
            finish();
            controller.error(err);
          }
        },
        cancel(reason) {
          finish();
          return reader.cancel(reason);
        },
      });
      return new Response(body, { status: response.status, headers: response.headers });
    } catch (err) {
      release();
      throw err;
    }
  }
  let exporting = 0;

  async function buildExport(
    request: Request,
    subject: Subject & { actor: "player" | "server" },
    profile: { displayName?: string; provider?: string }
  ): Promise<Response> {
    const { project, playerId } = subject;
    const owner = project.ownerId;
    const root = subject.actor === "server" ? `/api/server/players/${encodeURIComponent(playerId)}` : "/api/player";
    const types = entityTypesOf((await policyOf(owner)).policy);
    const registered = new Map((entities ? await entities.list(owner, playerId) : []).map((record) => [record.entityId, record]));
    /**
     * Where an entity's files download from: the player's own, or a registered entity of a type the project
     * still declares. Anything else (what a deleted account's entity left under the root) has no route.
     */
    const filesBase = (entity: string) => {
      if (entity === PLAYER_ENTITY) return `${root}/files`;
      const record = registered.get(entity);
      return record && types.some((t) => t.name === record.type) ? `${root}/entities/${record.type}/${entity}/files` : null;
    };

    /** What is held for one entity, as the caller may see it. */
    const held = async (entity: string) => {
      const entries = [];
      for (const entry of await data.list(owner, playerId, entity)) {
        if ((await accessTo(subject, "data", entry.key)) !== "none") entries.push(dataResponse(entry));
      }
      const fileList = [];
      const base = filesBase(entity);
      for (const file of await files.list(owner, playerId, entity)) {
        if ((await accessTo(subject, "files", file.name)) === "none") continue;
        fileList.push(base ? { ...file, download: `${base}/${file.name}` } : file);
      }
      // Every period held, of every stat: what is held, not only what a leaderboard shows today.
      const statValues = (await statsStore.list(owner, playerId, entity)).map(statValueResponse);
      // Every stack stored, whatever the catalog says of it now (a timed item that ran out too, with its time).
      const stacks = (await inventory.list(owner, playerId, entity)).map((s) => ({
        item: s.item,
        count: s.count,
        updatedAt: s.updatedAt,
        expiresAt: s.expiresAt,
        // What of it is held from a trade, while it is.
        ...(s.held && s.heldUntil && holdRuns(s.heldUntil) ? { held: s.held, heldUntil: s.heldUntil } : {}),
        // An instanced stack's instances, data and all.
        ...(s.instances ? { instances: s.instances.map(instanceResponse) } : {}),
      }));
      // The whole history kept (at most MAX_INVENTORY_HISTORY entries), and the purchases counted for limits.
      const inventoryHistory = (await inventory.history(owner, playerId, { limit: MAX_INVENTORY_HISTORY }, entity)).map(historyResponse);
      const purchaseCounts = (await inventory.purchases(owner, playerId, entity)).map(({ item, period, count, updatedAt }) => ({ item, period, count, updatedAt }));
      // Every season tier claimed, of every season (one no longer in the catalog too).
      const seasonClaims = (await inventory.claims(owner, playerId, entity)).map(({ season, tier, track, claimedAt }) => ({ season, tier, track, claimedAt }));
      return { data: entries, files: fileList, stats: statValues, inventory: stacks, inventoryHistory, purchaseCounts, seasonClaims };
    };
    const own = await held(PLAYER_ENTITY);
    // Every entity under the root: those the registry names, and anything the stores hold under another id.
    const others = new Set([
      ...registered.keys(),
      ...(await data.entities(owner, playerId)),
      ...(await files.entities(owner, playerId)),
      ...(await statsStore.entities(owner, playerId)),
      ...(await inventory.entities(owner, playerId)),
    ]);
    others.delete(PLAYER_ENTITY);
    const exported = [];
    for (const entity of [...others].sort()) {
      const record = registered.get(entity);
      // A player gets what their client can see, and only what is their own account's: a registered entity of
      // a type the policy declares and opens to players' clients. Not one of a type that was removed, is closed
      // ("none") or cannot be known (a policy nobody can read declares none); and nothing under an id the
      // registry does not name, which is what a previous account's entity left (kept by a `retain` rule).
      if (subject.actor === "player") {
        const type = record ? types.find((t) => t.name === record.type) : undefined;
        if (!type || type.player === "none") continue;
      }
      const described = record
        ? { type: record.type, name: record.name, createdAt: record.createdAt, ...(record.renamedAt ? { renamedAt: record.renamedAt } : {}) }
        : {};
      exported.push({ entityId: entity, ...described, ...(await held(entity)) });
    }
    const leaderboardName = await statsStore.getDisplayName(project.ownerId, playerId);
    // The player's own side: friends, requests both ways, and whom they blocked. Others' blocks of them are not
    // theirs to see, and are deleted with them.
    const friendList = await friends.list(project.ownerId, playerId);
    // Their blocks of accounts deleted since: theirs, named by no id, so only how many.
    const keptBlocks = await friends.keptBlocks(project.ownerId, playerId);
    // Every trade offer naming them, sent or received: also those their own block hides from their list and those
    // beyond the newest received they are shown; and what they sent today of items with a daily limit.
    const at = now().toISOString();
    const offers = await inventory.trades(project.ownerId, playerId, { at, settled: 0, all: true });
    const trades = {
      incoming: offers.incoming.map((o) => tradeResponse(o, at)),
      outgoing: offers.outgoing.map((o) => tradeResponse(o, at)),
      settled: offers.settled.map((o) => tradeResponse(o, at)),
    };
    const tradeCounts = await inventory.tradeCounts(project.ownerId, playerId);
    // Every payment order of theirs, newest first: what they bought, where, what it granted and what a refund left owed.
    const orders = (await inventory.ordersOf(project.ownerId, { at, playerId, limit: Number.MAX_SAFE_INTEGER })).map(studioOrder);
    // The names their entities hold in pools of unique names, and old names still kept for them after a rename.
    // Entities' names apart from the player's own: on a backend whose sign-in shares the stores' database both are in one
    // table, and the account's come from the sign-in either way.
    const entityNames = (entities ? await entities.names(project.ownerId, playerId) : []).filter((n) => n.pool !== PLAYER_NAME_POOL);
    const accountNames = identity.accounts ? await identity.accounts.nameRecord(project, playerId) : null;

    // What the log holds about this player is part of what is held about them.
    const subjectHash = privacySubject(project.ownerId, playerId);
    const previous = await privacy.list(project.ownerId, { subject: subjectHash, limit: MAX_PRIVACY_PAGE });
    // One record per player per hour is enough to show exports happen; a client
    // exporting in a loop must not grow the log by a row per request.
    const last = previous.find((r) => r.action === "data_exported");
    const exportedAt = now();
    if (!last || exportedAt.getTime() - Date.parse(last.at) >= EXPORT_RECORD_EVERY_MS) {
      await record(project.ownerId, {
        action: "data_exported",
        actor: subject.actor,
        subject: subjectHash,
        at: exportedAt.toISOString(),
        retained: null,
      });
    }

    // Written out as it is sent (`jsonStream`): never one string of the whole export on top of what it holds.
    return streamedJson(
      {
        format: "purrnet-backend-player-export",
        version: 1,
        exportedAt: exportedAt.toISOString(),
        projectId: project.projectId,
        scope: project.scope,
        // With the backend's own sign-in: when the player last renamed themselves, and the display names they claim or
        // keep (`nameClaims`, as `entityNames`), each there only when there is one.
        player: {
          playerId,
          ...profile,
          ...(accountNames?.renamedAt ? { renamedAt: accountNames.renamedAt } : {}),
          ...(accountNames && accountNames.names.length > 0 ? { nameClaims: accountNames.names } : {}),
        },
        data: own.data,
        files: own.files,
        stats: own.stats,
        // Every stack the player holds (`item`, `count`, `updatedAt`); each entity's own are under `entities`.
        inventory: own.inventory,
        // Every change of the player's own inventory still kept, newest first, and their purchases counted for limits.
        inventoryHistory: own.inventoryHistory,
        purchaseCounts: own.purchaseCounts,
        // Every season tier the player claimed, free and premium apart.
        seasonClaims: own.seasonClaims,
        ...(exported.length > 0 ? { entities: exported } : {}),
        // Names claimed by their entities (`pool`, the compared `key`, `entityId`, `claimedAt`, `reservedUntil` for an
        // old name still kept for them): there only when there is one.
        ...(entityNames.length > 0 ? { entityNames } : {}),
        // The name the player is shown under on leaderboards, as last seen at sign-in; null when never stored.
        leaderboardName,
        friends: friendList,
        keptBlocks,
        // Trade offers they sent or received (`TRADE_KEEP_DAYS` after they settled), and today's daily-limit counts.
        trades,
        tradeCounts,
        orders,
        // The code that finds them (`XXXXX-XXXXX`), or null when they never had one.
        friendCode: shownFriendCode(await friends.code(project.ownerId, playerId)),
        // A game server's ban of their id in force now (null: for good), or null when there is none.
        ban: await banOf(project.ownerId, playerId),
        // Their events waiting for the studio's rules: gone once delivered or given up.
        events: { pending: await pendingEventsOf(project.ownerId, playerId) },
        // What hosted calls for them logged, newest first, as kept (seven days, at most the newest 200).
        functionLogs: await functionLogs.list(project.ownerId, playerId, MAX_LOGS_PER_SUBJECT),
        // Old accounts (PlayFab, ...) the studio carried over to them: source, old id, new entity ids.
        imports: await importsOf(project, playerId),
        // Earlier deletions and exports of this player in this project and scope, newest first.
        requests: previous.map(({ action, actor, at }) => ({ action, actor, at })),
        // Their events in the project's Telemetry, which the website holds: "preparing" until its job has made the
        // copy, then "ready" with a download link (export again to get it). Null without Telemetry (local identity).
        telemetry: await telemetryExportFor(request, subject),
      },
      200,
      { "content-disposition": 'attachment; filename="player-data.json"' }
    );
  }

  /**
   * The Telemetry part of a player's export, asked of the website with the request's own credentials and the same
   * rule as the account's deletion (the player's session, or the secret key naming them). The rest of the export
   * never waits on it failing: the website not answering is `unavailable`, to ask again later.
   */
  async function telemetryExportFor(
    request: Request,
    subject: Subject & { actor: "player" | "server" }
  ): Promise<TelemetryExport | null> {
    const credentials = presented.get(request);
    if (!identity.exportTelemetry || !credentials) return null;
    try {
      const answer = await identity.exportTelemetry({
        apiKey: credentials.apiKey,
        scope: credentials.scope,
        sessionToken: subject.actor === "player" ? credentials.sessionToken : null,
        playerId: subject.playerId,
      });
      if (isFailure(answer)) {
        console.warn(`[backend] export: the Telemetry part could not be asked for (${answer.status})`);
        return { status: "unavailable" };
      }
      return answer;
    } catch {
      return { status: "unavailable" };
    }
  }

  /**
   * Removes the bytes of objects no entry points at any more (`PendingObject`), each confirmed by storage before it
   * is forgotten; one that fails stays queued for the next sweep. Resolves to how many were removed and how many
   * failed. `project` is the objects' own when known (a deletion); otherwise it is read from each owner id.
   */
  async function removeObjects(pending: PendingObject[], project?: ProjectContext): Promise<{ removed: number; failed: number }> {
    const remove = storage.delStrict ? (keys: string[]) => storage.delStrict!(keys) : (keys: string[]) => storage.del(keys);
    const done: string[] = [];
    let failed = 0;
    await Promise.all(
      pending.map(async (p) => {
        const owner = OWNER_RE.exec(p.ownerId);
        // A row from before scopes (owner `project:<id>`, which a purge reaches: `projectOwnerRange`) has its key in the
        // default scope, the one scope there was; without this its object stayed queued and a teardown never finished
        //. No row of this service was ever written so (owner ids were
        // scoped from the first commit): if one came from elsewhere with bytes under another key, those are left for
        // the pass over old versions (`npm run prune-versions`), which finds every key no index row points at.
        const unscoped = owner ? null : PRE_SCOPE_OWNER_RE.exec(p.ownerId);
        const where =
          project ??
          (owner
            ? { projectId: owner[1], scope: owner[2], ownerId: p.ownerId }
            : unscoped
              ? { projectId: unscoped[1], scope: DEFAULT_SCOPE, ownerId: p.ownerId }
              : null);
        if (!where) {
          failed++;
          return;
        }
        try {
          await remove([objectKey(where, p.playerId, filePath(p.entityId, p.name), p.objectId)]);
          done.push(p.id);
        } catch {
          // Storage's message may name the key (a project and a player hash): the log gets neither.
          failed++;
        }
      })
    );
    if (done.length > 0) await files.objectsRemoved(done);
    return { removed: done.length, failed };
  }

  /**
   * Removes every object of the player that no entry points at any more, whatever its due time (an account's
   * deletion: in-flight uploads of the account are refused anyway, and the reservation of one still sending its bytes is
   * held as a cancellation the sweep removes again once no upload can complete: `pendingObjects`). Throws
   * `storage_unavailable` (503) while any is left, so the deletion is never answered as done with the player's bytes still stored; every one stays queued.
   */
  async function removePlayerObjects(project: ProjectContext, playerId: string, deletion?: DeletionFence): Promise<void> {
    // First whatever is queued, held or not; then, as the sweep would, the cancellations whose upload can no longer land.
    for (const at of [undefined, now().toISOString()]) {
      for (;;) {
        const pending = await files.pendingObjects({ ownerId: project.ownerId, playerId, limit: 100, deletion, ...(at ? { at } : {}) });
        if (pending.length === 0) break;
        const { failed } = await removeObjects(pending, project);
        if (failed > 0) {
          throw new HttpError(503, "Our file storage did not remove all of the player's files yet, so the deletion is not done: send the request again in 5 s", {
            code: "storage_unavailable",
          }, { "retry-after": "5" });
        }
      }
    }
    // An upload cancelled while its bytes were on the way may still land them until its reservation runs out: the
    // deletion is not done until they are removed after that. Sent again then, it
    // removes them itself.
    const heldUntil = await files.heldUntil(project.ownerId, playerId);
    if (heldUntil !== null) {
      const wait = Math.min(Math.max(Math.ceil((Date.parse(heldUntil) - now().getTime()) / 1000) + 1, 1), Math.ceil(UPLOAD_RESERVATION_MS / 1000) + 1);
      throw new HttpError(503, `An upload of the player's was still on its way when the deletion began, so the deletion is not done until its bytes are removed too: send the request again in ${wait} s`, {
        code: "file_removal_pending",
      }, { "retry-after": String(wait) });
    }
  }

  /** Removes due objects of every player (main.ts calls it on a timer). Resolves to how many were removed. */
  async function removeDueObjects(): Promise<number> {
    let removed = 0;
    for (let round = 0; round < 10; round++) {
      const pending = await files.pendingObjects({ at: now().toISOString(), limit: 100 });
      if (pending.length === 0) break;
      const result = await removeObjects(pending);
      removed += result.removed;
      // What failed is tried again by the next sweep, not in a loop now.
      if (result.failed > 0) break;
    }
    return removed;
  }

  /**
   * Right after a request removed or replaced one of the player's files: its old object, due now, goes at once
   * (another upload's reservation is not due, and is left alone). A failure is the sweep's to finish; the request
   * already did what it was asked.
   */
  async function removeObjectsNow(project: ProjectContext, playerId: string): Promise<void> {
    try {
      const pending = await files.pendingObjects({ ownerId: project.ownerId, playerId, at: now().toISOString(), limit: 100 });
      if (pending.length > 0) await removeObjects(pending, project);
    } catch (err) {
      console.error("[backend] removing a replaced file's bytes failed; the sweep tries again:", err instanceof Error ? err.message : err);
    }
  }

  // --- /api/lobby/auth: the website's sign-in contract --------------------

  async function auth(request: Request, info: RequestInfo): Promise<Response> {
    if (request.method === "GET") {
      const { player } = await requirePlayer(request);
      return json({
        playerId: player.playerId,
        displayName: player.displayName,
        provider: player.provider,
        expiresAt: player.expiresAt,
      });
    }
    if (request.method !== "POST") throw methodNotAllowed("GET", "POST");

    await spend(`auth:${networkKey(info.address)}`, limits.authPerMinute);
    const { project, keyType } = await resolve(request);
    // Only a game's keys sign players in: a secret key may, as at the website; an admin key or a support grant never.
    if (keyType !== "public" && keyType !== "secret") requirePublicKey(keyType);
    if (!identity.accounts) {
      throw new HttpError(404, "Players sign in at the PurrNet website (POST /api/lobby/auth); use that session token here.", {
        code: "managed_by_website",
      });
    }
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["provider", "credentials"]);
    const provider = body.provider;
    if (typeof provider !== "string" || !provider || provider.length > 32) {
      throw new HttpError(400, PROVIDER_FIELD_MESSAGE, { code: "invalid_body", field: "provider" });
    }
    const credentials = body.credentials ?? {};
    if (typeof credentials !== "object" || credentials === null || Array.isArray(credentials)) {
      throw new HttpError(400, CREDENTIALS_FIELD_MESSAGE, { code: "invalid_body", field: "credentials" });
    }
    // A banned player gets no session (the website's own sign-in is the website's; its sessions meet `requirePlayer`).
    const session = await identity.accounts.signIn(project, provider, credentials as Record<string, unknown>, {
      admit: async (playerId) => {
        const ban = await banOf(project.ownerId, playerId);
        if (ban) throw playerBanned(ban);
      },
      names: await playerNamingOf(project.ownerId),
    });
    if (isFailure(session)) throw new HttpError(session.status, session.error, session.code ? { code: session.code } : {});
    return json(session);
  }

  // --- /api/lobby/auth/links: the website's account-link contract -------------

  /** The signed-in player's sign-in methods: list, add one (proven in the same request), remove one. */
  async function links(request: Request, info: RequestInfo): Promise<Response> {
    // Proving another identity is a sign-in attempt and is budgeted like one.
    if (request.method === "POST") await spend(`auth:${networkKey(info.address)}`, limits.authPerMinute);
    const { project, player } = await requirePlayer(request);
    const accounts = identity.accounts;
    if (!accounts) {
      throw new HttpError(404, "Sign-in methods are managed at the PurrNet website (/api/lobby/auth/links).", { code: "managed_by_website" });
    }

    if (request.method === "GET") return json({ links: await accounts.listLinks(project, player.playerId) });

    if (request.method === "POST") {
      const body = await readJsonObject(request, limits.maxJsonBodyBytes);
      onlyFields(body, ["provider", "credentials"]);
      const provider = body.provider;
      if (typeof provider !== "string" || !provider || provider.length > 32) {
        throw new HttpError(400, PROVIDER_FIELD_MESSAGE, { code: "invalid_body", field: "provider" });
      }
      const credentials = body.credentials ?? {};
      if (typeof credentials !== "object" || credentials === null || Array.isArray(credentials)) {
        throw new HttpError(400, CREDENTIALS_FIELD_MESSAGE, { code: "invalid_body", field: "credentials" });
      }
      const linked = await accounts.link(project, player.playerId, provider, credentials as Record<string, unknown>);
      if (isFailure(linked)) throw new HttpError(linked.status, linked.error, linked.code ? { code: linked.code } : {});
      return json({ linked, links: await accounts.listLinks(project, player.playerId) });
    }

    if (request.method === "DELETE") {
      const body = await readJsonObject(request, limits.maxJsonBodyBytes);
      onlyFields(body, ["identityId"]);
      if (typeof body.identityId !== "string" || !body.identityId || body.identityId.length > 200) {
        throw new HttpError(400, "identityId is required: the id of one of the player's sign-in methods, as GET /api/lobby/auth/links lists them", {
          code: "invalid_body",
          field: "identityId",
        });
      }
      const unlinked = await accounts.unlink(project, player.playerId, body.identityId);
      if (isFailure(unlinked)) throw new HttpError(unlinked.status, unlinked.error, unlinked.code ? { code: unlinked.code } : {});
      return json({ unlinked, links: await accounts.listLinks(project, player.playerId) });
    }

    throw methodNotAllowed("GET", "POST", "DELETE");
  }

  // --- /api/player ---------------------------------------------------------

  async function account(request: Request): Promise<Response> {
    // A banned player may still delete their account; it lifts nothing.
    const { project, player } = await requirePlayer(request, { whileBanned: request.method === "DELETE" });

    if (request.method === "GET") {
      return json({ playerId: player.playerId, displayName: player.displayName, provider: player.provider });
    }

    if (request.method === "PATCH") {
      if (!identity.accounts) throw new HttpError(501, "Account changes are made at the PurrNet website", { code: "managed_by_website" });
      const body = await readJsonObject(request, limits.maxJsonBodyBytes);
      onlyFields(body, ["displayName"]);
      if (!(await playerNamingOf(project.ownerId)).selfRename) {
        throw new HttpError(403, 'In this game only the game\'s server renames a player (the access policy\'s players.rename is "server")', {
          code: "server_only",
        });
      }
      const displayName = await renamePlayer(project, player.playerId, body.displayName, true);
      if (displayName === null) throw new HttpError(404, "There is no such account", { code: "not_found" });
      return json({ playerId: player.playerId, displayName, provider: player.provider });
    }

    if (request.method === "DELETE") {
      return deletePlayer(request, { project, playerId: player.playerId, entityId: PLAYER_ENTITY, actor: "player" });
    }

    throw methodNotAllowed("GET", "PATCH", "DELETE");
  }

  // --- names: checks, lookups and a studio's view ----------------------------

  /**
   * The pool a name is asked about and its key: a player's display name (no `type`), or a name of an entity type the
   * subject may know. `pool` is null when names there may repeat.
   */
  async function namePoolFor(subject: Subject, value: unknown, typeName: string | null): Promise<{ pool: string | null; key: string; name: string }> {
    if (typeName === null) {
      const name = cleanDisplayName(value);
      const key = nameKey(name);
      if (key === "") {
        throw new HttpError(400, "displayName must have something to show: it is only invisible characters", { code: "invalid_display_name", field: "name" });
      }
      if (!identity.accounts) throw new HttpError(501, "Players' names are kept at the PurrNet website", { code: "managed_by_website" });
      return { pool: (await playerNamingOf(subject.project.ownerId)).unique ? PLAYER_NAME_POOL : null, key, name };
    }
    const type = await entityTypeFor(subject, typeName);
    const name = entityNameOf(value);
    return { pool: namePoolOf(type), key: nameKey(name), name };
  }

  /** Who holds a name of a pool now, whatever pool it is. */
  async function nameHolderOf(project: ProjectContext, pool: string, key: string, at: string): Promise<NameHolder | null> {
    if (pool !== PLAYER_NAME_POOL) return registryOf().nameHolder(project.ownerId, pool, key, at);
    const held = await identity.accounts!.nameHolder(project, key, at);
    return held ? { playerId: held.playerId, entityId: held.entityId, reservedUntil: held.reservedUntil } : null;
  }

  /**
   * `GET /api/player/name-check?name=<name>[&type=<type>[&entityId=<id>]]`: whether the player could give this name now,
   * as a display name or to an entity of the type (`entityId`: the entity being renamed). `{ name, unique, available }`
   * and nothing of who holds it. Spends the player's name lookups (`nameLookupsPerMinute`).
   */
  async function nameCheck(request: Request): Promise<Response> {
    if (request.method !== "GET") throw methodNotAllowed("GET");
    const { project, player } = await requirePlayer(request);
    const query = queryOf(request, ["name", "type", "entityId"]);
    const subject: Subject = { project, playerId: player.playerId, entityId: PLAYER_ENTITY, actor: "player" };
    const { pool, key, name } = await namePoolFor(subject, query.get("name") ?? "", query.get("type"));
    if (pool === null) return json({ name, unique: false, available: true });
    await spend(`name-lookups:${project.ownerId}:${player.playerId}`, limits.nameLookupsPerMinute);
    const at = now().toISOString();
    const holder = await nameHolderOf(project, pool, key, at);
    const asking = query.get("type") === null ? PLAYER_ENTITY : (query.get("entityId") ?? "");
    // Free as a rename would find it: nobody's, the asker's own reservation, or the very holder asking.
    const available =
      holder === null || (holder.playerId === player.playerId && (holder.reservedUntil !== null || holder.entityId === asking));
    return json({ name, unique: true, available });
  }

  /**
   * `GET /api/players/by-name/<name>`: the player holding exactly this display name, `{ playerId, displayName }`, when the
   * studio lets players find each other by name (`players.findByName`, with unique names). A name nobody holds, or one
   * only kept for a player after a rename, finds nobody (`not_found`). Spends the player's name lookups.
   */
  async function findPlayerByName(request: Request, typed: string): Promise<Response> {
    if (request.method !== "GET") throw methodNotAllowed("GET");
    const { project, player } = await requirePlayer(request);
    queryOf(request, []);
    if (!identity.accounts) throw new HttpError(501, "Players' names are kept at the PurrNet website", { code: "managed_by_website" });
    const players = (await policyOf(project.ownerId)).policy.players;
    if (!players?.uniqueNames || !players.findByName) {
      throw new HttpError(403, "This game does not let players find each other by name (the access policy's players.findByName): use a friend code", {
        code: "find_by_name_off",
      });
    }
    const { key } = await namePoolFor({ project, playerId: player.playerId, entityId: PLAYER_ENTITY, actor: "player" }, typed, null);
    await spend(`name-lookups:${project.ownerId}:${player.playerId}`, limits.nameLookupsPerMinute);
    const held = await identity.accounts.nameHolder(project, key, now().toISOString());
    if (held === null || held.reservedUntil !== null) {
      throw new HttpError(404, "No player in this game goes by this name", { code: "not_found" });
    }
    return json({ playerId: held.playerId, displayName: held.displayName });
  }

  /**
   * `GET`, `DELETE /api/server/names?name=<name>[&type=<type>]` (secret key, never a function's grant): who holds a name,
   * for a studio's moderation, `{ pool, holder }` (`holder.entityId` null for a player's own name); DELETE frees a name
   * kept for a player after a rename. A name in use is freed by renaming its holder, never here (`name_in_use`).
   */
  async function serverNames(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "DELETE") throw methodNotAllowed("GET", "DELETE");
    const project = await requireSecretKey(request);
    const query = queryOf(request, ["name", "type"]);
    const subject: Subject = { project, playerId: "", entityId: PLAYER_ENTITY, actor: "server" };
    const typeName = query.get("type");
    const { pool, key } = await namePoolFor(subject, query.get("name") ?? "", typeName);
    const shownPool = pool ?? (typeName === null ? PLAYER_NAME_POOL : `type:${typeName}`);
    const holder = pool === null ? null : await nameHolderOf(project, pool, key, now().toISOString());
    const shown = holder && { playerId: holder.playerId, entityId: holder.entityId === PLAYER_ENTITY ? null : holder.entityId, reservedUntil: holder.reservedUntil };
    if (request.method === "GET") return json({ pool: shownPool, holder: shown });

    await readNoFields(request);
    if (pool === null || holder === null) throw new HttpError(404, "Nobody holds this name", { code: "not_found" });
    if (holder.reservedUntil === null) {
      throw new HttpError(409, "This name is in use: rename its holder to free it; only a name kept after a rename is freed here", {
        code: "name_in_use",
      });
    }
    const released =
      pool === PLAYER_NAME_POOL
        ? await identity.accounts!.releaseReservation(project, holder.playerId, key)
        : await registryOf().releaseReservation(project.ownerId, holder.playerId, pool, key);
    if (!released) throw new HttpError(404, "Nobody holds this name", { code: "not_found" });
    return json({ pool: shownPool, released: true });
  }

  /**
   * `PATCH /api/server/players/<id>` `{ displayName, charge? }`: a server renames a player. Free of the rename cooldown
   * unless it charges (`charge: true`: counted as the player's own rename). Unique names hold as for the player.
   */
  async function serverRenamePlayer(request: Request, subject: Subject & { actor: "server" }): Promise<Response> {
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["displayName", "charge"]);
    if (body.charge !== undefined && typeof body.charge !== "boolean") {
      throw new HttpError(400, "charge must be true or false, or left out (a server's rename is free of the cooldown unless it is true)", {
        code: "invalid_charge",
        field: "charge",
      });
    }
    const displayName = await renamePlayer(subject.project, subject.playerId, body.displayName, body.charge === true);
    if (displayName === null) throw new HttpError(404, "No player with this id in this project and scope", { code: "not_found" });
    return json({ playerId: subject.playerId, displayName });
  }

  // --- /api/player/data ----------------------------------------------------

  /** A value as the publisher's shared data answers it: no visibility, it is everyone's in the publisher's games. */
  function valueResponse(entry: DataEntry) {
    return { key: entry.key, value: JSON.parse(entry.value) as unknown, version: entry.version, updatedAt: entry.updatedAt };
  }

  /** A player's value, as every route that reads or writes one answers it, whoever asks. */
  function dataResponse(entry: DataEntry) {
    return { ...valueResponse(entry), visibility: entry.visibility };
  }

  /** A `visibility` as given: absent (keep what is stored), or exactly "owner" or "public". */
  function checkVisibility(value: unknown, extra: Record<string, unknown> = {}): Visibility | undefined {
    if (value === undefined) return undefined;
    if (value === "owner" || value === "public") return value;
    const where = typeof extra.index === "number" ? `Operation ${extra.index}: ` : "";
    throw new HttpError(400, `${where}visibility must be "owner" or "public"`, { code: "invalid_visibility", field: "visibility", ...extra });
  }

  /** Why a value was refused for its size: its own size (the caller's) and the limit, and where large things go. */
  function valueTooLarge(bytes: number, prefix = ""): string {
    return `${prefix}${prefix ? "the" : "The"} value is ${bytes} bytes as JSON, over the limit of ${limits.maxDataValueBytes}: split it over several keys, or store it as a file`;
  }

  /**
   * The body of a write of one value: `{ value, ifVersion?, visibility? }`, bounded and checked. `visibility`
   * only where values have one (a player's, not the publisher's shared data).
   */
  async function readValueWrite(
    request: Request,
    options: { visibility: boolean }
  ): Promise<{ value: string; ifVersion: number | undefined; visibility: Visibility | undefined }> {
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, options.visibility ? ["value", "ifVersion", "visibility"] : ["value", "ifVersion"]);
    if (body.value === undefined) {
      throw new HttpError(400, 'The body must be { "value": <any JSON> }, and value is missing', { code: "invalid_body", field: "value" });
    }
    const visibility = checkVisibility(body.visibility);
    const value = JSON.stringify(body.value);
    if (Buffer.byteLength(value) > limits.maxDataValueBytes) {
      throw new HttpError(413, valueTooLarge(Buffer.byteLength(value)), { code: "value_too_large", max_bytes: limits.maxDataValueBytes });
    }
    return { value, ifVersion: checkIfVersion(body.ifVersion, 0), visibility };
  }

  /**
   * The body of a change to several values: `{ operations: [...] }`, each
   * `{ op: "set", key, value, ifVersion?, visibility? }` or `{ op: "delete", key, ifVersion? }`.
   * Checked whole before anything is done; a refusal names the operation. `visibility` only where values have
   * one (a player's, not project data).
   */
  async function readBatch(request: Request, options: { visibility: boolean } = { visibility: true }): Promise<DataOperation[]> {
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["operations"]);
    const list = body.operations;
    if (!Array.isArray(list) || list.length === 0) {
      throw new HttpError(400, 'The body must be { "operations": [ ... ] } with at least one operation', { code: "invalid_body", field: "operations" });
    }
    if (list.length > MAX_BATCH_OPERATIONS) {
      throw new HttpError(400, `At most ${MAX_BATCH_OPERATIONS} operations per change, and this one has ${list.length}: split it into several`, {
        code: "too_many_operations",
        limit: MAX_BATCH_OPERATIONS,
      });
    }
    const seen = new Set<string>();
    return list.map((raw: unknown, index): DataOperation => {
      const invalid = (message: string) => new HttpError(400, `Operation ${index}: ${message}`, { code: "invalid_operation", index });
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw invalid("must be an object");
      const o = raw as Record<string, unknown>;
      if (o.op !== "set" && o.op !== "delete") throw invalid('op must be "set" or "delete"');
      const setFields = options.visibility ? ["op", "key", "value", "ifVersion", "visibility"] : ["op", "key", "value", "ifVersion"];
      onlyFields(o, o.op === "set" ? setFields : ["op", "key", "ifVersion"], { index });
      if (typeof o.key !== "string" || !NAME_RE.test(o.key)) {
        throw new HttpError(400, `Operation ${index}: invalid key: ${NAME_RULE}`, { code: "invalid_key", index });
      }
      const key = o.key;
      if (seen.has(key)) {
        throw new HttpError(400, `Operation ${index}: "${key}" appears twice in one change`, { code: "duplicate_key", index, key });
      }
      seen.add(key);
      const ifVersion = checkIfVersion(o.ifVersion, o.op === "delete" ? 1 : 0, { index, key });
      if (o.op === "delete") return { op: "delete", key, ifVersion };
      if (o.value === undefined) throw invalid('a "set" needs a value');
      const visibility = checkVisibility(o.visibility, { index, key });
      const value = JSON.stringify(o.value);
      if (Buffer.byteLength(value) > limits.maxDataValueBytes) {
        throw new HttpError(413, valueTooLarge(Buffer.byteLength(value), `Operation ${index}: `), {
          code: "value_too_large",
          max_bytes: limits.maxDataValueBytes,
          index,
          key,
        });
      }
      return { op: "set", key, value, ifVersion, ...(visibility ? { visibility } : {}) };
    });
  }

  /**
   * Deletes one value; with `?ifVersion=`, only if it is still the version the
   * caller read. Shared by the player, server and publisher routes.
   */
  async function deleteValue(
    request: Request,
    owner: string,
    playerId: string,
    entityId: string,
    key: string,
    maxKeys: number
  ): Promise<boolean> {
    const ifVersion = queryIfVersion(request);
    if (ifVersion === undefined) return data.delete(owner, playerId, key, entityId);
    const result = await data.apply(owner, playerId, [{ op: "delete", key, ifVersion }], { maxKeys }, entityId);
    if (result.ok) return result.results[0].op === "delete" && result.results[0].deleted;
    if (result.reason === "version_conflict") throw versionConflict(result.version);
    throw new Error("a delete was refused for the key limit");
  }

  function versionConflict(version: number, extra: Record<string, unknown> = {}): HttpError {
    const stored = version === 0 ? "nothing is stored" : `the stored value is at version ${version}`;
    return new HttpError(409, `The write was refused: ${stored}, not the ifVersion sent. Read it again, then write with its version`, {
      code: "version_conflict",
      ...extra,
      version,
    });
  }

  // --- publisher data: /api/publisher/data, /api/server/publisher/data, /api/admin/publisher/data ---

  /**
   * Values that belong to the studio's account, shared by all its games.
   * One handler for the three callers. A player reads everything not under
   * "private."; a game server reads all of it; only the admin key writes,
   * because what is written here is configuration that reaches every game
   * of the publisher, and a game server that is broken into must not be able
   * to change what the studio's other games are told.
   */
  async function publisherData(
    request: Request,
    project: ProjectContext,
    actor: "player" | "server" | "admin",
    key: string | undefined
  ): Promise<Response> {
    const owner = publisherOwner(project);
    const hidden = (name: string) => actor === "player" && name.startsWith(PUBLISHER_PRIVATE_PREFIX);

    if (key === undefined) {
      if (request.method !== "GET") throw methodNotAllowed("GET");
      const entries = await data.list(owner, PUBLISHER_SUBJECT);
      // Every game client reads this when it starts: one that already has it gets a 304 and no body.
      return conditionalJson(request, { entries: entries.filter((entry) => !hidden(entry.key)).map(valueResponse) });
    }
    if (!NAME_RE.test(key)) {
      throw new HttpError(400, `Invalid key: ${NAME_RULE}`, { code: "invalid_key" });
    }

    if (request.method === "GET") {
      // Hidden from players is answered exactly like absent.
      const entry = hidden(key) ? null : await data.get(owner, PUBLISHER_SUBJECT, key);
      if (!entry) throw new HttpError(404, "No such key", { code: "not_found" });
      return conditionalJson(request, valueResponse(entry));
    }
    if (actor !== "admin") throw methodNotAllowed("GET");

    if (request.method === "PUT") {
      const { value, ifVersion } = await readValueWrite(request, { visibility: false });
      const result = await data.set(owner, PUBLISHER_SUBJECT, key, value, { ifVersion, maxKeys: limits.maxPublisherKeys });
      if (result.ok) {
        // The key's name and where, never the value or the admin key.
        console.log(`[backend] admin: publisher data "${key}" of ${owner} was written from ${project.projectId}`);
        await recordChange(request, project, owner, { area: "publisher_data", action: "written", key });
        return json(valueResponse(result.entry));
      }
      if (result.reason === "version_conflict") {
        throw versionConflict(result.version);
      }
      throw new HttpError(403, `This publisher's shared data already has ${limits.maxPublisherKeys} keys, the most it may hold: delete one first`, {
        code: "key_limit",
        limit: limits.maxPublisherKeys,
      });
    }

    if (request.method === "DELETE") {
      const deleted = await deleteValue(request, owner, PUBLISHER_SUBJECT, PLAYER_ENTITY, key, limits.maxPublisherKeys);
      if (deleted) {
        console.log(`[backend] admin: publisher data "${key}" of ${owner} was deleted from ${project.projectId}`);
        await recordChange(request, project, owner, { area: "publisher_data", action: "deleted", key });
      }
      return json({ deleted });
    }

    throw methodNotAllowed("GET", "PUT", "DELETE");
  }

  // --- project data: /api/project/data, /api/server/project/data, /api/admin/project/data ---

  /**
   * One game's shared state (PlayFab's title data and title internal data): a global XP boost, an event's end, a
   * kill switch. One handler for the three callers. A player reads everything not under "private."; the game's
   * servers read and write all of it, since it is state the game changes while it runs (not configuration: it
   * opens nothing and the access policy never reads it); the admin key reads and writes it too, and only its
   * changes go into the configuration history. Writes take `ifVersion`, and a server's batch is all or none, so
   * two servers changing one value never lose a change.
   */
  async function projectData(
    request: Request,
    project: ProjectContext,
    actor: "player" | "server" | "admin",
    key: string | undefined
  ): Promise<Response> {
    const owner = project.ownerId;
    const hidden = (name: string) => actor === "player" && name.startsWith(PROJECT_PRIVATE_PREFIX);
    const keyLimit = () =>
      new HttpError(403, `This project's shared data already has ${limits.maxProjectDataKeys} keys in this scope, the most it may hold: delete one first`, {
        code: "key_limit",
        limit: limits.maxProjectDataKeys,
      });
    const recorded = async (action: "written" | "deleted", name: string) => {
      if (actor !== "admin") return;
      // The key's name and where, never the value or the admin key.
      console.log(`[backend] admin: project data "${name}" of ${owner} was ${action}`);
      await recordChange(request, project, owner, { area: "project_data", action, key: name });
    };

    if (key === undefined) {
      if (request.method === "POST" && actor === "server") {
        const operations = await readBatch(request, { visibility: false });
        if (operations.length > 1) {
          const budget = budgetOf({ project, playerId: "", entityId: PLAYER_ENTITY, actor: "server" });
          await spend(budget.name, budget.limit, operations.length - 1);
        }
        const result = await data.apply(owner, PROJECT_SUBJECT, operations, { maxKeys: limits.maxProjectDataKeys });
        if (result.ok) {
          return json({
            results: result.results.map((r) =>
              r.op === "set" ? { op: "set", ...valueResponse(r.entry) } : { op: "delete", key: r.key, deleted: r.deleted }
            ),
          });
        }
        if (result.reason === "version_conflict") {
          throw versionConflict(result.version, { index: result.index, key: operations[result.index].key });
        }
        throw keyLimit();
      }
      if (request.method !== "GET") throw actor === "server" ? methodNotAllowed("GET", "POST") : methodNotAllowed("GET");
      const entries = await data.list(owner, PROJECT_SUBJECT);
      // Every client may read this when it starts or polls: one that already has it gets a 304 and no body.
      return conditionalJson(request, { entries: entries.filter((entry) => !hidden(entry.key)).map(valueResponse) });
    }
    if (!NAME_RE.test(key)) {
      throw new HttpError(400, `Invalid key: ${NAME_RULE}`, { code: "invalid_key" });
    }

    if (request.method === "GET") {
      // Hidden from players is answered exactly like absent.
      const entry = hidden(key) ? null : await data.get(owner, PROJECT_SUBJECT, key);
      if (!entry) throw new HttpError(404, "No such key", { code: "not_found" });
      return conditionalJson(request, valueResponse(entry));
    }
    if (actor === "player") throw methodNotAllowed("GET");

    if (request.method === "PUT") {
      const { value, ifVersion } = await readValueWrite(request, { visibility: false });
      const result = await data.set(owner, PROJECT_SUBJECT, key, value, { ifVersion, maxKeys: limits.maxProjectDataKeys });
      if (result.ok) {
        await recorded("written", key);
        return json(valueResponse(result.entry));
      }
      if (result.reason === "version_conflict") throw versionConflict(result.version);
      throw keyLimit();
    }

    if (request.method === "DELETE") {
      const deleted = await deleteValue(request, owner, PROJECT_SUBJECT, PLAYER_ENTITY, key, limits.maxProjectDataKeys);
      if (deleted) await recorded("deleted", key);
      return json({ deleted });
    }

    throw methodNotAllowed("GET", "PUT", "DELETE");
  }

  // --- legacy imports: /api/server/imports/<source>/<legacyId>, /api/server/players/<id>/imports/<source>/<legacyId> ---

  /** A source and an old account's id from a path, checked. */
  function legacyOf(source: string, legacyId: string): { source: string; legacyId: string } {
    if (!IMPORT_SOURCE_RE.test(source)) {
      throw new HttpError(400, "Invalid source: 1-32 lower-case letters, digits or -, e.g. playfab", { code: "invalid_import_source" });
    }
    if (!LEGACY_ID_RE.test(legacyId)) {
      throw new HttpError(400, "Invalid legacy id: 1-128 letters, digits, . _ -", { code: "invalid_legacy_id" });
    }
    return { source, legacyId };
  }

  /** What the ledger holds about one old account once a player took it. */
  type ImportClaim = { playerId: string; state: "applying" | "applied"; entities: Record<string, string>; claimedAt: string; appliedAt: string | null };

  async function readLedger(project: ProjectContext, source: string, legacyId: string) {
    const owner = importLedgerOwner(project);
    const subject = legacySubject(source, legacyId);
    const [bundle, claim] = await Promise.all([deps.data.get(owner, subject, "bundle"), deps.data.get(owner, subject, "claim")]);
    return { bundle, claim, claimValue: claim ? (JSON.parse(claim.value) as ImportClaim) : null };
  }

  /**
   * A ledger write that names a player: noted for that player like every write for them (refused while their
   * account is being deleted; removed by its write id if it lands after, `removeLate`).
   */
  function ledgerWrite(project: ProjectContext, playerId: string, subject: string, key: string, value: string, ifVersion: number, credit?: number) {
    const owner = importLedgerOwner(project);
    const write = (fence: WriteFence) =>
      deps.data
        .set(owner, subject, key, value, { ifVersion, maxKeys: 8, writeId: fence.writeId, project: boundWith(credit) })
        .catch((err) => projectDataRefused(err, owner));
    return noted(project.ownerId, playerId, write, (result): Written[] =>
      result === undefined || result.ok ? [{ kind: "imports", subject, name: key }] : []
    );
  }

  /**
   * The player's claim of an old account, written only while the bundle is still the one the apply read (same version),
   * in one step: a restage that landed since is not what the claim takes. Noted like `ledgerWrite`; the bundle is
   * written back unchanged, which only moves its version.
   */
  async function ledgerClaim(project: ProjectContext, playerId: string, subject: string, claimText: string, bundle: DataEntry, credit: number) {
    const owner = importLedgerOwner(project);
    const result = await noted(
      project.ownerId,
      playerId,
      (fence) =>
        deps.data
          .apply(owner, subject, [
            { op: "set", key: "claim", value: claimText, ifVersion: 0 },
            { op: "set", key: "bundle", value: bundle.value, ifVersion: bundle.version },
          ], { maxKeys: 8, writeId: fence.writeId, project: boundWith(credit) })
          .catch((err) => projectDataRefused(err, owner)),
      (result): Written[] => (result === undefined || result.ok ? [{ kind: "imports", subject, name: "claim" }] : [])
    );
    if (!result.ok) return { ok: false as const, claimedFirst: result.reason === "version_conflict" && result.index === 0 };
    return { ok: true as const, entry: (result.results[0] as Extract<DataOperationResult, { op: "set" }>).entry };
  }

  /**
   * The id an old entity gets: a keyed hash of the project scope, the old account and the old entity, so applying
   * again finds the entity it created rather than making a second one. It looks like any other `ent_` id.
   */
  function importedEntityId(project: ProjectContext, source: string, legacyId: string, entityId: string): string {
    const digest = createHmac("sha256", privacyKey).update(`purr-import-entity\n${project.ownerId}\n${source}\n${legacyId}\n${entityId}`).digest();
    return `ent_${digest.subarray(0, 16).toString("base64url")}`;
  }

  /**
   * What the project's configuration says of a bundle: every item, stat and entity type it names, as they are now.
   * Items: only stackable items and currencies of the player's own inventory (a timed item, a bundle, a battle pass
   * or an instanced item is not carried over; the studio grants those itself). Stats must be defined.
   */
  async function importProblems(project: ProjectContext, bundle: ImportBundle): Promise<ImportProblem[]> {
    const owner = project.ownerId;
    const problems: ImportProblem[] = [];
    const problem = (at: string, code: string, message: string) => problems.push({ at, code, message });
    const { policy } = await policyOf(owner);
    const types = entityTypesOf(policy);
    // The reason is written to the player's data for the game's servers: never where its player could read it.
    if (bundle.ban?.reason !== undefined && playerAccess(policy.data, BAN_REASON_KEY) !== "none") {
      problem("ban.reason", "ban_reason_visible", `the access policy lets players read "${BAN_REASON_KEY}", where the reason is kept: hide it (player "none"), or leave the reason out`);
    }
    const { definitions } = await statDefinitionsOf(owner);
    const { catalog } = await itemCatalogOf(owner);
    const passes = passesOf(catalog);
    const at = now();
    const seasonal = [bundle.player, ...bundle.entities].some((h) => [...h.stats.keys()].some((n) => definitions.stats.find((d) => d.name === n)?.reset === "season"));
    const { calendar } = seasonal ? await seasonsOf(owner) : { calendar: DEFAULT_SEASONS };

    const checkStats = (stats: Map<string, number>, entityType: string | undefined, where: string) => {
      for (const name of stats.keys()) {
        const definition = definitions.stats.find((d) => d.name === name);
        if (!definition) problem(`${where}stats.${name}`, "unknown_stat", `"${name}" is not a stat of this project and scope`);
        else if (!statIsOf(definition, entityType)) {
          const kept = definition.entity === undefined ? "per player" : `per entity of type "${definition.entity}"`;
          problem(`${where}stats.${name}`, "stat_wrong_entity", `"${name}" is kept ${kept}`);
        } else if (statPeriods(definition.reset, at, calendar).current === null) {
          problem(`${where}stats.${name}`, "no_season", `"${name}" starts over each season, and no season is running`);
        }
      }
    };
    checkStats(bundle.player.stats, undefined, "");

    const perType = new Map<string, number>();
    bundle.entities.forEach((entity, index) => {
      const where = `entities[${index}].`;
      const type = types.find((t) => t.name === entity.type);
      if (!type) {
        problem(`${where}type`, "unknown_entity_type", `"${entity.type}" is not an entity type of the access policy`);
        return;
      }
      perType.set(type.name, (perType.get(type.name) ?? 0) + 1);
      if ((perType.get(type.name) ?? 0) === type.maxPerPlayer + 1) {
        problem(`${where}type`, "entity_limit", `a player may have at most ${type.maxPerPlayer} ${type.name}`);
      }
      checkStats(entity.stats, type.name, where);
    });

    for (const [item, count] of bundle.items) {
      const definition = catalog.items.find((d) => d.name === item);
      if (!definition) problem(`items.${item}`, "unknown_item", `"${item}" is not in the item catalog of this project and scope`);
      else if (!itemIsOf(definition, undefined)) problem(`items.${item}`, "item_wrong_entity", `"${item}" is kept per entity of type "${definition.entity}"`);
      else if (definition.duration !== undefined || definition.contents !== undefined || definition.instanced || passes.has(item)) {
        problem(`items.${item}`, "import_item_unsupported", `"${item}" is a timed item, a bundle, a battle pass or instanced: grant it from the game's server instead`);
      } else if (count > definition.maxStack) {
        problem(`items.${item}`, "stack_limit", `"${item}" stacks to at most ${definition.maxStack}`);
      }
    }
    return problems;
  }

  /** A bundle from a request body: its shape, then the project's configuration. Problems are a 400 listing them all. */
  async function readImportBundle(request: Request, project: ProjectContext): Promise<{ bundle: ImportBundle | null; problems: ImportProblem[] }> {
    const raw = await readJsonObject(request, MAX_IMPORT_BYTES);
    const parsed = parseImportBundle(raw, { maxDataKeys: limits.maxDataKeysPerPlayer, maxValueBytes: limits.maxDataValueBytes, maxEntities: MAX_ENTITIES_PER_PLAYER });
    if (!parsed.ok) return { bundle: null, problems: parsed.problems };
    return { bundle: parsed.bundle, problems: await importProblems(project, parsed.bundle) };
  }

  function invalidImport(problems: ImportProblem[], status = 400): HttpError {
    return new HttpError(status, `The import does not fit this project's configuration or bounds (${problems.length} problem${problems.length === 1 ? "" : "s"}, each in problems); nothing was changed`, {
      code: "import_invalid",
      problems,
    });
  }

  function importClaimed(): HttpError {
    return new HttpError(409, "This old account was taken by a player already; nothing was changed", { code: "import_claimed" });
  }

  /** What a ledger entry answers: the old account, its state, and once taken, the player and the new entity ids. */
  function importResponse(source: string, legacyId: string, claim: ImportClaim | null, stagedAt: string | null) {
    if (!claim) return { source, legacyId, state: "staged", stagedAt };
    return { source, legacyId, state: claim.state, playerId: claim.playerId, entities: claim.entities, claimedAt: claim.claimedAt, appliedAt: claim.appliedAt };
  }

  /**
   * The studio's migration tool (secret key): stage an old account's bundle (`PUT`, `?dryRun=true` checks only),
   * look at it (`GET`: the state and, once taken, the mapping), or remove one that still waits (`DELETE`).
   */
  async function importLedger(request: Request, project: ProjectContext, rawSource: string, rawLegacyId: string): Promise<Response> {
    const { source, legacyId } = legacyOf(rawSource, rawLegacyId);
    const owner = importLedgerOwner(project);
    const subject = legacySubject(source, legacyId);

    if (request.method === "GET") {
      queryOf(request, []);
      const { bundle, claimValue } = await readLedger(project, source, legacyId);
      if (!bundle && !claimValue) throw new HttpError(404, "No import of this old account in this project and scope", { code: "import_not_found" });
      return json(importResponse(source, legacyId, claimValue, bundle?.updatedAt ?? null));
    }

    if (request.method === "PUT") {
      const dryRun = queryOf(request, ["dryRun"]).get("dryRun");
      if (dryRun !== null && dryRun !== "true") throw new HttpError(400, 'dryRun must be "true" or left out', { code: "invalid_parameter", parameter: "dryRun" });
      const { bundle, problems } = await readImportBundle(request, project);
      if (dryRun === "true") return json({ ok: problems.length === 0, problems });
      if (!bundle || problems.length > 0) throw invalidImport(problems);
      const text = bundleJson(bundle);
      for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS; attempt++) {
        const { bundle: stored, claimValue } = await readLedger(project, source, legacyId);
        if (claimValue) throw importClaimed();
        if (stored && stored.value === text) return json({ ...importResponse(source, legacyId, null, stored.updatedAt), changed: false });
        // Unclaimed: the bundle names no player yet, so it is the studio's, written as the project's. Still unclaimed
        // in the same step (the claim's delete with version 0 changes nothing, it only checks): a claim that landed
        // since the read keeps the bundle it claimed.
        // Held to the project's stored data cap: the ledger counts toward its project.
        const result = await deps.data
          .apply(owner, subject, [
            { op: "set", key: "bundle", value: text, ifVersion: stored?.version ?? 0 },
            { op: "delete", key: "claim", ifVersion: 0 },
          ], { maxKeys: 8, project: projectDataBound })
          .catch((err) => projectDataRefused(err, owner));
        if (result.ok) {
          const written = result.results[0] as Extract<DataOperationResult, { op: "set" }>;
          return json({ ...importResponse(source, legacyId, null, written.entry.updatedAt), changed: true });
        }
        if (result.reason === "version_conflict" && result.index === 1) throw importClaimed();
      }
      throw new HttpError(409, "The import changed while it was staged; nothing was changed: send it again", { code: "version_conflict" });
    }

    if (request.method === "DELETE") {
      queryOf(request, []);
      const claimedAlready = () =>
        new HttpError(409, "This old account was taken by a player: its mapping goes only with the player's account", { code: "import_claimed" });
      for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS; attempt++) {
        const { bundle, claimValue } = await readLedger(project, source, legacyId);
        if (claimValue) throw claimedAlready();
        if (!bundle) return json({ deleted: false });
        // The bundle as read, and still unclaimed, in one step: a claim that landed since keeps the bundle it claimed.
        const result = await deps.data.apply(owner, subject, [
          { op: "delete", key: "bundle", ifVersion: bundle.version },
          { op: "delete", key: "claim", ifVersion: 0 },
        ], { maxKeys: 8 });
        if (result.ok) return json({ deleted: true });
        if (result.reason === "version_conflict" && result.index === 1) throw claimedAlready();
      }
      throw new HttpError(409, "The import changed while it was removed; nothing was changed: send it again", { code: "version_conflict" });
    }

    throw methodNotAllowed("GET", "PUT", "DELETE");
  }

  /**
   * The game's server (or a function acting for the player) applying an old account to the player it verified it
   * belongs to: once. Every step can be run again: the claim names the player before anything is written, entities
   * get ids derived from the old ones, a value the player already has is kept, a stat is written as the higher (or,
   * for a stat ranked low-first, lower) of the two, and the items are one payment order of the old account, which a
   * store grants only once. A failure halfway is finished by sending the same request again.
   */
  async function applyImport(request: Request, subject: Subject & { actor: "server" }, rawSource: string, rawLegacyId: string): Promise<Response> {
    if (request.method !== "POST") throw methodNotAllowed("POST");
    queryOf(request, []);
    await readNoFields(request);
    const { source, legacyId } = legacyOf(rawSource, rawLegacyId);
    const { project, playerId } = subject;
    const owner = project.ownerId;
    const ledger = importLedgerOwner(project);
    const legacy = legacySubject(source, legacyId);
    const notFound = () => new HttpError(404, "No import of this old account in this project and scope", { code: "import_not_found" });

    let { bundle: stored, claim, claimValue } = await readLedger(project, source, legacyId);
    if (claimValue && claimValue.playerId !== playerId) throw importClaimed();
    if (claimValue?.state === "applied") {
      // Applied, but the bundle may have outlived a failure right after: it goes now, as it would have then.
      if (stored) await deps.data.delete(ledger, legacy, "bundle");
      return json({ ...importResponse(source, legacyId, claimValue, null), alreadyApplied: true, kept: [] });
    }
    if (!stored) throw notFound();
    // The staged bundle goes when the apply finishes: its bytes are the room the apply's writes may count as freed
    // (`ProjectDataLimits.credit`), so an import staged near the cap is never stranded part way.
    const credit = dataRowBytes("bundle", stored.value);
    const parsed = parseImportBundle(JSON.parse(stored.value), { maxDataKeys: limits.maxDataKeysPerPlayer, maxValueBytes: limits.maxDataValueBytes, maxEntities: MAX_ENTITIES_PER_PLAYER });
    if (!parsed.ok) throw invalidImport(parsed.problems, 409);
    const bundle = parsed.bundle;
    // The configuration may have changed since the bundle was staged: checked again, before anything is written.
    const problems = await importProblems(project, bundle);
    if (problems.length > 0) throw invalidImport(problems, 409);
    // Every write below is one more request of the server's budget.
    const holders = [bundle.player, ...bundle.entities];
    const work = bundle.entities.length + (bundle.items.size > 0 ? 1 : 0) + (bundle.ban ? 2 : 0) + holders.reduce((n, h) => n + h.data.size + (h.stats.size > 0 ? 1 : 0), 0);
    if (work > 1) {
      const budget = budgetOf(subject, request);
      await spend(budget.name, budget.limit, work - 1);
    }

    // 1. The player takes the old account: one per source per player, then one player per old account.
    const index = importedBySubject(playerId);
    const taken = await deps.data.get(ledger, index, source);
    // Whether this request wrote the player's index row: only then may it remove it again.
    let wroteIndex = false;
    if (taken) {
      const other = (JSON.parse(taken.value) as { legacyId: string }).legacyId;
      if (other !== legacyId) {
        throw new HttpError(409, "This player took another old account of this source already; nothing was changed", { code: "player_already_imported", legacyId: other });
      }
    } else {
      const written = await ledgerWrite(project, playerId, index, source, JSON.stringify({ legacyId }), 0, credit);
      if (!written.ok) throw new HttpError(409, "This player is taking another old account right now; nothing was changed", { code: "player_already_imported" });
      wroteIndex = true;
    }
    if (!claimValue) {
      const entities = Object.fromEntries(bundle.entities.map((e) => [e.id, importedEntityId(project, source, legacyId, e.id)]));
      claimValue = { playerId, state: "applying", entities, claimedAt: now().toISOString(), appliedAt: null };
      const written = await ledgerClaim(project, playerId, legacy, JSON.stringify(claimValue), stored, credit);
      if (!written.ok && !written.claimedFirst) {
        // The bundle was restaged (or removed) since it was read: nothing is claimed, and the next try reads it again.
        if (wroteIndex) await deps.data.delete(ledger, index, source);
        throw new HttpError(409, "The import changed while it was claimed; nothing was changed: send it again", { code: "version_conflict" });
      }
      if (!written.ok) {
        // A claim landed first. This player's own (an apply of theirs running at the same time): the index row is that
        // claim's too and stays; this request stops and the next try finishes it. Another player's: the row this request
        // wrote goes again, and the import is theirs.
        const winner = (await readLedger(project, source, legacyId)).claimValue;
        if (winner?.playerId === playerId) {
          throw new HttpError(409, "This import is being applied by another request right now: send it again", { code: "version_conflict" });
        }
        if (wroteIndex) await deps.data.delete(ledger, index, source);
        throw importClaimed();
      }
      claim = written.entry;
    }
    const entityIds = claimValue.entities;

    // 2. The old account's ban, before anything else is given: a failure further on leaves the player banned, never let
    // in. It never shortens a ban the game set, and one that ran out while the bundle waited is none. A function's call
    // grant, which may not ban (`playerBan`), only carries out here what the secret key staged.
    const at = now().toISOString();
    const ban = bundle.ban !== null && (bundle.ban.expiresAt === null || bundle.ban.expiresAt > at) ? bundle.ban : null;
    if (ban) await bans.extend(owner, banSubject(owner, playerId), ban.expiresAt, at);
    if (ban?.reason !== undefined) bundle.player.data.set(BAN_REASON_KEY, JSON.stringify({ reason: ban.reason, expiresAt: ban.expiresAt }));

    // 3. The entities, under their derived ids.
    const registry = registryOf();
    const types = entityTypesOf((await policyOf(owner)).policy);
    for (const entity of bundle.entities) {
      const entityId = entityIds[entity.id];
      if (await registry.get(owner, playerId, entityId)) continue;
      const type = types.find((t) => t.name === entity.type) as EntityType;
      const created = await registry.create(
        owner,
        playerId,
        { entityId, type: type.name, name: entityNameOf(entity.name), createdAt: now().toISOString() },
        { maxOfType: type.maxPerPlayer, maxTotal: MAX_ENTITIES_PER_PLAYER }
      );
      if (!created.ok) {
        throw new HttpError(409, `The player has no room for "${entity.name}" (${created.reason}); what was done so far stays, and the import can be sent again`, {
          code: created.reason === "type_limit" ? "entity_limit" : "entity_total_limit",
          entity: entity.id,
        });
      }
    }

    // 4. Values: written only where the player has none, so a value of the player's own always wins.
    const kept: string[] = [];
    const holderList: { holder: typeof bundle.player; entityId: string; entityType: string | undefined; label: string }[] = [
      { holder: bundle.player, entityId: PLAYER_ENTITY, entityType: undefined, label: "" },
      ...bundle.entities.map((e) => ({ holder: e as typeof bundle.player, entityId: entityIds[e.id], entityType: e.type, label: `${e.id}.` })),
    ];
    for (const { holder, entityId, label } of holderList) {
      for (const [key, value] of holder.data) {
        const visibility = holder.public.has(key) ? "public" : "owner";
        const result = await data.set(owner, playerId, key, value, { ifVersion: 0, maxKeys: limits.maxDataKeysPerPlayer, visibility, project: boundWith(credit) }, entityId);
        if (result.ok) continue;
        if (result.reason === "key_limit") {
          throw new HttpError(403, `${keyLimitMessage(entityId)}; "${key}" was not written`, { code: "key_limit", limit: limits.maxDataKeysPerPlayer });
        }
        const existing = await data.get(owner, playerId, key, entityId);
        if (existing?.value !== value) kept.push(`${label}${key}`);
      }
    }

    // 5. Stats: the old value, as the higher of the two (the lower, for a stat that ranks low first). Never added.
    for (const { holder, entityId } of holderList) {
      if (holder.stats.size === 0) continue;
      let done = false;
      for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS && !done; attempt++) {
        const { definitions, stored: storedDefinitions } = await statDefinitionsOf(owner);
        const seasonal = [...holder.stats.keys()].some((n) => definitions.stats.find((d) => d.name === n)?.reset === "season");
        const { calendar } = seasonal ? await seasonsOf(owner) : { calendar: DEFAULT_SEASONS };
        const at = now();
        const writes = [...holder.stats].map(([name, value]): StatWrite => {
          const definition = definitions.stats.find((d) => d.name === name) as StatDefinition;
          const { current, keep } = statPeriods(definition.reset, at, calendar);
          return {
            name,
            value,
            // The better by the board's own order, never by the aggregation: a "set" board ranked low first keeps the
            // lower time, not the later one.
            aggregation: definition.order === "asc" ? "min" : "max",
            period: current as string,
            keep,
            ...(definition.min !== undefined ? { min: definition.min } : {}),
            ...(definition.max !== undefined ? { max: definition.max } : {}),
          };
        });
        const result = await statsStore.apply(owner, playerId, writes, { at: at.toISOString(), definitions: storedDefinitions }, entityId);
        if (result.ok) done = true;
        else if (result.reason !== "definitions_changed") {
          const name = "index" in result ? writes[result.index].name : "";
          throw invalidImport([{ at: `stats.${name}`, code: `stat_${result.reason}`, message: `"${name}" refused the old value (${result.reason})` }], 409);
        }
      }
      if (!done) throw new HttpError(409, "The stat definitions changed while this was imported: send it again", { code: "definitions_changed" });
    }

    // 6. Items: one order of the old account, granted once by the store whatever happens to this request.
    if (bundle.items.size > 0) {
      let done = false;
      for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS && !done; attempt++) {
        const { catalog, stored: storedCatalog } = await itemCatalogOf(owner);
        const at = now().toISOString();
        const order: PaymentOrder = {
          id: newOrderId(),
          provider: IMPORT_ORDER_PROVIDER,
          product: source,
          quantity: 1,
          state: "granted",
          transactionId: `${source}:${legacyId}`,
          storeRef: null,
          sandbox: false,
          paid: null,
          granted: [],
          owed: [],
          createdAt: at,
          updatedAt: at,
        };
        const operations: InventoryOperation[] = [...bundle.items].map(([item, amount]) => {
          const definition = catalog.items.find((d) => d.name === item) as ItemDefinition;
          return { op: "grant", item, amount, maxStack: definition.maxStack };
        });
        const result = await inventory.apply(owner, playerId, operations, { at, definitions: storedCatalog, actor: "server", order });
        if (result.ok || (result.reason === "transaction_used" && result.order !== null)) done = true;
        else if (result.reason === "transaction_used") throw importClaimed();
        else if (result.reason !== "definitions_changed") {
          const item = "item" in result ? String(result.item) : "";
          throw invalidImport([{ at: `items.${item}`, code: result.reason, message: `the inventory refused "${item}" (${result.reason})` }], 409);
        }
      }
      if (!done) throw new HttpError(409, "The item catalog changed while this was imported: send it again", { code: "definitions_changed" });
    }

    // 7. Done: the claim says so, and the bundle goes. What stays is the mapping, which goes with the account.
    const applied: ImportClaim = { ...claimValue, state: "applied", appliedAt: now().toISOString() };
    const finished = await ledgerWrite(project, playerId, legacy, "claim", JSON.stringify(applied), (claim as DataEntry).version, credit);
    if (!finished.ok) throw new HttpError(409, "The import changed while it was applied: send it again", { code: "version_conflict" });
    await deps.data.delete(ledger, legacy, "bundle");
    console.log(`[backend] server: an import of ${source} was applied in ${owner}`);
    return json({ ...importResponse(source, legacyId, applied, null), alreadyApplied: false, kept });
  }

  /** The old accounts a player took, for their export: source, old id, state and when. */
  async function importsOf(project: ProjectContext, playerId: string) {
    const ledger = importLedgerOwner(project);
    const rows = await deps.data.list(ledger, importedBySubject(playerId));
    const out = [];
    for (const row of rows) {
      const { legacyId } = JSON.parse(row.value) as { legacyId: string };
      const claim = await deps.data.get(ledger, legacySubject(row.key, legacyId), "claim");
      const value = claim ? (JSON.parse(claim.value) as ImportClaim) : null;
      out.push({ source: row.key, legacyId, state: value?.state ?? "applying", entities: value?.entities ?? {}, appliedAt: value?.appliedAt ?? null });
    }
    return out;
  }

  /** A deleted player's imports: the mapping of every old account they took, and their index. Run by `erase`. */
  async function forgetImports(project: ProjectContext, playerId: string, deletion?: DeletionFence): Promise<void> {
    const ledger = importLedgerOwner(project);
    const index = importedBySubject(playerId);
    for (const row of await deps.data.list(ledger, index)) {
      const { legacyId } = JSON.parse(row.value) as { legacyId: string };
      const subject = legacySubject(row.key, legacyId);
      const claim = await deps.data.get(ledger, subject, "claim");
      // Only a claim of this player: an old account another player took is theirs. Under the deletion's ownership
      // check, like every other erasing step: the fence names the project scope's log, not the ledger's owner.
      if (claim && (JSON.parse(claim.value) as ImportClaim).playerId === playerId) await deps.data.deleteAll(ledger, subject, deletion);
    }
    await deps.data.deleteAll(ledger, index, deletion);
  }

  /** A player's (or one entity's) values are at their key limit: the limit, and what to do. */
  function keyLimitMessage(entityId: string, change = false): string {
    const holder = entityId === PLAYER_ENTITY ? "player" : "entity";
    const max = limits.maxDataKeysPerPlayer;
    return change
      ? `This change would leave the ${holder} with more than ${max} keys, the most it may hold: delete some first, or in the same change`
      : `This ${holder} already has ${max} keys, the most it may hold: delete one before adding another`;
  }

  // One implementation, and so one JSON shape per concept, whoever is asking:
  // the player, server, support and visitor routes differ only in how the
  // subject was established.
  async function playerData(request: Request, subject: Subject, key: string | undefined): Promise<Response> {
    const { project, playerId, entityId } = subject;
    const owner = project.ownerId;
    // Support and other players read; nothing they send ever writes.
    if ((subject.actor === "support" || subject.actor === "visitor") && request.method !== "GET") {
      throw methodNotAllowed("GET");
    }

    if (key === undefined && request.method === "POST") {
      const operations = await readBatch(request);
      // Refused by name, before anything is read: the answer is the same whether the value exists or not.
      for (const [index, operation] of operations.entries()) {
        if ((await accessTo(subject, "data", operation.key)) !== "write") {
          const refusal = serverOnly(`key ("${operation.key}"): the project's access policy does not let players write it`);
          Object.assign(refusal.extra, { index, key: operation.key });
          throw refusal;
        }
      }
      // The request already spent one; every further operation is one more.
      const budget = budgetOf(subject, request);
      if (operations.length > 1) await spend(budget.name, budget.limit, operations.length - 1);
      const result = await data.apply(owner, playerId, operations, { maxKeys: limits.maxDataKeysPerPlayer }, entityId);
      if (result.ok) {
        return json({
          results: result.results.map((r) =>
            r.op === "set" ? { op: "set", ...dataResponse(r.entry) } : { op: "delete", key: r.key, deleted: r.deleted }
          ),
        });
      }
      if (result.reason === "version_conflict") {
        throw versionConflict(result.version, { index: result.index, key: operations[result.index].key });
      }
      throw new HttpError(403, keyLimitMessage(entityId, true), { code: "key_limit", limit: limits.maxDataKeysPerPlayer });
    }

    if (key === undefined) {
      if (request.method !== "GET") throw methodNotAllowed("GET", "POST");
      const visible = [];
      for (const entry of await data.list(owner, playerId, entityId)) {
        if (readable(subject, await accessTo(subject, "data", entry.key), entry.visibility)) visible.push(dataResponse(entry));
      }
      return json({ entries: visible });
    }
    if (!NAME_RE.test(key)) {
      throw new HttpError(400, `Invalid key: ${NAME_RULE}`, { code: "invalid_key" });
    }
    const access = await accessTo(subject, "data", key);

    if (request.method === "GET") {
      // Hidden from the caller is answered exactly like absent: not even its existence is theirs to learn.
      const entry = access === "none" ? null : await data.get(owner, playerId, key, entityId);
      if (!entry || !readable(subject, access, entry.visibility)) throw new HttpError(404, "No such key", { code: "not_found" });
      return json(dataResponse(entry));
    }

    if ((request.method === "PUT" || request.method === "DELETE") && access !== "write") throw serverOnly("key: the project's access policy does not let players write it");

    if (request.method === "PUT") {
      const { value, ifVersion, visibility } = await readValueWrite(request, { visibility: true });
      const options = { ifVersion, maxKeys: limits.maxDataKeysPerPlayer, ...(visibility ? { visibility } : {}) };
      const result = await data.set(owner, playerId, key, value, options, entityId);
      if (result.ok) return json(dataResponse(result.entry));
      if (result.reason === "version_conflict") throw versionConflict(result.version);
      throw new HttpError(403, keyLimitMessage(entityId), {
        code: "key_limit",
        limit: limits.maxDataKeysPerPlayer,
      });
    }

    if (request.method === "DELETE") {
      return json({ deleted: await deleteValue(request, owner, playerId, entityId, key, limits.maxDataKeysPerPlayer) });
    }

    throw methodNotAllowed("GET", "PUT", "DELETE");
  }

  // --- /api/player/files ---------------------------------------------------

  /** 429 for a project whose file downloads reached the month's fair-use budget, until `resetsAt` (the next UTC month). */
  function fileDownloadBudgetExceeded(resetsAt: Date): HttpError {
    const limit = limits.maxFileDownloadBytesPerProjectMonth;
    const retryAfter = Math.max(1, Math.ceil((resetsAt.getTime() - now().getTime()) / 1000));
    const gib = limit / (1024 * 1024 * 1024);
    const size = Number.isInteger(gib) && gib > 0 ? ` (${gib} GiB)` : "";
    return new HttpError(
      429,
      `This game's player file downloads, with this file, would go past the fair-use safety limit of ${limit} bytes${size} for this month, every ` +
        `scope together; no file was sent. Downloads work again at ${resetsAt.toISOString()}, when the UTC month turns. ` +
        `File downloads are free under fair use, and this limit only keeps a project from being used as a file host: ` +
        `write to hi@purrnet.dev if your game needs more`,
      { code: "file_download_budget_exceeded", limit, resetsAt: resetsAt.toISOString(), retry_after_seconds: retryAfter },
      { "retry-after": String(retryAfter) }
    );
  }

  /**
   * Takes a file transfer's place in flight (`fileTransfers`) for `bytes`, or refuses: 429 when the player's transfers
   * or the project's bytes are full, 503 when the instance's are. The place is given back by the release returned; if the
   * request ends before that is handed on (`handOff`), it is given back when the request is done.
   */
  function takeTransfer(subject: Subject, bytes: number): { release: () => void; handOff: () => void } {
    const player = subject.actor === "visitor" ? subject.readerId : subject.playerId;
    const taken = fileTransfers.take(subject.project.projectId, `${subject.project.ownerId}\n${player}`, bytes);
    if (taken === "player") {
      throw new HttpError(
        429,
        `At most ${limits.maxFileTransfersPerPlayer} file downloads or uploads for one player run at once; nothing was sent. Finish (or stop) one, then send this again`,
        { code: "too_many_file_transfers", limit: limits.maxFileTransfersPerPlayer },
        { "retry-after": "2" }
      );
    }
    if (taken === "project") {
      throw new HttpError(
        429,
        `This game's file downloads and uploads in flight on this server are at their cap of ${limits.maxFileTransferBytesPerProject} bytes together; nothing was sent. Send it again in a few seconds`,
        { code: "project_file_transfers_busy", limit: limits.maxFileTransferBytesPerProject },
        { "retry-after": "2" }
      );
    }
    if (taken === "instance") {
      throw new HttpError(503, "This server is busy sending and receiving files right now; nothing was sent. Send it again in a few seconds", { code: "file_transfers_busy" }, {
        "retry-after": "2",
      });
    }
    const release = taken;
    let handed = false;
    traces.getStore()?.releases.push(() => {
      if (!handed) release();
    });
    return { release, handOff: () => void (handed = true) };
  }

  /**
   * A large JSON answer to a GET (`LARGE_ANSWER_BYTES`), once the route made it: it takes a place in flight in the same
   * pool as file downloads (`fileTransfers`: the player's, else the project's on the network, count; the project's and instance's
   * bytes), held until its body has left or the client went away (`releasingBody`). Past them, 429 or 503 like files.
   * A GET only: what another method answers follows what it changed, and is never refused after the change.
   */
  function holdLargeAnswer(request: Request, info: RequestInfo, trace: RequestTrace, response: Response): Response {
    const bytes = largeAnswers.get(response);
    if (!bytes || request.method !== "GET" || response.status !== 200) return response;
    const player = trace.subjects.find((s) => s.actor === "player");
    const projectId = meteredProject.get(request) ?? "";
    // No player: the project's own count on the network, so one shared proxy (the website's dashboard) serving several
    // projects is never throttled as one.
    const holder = player ? `${player.project.ownerId}\n${player.playerId}` : `network\n${projectId}\n${networkKey(info.address)}`;
    const taken = fileTransfers.take(projectId, holder, bytes.byteLength);
    if (taken === "player") {
      throw new HttpError(
        429,
        `At most ${limits.maxFileTransfersPerPlayer} large answers or file transfers for one player (or one network) are sent at once; nothing was sent. Read (or stop) one, then send this again`,
        { code: "too_many_large_answers", limit: limits.maxFileTransfersPerPlayer },
        { "retry-after": "2" }
      );
    }
    if (taken === "project") {
      throw new HttpError(
        429,
        `This game's large answers and file transfers in flight on this server are at their cap of ${limits.maxFileTransferBytesPerProject} bytes together; nothing was sent. Send it again in a few seconds`,
        { code: "project_large_answers_busy", limit: limits.maxFileTransferBytesPerProject },
        { "retry-after": "2" }
      );
    }
    if (taken === "instance") {
      throw new HttpError(503, "This server is busy sending large answers and files right now; nothing was sent. Send it again in a few seconds", { code: "large_answers_busy" }, {
        "retry-after": "2",
      });
    }
    return new Response(releasingBody(bytes, taken), { status: response.status, headers: response.headers });
  }

  async function playerFiles(request: Request, subject: Subject, name: string | undefined): Promise<Response> {
    const { project, playerId, entityId } = subject;
    const owner = project.ownerId;
    if ((subject.actor === "support" || subject.actor === "visitor") && request.method !== "GET") {
      throw methodNotAllowed("GET");
    }

    if (name === undefined) {
      if (request.method !== "GET") throw methodNotAllowed("GET");
      const visible = [];
      for (const file of await files.list(owner, playerId, entityId)) {
        if (readable(subject, await accessTo(subject, "files", file.name), file.visibility)) visible.push(file);
      }
      return json({ files: visible });
    }
    if (!NAME_RE.test(name)) {
      throw new HttpError(400, `Invalid file name: ${NAME_RULE}`, { code: "invalid_file_name" });
    }
    const path = filePath(entityId, name);
    const access = await accessTo(subject, "files", name);
    if ((request.method === "PUT" || request.method === "DELETE") && access !== "write") throw serverOnly("file: the project's access policy does not let players write it");

    if (request.method === "GET") {
      let entry = access === "none" ? null : await files.locate(owner, playerId, name, entityId);
      if (!entry || !readable(subject, access, entry.visibility)) throw new HttpError(404, "No such file", { code: "not_found" });

      // The caller already has this exact content: answered from the index
      // alone, without a trip to object storage.
      if (matchesEtag(request.headers.get("if-none-match"), `"${entry.etag}"`)) {
        return new Response(null, { status: 304, headers: { etag: `"${entry.etag}"` } });
      }

      // The project's month of downloads, before a byte is read from storage: the budget (`fileDownloads`) is what keeps
      // a project from being used as a free file host. A 304 above sends no body and counts nothing. The file's size is
      // reserved at once, and what is not sent is given back: all of it when this request
      // fails before the body is handed out, the unsent rest when the client goes away.
      const budget = await fileDownloads.check(project.projectId, entry.size);
      if (!budget.allowed) throw fileDownloadBudgetExceeded(budget.resetsAt);
      const reservation = budget.reservation;
      let sending = false;
      traces.getStore()?.releases.push(() => {
        if (!sending) reservation.settle(0);
      });
      // Its place in flight, before the object is read: held until the body has left (`releasingBody`).
      let transfer = takeTransfer(subject, entry.size);
      let reserved = entry.size;

      // The index says what the content is and which object holds it; storage
      // only holds it. Bytes that do not hash to the index's etag are never
      // served: not a stale copy from a cache, not one that was changed in the
      // bucket. An upload since the index was read points it at another
      // object and queues this one for removal: one re-read follows it; after
      // that the caller is told to retry.
      let body: Buffer | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          // Read again whole: it may have been made owner-only since.
          entry = await files.locate(owner, playerId, name, entityId);
          if (!entry || !readable(subject, access, entry.visibility)) throw new HttpError(404, "No such file", { code: "not_found" });
          // A larger replacement is read under a place of its own size, never the first one's. Given
          // back and taken in one synchronous step, so nothing else takes it in between.
          if (entry.size > reserved) {
            transfer.release();
            transfer = takeTransfer(subject, entry.size);
            reserved = entry.size;
          }
        }
        body = await storage.get(objectKey(project, playerId, path, entry.objectId), { etag: entry.etag });
        // Listed but not in storage: being uploaded, or lost. Ours either way (a 503 like a replacement), never a 404.
        if (body && createHash("sha256").update(body).digest("hex") === entry.etag) break;
        body = null;
      }
      if (!body) {
        throw new HttpError(503, "The file is being replaced right now (or our storage did not return it whole): read it again in 1 s", {
          code: "file_changing",
        }, { "retry-after": "1" });
      }

      // Counted as the body read (a replacement may be another size), until the client goes away: then what it was
      // never handed is given back.
      reservation.resize(body.byteLength);
      // Player-uploaded bytes: never let a browser render them as a page. Handed out in pieces, not copied whole; the
      // place in flight goes back once the last piece is taken or the client goes away.
      transfer.handOff();
      sending = true;
      const sendingTransfer = transfer;
      return new Response(releasingBody(body, (sent) => {
        sendingTransfer.release();
        reservation.settle(sent);
      }), {
        headers: {
          "content-type": entry.contentType,
          "content-length": String(body.byteLength),
          etag: `"${entry.etag}"`,
          "x-content-type-options": "nosniff",
          "content-disposition": "attachment",
          "content-security-policy": "sandbox",
        },
      });
    }

    if (request.method === "PUT") {
      // `?visibility=owner|public`, checked before the body is read; left out, the stored one stays.
      const visibility = checkVisibility(queryOf(request, ["visibility"]).get("visibility") ?? undefined);
      // Its place in flight before a byte of the body is read, for what it says it sends (at most a file's limit; the
      // limit when it does not say), given back when the request is done: the body has arrived, or it was refused.
      const declared = Number(request.headers.get("content-length") ?? NaN);
      takeTransfer(subject, Number.isSafeInteger(declared) && declared >= 0 ? Math.min(declared, limits.maxFileBytes) : limits.maxFileBytes);
      const body = await readBody(request, limits.maxFileBytes);
      const declaredType = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      const entry: FileWrite = {
        name,
        size: body.byteLength,
        contentType: CONTENT_TYPE_RE.test(declaredType) ? declaredType : "application/octet-stream",
        etag: createHash("sha256").update(body).digest("hex"),
        updatedAt: now().toISOString(),
        ...(visibility ? { visibility } : {}),
      };
      // The bytes go to an object of this upload's own, then the index points at it, deciding (atomically) whether
      // the player has room: two uploads of one name at once each write their own object, and the index ends at
      // one of them, whole. The object is reserved first, so a crash at any step leaves nothing unknown: a
      // reservation no entry claims is removed by the sweep (`removeDueObjects`), and the object an entry pointed
      // at before is queued by the store in the same step as the entry changes.
      const object = { entityId, name, objectId: randomBytes(16).toString("base64url") };
      const key = objectKey(project, playerId, path, object.objectId);
      // Due now (no longer claimable), and its bytes removed at once when storage lets us; the sweep forgets it.
      const giveUp = async () => {
        try {
          await files.queueObject(owner, playerId, object, null);
          await storage.del([key]);
        } catch (err) {
          // The reservation is still queued, for later: the sweep removes it.
          console.error("[backend] removing an upload that did not land failed:", err instanceof Error ? err.message : err);
        }
      };
      // A deletion of the account removes every object of theirs, an upload's reserved one too: read first, to tell.
      const deletionBefore = await newestDeletion(owner, playerId);
      // The reservation is admitted like a write (`files.queueObject`, through `noted`), on a read of the deletion record
      // made after the one above, never the session check's older one: a deletion that ran whole since then is seen
      // (`noted`: 410 for the deleted account's session) or refused in the store's step.
      traces.getStore()?.deletionSeen.delete(`${owner}\n${playerId}`);
      await files.queueObject(owner, playerId, object, new Date(now().getTime() + UPLOAD_RESERVATION_MS).toISOString());
      // Where the privacy log is not in the stores' database the store cannot fence it: a deletion recorded since the
      // read above is seen here instead. Recorded before the reservation, it is seen now; after it, its sweep takes the
      // reservation (held as a cancellation). Either way, no byte is sent for a deleted account.
      const deletionAfter = await newestDeletion(owner, playerId);
      if ((deletionAfter?.id ?? null) !== (deletionBefore?.id ?? null)) {
        await giveUp();
        if (subject.actor === "player" && deletionAfter !== null && settled(deletionAfter)) {
          throw new HttpError(410, `${ACCOUNT_DELETED_MESSAGE}; nothing was written`, { code: "account_deleted" });
        }
        throw new HttpError(409, "This player's account is being deleted right now; nothing was written", { code: "account_being_deleted" }, {
          "retry-after": "1",
        });
      }
      try {
        await storage.put(key, body, entry.contentType);
      } catch (err) {
        await giveUp();
        throw err;
      }
      let recorded: FileWriteResult;
      try {
        recorded = await files.put(
          owner,
          playerId,
          { ...entry, objectId: object.objectId },
          {
            maxFiles: limits.maxFilesPerPlayer,
            maxTotalBytes: limits.maxFileBytesPerPlayer,
            maxProjectBytes: limits.maxFileBytesPerProject,
          },
          entityId
        );
      } catch (err) {
        // The index may have claimed the object before the error (the check `noted` makes after a write that committed,
        // a connection lost on the commit): then the bytes are the file's, and giving them up would leave it listed with
        // nothing behind it. Only an index that answers and points elsewhere lets them go now; when it cannot be asked,
        // the reservation stays, and the sweep removes it at its due time only if nothing claimed it.
        const claimed = await files.locate(owner, playerId, name, entityId).then(
          (found) => found?.objectId === object.objectId,
          () => null
        );
        if (claimed === false) await giveUp();
        throw err;
      }
      if (!recorded.ok) await giveUp();
      if (!recorded.ok && recorded.reason === "upload_expired") {
        // Answered as any write a deletion overtook (`noted`): the account went while the bytes were on their way.
        const deletion = await newestDeletion(owner, playerId);
        if (deletion !== null && deletion.id !== deletionBefore?.id) {
          if (subject.actor === "player" && settled(deletion)) throw new HttpError(410, `${ACCOUNT_DELETED_MESSAGE}; nothing was written`, { code: "account_deleted" });
          throw new HttpError(409, "This player's account is being deleted right now; nothing was written", { code: "account_being_deleted" }, {
            "retry-after": "1",
          });
        }
        throw new HttpError(503, "The upload took too long for our side to record it; nothing was saved: send it again", { code: "unavailable" }, {
          "retry-after": "1",
        });
      }
      if (!recorded.ok && recorded.reason === "project_byte_limit") {
        throw new HttpError(403, `This game's player files together are at its cap of ${limits.maxFileBytesPerProject} bytes; nothing was saved. Delete files to make room`, {
          code: "project_storage_full",
          limit: limits.maxFileBytesPerProject,
        });
      }
      if (!recorded.ok) {
        const holder = entityId === PLAYER_ENTITY ? "player" : "entity";
        const full =
          recorded.reason === "file_limit"
            ? `This ${holder} already has ${limits.maxFilesPerPlayer} files, the most it may hold`
            : `This file would take the ${holder}'s files past ${limits.maxFileBytesPerPlayer} bytes together, the most it may hold`;
        throw new HttpError(403, `${full}; nothing was saved. Delete a file first`, {
          code: recorded.reason,
          limit: recorded.reason === "file_limit" ? limits.maxFilesPerPlayer : limits.maxFileBytesPerPlayer,
        });
      }
      // An entity deleted since: the entry is removed (its object queued by the store), and the answer is the one a
      // deleted entity gets. If the row is still there, a deletion that follows finds the entry.
      if (entityId !== PLAYER_ENTITY && !(await registryOf().get(owner, playerId, entityId))) {
        await files.delete(owner, playerId, name, entityId);
        await removeObjectsNow(project, playerId);
        throw noSuchEntity();
      }
      // The object this one replaced was queued by the store in the same step, due now: the sweep (`removeDueObjects`,
      // every 30 s) removes it, so a save waits for no storage delete. An account's deletion still waits for its own.
      // What the index now holds: the visibility given, else the one it had (`owner` for a new file).
      return json({ ...entry, visibility: visibility ?? recorded.previous?.visibility ?? "owner" });
    }

    if (request.method === "DELETE") {
      // The entry's object is queued by the store in the same step; removed now, or by the sweep.
      const deleted = await files.delete(owner, playerId, name, entityId);
      if (deleted) await removeObjectsNow(project, playerId);
      return json({ deleted });
    }

    throw methodNotAllowed("GET", "PUT", "DELETE");
  }

  // --- /api/admin/policy ----------------------------------------------------

  /** The project's access policy for this scope: read, replace, or go back to the default. Admin key only. */
  async function accessPolicy(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    const owner = project.ownerId;

    if (request.method === "GET") {
      // Read past the cache: whoever is editing must see what is stored, not what this instance remembers.
      policyCache.delete(owner);
      return json(await policyOf(owner));
    }

    if (request.method === "PUT") {
      const checked = await checkPolicy(owner, await readJsonObject(request, limits.maxJsonBodyBytes));
      if (!checked.ok) {
        // The first problem is in the message itself, for callers that only show the message.
        const [first] = checked.problems;
        const more = checked.problems.length > 1 ? ` (and ${checked.problems.length - 1} more)` : "";
        throw new HttpError(400, `The policy is not valid: ${first.path || "/"}: ${first.message}${more}`, {
          code: "invalid_policy",
          problems: checked.problems,
          schema: "/api/schema/policy",
        });
      }
      await policies.set(owner, JSON.stringify(checked.policy));
      policyCache.delete(owner);
      // Who may do what just changed: that is worth a line. The owner id only, never the key or the policy.
      console.log(`[backend] admin: the access policy of ${owner} was replaced`);
      await recordChange(request, project, owner, { area: "policy", action: "replaced", key: null });
      return json({ policy: checked.policy, isDefault: false });
    }

    if (request.method === "DELETE") {
      await policies.delete(owner);
      policyCache.delete(owner);
      console.log(`[backend] admin: the access policy of ${owner} was reset to the default`);
      await recordChange(request, project, owner, { area: "policy", action: "reset", key: null });
      return json({ policy: DEFAULT_POLICY, isDefault: true });
    }

    throw methodNotAllowed("GET", "PUT", "DELETE");
  }

  /**
   * POST /api/admin/policy/check: judges a policy exactly as a replacement would, and stores nothing. An answer,
   * not a refusal: 200 `{ valid: true, policy }` (as it would be stored) or `{ valid: false, problems }`. Admin
   * key only, like the replacement it rehearses.
   */
  async function accessPolicyCheck(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    if (request.method !== "POST") throw methodNotAllowed("POST");
    const checked = await checkPolicy(project.ownerId, await readJsonObject(request, limits.maxJsonBodyBytes));
    return json(checked.ok ? { valid: true, policy: checked.policy } : { valid: false, problems: checked.problems });
  }

  /**
   * A policy judged as it would be stored for `ownerId`: by its schema (`validatePolicy`), and then every rename cost
   * against the scope's item catalog as stored now: a cost no rename could pay is refused when it is published, not
   * found out by the first player who renames.
   */
  async function checkPolicy(ownerId: string, input: unknown): Promise<ReturnType<typeof validatePolicy>> {
    const checked = validatePolicy(input);
    if (!checked.ok) return checked;
    const types = checked.policy.entities ?? [];
    if (!types.some((t) => t.renameCost)) return checked;
    const { catalog, unreadable } = await itemCatalogOf(ownerId);
    const problems: PolicyProblem[] = [];
    types.forEach((type, i) => {
      if (!type.renameCost) return;
      const path = `/entities/${i}/renameCost/item`;
      const item = type.renameCost.item;
      const definition = unreadable ? undefined : catalog.items.find((d) => d.name === item);
      if (!definition) problems.push({ path, message: `"${item}" is not in this scope's item catalog: add it there first, then publish this policy.` });
      else {
        const problem = renameCostProblem(definition, catalog);
        if (problem) problems.push({ path, message: `"${item}" cannot pay for a rename: ${problem}.` });
      }
    });
    return problems.length > 0 ? { ok: false, problems } : checked;
  }

  /** Why a catalog item cannot be what a rename takes, or null: a plain item or currency kept per player. */
  function renameCostProblem(definition: ItemDefinition, catalog: ItemCatalog): string | null {
    if (definition.entity !== undefined) return `it is kept per ${definition.entity}, and a rename is paid from the player's own inventory`;
    if (definition.duration !== undefined) return "it is a timed item, which is never consumed";
    if (definition.contents !== undefined) return "it is a bundle, which is never held";
    if (definition.instanced) return "it is instanced, and consumed only by instance id";
    if (definition.consumeGrants !== undefined) return "consuming it grants other items";
    if (passesOf(catalog).has(definition.name)) return "it is a battle pass's pass item";
    return null;
  }

  // --- /api/admin/scopes ------------------------------------------------------

  /**
   * The project's scopes, so tooling can offer them instead of guessing: `production` always (live games read it
   * even when nothing was configured there), and every scope with a configuration history (a policy or stats
   * change, made or reset, or a stat a game server created). Scopes that only ever held players are not here:
   * which scopes players signed in to is the website's to know. The project comes from the key, never the request.
   */
  async function projectScopes(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    if (request.method !== "GET") throw methodNotAllowed("GET");
    queryOf(request, []);
    const prefix = scopedOwnerPrefix(project.projectId);
    const owners = await configLog.ownersWithPrefix(prefix, MAX_SCOPES_LISTED + 1);
    const more = owners.length > MAX_SCOPES_LISTED;
    const scopes = new Set([DEFAULT_SCOPE, ...owners.slice(0, MAX_SCOPES_LISTED).map((owner) => owner.slice(prefix.length))]);
    return json({ scopes: [...scopes].sort(), more });
  }

  // --- /api/admin/config-log -------------------------------------------------

  /**
   * Who changed what, newest first: this project's access policy in this
   * scope, and the shared data of its publisher in this scope (changed from
   * any of the publisher's projects). Names of keys, never values. Admin key
   * only, like the configuration it describes.
   */
  async function configHistory(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    if (request.method !== "GET") throw methodNotAllowed("GET");
    const query = queryOf(request, ["limit", "before"]);
    const limitText = query.get("limit") ?? "50";
    const limit = Number(limitText);
    if (!/^\d{1,3}$/.test(limitText) || limit < 1 || limit > MAX_PRIVACY_PAGE) {
      throw new HttpError(400, `limit must be a whole number from 1 to ${MAX_PRIVACY_PAGE} (left out: 50)`, { code: "invalid_limit", field: "limit" });
    }
    const before = query.get("before") ?? undefined;
    if (before !== undefined && !/^\d{1,18}$/.test(before)) throw new HttpError(400, "before must be a record id: the id of the last record of the page before", { code: "invalid_cursor" });

    const owners = [project.ownerId];
    // A project without a known publisher has no shared data, so no shared-data history either.
    if (typeof project.publisherId === "string" && PUBLISHER_ID_RE.test(project.publisherId)) owners.push(publisherOwner(project));
    const records = await configLog.list(owners, { limit, before });
    return json({
      records: records.map(({ id, area, action, key, projectId, actorKind, actorLabel, at }) => ({
        id,
        area,
        action,
        key,
        // Another project of the same publisher is named only as "another project": its id is not this key's business.
        fromThisProject: projectId === project.projectId,
        actor: { kind: actorKind, label: actorLabel },
        at,
      })),
      next: records.length === limit ? records[records.length - 1].id : null,
    });
  }

  // --- /api/admin/privacy-log ----------------------------------------------

  /**
   * That deletions and exports happened in this project and scope, newest
   * first: what a studio shows a platform or a regulator, or checks when a
   * player asks "did you delete me?" (`?playerId=`). Records carry no data and
   * no player id, so the admin key (which may never reach a player's data)
   * may read them.
   */
  async function privacyLog(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    if (request.method !== "GET") throw methodNotAllowed("GET");
    // A misspelled `playerId` must not answer with the whole log.
    const query = queryOf(request, ["limit", "before", "playerId"]);

    const limitText = query.get("limit") ?? "50";
    const limit = Number(limitText);
    if (!/^\d{1,3}$/.test(limitText) || limit < 1 || limit > MAX_PRIVACY_PAGE) {
      throw new HttpError(400, `limit must be a whole number from 1 to ${MAX_PRIVACY_PAGE} (left out: 50)`, { code: "invalid_limit", field: "limit" });
    }
    const before = query.get("before") ?? undefined;
    if (before !== undefined && !/^\d{1,18}$/.test(before)) throw new HttpError(400, "before must be a record id: the id of the last record of the page before", { code: "invalid_cursor" });
    const playerId = query.get("playerId");
    if (playerId !== null && (playerId.length === 0 || playerId.length > MAX_PLAYER_ID_LENGTH)) {
      throw new HttpError(400, `playerId must be 1-${MAX_PLAYER_ID_LENGTH} characters: a player id such as steam:76561198000000000`, {
        code: "invalid_player_id",
      });
    }

    const records = await privacy.list(project.ownerId, {
      limit,
      before,
      subject: playerId === null ? undefined : privacySubject(project.ownerId, playerId),
    });
    return json({
      records: records.map(({ id, action, actor, at, retained, finishedAt }) => ({ id, action, actor, at, retained, finishedAt })),
      next: records.length === limit ? records[records.length - 1].id : null,
    });
  }

  // --- server tickets: a player proving who they are to the game's server ---

  /**
   * `POST /api/player/ticket`: a one-time ticket for the signed-in player, to hand to the game's server
   * instead of their session. The ticket is returned once and stored only as a hash; it opens nothing by
   * itself, and is redeemed only by this project's secret key, in this scope, for this player, once.
   */
  async function issueTicket(request: Request): Promise<Response> {
    if (request.method !== "POST") throw methodNotAllowed("POST");
    const { project, player } = await requirePlayer(request);
    await readNoFields(request);
    const ticket = `pt_${randomBytes(32).toString("base64url")}`;
    const at = now();
    const expiresAt = new Date(at.getTime() + TICKET_TTL_MS).toISOString();
    const issued = await tickets.issue(project.ownerId, player.playerId, ticketHash(ticket), {
      expiresAt,
      now: at.toISOString(),
      max: MAX_TICKETS_PER_PLAYER,
    });
    if (!issued) {
      throw new HttpError(403, `A player may hold at most ${MAX_TICKETS_PER_PLAYER} unused tickets; they expire after two minutes`, {
        code: "ticket_limit",
        limit: MAX_TICKETS_PER_PLAYER,
      });
    }
    return json({ ticket, expiresAt });
  }

  /**
   * `POST /api/server/tickets/verify` `{ playerId, ticket }`, secret key: whether the player who connected to
   * the game's server is the one they claim. True once; every other case is the same refusal, so the answer
   * says nothing about why (unknown, expired, used, another player's, another project's or scope's).
   */
  async function verifyTicket(request: Request): Promise<Response> {
    const project = await requireSecretKey(request);
    if (request.method !== "POST") throw methodNotAllowed("POST");
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["playerId", "ticket"]);
    const { playerId, ticket } = body;
    if (typeof playerId !== "string" || !PLAYER_ID_RE.test(playerId)) {
      throw new HttpError(400, "playerId is not a player id: expected <provider>:<id>, e.g. steam:76561198000000000", {
        code: "invalid_player_id",
        field: "playerId",
      });
    }
    if (typeof ticket !== "string" || !TICKET_RE.test(ticket)) {
      throw new HttpError(400, "Invalid ticket (pt_ and 43 characters): pass the ticket the player's client got from POST /api/player/ticket", {
        code: "invalid_ticket",
        field: "ticket",
      });
    }
    const valid = await tickets.redeem(project.ownerId, playerId, ticketHash(ticket), now().toISOString());
    if (!valid) {
      throw new HttpError(403, "The ticket does not prove this player: it is unknown, expired (2 minutes), already used, or another player's. Have the client get a new one", {
        code: "ticket_rejected",
      });
    }
    // A real ticket of a banned player: used up, and not valid. Told apart from `ticket_rejected` so the game server
    // can say why; it learns nothing it could not read with the same key (`GET .../ban`).
    const ban = await banOf(project.ownerId, playerId);
    if (ban) throw playerBanned(ban);
    return json({ valid: true, playerId });
  }

  /**
   * `GET`, `PUT`, `DELETE /api/server/players/<id>/ban` (README, "Player bans"): a game server banning a player id of
   * its project and scope, reading the ban, lifting it. The secret key only, never a call grant: a studio's function
   * acting for the player who called it must not ban them (nor read or lift a ban). The store gets a keyed hash of
   * the id (`banSubject`) and the end, nothing else; a reason, if the game wants one, is its own `private.*` data.
   */
  async function playerBan(request: Request, subject: Subject & { actor: "server" }): Promise<Response> {
    refuseGrant(request);
    const owner = subject.project.ownerId;
    const hash = banSubject(owner, subject.playerId);
    const at = now().toISOString();
    if (request.method === "GET") {
      const ban = await bans.get(owner, hash, at);
      return json({ banned: ban !== null, expiresAt: ban?.expiresAt ?? null });
    }
    if (request.method === "PUT") {
      const body = await readJsonObject(request, limits.maxJsonBodyBytes);
      onlyFields(body, ["expiresAt"]);
      const expiresAt = body.expiresAt === null ? null : banExpiry(body.expiresAt);
      if (!Object.hasOwn(body, "expiresAt") || expiresAt === undefined || (expiresAt !== null && expiresAt <= at)) {
        throw new HttpError(400, "expiresAt must be null (banned for good) or a time in the future, ISO 8601 such as 2026-12-01T00:00:00Z", {
          code: "invalid_ban_expiry",
          field: "expiresAt",
        });
      }
      await bans.set(owner, hash, expiresAt, at);
      return json({ banned: true, expiresAt });
    }
    if (request.method === "DELETE") {
      await readNoFields(request);
      return json({ lifted: await bans.lift(owner, hash, at) });
    }
    throw methodNotAllowed("GET", "PUT", "DELETE");
  }

  /** A body for a request that takes no fields: empty or `{}`. Anything else is refused, never ignored. */
  async function readNoFields(request: Request): Promise<void> {
    await readOptionalFields(request, []);
  }

  /** A body that may be left out, or a JSON object of these fields alone. */
  async function readOptionalFields(request: Request, allowed: string[]): Promise<Record<string, unknown>> {
    const raw = await readBody(request, limits.maxJsonBodyBytes);
    if (raw.length === 0) return {};
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new HttpError(400, "The body must be empty or a JSON object", { code: "invalid_json" });
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new HttpError(400, "The body must be empty or a JSON object", { code: "invalid_body" });
    }
    onlyFields(body as Record<string, unknown>, allowed);
    return body as Record<string, unknown>;
  }

  // --- friends ---------------------------------------------------------------

  /** Which states each list shows, of the player's own side. `followers` is not on the player's side at all. */
  const FRIEND_LISTS: Record<string, readonly FriendState[]> = {
    friends: ["friends", "outgoing", "incoming"],
    following: ["following"],
    blocked: ["blocked"],
  };
  /** Each write route: the list in the path, the method, and whether it ends in `/accept`. */
  const FRIEND_WRITES: { list: string; method: string; accept: boolean; does: FriendWrite | FriendRemoval }[] = [
    { list: "friends", method: "PUT", accept: false, does: "request" },
    { list: "friends", method: "POST", accept: true, does: "accept" },
    { list: "friends", method: "DELETE", accept: false, does: "remove" },
    { list: "following", method: "PUT", accept: false, does: "follow" },
    { list: "following", method: "DELETE", accept: false, does: "unfollow" },
    { list: "followers", method: "DELETE", accept: false, does: "follower" },
    { list: "blocked", method: "PUT", accept: false, does: "block" },
    { list: "blocked", method: "DELETE", accept: false, does: "unblock" },
  ];
  /**
   * The player's friend code (`/api/player/friend-code`, or a server's `/api/server/players/<id>/friend-code`):
   *
   *   GET    friend-code          { code }: the player's code, made the first time it is asked for
   *   POST   friend-code/reset    { code }: a new code; the old one finds nobody from now on
   *
   * Neither changes a friend, so the project's `friends.player` only needs to let the player's client read; the
   * mode does not matter (a code is found the same way for a request or a follow). A reset has the friend-change
   * budget.
   */
  async function playerFriendCode(request: Request, subject: Subject & { actor: "player" | "server" }, reset: boolean): Promise<Response> {
    const takes = reset ? "POST" : "GET";
    if (request.method !== takes) throw methodNotAllowed(takes);
    queryOf(request, []);
    if (reset) await readNoFields(request);
    await friendsAllowed(subject, "read");
    const { project, playerId } = subject;
    const owner = project.ownerId;
    if (!reset) {
      const held = await friends.code(owner, playerId);
      if (held !== null) return json({ code: shownFriendCode(held) });
      // A lapsed project is read-only (`whileLapsed`): a read claims no first code by the way.
      if (lapsedRequests.has(request)) return json({ code: null });
    } else if (subject.actor === "player") {
      await spend(`friend-writes:${owner}:${playerId}`, limits.friendWritesPerMinute);
    }
    // 50 random bits: a code another player already holds is drawn again, and that is all but never needed.
    // A first code is claimed only while the player has none (`claimCode`): when another request made theirs in
    // between, this answers that one, so the player never ends with two and every caller is told the one stored.
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = newFriendCode();
      if (reset) {
        if (await friends.setCode(owner, playerId, code, { at: now().toISOString() })) return json({ code: shownFriendCode(code) });
      } else {
        const held = await friends.claimCode(owner, playerId, code, { at: now().toISOString() });
        if (held !== null) return json({ code: shownFriendCode(held) });
      }
    }
    throw new Error("could not draw a friend code no other player holds");
  }

  /**
   * Who holds a friend code (`GET /api/player/friend-codes/<code>`, a server's `/api/server/friend-codes/<code>`):
   * `{ playerId, displayName }`. The exact code only, within the subject's own project and scope: anything else is
   * `not_found`, like a code nobody was given. The name is shown: whoever handed out their code made themselves
   * known to whoever has it. A player's lookups have a budget of their own (`friendCodeLookupsPerMinute`).
   */
  async function friendCodeLookup(request: Request, subject: Subject & { actor: "player" | "server" }, typed: string): Promise<Response> {
    if (request.method !== "GET") throw methodNotAllowed("GET");
    queryOf(request, []);
    const code = readTypedFriendCode(typed);
    if (code === null) {
      throw new HttpError(400, "A friend code is 10 letters and digits, like 7K3QM-X9PDA", { code: "invalid_friend_code" });
    }
    await friendsAllowed(subject, "read");
    const owner = subject.project.ownerId;
    if (subject.actor === "player") await spend(`friend-code-lookups:${owner}:${subject.playerId}`, limits.friendCodeLookupsPerMinute);
    const holder = await friends.findCode(owner, code);
    if (holder === null) {
      throw new HttpError(404, "No player in this project and scope has this friend code: check it with the player who gave it", { code: "not_found" });
    }
    const [entry] = await named(owner, [{ playerId: holder }], () => true);
    return json({ playerId: entry.playerId, displayName: entry.displayName });
  }

  /** Followers per page, and the default. */
  const MAX_FOLLOWERS_PAGE = 100;
  const DEFAULT_FOLLOWERS_PAGE = 50;

  /**
   * Entries as every friend route answers them: each with the name the other player is shown under, but only when
   * that player made themselves known to this one (`known`): a friend, a request they sent, a follow of theirs.
   * Null otherwise, and null when not known yet. A name is never the answer to naming an id: that would tell
   * anyone whether the id has an account, and what it is called.
   */
  async function named<T extends { playerId: string }>(owner: string, entries: T[], known: (entry: T) => boolean): Promise<(T & { displayName: string | null })[]> {
    const shown = entries.filter(known).map((e) => e.playerId);
    const names = shown.length > 0 ? await statsStore.getDisplayNames(owner, shown) : {};
    return entries.map((e) => ({ ...e, displayName: known(e) ? (names[e.playerId] ?? null) : null }));
  }
  /** Who made themselves known to the player, of the player's own rows: a friend, or one who asked them. */
  const knownRow = (entry: FriendEntry) => entry.state === "friends" || entry.state === "incoming";

  /**
   * What the project's friends section lets this subject do, before anything is read or written. A server is held
   * to the mode (it is how friends work in the game) but never to the player access, which is about players'
   * clients. Writes and reads are refused alike as `server_only`: whether friends exist is no secret.
   */
  async function friendsAllowed(subject: Subject & { actor: "player" | "server" }, does: FriendWrite | FriendRemoval | "read"): Promise<void> {
    const settings = friendsOf((await policyOf(subject.project.ownerId)).policy);
    if (subject.actor === "player" && (settings.player === "none" || (does !== "read" && settings.player !== "write"))) {
      throw new HttpError(403, `In this game only the game's server manages friends (the access policy's friends.player is "${settings.player}")`, {
        code: "server_only",
      });
    }
    const twoWay = does === "request" || does === "accept";
    if ((twoWay && settings.mode === "follow") || (does === "follow" && settings.mode === "mutual")) {
      const what = settings.mode === "follow" ? "one-way: follow players instead" : "two-way: send a friend request instead";
      throw new HttpError(403, `Friends in this game are ${what}`, { code: "friends_mode", mode: settings.mode });
    }
  }

  /**
   * A player's friends, follows and blocks (`/api/player/friends|following|followers|blocked`), or a server's view
   * of one player's (`/api/server/players/<id>/...`): one handler, the subject decides whose. The other player comes
   * from the path and is only ever another player of the subject's own project and scope (the owner id is the
   * subject's). Whether that id has an account is not known here and not revealed: a request to an id nobody holds
   * waits like any other, and counts toward the sender's limit.
   *
   *   GET    friends                 friends, requests sent (`outgoing`) and received (`incoming`)
   *   PUT    friends/<id>            ask (or, when they already asked, become friends)
   *   POST   friends/<id>/accept     accept their request; 404 when there is none
   *   DELETE friends/<id>            unfriend, cancel a request, or decline one
   *   GET    following               whom the player follows
   *   PUT    following/<id>          follow, one-way: nothing reaches them
   *   DELETE following/<id>          unfollow
   *   GET    followers               who follows the player, a page at a time (`?limit=&after=`)
   *   DELETE followers/<id>          remove a follower
   *   GET    blocked                 whom the player blocked
   *   PUT    blocked/<id>            block: ends everything between the two; the one blocked is never told
   *   DELETE blocked/<id>            unblock
   *
   * Lists carry an ETag, so a client polling for new requests is answered 304 with no body until something changed.
   */
  async function playerFriends(request: Request, subject: Subject & { actor: "player" | "server" }, rest: string[]): Promise<Response> {
    const { project, playerId } = subject;
    const owner = project.ownerId;
    const [list, otherId, action] = rest;
    if (rest.length === 1) {
      if (request.method !== "GET") throw methodNotAllowed("GET");
      if (list === "followers") {
        const query = queryOf(request, ["limit", "after"]);
        const limit = integerParameter(query, "limit", { min: 1, max: MAX_FOLLOWERS_PAGE, fallback: DEFAULT_FOLLOWERS_PAGE, code: "invalid_limit" });
        const after = query.get("after") ?? undefined;
        if (after !== undefined && !PLAYER_ID_RE.test(after)) {
          throw new HttpError(400, "after must be the last player id of the previous page", { code: "invalid_cursor" });
        }
        await friendsAllowed(subject, "read");
        // One more than asked for says whether there is a next page.
        const page = await friends.followers(owner, playerId, { limit: limit + 1, ...(after ? { after } : {}) });
        const shown = page.slice(0, limit);
        const next = page.length > limit ? shown[shown.length - 1].playerId : null;
        // A follower made themselves known by following.
        return conditionalJson(request, { followers: await named(owner, shown, () => true), next });
      }
      queryOf(request, []);
      await friendsAllowed(subject, "read");
      const states = FRIEND_LISTS[list];
      const entries = (await friends.list(owner, playerId)).filter((e) => states.includes(e.state));
      return conditionalJson(request, { [list]: await named(owner, entries, knownRow) });
    }
    if (rest.length > 3 || (rest.length === 3 && action !== "accept")) throw new HttpError(404, "Not found");
    const route = FRIEND_WRITES.find((w) => w.list === list && w.accept === (rest.length === 3));
    if (!route) throw new HttpError(404, "Not found");
    if (!PLAYER_ID_RE.test(otherId)) {
      throw new HttpError(400, "Invalid player id: expected <provider>:<id>, e.g. steam:76561198000000000", { code: "invalid_player_id" });
    }
    if (otherId === playerId) throw new HttpError(400, "A player cannot befriend, follow or block themselves", { code: "cannot_friend_self" });
    const match = FRIEND_WRITES.find((w) => w.list === list && w.accept === route.accept && w.method === request.method);
    if (!match) {
      throw methodNotAllowed(...FRIEND_WRITES.filter((w) => w.list === list && w.accept === route.accept).map((w) => w.method));
    }
    queryOf(request, []);
    await readNoFields(request);
    await friendsAllowed(subject, match.does);
    // A player's friend changes have a budget of their own, and asking the same player again and again is bounded,
    // so no one can flood another with requests. A server is held to the project's server budget instead.
    if (subject.actor === "player") {
      await spend(`friend-writes:${owner}:${playerId}`, limits.friendWritesPerMinute);
      if (match.does === "request") await spend(`friend-asks:${owner}:${playerId}\n${otherId}`, limits.friendRequestsToOnePlayerPerHour, 1, HOUR);
    }

    if (match.does === "remove" || match.does === "unfollow" || match.does === "follower" || match.does === "unblock") {
      // Unblocking also lifts a kept block of whoever held this id before.
      // Ending a friendship cancels the player's trade offers to the other at this moment (`FriendStore`).
      const options = { at: now().toISOString(), ...(match.does === "unblock" ? { otherSubject: privacySubject(owner, otherId) } : {}) };
      return json({ removed: await friends.remove(owner, playerId, otherId, match.does, options) });
    }
    // Whether they were friends before, only when a rule waits for friend.added: the event is for a new friendship.
    const friendsBefore = (await wantsEvent(owner, "friend.added"))
      ? (await friends.list(owner, playerId)).some((e) => e.playerId === otherId && e.state === "friends")
      : null;
    const result = await friends.write(owner, playerId, otherId, match.does, {
      at: now().toISOString(),
      limits: {
        maxFriends: limits.maxFriendsPerPlayer,
        maxIncoming: limits.maxFriendRequestsPerPlayer,
        maxFollowing: limits.maxFollowingPerPlayer,
        maxBlocked: limits.maxBlockedPerPlayer,
      },
      other: {},
      // A kept block of an account that was deleted applies to whoever holds its id now: found by this.
      subjects: { player: privacySubject(owner, playerId) },
    });
    if (result.ok) {
      // Friends from this write on (not friends already): one event for each.
      if (friendsBefore === false && result.entry.state === "friends") {
        const source = subject.actor === "server" ? "server" : "player";
        await raiseEvents(subject.project, playerId, source, [{ type: "friend.added", data: { with: otherId } }]);
        await raiseEvents(subject.project, otherId, source, [{ type: "friend.added", data: { with: playerId } }]);
      }
      return json({ friend: (await named(owner, [result.entry], (e) => e.state === "friends"))[0] });
    }
    switch (result.reason) {
      case "not_found":
        throw new HttpError(404, "There is no friend request from this player to accept", { code: "not_found" });
      case "blocked":
        throw new HttpError(409, "This player is blocked: unblock them first (DELETE .../blocked/<id>)", { code: "blocked" });
      case "friend_limit":
        throw new HttpError(403, `A player may have at most ${limits.maxFriendsPerPlayer} friends and requests sent, together: remove a friend or cancel a request first`, {
          code: "friend_limit",
          limit: limits.maxFriendsPerPlayer,
        });
      case "blocked_limit":
        throw new HttpError(403, `A player may block at most ${limits.maxBlockedPerPlayer} players: unblock one first`, {
          code: "blocked_limit",
          limit: limits.maxBlockedPerPlayer,
        });
      case "following_limit":
        throw new HttpError(403, `A player may follow at most ${limits.maxFollowingPerPlayer} players: unfollow one first`, {
          code: "following_limit",
          limit: limits.maxFollowingPerPlayer,
        });
      case "request_waiting":
        throw new HttpError(409, "This player asked to be your friend: accept or decline that first", { code: "request_waiting" });
    }
  }

  /**
   * A leaderboard among the player and everyone they are friends with or follow (`/api/leaderboards/<name>/friends`):
   * the same ranking as the full board (value, then who got there first, then player id), over at most
   * `MAX_RANKED_PLAYERS` players. Pending requests do not count: neither side has agreed yet.
   */
  async function leaderboardOfFriends(request: Request, subject: Subject & { actor: "player" }, rawName: string): Promise<Response> {
    if (request.method !== "GET") throw methodNotAllowed("GET");
    const query = queryOf(request, ["period"]);
    const owner = subject.project.ownerId;
    await friendsAllowed(subject, "read");
    const { definition, period } = await leaderboardOf(owner, rawName, query);
    playersOnly(definition);
    const circle = (await friends.list(owner, subject.playerId)).filter((e) => e.state === "friends" || e.state === "following").map((e) => e.playerId);
    const ids = [subject.playerId, ...circle].slice(0, MAX_RANKED_PLAYERS);
    const sign = definition.order === "desc" ? -1 : 1;
    const ranked = (await statsStore.valuesOf(owner, definition.name, period, ids)).sort(
      (a, b) => sign * (a.value - b.value) || byteCompare(a.updatedAt, b.updatedAt) || byteCompare(a.playerId, b.playerId)
    );
    const entries = ranked.map((row, i) => ({ rank: i + 1, playerId: row.playerId, displayName: row.displayName, value: row.value }));
    return json({ name: definition.name, period, entries });
  }

  // --- stats and leaderboards ------------------------------------------------

  /**
   * The project's stat definitions, read for every request and never cached: a removed stat must stop taking
   * writes at once, and a write is applied only under the exact text it was decided under. Definitions that
   * cannot be understood define nothing: every stat is unknown until they are replaced.
   */
  async function statDefinitionsOf(
    ownerId: string
  ): Promise<{ definitions: StatDefinitions; isDefault: boolean; stored: string | null; readable: boolean }> {
    const stored = await statsStore.getDefinitions(ownerId);
    if (stored === null) return { definitions: DEFAULT_STATS, isDefault: true, stored, readable: true };
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(stored);
    } catch {
      // Handled below: unreadable is invalid.
    }
    const checked = validateStats(parsed);
    if (checked.ok) return { definitions: checked.definitions, isDefault: false, stored, readable: true };
    console.error(`[backend] the stored stat definitions of ${ownerId} are invalid; no stat can be used until they are replaced`);
    return { definitions: { version: 1, stats: [] }, isDefault: false, stored, readable: false };
  }

  function checkStatName(value: unknown, extra: Record<string, unknown> = {}): string {
    if (typeof value !== "string" || !NAME_RE.test(value)) {
      const where = typeof extra.index === "number" ? `Update ${extra.index}: ` : "";
      throw new HttpError(400, `${where}invalid stat name: ${NAME_RULE}`, { code: "invalid_stat_name", ...extra });
    }
    return value;
  }

  /** A stat that is not defined, or no longer: the same answer whether values were ever written to that name. */
  function unknownStat(name: string, extra: Record<string, unknown> = {}): HttpError {
    return new HttpError(
      404,
      `No stat "${name}" is defined in this project and scope: define it with the admin key (PUT /api/admin/stats), or let the game's server create it by writing it`,
      { code: "unknown_stat", ...extra, name }
    );
  }

  /** A value held, in a player's export: every period, with no definition (it may be a previous period's). */
  function statValueResponse(value: StatValue) {
    return { name: value.name, value: value.value, period: value.period, updatedAt: value.updatedAt };
  }

  /**
   * One stat of a player, as the stats routes answer it: the value in the current period (null when none yet),
   * and the definition it is kept under, so a game shows a stat it never wrote and knows when it starts over.
   * One shape for the listing, a write's answer, the player and the server. A seasonal stat between seasons has no
   * current period: `period`, `value` and `nextResetAt` are null.
   */
  function statResponse(definition: StatDefinition, value: StatValue | null, period: string | null, nextResetAt: Date | null) {
    return {
      name: definition.name,
      value: value?.value ?? null,
      period,
      updatedAt: value?.updatedAt ?? null,
      aggregation: definition.aggregation,
      order: definition.order,
      reset: definition.reset,
      writes: definition.writes,
      min: definition.min ?? null,
      max: definition.max ?? null,
      maxChange: definition.maxChange ?? null,
      entity: definition.entity ?? null,
      description: definition.description ?? null,
      nextResetAt: nextResetAt?.toISOString() ?? null,
    };
  }

  /** The name a player has on leaderboards, from their sign-in: one line, bounded; null when nothing is left of it. */
  function leaderboardNameOf(value: unknown): string | null {
    // The same cleaning as every name a player shows to others (names.ts).
    return cleanName(value);
  }

  /**
   * A signed-in player using stats or leaderboards. Their leaderboard name is refreshed from what the identity
   * service says it is now, so a server writing their stats never has to know it.
   */
  async function asStatsPlayer(request: Request): Promise<Subject> {
    const { project, player } = await requirePlayer(request);
    await storeLeaderboardName(request, project, player);
    return { project, playerId: player.playerId, entityId: PLAYER_ENTITY, actor: "player" };
  }

  /** Stores the name the signed-in player is shown under on leaderboards, when it changed (`asStatsPlayer`). */
  async function storeLeaderboardName(request: Request, project: ProjectContext, player: Player): Promise<void> {
    const name = leaderboardNameOf(player.displayName);
    // requirePlayer resolved a session, so one was presented.
    const token = presented.get(request)?.sessionToken;
    // A lapsed project is read-only: its boards keep the name they have.
    if (name !== null && token && !lapsedRequests.has(request)) {
      try {
        await statsStore.setDisplayName(project.ownerId, player.playerId, name, sessionTag(token));
      } catch (err) {
        // Refused because the account is being or has been deleted: the name is simply not stored. The request
        // goes on: a read shows what any player sees, and a write meets the same refusal on its own.
        const code = err instanceof HttpError ? err.extra.code : undefined;
        if (code !== "account_being_deleted" && code !== "account_deleted") throw err;
      }
    }
  }

  /** `{ updates: [{ name, value }] }`: checked whole, against every bound, before any work. */
  async function readStatUpdates(request: Request): Promise<{ name: string; value: number }[]> {
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["updates"]);
    const list = body.updates;
    if (!Array.isArray(list) || list.length === 0) {
      throw new HttpError(400, 'The body must be { "updates": [ { "name": ..., "value": ... } ] } with at least one update', {
        code: "invalid_body",
        field: "updates",
      });
    }
    if (list.length > MAX_STAT_UPDATES) {
      throw new HttpError(400, `At most ${MAX_STAT_UPDATES} updates per request, and this one has ${list.length}: send them in several requests`, {
        code: "too_many_updates",
        limit: MAX_STAT_UPDATES,
      });
    }
    const seen = new Set<string>();
    return list.map((raw: unknown, index) => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new HttpError(400, `Update ${index}: must be an object with "name" and "value"`, { code: "invalid_update", index });
      }
      const update = raw as Record<string, unknown>;
      onlyFields(update, ["name", "value"], { index });
      const name = checkStatName(update.name, { index });
      if (seen.has(name)) {
        throw new HttpError(400, `Update ${index}: "${name}" appears twice in one request`, { code: "duplicate_stat", index, name });
      }
      seen.add(name);
      if (typeof update.value !== "number" || !Number.isSafeInteger(update.value)) {
        throw new HttpError(400, `Update ${index}: value must be an integer from -${MAX_STAT_VALUE} to ${MAX_STAT_VALUE}`, {
          code: "invalid_stat_value",
          index,
          name,
          min: -MAX_STAT_VALUE,
          max: MAX_STAT_VALUE,
        });
      }
      return { name, value: update.value };
    });
  }

  /**
   * The stats a server's write names that are not defined yet, as definitions with every default, or none.
   * Only a server creates stats: a player's write to an undefined stat is refused (a modified client could
   * otherwise fill the project's stats). Definitions that cannot be read are never replaced this way; they
   * stay for the admin to replace. The project's limit counts what it would end with.
   */
  function statsToCreate(subject: Subject, updates: { name: string }[], current: { definitions: StatDefinitions; readable: boolean }) {
    if (subject.actor !== "server" || !current.readable) return [];
    const defined = new Set(current.definitions.stats.map((d) => d.name));
    let room = MAX_STATS - current.definitions.stats.length;
    const created: StatDefinition[] = [];
    for (const [index, { name }] of updates.entries()) {
      if (defined.has(name)) continue;
      if (room-- <= 0) {
        const message = `Update ${index}: "${name}" is not defined, and creating it would pass the limit of ${MAX_STATS} stats per project and scope; nothing was changed. Remove unused stats with PUT /api/admin/stats`;
        throw new HttpError(403, message, { code: "stat_limit", limit: MAX_STATS, index, name });
      }
      // Kept per whatever it was written through: the player, or the type of the entity whose stats route this is.
      created.push({ name, ...CREATED_STAT, ...(subject.entityType !== undefined ? { entity: subject.entityType } : {}) });
    }
    return created;
  }

  /**
   * A player's stats: `GET` every defined stat with its current-period value (null when none), `POST` updates.
   * One handler for the player and the server routes; a player may write only stats defined with
   * `writes: "player"`, refused by name before anything is read. A server's write to a stat that is not
   * defined creates it with defaults, in the same step as the write (`statsToCreate`).
   *
   * A stat is kept per player or per entity of one type (`StatDefinition.entity`), and a subject has only the
   * stats of its own level: the player's routes list and write the stats kept per player, an entity's route
   * those kept per its type. A write to a stat of another level is refused by name, so a player's value never
   * lands among entities' or an entity's among players'.
   */
  async function playerStats(request: Request, subject: Subject): Promise<Response> {
    const owner = subject.project.ownerId;
    // No parameters: ?period=previous must be refused, never answered with the current period.
    queryOf(request, []);

    if (request.method === "GET") {
      const { definitions } = await statDefinitionsOf(owner);
      const at = now();
      // The calendar only when a stat listed starts over each season.
      const seasonal = definitions.stats.some((d) => statIsOf(d, subject.entityType) && d.reset === "season");
      const { calendar } = seasonal ? await seasonsOf(owner) : { calendar: DEFAULT_SEASONS };
      const held = new Map((await statsStore.list(owner, subject.playerId, subject.entityId)).map((v) => [`${v.name}\n${v.period}`, v]));
      const stats = definitions.stats.filter((d) => statIsOf(d, subject.entityType)).map((d) => {
        // A seasonal stat between seasons has no current period, so no current value.
        const { current, nextResetAt } = statPeriods(d.reset, at, calendar);
        return statResponse(d, current === null ? null : (held.get(`${d.name}\n${current}`) ?? null), current, nextResetAt);
      });
      return json({ stats });
    }
    if (request.method !== "POST") throw methodNotAllowed("GET", "POST");

    const updates = await readStatUpdates(request);
    // The values before, only when a rule waits for stat.changed: `previous` in the events. Read just before the write,
    // so a write racing this one may make it stale (README, "Events and rules").
    const before = (await wantsEvent(owner, "stat.changed"))
      ? new Map((await statsStore.list(owner, subject.playerId, subject.entityId)).map((v) => [`${v.name}\n${v.period}`, v.value]))
      : null;
    for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS; attempt++) {
      const current = await statDefinitionsOf(owner);
      const { definitions, stored } = current;
      // The secret key's exception only: a function's call grant never creates a definition (a function passing on a
      // name its player chose would otherwise let players fill the project's stats).
      const created = viaGrant.has(request) ? [] : statsToCreate(subject, updates, current);
      let newDefinitions: string | undefined;
      if (created.length > 0) {
        // Built like an admin's: the same validator, so a created stat is one an admin could have written.
        const checked = validateStats({ version: 1, stats: [...definitions.stats, ...created] });
        if (!checked.ok) throw new Error("stats created by a write do not validate");
        newDefinitions = JSON.stringify(checked.definitions);
      }
      const byName = new Map<string, StatDefinition>([...definitions.stats, ...created].map((d) => [d.name, d]));
      const at = now();
      // Read for every request that writes a seasonal stat, never kept: a season that ended takes no more writes at once.
      const seasonal = updates.some(({ name }) => byName.get(name)?.reset === "season");
      const { calendar } = seasonal ? await seasonsOf(owner) : { calendar: DEFAULT_SEASONS };
      const open = await openTypes(owner, subject.actor === "server");
      const writes = updates.map(({ name, value }, index): StatWrite => {
        const definition = byName.get(name);
        // A stat kept per a type that does not exist for the caller does not exist for them either.
        if (!definition || !statOpen(definition, open)) throw unknownStat(name, { index });
        if (!statIsOf(definition, subject.entityType)) {
          const kept = definition.entity === undefined ? "per player: write it through the player's stats" : `per entity of type "${definition.entity}": write it through such an entity's stats`;
          throw new HttpError(400, `Update ${index}: "${name}" is kept ${kept}; nothing was changed`, {
            code: "stat_wrong_entity",
            index,
            name,
            entity: definition.entity ?? null,
          });
        }
        if (subject.actor !== "server" && definition.writes !== "player") {
          const refusal = serverOnly(`stat ("${name}"): its definition says writes: "server"`);
          Object.assign(refusal.extra, { index, name });
          throw refusal;
        }
        const { current: period, keep } = statPeriods(definition.reset, at, calendar);
        if (period === null) {
          throw new HttpError(409, `Update ${index}: "${name}" starts over each season, and no season is running; nothing was changed`, {
            code: "no_season",
            index,
            name,
          });
        }
        const bounds = {
          ...(definition.min !== undefined ? { min: definition.min } : {}),
          ...(definition.max !== undefined ? { max: definition.max } : {}),
          ...(definition.maxChange !== undefined ? { maxChange: definition.maxChange } : {}),
        };
        return { name, value, aggregation: definition.aggregation, period, keep, ...bounds };
      });
      await progressOnlyGrows(owner, writes);
      // The request already spent one; every further update is one more.
      if (attempt === 0 && updates.length > 1) {
        const budget = budgetOf(subject, request);
        await spend(budget.name, budget.limit, updates.length - 1);
      }
      // Each stat created is recorded in the history in the same step as the definitions and the values: all of
      // it happens or none of it, so a request that failed is always safe to send again (a sum never counts twice).
      const history =
        created.length > 0
          ? { records: created.map(({ name }) => configRecord(subject.project, { area: "stats", action: "created", key: name }, "server_key")), keep: MAX_CONFIG_RECORDS }
          : undefined;
      let result: StatApplyResult;
      try {
        const options = { at: at.toISOString(), definitions: stored, newDefinitions, history };
        result = await statsStore.apply(owner, subject.playerId, writes, options, subject.entityId);
      } catch (err) {
        // Only a failure of the store is the history's: an entity that was deleted is its own answer.
        if (!history || err instanceof EntityGoneError) throw err;
        console.error("[backend] stats write with its history record failed:", err instanceof Error ? err.message : err);
        throw new HttpError(503, "Our side could not add the stats this write creates to the configuration history, so nothing was changed: send it again", {
          code: "not_recorded",
        });
      }
      if (result.ok) {
        for (const { name } of created) console.log(`[backend] server: stat "${name}" of ${owner} was created by a write`);
        if (before) {
          const entity = subject.entityId === PLAYER_ENTITY ? null : { type: subject.entityType ?? "", id: subject.entityId };
          const changed = result.values.flatMap((v) => {
            const previous = before.get(`${v.name}\n${v.period}`) ?? null;
            return previous === v.value ? [] : [{ type: "stat.changed", entity, data: { stat: v.name, previous, value: v.value, period: v.period } }];
          });
          await raiseEvents(subject.project, subject.playerId, subject.actor === "server" ? "server" : "player", changed);
        }
        return json({
          stats: result.values.map((v) => {
            const definition = byName.get(v.name) as StatDefinition;
            return statResponse(definition, v, v.period, statPeriods(definition.reset, at, calendar).nextResetAt);
          }),
        });
      }
      if (result.reason === "out_of_bounds") {
        const { name, min = -MAX_STAT_VALUE, max = MAX_STAT_VALUE } = writes[result.index];
        throw new HttpError(400, `Update ${result.index}: "${name}" may hold only ${min} to ${max}, and this write would leave that; nothing was changed`, {
          code: "stat_out_of_bounds",
          index: result.index,
          name,
          min,
          max,
        });
      }
      if (result.reason === "change_too_large") {
        const { name, maxChange } = writes[result.index];
        throw new HttpError(400, `Update ${result.index}: one write may move "${name}" by at most ${maxChange}, and this one would move it further; nothing was changed`, {
          code: "stat_change_too_large",
          index: result.index,
          name,
          maxChange,
        });
      }
      if (result.reason === "out_of_range") {
        throw new HttpError(400, `Update ${result.index}: the sum would leave the range a stat holds (±${MAX_STAT_VALUE}); nothing was changed`, {
          code: "stat_out_of_range",
          index: result.index,
          name: updates[result.index].name,
          min: -MAX_STAT_VALUE,
          max: MAX_STAT_VALUE,
        });
      }
      // The definitions changed between reading them and writing: decide again under the new ones.
    }
    throw new HttpError(409, "The stat definitions changed (an admin's change, or a stat a server created) while this was written; nothing was changed: send it again", {
      code: "definitions_changed",
    });
  }

  /**
   * A battle pass's progress only grows: a negative write to a seasonal `sum` stat that a pass of the catalog reads
   * (`PassDefinition.stat`) is refused by name, so what a claim unlocked never shrinks between the claim's read of the
   * progress and its write (`passStatOf`). The catalog is read only for such a write. A pass added to the catalog
   * while such a write runs is not seen by it: the one moment the rule can be missed.
   */
  async function progressOnlyGrows(owner: string, writes: StatWrite[]): Promise<void> {
    const lowering = writes.flatMap((w, index) => (w.aggregation === "sum" && w.value < 0 && w.period.startsWith("season:") ? [{ name: w.name, index }] : []));
    if (lowering.length === 0) return;
    const progress = new Set(((await itemCatalogOf(owner)).catalog.passes ?? []).map((p) => p.stat));
    const refused = lowering.find((w) => progress.has(w.name));
    if (!refused) return;
    throw new HttpError(400, `Update ${refused.index}: "${refused.name}" is a battle pass's progress, which only grows: a negative write is refused; nothing was changed`, {
      code: "stat_only_grows",
      index: refused.index,
      name: refused.name,
    });
  }

  /** Refuses a query parameter the route does not take, or one given twice: a misspelled `perod` must not read today. */
  function queryOf(request: Request, allowed: readonly string[]): URLSearchParams {
    const query = new URL(request.url).searchParams;
    for (const name of new Set(query.keys())) {
      const named = ECHO_FIELD_RE.test(name);
      if (!allowed.includes(name)) {
        const takes = allowed.length > 0 ? `this request takes only ${allowed.join(", ")}` : "this request takes no query parameters";
        throw new HttpError(400, `Unknown query parameter${named ? ` "${name}"` : ""}: ${takes}`, {
          code: "unknown_parameter",
          ...(named ? { parameter: name } : {}),
          allowed,
        });
      }
      if (query.getAll(name).length > 1) {
        throw new HttpError(400, `The query parameter${named ? ` "${name}"` : ""} is given more than once: give it once`, {
          code: "duplicate_parameter",
          parameter: name,
        });
      }
    }
    return query;
  }

  function integerParameter(query: URLSearchParams, name: string, bounds: { min: number; max: number; fallback: number; code: string }): number {
    const text = query.get(name);
    if (text === null) return bounds.fallback;
    const value = /^\d{1,6}$/.test(text) ? Number(text) : Number.NaN;
    if (!(value >= bounds.min && value <= bounds.max)) {
      throw new HttpError(400, `${name} must be a whole number from ${bounds.min} to ${bounds.max} (left out: ${bounds.fallback})`, {
        code: bounds.code,
        min: bounds.min,
        max: bounds.max,
      });
    }
    return value;
  }

  /**
   * The entity types that exist for a caller, for deciding which stats do: every type for a server (null), and
   * for anyone else (a player, a visitor, the support grant) those the policy declares and opens to players'
   * clients. A stat kept per any other type is answered exactly like one that is not defined: neither its
   * board nor a refusal ever names a type the caller is not to know of.
   */
  async function openTypes(owner: string, server: boolean): Promise<Set<string> | null> {
    if (server) return null;
    return new Set(entityTypesOf((await policyOf(owner)).policy).filter((t) => t.player !== "none").map((t) => t.name));
  }
  function statOpen(definition: StatDefinition, open: Set<string> | null): boolean {
    return open === null || definition.entity === undefined || open.has(definition.entity);
  }

  /** The stat a leaderboard ranks, and which of its periods (`?period=current|previous`). `server`: who reads (`openTypes`). */
  async function leaderboardOf(owner: string, rawName: string, query: URLSearchParams, server = false): Promise<{ definition: StatDefinition; period: string }> {
    const which = query.get("period") ?? "current";
    if (which !== "current" && which !== "previous") {
      throw new HttpError(400, 'period must be "current" or "previous"', { code: "invalid_period" });
    }
    const name = checkStatName(rawName);
    const definition = (await statDefinitionsOf(owner)).definitions.stats.find((d) => d.name === name);
    if (!definition || !statOpen(definition, await openTypes(owner, server))) throw unknownStat(name);
    const at = now();
    // The calendar only for a seasonal stat: every other one's periods are the UTC calendar's.
    const periods = statPeriods(definition.reset, at, definition.reset === "season" ? (await seasonsOf(owner)).calendar : DEFAULT_SEASONS);
    const period = which === "current" ? periods.current : periods.previous;
    if (period === null && which === "current") {
      // Only a seasonal stat has no current period: between seasons. Last season's board is ?period=previous.
      throw new HttpError(409, `"${name}" starts over each season, and no season is running: read ?period=previous`, { code: "no_season", name });
    }
    if (period === null) {
      const why = definition.reset === "season" ? "no season has ended yet" : "it never resets";
      throw new HttpError(400, `"${name}" has no previous period: ${why}`, { code: "invalid_period" });
    }
    return { definition, period };
  }

  /** The boards that rank players around one player (`/me`, `/friends`) have no meaning for a stat kept per entity. */
  function playersOnly(definition: StatDefinition): void {
    if (definition.entity === undefined) return;
    throw new HttpError(400, `"${definition.name}" ranks entities of type "${definition.entity}", not players: read the leaderboard itself`, {
      code: "entity_leaderboard",
      name: definition.name,
      entity: definition.entity,
    });
  }

  /**
   * A page of a leaderboard: the player, server and support routes, one shape. Rank, player id, leaderboard
   * name and value only: nothing else of any player is read here, and the access policy (data and files) has
   * nothing to say about it. That is also why a support grant reads it with nothing recorded per player: it is
   * what any signed-in player of the project already sees.
   *
   * A stat kept per entity (`StatDefinition.entity`) ranks the registered entities of that type instead, and
   * only those: never a player's own value, as a board of players never ranks an entity's. Each entry names the
   * entity, its type and its player; its name only to a server, or when the type is `public` (to other players
   * an entity of another type has no name to look up either). A type the policy no longer declares ranks nothing.
   */
  async function leaderboardPage(request: Request, project: ProjectContext, rawName: string, actor: "player" | "server" | "support"): Promise<Response> {
    if (request.method !== "GET") throw methodNotAllowed("GET");
    const query = queryOf(request, ["limit", "offset", "period"]);
    const limit = integerParameter(query, "limit", { min: 1, max: MAX_LEADERBOARD_LIMIT, fallback: DEFAULT_LEADERBOARD_LIMIT, code: "invalid_limit" });
    const offset = integerParameter(query, "offset", { min: 0, max: MAX_LEADERBOARD_OFFSET, fallback: 0, code: "invalid_offset" });
    const { definition, period } = await leaderboardOf(project.ownerId, rawName, query, actor === "server");
    if (definition.entity !== undefined) {
      const type = entityTypesOf((await policyOf(project.ownerId)).policy).find((t) => t.name === definition.entity);
      const ranked = type ? await statsStore.topEntities(project.ownerId, definition.name, period, type.name, { order: definition.order, limit: limit + 1, offset }) : [];
      const named = actor === "server" || type?.public === true;
      const entries = ranked.slice(0, limit).map((row, i) => ({
        rank: offset + i + 1,
        entityId: row.entityId,
        type: row.type,
        name: named ? row.name : null,
        playerId: row.playerId,
        displayName: row.displayName,
        value: row.value,
      }));
      const more = ranked.length > limit && offset + limit <= MAX_LEADERBOARD_OFFSET;
      return json({ name: definition.name, period, entity: definition.entity, entries, next: more ? offset + limit : null });
    }
    // One more than asked for says whether there is a next page.
    const rows = await statsStore.top(project.ownerId, definition.name, period, { order: definition.order, limit: limit + 1, offset });
    const entries = rows.slice(0, limit).map((row, i) => ({ rank: offset + i + 1, playerId: row.playerId, displayName: row.displayName, value: row.value }));
    const more = rows.length > limit && offset + limit <= MAX_LEADERBOARD_OFFSET;
    return json({ name: definition.name, period, entries, next: more ? offset + limit : null });
  }

  /**
   * The signed-in player's own place on a leaderboard, with `radius` entries above and below. Ranked no deeper
   * than a page reads (`MAX_LEADERBOARD_OFFSET` ahead of them): further down, the player gets their value and
   * `beyond` (the deepest rank shown), not a rank, so the work of one request never grows with the board.
   */
  async function leaderboardAroundMe(request: Request, subject: Subject, rawName: string): Promise<Response> {
    if (request.method !== "GET") throw methodNotAllowed("GET");
    const query = queryOf(request, ["radius", "period"]);
    const radius = integerParameter(query, "radius", { min: 0, max: MAX_LEADERBOARD_RADIUS, fallback: DEFAULT_LEADERBOARD_RADIUS, code: "invalid_radius" });
    const owner = subject.project.ownerId;
    const { definition, period } = await leaderboardOf(owner, rawName, query);
    playersOnly(definition);
    // The deepest rank a page shows first (offset at most MAX_LEADERBOARD_OFFSET), so `top` below never reads deeper.
    const deepest = MAX_LEADERBOARD_OFFSET + 1;
    const me = await statsStore.position(owner, subject.playerId, definition.name, period, definition.order, deepest);
    if (!me) return json({ name: definition.name, period, rank: null, value: null, beyond: null, entries: [] });
    if (me.rank === null) return json({ name: definition.name, period, rank: null, value: me.value, beyond: deepest, entries: [] });
    const start = Math.max(0, me.rank - 1 - radius);
    const rows = await statsStore.top(owner, definition.name, period, { order: definition.order, limit: me.rank - start + radius, offset: start });
    const entries = rows.map((row, i) => ({ rank: start + i + 1, playerId: row.playerId, displayName: row.displayName, value: row.value }));
    return json({ name: definition.name, period, rank: me.rank, value: me.value, beyond: null, entries });
  }

  /** The project's stat definitions for this scope: read, replace, or remove them all. Admin key only. */
  async function statDefinitionsAdmin(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    const owner = project.ownerId;

    if (request.method === "GET") {
      const { definitions, isDefault } = await statDefinitionsOf(owner);
      return json({ definitions, isDefault });
    }

    if (request.method === "PUT") {
      const checked = validateStats(await readJsonObject(request, limits.maxJsonBodyBytes));
      if (!checked.ok) {
        const [first] = checked.problems;
        const more = checked.problems.length > 1 ? ` (and ${checked.problems.length - 1} more)` : "";
        throw new HttpError(400, `The stat definitions are not valid: ${first.path || "/"}: ${first.message}${more}`, {
          code: "invalid_stats",
          problems: checked.problems,
          schema: "/api/schema/stats",
        });
      }
      // Values outlive a change only for a stat that stays, with periods that still mean the same thing: decided
      // against the definitions read here, and replaced only if they are still those (another admin's change, or
      // a server's write creating a stat, may land in between; then decide again).
      let replaced = false;
      for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS && !replaced; attempt++) {
        const { definitions: before, stored } = await statDefinitionsOf(owner);
        const keep = checked.definitions.stats.filter((d) => before.stats.some((b) => statValuesCarryOver(b, d))).map((d) => d.name);
        replaced = await statsStore.setDefinitions(owner, JSON.stringify(checked.definitions), keep, stored);
      }
      if (!replaced) {
        throw new HttpError(409, "The stat definitions kept changing while these replaced them; nothing was changed: send it again", {
          code: "definitions_changed",
        });
      }
      console.log(`[backend] admin: the stat definitions of ${owner} were replaced`);
      await recordChange(request, project, owner, { area: "stats", action: "replaced", key: null });
      return json({ definitions: checked.definitions, isDefault: false });
    }

    if (request.method === "DELETE") {
      await statsStore.setDefinitions(owner, null, []);
      console.log(`[backend] admin: the stat definitions of ${owner} were removed`);
      await recordChange(request, project, owner, { area: "stats", action: "reset", key: null });
      return json({ definitions: DEFAULT_STATS, isDefault: true });
    }

    throw methodNotAllowed("GET", "PUT", "DELETE");
  }

  /**
   * POST /api/admin/stats/check: judges stat definitions exactly as a replacement would, against the ones stored
   * in this scope, and stores nothing. 200 `{ valid: true, definitions, valuesDeleted }` (the stats whose values
   * that replacement would delete, now) or `{ valid: false, problems }`.
   */
  async function statDefinitionsCheck(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    if (request.method !== "POST") throw methodNotAllowed("POST");
    const checked = validateStats(await readJsonObject(request, limits.maxJsonBodyBytes));
    if (!checked.ok) return json({ valid: false, problems: checked.problems });
    const { definitions: before } = await statDefinitionsOf(project.ownerId);
    const valuesDeleted = before.stats
      .filter((b) => !checked.definitions.stats.some((d) => statValuesCarryOver(b, d)))
      .map((b) => b.name);
    return json({ valid: true, definitions: checked.definitions, valuesDeleted });
  }

  // --- items and inventory -----------------------------------------------------

  const readCatalog = createCatalogReader(undefined, paymentProviders);

  /**
   * The project's item catalog, its text read for every request and never cached: a removed item must stop taking
   * changes at once, and a change is applied only under the exact text it was decided under. Only what that text
   * parses to is remembered (`createCatalogReader`). A catalog that cannot be understood defines nothing: every
   * item is unknown until it is replaced.
   */
  async function itemCatalogOf(ownerId: string): Promise<{ catalog: ItemCatalog; isDefault: boolean; stored: string | null; unreadable: boolean }> {
    const stored = await inventory.getDefinitions(ownerId);
    if (stored === null) return { catalog: DEFAULT_ITEMS, isDefault: true, stored, unreadable: false };
    // Parsed and validated once per exact text; the text itself is read above every time.
    const checked = readCatalog(stored);
    if (checked.ok) return { catalog: checked.catalog, isDefault: false, stored, unreadable: false };
    console.error(`[backend] the stored item catalog of ${ownerId} is invalid; no item can be used until it is replaced`);
    return { catalog: { version: 1, items: [] }, isDefault: false, stored, unreadable: true };
  }

  /**
   * The items whose stacks go when `after` replaces `before`: removed, now kept per something else, or made a pass
   * item, no longer one, or the pass item of another season (a pass's row runs until its season's end).
   */
  function itemsRemoved(before: ItemCatalog, after: ItemCatalog): string[] {
    const [passesBefore, passesAfter] = [passesOf(before), passesOf(after)];
    return before.items
      .filter((b) => !after.items.some((d) => itemStacksCarryOver(b, d)) || passesBefore.get(b.name)?.season !== passesAfter.get(b.name)?.season)
      .map((b) => b.name);
  }

  /**
   * Which stacks a replacement removes: those of the items `itemsRemoved` names; or, when the stored catalog
   * cannot be read (which items it held, and per what, is unknown), those of every item the new one does not name.
   * The one rule for a replacement and its check.
   */
  function stacksRemovedBy(before: ItemCatalog, unreadable: boolean, after: ItemCatalog): CatalogStackRemoval {
    return unreadable ? { keepOnly: after.items.map((d) => d.name) } : { remove: itemsRemoved(before, after) };
  }

  /** An item kept per a type that does not exist for the caller does not exist for them either (`openTypes`). */
  function itemOpen(definition: ItemDefinition, open: Set<string> | null): boolean {
    return open === null || definition.entity === undefined || open.has(definition.entity);
  }

  /** An item that is not in the catalog, or not for this caller to know of: one answer for both. */
  function unknownItem(item: string, index: number): HttpError {
    return new HttpError(
      404,
      `Operation ${index}: no item "${item}" is in this project's catalog; nothing was changed. Items are added with the admin key (PUT /api/admin/items)`,
      { code: "unknown_item", index, item }
    );
  }

  /** One item of the catalog as players read it: every field, the ones not set as null. */
  function catalogItemResponse(definition: ItemDefinition) {
    return {
      name: definition.name,
      kind: definition.kind,
      maxStack: definition.maxStack,
      price: definition.price ?? null,
      consume: definition.consume,
      entity: definition.entity ?? null,
      description: definition.description ?? null,
      duration: definition.duration ?? null,
      contents: definition.contents ?? null,
      consumeGrants: definition.consumeGrants ?? null,
      purchaseLimit: definition.purchaseLimit ?? null,
      instanced: definition.instanced === true,
      data: definition.data ?? null,
      tradable: definition.tradable === true,
      paid: definition.paid === true,
      listed: itemListed(definition),
    };
  }

  /**
   * What players read of the catalog (`GET /api/catalog`), and what is left out of it and why: an item `listed:
   * false` (`unlisted`), or kept per an entity type the policy closes to players' clients (`entity_hidden`) or does not
   * declare (`entity_undeclared`). The one rule for the players' catalog and the admin's player view, so the view
   * never says other than what players read.
   */
  async function playerCatalogOf(ownerId: string) {
    const { catalog } = await itemCatalogOf(ownerId);
    const open = await openTypes(ownerId, false);
    const declared = new Set(entityTypesOf((await policyOf(ownerId)).policy).map((t) => t.name));
    const items: ItemDefinition[] = [];
    const leftOut: { name: string; reason: "unlisted" | "entity_hidden" | "entity_undeclared" }[] = [];
    for (const definition of catalog.items) {
      const reason =
        !itemListed(definition) ? "unlisted"
        : itemOpen(definition, open) ? null
        : declared.has(definition.entity as string) ? "entity_hidden"
        : "entity_undeclared";
      if (reason === null) items.push(definition);
      else leftOut.push({ name: definition.name, reason });
    }
    // How trading works in the game: every setting, the defaults filled in (`with: "none"`: nobody trades).
    return { items: items.map(catalogItemResponse), trading: tradingOf(catalog), leftOut };
  }

  /** Whether a stack is held now: a timed one only until it runs out. A row whose time has passed reads as absent. */
  function heldNow(stack: InventoryStack): boolean {
    return stack.count > 0 && (stack.expiresAt === null || Date.parse(stack.expiresAt) > now().getTime());
  }

  /**
   * One stack, as the inventory routes answer it, the player's and the server's alike. `active`: held now;
   * `expiresAt`: when a timed item runs out (null for any other). A stack of an unlisted item (`listed: false`), which
   * is not in the catalog players read, carries its item's definition as the catalog would answer it (`definition`),
   * so a game can show what it holds; no other stack has the field.
   */
  function stackResponse(definition: ItemDefinition, stack: InventoryStack) {
    const response = {
      item: stack.item,
      kind: definition.kind,
      count: stack.count,
      updatedAt: stack.updatedAt,
      active: heldNow(stack),
      expiresAt: stack.expiresAt,
      ...(itemListed(definition) ? {} : { definition: catalogItemResponse(definition) }),
    };
    // Units received in a trade and still held: how many, and until when. No other stack has the fields.
    const hold = stack.held && stack.heldUntil && holdRuns(stack.heldUntil) ? { held: stack.held, heldUntil: stack.heldUntil } : {};
    // An instanced item's stack lists its instances; no other stack has the field.
    return definition.instanced ? { ...response, ...hold, instances: (stack.instances ?? []).map(instanceResponse) } : { ...response, ...hold };
  }

  /** Whether a trade hold that runs until `until` is still running now. */
  function holdRuns(until: string): boolean {
    return Date.parse(until) > now().getTime();
  }

  /**
   * One instance, as the inventory routes and the export answer it: its data as the JSON it was written as, and while
   * it is held from a trade, until when.
   */
  function instanceResponse(instance: InventoryInstance) {
    const { id, data, version, bound, createdAt, heldUntil } = instance;
    const response = { id, data: JSON.parse(data) as unknown, version, bound, createdAt };
    return heldUntil && holdRuns(heldUntil) ? { ...response, heldUntil } : response;
  }

  /**
   * One history entry, as the history routes and the export answer it. `instance`: the instance it is about, or null.
   * Never the store's id: it counts every write of the whole service, which is no holder's business (`historyCursor`).
   */
  function historyResponse(entry: InventoryHistoryEntry) {
    const { at, actor, op, item, delta, instance, count, expiresAt, ref } = entry;
    return { at, actor, op, item, delta, instance, count, expiresAt, ref };
  }

  /** The key history cursors are sealed with: derived from the privacy key, under a label of its own. */
  const cursorKey = createHmac("sha256", privacyKey).update("inventory-history-cursor").digest();
  /** The holder a cursor belongs to, sealed into it (as the authenticated data, never as text). */
  const holderOf = (subject: Subject) => `${subject.project.ownerId}\n${subject.playerId}\n${subject.entityId}`;

  /**
   * The cursor of the next page after the entry `id`: the id sealed with AES-256-GCM (a random nonce, the holder as
   * authenticated data), base64url, always 48 characters. It shows nothing of the id (how many writes the service
   * made, by anyone), and opens for this holder only: another holder's, a changed one or a made-up one is refused.
   */
  function historyCursor(subject: Subject, id: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", cursorKey, nonce);
    cipher.setAAD(Buffer.from(holderOf(subject), "utf8"));
    const plain = Buffer.alloc(8);
    plain.writeBigUInt64BE(BigInt(id));
    return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  }

  /** The entry id a cursor of this holder seals, or 400 `invalid_cursor`. */
  function readHistoryCursor(subject: Subject, cursor: string): string {
    const refused = () =>
      new HttpError(400, "before must be the next cursor an earlier page of this same history answered, as it was given", { code: "invalid_cursor" });
    if (!/^[A-Za-z0-9_-]{48}$/.test(cursor)) throw refused();
    const raw = Buffer.from(cursor, "base64url");
    try {
      const decipher = createDecipheriv("aes-256-gcm", cursorKey, raw.subarray(0, 12));
      decipher.setAAD(Buffer.from(holderOf(subject), "utf8"));
      decipher.setAuthTag(raw.subarray(20, 36));
      const plain = Buffer.concat([decipher.update(raw.subarray(12, 20)), decipher.final()]);
      return plain.readBigUInt64BE().toString();
    } catch {
      throw refused();
    }
  }

  /**
   * `GET .../inventory/history?limit=1-100&before=<cursor>`: one holder's history, newest first; `next` is the cursor
   * of the next page (`historyCursor`), or null. A player reads their own and their entities' (the routes already
   * found the entity theirs), a server any player's.
   */
  async function inventoryHistory(request: Request, subject: Subject): Promise<Response> {
    if (request.method !== "GET") throw methodNotAllowed("GET");
    const query = queryOf(request, ["limit", "before"]);
    const limit = integerParameter(query, "limit", { min: 1, max: MAX_INVENTORY_HISTORY_PAGE, fallback: DEFAULT_INVENTORY_HISTORY_PAGE, code: "invalid_limit" });
    const cursor = query.get("before");
    const before = cursor === null ? undefined : readHistoryCursor(subject, cursor);
    const entries = await inventory.history(subject.project.ownerId, subject.playerId, { limit, before }, subject.entityId);
    const next = entries.length === limit ? historyCursor(subject, entries[entries.length - 1].id) : null;
    return json({ entries: entries.map(historyResponse), next });
  }

  /**
   * `GET /api/catalog`: the project's items, prices included, for a signed-in player (a shop needs the prices;
   * nothing in it is secret). An item kept per an entity type closed to players' clients, or not declared, is not
   * in it: to players such an item does not exist. Nor is an unlisted one (`listed: false`), which its holders see
   * in their inventory instead (`stackResponse`). `playerCatalogOf` decides.
   */
  async function itemCatalog(request: Request): Promise<Response> {
    const { project } = await requirePlayer(request);
    if (request.method !== "GET") throw methodNotAllowed("GET");
    queryOf(request, []);
    const { items, trading } = await playerCatalogOf(project.ownerId);
    return json({ items, trading });
  }

  /**
   * `GET /api/admin/items/player-view` (admin key): exactly what `GET /api/catalog` answers players in this scope
   * (`items`, `trading`), and `leftOut`, each item it leaves out with why. The same function decides both.
   */
  async function itemPlayerView(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    if (request.method !== "GET") throw methodNotAllowed("GET");
    queryOf(request, []);
    return json(await playerCatalogOf(project.ownerId));
  }

  /**
   * `{ operations: [{ op, item, amount, price? }] }`: checked whole, against every bound, before any work. `price`
   * (a purchase only): the price for one the client showed, `{ currency: amount }`.
   */
  async function readInventoryOperations(request: Request): Promise<RequestedInventoryOperation[]> {
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["operations"]);
    const list = body.operations;
    if (!Array.isArray(list) || list.length === 0) {
      throw new HttpError(400, 'The body must be { "operations": [ { "op": ..., "item": ..., "amount": ... } ] } with at least one operation', {
        code: "invalid_body",
        field: "operations",
      });
    }
    if (list.length > MAX_INVENTORY_OPERATIONS) {
      throw new HttpError(400, `At most ${MAX_INVENTORY_OPERATIONS} operations per request, and this one has ${list.length}: split it into several`, {
        code: "too_many_operations",
        limit: MAX_INVENTORY_OPERATIONS,
      });
    }
    const seen = new Set<string>();
    // Instance ids named, across the whole request: each once, at most MAX_INSTANCES_PER_REQUEST.
    const seenInstances = new Set<string>();
    const nameInstance = (raw: unknown, index: number): string => {
      if (typeof raw !== "string" || !INSTANCE_ID_RE.test(raw)) {
        throw new HttpError(400, `Operation ${index}: an instance id is ins_ and 22 letters, digits, _ or -`, { code: "invalid_instance", index });
      }
      if (seenInstances.has(raw)) {
        throw new HttpError(400, `Operation ${index}: instance "${raw}" appears twice in one request`, { code: "duplicate_instance", index, instance: raw });
      }
      seenInstances.add(raw);
      if (seenInstances.size > MAX_INSTANCES_PER_REQUEST) throw tooManyInstances(index, "named");
      return raw;
    };
    const fieldsOf: Record<string, string[]> = {
      grant: ["op", "item", "amount", "data"],
      consume: ["op", "item", "amount", "instances"],
      purchase: ["op", "item", "amount", "price"],
      revoke: ["op", "item"],
      update: ["op", "instance", "data", "bound", "ifVersion"],
    };
    return list.map((raw: unknown, index): RequestedInventoryOperation => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new HttpError(400, `Operation ${index}: must be an object with "op", "item" and "amount"`, { code: "invalid_operation", index });
      }
      const operation = raw as Record<string, unknown>;
      const op = operation.op;
      onlyFields(operation, (typeof op === "string" && Object.hasOwn(fieldsOf, op) ? fieldsOf[op] : undefined) ?? ["op", "item", "amount"], { index });
      if (op === "update") {
        // An instance's change: found by id under this holder only, in the store's step.
        const instance = nameInstance(operation.instance, index);
        const { data, bound } = operation;
        if (data === undefined && bound === undefined) {
          throw new HttpError(400, `Operation ${index}: an update changes "data", "bound" or both`, { code: "invalid_operation", index });
        }
        if (bound !== undefined && typeof bound !== "boolean") {
          throw new HttpError(400, `Operation ${index}: bound must be true or false`, { code: "invalid_operation", index });
        }
        const ifVersion = checkIfVersion(operation.ifVersion, 1, { index });
        return {
          op,
          instance,
          ...(data !== undefined ? { data: readInstanceData(data, index) } : {}),
          ...(bound !== undefined ? { bound } : {}),
          ...(ifVersion !== undefined ? { ifVersion } : {}),
        };
      }
      if (op !== "grant" && op !== "consume" && op !== "purchase" && op !== "revoke") {
        throw new HttpError(400, `Operation ${index}: op must be "grant", "consume", "purchase", "revoke" or "update"`, { code: "invalid_operation", index });
      }
      const item = operation.item;
      if (typeof item !== "string" || !NAME_RE.test(item)) {
        throw new HttpError(400, `Operation ${index}: invalid item name: ${NAME_RULE}`, { code: "invalid_item_name", index });
      }
      if (seen.has(item)) {
        throw new HttpError(400, `Operation ${index}: "${item}" appears twice in one request`, { code: "duplicate_item", index, item });
      }
      seen.add(item);
      // A revoke ends a timed item whatever is left of it: it has no amount.
      if (op === "revoke") return { op, item, amount: 1, amountGiven: false };
      let instances: string[] | undefined;
      if (op === "consume" && operation.instances !== undefined) {
        const ids = operation.instances;
        if (!Array.isArray(ids) || ids.length === 0) {
          throw new HttpError(400, `Operation ${index}: instances must be a list of 1-${MAX_INSTANCES_PER_REQUEST} instance ids`, { code: "invalid_instance", index });
        }
        if (ids.length > MAX_INSTANCES_PER_REQUEST) throw tooManyInstances(index, "named");
        instances = ids.map((id) => nameInstance(id, index));
        // By id, the amount is how many it names (one sent anyway is refused once the item is known).
        if (operation.amount === undefined) return { op, item, amount: instances.length, amountGiven: false, instances };
      }
      const amount = operation.amount;
      if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1) {
        throw new HttpError(400, `Operation ${index}: amount must be an integer from 1 to ${MAX_ITEM_COUNT}`, {
          code: "invalid_amount",
          index,
          item,
          min: 1,
          max: MAX_ITEM_COUNT,
        });
      }
      const read: RequestedInventoryOperation = { op, item, amount, amountGiven: true };
      if (instances) read.instances = instances;
      if (operation.data !== undefined) read.data = readInstanceData(operation.data, index);
      if (operation.price !== undefined) read.price = readExpectedPrice(operation.price, index, item);
      return read;
    });
  }

  /** Instance data as given: a JSON object of at most MAX_INSTANCE_DATA_BYTES as JSON (UTF-8), kept as its text. */
  function readInstanceData(raw: unknown, index: number): string {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw) || jsonBytes(raw) > MAX_INSTANCE_DATA_BYTES) {
      throw new HttpError(400, `Operation ${index}: data must be a JSON object of at most ${MAX_INSTANCE_DATA_BYTES} bytes as JSON`, {
        code: "invalid_instance_data",
        index,
        maxBytes: MAX_INSTANCE_DATA_BYTES,
      });
    }
    return JSON.stringify(raw);
  }

  /** More instances named, or created, by one request than it may. */
  function tooManyInstances(index: number, what: "named" | "created"): HttpError {
    return new HttpError(400, `Operation ${index}: one request ${what === "named" ? "names" : "creates"} at most ${MAX_INSTANCES_PER_REQUEST} instances`, {
      code: "too_many_instances",
      index,
      limit: MAX_INSTANCES_PER_REQUEST,
    });
  }

  /** A purchase's expected price: an object of 1-4 currencies by the name rule, each an integer from 1 to 2^53 - 1. */
  function readExpectedPrice(raw: unknown, index: number, item: string): Record<string, number> {
    const refuse = () =>
      new HttpError(
        400,
        `Operation ${index}: price must be { currency: amount } with 1-${MAX_PRICE_CURRENCIES} currencies (${NAME_RULE}), each an integer from 1 to ${MAX_ITEM_COUNT}`,
        { code: "invalid_price", index, item }
      );
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw refuse();
    const entries = Object.entries(raw);
    if (entries.length < 1 || entries.length > MAX_PRICE_CURRENCIES) throw refuse();
    const price: Record<string, number> = {};
    for (const [currency, amount] of entries) {
      if (!NAME_RE.test(currency) || typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1) throw refuse();
      price[currency] = amount;
    }
    return price;
  }

  /** Whether two prices for one name exactly the same currencies at exactly the same amounts. */
  function samePrice(a: Record<string, number>, b: Readonly<Record<string, number>>): boolean {
    const currencies = Object.keys(a);
    return currencies.length === Object.keys(b).length && currencies.every((c) => Object.hasOwn(b, c) && a[c] === b[c]);
  }

  /**
   * One holder's inventory: `GET` its stacks, `POST` a change. One handler for the player, the server and an
   * entity's routes (the subject says whose). A holder has only the items of its own level: the player's routes
   * reach the items kept per player, an entity's route those kept per its type, and an item of the other level is
   * refused by name. Only a server grants; a player's client consumes only an item whose `consume` is "player",
   * and buys only an item with a price, which is paid in the same step from the same holder. No exception for a
   * server: an item that is not in the catalog is `unknown_item`, never added to it.
   */
  async function playerInventory(request: Request, subject: Subject): Promise<Response> {
    const owner = subject.project.ownerId;

    if (request.method === "GET") {
      queryOf(request, []);
      const { catalog } = await itemCatalogOf(owner);
      const open = await openTypes(owner, subject.actor === "server");
      const byName = new Map(catalog.items.filter((d) => itemIsOf(d, subject.entityType) && itemOpen(d, open)).map((d) => [d.name, d]));
      const stacks = await inventory.list(owner, subject.playerId, subject.entityId);
      // A timed item that ran out is not held: it reads as absent until the holder's next change removes it.
      return json({ items: stacks.flatMap((s) => (byName.has(s.item) && heldNow(s) ? [stackResponse(byName.get(s.item) as ItemDefinition, s)] : [])) });
    }
    if (request.method !== "POST") throw methodNotAllowed("GET", "POST");

    const requested = await readInventoryOperations(request);
    /** The season calendar the change was decided under, when the catalog has battle passes. */
    let passEnds: { calendar: SeasonCalendar; stored: string | null } | null = null;
    for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS; attempt++) {
      const { catalog, stored } = await itemCatalogOf(owner);
      const open = await openTypes(owner, subject.actor === "server");
      const byName = new Map(catalog.items.map((d) => [d.name, d]));
      // The time the change is written at, and so the purchase limits' current periods.
      const at = now().toISOString();
      /** Instances the request creates so far: at most MAX_INSTANCES_PER_REQUEST, checked before any work. */
      let created = 0;
      const create = (count: number, index: number) => {
        created += count;
        if (created > MAX_INSTANCES_PER_REQUEST) throw tooManyInstances(index, "created");
      };
      /** A new instance of an item starts with the catalog's data, or `{}`. */
      const catalogData = (definition: ItemDefinition) => ({ data: JSON.stringify(definition.data ?? {}) });
      // Battle passes: a pass item is held until its season ends, and only granted or bought while it runs.
      const passes = passesOf(catalog);
      passEnds = passes.size > 0 ? await seasonsOf(owner) : null;
      const calendar = passEnds?.calendar ?? DEFAULT_SEASONS;
      /** When a pass item granted now runs out (its season's end), or undefined for any other item. */
      const passUntil = (name: string, index: number): string | undefined => {
        const pass = passes.get(name);
        if (!pass) return undefined;
        const season = seasonNamed(calendar, pass.season);
        if (!season || seasonAt(calendar, new Date(at))?.name !== season.name) {
          throw new HttpError(409, `Operation ${index}: "${name}" is the pass of season "${pass.season}", which is not running; nothing was changed`, {
            code: "season_closed",
            index,
            item: name,
            season: pass.season,
          });
        }
        return season.endsAt;
      };
      /**
       * What one operation grants per one of it, with each granted item's rules (a valid catalog names only its own),
       * `times` over: the instances it creates count toward the request's bound.
       */
      const grantsOf = (granted: Readonly<Record<string, number>>, times: number, index: number): InventoryGrant[] =>
        Object.entries(granted).map(([name, per]) => {
          const of = byName.get(name);
          if (!of) throw new Error(`the catalog names "${name}", which it does not define`);
          if (of.instanced) create(per * times, index);
          const until = passUntil(name, index);
          return {
            item: name,
            amount: per,
            maxStack: of.maxStack,
            ...(of.duration !== undefined ? { duration: of.duration } : {}),
            ...(of.instanced ? { instanced: catalogData(of) } : {}),
            ...(until !== undefined ? { until } : {}),
          };
        });
      const operations = requested.map((requestedOp, index): InventoryChange => {
        if (requestedOp.op === "update") {
          // Instance data and binding are the game's server's alone: refused by name before anything is looked up.
          if (subject.actor !== "server") {
            throw new HttpError(403, `Operation ${index}: only the game's server changes an instance; nothing was changed`, { code: "server_only", index });
          }
          return requestedOp;
        }
        const { op, item, amount, price: expected } = requestedOp;
        const definition = byName.get(item);
        if (!definition || !itemOpen(definition, open)) throw unknownItem(item, index);
        if (!itemIsOf(definition, subject.entityType)) {
          const kept = definition.entity === undefined ? "per player: change it through the player's inventory" : `per entity of type "${definition.entity}": change it through such an entity's inventory`;
          throw new HttpError(400, `Operation ${index}: "${item}" is kept ${kept}; nothing was changed`, {
            code: "item_wrong_entity",
            index,
            item,
            entity: definition.entity ?? null,
          });
        }
        const refuse = (message: string) => new HttpError(403, `Operation ${index}: ${message}; nothing was changed`, { code: "server_only", index, item });
        if (op === "grant" && subject.actor !== "server") throw refuse("only the game's server grants items");
        if (op === "revoke") {
          if (subject.actor !== "server") throw refuse("only the game's server revokes items");
          // A pass item is timed too: it runs until its season ends.
          if (definition.duration === undefined && !passes.has(item)) {
            throw new HttpError(400, `Operation ${index}: "${item}" is not a timed item; only a timed item is revoked; nothing was changed`, { code: "not_timed", index, item });
          }
        }
        // A timed item (a pass included) runs out and a bundle is never held: neither is consumed, by anyone.
        if (op === "consume" && (definition.duration !== undefined || definition.contents !== undefined || passes.has(item))) {
          const why = definition.contents !== undefined ? "is a bundle, which is never held" : "is a timed item: it runs out, or the game's server revokes it";
          throw new HttpError(400, `Operation ${index}: "${item}" ${why}; nothing was changed`, { code: "not_consumable", index, item });
        }
        if (op === "consume" && subject.actor !== "server" && definition.consume !== "player") throw refuse(`only the game's server consumes "${item}"`);
        if (op === "purchase" && definition.price === undefined) {
          throw new HttpError(400, `Operation ${index}: "${item}" has no price: it is only ever granted; nothing was changed`, { code: "not_for_sale", index, item });
        }
        // Unlisted: out of the catalog players read, and bought by nobody, the game's server included.
        if (op === "purchase" && !itemListed(definition)) {
          throw new HttpError(400, `Operation ${index}: "${item}" is not listed: it is not for sale now; nothing was changed`, { code: "not_listed", index, item });
        }
        // Judged against the catalog of `stored`, the text the store compares in its step: a price changed after
        // this is a changed catalog, and the request is decided again under the new one.
        if (expected !== undefined && definition.price !== undefined && !samePrice(expected, definition.price)) {
          throw new HttpError(409, `Operation ${index}: the price of "${item}" is no longer the one given; nothing was changed`, {
            code: "price_changed",
            index,
            item,
            price: definition.price,
          });
        }
        // Only an instanced item takes instance ids or data; an instanced one is consumed by id only.
        if (definition.instanced) {
          if (op === "consume" && (requestedOp.instances === undefined || requestedOp.amountGiven)) {
            throw new HttpError(400, `Operation ${index}: "${item}" is instanced: consume it by id, with "instances" and no "amount"; nothing was changed`, {
              code: "instances_required",
              index,
              item,
            });
          }
        } else if (requestedOp.instances !== undefined || requestedOp.data !== undefined) {
          const what = requestedOp.instances !== undefined ? "instance ids" : "data";
          throw new HttpError(400, `Operation ${index}: "${item}" is not instanced, so it takes no ${what}; nothing was changed`, { code: "not_instanced", index, item });
        }
        const operation: InventoryOperation = { op, item, amount, maxStack: definition.maxStack };
        if (op === "purchase") operation.price = Object.entries(definition.price ?? {}).map(([currency, cost]) => ({ currency, amount: cost }));
        if (definition.duration !== undefined) operation.duration = definition.duration;
        if (passes.has(item) && (op === "grant" || op === "purchase")) operation.until = passUntil(item, index);
        if (definition.instanced && (op === "grant" || op === "purchase")) {
          create(amount, index);
          operation.instanced = requestedOp.data !== undefined ? { data: requestedOp.data } : catalogData(definition);
        }
        if (requestedOp.instances !== undefined) operation.instances = requestedOp.instances;
        if (definition.contents !== undefined && (op === "grant" || op === "purchase")) operation.contents = grantsOf(definition.contents, amount, index);
        if (definition.consumeGrants !== undefined && op === "consume") operation.consumeGrants = grantsOf(definition.consumeGrants, amount, index);
        if (definition.purchaseLimit !== undefined && op === "purchase") {
          const { count, per } = definition.purchaseLimit;
          operation.purchaseLimit = { count, per, period: purchasePeriodOf(per, new Date(at)) };
        }
        return operation;
      });
      // The request already spent one; every further operation is one more.
      if (attempt === 0 && requested.length > 1) {
        const budget = budgetOf(subject, request);
        await spend(budget.name, budget.limit, requested.length - 1);
      }
      const actor = subject.actor === "server" ? "server" : "player";
      // A pass's end was decided under the calendar read: the store compares it too.
      const seasons = passEnds ? { seasons: passEnds.stored } : {};
      const result: InventoryApplyResult = await inventory.apply(owner, subject.playerId, operations, { at, definitions: stored, actor, ...seasons }, subject.entityId);
      if (result.ok) {
        // One event per operation that changed a count; an instance update changes none.
        const entity = subject.entityId === PLAYER_ENTITY ? null : { type: subject.entityType ?? "", id: subject.entityId };
        const counted = operations.flatMap((o) =>
          "op" in o && (o.op === "grant" || o.op === "purchase" || o.op === "consume" || o.op === "revoke")
            ? [
                {
                  type: "inventory.changed",
                  entity,
                  data: {
                    op: o.op,
                    item: o.item,
                    delta: o.op === "consume" || o.op === "revoke" ? -o.amount : o.amount,
                    count: result.stacks.find((s) => s.item === o.item)?.count ?? 0,
                  },
                },
              ]
            : []
        );
        await raiseEvents(subject.project, subject.playerId, actor, counted);
        return json({ items: result.stacks.map((s) => stackResponse(byName.get(s.item) as ItemDefinition, s)) });
      }
      if (result.reason !== "definitions_changed") throw inventoryRefused(result);
      // The catalog changed between reading it and writing: decide again under the new one.
    }
    throw new HttpError(409, "The item catalog changed while this was written; nothing was changed: send it again", { code: "definitions_changed" });
  }

  /** A change of an inventory the store refused, as the routes answer it: the rule, and what of the caller's input it is about. */
  function inventoryRefused(result: Exclude<InventoryApplyResult, { ok: true }>): HttpError {
    {
      if (result.reason === "insufficient_items") {
        throw new HttpError(409, `Operation ${result.index}: not enough "${result.item}" for this change; nothing was changed`, {
          code: "insufficient_items",
          index: result.index,
          item: result.item,
        });
      }
      if (result.reason === "stack_limit") {
        throw new HttpError(409, `Operation ${result.index}: one holder may have at most ${result.maxStack} "${result.item}"; nothing was changed`, {
          code: "stack_limit",
          index: result.index,
          item: result.item,
          maxStack: result.maxStack,
        });
      }
      if (result.reason === "out_of_range") {
        throw new HttpError(400, `Operation ${result.index}: a count or a price of "${result.item}" would pass ${MAX_ITEM_COUNT}; nothing was changed`, {
          code: "item_out_of_range",
          index: result.index,
          item: result.item,
          max: MAX_ITEM_COUNT,
        });
      }
      if (result.reason === "duration_limit") {
        throw new HttpError(409, `Operation ${result.index}: "${result.item}" would run more than ${result.max} seconds (ten years) from now; nothing was changed`, {
          code: "duration_limit",
          index: result.index,
          item: result.item,
          max: result.max,
        });
      }
      if (result.reason === "purchase_limit") {
        const period = { ever: "ever", daily: "a day (UTC)", weekly: "a week (UTC, from Monday)", monthly: "a month (UTC)" }[result.per];
        throw new HttpError(409, `Operation ${result.index}: one holder may buy at most ${result.limit} "${result.item}" ${period}; nothing was changed`, {
          code: "purchase_limit",
          index: result.index,
          item: result.item,
          limit: result.limit,
          per: result.per,
        });
      }
      if (result.reason === "not_found") {
        // The same answer whoever holds the id, or whether anyone does: only the caller's own input is named.
        throw new HttpError(404, `Operation ${result.index}: no instance "${result.instance}" is in this inventory; nothing was changed`, {
          code: "not_found",
          index: result.index,
          instance: result.instance,
        });
      }
      if (result.reason === "version_conflict") {
        throw new HttpError(409, `Operation ${result.index}: instance "${result.instance}" is at version ${result.version}, not the ifVersion sent; nothing was changed. Read it again`, {
          code: "version_conflict",
          index: result.index,
          instance: result.instance,
          version: result.version,
        });
      }
      if (result.reason === "instance_limit") {
        throw new HttpError(409, `Operation ${result.index}: one holder may have at most ${result.limit} instances in all; nothing was changed`, {
          code: "instance_limit",
          index: result.index,
          limit: result.limit,
        });
      }
      if (result.reason === "item_held") {
        const what = result.instance !== undefined ? `instance "${result.instance}"` : `the "${result.item}" received in a trade`;
        throw new HttpError(409, `Operation ${result.index}: ${what} is held from a trade until its hold is over; nothing was changed`, {
          code: "item_held",
          index: result.index,
          item: result.item,
          ...(result.instance !== undefined ? { instance: result.instance } : {}),
        });
      }
    }
    // A claim's own refusals are answered by its route; nothing else is left.
    throw new Error(`an inventory refusal without an answer: ${result.reason}`);
  }

  /** The project's item catalog for this scope: read, replace, or remove it all. Admin key only. */
  async function itemCatalogAdmin(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    const owner = project.ownerId;

    if (request.method === "GET") {
      queryOf(request, []);
      const { catalog, isDefault } = await itemCatalogOf(owner);
      return json({ definitions: catalog, isDefault });
    }

    if (request.method === "PUT") {
      const checked = validateItems(await readJsonObject(request, limits.maxJsonBodyBytes), { providers: paymentProviders });
      if (!checked.ok) {
        const [first] = checked.problems;
        const more = checked.problems.length > 1 ? ` (and ${checked.problems.length - 1} more)` : "";
        throw new HttpError(400, `The item catalog is not valid: ${first.path || "/"}: ${first.message}${more}`, {
          code: "invalid_items",
          problems: checked.problems,
          schema: "/api/schema/items",
        });
      }
      // Stacks outlive a change only for an item that stays, kept per the same thing: decided against the catalog
      // read here, and replaced only if it is still that one (another admin's change may land in between).
      let replaced = false;
      for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS && !replaced; attempt++) {
        const { catalog: before, stored, unreadable } = await itemCatalogOf(owner);
        const removal = stacksRemovedBy(before, unreadable, checked.catalog);
        replaced = await inventory.setDefinitions(owner, JSON.stringify(checked.catalog), removal, stored, now().toISOString());
      }
      if (!replaced) {
        throw new HttpError(409, "The item catalog kept changing while this replaced it; nothing was changed: send it again", { code: "definitions_changed" });
      }
      console.log(`[backend] admin: the item catalog of ${owner} was replaced`);
      await recordChange(request, project, owner, { area: "items", action: "replaced", key: null });
      return json({ definitions: checked.catalog, isDefault: false });
    }

    if (request.method === "DELETE") {
      // Nothing it does not take: a body meant to keep something must never be read as "remove everything".
      queryOf(request, []);
      await readNoFields(request);
      // Every stack of the owner goes, whatever the catalog held.
      await inventory.setDefinitions(owner, null, { keepOnly: [] }, undefined, now().toISOString());
      console.log(`[backend] admin: the item catalog of ${owner} was removed`);
      await recordChange(request, project, owner, { area: "items", action: "reset", key: null });
      return json({ definitions: DEFAULT_ITEMS, isDefault: true });
    }

    throw methodNotAllowed("GET", "PUT", "DELETE");
  }

  /**
   * POST /api/admin/items/check: judges a catalog exactly as a replacement would, against the one stored in this
   * scope, and stores nothing. 200 `{ valid: true, definitions, stacksDeleted }` (the items whose stacks that
   * replacement would delete, held or not) or `{ valid: false, problems }`.
   */
  async function itemCatalogCheck(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    if (request.method !== "POST") throw methodNotAllowed("POST");
    const checked = validateItems(await readJsonObject(request, limits.maxJsonBodyBytes), { providers: paymentProviders });
    if (!checked.ok) return json({ valid: false, problems: checked.problems });
    const { catalog: before, unreadable } = await itemCatalogOf(project.ownerId);
    const stacks = stacksRemovedBy(before, unreadable, checked.catalog);
    // Unreadable, the items whose stacks would go cannot be named: every item this catalog does not name loses them.
    return json({ valid: true, definitions: checked.catalog, stacksDeleted: "remove" in stacks ? stacks.remove : [], storedUnreadable: unreadable });
  }

  // --- trading: direct offers between two players --------------------------------

  /** Trades need the inventory and friend stores in one atomic step (`tradesAvailable`); otherwise none is made or read. */
  function requireTrades(): void {
    if (!tradesAvailable) {
      throw new HttpError(503, "Trading is not available on this deployment of the backend: its operator has not set it up", {
        code: "trades_unavailable",
      });
    }
  }

  function tradingDisabled(): HttpError {
    return new HttpError(403, 'Trading is off in this game: the item catalog\'s trading.with is "none" (or it has no trading section)', {
      code: "trading_disabled",
    });
  }

  /**
   * What may be traded now, as the store judges it (`TradeRules`): every tradable item kept per player, a currency
   * only while `currencies` is on, with its cap and its daily limit, counted in the UTC day of `at`.
   */
  function tradeRulesOf(catalog: Readonly<ItemCatalog>, at: string): TradeRules {
    const settings = tradingOf(catalog);
    // No prototype: an item a player names ("constructor", "toString") is found only when the catalog trades it.
    const items: TradeRules["items"] = Object.create(null);
    for (const d of catalog.items) {
      if (!d.tradable || d.entity !== undefined || (d.kind === "currency" && !settings.currencies)) continue;
      const limit = settings.dailyLimit && Object.hasOwn(settings.dailyLimit, d.name) ? settings.dailyLimit[d.name] : undefined;
      items[d.name] = { maxStack: d.maxStack, instanced: d.instanced === true, ...(limit !== undefined ? { dailyLimit: limit } : {}) };
    }
    // `none` never gets here (`tradingDisabled`); anything but "anyone" is the narrower rule.
    const among = settings.with === "anyone" ? "anyone" : "friends";
    return {
      with: among,
      hold: settings.hold,
      maxOpenOffers: settings.maxOpenOffers,
      maxOffersPerPair: settings.maxOffersPerPair,
      approvalWindow: settings.approvalWindow,
      items,
      day: purchasePeriodOf("daily", new Date(at)),
    };
  }

  /** One line of an offer as the routes answer it: an instance the sender gives with what was offered of it. */
  function tradeLineResponse(line: TradeLine) {
    if ("amount" in line) return { item: line.item, amount: line.amount };
    if (line.item === undefined) return line.version === undefined ? { instance: line.instance } : { instance: line.instance, version: line.version };
    return { instance: line.instance, item: line.item, version: line.version, data: JSON.parse(line.data ?? "{}") as unknown };
  }

  /** One offer, as the trade routes and the export answer it; its state as it reads at `at`. */
  function tradeResponse(offer: TradeOffer, at: string) {
    const { id, from, to, give, want, createdAt, expiresAt, settledAt } = offer;
    return { id, from, to, give: give.map(tradeLineResponse), want: want.map(tradeLineResponse), state: tradeStateAt(offer, at), createdAt, expiresAt, settledAt };
  }

  /** The one answer to an offer that cannot be made, or accepted, between these two: never which rule it was. */
  function tradeRefused(): HttpError {
    return new HttpError(403, "This trade cannot be made", { code: "trade_refused" });
  }

  /** A trade the store refused at accept or approve, as the routes answer it; `own`: the side the caller may hear of. */
  function tradeSettleRefused(result: Exclude<TradeSettleResult, { ok: true }>, own: "from" | "to" | null): HttpError {
    switch (result.reason) {
      case "not_found":
        return new HttpError(404, "No such trade offer", { code: "not_found" });
      case "trade_closed":
        return new HttpError(409, `This offer is ${result.state.replace("_", " ")}`, { code: "trade_closed", state: result.state });
      case "trade_refused":
        return tradeRefused();
      case "daily_limit":
        // One's own daily limit is one's own to hear of; the other side's trading is not.
        if (own === null || own === result.side) {
          return new HttpError(409, `At most ${result.limit} "${result.item}" may be sent in trades per day (UTC); nothing was changed`, {
            code: "daily_limit",
            item: result.item,
            limit: result.limit,
            ...(own === null ? { side: result.side } : {}),
          });
        }
        return tradeUnavailable();
      case "trade_unavailable":
        return tradeUnavailable();
      case "definitions_changed":
        return new HttpError(409, "The item catalog changed while this was written; nothing was changed: send it again", { code: "definitions_changed" });
    }
  }

  function tradeUnavailable(): HttpError {
    return new HttpError(409, "What this trade moves is no longer held as offered (or would not fit); nothing was changed", { code: "trade_unavailable" });
  }

  /**
   * `{ to, give, want?, expiresIn? }`, checked whole against every bound before any work: `to` another player's id;
   * `give` 1 to `maxLines` lines, `want` 0 to `maxLines` (none: a gift); a line is `{ item, amount }` or
   * `{ instance }` (a wanted one: `{ instance, version? }`); each item once over both sides, each instance once;
   * `expiresIn` seconds, 300 to `offerTtl`.
   */
  function readTradeOffer(body: Record<string, unknown>, settings: ReturnType<typeof tradingOf>, playerId: string) {
    onlyFields(body, ["to", "give", "want", "expiresIn"]);
    const to = body.to;
    if (typeof to !== "string" || !PLAYER_ID_RE.test(to)) {
      throw new HttpError(400, "to must be a player id: <provider>:<id>, e.g. steam:76561198000000000", { code: "invalid_player_id", field: "to" });
    }
    if (to === playerId) throw new HttpError(400, "A player cannot trade with themselves", { code: "invalid_trade" });
    const items = new Set<string>();
    const instances = new Set<string>();
    const readSide = (side: "give" | "want", raw: unknown, min: number): TradeLine[] => {
      if (!Array.isArray(raw) || raw.length < min) {
        throw new HttpError(400, `${side} must be a list of ${min}-${settings.maxLines} lines`, { code: "invalid_trade", side });
      }
      if (raw.length > settings.maxLines) {
        throw new HttpError(400, `${side} has at most ${settings.maxLines} lines in this game`, { code: "too_many_lines", side, limit: settings.maxLines });
      }
      return raw.map((line: unknown, index): TradeLine => {
        const where = { side, index };
        if (typeof line !== "object" || line === null || Array.isArray(line)) {
          throw new HttpError(400, `${side} ${index}: a line is { "item", "amount" } or { "instance" }`, { code: "invalid_trade_line", ...where });
        }
        const fields = line as Record<string, unknown>;
        if ("instance" in fields) {
          // A wanted instance may name the version asked for; a given one is recorded as held when offered.
          onlyFields(fields, side === "want" ? ["instance", "version"] : ["instance"], where);
          const id = fields.instance;
          if (typeof id !== "string" || !INSTANCE_ID_RE.test(id)) {
            throw new HttpError(400, `${side} ${index}: an instance id is ins_ and 22 letters, digits, _ or -`, { code: "invalid_instance", ...where });
          }
          const version = fields.version;
          if (version !== undefined && (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1)) {
            throw new HttpError(400, `${side} ${index}: version must be a whole number from 1`, { code: "invalid_trade_line", ...where, field: "version" });
          }
          if (instances.has(id)) throw new HttpError(400, `${side} ${index}: instance "${id}" appears twice in one offer`, { code: "duplicate_instance", ...where, instance: id });
          instances.add(id);
          return version === undefined ? { instance: id } : { instance: id, version };
        }
        onlyFields(fields, ["item", "amount"], where);
        const { item, amount } = fields;
        if (typeof item !== "string" || !NAME_RE.test(item)) throw new HttpError(400, `${side} ${index}: invalid item name: ${NAME_RULE}`, { code: "invalid_item_name", ...where });
        if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1) {
          throw new HttpError(400, `${side} ${index}: amount must be an integer from 1 to ${MAX_ITEM_COUNT}`, { code: "invalid_amount", ...where, item, min: 1, max: MAX_ITEM_COUNT });
        }
        if (items.has(item)) throw new HttpError(400, `${side} ${index}: "${item}" appears twice in one offer`, { code: "duplicate_item", ...where, item });
        items.add(item);
        return { item, amount };
      });
    };
    const give = readSide("give", body.give, 1);
    const want = readSide("want", body.want ?? [], 0);
    let expiresIn = settings.offerTtl;
    if (body.expiresIn !== undefined) {
      const value = body.expiresIn;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < MIN_OFFER_TTL || value > settings.offerTtl) {
        throw new HttpError(400, `expiresIn must be a whole number of seconds from ${MIN_OFFER_TTL} to ${settings.offerTtl}`, {
          code: "invalid_expires_in",
          min: MIN_OFFER_TTL,
          max: settings.offerTtl,
        });
      }
      expiresIn = value;
    }
    return { to, give, want, expiresIn };
  }

  /**
   * A player's trade offers, with the studio's settings (`trading` in the
   * catalog):
   *
   *   GET    trades               incoming and outgoing open offers, and the newest settled ones
   *   POST   trades               make an offer: { to, give, want?, expiresIn? }
   *   POST   trades/<id>/accept   accept one received (or, with approval, let it wait for the game's server)
   *   DELETE trades/<id>         the sender cancels, the receiver declines
   *
   * The other player is only ever one of the same project and scope. What is answered never depends on their side:
   * an offer to an id with no account, to someone who blocked the sender, or (with `friends`) to anyone not a friend
   * is the same `trade_refused`; with `anyone`, a receiver's block lets it be made and hides it from them. A block (or
   * an unfriend) by the sender cancels their offers to the other, so to the receiver it reads as a cancel. An offer id
   * that is not the player's is `not_found`, like one that does not exist.
   */
  async function playerTrades(request: Request, subject: Subject & { actor: "player" }, rest: string[]): Promise<Response> {
    const owner = subject.project.ownerId;
    const { playerId } = subject;
    const spendTrade = () => spend(`trade-writes:${owner}:${playerId}`, limits.tradeWritesPerMinute);
    if (rest.length === 0) {
      if (request.method === "GET") {
        queryOf(request, []);
        requireTrades();
        const at = now().toISOString();
        const offers = await inventory.trades(owner, playerId, { at, settled: SETTLED_TRADES_SHOWN });
        return json({
          incoming: offers.incoming.map((o) => tradeResponse(o, at)),
          outgoing: offers.outgoing.map((o) => tradeResponse(o, at)),
          settled: offers.settled.map((o) => tradeResponse(o, at)),
        });
      }
      if (request.method !== "POST") throw methodNotAllowed("GET", "POST");
      queryOf(request, []);
      requireTrades();
      const body = await readJsonObject(request, limits.maxJsonBodyBytes);
      if (tradingOf((await itemCatalogOf(owner)).catalog).with === "none") throw tradingDisabled();
      await spendTrade();
      for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS; attempt++) {
        const { catalog, stored } = await itemCatalogOf(owner);
        const settings = tradingOf(catalog);
        if (settings.with === "none") throw tradingDisabled();
        const { to, give, want, expiresIn } = readTradeOffer(body, settings, playerId);
        const at = now().toISOString();
        const rules = tradeRulesOf(catalog, at);
        const byName = new Map(catalog.items.map((d) => [d.name, d]));
        // Each item line against the catalog, the caller's own input: an item that is not tradable (or not there) is
        // one answer; an instanced one is traded by id; a line above the daily limit could never be accepted.
        for (const [side, lines] of [["give", give], ["want", want]] as const) {
          lines.forEach((line, index) => {
            if (!("amount" in line)) return;
            const rule = rules.items[line.item];
            if (!rule) {
              throw new HttpError(400, `${side} ${index}: "${line.item}" is not traded in this game`, { code: "not_tradable", side, index, item: line.item });
            }
            if (rule.instanced) {
              throw new HttpError(400, `${side} ${index}: "${line.item}" is instanced: trade it by id, with { "instance" }`, {
                code: "instances_required",
                side,
                index,
                item: line.item,
              });
            }
            if (rule.dailyLimit !== undefined && line.amount > rule.dailyLimit) {
              throw new HttpError(409, `${side} ${index}: at most ${rule.dailyLimit} "${line.item}" may be sent in trades per day (UTC)`, {
                code: "daily_limit",
                side,
                index,
                item: line.item,
                limit: rule.dailyLimit,
              });
            }
            if (!byName.has(line.item)) throw new Error("a tradable item the catalog does not define");
          });
        }
        const offer = { id: newTradeId(), from: playerId, to, give, want, createdAt: at, expiresAt: new Date(Date.parse(at) + expiresIn * 1000).toISOString() };
        const result = await inventory.offerTrade(owner, offer, { definitions: stored, rules, subject: privacySubject(owner, playerId) });
        if (result.ok) return json({ trade: tradeResponse(result.offer, at) });
        if (result.reason === "trade_refused") throw tradeRefused();
        if (result.reason === "open_offer_limit") {
          throw new HttpError(409, `A player may have at most ${rules.maxOpenOffers} open offers in this game (trading.maxOpenOffers): cancel one first`, {
            code: "open_offer_limit",
            limit: rules.maxOpenOffers,
          });
        }
        if (result.reason === "pair_offer_limit") {
          // The sender's own open offers to this player: theirs to hear of, whatever is on the receiver's side.
          throw new HttpError(409, `A player may have at most ${rules.maxOffersPerPair} open offers to one player in this game (trading.maxOffersPerPair): cancel one first`, {
            code: "pair_offer_limit",
            limit: rules.maxOffersPerPair,
          });
        }
        if (result.reason === "trade_unavailable") {
          throw new HttpError(409, "You do not hold what this offer gives, free to trade (enough units that are not bound and not on hold from an earlier trade); nothing was offered", {
            code: "trade_unavailable",
          });
        }
        // The catalog changed between reading it and writing: decide again under the new one.
      }
      throw new HttpError(409, "The item catalog changed while this was written; nothing was changed: send it again", { code: "definitions_changed" });
    }

    if (rest.length > 2 || (rest.length === 2 && rest[1] !== "accept")) throw new HttpError(404, "Not found");
    const [id] = rest;
    const accepting = rest.length === 2;
    const takes = accepting ? "POST" : "DELETE";
    if (request.method !== takes) throw methodNotAllowed(takes);
    queryOf(request, []);
    await readNoFields(request);
    requireTrades();
    if (!accepting) {
      await spendTrade();
      if (!TRADE_ID_RE.test(id)) throw new HttpError(404, "No such trade offer", { code: "not_found" });
      const at = now().toISOString();
      const ended = await inventory.endTrade(owner, id, { as: playerId, at });
      if (ended.ok) return json({ trade: tradeResponse(ended.offer, at) });
      throw tradeSettleRefused(ended, "to");
    }
    if (tradingOf((await itemCatalogOf(owner)).catalog).with === "none") throw tradingDisabled();
    await spendTrade();
    if (!TRADE_ID_RE.test(id)) throw new HttpError(404, "No such trade offer", { code: "not_found" });
    for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS; attempt++) {
      const { catalog, stored } = await itemCatalogOf(owner);
      const settings = tradingOf(catalog);
      if (settings.with === "none") throw tradingDisabled();
      const at = now().toISOString();
      const result = await inventory.settleTrade(owner, id, {
        as: playerId,
        at,
        definitions: stored,
        rules: tradeRulesOf(catalog, at),
        approval: settings.approval === "server",
        // The id's player dealing with the sender: a kept block of whoever held it before comes back.
        subject: privacySubject(owner, playerId),
        other: {},
      });
      if (result.ok) {
        await raiseTradeDone(subject.project, result.offer, "player");
        return json({ trade: tradeResponse(result.offer, at) });
      }
      if (result.reason !== "definitions_changed") throw tradeSettleRefused(result, "to");
    }
    throw new HttpError(409, "The item catalog changed while this was written; nothing was changed: send it again", { code: "definitions_changed" });
  }

  /**
   * The game's server on one offer of its project and scope (secret key only):
   *
   *   GET  /api/server/trades/<id>           read it, to decide
   *   POST /api/server/trades/<id>/approve   do an accepted trade waiting for approval, everything checked again
   *   POST /api/server/trades/<id>/reject    decline it instead
   *
   * Otherwise a server moves items with grant and consume; it never makes or accepts an offer.
   */
  /** trade.done for each of a trade's two players, once it was carried out (not when it waits for approval). */
  async function raiseTradeDone(project: ProjectContext, offer: TradeOffer, source: EventSource): Promise<void> {
    if (offer.state !== "done" || !(await wantsEvent(project.ownerId, "trade.done"))) return;
    await raiseEvents(project, offer.from, source, [{ type: "trade.done", data: { tradeId: offer.id, with: offer.to } }]);
    await raiseEvents(project, offer.to, source, [{ type: "trade.done", data: { tradeId: offer.id, with: offer.from } }]);
  }

  async function serverTrades(request: Request, rest: string[]): Promise<Response> {
    const project = await requireSecretKey(request);
    const owner = project.ownerId;
    const [id, action] = rest;
    if (rest.length === 2 && action !== "approve" && action !== "reject") throw new HttpError(404, "Not found");
    const takes = rest.length === 1 ? "GET" : "POST";
    if (request.method !== takes) throw methodNotAllowed(takes);
    queryOf(request, []);
    if (rest.length === 2) await readNoFields(request);
    requireTrades();
    const found = TRADE_ID_RE.test(id) ? await inventory.findTrade(owner, id) : null;
    if (!found) throw new HttpError(404, "No such trade offer", { code: "not_found" });
    if (rest.length === 1) return json({ trade: tradeResponse(found, now().toISOString()) });
    // The server acts for both players: each is fenced, and a late write of either is removed.
    actsFor(project, found.from, "server");
    actsFor(project, found.to, "server");
    if (action === "reject") {
      const at = now().toISOString();
      const ended = await inventory.endTrade(owner, id, { as: null, at });
      if (ended.ok) return json({ trade: tradeResponse(ended.offer, at) });
      throw tradeSettleRefused(ended, null);
    }
    for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS; attempt++) {
      const { catalog, stored } = await itemCatalogOf(owner);
      if (tradingOf(catalog).with === "none") throw tradingDisabled();
      const at = now().toISOString();
      const result = await inventory.settleTrade(owner, id, { as: null, at, definitions: stored, rules: tradeRulesOf(catalog, at), approval: true, other: {} });
      if (result.ok) {
        await raiseTradeDone(project, result.offer, "server");
        return json({ trade: tradeResponse(result.offer, at) });
      }
      if (result.reason !== "definitions_changed") throw tradeSettleRefused(result, null);
    }
    throw new HttpError(409, "The item catalog changed while this was written; nothing was changed: send it again", { code: "definitions_changed" });
  }

  // --- seasons and battle passes ----------------------------------------------

  /**
   * The project's season calendar, its text read for every request and never cached across requests (like the stat
   * definitions): a season that ended takes no more writes of a seasonal stat at once. A calendar that cannot be
   * understood defines no season.
   */
  async function seasonsOf(ownerId: string): Promise<{ calendar: SeasonCalendar; stored: string | null; isDefault: boolean; readable: boolean }> {
    const stored = await inventory.getSeasons(ownerId);
    const { calendar, readable } = readSeasons(stored);
    if (!readable) console.error(`[backend] the stored season calendar of ${ownerId} is invalid; no season runs until it is replaced`);
    return { calendar, stored, isDefault: stored === null, readable };
  }

  /**
   * `?confirm=true` of a calendar's replacement or removal: needed only while the stored calendar cannot be read
   * (`seasons_unreadable`). Which seasons started in it is then unknown, so no rule of `startedChanges` can protect them:
   * the admin replaces it knowingly. Any other value is refused, never read as false.
   */
  function confirmedOf(request: Request): boolean {
    const confirm = queryOf(request, ["confirm"]).get("confirm");
    if (confirm !== null && confirm !== "true") throw new HttpError(400, 'confirm must be "true", or left out', { code: "invalid_confirm" });
    return confirm === "true";
  }

  /** One season, as the calendar routes answer it. */
  function seasonResponse(season: Season | null) {
    return season && { name: season.name, startsAt: season.startsAt, endsAt: season.endsAt, description: season.description ?? null };
  }

  /** A change of seasons that started, which is never made: by name, with the rule. */
  function seasonStarted(refused: { season: string; message: string }[]): HttpError {
    const [first] = refused;
    return new HttpError(409, `${first.message}; nothing was changed`, { code: "season_started", season: first.season, problems: refused });
  }

  /** The calendar sent to an admin route, checked against the schema, or refused naming every problem. */
  async function readCalendar(request: Request): Promise<SeasonCalendar> {
    const checked = validateSeasons(await readJsonObject(request, limits.maxJsonBodyBytes));
    if (checked.ok) return checked.calendar;
    const [first] = checked.problems;
    const more = checked.problems.length > 1 ? ` (and ${checked.problems.length - 1} more)` : "";
    throw new HttpError(400, `The season calendar is not valid: ${first.path || "/"}: ${first.message}${more}`, {
      code: "invalid_seasons",
      problems: checked.problems,
      schema: "/api/schema/seasons",
    });
  }

  /** The pass items of a season in a catalog, of every level: they move with its end. */
  function passItemsOf(catalog: ItemCatalog, season: string): string[] {
    return (catalog.passes ?? []).filter((p) => p.season === season).map((p) => p.pass);
  }

  /**
   * The project's season calendar for this scope: read, replace, or remove it. Admin key only. A season that started
   * keeps its name and start; a running one's end moves only to a moment ahead, and every pass of it held moves with
   * it, in the same step; an ended one never changes, and is removed only once its claims closed, its claims with it
   * in the same step (`startedChanges`, 409 `season_started`). A stored calendar that cannot be read is replaced or
   * removed only with `?confirm=true` (409 `seasons_unreadable`).
   */
  async function seasonsAdmin(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    const owner = project.ownerId;
    if (request.method === "GET") {
      queryOf(request, []);
      const { calendar, isDefault } = await seasonsOf(owner);
      return json({ definitions: calendar, isDefault });
    }
    if (request.method !== "PUT" && request.method !== "DELETE") throw methodNotAllowed("GET", "PUT", "DELETE");
    const confirmed = confirmedOf(request);
    const after = request.method === "PUT" ? await readCalendar(request) : null;
    if (request.method === "DELETE") await readNoFields(request);
    for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS; attempt++) {
      const { calendar: before, stored, readable } = await seasonsOf(owner);
      if (!readable && !confirmed) {
        throw new HttpError(
          409,
          "The stored season calendar cannot be read, so which of its seasons started is unknown and none of them is protected; nothing was changed: send it again with ?confirm=true to replace it anyway",
          { code: "seasons_unreadable" }
        );
      }
      // Unreadable and confirmed: no rule of what started can be judged, so none is; nothing held moves, no claim goes.
      const { refused, moves, pruned } = readable ? startedChanges(before, after ?? DEFAULT_SEASONS, now()) : { refused: [], moves: [], pruned: [] };
      if (refused.length > 0) throw seasonStarted(refused);
      // The pass items that move are named by the catalog read now, and the store compares that text in its step: a
      // catalog changed since (another pass item for the season) decides it again.
      const { catalog, stored: definitions } = await itemCatalogOf(owner);
      const withItems = moves.map((move) => ({ items: passItemsOf(catalog, move.season), from: move.from, to: move.to })).filter((m) => m.items.length > 0);
      const text = after === null ? null : JSON.stringify(after);
      if (await inventory.setSeasons(owner, text, { expected: stored, definitions, moves: withItems, pruned })) {
        console.log(`[backend] admin: the season calendar of ${owner} was ${after === null ? "removed" : "replaced"}`);
        await recordChange(request, project, owner, { area: "seasons", action: after === null ? "reset" : "replaced", key: null });
        return json({ definitions: after ?? DEFAULT_SEASONS, isDefault: after === null });
      }
    }
    throw new HttpError(409, "The season calendar kept changing while this replaced it; nothing was changed: send it again", { code: "definitions_changed" });
  }

  /**
   * POST /api/admin/seasons/check: judges a calendar exactly as a replacement would, now, and stores nothing:
   * `{ valid: true, definitions, startedChanged, prunedSeasons, storedUnreadable }` (the seasons that started whose end
   * or description it changes; the ended seasons it removes, with their claims; whether the stored calendar cannot be
   * read, when a replacement needs `?confirm=true`) or `{ valid: false, problems }` (the schema's, or a change of a
   * started season that is never made).
   */
  async function seasonsCheck(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    if (request.method !== "POST") throw methodNotAllowed("POST");
    const checked = validateSeasons(await readJsonObject(request, limits.maxJsonBodyBytes));
    if (!checked.ok) return json({ valid: false, problems: checked.problems });
    const { calendar: before, readable } = await seasonsOf(project.ownerId);
    // Unreadable, a replacement (with ?confirm=true) judges nothing of what started: neither does this.
    const { refused, changed, pruned } = readable ? startedChanges(before, checked.calendar, now()) : { refused: [], changed: [], pruned: [] };
    if (refused.length > 0) return json({ valid: false, problems: refused.map(({ season, message }) => ({ path: "/seasons", season, message, code: "season_started" })) });
    return json({ valid: true, definitions: checked.calendar, startedChanged: changed, prunedSeasons: pruned, storedUnreadable: !readable });
  }

  /** GET /api/seasons: the season running, the next one and the last one ended, for a signed-in player. */
  async function seasonsForPlayers(request: Request): Promise<Response> {
    const { project } = await requirePlayer(request);
    if (request.method !== "GET") throw methodNotAllowed("GET");
    queryOf(request, []);
    const { calendar } = await seasonsOf(project.ownerId);
    const at = now();
    return json({
      at: at.toISOString(),
      current: seasonResponse(seasonAt(calendar, at)),
      upcoming: seasonResponse(nextSeasonAt(calendar, at)),
      previous: seasonResponse(previousSeasonAt(calendar, at)),
    });
  }

  /** The battle passes of a holder's level whose seasons are listed: started, and not past their claim days. */
  function passesListed(catalog: ItemCatalog, calendar: SeasonCalendar, entityType: string | undefined, at: Date) {
    const byName = new Map(catalog.items.map((d) => [d.name, d]));
    return (catalog.passes ?? []).flatMap((pass) => {
      const season = seasonNamed(calendar, pass.season);
      const item = byName.get(pass.pass);
      if (!season || !item || !itemIsOf(item, entityType)) return [];
      const ms = at.getTime();
      return Date.parse(season.startsAt) <= ms && ms < Date.parse(claimsCloseAt(season.endsAt)) ? [{ pass, season }] : [];
    });
  }

  /**
   * Whether a pass's stat fits it, read at claim time (stats are configured apart from the catalog): defined, kept at
   * the pass's level, starting over each season, written by the game's server only (a stat players write is whatever
   * a modified client says, and would claim every tier), and only growing (`sum` or `max`; a negative write to a sum
   * that is a pass's progress is refused, `progressOnlyGrows`). Growing only is also why it may be read outside the
   * inventory's step: what a claim unlocks never shrinks between the read and the write.
   */
  function passStatOf(pass: PassDefinition, stats: StatDefinitions, entityType: string | undefined): StatDefinition | null {
    const stat = stats.stats.find((d) => d.name === pass.stat);
    if (!stat || !statIsOf(stat, entityType) || stat.reset !== "season" || stat.writes !== "server") return null;
    return stat.aggregation === "sum" || stat.aggregation === "max" ? stat : null;
  }

  /**
   * A holder's progress in a pass's season: its stat's value in the season's own period (`seasonPeriod`), kept until
   * the season's claims close (`seasonPeriodsKept`). `values`: the holder's values, read once by the caller.
   */
  function progressOf(values: StatValue[], stat: StatDefinition, season: Season): number {
    const period = seasonPeriod(season);
    return values.find((v) => v.name === stat.name && v.period === period)?.value ?? 0;
  }

  /**
   * One holder's battle passes: `GET .../passes` lists them, `POST .../passes/<season>/claim` `{ tiers? }` claims.
   * One handler for the player (their own, and their entities'), and the server (any player's). A player claims only
   * for themselves: the routes give them no other holder.
   */
  async function playerPasses(request: Request, subject: Subject, rest: string[]): Promise<Response> {
    const owner = subject.project.ownerId;
    const [seasonName, action] = rest;
    if (rest.length === 0) {
      if (request.method !== "GET") throw methodNotAllowed("GET");
      queryOf(request, []);
      const at = now();
      const [{ catalog }, { calendar }, { definitions: stats }] = [await itemCatalogOf(owner), await seasonsOf(owner), await statDefinitionsOf(owner)];
      const listed = passesListed(catalog, calendar, subject.entityType, at);
      const stacks = listed.length > 0 ? await inventory.list(owner, subject.playerId, subject.entityId) : [];
      const claims = listed.length > 0 ? await inventory.claims(owner, subject.playerId, subject.entityId) : [];
      // The holder's values once, for every pass listed.
      const values = listed.length > 0 ? await statsStore.list(owner, subject.playerId, subject.entityId) : [];
      const passes = [];
      for (const { pass, season } of listed) {
        const stat = passStatOf(pass, stats, subject.entityType);
        const progress = stat ? progressOf(values, stat, season) : null;
        const claimed = (tier: number, track: string) => claims.some((c) => c.season === season.name && c.tier === tier && c.track === track);
        passes.push({
          season: season.name,
          startsAt: season.startsAt,
          endsAt: season.endsAt,
          claimsUntil: claimsCloseAt(season.endsAt),
          stat: pass.stat,
          pass: pass.pass,
          progress,
          passHeld: passHeld(stacks.find((s) => s.item === pass.pass)?.expiresAt, at.toISOString(), season.endsAt),
          misconfigured: stat === null,
          tiers: pass.tiers.map((tier, i) => ({
            tier: i + 1,
            at: tier.at,
            free: tier.free ?? null,
            premium: tier.premium ?? null,
            unlocked: progress !== null && progress >= tier.at,
            claimed: { free: claimed(i + 1, "free"), premium: claimed(i + 1, "premium") },
          })),
        });
      }
      return json({ passes });
    }
    if (rest.length !== 2 || action !== "claim") throw new HttpError(404, "Not found");
    if (request.method !== "POST") throw methodNotAllowed("POST");
    queryOf(request, []);
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["tiers"]);
    const named = readTiers(body.tiers);
    for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS; attempt++) {
      const at = now();
      const { catalog, stored } = await itemCatalogOf(owner);
      const { calendar, stored: storedSeasons } = await seasonsOf(owner);
      // A season this holder has no pass of is unknown to them, whatever another level has.
      // Echoed only when it is a name at all: a path segment is the caller's own input, but never arbitrary text.
      const unknown = () =>
        NAME_RE.test(seasonName)
          ? new HttpError(404, `No battle pass of season "${seasonName}" is in this project's catalog for this holder`, { code: "unknown_season", season: seasonName })
          : new HttpError(404, "No battle pass of that season is in this project's catalog for this holder", { code: "unknown_season" });
      const byName = new Map(catalog.items.map((d) => [d.name, d]));
      const open = await openTypes(owner, subject.actor === "server");
      const pass = (catalog.passes ?? []).find((p) => {
        const item = byName.get(p.pass);
        return p.season === seasonName && item !== undefined && itemIsOf(item, subject.entityType) && itemOpen(item, open);
      });
      if (!pass) throw unknown();
      const season = seasonNamed(calendar, pass.season);
      const misconfigured = (why: string) =>
        new HttpError(409, `The battle pass of "${pass.season}" cannot be claimed: ${why}; nothing was changed`, { code: "season_misconfigured", season: pass.season, stat: pass.stat });
      if (!season) throw misconfigured("its season is not in the season calendar");
      const closesAt = claimsCloseAt(season.endsAt);
      if (at.getTime() < Date.parse(season.startsAt) || at.getTime() >= Date.parse(closesAt)) {
        const when = at.getTime() < Date.parse(season.startsAt) ? `starts at ${season.startsAt}` : `took claims until ${closesAt}`;
        throw new HttpError(409, `Season "${season.name}" ${when}; nothing was changed`, { code: "season_closed", season: season.name });
      }
      const stat = passStatOf(pass, (await statDefinitionsOf(owner)).definitions, subject.entityType);
      if (!stat) {
        throw misconfigured(`its stat "${pass.stat}" is not a stat kept at its level that starts over each season, written by the server only, with aggregation "sum" or "max"`);
      }
      // Read outside the inventory's step: a sum or max within one season only grows (passStatOf).
      const progress = progressOf(await statsStore.list(owner, subject.playerId, subject.entityId), stat, season);
      if (named) {
        for (const tier of named) {
          if (tier > pass.tiers.length) throw new HttpError(400, `Tier ${tier}: this battle pass has ${pass.tiers.length} tiers`, { code: "invalid_tiers", tier, tiers: pass.tiers.length });
          const needed = pass.tiers[tier - 1].at;
          if (progress < needed) {
            throw new HttpError(409, `Tier ${tier} unlocks at ${needed}, and the progress is ${progress}; nothing was changed`, { code: "tier_locked", tier, at: needed, progress });
          }
        }
      }
      const tiers = (named ?? pass.tiers.map((_, i) => i + 1)).filter((tier) => progress >= pass.tiers[tier - 1].at);
      const grants = (rewards: Readonly<Record<string, number>> | undefined): InventoryGrant[] | undefined =>
        rewards &&
        Object.entries(rewards).map(([name, amount]) => {
          const of = byName.get(name);
          if (!of) throw new Error(`the catalog names "${name}", which it does not define`);
          return {
            item: name,
            amount,
            maxStack: of.maxStack,
            ...(of.duration !== undefined ? { duration: of.duration } : {}),
            ...(of.instanced ? { instanced: { data: JSON.stringify(of.data ?? {}) } } : {}),
          };
        });
      const claim: SeasonClaim = {
        season: season.name,
        pass: { item: pass.pass, endsAt: season.endsAt },
        tiers: tiers.map((tier) => {
          const { free, premium } = pass.tiers[tier - 1];
          return { tier, ...(free ? { free: grants(free) } : {}), ...(premium ? { premium: grants(premium) } : {}) };
        }),
        named: named !== null,
      };
      const actor = subject.actor === "server" ? "server" : "player";
      const result = await inventory.apply(owner, subject.playerId, [], { at: at.toISOString(), definitions: stored, seasons: storedSeasons, actor, claim }, subject.entityId);
      if (result.ok) {
        return json({ season: season.name, claimed: result.claimed ?? [], items: result.stacks.map((s) => stackResponse(byName.get(s.item) as ItemDefinition, s)) });
      }
      if (result.reason === "definitions_changed") continue;
      if (result.reason === "tier_claimed") {
        throw new HttpError(409, `Tier ${result.tier} has nothing left to claim; nothing was changed`, { code: "tier_claimed", tier: result.tier });
      }
      if (result.reason === "pass_required") {
        throw new HttpError(409, `Tier ${result.tier}: what is left of it is for holders of "${pass.pass}"; nothing was changed`, {
          code: "pass_required",
          tier: result.tier,
          pass: pass.pass,
        });
      }
      if (result.reason === "claim_too_large") {
        throw new HttpError(409, `These tiers create more than ${result.limit} instances in one claim: claim fewer tiers at a time, naming them in "tiers"; nothing was changed`, {
          code: "claim_too_large",
          limit: result.limit,
        });
      }
      throw inventoryRefused(result);
    }
    throw new HttpError(409, "The item catalog or the season calendar changed while this was written; nothing was changed: send it again", { code: "definitions_changed" });
  }

  /** `tiers` of a claim: left out (null: every unlocked one), or 1-100 distinct tier numbers. */
  function readTiers(raw: unknown): number[] | null {
    if (raw === undefined) return null;
    const rule = `tiers must be a list of 1-${MAX_PASS_TIERS} distinct tier numbers (1 is the first), or left out for every tier unlocked`;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_PASS_TIERS) throw new HttpError(400, rule, { code: "invalid_tiers" });
    const seen = new Set<number>();
    for (const tier of raw) {
      if (typeof tier !== "number" || !Number.isSafeInteger(tier) || tier < 1 || tier > MAX_PASS_TIERS || seen.has(tier)) {
        throw new HttpError(400, rule, { code: "invalid_tiers", ...(typeof tier === "number" && Number.isSafeInteger(tier) ? { tier } : {}) });
      }
      seen.add(tier);
    }
    return [...seen].sort((a, b) => a - b);
  }

  // --- routing -------------------------------------------------------------

  // --- payments: real money into the catalog ---------------------------------

  const paymentsKey = deps.payments?.key ?? null;
  const paymentHttp: PaymentHttp =
    deps.payments?.http ??
    (async () => {
      throw new Error("no payment network on this deployment");
    });
  const publicUrl = deps.payments?.publicUrl ?? null;
  /** A webhook id: `wh_` and 16 random bytes, base64url. */
  const WEBHOOK_ID_RE = /^wh_[A-Za-z0-9_-]{22}$/;
  /** A store's notification: at most this many bytes, read before anything else is looked at. */
  const MAX_WEBHOOK_BYTES = 64 * 1024;
  /** Refusals of a store's event that hold only for now: answered 503, so the store sends the event again. */
  const RETRYABLE_WEBHOOK_CODES = new Set(["definitions_changed", "version_conflict", "account_being_deleted", "rate_limited"]);
  /** Orders a player's list shows, newest first. */
  const MAX_ORDERS_SHOWN = 50;
  /** The most of one product a store may report in one payment (Apple and Google allow more than one). */
  const MAX_ORDER_QUANTITY = 100;
  /** A store's transaction id, as stored: bounded, printable. */
  const TRANSACTION_ID_RE = /^[\x21-\x7e]{1,256}$/;
  /** A page of the project's purchases (`projectPurchases`), and where the next one goes on: the last order shown. */
  const MAX_PURCHASES_PAGE = 100;
  const DEFAULT_PURCHASES_PAGE = 50;
  const ORDER_CURSOR_RE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)~(ord_[A-Za-z0-9_-]{22})$/;
  const ORDER_STATES: readonly OrderState[] = ["pending", "paid", "granted", "failed", "refunded"];
  /** How often payments go wrong the same way in a day before the operators are told (`notePayments`). */
  const PAYMENTS_NOTICE_AFTER = 5;
  /** A setting's longest value when its provider does not say. */
  const DEFAULT_SETTING_LENGTH = 512;
  const OWNER_RE = /^project:([A-Za-z0-9-]{1,64}):scope:([a-z0-9][a-z0-9._-]{0,63})$/;
  /** An owner id from before scopes: the project's own (`projectOwnerRange`'s `exact`). */
  const PRE_SCOPE_OWNER_RE = /^project:([A-Za-z0-9-]{1,64})$/;

  /** Payments need the sealing key (`PURR_BACKEND_SEALING_KEY`): without it every payment route is unavailable, never half on. */
  function requirePayments(): Buffer {
    if (!paymentsKey) {
      throw new HttpError(503, "Payments are not available on this deployment of the backend: its operator has not set them up", {
        code: "payments_unavailable",
      });
    }
    return paymentsKey;
  }

  /** A provider of this build by id; anything else is unknown, named back only when it is a plain id. */
  function paymentProvider(id: unknown): PaymentProvider {
    const provider = typeof id === "string" ? paymentProviders.find((p) => p.id === id) : undefined;
    if (!provider) {
      throw new HttpError(404, `No such payment provider: it is one of ${paymentProviders.map((p) => p.id).join(", ")}`, {
        code: "unknown_provider",
        ...(typeof id === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(id) ? { provider: id } : {}),
        providers: paymentProviders.map((p) => p.id),
      });
    }
    return provider;
  }

  /** An order as every route answers it. */
  function orderResponse(order: PaymentOrder): PaymentOrder {
    return order;
  }

  /** The owner's stored settings for a provider, its secrets opened; null when it has none. A row that will not open is ours: 503. */
  async function paymentSetupOf(ownerId: string, provider: PaymentProvider): Promise<{ record: PaymentSettingsRecord; plain: Record<string, string>; secrets: Record<string, string> } | null> {
    const record = await paymentSettings.get(ownerId, provider.id);
    if (!record) return null;
    let secrets: Record<string, string>;
    try {
      secrets = record.secrets === "" ? {} : openSecrets(requirePayments(), ownerId, provider.id, record.secrets);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      // Never the error's text: it may hold anything about the sealed value.
      console.error(`[backend] the payment settings of ${ownerId} for ${provider.id} do not open under this key`);
      throw new HttpError(
        503,
        `Our side cannot read this project's saved settings for this payment provider right now; nothing was sent to the store. ${capitalized(supportLine(support))}`,
        { code: "payment_settings_unreadable" }
      );
    }
    // Only fields the provider declares, each from its own side: a secret is never read from the plain settings.
    const plain: Record<string, string> = {};
    const sealed: Record<string, string> = {};
    for (const field of provider.settings) {
      const value = field.secret ? secrets[field.name] : record.settings[field.name];
      if (typeof value === "string") (field.secret ? sealed : plain)[field.name] = value;
    }
    return { record, plain, secrets: sealed };
  }

  function webhookUrlOf(record: PaymentSettingsRecord | null): string | null {
    return record && publicUrl ? `${publicUrl}/api/webhooks/payments/${record.webhookId}` : null;
  }

  /** What a provider gets for one call: the studio's settings, the network, the clock, and where things come back. */
  function providerContext(scope: string, provider: PaymentProvider, webhookId: string | null, settings: Record<string, string>): ProviderContext {
    const returnUrl = settings.returnUrl && provider.settings.some((f) => f.name === "returnUrl") ? settings.returnUrl : publicUrl ? `${publicUrl}/payments/done` : "";
    return {
      settings,
      http: paymentHttp,
      now,
      production: scope === DEFAULT_SCOPE,
      webhookUrl: webhookId && publicUrl ? `${publicUrl}/api/webhooks/payments/${webhookId}` : "",
      returnUrl,
    };
  }

  /**
   * A player's buyer token for a store that carries one (`PaymentProvider.buyerToken`): what the game sets at purchase
   * (Apple's `appAccountToken`, Google Play's `obfuscatedExternalAccountId`) so the receipt redeems for this player only.
   * A keyed hash (the privacy key) of the project (`transactionLedgerOf`: the same in every scope, as a receipt is used
   * once per project) and the player id: the store and anyone holding the receipt see it, so it is never the id, and
   * another project's token for the same id differs. `uuid`: version-4 shaped, lower case; `id64`: 43 base64url chars.
   */
  function buyerTokenOf(ownerId: string, playerId: string, format: BuyerTokenFormat): string {
    const digest = createHmac("sha256", privacyKey).update(`payment-buyer\n${transactionLedgerOf(ownerId).key}\n${playerId}`).digest();
    if (format === "id64") return digest.toString("base64url");
    const bytes = Buffer.from(digest.subarray(0, 16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  /** Whether the operator lets this store sell (`PaymentSales.providers`): named, or tried when none are. */
  const maySell = (provider: PaymentProvider) => (paymentSales.providers ? paymentSales.providers.includes(provider.id) : provider.untried !== true);

  /**
   * Refuses a sale the operator closed. A new checkout is refused while payments are closing; a receipt is not, since
   * its store took the money before we hear of it. A closed store or project starts and redeems nothing.
   */
  function requireSelling(project: ProjectContext, provider: PaymentProvider): void {
    if (paymentSales.closing && provider.flow === "checkout") {
      throw new HttpError(503, "New purchases are closed on this backend for now; nothing was charged. Purchases already started still finish", { code: "payments_closed" });
    }
    if (paymentSales.closedProjects.includes(project.projectId)) {
      throw new HttpError(503, `Purchases are closed for this project by the operator of this backend; nothing was charged or granted. ${capitalized(supportLine(support))}`, {
        code: "project_payments_closed",
      });
    }
    if (!maySell(provider)) throw providerClosed(provider);
  }

  function providerClosed(provider: PaymentProvider): HttpError {
    return new HttpError(409, `${provider.title} is not available on this backend yet; its settings can be saved, not switched on`, { code: "provider_closed", provider: provider.id });
  }

  /**
   * A provider the project offers now, for this flow: enabled in this scope, and (a provider whose every payment is a
   * sandbox one) not in production. Anything else is the same answer: not available here.
   */
  async function offeredProvider(project: ProjectContext, id: unknown, flow: "receipt" | "checkout", begun = false) {
    requirePayments();
    const provider = paymentProvider(id);
    // An order already started still finishes, whatever the operator closed since.
    if (!begun) requireSelling(project, provider);
    if (provider.flow !== flow) {
      const route = provider.flow === "receipt" ? "redeem" : "checkout";
      throw new HttpError(400, `${provider.title} takes purchases through ${route} (POST .../purchases/${route}), not this route`, {
        code: "provider_flow",
        provider: provider.id,
        flow: provider.flow,
      });
    }
    const setup = await paymentSetupOf(project.ownerId, provider);
    if (!setup || !setup.record.enabled || (provider.sandboxOnly && project.scope === DEFAULT_SCOPE)) {
      const why = provider.sandboxOnly
        ? " (a test store is never on in the production scope)"
        : ": switch it on with the admin key (PUT /api/admin/payments/" + provider.id + ")";
      throw new HttpError(409, `${provider.title} is not switched on in this project and scope${why}`, { code: "provider_unavailable", provider: provider.id });
    }
    const ctx = providerContext(project.scope, provider, setup.record.webhookId, { ...setup.plain, ...setup.secrets });
    return { provider, ctx };
  }

  /** What went wrong with payments today (UTC), per project, store and problem: how often, and once told, -1. */
  let paymentProblems = { day: "", counts: new Map<string, number>() };

  /**
   * Tells the operators, once a day per project, store and problem on this instance (`OpsNotices`; the website posts one
   * alert a day whatever instance says it). A mismatch at the first one; the rest once it keeps happening, since a store's
   * hiccup is no news. Never awaited, never thrown; one the website did not take is told the next time it happens.
   */
  function notePayments(project: ProjectContext, provider: PaymentProvider, problem: PaymentsProblem): void {
    const notices = deps.opsNotices;
    if (!notices) return;
    const day = now().toISOString().slice(0, 10);
    if (paymentProblems.day !== day) paymentProblems = { day, counts: new Map() };
    const { counts } = paymentProblems;
    const key = `${project.projectId}\n${provider.id}\n${problem}`;
    const count = counts.get(key) ?? 0;
    if (count < 0) return;
    if (count + 1 < (problem === "mismatch" ? 1 : PAYMENTS_NOTICE_AFTER)) {
      counts.set(key, count + 1);
      return;
    }
    counts.set(key, -1);
    void notices.send({ kind: "payments", projectId: project.projectId, provider: provider.id, problem }).then((taken) => {
      if (!taken) counts.set(key, count);
    });
  }

  /**
   * A call to a store, through its provider. Its own refusals (`PaymentError`) are answered with their status and
   * code; anything else it throws (the network, a bug) is the store's or ours, never the caller's: 502, and no text.
   */
  async function callStore<T>(provider: PaymentProvider, work: () => Promise<T> | T, project?: ProjectContext): Promise<T> {
    try {
      return await work();
    } catch (err) {
      // The store's fault, never the caller's nor settings that are missing: counted for the operators.
      if (project && !(err instanceof PaymentError && err.status !== 502)) notePayments(project, provider, "store_failing");
      if (err instanceof PaymentError) throw new HttpError(err.status, err.message, { code: err.code });
      console.error(`[backend] payment provider ${provider.id} failed:`, err instanceof Error ? err.name : "error");
      throw new HttpError(502, `${provider.title} could not be reached or answered something unexpected; nothing was charged here`, { code: "store_unavailable" });
    }
  }

  /** A payment as the provider reported it, checked before it is trusted with a grant: a malformed one is the store's fault. */
  function checkedPayment(provider: PaymentProvider, payment: VerifiedPayment): VerifiedPayment {
    if (
      typeof payment.transactionId !== "string" ||
      !TRANSACTION_ID_RE.test(payment.transactionId) ||
      !Number.isSafeInteger(payment.quantity) ||
      payment.quantity < 1 ||
      payment.quantity > MAX_ORDER_QUANTITY ||
      typeof payment.sandbox !== "boolean"
    ) {
      console.error(`[backend] payment provider ${provider.id} reported a payment that is not well formed`);
      throw new HttpError(502, `${provider.title} answered something unexpected; nothing was granted`, { code: "store_unavailable" });
    }
    return payment;
  }

  /** A sandbox payment never grants in production: test purchases never mint real currency. */
  function refuseSandbox(project: ProjectContext, payment: VerifiedPayment): void {
    if (payment.sandbox && project.scope === DEFAULT_SCOPE) {
      throw new HttpError(409, "This is a sandbox (test) payment, which never grants in production; nothing was granted", { code: "sandbox_payment" });
    }
  }

  /** A product as a provider sees it. */
  function paymentProductOf(product: ProductDefinition, providerId: string): PaymentProduct {
    return {
      id: product.id,
      title: product.title,
      ...(product.description !== undefined ? { description: product.description } : {}),
      ...(product.prices ? { prices: product.prices } : {}),
      store: product.stores[providerId] ?? {},
    };
  }

  /** What `quantity` of a product grants, as grant operations under the catalog read (`grants` names its own items). */
  function productGrants(catalog: ItemCatalog, product: ProductDefinition, quantity: number): InventoryOperation[] {
    return Object.entries(product.grants).map(([item, per]) => {
      const definition = catalog.items.find((d) => d.name === item);
      if (!definition) throw new Error(`product "${product.id}" grants "${item}", which the catalog does not define`);
      const amount = per * quantity;
      if (!Number.isSafeInteger(amount)) {
        throw new HttpError(409, `"${product.id}" times ${quantity} would grant more than ${MAX_ITEM_COUNT} "${item}": buy fewer`, { code: "item_out_of_range" });
      }
      return { op: "grant", item, amount, maxStack: definition.maxStack };
    });
  }

  /** A product of the catalog read, sold through `provider`; one answer whether it is absent or not sold there. */
  function productOf(catalog: ItemCatalog, id: unknown, provider: PaymentProvider): ProductDefinition {
    const product = typeof id === "string" ? (catalog.products ?? []).find((p) => p.id === id) : undefined;
    if (!product || !(provider.id in product.stores)) {
      throw new HttpError(404, `No such product is sold through ${provider.title} in this project and scope`, {
        code: "unknown_product",
        ...(typeof id === "string" && NAME_RE.test(id) ? { product: id } : {}),
      });
    }
    return product;
  }

  /** An order change the store refused, as the routes answer it (the item refusals as every inventory change does). */
  function orderRefused(result: Exclude<InventoryApplyResult, { ok: true }>): HttpError {
    if (result.reason === "transaction_used") {
      return new HttpError(409, "This purchase was redeemed already; nothing was granted", { code: "receipt_used" });
    }
    if (result.reason === "product_limit") {
      return new HttpError(409, `One player may buy "${result.product}" at most ${result.limit} times; nothing was granted`, {
        code: "product_limit",
        product: result.product,
        limit: result.limit,
      });
    }
    if (result.reason === "order_not_found") return new HttpError(404, "No such order", { code: "order_not_found" });
    if (result.reason === "order_closed") {
      return new HttpError(409, `The order is ${result.order.state}; nothing was changed`, { code: "order_closed", state: result.order.state });
    }
    return inventoryRefused(result);
  }

  /**
   * Tells the store a granted receipt was delivered (`PaymentProvider.fulfill`: Google Play's consume). The grant was
   * written owing it (`owedDelivery`), so a process that stops before the store hears leaves it to the sweep; heard, it
   * is cleared. A failure never undoes the grant and is not the caller's: the answer stays a success, the payment and
   * receipt stay on the order (sealed) for the sweep to try again (`retryFulfillments`), and the next redeem of the same
   * receipt tries again too. Only the provider's id is logged, never what it threw.
   */
  async function deliverReceipt(
    provider: PaymentProvider,
    ctx: ProviderContext,
    payment: VerifiedPayment,
    receipt: unknown,
    granted: { subject: Subject; order: PaymentOrder }
  ): Promise<void> {
    const fulfill = provider.fulfill;
    if (!fulfill) return;
    const { ownerId } = granted.subject.project;
    const { playerId } = granted.subject;
    try {
      await fulfill(ctx, payment, receipt);
      // Heard: nothing is owed any more. Should this clear fail, the sweep tells the store again (consumed already is
      // done for Google Play), which costs a call, never a purchase.
      await inventory.setFulfillment(ownerId, playerId, granted.order.id, null).catch(() => false);
      return;
    } catch {
      console.error(`[backend] payment provider ${provider.id} could not be told a granted purchase was delivered; the sweep tries again`);
    }
    // Kept on the order, sealed, for the sweep (`retryFulfillments`), due again after `FULFILL_RETRY_MS`: the store is
    // told even if the client never redeems it again. Written again here for the same receipt sent again, whose record
    // may have been cleared; should this write fail, what the grant wrote is still due once its lease runs out.
    try {
      await inventory.setFulfillment(ownerId, playerId, granted.order.id, owedDelivery(ownerId, granted.order.id, payment, receipt, FULFILL_RETRY_MS));
    } catch (err) {
      console.error(`[backend] a delivery owed to payment provider ${provider.id} could not be kept for the sweep:`, err instanceof Error ? err.name : "error");
    }
  }

  /**
   * What the store of a receipt is owed, as the order keeps it (`setFulfillment`): the payment and receipt sealed for this
   * order, due `inMs` from now. Written with the grant itself (`fulfillment` on `apply`), due once the request's own try
   * would be over (`FULFILL_LEASE_MS`): a process that stops between the grant and the store's word never loses it.
   */
  function owedDelivery(ownerId: string, orderId: string, payment: VerifiedPayment, receipt: unknown, inMs: number): { receipt: string; dueAt: string } {
    const sealed = sealText(requirePayments(), fulfillmentContext(ownerId, orderId), JSON.stringify({ payment, receipt }));
    return { receipt: sealed, dueAt: new Date(now().getTime() + inMs).toISOString() };
  }

  function fulfillmentContext(ownerId: string, orderId: string): string {
    return `purr-payments\n${ownerId}\n${orderId}\nfulfillment`;
  }

  /**
   * Tells stores of the deliveries they are still owed (`setFulfillment`), every owner's: each order's provider is
   * asked again (`PaymentProvider.fulfill`) with what the redeem was given, every `FULFILL_RETRY_MS` until it hears, and
   * given up once the store would not keep the money anyway (`FULFILL_WINDOW_MS` after the order). Resolves to how many
   * were tried or given up.
   */
  let fulfillmentsRunning = false;
  async function retryFulfillments(): Promise<number> {
    if (!paymentsKey || fulfillmentsRunning) return 0;
    fulfillmentsRunning = true;
    try {
      const at = now().getTime();
      // Closing old checkouts waits for nothing and can be slow (a store that is down), so it is a pass of its own beside
      // what money hangs on: deliveries, and orders a store may have been paid for.
      const closers = paymentProviders.filter((p) => p.abandon).map((p) => p.id);
      const passes = await Promise.all([sweepOwed(at, { except: closers }), sweepOwed(at, { only: closers })]);
      return passes[0] + passes[1];
    } finally {
      fulfillmentsRunning = false;
    }
  }

  async function sweepOwed(at: number, which: { only?: string[]; except?: string[] }): Promise<number> {
    const due = await inventoryBase.fulfillmentsDue(new Date(at).toISOString(), new Date(at + FULFILL_LEASE_MS).toISOString(), SWEEP_ORDERS, {
      perOwner: SWEEP_ORDERS_PER_OWNER,
      ...which,
    });
    // A few at once: one store that answers slowly must not use up the leases of the rest.
    for (let i = 0; i < due.length; i += SWEEP_AT_ONCE) await Promise.all(due.slice(i, i + SWEEP_AT_ONCE).map((owed) => retryFulfillment(owed, at)));
    return due.length;
  }

  /** What the sweep needs to ask a store about an order it let `finish` capture (`PaymentProvider.settle`): kept before it does. */
  function owedSettle(ownerId: string, orderId: string): { receipt: string; dueAt: string } {
    const sealed = sealText(requirePayments(), settleContext(ownerId, orderId), "settle");
    return { receipt: sealed, dueAt: new Date(now().getTime() + FULFILL_LEASE_MS).toISOString() };
  }

  function settleContext(ownerId: string, orderId: string): string {
    return `purr-payments\n${ownerId}\n${orderId}\nsettle`;
  }

  /**
   * Runs work of ours for a player outside any request, as a server's: its writes carry a fence and are checked after,
   * exactly as a request's are, so nothing lands on an account deleted meanwhile.
   */
  async function asBackend<T>(project: ProjectContext, playerId: string, work: () => Promise<T>): Promise<T> {
    const request = new Request("http://backend.internal/sweep");
    const trace: RequestTrace = {
      request,
      writeId: randomBytes(16).toString("hex"),
      subjects: [{ project, playerId, actor: "server" }],
      touched: [],
      deleting: false,
      wrote: false,
      admitted: new Set(),
      releases: [],
      deletionSeen: new Map(),
    };
    try {
      return await traces.run(trace, work);
    } finally {
      await writtenAfterDeletion(request, trace);
    }
  }

  /**
   * An order whose money the store may have taken without our hearing how it went (`finish` captured, then failed): the
   * store is asked, and one it says is paid is granted, or kept as `paid`, whatever the project switched off since. Asked
   * again later while the store does not say, and given up once it could not still be taken.
   */
  async function settleOrder(owed: OwedFulfillment, provider: PaymentProvider, project: ProjectContext, at: number): Promise<void> {
    const { ownerId, playerId, id } = owed;
    const clear = () => inventoryBase.setFulfillment(ownerId, playerId, id, null);
    const settle = provider.settle;
    const order = await inventoryBase.findOrder(ownerId, { id }, new Date(at).toISOString());
    if (!settle || !order || (order.state !== "pending" && order.state !== "failed")) {
      await clear();
      return;
    }
    const setup = await paymentSetupOf(ownerId, provider);
    let outcome: VerifiedPayment | "pending" | "failed" | "unheard" = "unheard";
    if (setup) {
      const { catalog } = await itemCatalogOf(ownerId);
      const product = (catalog.products ?? []).find((p) => p.id === order.product);
      const sold: PaymentProduct = product ? paymentProductOf(product, provider.id) : { id: order.product, title: order.product, store: {} };
      const ctx = providerContext(project.scope, provider, setup.record.webhookId, { ...setup.plain, ...setup.secrets });
      try {
        outcome = await settle(ctx, { id, storeRef: order.storeRef, product: sold });
      } catch {
        console.error(`[backend] payment provider ${provider.id} could not say how an order went; asked again later`);
        notePayments(project, provider, "store_failing");
      }
    }
    if (typeof outcome === "object") {
      const payment = outcome;
      await asBackend(project, playerId, () => completePurchase({ project, playerId, entityId: PLAYER_ENTITY, actor: "server" }, order, provider, payment));
      await clear();
    } else if (outcome === "failed") {
      await asBackend(project, playerId, () => inventory.updateOrder(ownerId, playerId, id, { state: "failed" }, { at: new Date(at).toISOString() }));
      await clear();
    } else if (Date.parse(owed.createdAt) < at - (outcome === "pending" ? SETTLE_WINDOW_MS : FULFILL_WINDOW_MS)) {
      if (outcome === "unheard") console.error(`[backend] payment provider ${provider.id} never said how an order of ${ownerId} went; given up`);
      await clear();
    } else {
      await inventoryBase.setFulfillment(ownerId, playerId, id, { receipt: owed.receipt, dueAt: new Date(at + FULFILL_RETRY_MS).toISOString() });
    }
  }

  /**
   * What closes a checkout nobody paid (`PaymentProvider.abandon`), sealed for this order and kept where a delivery owed
   * to a store is (a checkout never has one): due when the order stops being pending on our clock.
   */
  function owedAbandon(ownerId: string, orderId: string, ref: string): { receipt: string; dueAt: string } {
    const sealed = sealText(requirePayments(), abandonContext(ownerId, orderId), ref);
    return { receipt: sealed, dueAt: new Date(now().getTime() + ORDER_PENDING_MS).toISOString() };
  }

  function abandonContext(ownerId: string, orderId: string): string {
    return `purr-payments\n${ownerId}\n${orderId}\nabandon`;
  }

  /**
   * A checkout old enough to be over: still unpaid, its store closes the page, and only its word that nobody can pay
   * there any more ends the order and frees its place in a product's limit. A payment begun, or a store that cannot be
   * asked, leaves the order as it is, to be asked again.
   */
  async function closeAbandoned(owed: OwedFulfillment, provider: PaymentProvider, project: ProjectContext, at: number): Promise<void> {
    const { ownerId, playerId, id } = owed;
    const when = new Date(at).toISOString();
    const again = (inMs: number) => inventoryBase.setFulfillment(ownerId, playerId, id, { receipt: owed.receipt, dueAt: new Date(at + inMs).toISOString() });
    const age = at - Date.parse(owed.createdAt);
    try {
      const order = await inventoryBase.findOrder(ownerId, { id }, when);
      // Read at `when`, a pending order this old says failed; anything else was heard of already.
      if (order && (order.state === "pending" || order.state === "failed")) {
        // Without settings nobody can ask the store, nor hear from it; and past the window its page takes no payment. A
        // payment heard even then is still granted or kept as paid.
        const setup = age > ABANDON_WINDOW_MS ? null : await paymentSetupOf(ownerId, provider);
        if (setup && provider.abandon) {
          const ref = openText(paymentsKey as Buffer, abandonContext(ownerId, id), owed.receipt);
          const answer = await provider.abandon(providerContext(project.scope, provider, setup.record.webhookId, { ...setup.plain, ...setup.secrets }), ref);
          if (answer !== "ended") {
            await again(ABANDON_RETRY_MS);
            return;
          }
        }
        await inventoryBase.updateOrder(ownerId, playerId, id, { state: "failed" }, { at: when });
      }
      await inventoryBase.setFulfillment(ownerId, playerId, id, null);
    } catch (err) {
      console.error(`[backend] payment provider ${provider.id} could not close an old checkout; asked again later:`, err instanceof Error ? err.name : "error");
      notePayments(project, provider, "store_failing");
      // Twice as long after each failure: half an hour, then up to a day.
      await again(Math.min(ABANDON_RETRY_MS, Math.max(FULFILL_RETRY_MS, age - ORDER_PENDING_MS))).catch(() => false);
    }
  }

  async function retryFulfillment(owed: OwedFulfillment, at: number): Promise<void> {
    const provider = paymentProviders.find((p) => p.id === owed.provider);
    const scoped = OWNER_RE.exec(owed.ownerId);
    const project: ProjectContext | null = scoped ? { projectId: scoped[1], scope: scoped[2], ownerId: owed.ownerId } : null;
    if (provider?.abandon && project) return closeAbandoned(owed, provider, project, at);
    if (provider?.settle && project) {
      try {
        return await settleOrder(owed, provider, project, at);
      } catch (err) {
        // Due again once the lease runs out, unless the refusal is for good (the transaction was refunded or is another
        // order's). Never the store's or the player's anything in the log.
        const code = err instanceof HttpError ? String(err.extra.code) : null;
        const forGood = err instanceof HttpError && err.status < 500 && !RETRYABLE_WEBHOOK_CODES.has(String(code));
        console.error(`[backend] an order ${provider.id} may have been paid for could not be settled${forGood ? "" : "; tried again"}:`, code ?? (err instanceof Error ? err.name : "error"));
        if (forGood) await inventoryBase.setFulfillment(owed.ownerId, owed.playerId, owed.id, null).catch(() => false);
        return;
      }
    }
    const fulfill = provider?.fulfill;
    const owner = OWNER_RE.exec(owed.ownerId);
    const clear = () => inventoryBase.setFulfillment(owed.ownerId, owed.playerId, owed.id, null);
    if (!provider || !fulfill || !owner || Date.parse(owed.createdAt) < at - FULFILL_WINDOW_MS) {
      if (provider && fulfill) console.error(`[backend] payment provider ${provider.id} was never told of a delivery within its window; given up`);
      await clear();
      return;
    }
    try {
      const { payment, receipt } = JSON.parse(openText(paymentsKey as Buffer, fulfillmentContext(owed.ownerId, owed.id), owed.receipt)) as { payment: VerifiedPayment; receipt: unknown };
      const setup = await paymentSetupOf(owed.ownerId, provider);
      if (!setup) throw new Error("no settings");
      await fulfill(providerContext(owner[2], provider, setup.record.webhookId, { ...setup.plain, ...setup.secrets }), payment, receipt);
      await clear();
    } catch (err) {
      // Due again later (or, should this write fail too, once the lease runs out). Only the provider and what failed are
      // logged, never the receipt.
      console.error(`[backend] payment provider ${provider.id} could not be told of a delivery again:`, err instanceof Error ? err.name : "error");
      await inventoryBase
        .setFulfillment(owed.ownerId, owed.playerId, owed.id, { receipt: owed.receipt, dueAt: new Date(at + FULFILL_RETRY_MS).toISOString() })
        .catch(() => false);
    }
  }

  /**
   * Grants a receipt's payment: the order is written with its grant in one step, and a transaction already granted
   * answers that order to the player who redeemed it (nothing more is granted) and 409 `receipt_used` to anyone else
   * (in any scope of the project). A store that carries a buyer token is given this player's to check the receipt by
   * (`buyerTokenOf`): a server's redeem for a player is held to that player's, as theirs is.
   */
  async function redeemPurchase(request: Request, subject: Subject & { actor: "player" | "server" }): Promise<Response> {
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["provider", "receipt"]);
    const offered = await offeredProvider(subject.project, body.provider, "receipt");
    const { provider } = offered;
    const ctx: ProviderContext = provider.buyerToken
      ? { ...offered.ctx, buyerToken: buyerTokenOf(subject.project.ownerId, subject.playerId, provider.buyerToken) }
      : offered.ctx;
    if (body.receipt === undefined || body.receipt === null) throw new HttpError(400, "receipt is required: what the store returned", { code: "receipt_invalid" });
    const redeem = provider.redeem;
    const storeProductId = provider.storeProductId;
    if (!redeem || !storeProductId) throw new Error(`receipt provider ${provider.id} without redeem`);
    const payment = checkedPayment(provider, await callStore(provider, () => redeem(ctx, body.receipt), subject.project));
    // A receipt store's paid receipt names what was bought; one that does not answered something unexpected.
    if (typeof payment.storeProductId !== "string" || !payment.storeProductId) {
      console.error(`[backend] payment provider ${provider.id} reported a payment without its product`);
      throw new HttpError(502, `${provider.title} answered something unexpected; nothing was granted`, { code: "store_unavailable" });
    }
    refuseSandbox(subject.project, payment);
    const owner = subject.project.ownerId;
    for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS; attempt++) {
      const { catalog, stored } = await itemCatalogOf(owner);
      const product = (catalog.products ?? []).find((p) => {
        const entry = p.stores[provider.id];
        return entry !== undefined && payment.storeProductId !== undefined && storeProductId(entry) === payment.storeProductId;
      });
      if (!product) throw new HttpError(404, `The purchased product is not sold through ${provider.title} in this project and scope; nothing was granted`, { code: "unknown_product" });
      const at = now().toISOString();
      const order: PaymentOrder = {
        id: newOrderId(),
        provider: provider.id,
        product: product.id,
        quantity: payment.quantity,
        state: "granted",
        transactionId: payment.transactionId,
        storeRef: null,
        sandbox: payment.sandbox,
        paid: payment.paid ?? null,
        granted: [],
        owed: [],
        createdAt: at,
        updatedAt: at,
      };
      const result = await inventory.apply(owner, subject.playerId, productGrants(catalog, product, payment.quantity), {
        at,
        definitions: stored,
        actor: subject.actor,
        order,
        ...(product.limit !== undefined ? { productLimit: product.limit } : {}),
        // A store told of each delivery (Google Play's consume) is owed it from the grant's own step.
        ...(provider.fulfill ? { fulfillment: owedDelivery(owner, order.id, payment, body.receipt, FULFILL_LEASE_MS) } : {}),
      });
      // Granted (or, the same receipt sent again by the same player, granted already): only now is the store told
      // it was delivered, so a refused grant leaves the purchase for the store to refund.
      const granted = result.ok ? (result.order as PaymentOrder) : result.reason === "transaction_used" ? result.order : null;
      if (granted) {
        // Raised once: when this request granted it, never for the same receipt sent again.
        if (result.ok) await raisePaymentEvent(subject, "payment.paid", granted);
        await deliverReceipt(provider, ctx, payment, body.receipt, { subject, order: granted });
        return json({ order: orderResponse(granted) });
      }
      if (result.ok) throw new Error("an order granted without its order");
      if (result.reason !== "definitions_changed") throw orderRefused(result);
    }
    throw new HttpError(409, "The item catalog changed while this was granted; nothing was granted: send it again", { code: "definitions_changed" });
  }

  /**
   * A checkout's order paid, as the store confirmed it (the client's `finish`, or the store's notification): granted
   * with the product's grants in one step, once. The same payment confirmed again answers the order as it is.
   */
  async function completePurchase(
    subject: Subject & { actor: "player" | "server" },
    order: PaymentOrder,
    provider: PaymentProvider,
    reported: VerifiedPayment,
    acceptAmount = false
  ): Promise<{ order: PaymentOrder; refused?: HttpError }> {
    // Kept with the order, in no copy of it a player reads: what its checkout asked for, and why it waits when paid.
    const [kept] = await inventory.ordersOf(subject.project.ownerId, { at: now().toISOString(), id: order.id, limit: 1 });
    const asked = kept?.asked ? (JSON.parse(kept.asked) as CheckoutAsked) : null;
    const checked = checkedPayment(provider, reported);
    // The mode the checkout was opened in, whatever the settings say by now.
    const payment = asked?.sandbox ? { ...checked, sandbox: true } : checked;
    if (payment.orderId !== undefined && payment.orderId !== order.id) {
      console.error(`[backend] payment provider ${provider.id} confirmed another order than the one asked about`);
      throw new HttpError(502, `${provider.title} answered something unexpected; nothing was granted`, { code: "store_unavailable" });
    }
    if (payment.sandbox && subject.project.scope === DEFAULT_SCOPE) {
      // It never becomes a real payment: the order ends here.
      await inventory.updateOrder(subject.project.ownerId, subject.playerId, order.id, { state: "failed" }, { at: now().toISOString() });
      refuseSandbox(subject.project, payment);
    }
    const owner = subject.project.ownerId;
    // Paid already with another transaction: a second payment, judged on its own.
    if (order.state === "paid" && order.transactionId !== payment.transactionId) return paidAgain(subject, order, provider, payment);
    let refused: HttpError | null = null;
    // Paid for something else than was asked: kept, and granted only when the game's server accepts it. One recorded
    // already is judged by why it was, since what the store said then is not kept.
    if (!acceptAmount && (order.state === "paid" ? kept?.problem === PAYMENT_MISMATCH : !paidAsAsked(asked, payment.charged))) {
      refused = new HttpError(409, "What was paid is not what this purchase asked for; it is paid and kept, not granted: the game's server can grant it anyway (acceptAmount) or refund it", {
        code: PAYMENT_MISMATCH,
      });
    }
    for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS && !refused; attempt++) {
      const { catalog, stored } = await itemCatalogOf(owner);
      const product = (catalog.products ?? []).find((p) => p.id === order.product);
      if (!product) {
        refused = new HttpError(409, `The product "${order.product}" is no longer in the catalog; it is paid and kept, not granted yet`, { code: "product_unavailable", product: order.product });
        break;
      }
      const at = now().toISOString();
      let grants: InventoryOperation[];
      try {
        grants = productGrants(catalog, product, order.quantity);
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        refused = err;
        break;
      }
      const result = await inventory.apply(owner, subject.playerId, grants, {
        at,
        definitions: stored,
        actor: subject.actor,
        completeOrder: { id: order.id, transactionId: payment.transactionId, sandbox: payment.sandbox, paid: payment.paid ?? null },
        ...(product.limit !== undefined ? { productLimit: product.limit } : {}),
      });
      if (result.ok) {
        await raisePaymentEvent(subject, "payment.paid", result.order as PaymentOrder);
        return { order: result.order as PaymentOrder };
      }
      // Confirmed twice (a store's retry, `finish` after the notification): granted once, answered as it is.
      if (result.reason === "order_closed" && result.order.state === "granted" && result.order.transactionId === payment.transactionId) return { order: result.order };
      if (result.reason === "order_closed" && result.order.transactionId !== null && result.order.transactionId !== payment.transactionId) return paidAgain(subject, order, provider, payment);
      // The transaction never grants on this order (another order's, a deleted account's, or refunded before its payment
      // was heard): the checkout ends here, rather than waiting as pending.
      if (result.reason === "transaction_used" && result.order?.id !== order.id && order.state === "pending") {
        await inventory.updateOrder(owner, subject.playerId, order.id, { state: "failed" }, { at: now().toISOString() });
      }
      // About the order or its transaction, not the grant: nothing to keep.
      if (result.reason === "order_closed" || result.reason === "order_not_found" || result.reason === "transaction_used") throw orderRefused(result);
      if (result.reason !== "definitions_changed") {
        // The item refusals are thrown by `inventoryRefused`: caught here as the reason the grant waits.
        try {
          refused = orderRefused(result);
        } catch (err) {
          if (!(err instanceof HttpError)) throw err;
          refused = err;
        }
      }
    }
    refused ??= new HttpError(409, "The item catalog kept changing while this was granted; it is paid and kept, not granted yet", { code: "definitions_changed" });
    // The store has the money and the inventory refused the grant: the payment is kept as `paid`, never lost, and its
    // grant is tried again later (the order read again, `finish`, the store's next notice, a server's `grant`).
    if (order.state === "paid") return { order, refused };
    const recorded = await inventory.recordPayment(owner, subject.playerId, order.id, {
      transactionId: payment.transactionId,
      sandbox: payment.sandbox,
      paid: payment.paid ?? null,
      problem: String(refused.extra.code),
    }, { at: now().toISOString() });
    if (!recorded.ok && recorded.reason === "order_closed" && recorded.order.transactionId !== null) {
      // Heard again after it was granted (accepted by the server): as it is. Another transaction: a second payment.
      return recorded.order.transactionId === payment.transactionId ? { order: recorded.order } : paidAgain(subject, order, provider, payment);
    }
    if (!recorded.ok) throw orderRefused(recorded);
    // Told once, when it is first kept: the studio, whose player paid and has nothing, and us when what was paid is wrong.
    if (refused.extra.code === PAYMENT_MISMATCH) notePayments(subject.project, provider, "mismatch");
    await raisePaymentEvent(subject, "payment.stuck", recorded.order, { reason: String(refused.extra.code) });
    return { order: recorded.order, refused };
  }

  /**
   * A second payment the store took on one checkout (another transaction on an order already paid): it becomes an order
   * of its own, granted or kept as `paid` like any other, so the studio sees both and can refund one. Its id follows from
   * the transaction, so the store's retry finds the same order and never makes a third.
   */
  async function paidAgain(
    subject: Subject & { actor: "player" | "server" },
    first: PaymentOrder,
    provider: PaymentProvider,
    payment: VerifiedPayment
  ): Promise<{ order: PaymentOrder; refused?: HttpError }> {
    const owner = subject.project.ownerId;
    const at = now().toISOString();
    const known = await inventory.findOrder(owner, { provider: provider.id, transactionId: payment.transactionId }, at);
    if (known) return known.playerId === subject.playerId ? retryGrant(subject, publicOrder(known)) : { order: first };
    const digest = createHmac("sha256", privacyKey).update(`payment-again\n${owner}\n${provider.id}\n${payment.transactionId}`).digest();
    const id = `ord_${digest.subarray(0, 16).toString("base64url")}`;
    const [{ asked = null } = {}] = await inventory.ordersOf(owner, { at, id: first.id, limit: 1 });
    const created = await inventory.createOrder(
      owner,
      subject.playerId,
      { ...first, id, state: "pending", transactionId: null, sandbox: payment.sandbox, paid: null, granted: [], owed: [], createdAt: at, updatedAt: at },
      { at, maxPending: Number.MAX_SAFE_INTEGER, ...(asked !== null ? { asked } : {}) }
    );
    if (!created.ok) throw new Error("a second payment's order was not kept");
    console.warn(`[backend] ${provider.id} took a second payment on one checkout of ${owner}: kept as an order of its own`);
    return completePurchase(subject, created.order, provider, { ...payment, orderId: id });
  }

  /**
   * A paid order's grant tried again, with its own recorded payment; any other order as it is. `acceptAmount`: the
   * game's server takes what was paid although it is not what was asked for.
   */
  async function retryGrant(subject: Subject & { actor: "player" | "server" }, order: PaymentOrder, acceptAmount = false): Promise<{ order: PaymentOrder; refused?: HttpError }> {
    if (order.state !== "paid" || order.transactionId === null) return { order };
    const provider = paymentProviders.find((p) => p.id === order.provider);
    if (!provider) return { order };
    const payment: VerifiedPayment = { transactionId: order.transactionId, orderId: order.id, sandbox: order.sandbox, quantity: order.quantity, ...(order.paid ? { paid: order.paid } : {}) };
    return completePurchase(subject, order, provider, payment, acceptAmount);
  }

  /** An order's answer: the order, and when its grant was refused (it is `paid`), why, so the game can say so. */
  function orderAnswer(outcome: { order: PaymentOrder; refused?: HttpError }): Response {
    const { order, refused } = outcome;
    const why = refused && order.state === "paid" ? { grantRefused: { code: refused.extra.code, error: refused.message } } : {};
    return json({ order: orderResponse(order), ...why });
  }

  /** A payment's event about the order's player: caused by the backend (a store's word), whoever asked. */
  async function raisePaymentEvent(
    subject: Subject,
    type: "payment.paid" | "payment.stuck" | "payment.refunded",
    order: PaymentOrder,
    more: { reason?: string } = {}
  ): Promise<void> {
    if (!(await wantsEvent(subject.project.ownerId, type))) return;
    const data = {
      provider: order.provider,
      product: order.product,
      orderId: order.id,
      quantity: order.quantity,
      // What the store said was paid, in the currency's minor unit; null when it did not say.
      amount: order.paid?.amount ?? null,
      currency: order.paid?.currency ?? null,
      sandbox: order.sandbox,
      ...more,
    };
    await raiseEvents(subject.project, subject.playerId, "backend", [{ type, data }]);
  }

  /** A refund: the order becomes `refunded`, what it granted is taken back as far as it is held, the rest is `owed`. Once. */
  async function refundPurchase(subject: Subject & { actor: "player" | "server" }, id: string): Promise<PaymentOrder> {
    const owner = subject.project.ownerId;
    for (let attempt = 0; attempt < STAT_WRITE_ATTEMPTS; attempt++) {
      const stored = await inventory.getDefinitions(owner);
      const result = await inventory.apply(owner, subject.playerId, [], { at: now().toISOString(), definitions: stored, actor: "server", refundOrder: { id } });
      if (result.ok) {
        await raisePaymentEvent(subject, "payment.refunded", result.order as PaymentOrder);
        return result.order as PaymentOrder;
      }
      if (result.reason === "order_closed" && result.order.state === "refunded") return result.order;
      if (result.reason !== "definitions_changed") throw orderRefused(result);
    }
    throw new HttpError(409, "The item catalog changed while this was refunded; nothing was changed: send it again", { code: "definitions_changed" });
  }

  /**
   * A player's purchases (`/api/player/purchases[/...]`) and a server's on one player
   * (`/api/server/players/<id>/purchases[/...]`): one handler, the subject apart. A server also records a refund.
   */
  async function playerPurchases(
    request: Request,
    subject: Subject & { actor: "player" | "server" },
    rest: string[],
    buyerAddress?: string
  ): Promise<Response> {
    const owner = subject.project.ownerId;
    requirePayments();
    const write = request.method === "POST";
    // A player's purchase writes reach a store: a budget of their own on top of the player's.
    if (write && subject.actor === "player") await spend(`purchases:${owner}:${subject.playerId}`, limits.purchasesPerMinute);
    if (rest.length === 0) {
      if (request.method !== "GET") throw methodNotAllowed("GET");
      queryOf(request, []);
      const orders = await inventory.orders(owner, subject.playerId, { at: now().toISOString(), limit: MAX_ORDERS_SHOWN });
      return json({ orders: orders.map(orderResponse) });
    }
    if (rest.length === 1 && rest[0] === "redeem") {
      if (!write) throw methodNotAllowed("POST");
      return redeemPurchase(request, subject);
    }
    if (rest.length === 1 && rest[0] === "checkout") {
      if (!write) throw methodNotAllowed("POST");
      return checkoutPurchase(request, subject, subject.actor === "player" ? buyerAddress : undefined);
    }
    const [id, action] = rest;
    const notFound = () => new HttpError(404, "No such order", { code: "order_not_found" });
    if (rest.length > 2 || !ORDER_ID_RE.test(id)) throw notFound();
    const at = now().toISOString();
    const [order] = await inventory.orders(owner, subject.playerId, { at, id });
    if (rest.length === 1) {
      if (request.method !== "GET") throw methodNotAllowed("GET");
      if (!order) throw notFound();
      // Paid and not granted yet: reading it tries the grant again, unless the project is read-only (`whileLapsed`):
      // then it is answered as stored, and granted on the first read after the studio renews.
      if (lapsedRequests.has(request)) return json({ order: orderResponse(order) });
      return orderAnswer(await retryGrant(subject, order));
    }
    if (!write) throw methodNotAllowed("POST");
    if (action === "refund") {
      if (subject.actor !== "server") throw serverOnly("order: a refund is recorded by the game's server or the store");
      await readNoFields(request);
      if (!order) throw notFound();
      return json({ order: orderResponse(await refundPurchase(subject, id)) });
    }
    if (action === "grant") {
      if (subject.actor !== "server") throw serverOnly("order: its grant is tried again by reading it or finishing it");
      const { acceptAmount = false } = await readOptionalFields(request, ["acceptAmount"]);
      if (typeof acceptAmount !== "boolean") throw new HttpError(400, "acceptAmount must be true or false", { code: "invalid_body" });
      if (!order) throw notFound();
      if (order.state !== "paid" && order.state !== "granted") {
        throw new HttpError(409, `The order is ${order.state}; nothing was changed`, { code: "order_closed", state: order.state });
      }
      return orderAnswer(await retryGrant(subject, order, acceptAmount));
    }
    if (action !== "finish") throw new HttpError(404, "Not found");
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    if (!order) throw notFound();
    if (order.state === "granted") return json({ order: orderResponse(order) });
    if (order.state === "paid") return orderAnswer(await retryGrant(subject, order));
    // A checkout older than `ORDER_PENDING_MS` reads failed, but is still pending as stored. The store may have taken the
    // money just before a failure of ours (Steam's FinalizeTxn, then the grant failing), and has no notice to send us
    // later: such an order is asked about again, and only the store's "paid" changes anything.
    const late = order.state === "failed" && order.storeRef !== null &&
      (await inventory.orders(owner, subject.playerId, { at: order.createdAt, id }))[0]?.state === "pending";
    if (order.state !== "pending" && !late) throw new HttpError(409, `The order is ${order.state}; nothing was changed`, { code: "order_closed", state: order.state });
    const { provider, ctx } = await offeredProvider(subject.project, order.provider, "checkout", true);
    const finish = provider.finish;
    if (!finish) throw new HttpError(400, `${provider.title} tells us itself when an order is paid: there is nothing to finish`, { code: "not_finishable" });
    const { catalog } = await itemCatalogOf(owner);
    const product = (catalog.products ?? []).find((p) => p.id === order.product);
    if (!product) throw new HttpError(409, `The product "${order.product}" is no longer in the catalog; nothing was granted`, { code: "product_unavailable", product: order.product });
    // Finishing is where a store captures the money (Steam's FinalizeTxn): if the grant could not land now, the store is
    // never asked, the order fails, and an approved Steam purchase that is never finalized charges nothing.
    if (product.limit !== undefined) {
      // Summed by the store: the player's order history is never read whole for one product's count.
      const bought = await inventory.bought(owner, subject.playerId, product.id);
      if (bought + order.quantity > product.limit) {
        await inventory.updateOrder(owner, subject.playerId, order.id, { state: "failed" }, { at: now().toISOString() });
        throw new HttpError(409, `One player may buy "${product.id}" at most ${product.limit} times; nothing was charged or granted`, {
          code: "product_limit",
          product: product.id,
          limit: product.limit,
        });
      }
    }
    // Kept before the store may take the money, cleared once we know how it went: whatever stops us in between, the sweep
    // asks the store (`settleOrder`).
    if (provider.settle) await inventory.setFulfillment(owner, subject.playerId, order.id, owedSettle(owner, order.id));
    const settled = async () => {
      // Should this fail, the sweep finds the order settled and clears it.
      if (provider.settle) await inventory.setFulfillment(owner, subject.playerId, order.id, null).catch(() => false);
    };
    // A refusal here clears nothing: an earlier finish of the same order may be the one that captured.
    const asked = { id: order.id, storeRef: order.storeRef, product: paymentProductOf(product, provider.id) };
    const outcome = await callStore(provider, () => finish.call(provider, ctx, asked, body), subject.project);
    if (outcome === "failed") await settled();
    // Too late to wait for: anything but paid leaves it as it reads.
    if (late && (outcome === "pending" || outcome === "failed")) return json({ order: orderResponse(order) });
    if (outcome === "pending") throw new HttpError(402, "The store has not confirmed the payment yet: finish again in a moment", { code: "payment_pending" });
    if (outcome === "failed") {
      const failed = await inventory.updateOrder(owner, subject.playerId, order.id, { state: "failed" }, { at: now().toISOString() });
      return json({ order: orderResponse(failed ?? order) });
    }
    const completed = await completePurchase(subject, order, provider, outcome);
    await settled();
    return orderAnswer(completed);
  }

  /** A stored order as the studio reads it: with why a paid one waits and what its checkout asked for. */
  function studioOrder({ playerId: _playerId, asked, ...order }: OrderRecord) {
    return { ...orderResponse(order), asked: asked === null ? null : (JSON.parse(asked) as CheckoutAsked) };
  }

  /**
   * The project's purchases across its players, newest first: `GET /api/server/purchases` for the game's server, and
   * `GET /api/support/purchases` for the dashboard, which is never told whose an order is. Read only: a grant tried again
   * or a refund is the server's, on the player's own route.
   */
  async function projectPurchases(request: Request, project: ProjectContext, actor: "server" | "support"): Promise<Response> {
    if (request.method !== "GET") throw methodNotAllowed("GET");
    requirePayments();
    const query = queryOf(request, ["state", "provider", "transactionId", "id", "before", "limit"]);
    const limit = integerParameter(query, "limit", { min: 1, max: MAX_PURCHASES_PAGE, fallback: DEFAULT_PURCHASES_PAGE, code: "invalid_limit" });
    const given = (name: string) => query.get(name) ?? undefined;
    const invalid = (field: string, code: string, message: string) => new HttpError(400, message, { code, field });
    const state = ORDER_STATES.find((s) => s === given("state"));
    if (given("state") !== undefined && !state) throw invalid("state", "invalid_state", `state must be one of ${ORDER_STATES.join(", ")}`);
    const id = given("id");
    if (id !== undefined && !ORDER_ID_RE.test(id)) throw invalid("id", "invalid_order_id", "id must be a purchase's id: ord_ and 22 characters");
    const transactionId = given("transactionId");
    if (transactionId !== undefined && !TRANSACTION_ID_RE.test(transactionId)) {
      throw invalid("transactionId", "invalid_transaction_id", "transactionId must be the store's own id of the payment: 1 to 256 printable characters, no spaces");
    }
    const provider = given("provider") === undefined ? undefined : paymentProvider(given("provider")).id;
    const before = given("before") === undefined ? undefined : ORDER_CURSOR_RE.exec(given("before") as string);
    if (before === null) throw invalid("before", "invalid_before", "before must be the next value of the page before");
    const filter: OrderFilter = {
      at: now().toISOString(),
      limit: limit + 1,
      ...(id !== undefined ? { id } : {}),
      ...(state ? { state } : {}),
      ...(transactionId !== undefined ? { transactionId } : {}),
      ...(before ? { before: { createdAt: before[1], id: before[2] } } : {}),
    };
    // A transaction is found by its store and id: every store is asked about when none is named.
    const stores = provider !== undefined ? [provider] : transactionId !== undefined ? paymentProviders.map((p) => p.id) : [undefined];
    const found = (await Promise.all(stores.map((of) => inventory.ordersOf(project.ownerId, { ...filter, ...(of !== undefined ? { provider: of } : {}) })))).flat();
    const shown = found.slice(0, limit);
    const last = shown.at(-1);
    return json({
      orders: shown.map((order) => ({ ...studioOrder(order), ...(actor === "server" ? { playerId: order.playerId } : {}) })),
      next: found.length > limit && last ? `${last.createdAt}~${last.id}` : null,
    });
  }

  /** Starts a checkout: a pending order, then the store's checkout; what the client does next comes back with it. */
  async function checkoutPurchase(request: Request, subject: Subject & { actor: "player" | "server" }, buyerAddress?: string): Promise<Response> {
    const { provider: providerId, product: productId, ...fields } = await readJsonObject(request, limits.maxJsonBodyBytes);
    const { provider, ctx } = await offeredProvider(subject.project, providerId, "checkout");
    const checkoutInput = provider.checkoutInput;
    const input = checkoutInput ? await callStore(provider, () => checkoutInput(fields)) : (onlyFields(fields, []), {});
    const owner = subject.project.ownerId;
    const { catalog } = await itemCatalogOf(owner);
    const product = productOf(catalog, productId, provider);
    // Each one is a call to the project's own store account, whoever makes it.
    await spend(`checkouts:${subject.project.projectId}`, limits.checkoutsPerProjectPerMinute);
    const at = now().toISOString();
    const order: PaymentOrder = {
      id: newOrderId(),
      provider: provider.id,
      product: product.id,
      quantity: 1,
      state: "pending",
      transactionId: null,
      storeRef: null,
      sandbox: provider.sandboxOnly === true,
      paid: null,
      granted: [],
      owed: [],
      createdAt: at,
      updatedAt: at,
    };
    const created = await inventory.createOrder(owner, subject.playerId, order, {
      at,
      maxPending: MAX_PENDING_ORDERS,
      ...(product.limit !== undefined ? { productLimit: product.limit, heldProviders } : {}),
    });
    if (!created.ok && created.reason === "product_limit") {
      // Refused before the store is asked: nobody is sent to pay for what they could not receive.
      throw new HttpError(409, `One player may buy "${product.id}" at most ${created.limit} times (purchases still waiting count, and a web checkout still open at its store counts until the store says it ended); nothing was started`, {
        code: "product_limit",
        product: product.id,
        limit: created.limit,
      });
    }
    if (!created.ok) {
      throw new HttpError(409, `At most ${created.limit} purchases may be waiting at once: finish or cancel one first`, { code: "too_many_pending_orders", limit: created.limit });
    }
    const checkout = provider.checkout;
    if (!checkout) throw new Error(`checkout provider ${provider.id} without checkout`);
    let started;
    try {
      started = await callStore(provider, () => checkout(ctx, {
        id: order.id,
        product: paymentProductOf(product, provider.id),
        playerId: subject.playerId,
        input,
        ...(buyerAddress !== undefined ? { buyerAddress } : {}),
      }), subject.project);
    } catch (err) {
      // Refused for what the player sent: nothing was opened, so nothing is kept. A store that failed leaves its trace.
      if (err instanceof HttpError && err.status < 500) await inventory.dropOrder(owner, subject.playerId, order.id, {});
      else await inventory.updateOrder(owner, subject.playerId, order.id, { state: "failed" }, { at: now().toISOString() });
      throw err;
    }
    let current = created.order;
    if (started.storeRef !== undefined || started.asked) {
      // Kept before the player is given the page, so no payment is ever read without what was asked for.
      const change = { ...(started.storeRef !== undefined ? { storeRef: started.storeRef } : {}), ...(started.asked ? { asked: JSON.stringify(started.asked) } : {}) };
      current = (await inventory.updateOrder(owner, subject.playerId, order.id, change, { at: now().toISOString() })) ?? current;
    }
    // Kept before the player is given the page: without it, a page left unpaid would hold its place for good.
    if (provider.abandon && started.abandonRef !== undefined) {
      await inventory.setFulfillment(owner, subject.playerId, order.id, owedAbandon(owner, order.id, started.abandonRef));
    }
    return json({ order: orderResponse(current), next: started.next });
  }

  /**
   * `GET /api/payments/options?platform=`: what this game can offer right now: each provider the project switched on
   * that fits the platform (the test store never in production), with the products it sells, and the signed-in
   * player's `buyerToken` for it (null for a store that carries none): what the game sets at purchase (`buyerTokenOf`).
   */
  async function paymentOptions(request: Request, project: ProjectContext, playerId: string): Promise<Response> {
    if (request.method !== "GET") throw methodNotAllowed("GET");
    requirePayments();
    const platform = queryOf(request, ["platform"]).get("platform");
    if (!CLIENT_PLATFORMS.includes(platform as ClientPlatform)) {
      throw new HttpError(400, `platform must be one of ${CLIENT_PLATFORMS.join(", ")}`, { code: "invalid_platform", platforms: CLIENT_PLATFORMS });
    }
    const { catalog } = await itemCatalogOf(project.ownerId);
    const stored = new Map((await paymentSettings.list(project.ownerId)).map((r) => [r.provider, r]));
    const providers = [];
    for (const provider of paymentProviders) {
      if (!stored.get(provider.id)?.enabled || !provider.platforms.includes(platform as ClientPlatform)) continue;
      if (provider.sandboxOnly && project.scope === DEFAULT_SCOPE) continue;
      if (paymentSales.closing || paymentSales.closedProjects.includes(project.projectId) || !maySell(provider)) continue;
      const products = (catalog.products ?? []).flatMap((p): Record<string, unknown>[] => {
        const entry = p.stores[provider.id];
        if (entry === undefined) return [];
        const shown = { id: p.id, title: p.title, description: p.description ?? null, grants: p.grants, limit: p.limit ?? null };
        // A receipt store sells at its own prices: the game asks it for them by its product id.
        return provider.flow === "receipt"
          ? [{ ...shown, storeProductId: provider.storeProductId ? provider.storeProductId(entry) : null }]
          : [{ ...shown, prices: p.prices ?? null }];
      });
      const buyerToken = provider.buyerToken ? buyerTokenOf(project.ownerId, playerId, provider.buyerToken) : null;
      providers.push({ id: provider.id, title: provider.title, flow: provider.flow, buyerToken, products });
    }
    return json({ platform, providers });
  }

  /** `GET /api/schema/payments`: the providers this service offers, their settings and product entries. Public: no project. */
  function paymentSchema(): Response {
    return json({
      providers: paymentProviders.map((p) => ({
        id: p.id,
        title: p.title,
        flow: p.flow,
        platforms: p.platforms,
        sandboxOnly: p.sandboxOnly === true,
        available: maySell(p),
        settings: p.settings,
        productSchema: p.productSchema,
      })),
    });
  }

  /** Webhook ids this instance found before: theirs is the project's own budget, not the sending address's. */
  const knownWebhooks = new Set<string>();
  const MAX_KNOWN_WEBHOOKS = 10_000;

  /**
   * A store's notification counts against its own project's webhook, never the address it came from: a store sends every
   * project's from the same few addresses, so one project's flood would stop all of them. Past the budget the answer is
   * a 503: a store sends that again, and not a 429 (Xsolla).
   */
  async function spendWebhook(subject: string, limit: number): Promise<void> {
    const decision = await limiter.check(subject, limit, MINUTE);
    if (!decision.limited) return;
    throw new HttpError(503, "Too many notifications at once; send it again", { code: "webhook_retry" }, { "retry-after": String(Math.max(1, decision.retryAfterSeconds)) });
  }

  /**
   * A store's notification: `POST /api/webhooks/payments/<webhookId>`. No key and no session: the webhook id finds the
   * owner and provider, and the provider checks the store's signature with that owner's secret before anything is
   * read. Each event then acts for the order's player as a server does (`actsFor`), on an order found by exact key.
   * A notification that does not check out acts on nothing. A failure of ours or the store's answers 5xx, so the store
   * sends it again; an event about something already done (a retry) changes nothing and is answered as received.
   */
  async function paymentWebhook(request: Request, webhookId: string, address: string): Promise<Response> {
    if (request.method !== "POST") throw methodNotAllowed("POST");
    requirePayments();
    const unknown = () => new HttpError(404, "Not found", { code: "not_found" });
    const known = knownWebhooks.has(webhookId);
    await spendWebhook(known ? `webhook:${webhookId}` : `webhook-lookup:${networkKey(address)}`, known ? limits.webhooksPerMinute : limits.unknownWebhooksPerMinute);
    if (!WEBHOOK_ID_RE.test(webhookId)) throw unknown();
    const found = await paymentSettings.findWebhook(webhookId);
    if (found && !known) {
      if (knownWebhooks.size >= MAX_KNOWN_WEBHOOKS) knownWebhooks.clear();
      knownWebhooks.add(webhookId);
      await spendWebhook(`webhook:${webhookId}`, limits.webhooksPerMinute);
    }
    const body = await readBody(request, MAX_WEBHOOK_BYTES);
    const provider = found ? paymentProviders.find((p) => p.id === found.provider) : undefined;
    const owner = found ? OWNER_RE.exec(found.ownerId) : null;
    const handle = provider?.webhook;
    if (!found || !provider || !owner || !handle) throw unknown();
    const project: ProjectContext = { projectId: owner[1], scope: owner[2], ownerId: found.ownerId };
    meteredProject.set(request, project.projectId);
    const setup = await paymentSetupOf(found.ownerId, provider);
    if (!setup) throw unknown();
    const ctx = providerContext(project.scope, provider, setup.record.webhookId, { ...setup.plain, ...setup.secrets });
    const result = await callStore(provider, () => handle(ctx, body, request.headers), project);
    if (!result.ok) {
      notePayments(project, provider, "notifications_refused");
      // Not from the store (or not for this project): acted on nothing. The reason is the provider's, not a secret.
      if (result.reply) return storeReply(result.reply);
      throw new HttpError(result.status >= 400 && result.status < 600 ? result.status : 400, "The notification did not check out; nothing was done", { code: "webhook_invalid" });
    }
    try {
      await actOnNotification(project, provider, result.events);
    } catch (err) {
      // One the store is asked to send again for now (a catalog changing under it) is no failure of ours.
      if (!(err instanceof HttpError) || (err.status >= 500 && err.extra.code !== "webhook_retry")) notePayments(project, provider, "notifications_failing");
      throw err;
    }
    return result.reply ? storeReply(result.reply) : json({ received: true });
  }

  /** What a notification that checked out says happened, done to its orders. */
  async function actOnNotification(project: ProjectContext, provider: PaymentProvider, events: readonly WebhookEvent[]): Promise<void> {
    const { ownerId } = project;
    const at = () => now().toISOString();
    for (const event of events) {
      const key: { id: string } | { provider: string; transactionId: string } =
        event.type === "refunded" ? { provider: provider.id, transactionId: event.transactionId } : { id: event.orderId };
      if ("id" in key ? !ORDER_ID_RE.test(key.id) : !TRANSACTION_ID_RE.test(key.transactionId)) continue;
      // A store may send the refund before the payment (Stripe does not promise an order). With no order paid with the
      // transaction yet, the refund is kept as the transaction's mark, so its payment heard later never grants.
      const order =
        "id" in key ? await inventory.findOrder(ownerId, key, at()) : await inventory.noteRefund(ownerId, key.provider, key.transactionId, at());
      // Not ours (another provider's order, or none): nothing to act on.
      if (!order || order.provider !== provider.id) continue;
      actsFor(project, order.playerId, "server");
      const subject = { project, playerId: order.playerId, entityId: PLAYER_ENTITY, actor: "server" as const };
      try {
        if (event.type === "paid") {
          // Recorded as paid when the inventory refuses the grant: the store has been heard, and stops sending it.
          const outcome = await completePurchase(subject, order, provider, event.payment);
          if (outcome.refused) console.warn(`[backend] a paid ${provider.id} order of ${ownerId} is kept as paid: ${String(outcome.refused.extra.code)}`);
        } else if (event.type === "refunded") await refundPurchase(subject, order.id);
        // Read failed only by its age, it is still pending as stored, and may hold its place in a product's limit until
        // this word (`heldProviders`): `updateOrder` changes it only while pending as stored.
        else if (order.state === "pending" || order.state === "failed") await inventory.updateOrder(ownerId, order.playerId, order.id, { state: "failed" }, { at: at() });
      } catch (err) {
        // A store sending it again would not change the answer of a refusal (4xx): received, nothing done. A failure of
        // ours or the store's (5xx) is answered as one, so the store sends it again; so is a refusal that holds only for
        // now (the catalog changing under it, the account being deleted), which a retry would get past.
        if (!(err instanceof HttpError) || err.status >= 500) throw err;
        if (RETRYABLE_WEBHOOK_CODES.has(String(err.extra.code))) {
          throw new HttpError(503, "The notification could not be acted on for now; send it again", { code: "webhook_retry" }, { "retry-after": "5" });
        }
        console.warn(`[backend] a ${provider.id} ${event.type} notification for an order of ${ownerId} was refused: ${String(err.extra.code)}`);
      }
    }
  }

  /** The answer a store expects to its notification: a status with no body (Xsolla's 204) is sent without one. */
  function storeReply(reply: { status: number; body?: unknown }): Response {
    if (reply.body === undefined || reply.status === 204 || reply.status === 205 || reply.status === 304) {
      return new Response(null, { status: reply.status });
    }
    return json(reply.body, reply.status);
  }

  /**
   * `GET /payments/done`: where a web checkout sends the player back to, from a store's page, with no credential. Static:
   * nothing of the request is shown, and it names nothing (no payment, product or service), since anyone can open it. Nor
   * does it say how it went: a player who cancelled comes here too.
   */
  function paymentDone(request: Request): Response {
    if (request.method !== "GET") throw methodNotAllowed("GET");
    const page =
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      "<title>Return to the game</title></head><body style=\"font-family: system-ui, sans-serif; text-align: center; padding: 4rem 1rem\">" +
      "<h1>Back to the game</h1><p>You can close this page and return to the game.</p></body></html>";
    return new Response(page, {
      headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" },
    });
  }

  /** One provider as the admin routes answer it: secrets only by name, never their values. */
  function providerAdminView(provider: PaymentProvider, setup: { record: PaymentSettingsRecord; plain: Record<string, string>; secrets: Record<string, string> } | null) {
    return {
      id: provider.id,
      title: provider.title,
      flow: provider.flow,
      platforms: provider.platforms,
      sandboxOnly: provider.sandboxOnly === true,
      // False: the operator does not let this store sell (`provider_closed` when switched on).
      available: maySell(provider),
      configured: setup !== null,
      enabled: setup?.record.enabled ?? false,
      settings: setup?.plain ?? {},
      secretsSet: Object.keys(setup?.secrets ?? {}).sort(),
      webhookUrl: webhookUrlOf(setup?.record ?? null),
      updatedAt: setup?.record.updatedAt ?? null,
    };
  }

  /** Reads `settings` of a PUT: declared fields only, each a string within its rules or null (remove). Never echoes a value. */
  function readProviderSettings(provider: PaymentProvider, raw: unknown): Map<string, string | null> {
    if (raw === undefined) return new Map();
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new HttpError(400, "settings must be an object of { name: value }", { code: "invalid_setting" });
    }
    const changes = new Map<string, string | null>();
    for (const [name, value] of Object.entries(raw)) {
      const field = provider.settings.find((f) => f.name === name);
      if (!field) {
        throw new HttpError(400, `${provider.title} has no such setting: its settings are ${provider.settings.map((f) => f.name).join(", ")}`, {
          code: "unknown_setting",
          ...(ECHO_FIELD_RE.test(name) ? { setting: name } : {}),
          allowed: provider.settings.map((f) => f.name),
        });
      }
      if (value === null) {
        changes.set(name, null);
        continue;
      }
      const max = field.maxLength ?? DEFAULT_SETTING_LENGTH;
      const control = field.multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
      const valid =
        typeof value === "string" &&
        value.length >= 1 &&
        value.length <= max &&
        !control.test(value) &&
        (field.pattern === undefined || new RegExp(`^(?:${field.pattern})$`).test(value));
      if (!valid) {
        throw new HttpError(400, `Setting "${name}" is not valid (${field.multiline ? "text" : "one line"} of 1-${max} characters): ${field.description}`, {
          code: "invalid_setting",
          setting: name,
          maxLength: max,
        });
      }
      changes.set(name, value as string);
    }
    return changes;
  }

  /** The Admin API's payment settings: `/api/admin/payments[/<provider>[/test]]`, admin key only. */
  async function paymentsAdmin(request: Request, rest: string[]): Promise<Response> {
    const project = await requireAdminKey(request);
    const key = requirePayments();
    const owner = project.ownerId;
    if (rest.length === 0) {
      if (request.method !== "GET") throw methodNotAllowed("GET");
      queryOf(request, []);
      const providers = [];
      for (const provider of paymentProviders) providers.push(providerAdminView(provider, await paymentSetupOf(owner, provider)));
      return json({ providers, publicUrl });
    }
    const provider = paymentProvider(rest[0]);
    if (rest.length === 2 && rest[1] === "test") {
      if (request.method !== "POST") throw methodNotAllowed("POST");
      await readNoFields(request);
      const setup = await paymentSetupOf(owner, provider);
      const test = provider.testSettings;
      if (!test) return json({ ok: true, message: `${provider.title} has no check of its own.` });
      const ctx = providerContext(project.scope, provider, setup?.record.webhookId ?? null, { ...setup?.plain, ...setup?.secrets });
      const outcome = await callStore(provider, () => test(ctx));
      return json({ ok: outcome.ok, message: outcome.message });
    }
    if (rest.length !== 1) throw new HttpError(404, "Not found");
    if (request.method === "GET") {
      queryOf(request, []);
      return json(providerAdminView(provider, await paymentSetupOf(owner, provider)));
    }
    if (request.method === "DELETE") {
      const force = queryOf(request, ["force"]).get("force");
      if (force !== null && force !== "true") throw new HttpError(400, 'force must be "true" or left out', { code: "invalid_parameter", parameter: "force" });
      await readNoFields(request);
      // Without the settings the store's word on a purchase begun is not heard: the player would pay and get nothing.
      if (force === null && (await inventory.ordersOf(owner, { at: now().toISOString(), provider: provider.id, state: "pending", limit: 1 })).length > 0) {
        throw new HttpError(409, `A purchase through ${provider.title} is still open, and its payment could not be granted without these settings; nothing was removed. Switch it off, wait a day and remove it then, or remove it now with ?force=true`, {
          code: "purchases_open",
          provider: provider.id,
        });
      }
      const deleted = await paymentSettings.delete(owner, provider.id);
      if (deleted) await recordChange(request, project, owner, { area: "payments", action: "deleted", key: provider.id });
      return json({ deleted, provider: providerAdminView(provider, null) });
    }
    if (request.method !== "PUT") throw methodNotAllowed("GET", "PUT", "DELETE");
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["enabled", "settings"]);
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be true or false", { code: "invalid_setting", setting: "enabled" });
    const changes = readProviderSettings(provider, body.settings);
    // A store's setup (Stripe: a new webhook endpoint, the older ones deleted) runs before the save. Two saves at once
    // can each run it, and the one whose save lands may hold an endpoint the other's setup deleted. So a save that loses
    // the race runs again on the settings as they now are, setup included: the setup that ran last is the one stored.
    for (let attempt = 0; attempt < PAYMENT_SAVE_ATTEMPTS; attempt++) {
      const current = await paymentSetupOf(owner, provider);
      const plain = { ...current?.plain };
      const secrets = { ...current?.secrets };
      for (const [name, value] of changes) {
        const side = provider.settings.find((f) => f.name === name)?.secret ? secrets : plain;
        if (value === null) delete side[name];
        else side[name] = value;
      }
      const enabled = (body.enabled as boolean | undefined) ?? current?.record.enabled ?? false;
      if (enabled && !maySell(provider) && !current?.record.enabled) throw providerClosed(provider);
      if (enabled) {
        const missing = provider.settings.filter((f) => f.required && (f.secret ? secrets : plain)[f.name] === undefined).map((f) => f.name);
        if (missing.length > 0) {
          throw new HttpError(400, `${provider.title} cannot be switched on without ${missing.join(", ")}`, { code: "settings_incomplete", missing });
        }
      }
      const webhookId = current?.record.webhookId ?? `wh_${randomBytes(16).toString("base64url")}`;
      const setup = provider.setup;
      let retire: (() => Promise<void>) | undefined;
      if (enabled && setup) {
        // Done for the studio (Stripe: its webhook endpoint), so nothing is set up in the store's own dashboard. It only
        // adds; what it replaces is retired once the save below committed, so a failed save leaves the old one working.
        const done = await callStore(provider, () => setup(providerContext(project.scope, provider, webhookId, { ...plain, ...secrets })));
        retire = done.retire;
        for (const [name, value] of Object.entries(done.settings)) {
          const field = provider.settings.find((f) => f.name === name);
          if (field && typeof value === "string") (field.secret ? secrets : plain)[name] = value;
        }
      }
      const saved = await paymentSettings.put(
        owner,
        { provider: provider.id, enabled, settings: plain, secrets: sealSecrets(key, owner, provider.id, secrets) },
        { webhookId, at: now().toISOString(), expected: current?.record.secrets ?? null }
      );
      if (!saved) continue;
      console.log(`[backend] admin: the ${provider.id} payment settings of ${owner} were replaced`);
      // Only while what this save stored is still what is stored: a save that landed since retires this one's instead.
      if (retire && (await paymentSetupOf(owner, provider))?.record.secrets === saved.secrets) {
        try {
          await callStore(provider, retire);
        } catch {
          // The new settings are stored and work; what was left is retired by the next save.
          console.error(`[backend] payment provider ${provider.id} could not remove what its setup replaced; the next save tries again`);
        }
      }
      await recordChange(request, project, owner, { area: "payments", action: current ? "replaced" : "created", key: provider.id });
      return json(providerAdminView(provider, { record: saved, plain, secrets }));
    }
    throw new HttpError(409, "The settings kept changing while this saved them; save them again", { code: "settings_changed" });
  }

  // ---------------------------------------------------------------------------
  // Cloud code: the function registry and its signing keys, set with the admin key.
  // ---------------------------------------------------------------------------

  const functionsKey = deps.functions?.key ?? null;
  /** What call grants are made and checked with; null without the sealing key, and then no grant is valid. */
  const functionGrantKey = functionsKey ? grantKey(functionsKey) : null;
  const functionSettings = deps.functions?.settings ?? createMemoryFunctionSettingsStore();
  // Without one, nothing is ever reached: a check of an endpoint fails as unreachable.
  const functionHttp: OutboundHttp =
    deps.functions?.http ??
    (async () => {
      throw new OutboundError("connect_failed");
    });
  /** Signing keys per scope: room to add a new one before the old one goes, and no more. */
  const MAX_SIGNING_KEYS = 5;
  /** A studio's secrets for its hosted code: how many per scope, how large each value, how each is named. */
  const MAX_FUNCTION_SECRETS = 20;
  const MAX_SECRET_BYTES = 4096;
  const SECRET_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
  /**
   * What looks like a key of this backend: a secret key, an admin key, a signing key's secret. None is kept for hosted
   * code: whoever may deploy would then hold it.
   */
  const BACKEND_KEY_RE = /(?:^|[^A-Za-z0-9])(?:sk|ak|fks)_[A-Za-z0-9_-]{8,}/;
  /** The function name of the backend's own check of an endpoint; no studio's function can have it (FUNCTION_NAME_RE). */
  const PING_FUNCTION = "_ping";
  const PING_TIMEOUT_MS = 5_000;
  const PING_MAX_BYTES = 4096;
  const ENDPOINT_CHECK_MESSAGES: Record<OutboundRefusal | "status" | "answer", string> = {
    invalid_url: "endpoint.url is not a URL",
    scheme: "the URL is not https",
    credentials: "the URL holds a user or password",
    port: "the URL's port is below 1025 and not 443",
    unresolvable: "its host name did not resolve in DNS",
    blocked_address: "its host name resolves to an address that is not public (private, loopback or reserved)",
    connect_failed: "it could not be reached, or its TLS certificate did not check out",
    timeout: `it did not answer within ${PING_TIMEOUT_MS / 1000} s`,
    too_large: `its answer was larger than ${PING_MAX_BYTES} bytes`,
    status: "it did not answer HTTP 200",
    answer: 'its answer was not {"pong": "<the callId it was sent>"}',
  };

  /** Functions need the sealing key (`PURR_BACKEND_SEALING_KEY`): without it every functions route is unavailable. */
  function requireFunctions(): Buffer {
    if (!functionsKey) {
      throw new HttpError(503, "Functions are not available on this deployment of the backend: its operator has not set them up", {
        code: "functions_unavailable",
      });
    }
    return functionsKey;
  }

  function signingKeysContext(ownerId: string): string {
    return `purr-backend-functions\n${ownerId}\nsigning-keys`;
  }

  function secretsContext(ownerId: string): string {
    return `purr-backend-functions\n${ownerId}\nsecrets`;
  }

  type FunctionSecret = { name: string; value: string; updatedAt: string };

  /** The scope's secrets, opened (sealed under the owner, so a row copied to another owner does not open); [] for none. */
  function secretsOf(ownerId: string, record: FunctionSettingsRecord | null): FunctionSecret[] {
    if (!record?.secrets) return [];
    try {
      const parsed: unknown = JSON.parse(openText(requireFunctions(), secretsContext(ownerId), record.secrets));
      if (!Array.isArray(parsed) || parsed.length > MAX_FUNCTION_SECRETS) throw new Error("not a list");
      return parsed.map((entry: unknown) => {
        const { name, value, updatedAt } = (entry ?? {}) as Record<string, unknown>;
        if (typeof name !== "string" || !SECRET_NAME_RE.test(name) || typeof value !== "string" || typeof updatedAt !== "string") {
          throw new Error("a sealed secret in an unknown form");
        }
        return { name, value, updatedAt };
      });
    } catch {
      // Never the error's text: it may hold anything about the sealed values.
      console.error(`[backend] the function secrets of ${ownerId} cannot be read on this deployment`);
      throw functionSettingsUnreadable();
    }
  }

  /**
   * `/api/admin/functions/secrets[/<name>]`: the studio's secrets for its hosted code.
   * The admin key only (never a GitHub deploy). Write-only: names and dates are listed, a value is never answered,
   * logged or recorded; it reaches only the scope's hosted calls, opened for each call. Replacing one or removing it
   * takes effect on the next call.
   */
  async function functionSecretsAdmin(request: Request, project: ProjectContext, rest: string[]): Promise<Response> {
    const owner = project.ownerId;
    const key = requireFunctions();
    const listed = (secrets: FunctionSecret[]) => secrets.map((s) => ({ name: s.name, updatedAt: s.updatedAt }));
    if (rest.length === 0) {
      if (request.method !== "GET") throw methodNotAllowed("GET");
      queryOf(request, []);
      const setup = await functionSetupOf(owner);
      return json({ secrets: listed(secretsOf(owner, setup.record)), limit: MAX_FUNCTION_SECRETS });
    }
    const name = rest[0];
    if (!SECRET_NAME_RE.test(name)) {
      throw new HttpError(400, "A secret's name is 1-64 letters, digits and _, starting with a letter", { code: "invalid_secret", field: "name" });
    }
    let value: string | null = null;
    if (request.method === "PUT") {
      const body = await readJsonObject(request, limits.maxJsonBodyBytes);
      onlyFields(body, ["value"]);
      if (typeof body.value !== "string" || body.value.length === 0 || Buffer.byteLength(body.value, "utf8") > MAX_SECRET_BYTES) {
        throw new HttpError(400, `A secret's value is a string of 1 to ${MAX_SECRET_BYTES} bytes`, { code: "invalid_secret", field: "value" });
      }
      value = body.value;
    } else if (request.method === "DELETE") {
      await readNoFields(request);
    } else {
      throw methodNotAllowed("PUT", "DELETE");
    }
    const setup = await functionSetupOf(owner);
    const secrets = secretsOf(owner, setup.record);
    const found = secrets.find((s) => s.name === name);
    if (value === null && !found) throw new HttpError(404, "No such secret in this scope", { code: "not_found" });
    if (value !== null) {
      // No key of this backend is kept for hosted code: whoever may deploy would hold it.
      const signing = setup.keys.map((k) => k.secret);
      if (BACKEND_KEY_RE.test(value) || signing.some((s) => value!.includes(s))) {
        throw new HttpError(400, "A secret may not hold a key of this backend (sk_, ak_ or a signing key): hosted code acts only with the call grant (fg_...) each call gets", {
          code: "secret_is_a_key",
        });
      }
      if (!found && secrets.length >= MAX_FUNCTION_SECRETS) {
        throw new HttpError(409, `A scope holds at most ${MAX_FUNCTION_SECRETS} secrets: remove one first`, { code: "too_many_secrets", limit: MAX_FUNCTION_SECRETS });
      }
    }
    const updatedAt = now().toISOString();
    const next =
      value === null
        ? secrets.filter((s) => s.name !== name)
        : [...secrets.filter((s) => s.name !== name), { name, value, updatedAt }].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const saved = await functionSettings.put(
      owner,
      settingsWith(owner, setup.record, { secrets: next.length === 0 ? null : sealText(key, secretsContext(owner), JSON.stringify(next)) }),
      { at: updatedAt, expected: setup.record?.revision ?? null }
    );
    if (!saved) throw new HttpError(409, "The function settings changed while this saved them; nothing was changed: send it again", { code: "settings_changed" });
    console.log(`[backend] admin: a function secret of ${owner} was ${value === null ? "removed" : found ? "replaced" : "set"}`);
    // The name only: a value is never recorded.
    await recordChange(request, project, owner, { area: "functions", action: value === null ? "deleted" : found ? "replaced" : "created", key: `secrets/${name}` });
    return value === null ? json({ deleted: true, secrets: listed(next) }) : json({ name, updatedAt });
  }

  function signingKeysOf(text: string): SigningKey[] {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error("sealed signing keys are not a list");
    return parsed.map((entry: unknown) => {
      const { id, secret, createdAt } = (entry ?? {}) as Record<string, unknown>;
      if (typeof id !== "string" || !SIGNING_KEY_ID_RE.test(id) || typeof secret !== "string" || typeof createdAt !== "string") {
        throw new Error("a sealed signing key in an unknown form");
      }
      return { id, secret, createdAt };
    });
  }

  /** The owner's stored registry, signing keys and deploy trust, opened; a row that will not open or read is ours: 503. */
  async function functionSetupOf(ownerId: string): Promise<{
    record: FunctionSettingsRecord | null;
    registry: FunctionRegistry | null;
    keys: SigningKey[];
    trust: DeployTrust | null;
    hosted: HostedVersions | null;
    hosting: HostingSetting | null;
    /** Hosting off while a hosted version still serves: the place under the website's limits it keeps. */
    keptPlace: { reservation: string | null } | null;
  }> {
    const key = requireFunctions();
    const record = await functionSettings.get(ownerId);
    if (!record) return { record: null, registry: null, keys: [], trust: null, hosted: null, hosting: null, keptPlace: null };
    try {
      const keys = signingKeysOf(openText(key, signingKeysContext(ownerId), record.signingKeys));
      // The kept versions are this owner's only (their function's name is checked against it).
      const hosted = record.hostedVersions === null ? null : readHostedVersions(record.hostedVersions, ownerId);
      // Hosting on names one of the scope's own signing keys.
      const stored: HostingRecord = record.hosting === null ? { setting: null, kept: null } : readHostingRecord(record.hosting);
      const hosting = stored.setting;
      if (hosting && !keys.some((k) => k.id === hosting.signingKeyId)) throw new Error("a hosting setting of no signing key");
      let registry: FunctionRegistry | null = null;
      if (record.registry !== null) {
        const checked = validateFunctions(JSON.parse(record.registry), {
          localEndpoints: deps.functions?.localEndpoints === true,
          hosted: { ownerId },
        });
        if (!checked.ok) throw new Error("a stored registry that no longer validates");
        registry = checked.registry;
        // A hosted registry names a kept version, with that version's functions: never code it does not describe.
        const endpoint = registry.endpoint;
        if ("kind" in endpoint) {
          const kept = hosted?.versions.find((v) => v.version === endpoint.version);
          if (!kept || JSON.stringify(kept.functions) !== JSON.stringify(registry.functions)) throw new Error("a hosted registry of no kept version");
        }
      }
      let trust: DeployTrust | null = null;
      if (record.deployTrust !== null) {
        const checked = validateDeployTrust(JSON.parse(record.deployTrust));
        if (!checked.ok) throw new Error("a stored deploy trust that no longer validates");
        trust = checked.trust;
      }
      return { record, registry, keys, trust, hosted, hosting, keptPlace: stored.kept };
    } catch {
      // Never the error's text: it may hold anything about the sealed value.
      console.error(`[backend] the function settings of ${ownerId} cannot be read on this deployment`);
      throw functionSettingsUnreadable();
    }
  }

  /**
   * The settings row a write saves: `change` over what is stored (or nothing, for a new row). Every write of the row goes
   * through here, so one that changes one part never drops another (the secrets, the kept versions).
   */
  function settingsWith(
    ownerId: string,
    record: FunctionSettingsRecord | null,
    change: Partial<Omit<FunctionSettingsRecord, "revision" | "updatedAt">>
  ): Omit<FunctionSettingsRecord, "revision" | "updatedAt"> {
    return {
      registry: record?.registry ?? null,
      signingKeys: record?.signingKeys ?? sealText(requireFunctions(), signingKeysContext(ownerId), "[]"),
      deployTrust: record?.deployTrust ?? null,
      hostedVersions: record?.hostedVersions ?? null,
      secrets: record?.secrets ?? null,
      hosting: record?.hosting ?? null,
      ...change,
    };
  }

  /** What the Admin API answers: the registry, and each signing key by id and date only, never its secret. */
  function functionsAdminView(registry: FunctionRegistry | null, keys: SigningKey[]) {
    return {
      registry,
      signingKeys: keys.map((k) => ({ id: k.id, createdAt: k.createdAt, inUse: registry?.endpoint.signingKeyId === k.id })),
      schema: "/api/schema/functions",
    };
  }

  /** The registry sent to an admin route, checked against the schema, or refused naming every problem. */
  async function readFunctions(request: Request): Promise<FunctionRegistry> {
    const checked = validateFunctions(await readJsonObject(request, limits.maxJsonBodyBytes), {
      localEndpoints: deps.functions?.localEndpoints === true,
    });
    if (checked.ok) return checked.registry;
    throw invalidFunctions(checked.problems);
  }

  function invalidFunctions(problems: { path: string; message: string }[]): HttpError {
    const [first] = problems;
    const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
    return new HttpError(400, `The functions are not valid: ${first.path || "/"}: ${first.message}${more}`, {
      code: "invalid_functions",
      problems,
      schema: "/api/schema/functions",
    });
  }

  /**
   * Sends the endpoint a signed ping and requires `{"pong": <callId>}` back: a wrong URL, an endpoint that is down or
   * one without the signing secret fails the deploy here, before any player's call does. The refusal names why
   * (the studio's own URL), never anything the endpoint answered.
   */
  async function checkEndpoint(project: ProjectContext, registry: FunctionRegistry, key: SigningKey): Promise<void> {
    const callId = `call_${randomBytes(16).toString("base64url")}`;
    const body = JSON.stringify({ function: PING_FUNCTION, callId, projectId: project.projectId, scope: project.scope });
    const refuse = (reason: keyof typeof ENDPOINT_CHECK_MESSAGES, extra: Record<string, unknown> = {}) =>
      new HttpError(400, `The endpoint did not pass the backend's signed test call (function "${PING_FUNCTION}"): ${ENDPOINT_CHECK_MESSAGES[reason]}; nothing was changed`, {
        code: "endpoint_check_failed",
        reason,
        ...extra,
      });
    // Only a studio's endpoint is pinged this way: a hosted registry is never sent to the Admin API.
    const url = endpointUrl(registry.endpoint);
    if (url === null) throw new Error("checkEndpoint is for URL endpoints");
    let answer;
    try {
      answer = await functionHttp({
        method: "POST",
        url,
        headers: { "content-type": "application/json", [SIGNATURE_HEADER]: signatureHeader(key, Math.floor(now().getTime() / 1000), body) },
        body,
        timeoutMs: PING_TIMEOUT_MS,
        maxBytes: PING_MAX_BYTES,
      });
    } catch (err) {
      throw refuse(err instanceof OutboundError ? err.reason : "connect_failed");
    }
    if (answer.status !== 200) throw refuse("status", { status: answer.status });
    let pong: unknown;
    try {
      pong = (JSON.parse(answer.body.toString("utf8")) as Record<string, unknown> | null)?.pong;
    } catch {
      pong = undefined;
    }
    if (pong !== callId) throw refuse("answer");
  }

  /**
   * A studio's GitHub workflow deploying its functions (`X-Purr-Deploy: github`): GitHub's OIDC token for the job in
   * Authorization, the project in `X-Purr-Project`, the scope in `X-Purr-Scope`. The token must be GitHub's, for our
   * audience and current (`deployTokens`), and its repository id, name and ref (and environment) exactly one the scope
   * trusts, which only the admin key sets. Nothing here asks the identity service: the trust, set by the project's own
   * admin, is what ties the repository to the project. Recorded in the history as the repository and ref.
   */
  async function requireDeployToken(request: Request): Promise<ProjectContext> {
    if (request.headers.get("x-purr-deploy") !== "github") {
      throw new HttpError(400, "X-Purr-Deploy must be \"github\"", { code: "invalid_deploy" });
    }
    const projectId = request.headers.get("x-purr-project") ?? "";
    if (!/^[A-Za-z0-9-]{1,64}$/.test(projectId)) {
      throw new HttpError(400, "A deploy names its project in the X-Purr-Project header: the project id, 1-64 letters, digits or -", { code: "invalid_project" });
    }
    const scope = normalizeScope(request.headers.get("x-purr-scope"));
    if (!scope) throw new HttpError(400, INVALID_SCOPE_MESSAGE, { code: "invalid_scope" });
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
    const verifier = deps.functions?.deployTokens;
    if (!verifier) {
      throw new HttpError(503, "Deploys from GitHub are not available on this deployment of the backend: its operator has not set them up", {
        code: "deploy_unavailable",
      });
    }
    const project: ProjectContext = { projectId, scope, ownerId: scopedOwnerId(projectId, scope), publisherId: null };
    const claims = token ? await verifier.verify(token) : null;
    if (!claims) {
      throw new HttpError(
        401,
        "The deploy token is not a current GitHub Actions OIDC token with this backend's address as its audience (the job needs id-token: write)",
        { code: "deploy_token_invalid" }
      );
    }
    const { trust } = await functionSetupOf(project.ownerId);
    if (!trustedEntry(trust, claims)) {
      // The same answer whether the project exists, trusts nothing, or trusts another repository.
      throw new HttpError(
        403,
        "This repository, ref and environment may not deploy this project's functions in this scope: the admin key trusts them with PUT /api/admin/functions/github",
        { code: "deploy_not_trusted" }
      );
    }
    // Spent only once the token is a trusted workflow's, so no stranger can use up the project's deploys (as
    // `requireAdminKey`). Until then the request is bounded by its network's budget, like every request.
    await spend(`deploy:${project.ownerId}`, limits.adminPerMinute);
    await requireDeployStanding(request, projectId);
    actors.set(request, { kind: "github_actions", label: `${claims.repository}@${claims.ref}` });
    meteredProject.set(request, projectId);
    deploys.add(request);
    return project;
  }
  /** Requests made with a GitHub deploy token: they may not change the functions' endpoint. */
  const deploys = new WeakSet<Request>();

  /**
   * A deploy token holds no key the website resolves, so nothing `resolve` enforces reaches it: the website is asked
   * here, fresh, for the project the deploy names. A deleted project takes no deploy and shows
   * nothing; one the backend does not serve (off the allowlist, never enabled, switched off: `backendServes` false) takes
   * nothing either; a lapsed one is read-only (`whileLapsed`: a GET reads); a suspended one's hosting builds, publishes and
   * pings nothing (its reads go on). No answer (a website of before `backendServes` included) is no deploy (503), never
   * "live". Without website identity (no
   * `functionAllowance`: a local run) there is no lapse, deletion or suspension to ask about.
   */
  async function requireDeployStanding(request: Request, projectId: string): Promise<void> {
    const allowance = deps.functionAllowance;
    if (!allowance) return;
    const standing = allowance.standing ? await allowance.standing(projectId).catch(() => null) : null;
    if (!standing) {
      throw new HttpError(
        503,
        "Nothing was deployed: the PurrNet website could not be asked whether this project may deploy now (it may be " +
          `deleted, its backend service lapsed or its hosting suspended). Send it again in a moment; if it keeps failing, ${supportLine(support)}`,
        { code: "deploy_check_unavailable" },
        { "retry-after": "30" }
      );
    }
    if (standing.deleted) {
      throw new HttpError(
        403,
        "Nothing was deployed: this project was deleted on PurrNet, so it takes no deploys. A deleted project is purged 30 days " +
          `after its deletion: to keep it, ${supportLine(support)} before then and ask for it to be restored`,
        { code: "project_deleted" }
      );
    }
    // Off the allowlist, never enabled or switched off: `resolve` refuses every key of such a project, reads included.
    if (!standing.serves) {
      throw new HttpError(
        403,
        "Nothing was deployed: PurrNet Backend is not enabled for this project. Its owner enables it on the project's " +
          "Services page on the PurrNet website",
        { code: "backend_not_enabled" }
      );
    }
    const reads = request.method === "GET" || request.method === "HEAD";
    if (standing.lapsed) {
      lapsedRequests.add(request);
      if (!reads) throw backendServiceLapsed();
    }
    if (standing.suspended && !reads) {
      throw new HttpError(
        403,
        "Nothing was deployed: PurrNet hosting is suspended for this project or its owner's account, so it takes no deploys. " +
          `${capitalized(supportLine(support))} to have it looked at and lifted`,
        { code: "hosting_suspended" }
      );
    }
  }

  /** Where an endpoint sends calls, for comparing two: its URL, or that it is hosted (whatever its version). */
  function endpointWhere(endpoint: FunctionEndpoint): string {
    return endpointUrl(endpoint) ?? "hosted";
  }

  /**
   * The Admin API's functions: `/api/admin/functions` (GET, PUT, DELETE), `/api/admin/functions/signing-keys[/<id>]`
   * (POST, DELETE) and `/api/admin/functions/github` (GET, PUT, DELETE: the deploy trust). The admin key for all; a
   * trusted GitHub deploy for GET and PUT `/api/admin/functions` only.
   */
  // ---- Scheduled functions (src/functions/schedules.ts) ----
  //
  // The admin key sets a scope's schedules; the backend itself runs them (`runDueSchedules`, called on a timer by
  // main.ts). A run is the scope's own server calling one of its functions, for no player: the same signed call,
  // allowance and counting as `POST /api/server/functions/<name>`, through `invokeFunction`.

  const scheduleStore = deps.functions?.schedules ?? createMemoryScheduleStore();
  /** How long a claimed run is held before another instance may take it: longer than any function may take. */
  const SCHEDULE_LEASE_MS = 2 * MINUTE;

  function invalidSchedules(problems: { path: string; message: string }[]): HttpError {
    const [first] = problems;
    const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
    return new HttpError(400, `The schedules are not valid: ${first.path || "/"}: ${first.message}${more}`, {
      code: "invalid_schedules",
      problems,
      schema: "/api/schema/functions/schedules",
    });
  }

  function storedSchedules(text: string | undefined): ScheduleSet {
    if (!text) return { version: 1, schedules: [] };
    // Checked against now: a one-time run within a year when saved is still within a year.
    const checked = validateSchedules(JSON.parse(text), now());
    // Saved after validation; one that no longer reads runs nothing rather than something unchecked.
    return checked.ok ? checked.schedules : { version: 1, schedules: [] };
  }

  function schedulesView(set: ScheduleSet, states: ScheduleState[], revision: number | null) {
    const byName = new Map(states.map((s) => [s.name, s]));
    return {
      version: 1,
      revision,
      schedules: set.schedules.map((s) => {
        const state = byName.get(s.name);
        return { ...s, nextRunAt: state?.nextRunAt ?? null, failures: state?.failures ?? 0, pausedAt: state?.pausedAt ?? null };
      }),
    };
  }

  /**
   * `/api/admin/functions/schedules`: GET the schedules with each one's next run; PUT replaces them all (each schedule
   * must name a function of the scope that servers may call); DELETE removes them. `/<name>/run` (POST) runs one now;
   * `/<name>/runs` (GET) is its recent runs.
   */
  async function schedulesAdmin(request: Request, project: ProjectContext, rest: string[]): Promise<Response> {
    const owner = project.ownerId;
    const at = now();
    const stored = await scheduleStore.get(owner);
    const set = storedSchedules(stored?.record.schedules);

    if (rest.length === 0) {
      if (request.method === "GET") {
        queryOf(request, []);
        return json(schedulesView(set, stored?.states ?? [], stored?.record.revision ?? null));
      }
      if (request.method === "PUT" || request.method === "DELETE") {
        let next: ScheduleSet = { version: 1, schedules: [] };
        if (request.method === "PUT") {
          const checked = validateSchedules(await readJsonObject(request, limits.maxJsonBodyBytes), at);
          if (!checked.ok) throw invalidSchedules(checked.problems);
          next = checked.schedules;
          // Each must call a function that is there for a server: a run is the scope's server calling.
          const { registry } = await functionSetupOf(owner);
          const problems: { path: string; message: string }[] = [];
          next.schedules.forEach((s, i) => {
            const fn = registry?.functions.find((f) => f.name === s.function);
            const callers = fn ? callersOf(fn) : null;
            if (!fn) problems.push({ path: `/schedules/${i}/function`, message: `"${s.function}" is not a function of this scope` });
            else if (callers !== "servers" && callers !== "any") {
              problems.push({ path: `/schedules/${i}/function`, message: `"${s.function}" is for players only: a scheduled run is the server calling (callers servers or any)` });
            } else if (Buffer.byteLength(JSON.stringify(s.args)) > fn.argsMaxBytes) {
              problems.push({ path: `/schedules/${i}/args`, message: `are larger than "${s.function}" takes (${fn.argsMaxBytes} bytes)` });
            }
          });
          if (problems.length > 0) throw invalidSchedules(problems);
        } else {
          await readNoFields(request);
          if (!stored || !(await scheduleStore.delete(owner))) return json({ deleted: false, ...schedulesView({ version: 1, schedules: [] }, [], null) });
          console.log(`[backend] admin: the schedules of ${owner} were removed`);
          await recordChange(request, project, owner, { area: "functions", action: "deleted", key: "schedules" });
          return json({ deleted: true, ...schedulesView({ version: 1, schedules: [] }, [], null) });
        }
        // A schedule whose timing did not change keeps its next run; any other starts from now.
        const previous = new Map(set.schedules.map((s) => [s.name, s]));
        const oldStates = new Map((stored?.states ?? []).map((s) => [s.name, s]));
        const states = next.schedules.map((s) => {
          const before = previous.get(s.name);
          const kept = before && timingOf(before) === timingOf(s) ? oldStates.get(s.name)?.nextRunAt : undefined;
          return { name: s.name, nextRunAt: kept ?? nextRunAfter(s, at)?.toISOString() ?? null };
        });
        const saved = await scheduleStore.put(
          owner,
          { schedules: JSON.stringify(next), projectId: project.projectId, scope: project.scope, states },
          { at: at.toISOString(), expected: stored?.record.revision ?? null }
        );
        if (!saved) throw new HttpError(409, "The schedules changed while this saved them; nothing was changed: send it again", { code: "settings_changed" });
        console.log(`[backend] admin: the schedules of ${owner} were replaced`);
        await recordChange(request, project, owner, { area: "functions", action: stored ? "replaced" : "created", key: "schedules" });
        return json(schedulesView(next, states.map((s) => ({ ...s, failures: 0, pausedAt: null })), saved.revision));
      }
      throw methodNotAllowed("GET", "PUT", "DELETE");
    }

    const name = rest[0];
    const schedule = SCHEDULE_NAME_RE.test(name) ? set.schedules.find((s) => s.name === name) : undefined;
    if (rest.length !== 2 || (rest[1] !== "run" && rest[1] !== "runs")) throw new HttpError(404, "Not found");
    if (!schedule) throw new HttpError(404, "No such schedule in this scope", { code: "not_found" });

    if (rest[1] === "runs") {
      if (request.method !== "GET") throw methodNotAllowed("GET");
      queryOf(request, []);
      return json({ runs: await scheduleStore.runs(owner, name, MAX_SCHEDULE_RUNS) });
    }
    if (request.method !== "POST") throw methodNotAllowed("POST");
    await readNoFields(request);
    await spend(`schedule-run-now:${owner}`, limits.functionChecksPerMinute);
    const run = await runSchedule(project, schedule, "manual");
    console.log(`[backend] admin: schedule ${name} of ${owner} was run by hand: ${run.outcome}`);
    return json({ run });
  }

  /**
   * One run of `schedule` for `project`, recorded in its history. Never throws: what went wrong is the run's outcome
   * (a code, never anything the endpoint said). `function_error` is the studio's own refusal, not a failure.
   */
  async function runSchedule(project: ProjectContext, schedule: ScheduleDefinition, trigger: "schedule" | "manual"): Promise<ScheduleRun> {
    const started = now();
    let outcome = "ok";
    let functionError: string | null = null;
    try {
      const key = requireFunctions();
      const { registry, keys, record, hosted } = await functionSetupOf(project.ownerId);
      const fn = registry?.functions.find((f) => f.name === schedule.function);
      const callers = fn ? callersOf(fn) : null;
      const signing = registry ? keys.find((k) => k.id === registry.endpoint.signingKeyId) : undefined;
      const argsBytes = Buffer.byteLength(JSON.stringify(schedule.args));
      if (!registry || !fn || (callers !== "servers" && callers !== "any")) outcome = "function_not_found";
      else if (!signing) outcome = "function_settings_unreadable";
      else if (argsBytes > fn.argsMaxBytes) outcome = "function_args_too_large";
      else {
        const answer = await invokeFunction({
          project, registry, record, hosted, signing, fn, key, caller: "server", playerId: null, args: schedule.args, argsBytes, schedule: schedule.name,
          // The runner's own runs wait for the scope's hosted place; one run by hand answers at once.
          queued: trigger === "schedule",
        });
        if (answer.kind === "error") {
          outcome = "function_error";
          functionError = answer.error;
        }
      }
    } catch (err) {
      outcome = err instanceof HttpError && typeof err.extra.code === "string" ? err.extra.code : "internal_error";
      if (!(err instanceof HttpError)) console.error(`[backend] schedule ${schedule.name} of ${project.ownerId} failed:`, err instanceof Error ? err.name : "error");
    }
    const run: ScheduleRun = { name: schedule.name, at: started.toISOString(), trigger, outcome, functionError, durationMs: now().getTime() - started.getTime() };
    try {
      await scheduleStore.addRun(project.ownerId, run);
    } catch (err) {
      console.error("[backend] a schedule run could not be recorded:", err instanceof Error ? err.name : "error");
    }
    return run;
  }

  /**
   * Runs every schedule that is due (of every project): claims them under a lease so two instances never run one
   * twice, runs each, and sets its next run from now (a missed run runs once, never a burst). A schedule whose runs
   * failed `PAUSE_AFTER_FAILURES` times in a row is paused. Returns how many ran.
   */
  async function runDueSchedules(): Promise<number> {
    if (!deps.functions?.key) return 0;
    const at = now();
    const claims = await scheduleStore.claimDue(at.toISOString(), new Date(at.getTime() + SCHEDULE_LEASE_MS).toISOString(), 20);
    await Promise.all(
      claims.map(async (claim) => {
        // The run acts for the project and scope it was saved for, and only for the owner id they make.
        const project: ProjectContext = { projectId: claim.projectId, scope: claim.scope, ownerId: claim.ownerId };
        const stored = claim.ownerId === scopedOwnerId(claim.projectId, claim.scope) ? await scheduleStore.get(claim.ownerId) : null;
        const schedule = stored ? storedSchedules(stored.record.schedules).schedules.find((s) => s.name === claim.name) : undefined;
        if (!schedule) {
          await scheduleStore.finish(claim, { nextRunAt: null, failures: claim.failures, pausedAt: null });
          return;
        }
        const run = await runSchedule(project, schedule, "schedule");
        const failed = run.outcome !== "ok" && run.outcome !== "function_error";
        // A run refused before the function ran (`NOT_RUN_OUTCOMES`) tried nothing of the schedule's: the count stays.
        const failures = NOT_RUN_OUTCOMES.has(run.outcome) ? claim.failures : failed ? claim.failures + 1 : 0;
        const pause = failures >= PAUSE_AFTER_FAILURES;
        if (pause) console.warn(`[backend] schedule ${schedule.name} of ${claim.ownerId} paused after ${failures} failed runs`);
        await scheduleStore.finish(claim, {
          nextRunAt: nextRunAfter(schedule, now())?.toISOString() ?? null,
          failures,
          pausedAt: pause ? now().toISOString() : null,
        });
      })
    );
    return claims.length;
  }

  // ---- Events and rules (src/events/) ----
  //
  // The backend raises an event after a change it stored; a scope's rules decide which of its functions to call about it.
  // An event no enabled rule wants is dropped where it is raised, before anything is written. One that is wanted is queued
  // per rule (`EventStore`), as a write for its player (fenced, noted, removed with them), and a worker in every instance
  // delivers it: the function is called as the scope's server, for the event's player, with a grant marked as a rule's so
  // that what it writes sets off no rules.

  const eventStore = deps.functions?.events ?? createMemoryEventStore();
  /** How long an instance may use rules it read: a change made on another instance takes this long to arrive. */
  const RULES_CACHE_MS = 10_000;
  const MAX_RULES_CACHED = 10_000;
  const DELIVERY_LEASE_MS = 2 * MINUTE;
  /** When a delivery that could not be made is tried again, after each try; past the last, it is given up. */
  const DELIVERY_RETRY_MINUTES = [1, 5, 30, 120];
  /**
   * Refusals before the function ran (the platform's capacity, a function being woken or paused, the scope's calls at
   * once, a version left alone, hosting's own store): nothing of the rule's was tried, so they are tried again and,
   * when the tries run out, never counted toward the rule's pause.
   */
  // `hosting_compute_exceeded` too: nothing ran, and the stop ends by itself when the month turns, so a schedule or rule
  // never needs saving again to recover from it.
  const NOT_RUN_OUTCOMES = new Set([
    "hosting_busy",
    "function_waking",
    "functions_paused",
    "function_busy",
    "function_project_busy",
    "function_backing_off",
    "hosting_unavailable",
    "hosting_allowance_unavailable",
    "hosting_compute_exceeded",
    // A suspension of hosting: lifted, its schedules and rules go on as they were.
    "hosting_suspended",
    // A deleted project's: restored within its 30 days, its schedules and rules go on as they were.
    "project_deleted",
    // A lapsed backend service's: renewed, its schedules and rules go on as they were.
    "backend_service_lapsed",
    // A project taken off the website's gate: enabled again, its schedules and rules go on as they were.
    "backend_not_enabled",
    // No answer from the website on a lapse or deletion: the run waits for one.
    "function_allowance_unavailable",
  ]);
  /** Outcomes worth another try: the call could not be made or answered. Anything else is final. */
  const RETRIED_OUTCOMES = new Set(["function_failed", "function_timeout", "internal_error", ...NOT_RUN_OUTCOMES]);
  const ruleCache = new Map<string, { readAt: number; value: { set: RuleSet; paused: Set<string> } }>();
  const analyticsCache = new Map<string, { readAt: number; value: AnalyticsSettings }>();
  /** Reads of the two caches in flight, per owner: concurrent requests share one store read (`cachedRead`). */
  const pendingReads = new Map<object, Map<string, Promise<unknown>>>();
  /** How long a failed settings read is answered with "none" before the store is asked again. */
  const READ_FAILURE_MS = 5_000;
  /**
   * Who was already seen active today on this instance (`notePlayerActive`): most signed-in requests are answered
   * here, without the rate limiter. Bounded; when full it starts over, and the limiter still decides.
   */
  const MAX_ACTIVE_SEEN = 100_000;
  let activeSeen = { day: "", keys: new Set<string>() };

  function invalidRules(problems: { path: string; message: string }[]): HttpError {
    const [first] = problems;
    const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
    return new HttpError(400, `The rules are not valid: ${first.path || "/"}: ${first.message}${more}`, {
      code: "invalid_rules",
      problems,
      schema: "/api/schema/events/rules",
    });
  }

  function storedRules(text: string | undefined): RuleSet {
    if (!text) return { version: 1, rules: [] };
    // Stored only after validation; a set that no longer validates (a catalog change) calls nothing rather than guess.
    const checked = validateRules(JSON.parse(text));
    return checked.ok ? checked.rules : { version: 1, rules: [] };
  }

  /**
   * A per-owner read cached for `RULES_CACHE_MS`, read once at a time per owner (concurrent callers share the read), and
   * when the store cannot answer, `fallback` cached for `READ_FAILURE_MS`: every signed-in request asks (player.active),
   * so a failing or slow store must cost one read every few seconds, not one per request.
   */
  function cachedRead<T>(cache: Map<string, { readAt: number; value: T }>, ownerId: string, read: () => Promise<T>, fallback: T): Promise<T> {
    const at = now().getTime();
    const cached = cache.get(ownerId);
    if (cached && at - cached.readAt < RULES_CACHE_MS) return Promise.resolve(cached.value);
    const pending = pendingReads.get(cache)?.get(ownerId) as Promise<T> | undefined;
    if (pending) return pending;
    const keep = (value: T, readAt: number) => {
      if (cache.size >= MAX_RULES_CACHED) cache.delete(cache.keys().next().value as string);
      cache.set(ownerId, { readAt, value });
      return value;
    };
    const reading = read()
      .then((value) => keep(value, at))
      .catch(() => {
        console.error(`[backend] events: the settings of ${ownerId} could not be read; none are used for a few seconds`);
        return keep(fallback, at - RULES_CACHE_MS + READ_FAILURE_MS);
      })
      .finally(() => pendingReads.get(cache)?.delete(ownerId));
    if (!pendingReads.has(cache)) pendingReads.set(cache, new Map());
    pendingReads.get(cache)!.set(ownerId, reading);
    return reading;
  }

  /** The scope's rules and which are paused (`cachedRead`). A store that cannot be read means no rules. */
  function rulesOf(ownerId: string): Promise<{ set: RuleSet; paused: Set<string> }> {
    return cachedRead(
      ruleCache,
      ownerId,
      async () => {
        const stored = await eventStore.getRules(ownerId);
        return {
          set: storedRules(stored?.record.rules),
          paused: new Set((stored?.states ?? []).filter((s) => s.pausedAt !== null).map((s) => s.name)),
        };
      },
      { set: { version: 1, rules: [] }, paused: new Set<string>() }
    );
  }

  /** The scope's analytics settings (`cachedRead`). A store that cannot be read means nothing is sent. */
  function analyticsOf(ownerId: string): Promise<AnalyticsSettings> {
    if (!deps.analytics) return Promise.resolve(EMPTY_ANALYTICS);
    return cachedRead(analyticsCache, ownerId, async () => storedAnalytics((await eventStore.getAnalytics(ownerId))?.settings), EMPTY_ANALYTICS);
  }

  function storedAnalytics(text: string | undefined): AnalyticsSettings {
    if (!text) return EMPTY_ANALYTICS;
    // Stored only after validation; settings that no longer validate (a catalog change) send nothing rather than guess.
    const checked = validateAnalytics(JSON.parse(text));
    return checked.ok ? checked.settings : EMPTY_ANALYTICS;
  }

  /**
   * Whether any enabled rule of the scope waits for `type`, or its analytics sends it: decides whether a source does the
   * extra work an event needs. What a rule's own function writes sets off no rules, but is still sent to analytics.
   */
  async function wantsEvent(ownerId: string, type: string): Promise<boolean> {
    try {
      if (tracksType(await analyticsOf(ownerId), type)) return true;
      if (viaRuleGrant.has(traces.getStore()?.request as Request)) return false;
      const { set, paused } = await rulesOf(ownerId);
      return set.rules.some((r) => r.enabled && r.event === type && !paused.has(r.name));
    } catch {
      return false;
    }
  }

  /**
   * `player.active`: the first signed-in request of the player's day (UTC) to this scope, when a rule or analytics wants
   * it. The rate limiter remembers who was seen today (shared when it is Valkey). Never fails the request.
   */
  async function notePlayerActive(project: ProjectContext, playerId: string): Promise<void> {
    try {
      if (!(await wantsEvent(project.ownerId, "player.active"))) return;
      const day = now().toISOString().slice(0, 10);
      const key = `active:${project.ownerId}:${day}:${playerId}`;
      if (activeSeen.day !== day || activeSeen.keys.size >= MAX_ACTIVE_SEEN) activeSeen = { day, keys: new Set() };
      if (activeSeen.keys.has(key)) return;
      activeSeen.keys.add(key);
      // The limiter decides across instances (when it is Valkey): one check per player and day on this instance.
      const decision = await limiter.check(key, 1, 24 * HOUR);
      if (decision.limited) return;
      await raiseEvents(project, playerId, "player", [{ type: "player.active", data: { day } }]);
    } catch {
      // Analytics and rules are never worth a player's request.
    }
  }

  const newEventId = () => `evt_${randomBytes(16).toString("base64url")}`;

  /**
   * Hands the events the scope's analytics picks to the sink, for the project's Telemetry. Nothing more of a player is
   * sent while their account is being deleted; `player.deleted` goes without the player's id (`telemetryEventOf`).
   *
   * Once an id has a deletion on record, only the player's own requests (source "player": a live session of the id's
   * new account) name it. A game server's, a payment's or a rule's event about the id can come after the website's
   * one-pass erasure of the old account's Telemetry (it starts 10 minutes after the deletion), when nothing would ever
   * erase it again, so it is sent without `player_id`: counted, naming nobody.
   */
  async function sendToAnalytics(project: ProjectContext, playerId: string | null, envelopes: EventEnvelope[]): Promise<void> {
    const sink = deps.analytics;
    if (!sink) return;
    const settings = await analyticsOf(project.ownerId);
    let picked = envelopes.filter((e) => isTracked(settings, e));
    if (picked.length === 0) return;
    let named = playerId !== null && picked.some((e) => e.type !== "player.deleted");
    if (named) {
      const seen = await newestDeletion(project.ownerId, playerId as string);
      if (seen !== null && !settled(seen)) return;
      if (seen !== null) {
        picked = picked.map((e) => (e.source === "player" ? e : { ...e, playerId: null }));
        named = picked.some((e) => e.playerId !== null && e.type !== "player.deleted");
      }
    }
    sink.send(project.projectId, named ? playerId : null, picked.map((e) => telemetryEventOf(e, project.scope)));
  }

  /**
   * Raises events about one player (or nobody, `playerId` null) of `project`, after the change they report was stored.
   * Never throws and never fails the request that raised them: an event that cannot be queued is lost, and logged
   * without anything about the player. Writes a rule's own function made (its grant) raise nothing.
   */
  async function raiseEvents(
    project: ProjectContext,
    playerId: string | null,
    source: EventSource,
    items: { id?: string; type: string; data: Record<string, unknown>; entity?: { type: string; id: string } | null }[]
  ): Promise<void> {
    if (items.length === 0) return;
    const owner = project.ownerId;
    try {
      const trace = traces.getStore();
      const fromRule = trace !== undefined && viaRuleGrant.has(trace.request);
      const at = now().toISOString();
      const envelopes: EventEnvelope[] = items.map((item) => ({
        id: item.id ?? newEventId(),
        type: item.type,
        at,
        playerId,
        entity: item.entity ?? null,
        source: fromRule ? "rule" : source,
        data: item.data,
      }));
      // Analytics on its own: whatever goes wrong there never costs a rule its delivery.
      await sendToAnalytics(project, playerId, envelopes).catch((err) =>
        console.error(`[backend] analytics of ${owner}: events could not be sent:`, err instanceof Error ? err.name : "error")
      );
      if (fromRule) return;
      const { set, paused } = await rulesOf(owner);
      if (set.rules.length === 0) return;
      const entries: { rule: RuleDefinition; event: string }[] = [];
      for (const envelope of envelopes) {
        for (const rule of rulesFor(set, envelope)) {
          if (!paused.has(rule.name)) entries.push({ rule, event: JSON.stringify(envelope) });
        }
      }
      if (entries.length === 0) return;

      // Each rule's cap per player: past it, dropped for that rule and counted.
      const queued: { rule: string; event: string }[] = [];
      const capped: string[] = [];
      for (const e of entries) {
        if (playerId !== null) {
          const decision = await limiter.check(`rule:${owner}:${e.rule.name}:${playerId}`, e.rule.perPlayerPerMinute, MINUTE);
          if (decision.limited) {
            capped.push(e.rule.name);
            continue;
          }
        }
        queued.push({ rule: e.rule.name, event: e.event });
      }
      if (capped.length > 0) await eventStore.countDropped(owner, capped);
      if (queued.length === 0) return;

      let count = 0;
      if (playerId === null) {
        count = await eventStore.enqueue(owner, null, queued, { at, max: MAX_WAITING_DELIVERIES, generation: "" });
      } else {
        // The player's generation now: a deletion running drops the events; the store checks it again in its own step.
        const seen = await newestDeletion(owner, playerId);
        if (seen !== null && !settled(seen)) return;
        const fence: WriteFence = { generation: seen?.id ?? "", ...(privacyInStores ? { subject: privacySubject(owner, playerId) } : {}) };
        count = await noted(
          owner,
          playerId,
          (noteFence) => eventStore.enqueue(owner, playerId, queued, { at, max: MAX_WAITING_DELIVERIES, ...fence, ...noteFence }),
          (n): Written[] => (n === 0 ? [] : [{ kind: "events" }]),
          // The player of a friend change the caller made, while their account goes: nothing is queued for them.
          async () => 0
        );
      }
      if (count === 0) console.warn(`[backend] events of ${owner}: the queue is full, ${queued.length} dropped`);
      else kickEvents();
    } catch (err) {
      console.error(`[backend] events of ${owner} could not be queued:`, err instanceof Error ? err.name : "error");
    }
  }

  let eventsRunning = false;
  let eventsKicked = false;
  /** Starts a delivery round soon on this instance (other instances find the rows on their timer). */
  function kickEvents(): void {
    if (eventsKicked) return;
    eventsKicked = true;
    const timer = setTimeout(() => {
      eventsKicked = false;
      void runDueEvents().catch((err) => console.error("[backend] event delivery failed:", err instanceof Error ? err.message : err));
    }, 50);
    timer.unref?.();
  }

  /**
   * One delivery of an event to a rule's function. Never throws: what went wrong is the outcome (a code, never anything
   * the endpoint said). `function_error` is the studio's own answer, not a failure.
   */
  async function deliverEvent(
    project: ProjectContext,
    rule: RuleDefinition,
    envelope: EventEnvelope,
    /**
     * The account a queued event was raised for (`DeliveryClaim.generation`); left out for a test, which has no grant and
     * does not wait for the scope's hosted place.
     */
    generation?: string
  ): Promise<{ outcome: string; functionError: string | null; durationMs: number }> {
    const started = now();
    let outcome = "ok";
    let functionError: string | null = null;
    try {
      const key = requireFunctions();
      const { registry, keys, record, hosted } = await functionSetupOf(project.ownerId);
      const fn = registry?.functions.find((f) => f.name === rule.function);
      const callers = fn ? callersOf(fn) : null;
      const signing = registry ? keys.find((k) => k.id === registry.endpoint.signingKeyId) : undefined;
      const argsBytes = Buffer.byteLength(JSON.stringify(rule.args));
      if (!registry || !fn || (callers !== "servers" && callers !== "any")) outcome = "function_not_found";
      else if (!signing) outcome = "function_settings_unreadable";
      else if (argsBytes > fn.argsMaxBytes) outcome = "function_args_too_large";
      else {
        // A grant only for a live player the event is about, and only where the type comes with one.
        const withGrant = envelope.playerId !== null && envelope.source !== "test" && (eventTypeOf(envelope.type)?.grant ?? true);
        const answer = await invokeFunction({
          project,
          registry,
          record,
          hosted,
          signing,
          fn,
          key,
          caller: "server",
          playerId: withGrant ? envelope.playerId : null,
          args: rule.args,
          argsBytes,
          schedule: null,
          event: { rule: rule.name, envelope, generation },
          // The worker's deliveries wait for the scope's hosted place; an admin's Test answers at once.
          queued: generation !== undefined,
        });
        if (answer.kind === "error") {
          outcome = "function_error";
          functionError = answer.error;
        }
      }
    } catch (err) {
      outcome = err instanceof HttpError && typeof err.extra.code === "string" ? err.extra.code : "internal_error";
      if (!(err instanceof HttpError)) console.error(`[backend] rule ${rule.name} of ${project.ownerId} failed:`, err instanceof Error ? err.name : "error");
    }
    return { outcome, functionError, durationMs: now().getTime() - started.getTime() };
  }

  /** Whether a claimed delivery is still about the account it was raised for (none was deleted since). */
  async function stillSameAccount(claim: DeliveryClaim, envelope: EventEnvelope): Promise<boolean> {
    if (claim.playerId === null) return true;
    const seen = await newestDeletion(claim.ownerId, claim.playerId);
    // player.deleted is raised under the deletion it reports, once that deletion is over.
    if (envelope.type === "player.deleted") return seen !== null && seen.id === claim.generation;
    return (seen?.id ?? "") === claim.generation && (seen === null || settled(seen));
  }

  /**
   * Delivers every due event (of every project): claims them under a lease so two instances never deliver one at once,
   * calls each rule's function, and finishes, retries or gives it up. Returns how many were tried.
   */
  async function runDueEvents(): Promise<number> {
    if (!deps.functions?.key || eventsRunning) return 0;
    eventsRunning = true;
    try {
      let tried = 0;
      // Rounds until nothing is due, at most a few per call: the timer comes back.
      for (let round = 0; round < 5; round++) {
        const at = now();
        const claims = await eventStore.claimDue(at.toISOString(), new Date(at.getTime() + DELIVERY_LEASE_MS).toISOString(), 20);
        if (claims.length === 0) break;
        tried += claims.length;
        await Promise.all(claims.map((claim) => deliverClaim(claim)));
      }
      return tried;
    } finally {
      eventsRunning = false;
    }
  }

  async function deliverClaim(claim: DeliveryClaim): Promise<void> {
    const finishAt = () => ({ at: now().toISOString(), pauseAfter: PAUSE_RULE_AFTER_FAILURES });
    try {
      // The delivery acts for the project and scope the rules were saved for, and only for the owner id they make.
      const project: ProjectContext = { projectId: claim.projectId, scope: claim.scope, ownerId: claim.ownerId };
      const sameOwner = claim.ownerId === scopedOwnerId(claim.projectId, claim.scope);
      const rule = sameOwner ? (await rulesOf(claim.ownerId)).set.rules.find((r) => r.name === claim.rule) : undefined;
      let envelope: EventEnvelope | null = null;
      try {
        envelope = JSON.parse(claim.event) as EventEnvelope;
      } catch {
        envelope = null;
      }
      if (!rule || !envelope || !(await stillSameAccount(claim, envelope))) {
        await eventStore.finish(claim, "dropped", finishAt());
        return;
      }
      const attempt = claim.attempts + 1;
      const { outcome, functionError, durationMs } = await deliverEvent(project, rule, envelope, claim.generation);
      const run: RuleRun = { name: rule.name, at: envelope.at, trigger: "event", outcome, functionError, durationMs, attempt };
      run.at = now().toISOString();
      await eventStore.addRun(claim.ownerId, run).catch(() => console.error("[backend] a rule delivery could not be recorded"));
      if (RETRIED_OUTCOMES.has(outcome) && claim.attempts < DELIVERY_RETRY_MINUTES.length) {
        const dueAt = new Date(now().getTime() + DELIVERY_RETRY_MINUTES[claim.attempts] * MINUTE).toISOString();
        await eventStore.retry(claim, dueAt);
        return;
      }
      const failed = outcome !== "ok" && outcome !== "function_error";
      // Given up without the function ever running: ended, and not the rule's failure (the run history says why).
      if (NOT_RUN_OUTCOMES.has(outcome)) {
        console.warn(`[backend] rule ${rule.name} of ${claim.ownerId}: a delivery was given up, never run (${outcome})`);
        await eventStore.finish(claim, "dropped", finishAt());
        return;
      }
      const failures = await eventStore.finish(claim, failed ? "failed" : "delivered", finishAt());
      if (failed && failures !== null && failures >= PAUSE_RULE_AFTER_FAILURES) {
        console.warn(`[backend] rule ${rule.name} of ${claim.ownerId} paused after ${failures} failed deliveries`);
        ruleCache.delete(claim.ownerId);
      }
    } catch (err) {
      // Left leased: the lease runs out and another round tries it again.
      console.error("[backend] a rule delivery failed:", err instanceof Error ? err.name : "error");
    }
  }

  /** The player's waiting deliveries, as their export lists them: the rule, the event's type and when it was raised. */
  async function pendingEventsOf(ownerId: string, playerId: string): Promise<{ rule: string; type: string; at: string }[]> {
    return (await eventStore.waiting(ownerId, playerId)).map((w) => {
      let type = "unknown";
      try {
        type = String((JSON.parse(w.event) as EventEnvelope).type);
      } catch {
        // Kept as written; the row is still theirs.
      }
      return { rule: w.rule, type, at: w.createdAt };
    });
  }

  function rulesView(set: RuleSet, states: RuleState[], revision: number | null) {
    const byName = new Map(states.map((s) => [s.name, s]));
    return {
      version: 1,
      revision,
      rules: set.rules.map((r) => {
        const s = byName.get(r.name);
        return {
          ...r,
          failures: s?.failures ?? 0,
          pausedAt: s?.pausedAt ?? null,
          counts: { delivered: s?.delivered ?? 0, failed: s?.failed ?? 0, droppedCap: s?.droppedCap ?? 0, droppedFull: s?.droppedFull ?? 0 },
        };
      }),
    };
  }

  /** Each rule must call a function that is there for a server, with arguments it takes. */
  async function ruleFunctionProblems(ownerId: string, set: RuleSet): Promise<{ path: string; message: string }[]> {
    const { registry } = await functionSetupOf(ownerId);
    const problems: { path: string; message: string }[] = [];
    set.rules.forEach((r, i) => {
      const fn = registry?.functions.find((f) => f.name === r.function);
      const callers = fn ? callersOf(fn) : null;
      if (!fn) problems.push({ path: `/rules/${i}/function`, message: `"${r.function}" is not a function of this scope` });
      else if (callers !== "servers" && callers !== "any") {
        problems.push({ path: `/rules/${i}/function`, message: `"${r.function}" is for players only: a rule's call is the server calling (callers servers or any)` });
      } else if (Buffer.byteLength(JSON.stringify(r.args)) > fn.argsMaxBytes) {
        problems.push({ path: `/rules/${i}/args`, message: `are larger than "${r.function}" takes (${fn.argsMaxBytes} bytes)` });
      }
    });
    return problems;
  }

  /**
   * `/api/admin/events/rules`: GET the rules with each one's counts; PUT replaces them all; DELETE removes them (and
   * every waiting delivery); `/check` judges without saving; `/<name>/test` delivers a made-up event now; `/<name>/runs`.
   */
  async function rulesAdmin(request: Request, rest: string[]): Promise<Response> {
    const project = await requireAdminKey(request);
    requireFunctions();
    const owner = project.ownerId;
    const stored = await eventStore.getRules(owner);
    const set = storedRules(stored?.record.rules);

    if (rest.length === 0) {
      if (request.method === "GET") {
        queryOf(request, []);
        return json(rulesView(set, stored?.states ?? [], stored?.record.revision ?? null));
      }
      if (request.method === "DELETE") {
        await readNoFields(request);
        ruleCache.delete(owner);
        if (!stored || !(await eventStore.deleteRules(owner))) return json({ deleted: false, ...rulesView({ version: 1, rules: [] }, [], null) });
        console.log(`[backend] admin: the rules of ${owner} were removed`);
        await recordChange(request, project, owner, { area: "functions", action: "deleted", key: "rules" });
        return json({ deleted: true, ...rulesView({ version: 1, rules: [] }, [], null) });
      }
      if (request.method !== "PUT") throw methodNotAllowed("GET", "PUT", "DELETE");
      const checked = validateRules(await readJsonObject(request, limits.maxJsonBodyBytes));
      if (!checked.ok) throw invalidRules(checked.problems);
      const next = checked.rules;
      const problems = await ruleFunctionProblems(owner, next);
      if (problems.length > 0) throw invalidRules(problems);
      // A rule exactly as it was (both sides validated, so defaults are filled in the same way) keeps its counts and
      // pause; a changed or new one starts fresh. Decided against the revision read
      // above, which the store checks in the same step, so a save in between refuses this one rather than mixing.
      const before = new Map(set.rules.map((r) => [r.name, JSON.stringify(r)]));
      const keep = next.rules.filter((r) => before.get(r.name) === JSON.stringify(r)).map((r) => r.name);
      const saved = await eventStore.putRules(
        owner,
        { rules: JSON.stringify(next), projectId: project.projectId, scope: project.scope, names: next.rules.map((r) => r.name), keep },
        { at: now().toISOString(), expected: stored?.record.revision ?? null }
      );
      if (!saved) throw new HttpError(409, "The rules changed while this saved them; nothing was changed: send it again", { code: "settings_changed" });
      ruleCache.delete(owner);
      console.log(`[backend] admin: the rules of ${owner} were replaced`);
      await recordChange(request, project, owner, { area: "functions", action: stored ? "replaced" : "created", key: "rules" });
      const after = await eventStore.getRules(owner);
      const states = after?.record.revision === saved.revision ? after.states : (stored?.states ?? []).filter((s) => keep.includes(s.name));
      return json(rulesView(next, states, saved.revision));
    }

    if (rest.length === 1 && rest[0] === "check") {
      if (request.method !== "POST") throw methodNotAllowed("POST");
      const checked = validateRules(await readJsonObject(request, limits.maxJsonBodyBytes));
      if (!checked.ok) return json({ valid: false, problems: checked.problems });
      const problems = await ruleFunctionProblems(owner, checked.rules);
      return json(problems.length > 0 ? { valid: false, problems } : { valid: true, rules: checked.rules.rules });
    }

    const name = rest[0];
    const rule = RULE_NAME_RE.test(name) ? set.rules.find((r) => r.name === name) : undefined;
    if (rest.length !== 2 || (rest[1] !== "test" && rest[1] !== "runs" && rest[1] !== "resume")) throw new HttpError(404, "Not found");
    if (!rule) throw new HttpError(404, "No such rule in this scope", { code: "not_found" });

    // A paused rule resumed as it is: its pause and failures in a row cleared, its counts kept, the rules not saved
    // again (saving an unchanged rule keeps its pause). Events raised from now on reach it (none were queued while it
    // was paused); on other instances once their cached rules are read again.
    if (rest[1] === "resume") {
      if (request.method !== "POST") throw methodNotAllowed("POST");
      await readNoFields(request);
      const state = await eventStore.resumeRule(owner, name);
      if (!state) throw new HttpError(404, "No such rule in this scope", { code: "not_found" });
      ruleCache.delete(owner);
      console.log(`[backend] admin: rule ${name} of ${owner} was resumed`);
      await recordChange(request, project, owner, { area: "functions", action: "replaced", key: `rules/${name}` });
      return json({ rule: rulesView({ version: 1, rules: [rule] }, [state], null).rules[0] });
    }

    if (rest[1] === "runs") {
      if (request.method !== "GET") throw methodNotAllowed("GET");
      queryOf(request, []);
      const state = stored?.states.find((s) => s.name === name);
      return json({ runs: await eventStore.runs(owner, name, MAX_RULE_RUNS), ...rulesView({ version: 1, rules: [rule] }, state ? [state] : [], null).rules[0] });
    }
    if (request.method !== "POST") throw methodNotAllowed("POST");
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["playerId", "data"]);
    const playerId = body.playerId === undefined || body.playerId === null ? null : body.playerId;
    if (playerId !== null && (typeof playerId !== "string" || !PLAYER_ID_RE.test(playerId))) {
      throw new HttpError(400, "Invalid player id: expected <provider>:<id>, e.g. steam:76561198000000000", { code: "invalid_player_id" });
    }
    const data = readEventData(body.data);
    await spend(`rule-test:${owner}`, limits.functionChecksPerMinute);
    // A test is a made-up event: it goes to the function with no grant (nothing to act on) and is marked "test".
    const envelope: EventEnvelope = { id: newEventId(), type: rule.event, at: now().toISOString(), playerId, entity: null, source: "test", data };
    const delivered = await deliverEvent(project, rule, envelope);
    const run: RuleRun = { name, at: now().toISOString(), trigger: "test", attempt: 1, ...delivered };
    await eventStore.addRun(owner, run).catch(() => console.error("[backend] a rule test could not be recorded"));
    console.log(`[backend] admin: rule ${name} of ${owner} was tested: ${run.outcome}`);
    return json({ run, event: envelope });
  }

  function analyticsView(settings: AnalyticsSettings, record: { revision: number; updatedAt: string } | null) {
    return {
      ...settings,
      revision: record?.revision ?? null,
      updatedAt: record?.updatedAt ?? null,
      // Where the events go: "telemetry" (the project's Telemetry on the website) or "off" (no website: nothing is sent).
      delivery: deps.analytics ? "telemetry" : "off",
    };
  }

  /**
   * `/api/admin/events/analytics`: GET which events the scope sends to the project's Telemetry; PUT replaces the
   * settings; DELETE removes them (nothing is sent). Settings only: the events are never kept here.
   */
  async function analyticsAdmin(request: Request): Promise<Response> {
    const project = await requireAdminKey(request);
    const owner = project.ownerId;
    const stored = await eventStore.getAnalytics(owner);
    if (request.method === "GET") {
      queryOf(request, []);
      return json(analyticsView(storedAnalytics(stored?.settings), stored));
    }
    if (request.method === "DELETE") {
      await readNoFields(request);
      analyticsCache.delete(owner);
      if (!stored || !(await eventStore.deleteAnalytics(owner))) return json({ deleted: false, ...analyticsView(EMPTY_ANALYTICS, null) });
      console.log(`[backend] admin: the analytics of ${owner} were removed`);
      await recordChange(request, project, owner, { area: "analytics", action: "deleted", key: null });
      return json({ deleted: true, ...analyticsView(EMPTY_ANALYTICS, null) });
    }
    if (request.method !== "PUT") throw methodNotAllowed("GET", "PUT", "DELETE");
    const checked = validateAnalytics(await readJsonObject(request, limits.maxJsonBodyBytes));
    if (!checked.ok) {
      const [first] = checked.problems;
      const more = checked.problems.length > 1 ? ` (and ${checked.problems.length - 1} more)` : "";
      throw new HttpError(400, `The analytics settings are not valid: ${first.path || "/"}: ${first.message}${more}`, {
        code: "invalid_analytics",
        problems: checked.problems,
        schema: "/api/schema/events/analytics",
      });
    }
    const saved = await eventStore.putAnalytics(owner, JSON.stringify(checked.settings), { at: now().toISOString(), expected: stored?.revision ?? null });
    if (!saved) throw new HttpError(409, "The analytics settings changed while this saved them; nothing was changed: send it again", { code: "settings_changed" });
    analyticsCache.delete(owner);
    console.log(`[backend] admin: the analytics of ${owner} were replaced`);
    await recordChange(request, project, owner, { area: "analytics", action: stored ? "replaced" : "created", key: null });
    return json(analyticsView(checked.settings, saved));
  }

  /** A custom event's (or a test's) data: a JSON object, at most `MAX_CUSTOM_EVENT_BYTES`. Left out: {}. */
  function readEventData(value: unknown): Record<string, unknown> {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "data must be a JSON object", { code: "invalid_event", field: "data" });
    if (Buffer.byteLength(JSON.stringify(value)) > MAX_CUSTOM_EVENT_BYTES) {
      throw new HttpError(413, `An event's data may take at most ${MAX_CUSTOM_EVENT_BYTES} bytes as JSON`, { code: "event_too_large", maxBytes: MAX_CUSTOM_EVENT_BYTES });
    }
    return value as Record<string, unknown>;
  }

  /**
   * `POST /api/server/events`: a game server's custom event, `custom.<name>`, about one of the scope's players or
   * nobody. Answers 202 with its id whether or not a rule wants it (or the player's account is going): the answer
   * says nothing about the rules or the player.
   */
  async function serverEvent(request: Request): Promise<Response> {
    if (request.method !== "POST") throw methodNotAllowed("POST");
    const project = await requireSecretKey(request);
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["name", "playerId", "data"]);
    if (typeof body.name !== "string" || !CUSTOM_EVENT_NAME_RE.test(body.name)) {
      throw new HttpError(400, "name must be 1-64 letters, digits and _, starting with a letter (sent as custom.<name>)", { code: "invalid_event", field: "name" });
    }
    const playerId = body.playerId === undefined || body.playerId === null ? null : body.playerId;
    if (playerId !== null && (typeof playerId !== "string" || !PLAYER_ID_RE.test(playerId))) {
      throw new HttpError(400, "Invalid player id: expected <provider>:<id>, e.g. steam:76561198000000000", { code: "invalid_player_id" });
    }
    const data = readEventData(body.data);
    if (playerId !== null) actsFor(project, playerId, "server");
    const type = `${CUSTOM_PREFIX}${body.name}`;
    const id = newEventId();
    await raiseEvents(project, playerId, "server", [{ id, type, data }]);
    return json({ id, type }, 202);
  }

  async function functionsAdmin(request: Request, rest: string[]): Promise<Response> {
    let project: ProjectContext;
    if (request.headers.has("x-purr-deploy")) {
      if (rest.length !== 0 || (request.method !== "GET" && request.method !== "PUT")) throw deployNotAllowed();
      project = await requireDeployToken(request);
    } else {
      project = await requireAdminKey(request);
    }
    const key = requireFunctions();
    const owner = project.ownerId;
    const at = () => now().toISOString();

    if (rest.length === 1 && rest[0] === "github") return deployTrustAdmin(request, project, key);
    if (rest.length === 1 && rest[0] === "hosting") return hostingAdmin(request, project, key);
    if (rest.length === 1 && rest[0] === "hosts") return allowedHostsAdmin(request, project);
    if (rest[0] === "schedules") return schedulesAdmin(request, project, rest.slice(1));
    if (rest[0] === "secrets" && rest.length <= 2) return functionSecretsAdmin(request, project, rest.slice(1));

    // The project's month of calls against its allowance (the website's plans; every scope together). Without plans
    // (local identity) calls are not limited: `usage` is null.
    if (rest.length === 1 && rest[0] === "usage") {
      if (request.method !== "GET") throw methodNotAllowed("GET");
      queryOf(request, []);
      if (!deps.functionAllowance) return json({ usage: null });
      const usage = await deps.functionAllowance.month(project.projectId);
      if (!usage) {
        throw new HttpError(503, "Our side could not get this month's cloud code call counts from the PurrNet website right now: ask again in a moment", {
          code: "functions_usage_unavailable",
        });
      }
      return json({ usage });
    }

    if (rest.length === 0) {
      if (request.method === "GET") {
        queryOf(request, []);
        const { registry, keys } = await functionSetupOf(owner);
        return json(functionsAdminView(registry, keys));
      }
      if (request.method === "PUT") {
        const registry = await readFunctions(request);
        const setup = await functionSetupOf(owner);
        // A deploy replaces the functions and nothing else: where calls go, and so who receives every calling player's
        // grant, is the admin key's to set (README, "Deploying from GitHub"). The first endpoint too, and its kind: a
        // deploy never moves a hosted scope to a URL.
        if (deploys.has(request) && endpointWhere(registry.endpoint) !== (setup.registry ? endpointWhere(setup.registry.endpoint) : null)) {
          throw new HttpError(403, "A deploy keeps the endpoint the admin key set; change the endpoint with the admin key (dashboard or MCP)", {
            code: "deploy_endpoint_changed",
          });
        }
        const signing = setup.keys.find((k) => k.id === registry.endpoint.signingKeyId);
        if (!signing || !setup.record) {
          throw invalidFunctions([{ path: "/endpoint/signingKeyId", message: "is not a signing key of this scope (make one with POST /api/admin/functions/signing-keys)" }]);
        }
        await spend(`function-checks:${owner}`, limits.functionChecksPerMinute);
        await checkEndpoint(project, registry, signing);
        // Hosting off and the last hosted registry replaced: nothing hosted serves here any more, so its place goes.
        const placeGoes = setup.keptPlace !== null && liveVersionOf(registry) === null;
        const saved = await functionSettings.put(
          owner,
          settingsWith(owner, setup.record, { registry: JSON.stringify(registry), ...(placeGoes ? { hosting: null } : {}) }),
          { at: at(), expected: setup.record.revision }
        );
        if (!saved) throw new HttpError(409, "The function settings changed while this saved them; nothing was changed: send it again", { code: "settings_changed" });
        if (placeGoes) await deps.hostingAdmission?.release(project.projectId, project.scope, setup.keptPlace!.reservation);
        console.log(`[backend] admin: the functions of ${owner} were replaced`);
        await recordChange(request, project, owner, { area: "functions", action: setup.registry ? "replaced" : "created", key: null });
        return json(functionsAdminView(registry, setup.keys));
      }
      if (request.method === "DELETE") {
        await readNoFields(request);
        const setup = await functionSetupOf(owner);
        if (!setup.record || !setup.registry) return json({ deleted: false, ...functionsAdminView(null, setup.keys) });
        const placeGoes = setup.keptPlace !== null;
        const saved = await functionSettings.put(owner, settingsWith(owner, setup.record, { registry: null, ...(placeGoes ? { hosting: null } : {}) }), {
          at: at(),
          expected: setup.record.revision,
        });
        if (!saved) throw new HttpError(409, "The function settings changed while this removed them; nothing was changed: send it again", { code: "settings_changed" });
        // Hosting off and its last registry removed: nothing hosted serves here any more, so its place goes.
        if (placeGoes) await deps.hostingAdmission?.release(project.projectId, project.scope, setup.keptPlace!.reservation);
        console.log(`[backend] admin: the functions of ${owner} were removed`);
        await recordChange(request, project, owner, { area: "functions", action: "deleted", key: null });
        return json({ deleted: true, ...functionsAdminView(null, setup.keys) });
      }
      throw methodNotAllowed("GET", "PUT", "DELETE");
    }

    if (rest[0] !== "signing-keys" || rest.length > 2) throw new HttpError(404, "Not found");
    if (rest.length === 1) {
      if (request.method !== "POST") throw methodNotAllowed("POST");
      await readNoFields(request);
      const setup = await functionSetupOf(owner);
      if (setup.keys.length >= MAX_SIGNING_KEYS) {
        throw new HttpError(409, `A scope holds at most ${MAX_SIGNING_KEYS} signing keys: remove one that is not in use first`, {
          code: "too_many_signing_keys",
          limit: MAX_SIGNING_KEYS,
        });
      }
      const made = newSigningKey(at());
      const keys = [...setup.keys, made];
      const saved = await functionSettings.put(
        owner,
        settingsWith(owner, setup.record, { signingKeys: sealText(key, signingKeysContext(owner), JSON.stringify(keys)) }),
        { at: at(), expected: setup.record?.revision ?? null }
      );
      if (!saved) throw new HttpError(409, "The function settings changed while this saved them; nothing was changed: send it again", { code: "settings_changed" });
      console.log(`[backend] admin: a signing key was made for the functions of ${owner}`);
      await recordChange(request, project, owner, { area: "functions", action: "created", key: `signing-keys/${made.id}` });
      // The only time the secret is answered: it is never shown again.
      return json({ id: made.id, secret: made.secret, createdAt: made.createdAt, shownOnce: true }, 201);
    }

    if (request.method !== "DELETE") throw methodNotAllowed("DELETE");
    await readNoFields(request);
    const id = rest[1];
    const setup = await functionSetupOf(owner);
    const found = SIGNING_KEY_ID_RE.test(id) ? setup.keys.find((k) => k.id === id) : undefined;
    if (!found || !setup.record) throw new HttpError(404, "No such signing key in this scope", { code: "not_found" });
    // A kept hosted version's package takes the key it was built with alone: removing it would break a rollback to it.
    const keptNeeds = setup.hosted?.versions.some((v) => v.signingKeyId === id) === true;
    if (setup.registry?.endpoint.signingKeyId === id || setup.hosting?.signingKeyId === id || keptNeeds) {
      throw new HttpError(409, "This signing key is the one calls to your functions are signed with (endpoint.signingKeyId): save the functions (PUT /api/admin/functions) with another key first", {
        code: "signing_key_in_use",
      });
    }
    const keys = setup.keys.filter((k) => k.id !== id);
    const saved = await functionSettings.put(
      owner,
      settingsWith(owner, setup.record, { signingKeys: sealText(key, signingKeysContext(owner), JSON.stringify(keys)) }),
      { at: at(), expected: setup.record.revision }
    );
    if (!saved) throw new HttpError(409, "The function settings changed while this saved them; nothing was changed: send it again", { code: "settings_changed" });
    console.log(`[backend] admin: a signing key of the functions of ${owner} was removed`);
    await recordChange(request, project, owner, { area: "functions", action: "deleted", key: `signing-keys/${id}` });
    return json({ deleted: true, ...functionsAdminView(setup.registry, keys) });
  }

  // ---- Hosting: deploying, rolling back and reading PurrNet-hosted functions ----

  /** Deploys a scope may make in an hour (the decided limit). */
  const HOSTED_DEPLOYS_PER_HOUR = 10;
  /**
   * Deploys a scope may make in a UTC day and a UTC month (every deploy is a build and a
   * publish we pay for, and 10 an hour alone would allow 240 a day). Counted in the rate limiter (Valkey when configured,
   * else per process, never none) under the day's or month's own subject; past either, 429 `hosting_deploy_limit`.
   */
  const HOSTED_DEPLOYS_PER_DAY = 50;
  const HOSTED_DEPLOYS_PER_MONTH = 500;
  /** When to deploy again after `hosting_preparing`: a new network interface takes a few minutes. */
  const HOSTING_PREPARING_RETRY_SECONDS = 60;
  /**
   * The waits before each new ping of a version Lambda refused as not ready (it never ran, so sending again is safe).
   * About 15 s in all, after the deployer's own 20 s wait for the version.
   */
  const PING_RETRY_MS = deps.functions?.pingRetryMs ?? [1_000, 2_000, 4_000, 4_000, 4_000];
  const DEFAULT_LOG_LIMIT = 50;
  /** How often a member's reading of the logs is recorded: once an hour, so a polling window keeps the history readable. */
  const LOG_READ_RECORD_MS = HOUR;
  const MAX_LOG_READERS_REMEMBERED = 10_000;
  /** When each (scope, member) last had a log read recorded, in this process. */
  const logReadsRecorded = new Map<string, number>();

  /**
   * A hosting grant: minted by the website for one signed-in member of the project, for
   * one request and the one operation it names. Taken here and nowhere else; a grant for another operation is refused,
   * so a grant to read logs never deploys. Its own budget per scope.
   */
  async function requireHostingGrant(request: Request, operation: HostingOperation): Promise<ProjectContext> {
    const { project, keyType, actor, grantOperation, standaloneHosting } = await resolve(request);
    if (keyType !== "hosting") {
      throw new HttpError(403, "This route is for PurrNet-hosted functions, from the editor or the website, through a member's hosting grant only.", {
        code: "hosting_grant_required",
      });
    }
    // A standalone hosting key (local identity only: the operator's own key on a deployment without the website) does
    // every hosting operation of its project; a website grant does exactly the one it was minted for.
    if (standaloneHosting !== true && grantOperation !== operation) {
      throw new HttpError(403, `This hosting grant was made for another operation; this route takes one made for "${operation}": ask the website for a new one`, {
        code: "hosting_grant_other_operation",
      });
    }
    await spend(`hosting:${project.ownerId}`, limits.adminPerMinute);
    actors.set(request, { kind: "editor", label: actor?.kind === "editor" ? actor.label : "a member" });
    meteredProject.set(request, project.projectId);
    return project;
  }

  function hostingNotEnabled(): HttpError {
    return new HttpError(409, "PurrNet hosting is not turned on for this scope: the project's owner turns it on on the dashboard (Backend, Cloud code, Hosted versions), or with the admin key (PUT /api/admin/functions/hosting)", {
      code: "hosting_not_enabled",
    });
  }

  /** The live hosted version: the one the registry names, or null when the registry is not hosted (or there is none). */
  function liveVersionOf(registry: FunctionRegistry | null): string | null {
    const endpoint = registry?.endpoint;
    return endpoint && "kind" in endpoint ? endpoint.version : null;
  }

  /** What every hosting answer shows: the setting, the live version and the kept ones with their functions. No key. */
  function hostingView(setup: { registry: FunctionRegistry | null; hosted: HostedVersions | null; hosting: HostingSetting | null }) {
    return {
      hosting: setup.hosting ? { deployFrom: setup.hosting.deployFrom } : null,
      live: liveVersionOf(setup.registry),
      // The studio's "never roll back past this": no rollback makes a version older than it live.
      rollbackFloor: setup.hosted?.rollbackFloor ?? null,
      versions: (setup.hosted?.versions ?? []).map((v) => ({
        version: v.version,
        sourceSha256: v.sourceSha256,
        baseline: v.baseline,
        deployedAt: v.deployedAt,
        functions: v.functions.map((f) => ({ name: f.name, callers: callersOf(f) })),
        brokenAfterDeploy: v.brokenAfterDeploy ? { ...v.brokenAfterDeploy, message: brokenAfterDeployMessage(v.version, v.brokenAfterDeploy) } : null,
      })),
    };
  }

  /** What the editor and the website show for a version the check after its deploy found broken: what, which, what to do. */
  function brokenAfterDeployMessage(version: string, mark: BrokenAfterDeploy): string {
    const what =
      `Version ${version} failed the backend's signed test call twice in a row within ${HOSTED_WATCH_MS / MINUTE} minutes of its deploy ` +
      "(it no longer loads, or its answer could not be read)";
    switch (mark.reason) {
      case "rolled_back":
        return `${what}, so PurrNet made version ${mark.rolledBackTo} live again by itself; players' calls go there now. Fix the code and deploy again.`;
      case "no_previous_version":
        return `${what}, and no earlier version is kept to go back to, so version ${version} stays live and its calls may fail. Fix the code and deploy again.`;
      case "previous_below_baseline":
        return `${what}, and the version before it was built on a runtime since replaced for its safety, so it cannot go live again and version ${version} stays live. Fix the code and deploy again.`;
      case "previous_below_floor":
        return `${what}, and the version before it is older than the rollback floor set for this scope (never roll back past it), so version ${version} stays live. Fix the code and deploy again.`;
      case "previous_check_failed":
        return `${what}, and the version before it failed its own test call too, so version ${version} stays live. Fix the code and deploy again.`;
      case "hosting_off":
        return `${what}, and PurrNet hosting is turned off for this scope, so nothing was rolled back and version ${version} stays live. Turn hosting on and deploy a fix, or set another registry with the admin key.`;
    }
  }

  /** The platform's current baseline, or 503: a platform that cannot say is not one to deploy to. */
  function platformBaseline(platform: HostingPlatform): number {
    try {
      const baseline = platform.baseline();
      if (Number.isSafeInteger(baseline) && baseline >= 1) return baseline;
    } catch {
      // Below.
    }
    console.error("[backend] the hosting platform did not say its baseline");
    throw hostingUnavailable();
  }

  /** Deletes published versions, never failing the request: what is left over only costs storage, and is logged. */
  async function deleteHostedVersions(platform: HostingPlatform, functionName: string, versions: string[]): Promise<void> {
    if (versions.length === 0) return;
    try {
      await platform.deleteVersions(functionName, versions);
    } catch (err) {
      console.error(`[backend] hosted versions ${versions.join(", ")} of ${functionName} could not be deleted:`, err instanceof Error ? err.name : "error");
    }
  }

  /**
   * After a deploy is live: the platform's versions brought back to the kept ones, so a version
   * whose deletion failed before goes now; a platform that cannot prune deletes the ones this deploy dropped. Never
   * fails the request: what is left only costs storage, and the next deploy tries again.
   */
  async function reconcileHostedVersions(platform: HostingPlatform, functionName: string, kept: string[], dropped: string[]): Promise<void> {
    if (!platform.prune) return deleteHostedVersions(platform, functionName, dropped);
    try {
      await platform.prune(functionName, kept);
    } catch (err) {
      console.error(`[backend] the versions of ${functionName} could not be pruned:`, err instanceof Error ? err.name : "error");
    }
  }

  /**
   * Sends a published version the signed `_ping` and needs its call id back: proves the code loads and the
   * wrapper answers, nothing more. "broken" when the version answered and the answer says it is (a function error
   * Lambda reports, as for a failed init, or anything but its pong); "no_answer" when there was none to read (a
   * timeout, a failure around the code: maybe AWS's or ours); "unavailable" when the platform did not run it at all.
   */
  async function pingHosted(project: ProjectContext, functionName: string, version: string, signing: SigningKey): Promise<"ok" | "broken" | "no_answer" | "unavailable"> {
    for (let attempt = 0; ; attempt++) {
      const callId = `call_${randomBytes(16).toString("base64url")}`;
      const body = JSON.stringify({ function: PING_FUNCTION, callId, projectId: project.projectId, scope: project.scope });
      const payload = JSON.stringify({ purr: 1, signature: signatureHeader(signing, Math.floor(now().getTime() / 1000), body), body });
      let reason: string;
      try {
        const answer = await deps.functions!.hosted!.invoke({ functionName, version, payload, timeoutMs: PING_TIMEOUT_MS, maxBytes: PING_MAX_BYTES });
        if (answer.kind === "answer" && pongOf(answer.body) === callId) return "ok";
        reason = answer.kind === "answer" ? "a wrong answer" : "a function error";
      } catch (err) {
        const refused = err instanceof HostedRuntimeError && err.ran === "no";
        // A version Lambda has not made Active yet refuses before its code runs: ping it again a while.
        if (refused && err.reason === "not_ready" && attempt < PING_RETRY_MS.length) {
          await new Promise((resolve) => setTimeout(resolve, PING_RETRY_MS[attempt]));
          continue;
        }
        reason = err instanceof HostedRuntimeError ? `hosted ${err.reason}` : "an error";
        // The reason only: never what the function or AWS said.
        console.warn(`[backend] the ping of version ${version} of ${project.ownerId} failed (${reason}, ${attempt + 1} tries)`);
        if (refused) return "unavailable";
        // An answer too long to be a pong is the version's own; a timeout or a failure around the code says nothing of it.
        return err instanceof HostedRuntimeError && err.reason === "too_large" ? "broken" : "no_answer";
      }
      console.warn(`[backend] the ping of version ${version} of ${project.ownerId} failed (${reason})`);
      return "broken";
    }
  }

  /** The `pong` of a ping's answer, or null for anything that is not a JSON object with one. */
  function pongOf(body: Buffer): unknown {
    try {
      const parsed: unknown = JSON.parse(body.toString("utf8"));
      return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).pong : null;
    } catch {
      return null;
    }
  }

  // The check after a deploy: in the `HOSTED_WATCH_MS` after a
  // deploy made a version live, the backend sends it its own signed `_ping` at 1, 3 and 9 minutes, and at once (at most
  // once a minute per scope and process) when a call to it came back in a way that says the version itself is broken (a
  // function error Lambda reports, as for a failed init, or a wrapper's answer that does not read). Only the ping
  // decides, never a player's call: players can make their own calls fail (a fix for an exploit must not be rolled back
  // by the cheaters it stops), but our ping carries nothing of theirs. Two broken answers in a row, a few seconds apart,
  // put the version before it back, by the compare-and-set a rollback uses; one could be a passing hiccup of a version
  // that loads. A timeout, a failure around the code or a refusal before it ran is no answer, and never counts.
  // The schedule is this process's (the deploying instance's, and any instance's that serves the version's calls); what
  // keeps instances from rolling back twice or undoing a newer deploy is the settings row's revision.

  /** When each check after a deploy is due, from the deploy: inside the watch, the last before its end. */
  const WATCH_CHECKS_MS = [1 * MINUTE, 3 * MINUTE, 9 * MINUTE];
  const WATCH_RECHECK_MS = deps.functions?.watchRecheckMs ?? 5_000;
  /** Scopes watched at once by one process; the oldest goes first (its watch is the nearest to its end). */
  const MAX_WATCHES = 1000;
  /** Checks one look starts at once; the rest wait for the next look. */
  const MAX_CHECKS_AT_ONCE = 20;

  interface DeployWatch {
    project: ProjectContext;
    version: string;
    /** End of the watch, ms. */
    until: number;
    /** When the next checks are due, ms, soonest first. */
    due: number[];
    /** When a call last brought a check forward. */
    promptedAt: number;
    running: boolean;
  }
  /** The versions this process watches, by owner id. */
  const watches = new Map<string, DeployWatch>();

  /** Starts watching `version` of the project's scope, made live by a deploy at `deployedAt`; a watch of it already kept stays. */
  function watchDeploy(project: ProjectContext, version: string, deployedAt: number, until: number): DeployWatch {
    const owner = project.ownerId;
    const kept = watches.get(owner);
    if (kept && kept.version === version) return kept;
    const at = now().getTime();
    const watch: DeployWatch = {
      project,
      version,
      until,
      due: WATCH_CHECKS_MS.map((ms) => deployedAt + ms).filter((t) => t >= at && t < until),
      promptedAt: Number.NEGATIVE_INFINITY,
      running: false,
    };
    watches.delete(owner);
    watches.set(owner, watch);
    while (watches.size > MAX_WATCHES) watches.delete(watches.keys().next().value as string);
    return watch;
  }

  function stopWatching(owner: string, watch: DeployWatch): void {
    if (watches.get(owner) === watch) watches.delete(owner);
  }

  /**
   * After a hosted call: a version in its watch is watched here too, and a call that says the version is broken
   * (`broken`) brings its check forward. Never more than that: a call decides nothing.
   */
  function noteHostedCall(project: ProjectContext, version: string, hosted: HostedVersions | null | undefined, broken: boolean): void {
    const kept = hosted?.versions.find((v) => v.version === version);
    if (!kept?.watchUntil) return;
    const until = Date.parse(kept.watchUntil);
    const at = now().getTime();
    if (at >= until) return;
    const watch = watchDeploy(project, version, Date.parse(kept.deployedAt), until);
    if (broken && at - watch.promptedAt >= MINUTE) {
      watch.promptedAt = at;
      dueAt(watch, at);
    }
  }

  function dueAt(watch: DeployWatch, at: number): void {
    watch.due = [...watch.due, at].sort((a, b) => a - b);
  }

  /** When this process last looked for watches it does not hold (`pickUpWatches`). */
  let pickedUpAt = Number.NEGATIVE_INFINITY;
  /** How often a process looks for them: well inside the minute before a deploy's first check. */
  const PICK_UP_EVERY_MS = 30_000;
  /** Rows read per look; the rest wait for the next. */
  const MAX_PICKED_UP = 50;
  const SCOPED_OWNER_RE = /^project:([^:]+):scope:([^:]+)$/;

  /**
   * Picks up the watches this process does not hold from the stored `watchUntil`: a version deployed by an
   * instance that stopped within its 10 minutes, and called by no one, is still checked. Every instance does it; the
   * settings row's compare-and-set still keeps a rollback to one of them. The rows are found by when they were saved (a
   * deploy saved the row of the version it watches, at most `HOSTED_WATCH_MS` ago), owner ids only, and each is then read
   * under its owner. Joined after its last scheduled check, a watch gets one check at once.
   */
  async function pickUpWatches(at: number): Promise<void> {
    if (at - pickedUpAt < PICK_UP_EVERY_MS || !deps.functions?.hosted) return;
    pickedUpAt = at;
    // A minute more for instances' clocks a little apart: reading a row too many changes nothing.
    const owners = await functionSettings.hostedOwnersChangedSince(new Date(at - HOSTED_WATCH_MS - MINUTE).toISOString());
    let read = 0;
    for (const owner of owners) {
      if (watches.has(owner)) continue;
      if (read++ >= MAX_PICKED_UP) break;
      // The project and scope come from the owner id alone, and only an owner id they make again is taken.
      const parts = SCOPED_OWNER_RE.exec(owner);
      if (!parts || normalizeScope(parts[2]) !== parts[2] || scopedOwnerId(parts[1], parts[2]) !== owner) continue;
      try {
        const setup = await functionSetupOf(owner);
        const live = liveVersionOf(setup.registry);
        const kept = setup.hosted?.versions.find((v) => v.version === live);
        if (!kept?.watchUntil) continue;
        const until = Date.parse(kept.watchUntil);
        if (at >= until) continue;
        const watch = watchDeploy({ projectId: parts[1], scope: parts[2], ownerId: owner }, kept.version, Date.parse(kept.deployedAt), until);
        if (watch.due.length === 0 && !watch.running) dueAt(watch, at);
      } catch {
        console.error(`[backend] hosting: the watch of ${owner} could not be read; it is looked at again later`);
      }
    }
  }

  async function checkHostedDeploys(): Promise<number> {
    try {
      await pickUpWatches(now().getTime());
    } catch (err) {
      // The watches this process holds are still checked.
      console.error("[backend] hosting: the stored watches could not be listed:", err instanceof Error ? err.name : "error");
    }
    const at = now().getTime();
    const due: [string, DeployWatch][] = [];
    for (const [owner, watch] of watches) {
      if (watch.running) continue;
      if (at >= watch.until) watches.delete(owner);
      else if (watch.due.length > 0 && watch.due[0] <= at && due.length < MAX_CHECKS_AT_ONCE) due.push([owner, watch]);
    }
    const pinged = await Promise.all(due.map(([owner, watch]) => checkDeploy(owner, watch)));
    // The live check of the scopes in use, past their deploy's 10 minutes, on the same timer (never counted above).
    await checkLiveScopes();
    // The studio is told of what these checks did, and of earlier notices due again, on the same timer.
    await sendHostingNotices();
    return pinged.filter(Boolean).length;
  }

  /** One check of a watched version. True when it was pinged. Never throws: what fails is logged and tried at the next. */
  async function checkDeploy(owner: string, watch: DeployWatch): Promise<boolean> {
    watch.running = true;
    try {
      const at = now().getTime();
      watch.due = watch.due.filter((t) => t > at);
      if (!deps.functions?.hosted) return false;
      const setup = await functionSetupOf(owner);
      const live = liveVersionOf(setup.registry);
      const kept = setup.hosted?.versions.find((v) => v.version === live);
      // Deployed again, rolled back, its registry replaced, or its watch over: nothing more to check here.
      if (live !== watch.version || !kept?.watchUntil || at >= Date.parse(kept.watchUntil)) {
        stopWatching(owner, watch);
        return false;
      }
      const signing = setup.keys.find((k) => k.id === setup.registry!.endpoint.signingKeyId);
      if (!signing) {
        stopWatching(owner, watch);
        return false;
      }
      const functionName = hostedFunctionName(owner);
      let ping = await pingHosted(watch.project, functionName, live, signing);
      if (ping === "broken") {
        await new Promise((resolve) => setTimeout(resolve, WATCH_RECHECK_MS));
        ping = await pingHosted(watch.project, functionName, live, signing);
      }
      if (ping === "broken") {
        const done = await rollBackBroken(owner, watch, live);
        // Ours (the platform, the previous version's ping found no answer): the same check again in a minute.
        if (!done && now().getTime() + MINUTE < watch.until) dueAt(watch, now().getTime() + MINUTE);
      }
      return true;
    } catch (err) {
      console.error(`[backend] hosting: the check after the deploy of ${owner} failed:`, err instanceof Error ? err.name : "error");
      return false;
    } finally {
      watch.running = false;
    }
  }

  /**
   * The version the check found broken, still live and in its watch, replaced by the version before it (`previousOf`)
   * when that one may go live and answers its own ping with its own key, or only marked when not; in one compare-and-set
   * of the settings row, so a deploy, a rollback or another instance's check since changes nothing here. True when it
   * is settled (done, or no longer this check's to do); false when it is to be tried again (ours, not the version's).
   */
  async function rollBackBroken(owner: string, watch: DeployWatch, version: string): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const setup = await functionSetupOf(owner);
      const live = liveVersionOf(setup.registry);
      const kept = setup.hosted?.versions.find((v) => v.version === live);
      if (live !== version || !kept?.watchUntil || !setup.record || !setup.hosted) {
        stopWatching(owner, watch);
        return true;
      }
      let reason: BrokenAfterDeployReason;
      let registry: FunctionRegistry | null = null;
      const previous = previousOf(setup.hosted, version);
      if (!setup.hosting) reason = "hosting_off";
      else if (!previous) reason = "no_previous_version";
      else {
        const platform = deps.functions?.platform;
        if (!platform) return false;
        let baseline: number;
        try {
          baseline = platformBaseline(platform);
        } catch {
          return false;
        }
        const back = rollbackHosted(setup.hosted, owner, previous.version, baseline, setup.hosting.signingKeyId);
        // The studio's floor first: what it marked never comes back, whatever the runtime says.
        if (!back.ok && back.problem === "below_rollback_floor") reason = "previous_below_floor";
        else if (!back.ok && back.problem === "below_baseline") reason = "previous_below_baseline";
        else if (!back.ok) {
          console.error(`[backend] hosting: ${owner} could not go back to version ${previous.version}: ${back.problem}`);
          return false;
        } else {
          const signing = setup.keys.find((k) => k.id === back.registry.endpoint.signingKeyId);
          const ping = signing ? await pingHosted(watch.project, hostedFunctionName(owner), previous.version, signing) : "broken";
          if (ping === "unavailable" || ping === "no_answer") return false;
          if (ping === "ok") {
            reason = "rolled_back";
            registry = back.registry;
          } else reason = "previous_check_failed";
        }
      }
      const at = now().toISOString();
      const rolledBackTo = registry ? previous!.version : null;
      const versions = markBroken(setup.hosted, version, { at, reason, rolledBackTo });
      const saved = await functionSettings.put(
        owner,
        settingsWith(owner, setup.record, { hostedVersions: JSON.stringify(versions), ...(registry ? { registry: JSON.stringify(registry) } : {}) }),
        { at, expected: setup.record.revision }
      );
      // Something changed since it was read: read again, and act only if the same version is still live and watched.
      if (!saved) continue;
      stopWatching(owner, watch);
      console.warn(`[backend] hosting: version ${version} of ${owner} failed its check after the deploy: ${reason}${rolledBackTo ? ` (version ${rolledBackTo} is live)` : ""}`);
      const change =
        rolledBackTo !== null
          ? { area: "hosting" as const, action: "rolled_back_automatically" as const, key: `live/${rolledBackTo}/from/${version}` }
          : { area: "hosting" as const, action: "check_failed" as const, key: `versions/${version}` };
      try {
        await configLog.append(owner, configRecord(watch.project, change, "purrnet"), MAX_CONFIG_RECORDS);
      } catch (err) {
        // Made all the same: the versions answer shows it, and the log says the record is missing.
        console.error("[backend] configuration history write failed (an automatic rollback):", err instanceof Error ? err.message : err);
      }
      // The studio is told, by this instance alone: its compare-and-set is the one that made the change. Kept
      // first, so a website that cannot take it now, or this instance stopping, loses nothing (`sendHostingNotices`, at
      // the end of this round of checks); what happened is done either way, and the versions answer and the history keep it.
      await keepHostingNotice(owner, {
        projectId: watch.project.projectId,
        scope: watch.project.scope,
        kind: change.action,
        brokenVersion: version,
        rolledBackTo,
        reason,
        at,
      });
      return true;
    }
    return false;
  }

  const noticeQueue = deps.functions?.noticeQueue ?? createMemoryHostingNoticeStore();
  /** After a failed try, how long until the next: 1, 5, 15, then every 60 minutes. */
  const NOTICE_RETRY_MINUTES = [1, 5, 15, 60];
  /** A notice not delivered this long after the rollback is given up: by then the studio has seen the versions answer. */
  const NOTICE_GIVE_UP_MS = 24 * 60 * MINUTE;
  /** How long one try holds its notice: far past the 5 s request, so no other instance sends it meanwhile. */
  const NOTICE_LEASE_MS = 2 * MINUTE;
  /** Notices tried per round; the rest wait for the next round (15 s later). */
  const MAX_NOTICES_AT_ONCE = 10;
  let sendingNotices = false;

  /**
   * Keeps a notice for the website, due now. Never with local identity (no website, no owner to mail: nothing is kept),
   * never thrown: a store that cannot keep it gets one try at once instead, as before there was a store.
   */
  async function keepHostingNotice(owner: string, notice: HostingNotice): Promise<void> {
    const website = deps.hostingNotices;
    if (!website) return;
    try {
      await noticeQueue.add(owner, notice, notice.at);
      return;
    } catch (err) {
      console.error(`[backend] hosting: the notice about version ${notice.brokenVersion} of ${owner} could not be kept; tried once now:`, err instanceof Error ? err.name : "error");
    }
    try {
      await website.send(notice);
    } catch (err) {
      console.warn(`[backend] hosting: the studio of ${owner} was not told about version ${notice.brokenVersion}:`, err instanceof Error ? err.name : "error");
    }
  }

  /**
   * Sends the website the notices that are due, any instance's: each claimed by one instance for its try
   * (the store's lease), sent again after 1, 5, 15 and then every 60 minutes while the website cannot take it, removed
   * once it took it, refused it, or a day after the rollback (warned). A resend the website already had is harmless: it
   * mails once per scope and broken version. Never throws: what fails stays kept for the next round.
   */
  async function sendHostingNotices(): Promise<void> {
    const website = deps.hostingNotices;
    if (!website || sendingNotices) return;
    sendingNotices = true;
    try {
      const at = now().getTime();
      const claims = await noticeQueue.claimDue(new Date(at).toISOString(), new Date(at + NOTICE_LEASE_MS).toISOString(), MAX_NOTICES_AT_ONCE);
      await Promise.all(claims.map((claim) => sendHostingNotice(website, claim)));
    } catch (err) {
      console.error("[backend] hosting: the notices waiting for the website could not be read:", err instanceof Error ? err.name : "error");
    } finally {
      sendingNotices = false;
    }
  }

  async function sendHostingNotice(website: HostingNotices, claim: HostingNoticeClaim): Promise<void> {
    const { notice } = claim;
    try {
      // Only a notice whose owner id its project and scope make again is sent: the website mails that project's owner.
      if (claim.ownerId !== scopedOwnerId(notice.projectId, notice.scope)) {
        await noticeQueue.finish(claim);
        return;
      }
      let outcome: string;
      try {
        outcome = await website.send(notice);
      } catch {
        outcome = "retry";
      }
      if (outcome === "delivered" || outcome === "refused") {
        await noticeQueue.finish(claim);
        return;
      }
      const at = now().getTime();
      const next = at + NOTICE_RETRY_MINUTES[Math.min(claim.attempts, NOTICE_RETRY_MINUTES.length - 1)] * MINUTE;
      if (next - Date.parse(notice.at) > NOTICE_GIVE_UP_MS) {
        await noticeQueue.finish(claim);
        console.warn(
          `[backend] hosting: gave up telling the studio of ${notice.projectId}/${notice.scope} about version ${notice.brokenVersion} ` +
            `(${notice.kind}) after ${claim.attempts + 1} tries over a day; the versions answer and the history still show it`
        );
        return;
      }
      await noticeQueue.retry(claim, new Date(next).toISOString());
    } catch (err) {
      // Left leased: the lease runs out and another round tries it again.
      console.error(`[backend] hosting: a notice about ${claim.ownerId} could not be updated:`, err instanceof Error ? err.name : "error");
    }
  }

  // The live check: outside the 10
  // minutes after a deploy, a hosted scope that had a real call in the last hour gets the same signed `_ping` as the
  // check after a deploy, about once a minute, on the same timer. Idle scopes are never woken. Two broken answers in a
  // row, a few seconds apart, tell the owner once (`broken_live`), with nothing rolled back: there is no new deploy to
  // undo, and the version before it may be just as broken by now. Not again until the scope answered healthy and broke
  // again. A timeout, a failure around the code or a refusal before it ran decides nothing.
  //
  // "In use" is this process's own memory of the hosted calls it made that may have run (`noteLiveCall`): no write per
  // call, nothing shared. With several instances each pings the scopes it served (a scope served by two is pinged by
  // both); the mark in `HostingLiveAlertStore`, set by one upsert, keeps the owner to one mail per breakage, and the
  // website's own key keeps a resend to one mail too. The pings are ours: like the check after a deploy's they go
  // straight to the platform (`pingHosted`), never through the call path, so they are never counted as the studio's
  // calls or hosted compute, nor seen in its analytics or logs.

  /** A scope is checked while its last real hosted call is this recent. */
  const LIVE_ACTIVE_MS = HOUR;
  /** How often a scope in use is pinged. */
  const LIVE_EVERY_MS = MINUTE;
  /** Scopes looked at per round (every 15 s); the rest, longest due first, wait for the next round. */
  const MAX_LIVE_CHECKS_AT_ONCE = 20;
  /** Scopes one process remembers as in use; the longest since its last call is forgotten first. */
  const MAX_LIVE_SCOPES = 5000;
  /**
   * How long this process trusts that a version it saw healthy has no mark, before a healthy answer clears it again
   * (another instance may have marked it since): at most one write per scope and instance in this time.
   */
  const LIVE_CLEAR_EVERY_MS = 10 * MINUTE;
  const liveAlerts = deps.functions?.liveAlerts ?? createMemoryHostingLiveAlertStore();

  interface LiveScope {
    project: ProjectContext;
    /** The last real hosted call of the scope that may have run, ms. */
    lastCallAt: number;
    nextPingAt: number;
    running: boolean;
    /** The version this process last saw answer its ping, and when it cleared that version's mark; null since a broken answer. */
    healthy: { version: string; clearedAt: number } | null;
  }
  /** The scopes this process served, by owner id, the most recently called last. */
  const liveScopes = new Map<string, LiveScope>();

  /** After a hosted call that may have run (a ping never is one): the scope is in use for the next hour. */
  function noteLiveCall(project: ProjectContext): void {
    const owner = project.ownerId;
    const at = now().getTime();
    const scope = liveScopes.get(owner) ?? { project, lastCallAt: at, nextPingAt: at, running: false, healthy: null };
    scope.lastCallAt = at;
    liveScopes.delete(owner);
    liveScopes.set(owner, scope);
    while (liveScopes.size > MAX_LIVE_SCOPES) liveScopes.delete(liveScopes.keys().next().value as string);
  }

  /** Nothing of the scope to check (paused, turned off, deleted, lapsed): left alone until a real call runs again. */
  function forgetLive(owner: string, scope?: LiveScope): void {
    if (scope === undefined || liveScopes.get(owner) === scope) liveScopes.delete(owner);
  }

  async function checkLiveScopes(): Promise<void> {
    if (!deps.functions?.hosted) return;
    const at = now().getTime();
    const due: [string, LiveScope][] = [];
    for (const [owner, scope] of liveScopes) {
      if (scope.running) continue;
      if (at - scope.lastCallAt >= LIVE_ACTIVE_MS) liveScopes.delete(owner);
      else if (scope.nextPingAt <= at) due.push([owner, scope]);
    }
    due.sort((a, b) => a[1].nextPingAt - b[1].nextPingAt);
    await Promise.all(due.slice(0, MAX_LIVE_CHECKS_AT_ONCE).map(([owner, scope]) => checkLive(owner, scope)));
  }

  /** One live check of a scope in use. Never throws: what fails is logged, and the scope is checked again in a minute. */
  async function checkLive(owner: string, scope: LiveScope): Promise<void> {
    scope.running = true;
    try {
      const at = now().getTime();
      scope.nextPingAt = at + LIVE_EVERY_MS;
      const setup = await functionSetupOf(owner);
      const live = liveVersionOf(setup.registry);
      const kept = setup.hosted?.versions.find((v) => v.version === live);
      // Hosting turned off, or no hosted version live: nothing of ours runs here.
      if (!setup.hosting || live === null || !kept) {
        forgetLive(owner, scope);
        return;
      }
      // In the 10 minutes after its deploy, the check after the deploy holds it.
      if (kept.watchUntil && at < Date.parse(kept.watchUntil)) {
        scope.nextPingAt = Date.parse(kept.watchUntil);
        return;
      }
      // A deleted project, a lapsed backend service, a month used up: none of its code runs, so none is checked.
      if (deps.functionAllowance) {
        const month = await deps.functionAllowance.check(scope.project.projectId);
        if (!month.allowed) {
          if ("deleted" in month || "lapsed" in month || "notServed" in month) forgetLive(owner, scope);
          return;
        }
        const compute = month.compute;
        if (compute && compute.used >= compute.limit && Date.parse(compute.resetsAt) > at) return;
      }
      const signing = setup.keys.find((k) => k.id === setup.registry!.endpoint.signingKeyId);
      if (!signing) return;
      const functionName = hostedFunctionName(owner);
      let ping = await pingHosted(scope.project, functionName, live, signing);
      if (ping === "broken") {
        await new Promise((resolve) => setTimeout(resolve, WATCH_RECHECK_MS));
        ping = await pingHosted(scope.project, functionName, live, signing);
      }
      // Refused before the code ran (paused by the operator, at capacity, gone): left alone until a real call runs.
      if (ping === "unavailable") forgetLive(owner, scope);
      else if (ping === "ok") await liveHealthy(owner, scope, live);
      else if (ping === "broken") await liveBroken(owner, scope, kept);
    } catch (err) {
      console.error(`[backend] hosting: the live check of ${owner} failed; it is tried again in a minute:`, err instanceof Error ? err.name : "error");
    } finally {
      scope.running = false;
    }
  }

  async function liveHealthy(owner: string, scope: LiveScope, version: string): Promise<void> {
    const at = now().getTime();
    if (scope.healthy?.version === version && at - scope.healthy.clearedAt < LIVE_CLEAR_EVERY_MS) return;
    await liveAlerts.clear(owner, version);
    scope.healthy = { version, clearedAt: at };
  }

  /**
   * The live version answered broken twice in a row: marked, and the instance whose mark it is records it and tells the
   * studio; a version already marked (by this or another instance) is not told again.
   */
  async function liveBroken(owner: string, scope: LiveScope, kept: HostedVersion): Promise<void> {
    const version = kept.version;
    const seenHealthy = scope.healthy?.version === version;
    scope.healthy = null;
    // The check after its deploy reported this version broken already (it stayed live): told again only once this
    // process saw it healthy since.
    if (kept.brokenAfterDeploy && !seenHealthy) return;
    const since = now().toISOString();
    if (!(await liveAlerts.mark(owner, version, since))) return;
    console.warn(`[backend] hosting: live version ${version} of ${owner} failed two test calls in a row; nothing was rolled back, the studio is told`);
    try {
      await configLog.append(owner, configRecord(scope.project, { area: "hosting", action: "live_check_failed", key: `versions/${version}` }, "purrnet"), MAX_CONFIG_RECORDS);
    } catch (err) {
      console.error("[backend] configuration history write failed (a live check):", err instanceof Error ? err.message : err);
    }
    await keepHostingNotice(owner, {
      projectId: scope.project.projectId,
      scope: scope.project.scope,
      kind: "broken_live",
      brokenVersion: version,
      rolledBackTo: null,
      reason: "live_check_failed",
      at: since,
    });
  }

  /** `replaces`: the live version a deploy or rollback was made against, or null for none. */
  function readReplaces(value: unknown): string | null {
    if (value === null) return null;
    if (typeof value === "string" && HOSTED_VERSION_RE.test(value)) return value;
    throw new HttpError(400, "replaces must name the live version this replaces, or be null when none is live", { code: "invalid_replaces", field: "replaces" });
  }

  function deployReplaced(live: string | null): HttpError {
    return new HttpError(409, "The live version is not the one this replaces: someone deployed or rolled back since. Nothing was changed.", {
      code: "deploy_replaced",
      live,
    });
  }

  /**
   * `/api/admin/functions/hosting`: whether PurrNet hosts the scope's functions and who may deploy them. The admin key
   * alone: this is what moves a scope from a studio's endpoint to hosted code. Turning it on makes the
   * scope's hosted signing key, which no route answers; turning it off stops deploys and rollbacks, and
   * the live version keeps answering until the admin key sets another registry.
   */
  async function hostingAdmin(request: Request, project: ProjectContext, key: Buffer): Promise<Response> {
    const owner = project.ownerId;
    const at = now().toISOString();
    if (request.method === "GET") {
      queryOf(request, []);
      return json(hostingView(await functionSetupOf(owner)));
    }
    if (request.method === "PUT") {
      const body = await readJsonObject(request, limits.maxJsonBodyBytes);
      onlyFields(body, ["deployFrom", "rollbackFloor"]);
      // `rollbackFloor` absent: unchanged; null: none; a kept version's number: no rollback goes below it.
      const floorAsked = Object.hasOwn(body, "rollbackFloor");
      if (body.deployFrom === undefined && !floorAsked) {
        throw new HttpError(400, 'Send deployFrom ("editor", "github" or "both"), rollbackFloor (a kept version, or null), or both', {
          code: "invalid_hosting",
          field: "deployFrom",
        });
      }
      if (body.deployFrom !== undefined && !isDeploySource(body.deployFrom)) {
        throw new HttpError(400, 'deployFrom must be "editor", "github" or "both"', { code: "invalid_hosting", field: "deployFrom" });
      }
      if (floorAsked && body.rollbackFloor !== null && (typeof body.rollbackFloor !== "string" || !HOSTED_VERSION_RE.test(body.rollbackFloor))) {
        throw new HttpError(400, "rollbackFloor must be the number of a kept version as a string (GET /api/admin/functions/hosting lists them), or null for none", {
          code: "invalid_hosting",
          field: "rollbackFloor",
        });
      }
      const setup = await functionSetupOf(owner);
      // The floor alone takes a scope with hosting on, its setting unchanged; off, rollbacks are refused anyway.
      const floorOnly = !isDeploySource(body.deployFrom);
      if (floorOnly && (!setup.hosting || !setup.record)) throw hostingNotEnabled();
      const floor = floorAsked ? rollbackFloorChange(setup.hosted, body.rollbackFloor as string | null) : null;
      if (!isDeploySource(body.deployFrom)) {
        if (!floor || !setup.record) return json(hostingView(setup));
        const saved = await functionSettings.put(owner, settingsWith(owner, setup.record, { hostedVersions: JSON.stringify(floor.versions) }), {
          at,
          expected: setup.record.revision,
        });
        if (!saved) throw new HttpError(409, "The function settings changed while this saved them; nothing was changed: send it again", { code: "settings_changed" });
        await recordFloorChange(request, project, floor);
        return json(hostingView({ ...setup, hosted: floor.versions }));
      }
      let keys = setup.keys;
      // Turned on again, hosting keeps the key its newest kept version was built with (when the scope still holds it), so
      // turning hosting off and on makes no new key: kept versions and new ones share it.
      let signingKeyId =
        setup.hosting?.signingKeyId ??
        setup.hosted?.versions.map((v) => v.signingKeyId).find((id) => id !== undefined && keys.some((k) => k.id === id));
      if (!signingKeyId) {
        if (keys.length >= MAX_SIGNING_KEYS) {
          throw new HttpError(409, `A scope holds at most ${MAX_SIGNING_KEYS} signing keys, and hosting needs one of its own: remove one that is not in use first`, {
            code: "too_many_signing_keys",
            limit: MAX_SIGNING_KEYS,
          });
        }
        const made = newSigningKey(at);
        keys = [...keys, made];
        signingKeyId = made.id;
      }
      // The moment a scope becomes hosted is the one its place under the website's limits is taken; changing who may
      // deploy to a scope already hosted takes none. A scope turned off while a version kept serving still holds its
      // place, under the reservation it kept: asked again with it, nothing new is taken.
      let reservation = setup.hosting?.reservation ?? setup.keptPlace?.reservation ?? null;
      /** A place this request took itself: the only one it may give back if its save fails. */
      let taken: string | null = null;
      const admission = setup.hosting ? null : deps.hostingAdmission;
      if (admission) {
        const asked = setup.keptPlace?.reservation ?? hostingReservation();
        reservation = await admitHosting(admission, project, asked);
        if (setup.keptPlace === null && reservation === asked) taken = asked;
      }
      const allowedHosts = setup.hosting?.allowedHosts;
      const hosting: HostingSetting = { deployFrom: body.deployFrom, signingKeyId, reservation, ...(allowedHosts ? { allowedHosts } : {}) };
      const saved = await functionSettings
        .put(
          owner,
          settingsWith(owner, setup.record, {
            hosting: JSON.stringify(hosting),
            ...(keys !== setup.keys ? { signingKeys: sealText(key, signingKeysContext(owner), JSON.stringify(keys)) } : {}),
            ...(floor ? { hostedVersions: JSON.stringify(floor.versions) } : {}),
          }),
          { at, expected: setup.record?.revision ?? null }
        )
        .catch(async (err) => {
          if (taken) await giveBackUnlessHeld(project, taken);
          throw err;
        });
      if (!saved) {
        if (taken) await giveBackUnlessHeld(project, taken);
        throw new HttpError(409, "The function settings changed while this saved them; nothing was changed: send it again", { code: "settings_changed" });
      }
      console.log(`[backend] admin: PurrNet hosting of ${owner} set to deploys from ${hosting.deployFrom}`);
      await recordChange(request, project, owner, { area: "hosting", action: setup.hosting ? "replaced" : "created", key: "setting" });
      if (floor) await recordFloorChange(request, project, floor);
      return json(hostingView({ ...setup, hosting, ...(floor ? { hosted: floor.versions } : {}) }));
    }
    if (request.method === "DELETE") {
      await readNoFields(request);
      const setup = await functionSetupOf(owner);
      if (!setup.record || !setup.hosting) return json({ deleted: false, ...hostingView(setup) });
      // A live hosted version keeps answering, so it keeps the scope's place under the limits until the admin key sets
      // another registry (or removes it); with none live, the place goes now.
      const serving = liveVersionOf(setup.registry) !== null;
      const saved = await functionSettings.put(owner, settingsWith(owner, setup.record, { hosting: serving ? keptHosting(setup.hosting.reservation) : null }), {
        at,
        expected: setup.record.revision,
      });
      if (!saved) throw new HttpError(409, "The function settings changed while this saved them; nothing was changed: send it again", { code: "settings_changed" });
      if (!serving) await deps.hostingAdmission?.release(project.projectId, project.scope, setup.hosting.reservation);
      console.log(`[backend] admin: PurrNet hosting of ${owner} turned off`);
      await recordChange(request, project, owner, { area: "hosting", action: "deleted", key: "setting" });
      return json({ deleted: true, ...hostingView({ ...setup, hosting: null }) });
    }
    throw methodNotAllowed("GET", "PUT", "DELETE");
  }

  /**
   * `/api/admin/functions/hosts`: the hosts the scope's hosted functions may reach besides the backend, a game server
   * provider's API for example. The admin key alone, so whoever may deploy code never decides where it can send what it
   * holds. Exact names, port 443, through the proxy; a change holds from the next call.
   */
  async function allowedHostsAdmin(request: Request, project: ProjectContext): Promise<Response> {
    const owner = project.ownerId;
    const view = (hosts: string[]) => json({ hosts, limit: MAX_ALLOWED_HOSTS });
    if (request.method === "GET") {
      queryOf(request, []);
      return view((await functionSetupOf(owner)).hosting?.allowedHosts ?? []);
    }
    if (request.method !== "PUT") throw methodNotAllowed("GET", "PUT");
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["hosts"]);
    if (!Array.isArray(body.hosts)) {
      throw new HttpError(400, 'hosts must be a list of host names, such as ["api.example.com"]; [] for none', { code: "invalid_host", field: "hosts" });
    }
    if (body.hosts.length > MAX_ALLOWED_HOSTS) {
      throw new HttpError(400, `A scope allows at most ${MAX_ALLOWED_HOSTS} hosts`, { code: "too_many_hosts", field: "hosts", limit: MAX_ALLOWED_HOSTS });
    }
    const hosts = body.hosts.map((host: unknown, index: number) => {
      if (typeof host !== "string" || !isAllowableHost(host) || egressHostsFor(functionsPublicUrl).includes(host)) {
        throw new HttpError(
          400,
          `hosts[${index}] must be one exact host name in lower case, such as "api.example.com": no https://, port, path, * or ` +
            `address, at most ${MAX_ALLOWED_HOST_LENGTH} characters, and not one of PurrNet's own`,
          { code: "invalid_host", field: `hosts[${index}]` }
        );
      }
      return host;
    });
    if (new Set(hosts).size !== hosts.length) throw new HttpError(400, "hosts names a host twice", { code: "invalid_host", field: "hosts" });
    const setup = await functionSetupOf(owner);
    if (!setup.record || !setup.hosting) throw hostingNotEnabled();
    const { allowedHosts: before = [], ...rest } = setup.hosting;
    const hosting: HostingSetting = hosts.length > 0 ? { ...rest, allowedHosts: hosts } : rest;
    const saved = await functionSettings.put(owner, settingsWith(owner, setup.record, { hosting: JSON.stringify(hosting) }), {
      at: now().toISOString(),
      expected: setup.record.revision,
    });
    if (!saved) throw new HttpError(409, "The function settings changed while this saved them; nothing was changed: send it again", { code: "settings_changed" });
    console.log(`[backend] admin: hosted functions of ${owner} may reach ${hosts.length === 0 ? "the backend alone" : hosts.join(", ")} (was ${before.length === 0 ? "the backend alone" : before.join(", ")})`);
    await recordChange(request, project, owner, { area: "hosting", action: "replaced", key: "allowed-hosts" });
    return view(hosts);
  }

  /**
   * The studio's allowed hosts for one call: those of a function only servers may call. One players may call reaches the
   * backend alone, so a player's call sends nothing anywhere (a studio's own event rule may still call a servers-only
   * one).
   */
  function allowedHostsFor(fn: FunctionDefinition, record: FunctionSettingsRecord | null): string[] {
    if (callersOf(fn) !== "servers" || !record?.hosting) return [];
    return readHostingRecord(record.hosting).setting?.allowedHosts ?? [];
  }

  /**
   * The kept versions with the rollback floor the admin key asked for ("never roll back past this"), or null
   * when nothing changes. Only a kept version can be the floor: one the studio has seen run.
   */
  function rollbackFloorChange(hosted: HostedVersions | null, asked: string | null): { versions: HostedVersions; from: string | null; to: string | null } | null {
    const from = hosted?.rollbackFloor ?? null;
    if (asked !== null && !hosted?.versions.some((v) => v.version === asked)) {
      throw new HttpError(404, `No kept version ${asked} in this scope: the rollback floor must be one of the kept versions (GET /api/admin/functions/hosting lists them)`, {
        code: "version_not_kept",
        field: "rollbackFloor",
      });
    }
    if (!hosted || asked === from) return null;
    return { versions: withRollbackFloor(hosted, asked), from, to: asked };
  }

  /** The history's record of a floor set, moved or cleared: by the admin key that did it. */
  async function recordFloorChange(request: Request, project: ProjectContext, floor: { from: string | null; to: string | null }): Promise<void> {
    const action = floor.to === null ? "deleted" : floor.from === null ? "created" : "replaced";
    console.log(`[backend] admin: the rollback floor of ${project.ownerId} is ${floor.to ?? "none"} (was ${floor.from ?? "none"})`);
    await recordChange(request, project, project.ownerId, { area: "hosting", action, key: `rollback-floor/${floor.to ?? floor.from}` });
  }

  /** A new reservation id for a place under the website's hosting limits (`HostingAdmission`). */
  function hostingReservation(): string {
    return `hr_${randomBytes(16).toString("base64url")}`;
  }

  /**
   * After a failed save, gives back the place this request took, unless the scope's stored hosting names it after all (a
   * save that answered an error but landed). A row that cannot be read keeps the place: counted too long is the safe side.
   */
  async function giveBackUnlessHeld(project: ProjectContext, reservation: string): Promise<void> {
    try {
      const record = await functionSettings.get(project.ownerId);
      const stored = record?.hosting ? readHostingRecord(record.hosting) : null;
      if (stored?.setting?.reservation === reservation || stored?.kept?.reservation === reservation) return;
    } catch {
      console.warn(`[backend] hosting limits: the place of ${project.ownerId} is kept: its settings could not be read after a failed save`);
      return;
    }
    await deps.hostingAdmission?.release(project.projectId, project.scope, reservation);
  }

  /** The scope's place under the website's hosting limits, or the refusal; an answer we cannot get refuses too (503). */
  async function admitHosting(admission: HostingAdmission, project: ProjectContext, reservation: string): Promise<string | null> {
    let verdict;
    try {
      verdict = await admission.admit(project.projectId, project.scope, reservation);
    } catch (err) {
      console.error(`[backend] hosting limits could not be read for ${project.ownerId}:`, err instanceof Error ? err.message : "error");
      throw hostingUnavailable();
    }
    if (verdict.admitted) return verdict.reservation;
    if ("busy" in verdict) {
      throw new HttpError(409, "Another request is turning PurrNet hosting on for this scope right now; nothing was changed: look again in a moment", {
        code: "hosting_turning_on",
      });
    }
    if (verdict.limit === "hosting_suspended") {
      throw new HttpError(
        403,
        "PurrNet hosting is suspended for this project or its owner's account, so it cannot be turned on; nothing was " +
          `changed. ${capitalized(supportLine(support))} to have it looked at and lifted`,
        { code: "hosting_suspended" }
      );
    }
    if (verdict.limit === "account_too_new") {
      throw new HttpError(
        403,
        `PurrNet hosting opens ${verdict.allowed} hours after the project owner's account was created, for a project on ` +
          "Free; nothing was turned on. Turn it on again once the account is that old, or put the project on a plan",
        { code: "hosting_account_too_new", hours: verdict.allowed }
      );
    }
    const what = verdict.limit === "scopes_per_project" ? "hosted scopes in one project" : "hosted projects in a free account";
    throw new HttpError(403, `PurrNet hosting allows at most ${verdict.allowed} ${what}; turn hosting off somewhere else first`, {
      code: "hosting_limit_reached",
      limit: verdict.limit,
      allowed: verdict.allowed,
    });
  }

  /** `/api/hosting/<operation>`: each takes a hosting grant for exactly that operation (and deploy a GitHub deploy too). */
  async function hostingRoute(request: Request, operation: string): Promise<Response> {
    if (operation === "deploy") return hostingDeploy(request);
    if (operation === "rollback") return hostingRollback(request);
    if (operation === "versions") {
      const project = await requireHostingGrant(request, "versions");
      if (request.method !== "GET") throw methodNotAllowed("GET");
      queryOf(request, []);
      requireFunctions();
      return json(hostingView(await functionSetupOf(project.ownerId)));
    }
    if (operation === "logs") return hostingLogs(request);
    throw new HttpError(404, "Not found");
  }

  /**
   * `POST /api/hosting/deploy {files, replaces}`: a member's hosting grant, or a trusted GitHub deploy, as the scope's
   * setting allows. The source is bounded here, compiled and published by the platform, pinged, and made live by one
   * compare-and-set of the registry and kept versions. Nothing is live until that save.
   */
  async function hostingDeploy(request: Request): Promise<Response> {
    let project: ProjectContext;
    let from: "editor" | "github";
    if (request.headers.has("x-purr-deploy")) {
      project = await requireDeployToken(request);
      from = "github";
    } else {
      project = await requireHostingGrant(request, "deploy");
      from = "editor";
    }
    if (request.method !== "POST") throw methodNotAllowed("POST");
    requireFunctions();
    const owner = project.ownerId;
    const body = await readJsonObject(request, MAX_DEPLOY_BODY_BYTES);
    onlyFields(body, ["files", "replaces"]);
    const replaces = readReplaces(body.replaces);
    const source = checkSource(body.files);
    if (!source.ok) throw new HttpError(400, `The source is not one to deploy: ${source.field}: ${source.message}`, { code: "invalid_source", field: source.field });

    const setup = await functionSetupOf(owner);
    if (!setup.hosting || !setup.record) throw hostingNotEnabled();
    if (!mayDeploy(setup.hosting, from)) {
      throw new HttpError(403, `This scope takes deploys from ${setup.hosting.deployFrom === "editor" ? "the editor" : "GitHub"} only: the project's owner changes it on the dashboard (Backend, Cloud code, Hosted versions)`, {
        code: "deploy_source_not_allowed",
      });
    }
    const live = liveVersionOf(setup.registry);
    if (replaces !== live) throw deployReplaced(live);
    const platform = deps.functions?.platform;
    if (!platform || !deps.functions?.hosted) throw hostingUnavailable();
    const baseline = platformBaseline(platform);
    // The same source at the current baseline is the version already live: a replay inside the grant's minute, or a
    // second click, changes nothing and builds nothing.
    const liveKept = setup.hosted?.versions.find((v) => v.version === live);
    if (liveKept && liveKept.sourceSha256 === source.sha256 && liveKept.baseline >= baseline) {
      return json({ version: live, sourceSha256: source.sha256, unchanged: true, ...hostingView(setup) });
    }
    await spend(`hosting-deploys:${owner}`, HOSTED_DEPLOYS_PER_HOUR, 1, HOUR);
    await spendHostedDeploys(owner);
    const signing = setup.keys.find((k) => k.id === setup.hosting!.signingKeyId)!;
    const functionName = hostedFunctionName(owner);

    // Noted before the platform is asked: the deployer may make the
    // scope's function and answer "preparing" (or fail) before any version is saved, and until a saved version names
    // it, this note is what keeps it in `hostedOwners`, so a purged project's teardown deletes it and the sweep keeps
    // it. It stays through every failure that may follow the function's making, and goes once versions are saved.
    const pendingAt = now().toISOString();
    const pendingBefore = await functionSettings.markHostedPending(owner, pendingAt);
    let published;
    try {
      published = await platform.publish({ functionName, files: source.files, sourceSha256: source.sha256, signingKey: { id: signing.id, secret: signing.secret } });
    } catch (err) {
      console.error(`[backend] a deploy of ${owner} could not be published:`, err instanceof HostingPlatformError ? err.message : "error");
      throw hostingUnavailable();
    }
    if (!published.ok && "preparing" in published) {
      throw new HttpError(
        503,
        "PurrNet is still setting up hosting for this scope: a scope's first deploy takes up to about 5 minutes. Nothing was changed. The PurrBackend window deploys again by itself; anywhere else, deploy again in a minute.",
        { code: "hosting_preparing" },
        { "retry-after": String(HOSTING_PREPARING_RETRY_SECONDS) }
      );
    }
    if (!published.ok) {
      // The deployer builds before it makes the function, so a failed build made nothing; with no earlier deploy
      // pending, nothing of this scope's function can exist unnamed and the note goes (only this deploy's own note).
      if (pendingBefore === null) await functionSettings.clearHostedPending(owner, pendingAt);
      throw new HttpError(400, "The functions did not build; nothing was changed. problems lists each file, line and compiler message", {
        code: "build_failed",
        problems: boundedProblems(published.problems, source.files),
      });
    }
    const version = published.version;
    const at = now().toISOString();
    const change = deployHosted(
      setup.hosted,
      owner,
      {
        version,
        functions: published.functions,
        sourceSha256: source.sha256,
        baseline: published.baseline,
        ...(published.timeoutSeconds === undefined ? {} : { timeoutSeconds: published.timeoutSeconds }),
      },
      at,
      signing.id
    );
    if (!change.ok) {
      await deleteHostedVersions(platform, functionName, [version]);
      // Our own compile's functions failing our own schema says something about the source (a name, a bound): the
      // studio's to fix. A version number or a build that does not read is the platform misbehaving: ours.
      if (change.problem === "invalid_functions") throw invalidFunctions(change.problems);
      console.error(`[backend] a deploy of ${owner} was refused: ${change.problem}`);
      throw hostingUnavailable();
    }
    const ping = await pingHosted(project, functionName, version, signing);
    if (ping !== "ok") {
      await deleteHostedVersions(platform, functionName, [version]);
      if (ping === "unavailable") throw hostingUnavailable();
      throw new HttpError(400, "The new version did not answer the backend's signed test call (it failed to load, or threw while starting); nothing was changed and the live version stays", {
        code: "hosted_check_failed",
      });
    }
    const saved = await functionSettings.put(
      owner,
      settingsWith(owner, setup.record, { registry: JSON.stringify(change.registry), hostedVersions: JSON.stringify(change.versions) }),
      { at, expected: setup.record.revision }
    );
    if (!saved) {
      await deleteHostedVersions(platform, functionName, [version]);
      throw new HttpError(409, "The function settings changed while this deployed; nothing was changed: send it again", { code: "settings_changed" });
    }
    // The saved versions name the function now.
    await functionSettings.clearHostedPending(owner);
    // This instance checks it at 1, 3 and 9 minutes; an instance serving its calls learns of the watch from the row.
    watchDeploy(project, version, Date.parse(at), Date.parse(at) + HOSTED_WATCH_MS);
    await reconcileHostedVersions(platform, functionName, change.versions.versions.map((v) => v.version), change.dropped);
    console.log(`[backend] hosting: version ${version} of ${owner} is live (from ${from})`);
    await recordChange(request, project, owner, { area: "hosting", action: live ? "replaced" : "created", key: `versions/${version}/${source.sha256}` });
    return json({ version, sourceSha256: source.sha256, ...hostingView({ registry: change.registry, hosted: change.versions, hosting: setup.hosting }) });
  }

  /** Counts a deploy against the scope's UTC day and month; past either, 429 `hosting_deploy_limit`. */
  async function spendHostedDeploys(owner: string): Promise<void> {
    const at = now().getTime();
    const day = new Date(at).toISOString().slice(0, 10);
    const dayResets = new Date(Date.parse(`${day}T00:00:00.000Z`) + 24 * HOUR).toISOString();
    const month = utcMonth(at);
    const periods = [
      { period: "day", subject: `hosting-deploys-day:${owner}:${day}`, limit: HOSTED_DEPLOYS_PER_DAY, windowMs: 25 * HOUR, resetsAt: dayResets },
      { period: "month", subject: `hosting-deploys-month:${owner}:${month.key}`, limit: HOSTED_DEPLOYS_PER_MONTH, windowMs: 32 * 24 * HOUR, resetsAt: month.resetsAt },
    ] as const;
    for (const p of periods) {
      const decision = await limiter.check(p.subject, p.limit, p.windowMs, 1);
      if (!decision.limited) continue;
      const retryAfter = Math.max(1, Math.ceil((Date.parse(p.resetsAt) - at) / 1000));
      throw new HttpError(
        429,
        `This scope has made its ${p.limit} deploys a ${p.period} (UTC), the most PurrNet hosting builds for one scope; ` +
          `nothing was built or changed. Deploys work again at ${p.resetsAt}. Test locally in the editor between deploys`,
        { code: "hosting_deploy_limit", limit: p.limit, period: p.period, resetsAt: p.resetsAt, retry_after_seconds: retryAfter },
        { "retry-after": String(retryAfter) }
      );
    }
  }

  function rollbackCheckFailed(): HttpError {
    return new HttpError(
      409,
      "That version did not answer the backend's signed test call with the key it was built with, so it was not made live; nothing was changed and the live version stays. Deploy instead",
      { code: "rollback_check_failed" }
    );
  }

  /** `POST /api/hosting/rollback {version, replaces}`: the scope back on a kept version, never one below the baseline. */
  async function hostingRollback(request: Request): Promise<Response> {
    const project = await requireHostingGrant(request, "rollback");
    if (request.method !== "POST") throw methodNotAllowed("POST");
    requireFunctions();
    const owner = project.ownerId;
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["version", "replaces"]);
    if (typeof body.version !== "string" || !HOSTED_VERSION_RE.test(body.version)) {
      throw new HttpError(400, "version must be the number of a kept version, as GET /api/hosting/versions lists them", { code: "invalid_version", field: "version" });
    }
    const replaces = readReplaces(body.replaces);
    const setup = await functionSetupOf(owner);
    if (!setup.hosting || !setup.record) throw hostingNotEnabled();
    const live = liveVersionOf(setup.registry);
    if (replaces !== live) throw deployReplaced(live);
    const platform = deps.functions?.platform;
    if (!platform) throw hostingUnavailable();
    const baseline = platformBaseline(platform);
    const back = setup.hosted ? rollbackHosted(setup.hosted, owner, body.version, baseline, setup.hosting.signingKeyId) : { ok: false as const, problem: "version_not_kept" as const };
    if (!back.ok) {
      if (back.problem === "version_not_kept") throw new HttpError(404, "No such kept version in this scope", { code: "version_not_kept" });
      if (back.problem === "below_rollback_floor") {
        const floor = setup.hosted!.rollbackFloor!;
        throw new HttpError(
          409,
          `Version ${body.version} is older than this scope's rollback floor, version ${floor} (rollbackFloor: never roll back past it), so it ` +
            "cannot go live again; nothing was changed. Roll back to that version or a newer one, or deploy a fix. The floor is set " +
            "with the admin key (the dashboard, or PUT /api/admin/functions/hosting)",
          { code: "below_rollback_floor", rollbackFloor: floor }
        );
      }
      if (back.problem === "below_baseline") {
        throw new HttpError(409, "That version was built on a runtime since replaced for its safety, and cannot go live again: deploy instead", { code: "below_baseline" });
      }
      // A kept version whose functions no longer validate: ours to look at.
      console.error(`[backend] a rollback of ${owner} to ${body.version} was refused: ${back.problem}`);
      throw functionSettingsUnreadable();
    }
    // The version answers its signed ping with the key it was built with before any call goes to it:
    // a package that does not take that key, or no longer loads, never goes live.
    const keyId = back.registry.endpoint.signingKeyId;
    const signing = setup.keys.find((k) => k.id === keyId);
    if (!signing) {
      console.error(`[backend] a rollback of ${owner} to ${body.version} was refused: its signing key is gone`);
      throw rollbackCheckFailed();
    }
    if (!deps.functions?.hosted) throw hostingUnavailable();
    const ping = await pingHosted(project, hostedFunctionName(owner), body.version, signing);
    if (ping === "unavailable") throw hostingUnavailable();
    if (ping !== "ok") throw rollbackCheckFailed();
    // A member's rollback ends the check after a deploy: the backend never undoes a version a person chose.
    const versions = setup.hosted ? JSON.stringify(endWatch(setup.hosted)) : setup.record.hostedVersions;
    const saved = await functionSettings.put(owner, settingsWith(owner, setup.record, { registry: JSON.stringify(back.registry), hostedVersions: versions }), {
      at: now().toISOString(),
      expected: setup.record.revision,
    });
    if (!saved) throw new HttpError(409, "The function settings changed while this rolled back; nothing was changed: send it again", { code: "settings_changed" });
    console.log(`[backend] hosting: ${owner} rolled back to version ${body.version}`);
    await recordChange(request, project, owner, { area: "hosting", action: "replaced", key: `live/${body.version}` });
    return json(hostingView({ registry: back.registry, hosted: setup.hosted, hosting: setup.hosting }));
  }

  /**
   * `GET /api/hosting/logs[?limit=&player=]`: what the scope's hosted calls logged, newest first, across its players
   * (or one player's), each with its player id (null for a call for nobody). Players' data: read with the
   * logs grant only, never an admin key, and each member's reading recorded in the history once an hour. Lines are
   * partly written by players: shown as text, never rendered.
   */
  async function hostingLogs(request: Request): Promise<Response> {
    const project = await requireHostingGrant(request, "logs");
    if (request.method !== "GET") throw methodNotAllowed("GET");
    const owner = project.ownerId;
    const query = queryOf(request, ["limit", "player"]);
    const limitText = query.get("limit");
    const limit = limitText === null ? DEFAULT_LOG_LIMIT : /^[0-9]{1,3}$/.test(limitText) ? Number(limitText) : NaN;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LOGS_PER_SUBJECT) {
      throw new HttpError(400, `limit must be a whole number from 1 to ${MAX_LOGS_PER_SUBJECT}`, { code: "invalid_limit", field: "limit" });
    }
    const player = query.get("player");
    if (player !== null && !PLAYER_ID_RE.test(player)) {
      throw new HttpError(400, "Invalid player id: expected <provider>:<id>, e.g. steam:76561198000000000", { code: "invalid_player_id" });
    }
    const entries =
      player === null ? await functionLogs.recent(owner, limit) : (await functionLogs.list(owner, player, limit)).map((e) => ({ ...e, playerId: player }));
    const reader = `${owner}\n${actors.get(request)?.label ?? ""}`;
    const lastRecorded = logReadsRecorded.get(reader);
    if (lastRecorded === undefined || now().getTime() - lastRecorded >= LOG_READ_RECORD_MS) {
      await recordChange(request, project, owner, { area: "hosting", action: "read", key: "logs" });
      logReadsRecorded.delete(reader);
      logReadsRecorded.set(reader, now().getTime());
      while (logReadsRecorded.size > MAX_LOG_READERS_REMEMBERED) logReadsRecorded.delete(logReadsRecorded.keys().next().value as string);
    }
    return json({
      logs: entries.map((e) => ({
        playerId: e.playerId === SERVER_CALLS_SUBJECT ? null : e.playerId,
        callId: e.callId,
        function: e.function,
        at: e.at,
        outcome: e.outcome,
        lines: e.lines,
      })),
    });
  }

  /** `/api/admin/functions/github`: which GitHub workflows may deploy (`src/functions/deploy.ts`). Admin key only. */
  async function deployTrustAdmin(request: Request, project: ProjectContext, key: Buffer): Promise<Response> {
    const owner = project.ownerId;
    const at = now().toISOString();
    const setup = await functionSetupOf(owner);
    const view = (trust: DeployTrust | null) => ({ trust, schema: "/api/schema/functions/github" });
    if (request.method === "GET") {
      queryOf(request, []);
      return json(view(setup.trust));
    }
    let trust: DeployTrust | null = null;
    if (request.method === "PUT") {
      const checked = validateDeployTrust(await readJsonObject(request, limits.maxJsonBodyBytes));
      if (!checked.ok) {
        const [first] = checked.problems;
        throw new HttpError(400, `The deploy trust is not valid: ${first.path || "/"}: ${first.message}`, {
          code: "invalid_deploy_trust",
          problems: checked.problems,
          schema: "/api/schema/functions/github",
        });
      }
      trust = checked.trust;
    } else if (request.method === "DELETE") {
      await readNoFields(request);
      if (!setup.trust) return json({ deleted: false, ...view(null) });
    } else {
      throw methodNotAllowed("GET", "PUT", "DELETE");
    }
    const saved = await functionSettings.put(owner, settingsWith(owner, setup.record, { deployTrust: trust === null ? null : JSON.stringify(trust) }), {
      at,
      expected: setup.record?.revision ?? null,
    });
    if (!saved) throw new HttpError(409, "The function settings changed while this saved them; nothing was changed: send it again", { code: "settings_changed" });
    console.log(`[backend] admin: the GitHub deploy trust of ${owner} was ${trust === null ? "removed" : "replaced"}`);
    await recordChange(request, project, owner, {
      area: "functions",
      action: trust === null ? "deleted" : setup.trust ? "replaced" : "created",
      key: "github",
    });
    return trust === null ? json({ deleted: true, ...view(null) }) : json(view(trust));
  }

  // --- calling a function: POST /api/functions/<name> ---

  /** Where a function reaches this service back with its grant: told to it in each call. */
  const functionsPublicUrl = deps.functions?.publicUrl ?? deps.payments?.publicUrl ?? null;
  /** A failure of the endpoint this many times in a row leaves it alone for BREAKER_OPEN_MS. */
  const BREAKER_FAILURES = 5;
  const BREAKER_OPEN_MS = 30_000;
  const MAX_BREAKER_ENTRIES = 10_000;
  /** What a function may name as its refusal: the studio's own code, passed to the game as it is. */
  const FUNCTION_ERROR_RE = /^[a-z][a-z0-9_]{0,63}$/;
  /** Room in the endpoint's answer for `{"result": ...}` around the result itself. */
  const RESULT_ENVELOPE_BYTES = 1024;
  /** A grant outlives its call's timeout by this much, for the function's last write. */
  const GRANT_SLACK_MS = 5_000;
  /** How many of the consecutive failures that leave an endpoint alone one player's calls may be. */
  const BREAKER_FAILURES_PER_PLAYER = 2;
  /**
   * Consecutive failures per endpoint (owner and URL) on this instance, how many of them each player's calls were,
   * and until when it is left alone.
   */
  const endpointHealth = new Map<string, { failures: number; byPlayer: Map<string, number>; openUntil: number }>();

  function functionFailed(): HttpError {
    return new HttpError(
      502,
      "The function failed, could not be reached, or answered something that is not { result } or { error }. Check the function's logs",
      { code: "function_failed" }
    );
  }

  /**
   * A call refused without calling, because the endpoint (a hosted version: that version) failed `BREAKER_FAILURES`
   * calls in a row and this instance leaves it alone until `openUntil`. Its own code: nothing failed this time.
   */
  function functionBackingOff(name: string, hostedVersion: string | null, openUntil: number, at: number): HttpError {
    const seconds = Math.max(1, Math.ceil((openUntil - at) / 1000));
    const what = hostedVersion === null ? "this scope's function endpoint" : `version ${hostedVersion} of this scope's hosted functions`;
    return new HttpError(
      503,
      `"${name}" was not called: ${what} failed ${BREAKER_FAILURES} calls in a row, so this server leaves it alone for ` +
        `${BREAKER_OPEN_MS / 1000} s. Calls resume in ${seconds} s (at ${new Date(openUntil).toISOString()}); nothing was called or changed. ` +
        "Check the function's logs for why it failed",
      { code: "function_backing_off", failures: BREAKER_FAILURES, retry_after_seconds: seconds },
      { "retry-after": String(seconds) }
    );
  }

  /**
   * One failed call of the endpoint. A player's calls count for at most `BREAKER_FAILURES_PER_PLAYER` of the streak:
   * a player whose arguments make the function fail must never leave it alone for every other player. A server's calls
   * (and scheduled runs) count in full.
   */
  function noteEndpointFailure(key: string, at: number, playerId: string | null): void {
    const health = endpointHealth.get(key) ?? { failures: 0, byPlayer: new Map<string, number>(), openUntil: 0 };
    if (playerId !== null) {
      const theirs = health.byPlayer.get(playerId) ?? 0;
      if (theirs >= BREAKER_FAILURES_PER_PLAYER) return;
      health.byPlayer.set(playerId, theirs + 1);
    }
    health.failures++;
    if (health.failures >= BREAKER_FAILURES) {
      health.failures = 0;
      health.byPlayer.clear();
      health.openUntil = at + BREAKER_OPEN_MS;
    }
    endpointHealth.delete(key);
    endpointHealth.set(key, health);
    // Bounded: the oldest entries go first.
    while (endpointHealth.size > MAX_BREAKER_ENTRIES) endpointHealth.delete(endpointHealth.keys().next().value as string);
  }

  /**
   * What the endpoint answered, read as the protocol says: 200 and a JSON object with `result` (any JSON, within the
   * function's bound) or `error` (the studio's code), not both. Anything else is a failure, whatever it said.
   */
  function readFunctionAnswer(
    answer: { status: number; body: Buffer },
    resultMaxBytes: number
  ): { kind: "result"; result: unknown; logs: unknown } | { kind: "error"; error: string; logs: unknown } | { kind: "failed"; why: string } {
    if (answer.status !== 200) return { kind: "failed", why: `status ${answer.status}` };
    let parsed: unknown;
    try {
      parsed = JSON.parse(answer.body.toString("utf8"));
    } catch {
      return { kind: "failed", why: "not JSON" };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { kind: "failed", why: "not an object" };
    const hasResult = Object.hasOwn(parsed, "result");
    const hasError = Object.hasOwn(parsed, "error");
    if (hasResult === hasError) return { kind: "failed", why: hasResult ? "both result and error" : "neither result nor error" };
    // What hosted code logged, as it sent it: kept only for a hosted call (`keepCallLog`), within its bounds.
    const logs = (parsed as { logs?: unknown }).logs;
    if (hasError) {
      const error = (parsed as { error: unknown }).error;
      return typeof error === "string" && FUNCTION_ERROR_RE.test(error) ? { kind: "error", error, logs } : { kind: "failed", why: "an error that is not a code" };
    }
    const result = (parsed as { result: unknown }).result;
    if (Buffer.byteLength(JSON.stringify(result)) > resultMaxBytes) return { kind: "failed", why: "a result over its bound" };
    return { kind: "result", result, logs };
  }

  /**
   * A signed-in player (`POST /api/functions/<name>`, public key and session) or one of the project's game servers
   * (`POST /api/server/functions/<name>`, secret key) calling one of the scope's functions, when the function's
   * `callers` allow that kind of caller; to anyone else it is not there. The endpoint gets who called (`caller`), the
   * player it is for (a player's own id from sign-in, never from the request; a server's from its body, or none), the
   * arguments, and a call grant for that player when there is one; the caller gets the result, the studio's own error
   * code (422 `function_error`), or a failure that repeats nothing the endpoint said. Never retried: a timeout may have
   * run, and the caller decides.
   */
  async function callFunction(request: Request, name: string, caller: "player" | "server"): Promise<Response> {
    if (request.method !== "POST") throw methodNotAllowed("POST");
    let project: ProjectContext;
    // A player calling acts for themself, by the session's id only.
    let signedIn: string | null = null;
    if (caller === "player") {
      // Not gated: the call holds no connection while the studio's endpoint runs, and that endpoint's own requests
      // for this player (with the secret key) would otherwise wait in a gate this call holds.
      const subject = await requirePlayer(request, { ungated: true });
      project = subject.project;
      signedIn = subject.player.playerId;
    } else {
      project = await requireSecretKey(request);
    }
    const key = requireFunctions();
    const owner = project.ownerId;
    const { registry, keys, record, hosted } = await functionSetupOf(owner);
    const fn = FUNCTION_NAME_RE.test(name) ? registry?.functions.find((f) => f.name === name) : undefined;
    const callers = fn ? callersOf(fn) : null;
    const allowed = callers === "any" || callers === (caller === "player" ? "players" : "servers");
    // No registry, no such name, a name no function can have, a function not for this kind of caller: one answer.
    if (!registry || !fn || !allowed) throw new HttpError(404, "No such function in this project and scope", { code: "function_not_found" });
    const signing = keys.find((k) => k.id === registry.endpoint.signingKeyId);
    if (!signing) {
      console.error(`[backend] the functions of ${owner} name a signing key they do not hold`);
      throw functionSettingsUnreadable();
    }

    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    // A server may name the player the call is for (it can act on any of the project's players already); a player never.
    onlyFields(body, caller === "player" ? ["args"] : ["args", "playerId"]);
    let playerId = signedIn;
    if (caller === "server" && body.playerId !== undefined) {
      if (typeof body.playerId !== "string" || !PLAYER_ID_RE.test(body.playerId)) {
        throw new HttpError(400, "playerId is not a player id: expected <provider>:<id>, e.g. steam:76561198000000000", {
          code: "invalid_player_id",
          field: "playerId",
        });
      }
      playerId = body.playerId;
    }
    const args = body.args === undefined ? null : body.args;
    const argsBytes = Buffer.byteLength(JSON.stringify(args));
    if (argsBytes > fn.argsMaxBytes) {
      throw new HttpError(413, `args is ${argsBytes} bytes as JSON, more than "${fn.name}" takes (argsMaxBytes: ${fn.argsMaxBytes}); the function was not called`, {
        code: "function_args_too_large",
        limit: fn.argsMaxBytes,
      });
    }
    // A player's calls of one function have their own budget; a server's are held to the server budget it already spent.
    if (caller === "player") await spend(`function:${owner}:${signedIn}:${fn.name}`, fn.callsPerPlayerPerMinute);
    // The call holds no project place while its function runs, so the function's own requests find one (`whileFunctionRuns`).
    const outcome = await whileFunctionRuns(() =>
      invokeFunction({ project, registry, record, hosted, signing, fn, key, caller, playerId, args, argsBytes, schedule: null })
    );
    // The studio's code in a field of its own: `error` stays the message every client reads as one.
    if (outcome.kind === "error") {
      throw new HttpError(422, `The function refused the call: ${outcome.error}`, { code: "function_error", functionError: outcome.error });
    }
    return json({ result: outcome.result });
  }

  /**
   * Calls `fn` on the scope's endpoint, signed: the month's allowance first, then the endpoint (unless it has been
   * failing), then its answer read and counted. Returns the result or the studio's own error code; throws the
   * failures callers see (429 `function_quota_exceeded`, 504 `function_timeout`, 502 `function_failed`). Shared by game
   * calls and scheduled runs (`schedule`: its name, told to the endpoint; the caller is then the project's server).
   */
  /**
   * The account a call grant is minted for (`FunctionGrant.generation`): the id's newest deletion record, judged as a
   * write of the caller is (`noted`). None while a deletion of the id runs (409), and none for a player whose session
   * is the deleted account's (410): a grant minted then would act for the id's next account.
   */
  async function grantGeneration(ownerId: string, playerId: string, caller: "player" | "server", expected?: string): Promise<string> {
    const seen = await newestDeletion(ownerId, playerId);
    // A rule's delivery acts for the account its event was raised for (`DeliveryClaim.generation`), checked when it
    // was claimed: an id deleted since (and maybe signed in again) is another account, and gets no grant from it.
    if (expected !== undefined && (seen?.id ?? "") !== expected) {
      throw new HttpError(410, "The account the event was raised for was deleted since; nothing is delivered for it", { code: "account_deleted" });
    }
    if (seen === null) return "";
    if (!settled(seen)) {
      throw new HttpError(409, "This player's account is being deleted right now; the function was not called", { code: "account_being_deleted" }, {
        "retry-after": "1",
      });
    }
    const request = traces.getStore()?.request;
    if (caller === "player") {
      const live = request ? await liveSince(request, playerId, seen) : false;
      if (live === "unknown") throw new HttpError(503, IDENTITY_UNAVAILABLE_MESSAGE, { code: "identity_unavailable" });
      if (!live) throw new HttpError(410, ACCOUNT_DELETED_MESSAGE, { code: "account_deleted" });
    }
    return seen.id;
  }

  /** Every hosted call of this process goes through it: the cap on calls in flight and the platform's breaker. */
  const hostedGuard = createHostedGuard({ ...HOSTED_GUARD_DEFAULTS, ...deps.functions?.hostedGuard, now: () => now().getTime() });
  /** The hosted calls open now: a hosted grant works only while its call is (`requireFunctionGrant`). */
  const openCalls: OpenCallStore = deps.functions?.openCalls ?? createMemoryOpenCalls(() => now().getTime());
  /** Hosted calls at once per scope, across instances (`openCalls.admit`) and in this process (`hostedHere`). */
  const hostedPerScope = deps.functions?.hostedCallsPerScope ?? HOSTED_CALLS_PER_SCOPE;
  /**
   * Each scope's hosted calls in flight in this process: held to `hostedPerScope` whatever the shared count says, so a
   * shared count that cannot answer leaves a bound per process, never none. Bounded by the calls in flight.
   */
  const hostedHere = new Map<string, number>();
  const hostedSlotWaitMs = deps.functions?.hostedSlotWaitMs ?? HOSTED_SLOT_WAIT_MS;
  /**
   * Each scope's rule deliveries and scheduled runs waiting in this process for one of its places (`hostedPlace`), first
   * come first served. Bounded by what the workers claimed: a round's claims at most.
   */
  const hostedWaiting = new Map<string, (() => void)[]>();
  /**
   * Each scope's places still held by calls given up on with no answer (`hostedPlace`), as when each ends: the code may
   * run on until its version's platform timeout (16 s at most), so these are bounded by the calls of the last 16 s.
   */
  const hostedHeld = new Map<string, number[]>();

  /** The places of `key` held by calls given up on whose platform timeout has not passed; the ended ones dropped. */
  function liveHolds(holds: Map<string, number[]>, key: string): number {
    const held = holds.get(key);
    if (!held) return 0;
    const at = now().getTime();
    const live = held.filter((until) => until > at);
    if (live.length === 0) holds.delete(key);
    else holds.set(key, live);
    return live.length;
  }

  /** The scope's places held by calls given up on whose platform timeout has not passed. */
  function heldPlaces(owner: string): number {
    return liveHolds(hostedHeld, owner);
  }

  const hostedPerPlayer = deps.functions?.hostedCallsPerPlayer ?? HOSTED_CALLS_PER_PLAYER;
  /** Past this many players with holds, the ended ones are swept before another is kept. */
  const MAX_HELD_KEYS = 10_000;
  /** Each player's hosted calls in flight per scope in this process (`owner\nplayer`), and those held after a give-up. */
  const playerHere = new Map<string, number>();
  const playerHeld = new Map<string, number[]>();

  /**
   * One of a player's `hostedPerPlayer` places in the scope, in this process, taken
   * before the scope's own so one player never holds all of those. Refused at once (`function_player_busy`), never
   * queued. Resolves to its release; a call given up on holds it until its platform timeout, as the scope's does.
   */
  function playerPlace(owner: string, playerId: string, name: string): (holdUntil?: number) => void {
    const key = `${owner}\n${playerId}`;
    // Holds end within 16 s, but a player who never calls again would leave theirs: swept once there are many.
    if (playerHeld.size > MAX_HELD_KEYS) for (const other of [...playerHeld.keys()]) liveHolds(playerHeld, other);
    const here = playerHere.get(key) ?? 0;
    if (here + liveHolds(playerHeld, key) >= hostedPerPlayer) throw functionPlayerBusy(name);
    playerHere.set(key, here + 1);
    let released = false;
    return (holdUntil = 0) => {
      if (released) return;
      released = true;
      const left = (playerHere.get(key) ?? 1) - 1;
      if (left > 0) playerHere.set(key, left);
      else playerHere.delete(key);
      if (holdUntil > now().getTime()) playerHeld.set(key, [...(playerHeld.get(key) ?? []), holdUntil]);
    };
  }

  const hostedPerProject = deps.functions?.hostedGuard?.maxPerProject ?? HOSTED_GUARD_DEFAULTS.maxPerProject;

  /**
   * A standalone deployment's hosted compute per project and UTC month, in ms; null where the website's
   * ceiling holds (it answers the allowance) or nothing is set. Counted in the rate limiter (shared in Valkey, else per
   * process, never none), under a subject per project and month, in a window longer than any month.
   */
  const standaloneComputeMs = deps.functionAllowance ? null : (deps.functions?.standaloneComputeMsPerMonth ?? null);
  const STANDALONE_COMPUTE_WINDOW_MS = 32 * 24 * HOUR;

  /** The UTC month a time is in, and when the next one starts. */
  function utcMonth(at: number): { key: string; resetsAt: string } {
    const date = new Date(at);
    const key = date.toISOString().slice(0, 7);
    return { key, resetsAt: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString() };
  }

  function standaloneComputeSubject(projectId: string): string {
    return `hosted-compute:${projectId}:${utcMonth(now().getTime()).key}`;
  }

  /** A hosted attempt's time added to its project's month (the check before it counted 1 ms). Never fails the call. */
  function chargeStandaloneCompute(projectId: string, hostedMs: number): void {
    if (standaloneComputeMs === null) return;
    const cost = Math.round(hostedMs) - 1;
    if (!(cost >= 1)) return;
    limiter.check(standaloneComputeSubject(projectId), standaloneComputeMs, STANDALONE_COMPUTE_WINDOW_MS, cost).catch((err) => {
      console.error("[backend] a hosted call's compute could not be counted:", err instanceof Error ? err.name : "error");
    });
  }

  /** The project's hosted compute this month is at the standalone deployment's ceiling: refused before anything ran. */
  function standaloneComputeExceeded(name: string): HttpError {
    const { resetsAt } = utcMonth(now().getTime());
    const retryAfter = Math.max(1, Math.ceil((Date.parse(resetsAt) - now().getTime()) / 1000));
    const limit = Math.floor(standaloneComputeMs! / 1000);
    return new HttpError(
      429,
      `"${name}" was not called: this project's PurrNet-hosted functions have used the ${limit} compute seconds this backend ` +
        `allows a project a month (PURR_BACKEND_STANDALONE_HOSTED_HOURS). Hosted calls work again at ${resetsAt}; nothing was ` +
        "called or changed. Make calls shorter or fewer, or ask the operator of this backend to raise it",
      { code: "hosting_compute_exceeded", limit, resetsAt, retry_after_seconds: retryAfter },
      { "retry-after": String(retryAfter) }
    );
  }

  /** The operator's kill switch (or the sweep's cap) stopped the scope's function: nothing of it runs until resumed. */
  function functionsPaused(name: string): HttpError {
    return new HttpError(
      503,
      `"${name}" did not run: PurrNet has paused this game's hosted functions, and every call is refused until they are resumed. If you did not expect this, ${supportLine(support)}.`,
      { code: "functions_paused" },
      { "retry-after": "300" }
    );
  }

  /** How long a version that answered `stopped` is not invoked. */
  const STOPPED_SKIP_MS = 5 * 60_000;
  /**
   * Versions that answered `stopped`, until when they are skipped: keyed by owner, version and the settings row's
   * revision, so a deploy, a rollback or any change of the scope's hosting (a new revision, on every instance) asks
   * Lambda again at once. Bounded: ended entries are swept once there are many.
   */
  const stoppedUntil = new Map<string, number>();

  function stoppedKey(owner: string, endpoint: HostedEndpoint, record: FunctionSettingsRecord | null): string {
    return `${owner}\n${endpoint.functionName}:${endpoint.version}\n${record?.revision ?? ""}`;
  }

  /** The project holds its share of this process's hosted calls in flight: refused before anything ran. */
  function functionProjectBusy(name: string): HttpError {
    return new HttpError(
      429,
      `"${name}" was not called: this project already has ${hostedPerProject} PurrNet-hosted calls running on this server, ` +
        "the most one project may hold of it, so other games keep theirs. Try again in a moment; nothing was called or changed",
      { code: "function_project_busy", limit: hostedPerProject, retry_after_seconds: 1 },
      { "retry-after": "1" }
    );
  }

  /** The player's own hosted calls at once in the scope are at their limit: refused before anything ran. */
  function functionPlayerBusy(name: string): HttpError {
    return new HttpError(
      429,
      `"${name}" was not called: you already have ${hostedPerPlayer} PurrNet-hosted calls running in this scope, the most ` +
        "one player may run at once. Wait for them to answer, then try again; nothing was called or changed",
      { code: "function_player_busy", limit: hostedPerPlayer, retry_after_seconds: 1 },
      { "retry-after": "1" }
    );
  }

  /** A held place's time ended: the scope's waiting deliveries take the places now free. */
  function wakeWaiting(owner: string): void {
    const queue = hostedWaiting.get(owner);
    while (queue && queue.length > 0 && (hostedHere.get(owner) ?? 0) + heldPlaces(owner) < hostedPerScope) {
      hostedHere.set(owner, (hostedHere.get(owner) ?? 0) + 1);
      queue.shift()!();
    }
    if (queue && queue.length === 0 && hostedWaiting.get(owner) === queue) hostedWaiting.delete(owner);
  }

  /**
   * One of the scope's `hostedPerScope` places in this process, for one hosted call; resolves to its release, which hands
   * the place to the scope's next waiting delivery, if any. A player's or a server's call is refused at once when every
   * place is taken (`function_busy`, never queued). A rule's delivery or a scheduled run (`wait`) waits its turn instead,
   * so a burst goes out as places free rather than being refused and tried a minute later; past `hostedSlotWaitMs` it
   * is refused the same way. Per process only: other instances' calls are counted by the shared `openCalls.admit`, and a
   * delivery it refuses is still `function_busy`, tried again later.
   */
  async function hostedPlace(owner: string, name: string, wait: boolean): Promise<(holdUntil?: number) => void> {
    let released = false;
    const release = (holdUntil = 0) => {
      if (released) return;
      released = true;
      const at = now().getTime();
      if (holdUntil > at) {
        // Given up on with no answer: the code may run on until its platform timeout, so the place stays taken until
        // then, and goes to a waiting delivery only after.
        const left = (hostedHere.get(owner) ?? 1) - 1;
        if (left > 0) hostedHere.set(owner, left);
        else hostedHere.delete(owner);
        const held = hostedHeld.get(owner) ?? [];
        held.push(holdUntil);
        hostedHeld.set(owner, held);
        setTimeout(() => wakeWaiting(owner), holdUntil - at).unref?.();
        return;
      }
      const queue = hostedWaiting.get(owner);
      const next = queue?.shift();
      if (queue && queue.length === 0) hostedWaiting.delete(owner);
      // Handed over: the count stays, the next delivery holds the place.
      if (next) return next();
      const left = (hostedHere.get(owner) ?? 1) - 1;
      if (left > 0) hostedHere.set(owner, left);
      else hostedHere.delete(owner);
    };
    const here = (hostedHere.get(owner) ?? 0) + heldPlaces(owner);
    if (here < hostedPerScope) {
      hostedHere.set(owner, (hostedHere.get(owner) ?? 0) + 1);
      return release;
    }
    if (!wait) throw functionBusy(name);
    const handed = await new Promise<boolean>((resolve) => {
      const queue = hostedWaiting.get(owner) ?? [];
      const take = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        const index = queue.indexOf(take);
        if (index < 0) return;
        queue.splice(index, 1);
        if (queue.length === 0 && hostedWaiting.get(owner) === queue) hostedWaiting.delete(owner);
        resolve(false);
      }, hostedSlotWaitMs);
      timer.unref?.();
      queue.push(take);
      hostedWaiting.set(owner, queue);
    });
    if (!handed) throw functionBusy(name);
    return release;
  }

  /** Hosted calls per project and hour while the month's allowance cannot be checked: this process's own count. */
  const hostedUnverifiedPerHour = deps.functions?.hostedUnverifiedCallsPerHour ?? HOSTED_UNVERIFIED_CALLS_PER_HOUR;
  const unverifiedHosted = createMemoryRateLimiter(() => now().getTime());

  /** The month's allowance cannot be checked, and this process's fallback for hosted calls is spent: ours, a 503. */
  /** A worker's run when the website cannot say now whether the project may run code (deleted, lapsed): not run. */
  function allowanceUnavailable(name: string): HttpError {
    return new HttpError(
      503,
      `"${name}" was not run: the PurrNet website could not be asked whether this project may run cloud code now (it may be ` +
        "deleted or its backend service lapsed), so nothing was called or changed. Scheduled and rule runs are tried again by " +
        `themselves; anything else can be sent again. If it lasts, ${supportLine(support)}`,
      { code: "function_allowance_unavailable" }
    );
  }

  function allowanceUnverified(name: string, retryAfterSeconds: number): HttpError {
    const seconds = Math.max(1, retryAfterSeconds);
    return new HttpError(
      503,
      `"${name}" was not called: this month's cloud code allowance cannot be checked right now, so this server runs at ` +
        `most ${hostedUnverifiedPerHour} PurrNet-hosted calls an hour for the project until it can, and they are used. ` +
        `Try again in ${seconds} s; nothing was called or changed. If it lasts, ${supportLine(support)}`,
      { code: "hosting_allowance_unavailable", limit: hostedUnverifiedPerHour, retry_after_seconds: seconds },
      { "retry-after": String(seconds) }
    );
  }

  /**
   * The project's PurrNet-hosted compute this month is at its ceiling: refused before anything ran, until the month
   * turns. `used` and `limit` are whole compute seconds (at 256 MB), as the message says them.
   */
  function hostingComputeExceeded(name: string, compute: HostedComputeMonth, resetsAt: number): HttpError {
    const retryAfter = Math.max(1, Math.ceil((resetsAt - now().getTime()) / 1000));
    const used = Math.floor(compute.used / 1000);
    const limit = Math.floor(compute.limit / 1000);
    // The account's ceiling across its projects is what binds (the website's `accountHostedCompute`): say so, with its
    // figures, so the studio is not left looking for its own project's usage.
    const account = compute.account;
    if (account && account.used >= account.limit) {
      const accountUsed = Math.floor(account.used / 1000);
      const accountLimit = Math.floor(account.limit / 1000);
      return new HttpError(
        429,
        `"${name}" was not called: the projects of this project's account have used the ${accountLimit} compute seconds ` +
          `they share this month (${accountUsed} used; this project ${used}), the most an account's projects on this plan ` +
          `may run in a month. Hosted calls work again at ${compute.resetsAt}; nothing was called or changed. Make calls ` +
          "shorter or fewer in the account's projects, or put the project on a plan",
        { code: "hosting_compute_exceeded", used, limit, accountUsed, accountLimit, resetsAt: compute.resetsAt, retry_after_seconds: retryAfter },
        { "retry-after": String(retryAfter) }
      );
    }
    return new HttpError(
      429,
      `"${name}" was not called: this project's PurrNet-hosted functions have used their ${limit} compute seconds this ` +
        `month (${used} used), the most a project may run in a month. Hosted calls work again at ${compute.resetsAt}; ` +
        "nothing was called or changed. Make calls shorter or fewer, or ask PurrNet about the project's ceiling",
      { code: "hosting_compute_exceeded", used, limit, resetsAt: compute.resetsAt, retry_after_seconds: retryAfter },
      { "retry-after": String(retryAfter) }
    );
  }

  /**
   * A site admin suspended PurrNet hosting for the project or its account: no hosted code of it runs. Only the website
   * suspends, and with website identity `supportLine` names PurrNet's support, who can lift it.
   */
  function hostingSuspended(name: string): HttpError {
    return new HttpError(
      403,
      `"${name}" was not called: PurrNet hosting is suspended for this project or its owner's account, so none of its ` +
        `hosted functions run; nothing was called or changed. ${capitalized(supportLine(support))} to have it looked at and lifted`,
      { code: "hosting_suspended" }
    );
  }

  /** The project is deleted on the website (or gone): none of its code runs, hosted or its endpoint. */
  function projectDeleted(name: string): HttpError {
    return new HttpError(
      403,
      `"${name}" was not called: this project was deleted on PurrNet, so none of its cloud code runs (its schedules and ` +
        "rules included); nothing was called or changed. A deleted project is purged 30 days after its deletion: to keep it, " +
        `${supportLine(support)} before then and ask for it to be restored`,
      { code: "project_deleted" }
    );
  }

  /** The scope's hosted calls at once are at their limit: refused before anything ran. */
  function functionBusy(name: string): HttpError {
    return new HttpError(
      429,
      `"${name}" was not called: this scope already has ${hostedPerScope} hosted calls running, the most it may run at once. ` +
        "Try again in a moment; nothing was called or changed",
      { code: "function_busy", limit: hostedPerScope, retry_after_seconds: 1 },
      { "retry-after": "1" }
    );
  }

  /**
   * One hosted attempt, counted as a function call whatever it came to (a result, the studio's refusal, or no answer:
   * a timeout, a failure, an unreadable answer), with how long it took. Never fails the call.
   */
  function meterHostedAttempt(projectId: string, outcome: ReturnType<typeof readFunctionAnswer> | undefined, bytes: number, hostedMs: number): void {
    if (!deps.usage) return;
    const answered = outcome !== undefined && outcome.kind !== "failed";
    try {
      deps.usage.recordFunctionCall(projectId, { refused: outcome?.kind === "error", bytes, answered, hostedMs: Math.max(0, hostedMs) });
    } catch (err) {
      console.error("[backend] a hosted call could not be counted:", err instanceof Error ? err.name : "error");
    }
  }

  /** Hosting is not set up here, or what it needs (the open calls) cannot answer: ours either way. */
  function hostingUnavailable(): HttpError {
    return new HttpError(503, `PurrNet-hosted functions are not available right now on our side; nothing was called or changed. Try again later, and ${supportLine(support)} if it lasts`, {
      code: "hosting_unavailable",
    });
  }

  /**
   * One call of a hosted version, sent once: the call's JSON and its signature in an envelope (the platform carries no
   * headers to the function, and the signature stays: IAM says who may invoke, the signature that the backend sent
   * this call). Answers the function's bytes as an endpoint's 200, for `readFunctionAnswer`; throws what the call
   * route answers. A refusal of the platform before the code ran (throttled, not ready, not found) is not the
   * version's failure; the function's own failure is, as an endpoint's bad answer is.
   */
  async function invokeHosted(call: {
    endpoint: HostedEndpoint;
    fn: FunctionDefinition;
    signing: SigningKey;
    at: number;
    payload: string;
    endpointKey: string;
    failingPlayer: string | null;
    owner: string;
    /** The project whose share of this process's hosted calls it takes. */
    projectId: string;
    /**
     * `ran`: set when the platform may have run the code (it answered, or failed in a way that may have run it).
     * `functionError`: set when Lambda reported a function error (an init that failed, or something past the wrapper).
     * `unfinished`: set when the backend gave up with no answer from the platform (its timeout, a connection lost after
     * the call was sent): the code may still be running there, until the version's platform timeout.
     */
    attempt: { ran: boolean; functionError?: boolean; unfinished?: boolean };
  }): Promise<{ status: number; body: Buffer }> {
    const { endpoint, fn, signing, at, payload, endpointKey, failingPlayer, owner, projectId, attempt } = call;
    const slot = hostedGuard.enter(projectId);
    // The project's own load: its own code, never the platform's or ours.
    if (slot === "project_busy") throw functionProjectBusy(fn.name);
    if (slot === "busy" || slot === "open") {
      // Refused at once, never queued: sign-in, data and inventory never wait behind hosted calls.
      console.warn(`[backend] function ${fn.name} of ${owner}: hosting ${slot}`);
      throw functionFailed();
    }
    let outcome: HostedOutcome = "failed";
    try {
      const envelope = JSON.stringify({ purr: 1, signature: signatureHeader(signing, Math.floor(at / 1000), payload), body: payload });
      const answer = await deps.functions!.hosted!.invoke({
        functionName: endpoint.functionName,
        version: endpoint.version,
        payload: envelope,
        timeoutMs: fn.timeoutMs,
        // Its result, the envelope, and what it logged (the wrapper cuts that at the same bound the backend keeps).
        maxBytes: fn.resultMaxBytes + RESULT_ENVELOPE_BYTES + MAX_LOG_JSON_BYTES,
      });
      attempt.ran = true;
      if (answer.kind === "function_error") {
        outcome = "function_error";
        attempt.functionError = true;
        noteEndpointFailure(endpointKey, at, failingPlayer);
        // That it failed, never what it said.
        console.warn(`[backend] function ${fn.name} of ${owner}: the hosted function failed`);
        throw functionFailed();
      }
      outcome = "ok";
      return { status: 200, body: answer.body };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const failure = err instanceof HostedRuntimeError ? err : new HostedRuntimeError("failed", "maybe");
      outcome = failure.reason;
      if (failure.ran === "maybe") {
        attempt.ran = true;
        // No answer at all: the platform may still be running it (a timeout, or the connection lost).
        if (failure.reason === "timeout" || failure.reason === "unreachable") attempt.unfinished = true;
        noteEndpointFailure(endpointKey, at, failingPlayer);
      }
      console.warn(`[backend] function ${fn.name} of ${owner}: hosted ${failure.reason}`);
      if (failure.reason === "timeout") {
        throw new HttpError(504, `"${fn.name}" did not answer within its timeoutMs (${fn.timeoutMs} ms); it may still have run, so check before calling it again`, {
          code: "function_timeout",
        });
      }
      // Refused by the platform before the code ran: ours, never blamed on the studio's code, and each says what to do.
      if (failure.reason === "not_ready") {
        throw new HttpError(
          503,
          `"${fn.name}" did not run: PurrNet is waking this game's functions after a quiet spell (or a deploy is finishing). Try again in a few seconds.`,
          { code: "function_waking" },
          { "retry-after": "5" }
        );
      }
      if (failure.reason === "stopped") {
        // Paused: the live check leaves the scope alone until a call runs again.
        forgetLive(owner);
        throw functionsPaused(fn.name);
      }
      if (failure.reason === "throttled") {
        throw new HttpError(
          503,
          `"${fn.name}" did not run: PurrNet's hosted functions are at capacity right now. Try again in a little while.`,
          { code: "hosting_busy" },
          { "retry-after": "30" }
        );
      }
      throw functionFailed();
    } finally {
      slot.leave(outcome);
    }
  }

  type FunctionInvocation = {
    project: ProjectContext;
    registry: FunctionRegistry;
    /** The settings row the registry came from: a hosted call's secrets are opened from it, for that call only. */
    record: FunctionSettingsRecord | null;
    /** The kept versions read with it: a call to a version in the check after its deploy tells that check (`noteHostedCall`). */
    hosted?: HostedVersions | null;
    signing: SigningKey;
    fn: FunctionDefinition;
    key: Buffer;
    caller: "player" | "server";
    playerId: string | null;
    args: unknown;
    argsBytes: number;
    schedule: string | null;
    /**
     * A rule's call: the event it delivers, sent as `event`; its grant is marked so its writes set off no rules, and is
     * minted only for `generation`, the account the event was raised for.
     */
    event?: { rule: string; envelope: EventEnvelope; generation?: string } | null;
    /** A worker's call (a rule's delivery, a scheduled run): waits for its scope's hosted place (`hostedPlace`). */
    queued?: boolean;
    /** The website's own call (`websiteFunctionCall`): no key was resolved for it, so it needs the allowance's answer. */
    website?: boolean;
    /** The website stops something the studio pays for: a spent month of calls does not refuse it at their endpoint. */
    cleanup?: boolean;
  };
  type FunctionAnswer = { kind: "result"; result: unknown } | { kind: "error"; error: string };

  async function invokeFunction(call: FunctionInvocation): Promise<FunctionAnswer> {
    const { project, registry, fn } = call;
    const owner = project.ownerId;
    // The month's allowance (the plan's, and a free account's shared ceiling), for the project the caller resolved to.
    // Asked last, only for a call that would otherwise reach the endpoint.
    if (deps.functionAllowance) {
      const month = await deps.functionAllowance.check(project.projectId);
      // A deleted project (the 30 days before its purge): its schedules and rules would still run its code. Nothing of
      // its runs, whatever its month says; a schedule's or rule's run is not its failure (`NOT_RUN_OUTCOMES`).
      if (!month.allowed && "deleted" in month) throw projectDeleted(fn.name);
      // Off the website's gate:a queued schedule's or rule's run of a project taken off it runs nothing, and is
      // not its failure (`NOT_RUN_OUTCOMES`); enabled again, it goes on as it was.
      if (!month.allowed && "notServed" in month) throw backendNotEnabled(fn.name);
      // A lapsed backend service: the project is read-only and code writes. Nothing of it runs until it is renewed; a
      // schedule's or rule's run refused for it is not its failure either (`NOT_RUN_OUTCOMES`).
      if (!month.allowed && "lapsed" in month) throw backendServiceLapsed(fn.name);
      // A worker's run (a schedule's, a rule's delivery), or the website's own call, has no request `resolve` checked: the allowance answer is the
      // only word on a lapse or a deletion, so without the website's answer now it does not run.
      // Not its failure (`NOT_RUN_OUTCOMES`): it is tried again.
      if (month.allowed && month.unverified && (call.website === true || (call.queued === true && (call.schedule !== null || call.event)))) {
        throw allowanceUnavailable(fn.name);
      }
      // Clean up goes on in a spent month, but only at a studio's own endpoint: that answer says nothing of hosted
      // compute or a suspension, which hosted code is always held to.
      if (!month.allowed && (call.cleanup !== true || "kind" in registry.endpoint)) {
        const retryAfter = Math.max(1, Math.ceil((Date.parse(month.resetsAt) - now().getTime()) / 1000));
        throw new HttpError(
          429,
          month.scope === "account"
            ? `The free projects of this account reached the fair-use safety limit of ${month.limit} cloud code calls they share this month; calls work again at ${month.resetsAt}. Cloud code is free under fair use: write to hi@purrnet.dev if your game needs more`
            : `This project reached the fair-use safety limit of ${month.limit} cloud code calls this month; calls work again at ${month.resetsAt}. Cloud code is free under fair use: write to hi@purrnet.dev if your game needs more`,
          { code: "function_quota_exceeded", scope: month.scope, used: month.used, limit: month.limit, resetsAt: month.resetsAt, retry_after_seconds: retryAfter },
          { "retry-after": String(retryAfter) }
        );
      }
      if ("kind" in registry.endpoint) {
        // The month's hosted compute at its ceiling (10 times the plan's fair-use line, the website's): hosted code we
        // pay for stops until the month turns. A studio's endpoint costs us nothing and is never held to it. A ceiling
        // kept from a month that has turned no longer counts.
        const compute = month.allowed ? month.compute : undefined;
        // A site admin's suspension of hosting for the project or its account: nothing hosted runs until it is lifted.
        if (compute?.suspended) throw hostingSuspended(fn.name);
        const computeResets = compute ? Date.parse(compute.resetsAt) : NaN;
        if (compute && compute.used >= compute.limit && computeResets > now().getTime()) {
          throw hostingComputeExceeded(fn.name, compute, computeResets);
        }
        // Not the website's answer now, or one that says no ceiling (a website of before it): held to this process's
        // bounded allowance until the website answers in full (never no limit).
        if (month.unverified || !compute) {
          const decision = await unverifiedHosted.check(project.projectId, hostedUnverifiedPerHour, HOUR);
          if (decision.limited) throw allowanceUnverified(fn.name, decision.retryAfterSeconds);
        }
      }
    } else if (standaloneComputeMs !== null && "kind" in registry.endpoint) {
      // No website, so no ceiling of its: the deployment's own. This check counts 1 ms; the call's time
      // is added when it ends (`chargeStandaloneCompute`).
      const decision = await limiter.check(standaloneComputeSubject(project.projectId), standaloneComputeMs, STANDALONE_COMPUTE_WINDOW_MS);
      if (decision.limited) throw standaloneComputeExceeded(fn.name);
    }

    const endpoint = registry.endpoint;
    const url = endpointUrl(endpoint);
    const hostedAt = "kind" in endpoint ? endpoint : null;
    // Hosted code reaches out only through the proxy, with a token signed here: no key, no call.
    if (hostedAt && (!deps.functions?.hosted || !deps.functions.egressKey)) throw hostingUnavailable();
    // The scope's calls at once: first this process's own count, which holds
    // whatever the shared one says; the shared one (`openCalls.admit`) is asked when the call opens. Taken before the
    // call's time, grant and signature are made, so a delivery's wait for its place never shortens them.
    // Known stopped (the kill switch): answered as paused without asking Lambda again, which would only throttle.
    const stopKey = hostedAt ? stoppedKey(owner, hostedAt, call.record) : null;
    if (stopKey !== null && (stoppedUntil.get(stopKey) ?? 0) > now().getTime()) throw functionsPaused(fn.name);
    // A player's own share first (`playerPlace`): one player never holds every place of the scope.
    const leavePlayer = hostedAt && call.caller === "player" && call.playerId !== null ? playerPlace(owner, call.playerId, fn.name) : null;
    let leave: ((holdUntil?: number) => void) | null = null;
    try {
      leave = hostedAt ? await hostedPlace(owner, fn.name, call.queued === true) : null;
    } catch (err) {
      leavePlayer?.();
      throw err;
    }
    // Set when the call was given up on with no answer: the places are held until then (`hostedPlace`).
    const hold = { until: 0 };
    try {
      return await sendInvocation(call, url, hostedAt, hold);
    } catch (err) {
      if (stopKey !== null && err instanceof HttpError && err.extra.code === "functions_paused") {
        const at = now().getTime();
        if (stoppedUntil.size > MAX_HELD_KEYS) for (const [key, until] of stoppedUntil) if (until <= at) stoppedUntil.delete(key);
        stoppedUntil.set(stopKey, at + STOPPED_SKIP_MS);
      }
      throw err;
    } finally {
      leave?.(hold.until);
      leavePlayer?.(hold.until);
    }
  }

  /** How long the platform lets one call of a hosted version run: its own timeout, or the longest when not known. */
  function platformTimeoutMs(endpoint: HostedEndpoint): number {
    return (endpoint.timeoutSeconds ?? HOSTED_PLATFORM_TIMEOUT_SECONDS) * 1000;
  }

  /** `invokeFunction` past its checks, holding the scope's hosted place when the code is hosted. */
  async function sendInvocation(
    call: FunctionInvocation,
    url: string | null,
    hostedAt: HostedEndpoint | null,
    hold: { until: number }
  ): Promise<FunctionAnswer> {
    const { project, signing, fn, key, caller, playerId, args, argsBytes } = call;
    const owner = project.ownerId;
    // Per version for hosted code: a new version is new code, and is not left alone for the last one's failures.
    const endpointKey = hostedAt ? `${owner}\nhosted:${hostedAt.functionName}:${hostedAt.version}` : `${owner}\n${url}`;
    const at = now().getTime();
    const openUntil = endpointHealth.get(endpointKey)?.openUntil ?? 0;
    if (openUntil > at) throw functionBackingOff(fn.name, hostedAt === null ? null : hostedAt.version, openUntil, at);

    const callId = `call_${randomBytes(16).toString("base64url")}`;
    // The account the call acts for: its grant's, and its log's (`keepCallLog`).
    const generation = playerId === null ? null : await grantGeneration(owner, playerId, caller, call.event?.generation);
    // What the call's grant and egress token live for: the call's timeout and room for its last write.
    const expiresAt = at + fn.timeoutMs + GRANT_SLACK_MS;
    // No player, no grant: a server's call for nobody acts for nobody (a function that needs to keeps sk_ on its host).
    const grant =
      playerId === null || generation === null
        ? null
        : mintGrant(grantKey(key), {
            projectId: project.projectId,
            scope: project.scope,
            playerId,
            generation,
            callId,
            expiresAt,
            ...(call.event ? { fromRule: true } : {}),
            ...(hostedAt ? { hosted: true } : {}),
          });
    const payload = JSON.stringify({
      function: fn.name,
      callId,
      caller,
      projectId: project.projectId,
      scope: project.scope,
      playerId,
      args,
      grant,
      backendUrl: functionsPublicUrl,
      // How long the backend waits for the answer, from when the call was sent: the wrapper ends the call's token then,
      // so honest code stops when its answer could no longer be used.
      timeoutMs: fn.timeoutMs,
      // A scheduled run says which schedule fired it (endpoints that do not know the field ignore it).
      ...(call.schedule ? { schedule: call.schedule } : {}),
      // A rule's call says which rule and carries the event (older endpoints ignore both fields).
      ...(call.event ? { rule: call.event.rule, event: call.event.envelope } : {}),
      // Hosted code gets the scope's secrets with each call; they never rest in the hosting account. A
      // studio's own endpoint keeps its secrets on its own host and gets none of these.
      ...(hostedAt ? { secrets: Object.fromEntries(secretsOf(owner, call.record).map((s) => [s.name, s.value])) } : {}),
      // The proxy cannot tell studios apart by address: the hosts this call may reach (the backend, and those the
      // studio allows its servers-only functions), signed here, sent by the wrapper as proxy authorization. A studio's own endpoint gets none.
      ...(hostedAt
        ? {
            egress: mintEgressToken(deps.functions!.egressKey!, {
              projectId: project.projectId,
              scope: project.scope,
              callId,
              hosts: [...egressHostsFor(functionsPublicUrl), ...allowedHostsFor(fn, call.record)],
              expiresAt,
            }),
          }
        : {}),
    });
    // Whose calls a failure is, for the breaker: a player's own; a server's (or a schedule's) is nobody's in particular.
    const failingPlayer = caller === "player" ? playerId : null;
    let answer;
    let outcome: ReturnType<typeof readFunctionAnswer> | undefined;
    if (hostedAt) {
      // Whatever the call came to, it is kept with what it logged: lines only from an answer that reads.
      const logged: { outcome: FunctionLogEntry["outcome"]; lines: string[] } = { outcome: "failed", lines: [] };
      // The scope's calls at once, across instances: this process's place is held (`hostedPlace`); the shared count
      // also opens the call. Refused at once, never queued: past it, even a delivery is `function_busy`.
      {
        // A hosted grant works only while its call is open: opened (by `admit`) before the code can run,
        // for no longer than the grant lives, and closed whatever the call came to. Not recorded, the call is not made.
        let admitted = false;
        // The call is open, and its shared place taken, for as long as the platform may run it (its timeout and at
        // least a second, so never shorter than the wait for its answer): a call given up on with no answer keeps its
        // place to that end (closed, never released, below). Its grant still ends with its own expiry.
        const platformMs = platformTimeoutMs(hostedAt);
        try {
          admitted = await openCalls.admit(owner, callId, platformMs, hostedPerScope);
          if (!admitted) throw functionBusy(fn.name);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          console.error(`[backend] function ${fn.name} of ${owner}: the call could not be admitted:`, err instanceof Error ? err.message : "error");
          // A grant works only with the shared store: without it, no call that carries one. A call for nobody has no
          // grant to check, and is held to this process's count alone.
          if (grant !== null) throw hostingUnavailable();
        }
        // Whether the platform may have run the code (an attempt, metered), and since when.
        const attempt: { ran: boolean; startedAt: number; functionError?: boolean; unfinished?: boolean } = { ran: false, startedAt: now().getTime() };
        try {
          answer = await invokeHosted({ endpoint: hostedAt, fn, signing, at, payload, endpointKey, failingPlayer, owner, projectId: project.projectId, attempt });
          outcome = readFunctionAnswer(answer, fn.resultMaxBytes);
          if (outcome.kind !== "failed") {
            logged.outcome = outcome.kind === "result" ? "ok" : "error";
            logged.lines = boundedLogLines(outcome.logs);
          } else {
            logged.lines = failedAnswerLines(answer.body);
          }
        } catch (err) {
          if (err instanceof HttpError && err.extra.code === "function_timeout") logged.outcome = "timeout";
          throw err;
        } finally {
          // Given up on with no answer before the platform's own end: the code may run
          // on until then, which we pay for, so the scope's places stay taken until then and it is metered whole.
          const platformEnd = attempt.startedAt + platformMs;
          const unfinished = attempt.unfinished === true && platformEnd > now().getTime();
          if (unfinished) hold.until = platformEnd;
          if (admitted) {
            // Not released, it still ends with its grant's expiry, as every phase 1 grant does, and so does its place.
            // Unfinished, only its grant ends now: its place in the shared count runs out with its lifetime.
            await (unfinished ? openCalls.close(callId) : openCalls.release(owner, callId)).catch((err) => {
              console.error(`[backend] function ${fn.name} of ${owner}: the call could not be closed:`, err instanceof Error ? err.message : "error");
            });
          }
          // Every attempt that may have run is metered, answered or not, with how long it took; one given
          // up on with no answer for as long as the platform may have run it.
          if (attempt.ran) {
            const hostedMs = unfinished ? platformMs : now().getTime() - attempt.startedAt;
            meterHostedAttempt(project.projectId, outcome, argsBytes, hostedMs);
            chargeStandaloneCompute(project.projectId, hostedMs);
          }
          await keepCallLog(owner, playerId, generation, { callId, function: fn.name, at: new Date(at).toISOString(), ...logged });
          // A version in the check after its deploy is watched here too; a function error Lambda reported, or an answer
          // that does not read (not the wrapper's own "the studio's code threw"), brings its check forward.
          const broken = attempt.functionError === true || (outcome?.kind === "failed" && answer !== undefined && !studioCodeThrew(answer.body));
          noteHostedCall(project, hostedAt.version, call.hosted, broken);
          // A real call that may have run keeps the scope in the live check for the next hour.
          if (attempt.ran) noteLiveCall(project);
        }
      }
    } else try {
      answer = await functionHttp({
        method: "POST",
        url: url!,
        headers: { "content-type": "application/json", [SIGNATURE_HEADER]: signatureHeader(signing, Math.floor(at / 1000), payload) },
        body: payload,
        timeoutMs: fn.timeoutMs,
        maxBytes: fn.resultMaxBytes + RESULT_ENVELOPE_BYTES,
      });
    } catch (err) {
      noteEndpointFailure(endpointKey, at, failingPlayer);
      const reason = err instanceof OutboundError ? err.reason : "connect_failed";
      // The owner, the function and why: never the arguments, the grant or anything the endpoint said.
      console.warn(`[backend] function ${fn.name} of ${owner}: ${reason}`);
      if (reason === "timeout") {
        throw new HttpError(504, `"${fn.name}" did not answer within its timeoutMs (${fn.timeoutMs} ms); it may still have run, so check before calling it again`, {
          code: "function_timeout",
        });
      }
      throw functionFailed();
    }
    outcome ??= readFunctionAnswer(answer, fn.resultMaxBytes);
    if (outcome.kind === "failed") {
      noteEndpointFailure(endpointKey, at, failingPlayer);
      console.warn(`[backend] function ${fn.name} of ${owner}: ${outcome.why}`);
      throw functionFailed();
    }
    endpointHealth.delete(endpointKey);
    // An answered call, the unit of the free tier: counted for the project the player signed in to, never failing it.
    // A hosted call was counted as an attempt already.
    if (deps.usage && !hostedAt) {
      try {
        deps.usage.recordFunctionCall(project.projectId, { refused: outcome.kind === "error", bytes: argsBytes });
      } catch (err) {
        console.error("[backend] a function call could not be counted:", err instanceof Error ? err.name : "error");
      }
    }
    // Never what it logged: that is kept, not answered.
    return outcome.kind === "result" ? { kind: "result", result: outcome.result } : { kind: "error", error: outcome.error };
  }

  /**
   * What a hosted function logged before it threw: the wrapper answers `{"failed": true, "logs": [...]}` with the lines
   * and never what it threw. Exactly that shape, or no lines: an answer with anything else beside it is not the
   * wrapper's, and nothing of it is kept.
   */
  function failedAnswerLines(body: Buffer): string[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      return [];
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
    const { failed, logs, ...rest } = parsed as Record<string, unknown>;
    return failed === true && Object.keys(rest).length === 0 ? boundedLogLines(logs) : [];
  }

  /** Whether a hosted answer is the wrapper's own `{"failed": true[, "logs"]}`: the studio's code threw, and the version loads. */
  function studioCodeThrew(body: Buffer): boolean {
    try {
      const parsed: unknown = JSON.parse(body.toString("utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
      const { failed, logs: _logs, ...rest } = parsed as Record<string, unknown>;
      return failed === true && Object.keys(rest).length === 0;
    } catch {
      return false;
    }
  }

  /**
   * Keeps what one hosted call logged: under its player (fenced by the account its grant was minted for, so a call
   * that answers after that account's deletion began never lands, and its call id as the write id), or under
   * `SERVER_CALLS_SUBJECT` for a server's call for nobody. Where the stores cannot see the privacy log, the deletion
   * record is read again after the write and a late one removes its own entry. Never fails the call.
   */
  async function keepCallLog(owner: string, playerId: string | null, generation: string | null, entry: FunctionLogEntry): Promise<void> {
    try {
      if (playerId === null) {
        await functionLogs.append(owner, SERVER_CALLS_SUBJECT, entry, { max: MAX_LOGS_PER_SUBJECT, writeId: entry.callId });
        return;
      }
      const account = generation ?? "";
      // Not written through `noted`, so it closes a lapsed deletion itself, as `noted` does: else a step of that
      // deletion stalled past its lease would erase this log once written. Another account's, or a deletion running
      // again, keeps nothing; a deletion that cannot be closed keeps nothing either (logged below).
      const seen = await newestDeletion(owner, playerId);
      if ((seen?.id ?? "") !== account) return;
      if (seen !== null && (!settled(seen) || !(await closeLapsedDeletion(owner, seen)))) return;
      const fence: WriteFence = { generation: account, writeId: entry.callId, ...(privacyInStores ? { subject: privacySubject(owner, playerId) } : {}) };
      await functionLogs.append(owner, playerId, entry, { max: MAX_LOGS_PER_SUBJECT, ...fence });
      if (!privacyInStores && ((await newestDeletion(owner, playerId))?.id ?? "") !== account) {
        await functionLogs.deleteWrittenBy(owner, playerId, entry.callId);
      }
    } catch (err) {
      // A deletion began since the call was made: nothing was written, as it should be.
      if (err instanceof FencedError) return;
      console.error(`[backend] function ${entry.function} of ${owner}: its log could not be kept:`, err instanceof Error ? err.message : "error");
    }
  }

  /** The egress proxy's addresses: what PurrNet-hosted functions reach this service from. */
  const hostingEgress = new Set(deps.hostingEgressAddresses ?? []);

  /**
   * A request from the hosting network. Every hosted function arrives from these few addresses, so
   * the per-network budget would let one studio's function use up every other's: it is skipped, and the request is held
   * by its grant's and project's budgets instead. In return it may be one thing only, what hosted code is: a server
   * route with a hosted call's grant (hosted code holds no key, so it never configures, never signs a player in and
   * never acts as support). Anything else is refused here, before any work, on a budget of its own.
   */
  async function admitFromHosting(request: Request, parts: string[], address: string): Promise<void> {
    const refusedWith = async (err: HttpError): Promise<HttpError> => {
      await spend(`hosting-egress:${address}`, limits.hostingEgressRefusedPerMinute);
      return err;
    };
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (parts[0] !== "api" || parts[1] !== "server" || !token?.startsWith(GRANT_PREFIX)) {
      throw await refusedWith(
        new HttpError(403, "From the hosting network only a hosted function's call grant is accepted, on server routes", { code: "hosting_egress_refused" })
      );
    }
    const grant = functionGrantKey ? readGrant(functionGrantKey, token, now().getTime()) : null;
    // `requireFunctionGrant` checks it again, and the rest (its call open, its route, its player).
    if (!grant?.hosted) {
      throw await refusedWith(
        new HttpError(401, "The call grant (fg_...) is not valid, or it expired: a grant works only while the function call it came with runs", {
          code: "function_grant_invalid",
        })
      );
    }
  }

  // ---- The website's own calls (/api/internal/...) ----
  //
  // One credential, the website's shared secret, and nothing else: no project key, grant or token does it, and the
  // secret is never sent to the identity service (these routes run before anything resolves a key). The project they
  // act on is the body's, which only the website can send.

  const websiteSecretDigest = deps.websiteSecret ? createHash("sha256").update(deps.websiteSecret).digest() : null;

  /** Refuses anything but the website's shared secret, in constant time; 503 where there is no website. */
  function requireWebsite(request: Request): void {
    if (!websiteSecretDigest) {
      throw new HttpError(503, "This deployment takes no calls from the PurrNet website: it runs without website identity", { code: "internal_unavailable" });
    }
    const supplied = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
    if (!timingSafeEqual(createHash("sha256").update(supplied).digest(), websiteSecretDigest)) {
      throw new HttpError(401, "Internal routes take only the PurrNet website's shared secret, as Authorization: Bearer", { code: "website_secret_invalid" });
    }
  }

  /**
   * A published schema (`GET /api/schema/...`): it names what this service offers, so only a caller with a credential
   * reads one (the service stays invisible to outsiders). Two kinds: the website's
   * shared secret (its dashboard's forms; compared first, in constant time, and so never sent to the identity service),
   * or anything `resolve` takes for a project (the MCP's admin key, a game's key; it reads, so a lapse allows it). Anyone
   * else, the method checked only after, gets exactly the answer of a path that does not exist. A credential that
   * cannot be resolved for any reason, a failure of ours (the identity service down) included, is anyone else too
   * (a 5xx there would tell an outsider with any bearer value
   * that the path exists). Its holder reads the schema again once the identity service answers.
   */
  async function schemaAnswer(request: Request, answer: () => Response): Promise<Response> {
    const supplied = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!supplied) throw new HttpError(404, "Not found");
    const isWebsite = websiteSecretDigest !== null && timingSafeEqual(createHash("sha256").update(supplied).digest(), websiteSecretDigest);
    if (!isWebsite) {
      try {
        await resolve(request);
      } catch {
        // Not logged here: anyone can send a bearer value, and the identity client warns of its own outage.
        throw new HttpError(404, "Not found");
      }
    }
    if (request.method !== "GET") throw methodNotAllowed("GET");
    return answer();
  }

  /**
   * Asks the hosting account to delete a torn-down scope's function now. Resolves to whether it is gone: true when the
   * platform deleted it (one already gone is done) or there is no platform that keeps functions (the dev host: nothing
   * outlives the process); false when the deletion failed, and then the caller keeps the scope's settings row, the
   * record that names the function, so the next teardown call tries again (a teardown never answers done while the code is still hosted). Logs the function's name and the error's kind,
   * never what the platform said.
   */
  /**
   * When each torn-down scope's function last failed to be deleted on this instance (epoch ms, oldest first): what a
   * teardown call orders by, so a scope that keeps failing goes after the others. Lost on a restart, which only puts
   * the order back to sorted; bounded so it never grows with failures.
   */
  const teardownFailedAt = new Map<string, number>();
  const MAX_TEARDOWN_FAILURES_KEPT = 10_000;

  async function deleteTornDownFunction(owner: string): Promise<boolean> {
    const platform = deps.functions?.platform;
    if (!platform?.deleteFunction) return true;
    const functionName = hostedFunctionName(owner);
    try {
      await platform.deleteFunction(functionName);
      return true;
    } catch (err) {
      console.error(`[backend] internal: the torn-down function ${functionName} could not be deleted now; its row stays and the next teardown call tries again:`, err instanceof Error ? err.name : "error");
      return false;
    }
  }

  /**
   * POST /api/internal/projects/teardown { projectId }: the website purged the project. Every scope of it
   * that keeps hosted versions loses its schedules, its rules (with their waiting deliveries) and its whole function
   * settings row (registry, hosted versions, hosting setting, signing keys, secrets, deploy trust), so `hostedOwners` no
   * longer names it, but only after the hosting account deleted its function, with every version and alias
   * (`HostingPlatform.deleteFunction`, the name derived from the owner id). Where that fails, the row stays (it is what
   * names the function), the scope is not cleared and the answer is 202 with it left: the website's next call tries
   * again, and nothing else of the project is erased before it is gone.
   * The website gives back the hosting places itself.
   *
   * Then everything else of the project goes: every row of every owner id
   * of the project in the stores' database (`ProjectPurge`), players' data and files, stats, inventories and orders,
   * friends and blocks, entities, tickets, logs, schedules, rules, project data, bans, payment marks and the privacy log
   * included, and the files' bytes (queued by their rows, removed by the sweep). A purged project never comes back, so
   * nothing guarding against an account coming back is kept. At most `teardownRowsPerCall` rows a call: 202 with
   * `remaining` while anything is left, 200 with `remaining: 0` once nothing is. Safe to send again.
   *
   * What this relies on: the secret is the website's alone, and the website sends it only after it purged the project
   * (its `purgeProject` queues the teardown in the statement that deletes the project). The project's keys no longer
   * resolve by then, so nothing new is written for it while it is erased.
   */
  async function projectTeardown(request: Request): Promise<Response> {
    requireWebsite(request);
    if (request.method !== "POST") throw methodNotAllowed("POST");
    const body = await readJsonObject(request, 1024);
    onlyFields(body, ["projectId"]);
    const projectId = body.projectId;
    if (typeof projectId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(projectId)) {
      throw new HttpError(400, "projectId must be the project's id: 1-64 letters, digits or -", { code: "invalid_project_id" });
    }
    const purge = deps.projectPurge;
    if (!purge) {
      throw new HttpError(503, "This deployment cannot erase a purged project's data (no purge for its stores): nothing was done; try again later", {
        code: "purge_unavailable",
      });
    }
    // No new work starts past this (wall clock: a deadline, not a date the app's clock may stand in for), so a call never
    // outlives the website's lease on it; what is left is answered 202 and the next call goes on. One piece of
    // work always runs, so every call makes progress.
    const until = Date.now() + limits.teardownDeadlineMs;
    const prefix = scopedOwnerPrefix(projectId);
    // Scopes not tried yet first, then the one whose deletion failed longest ago: a scope
    // that keeps failing, slowly, would otherwise use each call's deadline before the others are reached.
    const owners = (await functionSettings.hostedOwners())
      .filter((owner) => owner.startsWith(prefix))
      .sort((a, b) => (teardownFailedAt.get(a) ?? 0) - (teardownFailedAt.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
    const cleared: string[] = [];
    let tried = 0;
    for (const owner of owners) {
      if (tried > 0 && Date.now() >= until) break;
      tried++;
      // Schedules and rules stop first (they would call the code), then the function itself (the name derived from the
      // owner id, never from the request), the settings row last and only once the function is gone: until then the
      // owner is still listed, so a teardown that failed half way, or whose deletion failed, finds it again when the
      // website retries.
      await scheduleStore.delete(owner);
      await eventStore.deleteRules(owner);
      ruleCache.delete(owner);
      if (!(await deleteTornDownFunction(owner))) {
        // Wall clock, an order only: the failed one waits behind the rest, and the call goes on to them.
        teardownFailedAt.delete(owner);
        teardownFailedAt.set(owner, Date.now());
        if (teardownFailedAt.size > MAX_TEARDOWN_FAILURES_KEPT) teardownFailedAt.delete(teardownFailedAt.keys().next().value!);
        continue;
      }
      teardownFailedAt.delete(owner);
      await functionSettings.delete(owner);
      cleared.push(owner.slice(prefix.length));
    }
    if (cleared.length > 0) console.log(`[backend] internal: the hosted functions of project ${projectId} were torn down (${cleared.length} scopes)`);
    // The rows only once every hosted scope is torn down (the settings rows name the functions to delete), and only
    // before the deadline.
    const hostedLeft = cleared.length < owners.length;
    let removed = 0;
    if (!hostedLeft && (cleared.length === 0 || Date.now() < until)) {
      removed = (await purge.purge(projectId, limits.teardownRowsPerCall, until)).removed;
      // The files' bytes the purge queued go now where they can (a failure is the sweep's).
      if (Date.now() < until) {
        await removeDueObjects().catch((err) => {
          console.error("[backend] internal: removing a purged project's file bytes failed; the sweep tries again:", err instanceof Error ? err.name : "error");
        });
      }
    }
    // Then what is left is counted (a scope still hosted is its settings row, at least).
    const remaining = Math.max((await purge.purge(projectId, 0)).remaining, hostedLeft ? owners.length - cleared.length : 0);
    console.log(`[backend] internal: project ${projectId} purged: ${removed} rows removed, ${remaining} left`);
    return json({ projectId, cleared, remaining }, remaining === 0 ? 200 : 202);
  }

  /**
   * POST /api/internal/publishers/teardown { publisherId }: the website deleted the account that is this publisher
   *. Publisher data (`publisher:<id>:scope:<scope>`, `publisherOwner`) belongs to no project,
   * so no project's teardown reaches it; every row of every scope of it goes here, at most `teardownRowsPerCall` a call:
   * 202 with `remaining` while anything is left, 200 with `remaining: 0` once nothing is. Safe to send again.
   *
   * What this relies on: the secret is the website's alone, and the website sends it only for an account it deleted
   * (queued in the transaction that deletes it). The account's projects were purged first, so no key of theirs resolves
   * to this publisher any more and nothing new is written to it while it is erased.
   */
  async function publisherTeardown(request: Request): Promise<Response> {
    requireWebsite(request);
    if (request.method !== "POST") throw methodNotAllowed("POST");
    const body = await readJsonObject(request, 1024);
    onlyFields(body, ["publisherId"]);
    const publisherId = body.publisherId;
    if (typeof publisherId !== "string" || !PUBLISHER_ID_RE.test(publisherId)) {
      throw new HttpError(400, "publisherId must be the publisher's id: 1-64 letters, digits, _ or -", { code: "invalid_publisher_id" });
    }
    const purge = deps.projectPurge;
    if (!purge) {
      throw new HttpError(503, "This deployment cannot erase a publisher's data (no purge for its stores): nothing was done; try again later", {
        code: "purge_unavailable",
      });
    }
    const { removed } = await purge.purgePublisher(publisherId, limits.teardownRowsPerCall, Date.now() + limits.teardownDeadlineMs);
    const { remaining } = await purge.purgePublisher(publisherId, 0);
    console.log(`[backend] internal: a deleted account's publisher data: ${removed} rows removed, ${remaining} left`);
    return json({ publisherId, remaining }, remaining === 0 ? 200 : 202);
  }

  /**
   * POST /api/internal/functions/call { projectId, scope, function, args, cleanup? }: the website calling one of the studio's
   * functions for something it decided itself (a lobby's game needs a server started or stopped). It is a server's
   * call for no player, with no grant, and only of a function closed to players (`callers: "servers"`): one they could
   * call themselves would skip the website's own limits. Same allowance, limits and answers as
   * `POST /api/server/functions/<name>`, but `cleanup: true` (stopping what an earlier call started) still reaches
   * a studio's own endpoint in a month whose calls are spent. Never retried here.
   */
  async function websiteFunctionCall(request: Request): Promise<Response> {
    requireWebsite(request);
    if (request.method !== "POST") throw methodNotAllowed("POST");
    const body = await readJsonObject(request, limits.maxJsonBodyBytes);
    onlyFields(body, ["projectId", "scope", "function", "args", "cleanup"]);
    const { projectId, function: name } = body;
    if (typeof projectId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(projectId)) {
      throw new HttpError(400, "projectId must be the project's id: 1-64 letters, digits or -", { code: "invalid_project_id" });
    }
    const scope = typeof body.scope === "string" ? normalizeScope(body.scope) : null;
    if (!scope) throw new HttpError(400, INVALID_SCOPE_MESSAGE, { code: "invalid_scope" });
    const { cleanup = false } = body;
    if (typeof cleanup !== "boolean") throw new HttpError(400, "cleanup must be true or false", { code: "invalid_cleanup" });
    const project: ProjectContext = { projectId, scope, ownerId: scopedOwnerId(projectId, scope) };

    const key = requireFunctions();
    const { registry, keys, record, hosted } = await functionSetupOf(project.ownerId);
    const fn = registry?.functions.find((f) => f.name === name);
    if (!registry || !fn || callersOf(fn) !== "servers") {
      throw new HttpError(404, 'No such function in this project and scope whose callers are "servers"', { code: "function_not_found" });
    }
    const signing = keys.find((k) => k.id === registry.endpoint.signingKeyId);
    if (!signing) {
      console.error(`[backend] the functions of ${project.ownerId} name a signing key they do not hold`);
      throw functionSettingsUnreadable();
    }
    const args = body.args === undefined ? null : body.args;
    const argsBytes = Buffer.byteLength(JSON.stringify(args));
    if (argsBytes > fn.argsMaxBytes) {
      throw new HttpError(413, `args is ${argsBytes} bytes as JSON, more than "${fn.name}" takes (argsMaxBytes: ${fn.argsMaxBytes}); the function was not called`, {
        code: "function_args_too_large",
        limit: fn.argsMaxBytes,
      });
    }
    const outcome = await invokeFunction({
      project, registry, record, hosted, signing, fn, key, caller: "server", playerId: null, args, argsBytes, schedule: null, website: true, cleanup,
    });
    if (outcome.kind === "error") {
      throw new HttpError(422, `The function refused the call: ${outcome.error}`, { code: "function_error", functionError: outcome.error });
    }
    return json({ result: outcome.result });
  }

  async function route(request: Request, info: RequestInfo): Promise<Response> {
    let parts: string[];
    try {
      parts = new URL(request.url).pathname.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      throw new HttpError(400, "The URL's path could not be read: a %-escape in it is broken (encode names with encodeURIComponent)", { code: "invalid_url" });
    }
    const path = parts.join("/");

    if (path === "health") {
      // Unauthenticated: says nothing about how the service is set up, or why it is not ready.
      return (await isReady()) ? json({ status: "ok" }) : json({ status: "unavailable" }, 503);
    }

    const address = info.address.replace(/^::ffff:(?=\d+\.)/i, "");
    // A store's notifications have budgets of their own (`spendWebhook`), never the sending address's.
    const isWebhook = parts[0] === "api" && parts[1] === "webhooks" && parts[2] === "payments" && parts.length === 4;
    if (isWebhook && !hostingEgress.has(address)) return paymentWebhook(request, parts[3], info.address);
    if (hostingEgress.has(address)) await admitFromHosting(request, parts, address);
    else await spend(`network:${networkKey(info.address)}`, limits.networkPerMinute);

    // The website's own calls: its shared secret alone, checked before any key could be resolved.
    if (path === "api/internal/projects/teardown") return projectTeardown(request);
    if (path === "api/internal/publishers/teardown") return publisherTeardown(request);
    if (path === "api/internal/functions/call") return websiteFunctionCall(request);

    // Payments: where a web checkout returns to (static).
    if (path === "payments/done") return paymentDone(request);
    if (path === "api/payments/options") {
      const { project, player } = await requirePlayer(request);
      return paymentOptions(request, project, player.playerId);
    }
    // The published schemas: only for a caller with a credential (`schemaAnswer`); anyone else finds no such path.
    if (path === "api/schema/payments") return schemaAnswer(request, paymentSchema);
    if (parts[0] === "api" && parts[1] === "admin" && parts[2] === "payments" && parts.length <= 5) return paymentsAdmin(request, parts.slice(3));
    // Cloud code: the registry's schema and its admin routes.
    if (path === "api/schema/functions") return schemaAnswer(request, () => json(FUNCTIONS_SCHEMA));
    if (path === "api/schema/functions/github") return schemaAnswer(request, () => json(DEPLOY_TRUST_SCHEMA));
    if (path === "api/schema/functions/schedules") return schemaAnswer(request, () => json(SCHEDULES_SCHEMA));
    // Events and rules: the catalog and the rules' schema, the rules' admin routes, a server's custom events.
    if (path === "api/schema/events" || path === "api/schema/events/rules" || path === "api/schema/events/analytics") {
      return schemaAnswer(request, () =>
        json(path === "api/schema/events" ? EVENTS_SCHEMA : path === "api/schema/events/rules" ? RULES_SCHEMA : ANALYTICS_SCHEMA)
      );
    }
    if (path === "api/admin/events/analytics") return analyticsAdmin(request);
    // .../events/rules[/check|<name>/test|<name>/runs]
    if (parts[0] === "api" && parts[1] === "admin" && parts[2] === "events" && parts[3] === "rules" && parts.length <= 6) return rulesAdmin(request, parts.slice(4));
    if (path === "api/server/events") return serverEvent(request);
    // .../functions[/usage|github|signing-keys[/<id>]|schedules[/<name>/run|runs]]
    if (parts[0] === "api" && parts[1] === "admin" && parts[2] === "functions" && parts.length <= 6) return functionsAdmin(request, parts.slice(3));
    if (parts[0] === "api" && parts[1] === "hosting" && parts.length === 3) return hostingRoute(request, parts[2]);
    if (parts[0] === "api" && parts[1] === "functions" && parts.length === 3) return callFunction(request, parts[2], "player");
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "functions" && parts.length === 4) return callFunction(request, parts[3], "server");
    // A player's purchases (/api/player/purchases[/redeem|checkout|<id>[/finish]]), and a server's on one player.
    if (parts[0] === "api" && parts[1] === "player" && parts[2] === "purchases" && parts.length <= 5) {
      // The player's own address, for a store that needs the buyer's (Steam's web approval); a server's call has none.
      return playerPurchases(request, await asPlayer(request), parts.slice(3), address);
    }
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "players" && parts[4] === "purchases" && parts.length <= 7) {
      return playerPurchases(request, await requireServer(request, parts[3], "purchases"), parts.slice(5));
    }
    if (path === "api/lobby/auth") return auth(request, info);
    if (path === "api/lobby/auth/links") return links(request, info);
    if (path === "api/player") return account(request);
    // Names: a player's check before giving one, finding a player by name, and a studio's server's view of who holds one.
    if (path === "api/player/name-check") return nameCheck(request);
    if (parts[0] === "api" && parts[1] === "players" && parts[2] === "by-name" && parts.length === 4) return findPlayerByName(request, parts[3]);
    if (path === "api/server/names") return serverNames(request);
    if (path === "api/player/ticket") return issueTicket(request);
    if (path === "api/server/tickets/verify") return verifyTicket(request);
    if (path === "api/player/export") {
      if (request.method !== "GET") throw methodNotAllowed("GET");
      // A banned player may still take a copy of what is held about them, their ban included.
      const { project, player } = await requirePlayer(request, { whileBanned: true });
      const subject = { project, playerId: player.playerId, entityId: PLAYER_ENTITY, actor: "player" as const };
      return exportPlayer(request, subject, { displayName: player.displayName, provider: player.provider });
    }
    if (path === "api/player/stats") return playerStats(request, await asStatsPlayer(request));
    // Leaderboards: /api/leaderboards/<name>[/me] for a signed-in player, /api/server/leaderboards/<name> for a server.
    if (parts[0] === "api" && parts[1] === "leaderboards" && (parts.length === 3 || (parts.length === 4 && (parts[3] === "me" || parts[3] === "friends")))) {
      const subject = await asStatsPlayer(request);
      if (parts[3] === "friends") return leaderboardOfFriends(request, subject as Subject & { actor: "player" }, parts[2]);
      return parts.length === 3 ? leaderboardPage(request, subject.project, parts[2], "player") : leaderboardAroundMe(request, subject, parts[2]);
    }
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "leaderboards" && parts.length === 4) {
      return leaderboardPage(request, await requireSecretKey(request), parts[3], "server");
    }
    if (parts[0] === "api" && parts[1] === "support" && parts[2] === "leaderboards" && parts.length === 4) {
      return leaderboardPage(request, await requireSupportGrant(request), parts[3], "support");
    }
    // The project's purchases across its players: for its server, and for the dashboard without saying whose they are.
    if (path === "api/server/purchases") return projectPurchases(request, await requireSecretKey(request), "server");
    if (path === "api/support/purchases") return projectPurchases(request, await requireSupportGrant(request), "support");
    // What an id is: /api/entities/<id> for a signed-in player (a budget of its own), /api/server/entities/<id> for a server.
    if (parts[0] === "api" && parts[1] === "entities" && parts.length === 3) {
      const { project, player } = await requirePlayer(request);
      await spend(`entity-lookups:${project.ownerId}:${player.playerId}`, limits.entityLookupsPerMinute);
      return lookup(request, project, player.playerId, parts[2]);
    }
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "entities" && parts.length === 4) {
      return lookup(request, await requireSecretKey(request), null, parts[3]);
    }
    // The entity types a player's client may see (/api/player/entities), and every declared one for a server.
    if (path === "api/player/entities") return entityTypeList(request, await asPlayer(request));
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "players" && parts[4] === "entities" && parts.length === 5) {
      return entityTypeList(request, await requireServer(request, parts[3], "entities"));
    }
    // A player's entities: /api/player/entities/<type>[/<entityId>[/data|files|stats[/<name>]]]. Using the
    // stats of one stores the player's leaderboard name, as their own stats do: an entity's board shows it.
    if (parts[0] === "api" && parts[1] === "player" && parts[2] === "entities" && parts.length >= 4 && parts.length <= 8) {
      const { project, player } = await requirePlayer(request);
      const subject = { project, playerId: player.playerId, entityId: PLAYER_ENTITY, actor: "player" as const };
      return playerEntities(request, subject, parts.slice(3), () => storeLeaderboardName(request, project, player));
    }
    // Another player's entity, its public values and files: /api/players/<playerId>/entities/<type>/<entityId>/data|files[/<name>]. GET only.
    if (parts[0] === "api" && parts[1] === "players" && parts[3] === "entities" && parts.length >= 7 && parts.length <= 8) {
      return playerEntities(request, (await asVisitor(request, parts[2])) as Subject & { actor: "visitor" }, parts.slice(4));
    }
    // A server on one player's entities: /api/server/players/<playerId>/entities/<type>[/<entityId>[/data|files|stats[/<name>]]].
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "players" && parts[4] === "entities" && parts.length >= 6 && parts.length <= 10) {
      return playerEntities(request, await requireServer(request, parts[3], "entities"), parts.slice(5));
    }
    if (path === "api/schema/stats") return schemaAnswer(request, () => json(STATS_SCHEMA));
    if (path === "api/admin/stats") return statDefinitionsAdmin(request);
    if (path === "api/admin/stats/check") return statDefinitionsCheck(request);
    // Items and inventory: the catalog for players, a player's own stacks, the catalog's schema and its admin routes.
    // A server's view of one player's inventory is under /api/server/players/<id>/inventory, below.
    if (path === "api/catalog") return itemCatalog(request);
    if (path === "api/player/inventory") return playerInventory(request, await asPlayer(request));
    if (path === "api/player/inventory/history") return inventoryHistory(request, await asPlayer(request));
    if (path === "api/schema/items") return schemaAnswer(request, () => json(itemsSchemaFor(paymentProviders)));
    if (path === "api/admin/items") return itemCatalogAdmin(request);
    if (path === "api/admin/items/check") return itemCatalogCheck(request);
    if (path === "api/admin/items/player-view") return itemPlayerView(request);
    // Trading: a player's offers (/api/player/trades[/<id>[/accept]]), and the game's server on one (/api/server/trades/<id>[/approve|reject]).
    if (parts[0] === "api" && parts[1] === "player" && parts[2] === "trades" && parts.length <= 5) {
      return playerTrades(request, await asPlayer(request), parts.slice(3));
    }
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "trades" && (parts.length === 4 || parts.length === 5)) {
      return serverTrades(request, parts.slice(3));
    }
    // Seasons: the calendar for players, its schema and admin routes; a holder's battle passes (/passes[/<season>/claim]).
    if (path === "api/seasons") return seasonsForPlayers(request);
    if (path === "api/schema/seasons") return schemaAnswer(request, () => json(SEASONS_SCHEMA));
    if (path === "api/admin/seasons") return seasonsAdmin(request);
    if (path === "api/admin/seasons/check") return seasonsCheck(request);
    if (parts[0] === "api" && parts[1] === "player" && parts[2] === "passes" && parts.length <= 5) {
      return playerPasses(request, await asPlayer(request), parts.slice(3));
    }
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "players" && parts[4] === "passes" && parts.length <= 7) {
      return playerPasses(request, await requireServer(request, parts[3], "passes"), parts.slice(5));
    }
    if (parts[0] === "api" && parts[1] === "player" && parts.length <= 4) {
      if (parts[2] === "data") return playerData(request, await asPlayer(request), parts[3]);
      if (parts[2] === "files") return playerFiles(request, await asPlayer(request), parts[3]);
    }
    // Friends, follows and blocks: /api/player/friends[/<playerId>[/accept]], following, followers, blocked.
    // Through asStatsPlayer: a player using friends stores the name their friends see them under.
    if (parts[0] === "api" && parts[1] === "player" && FRIEND_ROUTES.includes(parts[2]) && parts.length <= 5) {
      return playerFriends(request, (await asStatsPlayer(request)) as Subject & { actor: "player" }, parts.slice(2));
    }
    // Friend codes: /api/player/friend-code[/reset], and who holds one: /api/player/friend-codes/<code>.
    if (parts[0] === "api" && parts[1] === "player" && parts[2] === "friend-code" && (parts.length === 3 || (parts.length === 4 && parts[3] === "reset"))) {
      return playerFriendCode(request, (await asStatsPlayer(request)) as Subject & { actor: "player" }, parts.length === 4);
    }
    if (parts[0] === "api" && parts[1] === "player" && parts[2] === "friend-codes" && parts.length === 4) {
      return friendCodeLookup(request, (await asStatsPlayer(request)) as Subject & { actor: "player" }, parts[3]);
    }
    // Another player's public values and files: /api/players/<playerId>/data[/<key>] and /files[/<name>]. GET only.
    if (parts[0] === "api" && parts[1] === "players" && parts.length >= 4 && parts.length <= 5 && (parts[3] === "data" || parts[3] === "files")) {
      const subject = await asVisitor(request, parts[2]);
      return parts[3] === "data" ? playerData(request, subject, parts[4]) : playerFiles(request, subject, parts[4]);
    }
    // The policy format, for an editor to build its form and help from: it describes the service, so a credential reads it.
    if (path === "api/schema/policy") return schemaAnswer(request, () => json(POLICY_SCHEMA));
    // Publisher data: shared by every game of the account that owns the project. Three paths, one key type each.
    if (parts[0] === "api" && parts[1] === "publisher" && parts[2] === "data" && parts.length <= 4) {
      return publisherData(request, (await requirePlayer(request)).project, "player", parts[3]);
    }
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "publisher" && parts[3] === "data" && parts.length <= 5) {
      return publisherData(request, await requireSecretKey(request), "server", parts[4]);
    }
    if (parts[0] === "api" && parts[1] === "admin" && parts[2] === "publisher" && parts[3] === "data" && parts.length <= 5) {
      return publisherData(request, await requireAdminKey(request), "admin", parts[4]);
    }
    // Legacy imports: the migration tool stages old accounts; the game's server applies one to the player it verified.
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "imports" && parts.length === 5) {
      return importLedger(request, await requireSecretKey(request), parts[3], parts[4]);
    }
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "players" && parts[4] === "imports" && parts.length === 7) {
      return applyImport(request, await requireServer(request, parts[3], "imports"), parts[5], parts[6]);
    }
    // Project data: one game's shared state. Players read, servers read and write, the admin key reads and writes.
    if (parts[0] === "api" && parts[1] === "project" && parts[2] === "data" && parts.length <= 4) {
      return projectData(request, (await requirePlayer(request)).project, "player", parts[3]);
    }
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "project" && parts[3] === "data" && parts.length <= 5) {
      return projectData(request, await requireSecretKey(request), "server", parts[4]);
    }
    if (parts[0] === "api" && parts[1] === "admin" && parts[2] === "project" && parts[3] === "data" && parts.length <= 5) {
      return projectData(request, await requireAdminKey(request), "admin", parts[4]);
    }
    // The Admin API: the project's configuration, with the admin key.
    if (path === "api/admin/policy") return accessPolicy(request);
    if (path === "api/admin/policy/check") return accessPolicyCheck(request);
    if (path === "api/admin/scopes") return projectScopes(request);
    if (path === "api/admin/privacy-log") return privacyLog(request);
    if (path === "api/admin/config-log") return configHistory(request);
    // The dashboard deleting a player: /api/erasure/players/<playerId>, DELETE only, with an erasure grant.
    if (parts[0] === "api" && parts[1] === "erasure" && parts[2] === "players" && parts.length === 4) {
      const subject = await requireErasure(request, parts[3]);
      if (request.method !== "DELETE") throw methodNotAllowed("DELETE");
      return deletePlayer(request, subject);
    }
    // The dashboard's support view: /api/support/players/<playerId>/data[/<key>] and /files (the list). GET only.
    if (parts[0] === "api" && parts[1] === "support" && parts[2] === "players" && parts.length >= 5 && parts.length <= 6) {
      const subject = await requireSupport(request, parts[3]);
      if (request.method !== "GET") throw methodNotAllowed("GET");
      const listsFiles = parts[4] === "files" && parts.length === 5;
      if (parts[4] !== "data" && !listsFiles) throw new HttpError(404, "Not found");
      await recordView(subject);
      return parts[4] === "data" ? playerData(request, subject, parts[5]) : playerFiles(request, subject, undefined);
    }
    // A server and friend codes: one player's (/api/server/players/<playerId>/friend-code[/reset]), and who holds one.
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "players" && parts[4] === "friend-code" && (parts.length === 5 || (parts.length === 6 && parts[5] === "reset"))) {
      return playerFriendCode(request, await requireServer(request, parts[3], "friends"), parts.length === 6);
    }
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "friend-codes" && parts.length === 4) {
      const project = await requireSecretKey(request);
      return friendCodeLookup(request, { project, playerId: "", entityId: PLAYER_ENTITY, actor: "server" }, parts[3]);
    }
    // A server managing one player's friends, follows and blocks: /api/server/players/<playerId>/friends|following|...
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "players" && FRIEND_ROUTES.includes(parts[4]) && parts.length <= 7) {
      return playerFriends(request, await requireServer(request, parts[3], "friends"), parts.slice(4));
    }
    // A game server's ban of one player id: /api/server/players/<playerId>/ban. The secret key only.
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "players" && parts[4] === "ban" && parts.length === 5) {
      return playerBan(request, await requireServer(request, parts[3], "ban"));
    }
    // Trusted servers: /api/server/players/<playerId>[/data|files[/<name>]]
    if (parts[0] === "api" && parts[1] === "server" && parts[2] === "players" && parts.length >= 4 && parts.length <= 6) {
      const renaming = parts.length === 4 && request.method === "PATCH";
      const subject = await requireServer(request, parts[3], renaming ? "name" : playerRouteOf(parts.slice(4)));
      // A server renaming the player: a function may, for the player who called it (`HOSTED_GRANT_ROUTES`).
      if (renaming) return serverRenamePlayer(request, subject);
      if (parts.length === 4) {
        // A function never deletes the account of the player who called it: that stays with the player and the studio.
        refuseGrant(request);
        if (request.method !== "DELETE") throw methodNotAllowed("PATCH", "DELETE");
        // The studio erasing a player: everything, and the account with it.
        return deletePlayer(request, subject);
      }
      if (parts.length === 5 && parts[4] === "export") {
        // Nor takes the player's whole export: a function reads what it needs through the data routes.
        refuseGrant(request);
        if (request.method !== "GET") throw methodNotAllowed("GET");
        return exportPlayer(request, subject, {});
      }
      if (parts.length === 5 && parts[4] === "stats") return playerStats(request, subject);
      if (parts.length === 5 && parts[4] === "inventory") return playerInventory(request, subject);
      if (parts.length === 6 && parts[4] === "inventory" && parts[5] === "history") return inventoryHistory(request, subject);
      if (parts[4] === "data") return playerData(request, subject, parts[5]);
      if (parts[4] === "files") return playerFiles(request, subject, parts[5]);
    }
    throw new HttpError(404, "Not found");
  }

  return {
    runDueSchedules,
    runDueEvents,
    removeDueObjects,
    retryFulfillments,
    checkHostedDeploys,
    flushFileDownloads: () => fileDownloads.flush(),
    async fetch(request, info = { address: "" }) {
      bodyDeadlines.set(request, { small: limits.bodyReadMs, large: limits.fileBodyReadMs });
      let response: Response;
      if (request.method === "OPTIONS") {
        response = new Response(null, { status: 204 });
      } else {
        // Whether the request wrote anything: then a busy pool after it is not "nothing was done" (`database_busy`).
        let wrote = false;
        try {
          // Whatever the route answered, failures too (a write may land before a later step fails), is checked.
          let answered: Response | undefined;
          let failed: unknown;
          const trace: RequestTrace = {
            request,
            writeId: randomBytes(16).toString("hex"),
            subjects: [],
            touched: [],
            deleting: false,
            wrote: false,
            admitted: new Set(),
            releases: [],
            deletionSeen: new Map(),
          };
          try {
            try {
              answered = await traces.run(trace, () => route(request, info));
            } catch (err) {
              failed = err;
            }
            try {
              if (await writtenAfterDeletion(request, trace)) {
                throw new HttpError(410, "The account was deleted while this request ran; nothing it wrote was kept", { code: "account_deleted" });
              }
            } catch (err) {
              // The route's answer is not sent: its body lets go of what it holds (a download's place in flight).
              void answered?.body?.cancel().catch(() => {});
              throw err;
            }
          } finally {
            wrote = trace.wrote;
            // Only once the late-write check is done: what it removes is still this request's work.
            for (const release of trace.releases) release();
          }
          if (failed !== undefined) throw failed;
          response = holdLargeAnswer(request, info, trace, answered as Response);
        } catch (err) {
          if (err instanceof HttpError) {
            const code = typeof err.extra.code === "string" ? err.extra.code : (FALLBACK_CODES[err.status] ?? "internal_error");
            response = json({ error: plainMessage(err, request), ...err.extra, code }, err.status, err.headers);
          } else if (err instanceof DatabaseBusyError && !wrote) {
            // Ours, and passing: no connection came free in time, and the call that waited asked nothing of the database.
            response = json({ error: "The service is busy; send the request again", code: "database_busy" }, 503, { "retry-after": "1" });
          } else if (err instanceof EntityGoneError) {
            // A write found its entity deleted, in the store's own step: nothing was written, and the answer is
            // the one an entity that is not there gets on every route.
            response = json({ error: NO_SUCH_ENTITY_MESSAGE, code: "not_found" }, 404);
          } else {
            // The route's first segments and where it failed: never the query string, the rest of the path (a player
            // id, a value's name) or the error's message (a store's error may quote the row it refused).
            const route = new URL(request.url).pathname.split("/").slice(0, 4).join("/");
            const where = err instanceof Error ? (err.stack ?? "").split("\n").slice(1, 8).join("\n") : "";
            console.error(`[backend] ${request.method} ${route}... failed: ${err instanceof Error ? err.name : typeof err}\n${where}`);
            response = json({ error: internalErrorMessage(support), code: "internal_error" }, 500);
          }
        }
      }
      for (const [name, value] of Object.entries(CORS_HEADERS)) response.headers.set(name, value);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.headers.set(name, value);
      const projectId = meteredProject.get(request);
      if (projectId !== undefined && deps.usage) {
        try {
          deps.usage.record(projectId, { status: response.status, bytes: bodyBytes.get(request) ?? 0 });
        } catch (err) {
          // Counting is never worth a player's answer.
          console.error("[backend] usage could not be counted:", err instanceof Error ? err.name : "error");
        }
      }
      return response;
    },
  };
}

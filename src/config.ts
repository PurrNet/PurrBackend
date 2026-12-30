import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { PAYMENT_PROVIDERS } from "./payments/registry.ts";
import type { PaymentSales } from "./ports.ts";
import { readSealingKey } from "./seal.ts";

// Everything the environment decides, validated before anything starts. A
// setting that would be unsafe is a startup error, never a warning: a
// service that started is assumed to be safe to reach.
//
//   PORT                          default 47613
//   HOST                          default 127.0.0.1
//   PURR_BACKEND_DATA_DIR         default ./.data (SQLite file + object folder)
//   PURR_BACKEND_IDENTITY         "local" (default) or "website"
//   PURR_BACKEND_LOCAL_PUBLISHERS "projectId=publisherId,..." for local identity: which account owns which
//                                 project, for publisher data. Unlisted projects belong to the publisher "local".
//   PURR_BACKEND_LOCAL_PROJECTS   "key=projectId,key2=projectId2" for local identity;
//                                 a key that starts with sk_ is that project's secret (server) key,
//                                 one that starts with ak_ its admin (configuration) key
//   PURR_BACKEND_LOCAL_PROVIDERS  "system-uuid,username-password": the sign-ins local identity accepts. Default
//                                 both, or only system-uuid with PURR_BACKEND_DATABASE_URL set, where
//                                 username-password stops the start (see LOCAL_PROVIDERS_WITH_A_SHARED_DATABASE)
//   PURR_WEBSITE_URL              for website identity; https unless it is this machine
//   PURR_WEBSITE_SECRET           for website identity; at least 32 characters
//   PURR_BACKEND_CLIENT_IP_HEADER the proxy's client-address header (e.g. fly-client-ip);
//                                 set it only when every request comes through that proxy
//
// Player data and the file index (default: the SQLite file in the data dir):
//   PURR_BACKEND_DATABASE_URL       postgres://... : use PostgreSQL instead
//   PURR_BACKEND_DATABASE_SCHEMA    default purr_backend
//   PURR_BACKEND_DATABASE_POOL_MAX  default 8
//   PURR_BACKEND_DATABASE_CAPACITY_BYTES  the database's capacity: operators are told at 80% and 100% (website identity)
//   PURR_BACKEND_DATABASE_TLS       "verify" (default off this machine), "no-verify" or "off"
//   PURR_BACKEND_DATABASE_CA        PEM root to check the certificate against (a provider's own CA); verify only
//   PURR_BACKEND_DATABASE_POOLER    "none" (default) or "transaction": the role must then carry statement_timeout
//
// Files (default: a folder in the data dir). All five, or none:
//   PURR_BACKEND_S3_ENDPOINT, _REGION, _BUCKET, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY
//   PURR_BACKEND_OBJECT_CACHE_MB    memory for recently used objects in front of S3; default 64, 0 = none
//
// Rate limits shared by every instance (default: per process):
//   PURR_BACKEND_VALKEY_URL         redis:// or rediss://, user and password in the URL
//   PURR_BACKEND_VALKEY_TLS         "verify" (default off this machine), "no-verify" or "off"
//   PURR_BACKEND_VALKEY_PREFIX      default "purr-backend:"; letters, digits, : _ - and ending in :
//
// The privacy log (that deletions and exports happened) names players by a keyed hash:
//   PURR_BACKEND_PRIVACY_KEY        at least 32 characters, the same on every instance, never changed.
//                                   Required with website identity; unset with local identity, a
//                                   random key kept in the data dir.
//
// Secrets at rest: payments and cloud code:
//   PURR_BACKEND_SEALING_KEY        32 bytes, as 64 hex characters or base64: seals the payment providers' secret
//                                   settings and the cloud code signing secrets. Unset: every payment and functions
//                                   route answers 503. Another size stops the start. The same on every instance,
//                                   never changed.
//   PURR_BACKEND_PAYMENTS_KEY       its older name, still read when PURR_BACKEND_SEALING_KEY is unset. Both set to
//                                   different keys stops the start.
//   PURR_BACKEND_PAYMENTS           "on": payments on (needs the sealing key). "closing": no new checkout starts, while
//                                   what was started still finishes and stores' notifications and refunds are heard: the
//                                   way to turn payments off (then "off" some days later). Unset, empty or "off": off,
//                                   every payment route and webhook 503; anything else stops the start.
//   PURR_BACKEND_PAYMENTS_PROVIDERS the stores that may sell, by id, comma-separated (steam,stripe). Unset: every store
//                                   but those nobody has tried yet (`PaymentProvider.untried`).
//   PURR_BACKEND_PAYMENTS_CLOSED_PROJECTS  project ids that may sell nothing. A closed store or project starts no
//                                   checkout and redeems no receipt; its notifications and refunds are still heard.
//   PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS  "on": function endpoints may be http on this machine (npm run demo). Only
//                                   with HOST on this machine; anything else stops the start.
//   PURR_BACKEND_PUBLIC_URL         where stores reach this service (webhook URLs, the return page); https unless it
//                                   is this machine. Unset: providers that need a webhook cannot be set up.
//
// PurrNet-hosted functions:
//   PURR_BACKEND_EGRESS_KEY         32 bytes (hex or base64), never the sealing key: signs each hosted call's egress
//                                   token (Ed25519 seed). The proxy holds only its public key (npm run egress-key
//                                   prints both). Unset: hosted calls answer 503.
//   PURR_BACKEND_HOSTING_EGRESS_ADDRESSES  the proxy's public addresses, comma separated: requests from them reach
//                                   only /api/server/... and /health, with a call's grant, outside the per-network
//                                   budget. Anything but addresses stops the start.
//   PURR_BACKEND_DEV_HOSTING        "on": hosted functions are built and run on this machine by PurrServices' dev host
//                                   (npm run demo), unsandboxed. Only with HOST on this machine; anything else stops
//                                   the start. Hosted calls still need PURR_BACKEND_EGRESS_KEY.
//   PURR_BACKEND_HOSTING            "aws": hosted functions are built, published and run in the hosting account
//                                   (infra/). Needs all of:
//     PURR_BACKEND_HOSTING_REGION             e.g. us-east-1
//     PURR_BACKEND_HOSTING_ACCESS_KEY_ID      the invoke-only IAM user's key (infra's BackendInvoker): it may invoke
//     PURR_BACKEND_HOSTING_SECRET_ACCESS_KEY  hosted functions and the deployer, nothing else
//     PURR_BACKEND_HOSTING_DEPLOYER           the deployer's name, purr-sys-deployer
//     PURR_BACKEND_HOSTING_BASELINE           the lowest runtime baseline a version may run at
//                                   Any of them missing or malformed stops the start; never with PURR_BACKEND_DEV_HOSTING.
//     PURR_BACKEND_STANDALONE_HOSTED_HOURS    with local identity only (no website, so no plans, allowance or ceiling):
//                                   the hosted compute each project may use in a UTC month, in whole hours (1 to
//                                   100000; at 256 MB). Required then, refused anywhere else. Past it, hosted calls answer 429 hosting_compute_exceeded.

export const DEFAULT_PORT = 47613;
export const DEFAULT_LOCAL_PROJECT_KEY = "pk_pub_local";
export const DEFAULT_LOCAL_SECRET_KEY = "sk_local";
export const DEFAULT_LOCAL_ADMIN_KEY = "ak_local";
// The same project twice: its public key for game clients, its secret key for trusted servers.
const DEFAULT_LOCAL_PROJECTS =
  `${DEFAULT_LOCAL_PROJECT_KEY}=00000000-0000-4000-8000-000000000001,` +
  `${DEFAULT_LOCAL_SECRET_KEY}=00000000-0000-4000-8000-000000000001,` +
  `${DEFAULT_LOCAL_ADMIN_KEY}=00000000-0000-4000-8000-000000000001`;
const PROJECT_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const HEADER_NAME_RE = /^[a-z0-9-]{1,64}$/;
const MIN_SECRET_LENGTH = 32;
const MIN_LOCAL_KEY_LENGTH_WHEN_EXPOSED = 24;

/** Every sign-in local identity knows (`src/local/identity.ts`), in the order they are listed. */
export const LOCAL_PROVIDERS = ["system-uuid", "username-password"] as const;
export type LocalProvider = (typeof LOCAL_PROVIDERS)[number];
// Local identity keeps accounts in this machine's SQLite file. With PostgreSQL the players' data is elsewhere and
// outlives that file (a deploy without a volume loses it). A username-password player id is derived from the
// username alone, so whoever registered the same name after the loss would get the old player's data. A device id
// is a secret only its device holds, so system-uuid lands on the same player for the same device and no one else.
const LOCAL_PROVIDERS_WITH_A_SHARED_DATABASE: readonly LocalProvider[] = ["system-uuid"];

export type IdentityConfig =
  | { mode: "local"; projects: Map<string, string>; publishers: Map<string, string>; providers: LocalProvider[] }
  | { mode: "website"; websiteUrl: string; sharedSecret: string };

export interface DatabaseConfig {
  url: string;
  schema: string;
  poolMax: number;
  /** verify: TLS with a checked certificate. no-verify: encrypted, unchecked. off: plain. */
  tls: "verify" | "no-verify" | "off";
  /** PEM root(s) to check the server's certificate against instead of Node's own; only with "verify". */
  ca: string | null;
  /**
   * none: the service sets its own statement timeout when it connects. transaction: a transaction pooler
   * (Supabase's, port 6543) that refuses that, so the role must carry one; the start checks it does.
   */
  pooler: "none" | "transaction";
  /** The database's capacity (the disk its plan includes) for the operators' size alerts at 80% and 100%; null: none. */
  capacityBytes: number | null;
}

export interface S3Settings {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface ValkeyConfig {
  url: string;
  tls: "verify" | "no-verify" | "off";
  prefix: string;
}

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  identity: IdentityConfig;
  /**
   * Whom a failure of ours tells callers to tell (`SupportContact` in app.ts): "purrnet" only with website identity, which
   * holds the PurrNet website's own secret and so is PurrNet's deployment; any other is its operator's.
   */
  support: "purrnet" | "operator";
  /** Null = SQLite in the data dir. */
  database: DatabaseConfig | null;
  /** Null = a folder in the data dir. */
  s3: S3Settings | null;
  /** Bytes of memory for objects in front of S3. */
  objectCacheBytes: number;
  /** Null = rate limits per process. */
  valkey: ValkeyConfig | null;
  /** Null = derived from the website secret, or kept in the data dir (see main.ts). */
  privacyKey: string | null;
  /** Lower-case header to read the client address from, or null for the socket address. */
  clientIpHeader: string | null;
  /** Seals payment secrets and cloud code signing secrets; null: payments and functions are off (503). */
  sealingKey: Buffer | null;
  /**
   * The sealing key when payments are on (`PURR_BACKEND_PAYMENTS=on`), else null: payments off, every payment route and
   * webhook 503 `payments_unavailable`. Its own switch: cloud code needs
   * the sealing key too, so the key alone must never turn payments on.
   */
  paymentsKey: Buffer | null;
  /** What is sold while payments are on (`PURR_BACKEND_PAYMENTS=closing`, `..._PROVIDERS`, `..._CLOSED_PROJECTS`). */
  paymentSales: PaymentSales;
  /** Local development only: function endpoints may be http on this machine (`PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS`). */
  functionsLocalEndpoints: boolean;
  /** Local development only: hosted functions are built and run on this machine (`PURR_BACKEND_DEV_HOSTING`). */
  devHosting: boolean;
  /** This service's address as stores reach it, without a trailing slash; null when not set. */
  publicUrl: string | null;
  /** Seed of the Ed25519 key hosted calls' egress tokens are signed with; null: no hosted calls (503). */
  egressKey: Buffer | null;
  /** The addresses hosted functions reach this service from (the egress proxy's); empty: none known. */
  hostingEgressAddresses: string[];
  /** Hosted functions in the AWS hosting account (`PURR_BACKEND_HOSTING=aws`); null: not on AWS. */
  awsHosting: AwsHostingConfig | null;
  /**
   * AWS hosting with local identity: each project's hosted compute per UTC month, in hours
   * (`PURR_BACKEND_STANDALONE_HOSTED_HOURS`); null anywhere else, where the website's ceiling (or no AWS) applies.
   */
  standaloneHostedHours: number | null;
}

export interface AwsHostingConfig {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  deployerFunction: string;
  baseline: number;
}

/**
 * The sealing key: `PURR_BACKEND_SEALING_KEY`, or its older name `PURR_BACKEND_PAYMENTS_KEY` while a deployment still
 * sets only that. Both set to different keys stops the start: secrets sealed under one would not open under the other.
 */
function loadSealingKey(env: Record<string, string | undefined>): Buffer | null {
  const current = env.PURR_BACKEND_SEALING_KEY?.trim() ? readSealingKey(env.PURR_BACKEND_SEALING_KEY, "PURR_BACKEND_SEALING_KEY") : null;
  const older = env.PURR_BACKEND_PAYMENTS_KEY?.trim() ? readSealingKey(env.PURR_BACKEND_PAYMENTS_KEY, "PURR_BACKEND_PAYMENTS_KEY") : null;
  if (current && older && !current.equals(older)) {
    throw new Error("PURR_BACKEND_SEALING_KEY and PURR_BACKEND_PAYMENTS_KEY are both set, to different keys: set only PURR_BACKEND_SEALING_KEY, to the key the secrets were sealed with");
  }
  return current ?? older;
}

/**
 * `PURR_BACKEND_PAYMENTS`: `on` turns payments on, `closing` too but starts no new checkout, unset, empty or `off` leaves
 * them off; anything else stops the start (fail closed: a typo never turns them on, and never leaves an operator thinking
 * they are). On and closing need the sealing key.
 */
function loadPaymentsKey(env: Record<string, string | undefined>, sealingKey: Buffer | null): Buffer | null {
  const raw = env.PURR_BACKEND_PAYMENTS;
  if (raw === undefined || raw === "" || raw === "off") return null;
  if (raw !== "on" && raw !== "closing") throw new Error('PURR_BACKEND_PAYMENTS must be "on", "closing" or "off" (unset is off)');
  if (!sealingKey) throw new Error(`PURR_BACKEND_PAYMENTS=${raw} needs PURR_BACKEND_SEALING_KEY: the stores' secrets are sealed with it`);
  return sealingKey;
}

/** The operator's switches over what is sold while payments are on (`PaymentSales`). A name that is not one stops the start. */
function loadPaymentSales(env: Record<string, string | undefined>): PaymentSales {
  const listOf = (raw: string | undefined) => (raw ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  const known = PAYMENT_PROVIDERS.map((p) => p.id);
  const providers = listOf(env.PURR_BACKEND_PAYMENTS_PROVIDERS);
  if (providers.some((id) => !known.includes(id))) {
    throw new Error(`PURR_BACKEND_PAYMENTS_PROVIDERS must be a comma-separated list of ${known.join(", ")}`);
  }
  const closedProjects = listOf(env.PURR_BACKEND_PAYMENTS_CLOSED_PROJECTS);
  if (closedProjects.some((id) => !/^[A-Za-z0-9-]{1,64}$/.test(id))) {
    throw new Error("PURR_BACKEND_PAYMENTS_CLOSED_PROJECTS must be a comma-separated list of project ids");
  }
  return { closing: env.PURR_BACKEND_PAYMENTS === "closing", providers: providers.length > 0 ? providers : null, closedProjects };
}

function loadPublicUrl(env: Record<string, string | undefined>): string | null {
  const raw = env.PURR_BACKEND_PUBLIC_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`PURR_BACKEND_PUBLIC_URL "${raw}" is not a URL`);
  }
  // Stores send payment notifications here, and players are sent back here from a checkout.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    throw new Error("PURR_BACKEND_PUBLIC_URL must be https (http is accepted only for this machine)");
  }
  if (url.username || url.password) throw new Error("PURR_BACKEND_PUBLIC_URL must not carry credentials");
  if (url.search || url.hash) throw new Error("PURR_BACKEND_PUBLIC_URL must have no query or fragment");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * `PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS=on`: the demo's function endpoint runs on this machine over plain http. Only
 * for a backend that itself listens on this machine alone: anywhere else the setting would let whoever sets functions
 * point the backend at local services, so it stops the start.
 */
function loadFunctionsLocalEndpoints(env: Record<string, string | undefined>, host: string): boolean {
  const value = env.PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS?.trim();
  if (!value) return false;
  if (value !== "on") throw new Error('PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS must be "on" or unset');
  if (!isLoopback(host)) {
    throw new Error("PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS=on is for local development: the backend must listen on this machine only (HOST 127.0.0.1)");
  }
  return true;
}

/**
 * `PURR_BACKEND_DEV_HOSTING=on`: hosted functions are built and run on this machine by PurrServices' dev host
 * (`src/local/dev-hosting.ts`), unsandboxed, with the developer's own rights. Only for a backend that listens on this
 * machine alone: anywhere else it would run whoever deploys' code on the server, so it stops the start.
 */
function loadDevHosting(env: Record<string, string | undefined>, host: string): boolean {
  const value = env.PURR_BACKEND_DEV_HOSTING?.trim();
  if (!value) return false;
  if (value !== "on") throw new Error('PURR_BACKEND_DEV_HOSTING must be "on" or unset');
  if (!isLoopback(host)) {
    throw new Error("PURR_BACKEND_DEV_HOSTING=on is for local development: the backend must listen on this machine only (HOST 127.0.0.1)");
  }
  return true;
}

function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

function parseLocalProjects(spec: string): Map<string, string> {
  const projects = new Map<string, string>();
  for (const pair of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [key, projectId, ...rest] = pair.split("=").map((s) => s.trim());
    if (!key || !projectId || rest.length > 0 || !PROJECT_ID_RE.test(projectId)) {
      throw new Error(`PURR_BACKEND_LOCAL_PROJECTS: "${pair}" is not key=projectId`);
    }
    projects.set(key, projectId);
  }
  if (projects.size === 0) throw new Error("PURR_BACKEND_LOCAL_PROJECTS names no project");
  return projects;
}

const PUBLISHER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function parseLocalPublishers(spec: string, projects: Map<string, string>): Map<string, string> {
  const known = new Set(projects.values());
  const publishers = new Map<string, string>();
  for (const pair of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [projectId, publisherId, ...rest] = pair.split("=").map((s) => s.trim());
    if (!projectId || !publisherId || rest.length > 0 || !PUBLISHER_ID_RE.test(publisherId)) {
      throw new Error(`PURR_BACKEND_LOCAL_PUBLISHERS: "${pair}" is not projectId=publisherId`);
    }
    // A typo here would silently leave a project in the default publisher, sharing data it should not.
    if (!known.has(projectId)) {
      throw new Error(`PURR_BACKEND_LOCAL_PUBLISHERS: "${projectId}" is not a project in PURR_BACKEND_LOCAL_PROJECTS`);
    }
    publishers.set(projectId, publisherId);
  }
  return publishers;
}

/** Settings that only mean something with PURR_BACKEND_DATABASE_URL. */
const DATABASE_SETTINGS = [
  "PURR_BACKEND_DATABASE_SCHEMA",
  "PURR_BACKEND_DATABASE_POOL_MAX",
  "PURR_BACKEND_DATABASE_TLS",
  "PURR_BACKEND_DATABASE_CA",
  "PURR_BACKEND_DATABASE_POOLER",
  "PURR_BACKEND_DATABASE_CAPACITY_BYTES",
] as const;

/** The database's capacity in bytes for the operators' size alerts at 80% and 100%; unset: no alert. */
function loadDatabaseCapacity(value: string | undefined): number | null {
  if (value === undefined) return null;
  const bytes = Number(value.trim());
  if (value.trim() === "" || !Number.isSafeInteger(bytes) || bytes < 1) {
    throw new Error("PURR_BACKEND_DATABASE_CAPACITY_BYTES must be a whole number of bytes above 0 (e.g. 8589934592 for 8 GiB), or unset");
  }
  return bytes;
}

function loadDatabase(env: Record<string, string | undefined>): DatabaseConfig | null {
  // Only a URL unset everywhere means SQLite. One set empty (a failed shell substitution in `fly secrets set`), or
  // the other database settings without it, means a database was meant: falling back would put players' writes
  // in a file the next deploy wipes, behind a passing health check.
  if (env.PURR_BACKEND_DATABASE_URL !== undefined && env.PURR_BACKEND_DATABASE_URL.trim() === "") {
    throw new Error("PURR_BACKEND_DATABASE_URL is set but empty: unset it for SQLite, or give the postgres:// URL");
  }
  const raw = env.PURR_BACKEND_DATABASE_URL?.trim();
  if (!raw) {
    const stray = DATABASE_SETTINGS.find((name) => env[name] !== undefined);
    if (stray) throw new Error(`${stray} is set without PURR_BACKEND_DATABASE_URL: a database was meant, and SQLite is not it`);
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // The value holds a password: it is never echoed.
    throw new Error("PURR_BACKEND_DATABASE_URL is not a URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("PURR_BACKEND_DATABASE_URL must be a postgres:// URL");
  }
  // pg lets the URL's parameters override the options it is given (sslmode, ssl, host, options...), so a query
  // string could turn TLS off, connect elsewhere than the host checked here, or lift the statement timeout. Every
  // such setting has its own variable here instead.
  if (url.search !== "" || raw.includes("?")) {
    throw new Error("PURR_BACKEND_DATABASE_URL must have no query string: set TLS with PURR_BACKEND_DATABASE_TLS");
  }
  const schema = env.PURR_BACKEND_DATABASE_SCHEMA?.trim() || "purr_backend";
  if (!/^[a-z_][a-z0-9_]{0,48}$/.test(schema)) {
    throw new Error(`PURR_BACKEND_DATABASE_SCHEMA "${schema}" is not a schema name (lower-case letters, digits, _)`);
  }
  const poolMax = Number(env.PURR_BACKEND_DATABASE_POOL_MAX ?? 8);
  if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > 100) {
    throw new Error("PURR_BACKEND_DATABASE_POOL_MAX must be between 1 and 100");
  }
  // Player data crosses this connection. Off this machine it is encrypted and
  // the server's certificate checked unless the operator says otherwise in
  // so many words; an unknown value is refused, not read as "off".
  const local = isLoopback(url.hostname);
  const tls = env.PURR_BACKEND_DATABASE_TLS?.trim() || (local ? "off" : "verify");
  if (tls !== "verify" && tls !== "no-verify" && tls !== "off") {
    throw new Error('PURR_BACKEND_DATABASE_TLS must be "verify", "no-verify" or "off"');
  }
  const pooler = env.PURR_BACKEND_DATABASE_POOLER?.trim() || "none";
  if (pooler !== "none" && pooler !== "transaction") {
    throw new Error('PURR_BACKEND_DATABASE_POOLER must be "none" or "transaction"');
  }
  return {
    url: raw,
    schema,
    poolMax,
    tls,
    ca: loadDatabaseCa(env.PURR_BACKEND_DATABASE_CA, tls),
    pooler,
    capacityBytes: loadDatabaseCapacity(env.PURR_BACKEND_DATABASE_CAPACITY_BYTES),
  };
}

/** The longest statement_timeout the service accepts from a role it does not set itself. */
export const MAX_STATEMENT_TIMEOUT_MS = 60_000;

/**
 * Reads `SHOW statement_timeout` (Postgres prints "10s", "500ms", "1min", or bare milliseconds) and refuses
 * none ("0") or one past MAX_STATEMENT_TIMEOUT_MS: a slow query must not hold a connection for good.
 */
export function statementTimeoutMs(shown: string): number {
  const match = /^(\d+)\s*(ms|s|min|h|d)?$/.exec(shown.trim());
  const unit = { ms: 1, s: 1_000, min: 60_000, h: 3_600_000, d: 86_400_000 };
  const ms = match ? Number(match[1]) * unit[(match[2] ?? "ms") as keyof typeof unit] : NaN;
  if (!(ms > 0 && ms <= MAX_STATEMENT_TIMEOUT_MS)) {
    throw new Error(
      `The database role's statement_timeout is "${shown}": it must be set, at most ${MAX_STATEMENT_TIMEOUT_MS / 1000}s. ` +
        "Behind a transaction pooler the service cannot set it itself: ALTER ROLE <role> SET statement_timeout = '10s'.",
    );
  }
  return ms;
}

// A hosted Postgres (Supabase) signs its certificate with its own root, which Node does not trust. Naming that
// root keeps the check on; the alternative would be no-verify.
function loadDatabaseCa(value: string | undefined, tls: DatabaseConfig["tls"]): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  if (tls !== "verify") {
    throw new Error('PURR_BACKEND_DATABASE_CA needs PURR_BACKEND_DATABASE_TLS "verify": it is the root the check uses');
  }
  // Pasted into a one-line field, the newlines arrive as the two characters \n.
  const pem = raw.replaceAll("\\n", "\n");
  try {
    if (!pem.startsWith("-----BEGIN CERTIFICATE-----")) throw new Error();
    new X509Certificate(pem);
  } catch {
    // Not echoed: whatever was pasted here may be something else that is secret.
    throw new Error("PURR_BACKEND_DATABASE_CA is not a PEM certificate");
  }
  return pem;
}

function parseLocalProviders(raw: string | undefined, sharedDatabase: boolean): LocalProvider[] {
  const allowed = sharedDatabase ? LOCAL_PROVIDERS_WITH_A_SHARED_DATABASE : LOCAL_PROVIDERS;
  if (raw === undefined) return [...allowed];
  const names = raw.split(",").map((name) => name.trim()).filter(Boolean);
  if (names.length === 0) throw new Error("PURR_BACKEND_LOCAL_PROVIDERS names no provider");
  const providers: LocalProvider[] = [];
  for (const name of names) {
    const provider = LOCAL_PROVIDERS.find((known) => known === name);
    if (!provider) {
      throw new Error(`PURR_BACKEND_LOCAL_PROVIDERS: "${name}" is not a local provider (${LOCAL_PROVIDERS.join(", ")})`);
    }
    if (!allowed.includes(provider)) {
      throw new Error(
        `PURR_BACKEND_LOCAL_PROVIDERS: ${provider} is refused with PURR_BACKEND_DATABASE_URL set: local accounts live ` +
          "in this machine's SQLite file, and a name registered again after that file is lost would get the old " +
          "player's data. Use website identity for it."
      );
    }
    if (!providers.includes(provider)) providers.push(provider);
  }
  return providers;
}

function loadValkey(env: Record<string, string | undefined>): ValkeyConfig | null {
  const raw = env.PURR_BACKEND_VALKEY_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // The value can hold a password: it is never echoed.
    throw new Error("PURR_BACKEND_VALKEY_URL is not a URL");
  }
  if (url.protocol !== "redis:" && url.protocol !== "rediss:") {
    throw new Error("PURR_BACKEND_VALKEY_URL must be a redis:// or rediss:// URL");
  }
  if (!url.hostname) throw new Error("PURR_BACKEND_VALKEY_URL names no host");
  const database = url.pathname.replace(/^\//, "");
  if (database && !/^\d{1,2}$/.test(database)) {
    throw new Error("PURR_BACKEND_VALKEY_URL: the path must be a database number");
  }
  // What crosses this connection is hashed subjects and counts, but the
  // password does too. Same rule as the database: off this machine it is
  // encrypted and checked unless the operator says otherwise in so many words.
  const local = isLoopback(url.hostname);
  const tls = env.PURR_BACKEND_VALKEY_TLS?.trim() || (local && url.protocol === "redis:" ? "off" : "verify");
  if (tls !== "verify" && tls !== "no-verify" && tls !== "off") {
    throw new Error('PURR_BACKEND_VALKEY_TLS must be "verify", "no-verify" or "off"');
  }
  if (url.protocol === "rediss:" && tls === "off") {
    throw new Error('PURR_BACKEND_VALKEY_URL is rediss:// (TLS) but PURR_BACKEND_VALKEY_TLS is "off"');
  }
  const prefix = env.PURR_BACKEND_VALKEY_PREFIX?.trim() || "purr-backend:";
  if (!/^[A-Za-z0-9_-][A-Za-z0-9:_-]{0,31}:$/.test(prefix)) {
    throw new Error(`PURR_BACKEND_VALKEY_PREFIX "${prefix}" must be letters, digits, : _ - and end in ":"`);
  }
  return { url: raw, tls, prefix };
}

function loadPrivacyKey(env: Record<string, string | undefined>, identity: IdentityConfig, host: string): string | null {
  const key = env.PURR_BACKEND_PRIVACY_KEY;
  if (key === undefined || key === "") {
    // Never derived from the website secret: rotating that secret would change every privacy subject, so old
    // deletions would stop fencing late writes, kept blocks would lift and deleted accounts' receipts would grant again.
    if (identity.mode === "website") {
      throw new Error(
        "PURR_BACKEND_PRIVACY_KEY must be set with website identity: at least 32 characters, the same on every instance, never changed"
      );
    }
    // Nor made per instance when instances may share the database: each would hash players its own way, so one
    // instance's deletion would not fence another's writes, and its bans and receipt marks would not be found.
    if (env.PURR_BACKEND_DATABASE_URL?.trim() && !isLoopback(host)) {
      throw new Error(
        "PURR_BACKEND_PRIVACY_KEY must be set with a shared database off this machine: at least 32 characters, the same on every instance, never changed"
      );
    }
    return null;
  }
  // A short key lets anyone with the log guess player ids back out of it.
  if (key.length < MIN_SECRET_LENGTH) throw new Error(`PURR_BACKEND_PRIVACY_KEY must be at least ${MIN_SECRET_LENGTH} characters`);
  return key;
}

function loadS3(env: Record<string, string | undefined>): S3Settings | null {
  const names = ["ENDPOINT", "REGION", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"] as const;
  const values = names.map((name) => env[`PURR_BACKEND_S3_${name}`]?.trim() || "");
  if (values.every((value) => !value)) return null;
  const missing = names.filter((_, i) => !values[i]);
  if (missing.length > 0) {
    throw new Error(`Object storage is half configured: set ${missing.map((n) => `PURR_BACKEND_S3_${n}`).join(", ")} too`);
  }
  const [endpoint, region, bucket, accessKeyId, secretAccessKey] = values;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`PURR_BACKEND_S3_ENDPOINT "${endpoint}" is not a URL`);
  }
  // Every request is signed with the secret key and carries players' files.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    throw new Error("PURR_BACKEND_S3_ENDPOINT must be https (http is accepted only for this machine)");
  }
  if (url.username || url.password) throw new Error("PURR_BACKEND_S3_ENDPOINT must not carry credentials");
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error(`PURR_BACKEND_S3_BUCKET "${bucket}" is not a bucket name`);
  }
  return { endpoint: url.origin, region, bucket, accessKeyId, secretAccessKey };
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const port = Number(env.PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT "${env.PORT}" is not a port`);
  const host = env.HOST?.trim() || "127.0.0.1";

  const header = env.PURR_BACKEND_CLIENT_IP_HEADER?.trim().toLowerCase() || null;
  if (header && !HEADER_NAME_RE.test(header)) {
    throw new Error(`PURR_BACKEND_CLIENT_IP_HEADER "${header}" is not a header name`);
  }

  let identity: IdentityConfig;
  const mode = env.PURR_BACKEND_IDENTITY?.trim() || "local";
  if (mode === "local") {
    const projects = parseLocalProjects(env.PURR_BACKEND_LOCAL_PROJECTS ?? DEFAULT_LOCAL_PROJECTS);
    // Local identity trusts whoever knows a project key. On this machine
    // that is fine with a well-known key; reachable from a network it is not.
    if (!isLoopback(host)) {
      for (const key of projects.keys()) {
        if (key === DEFAULT_LOCAL_PROJECT_KEY || key === DEFAULT_LOCAL_SECRET_KEY || key === DEFAULT_LOCAL_ADMIN_KEY || key.length < MIN_LOCAL_KEY_LENGTH_WHEN_EXPOSED) {
          // The key's kind and length only: a startup log is no place for the key itself.
          throw new Error(
            `Refusing to listen on ${host} with local identity and the project key "${key.slice(0, 3)}..." (${key.length} characters): ` +
              `off this machine, every key in PURR_BACKEND_LOCAL_PROJECTS must be at least ` +
              `${MIN_LOCAL_KEY_LENGTH_WHEN_EXPOSED} characters and not the default.`
          );
        }
      }
    }
    identity = {
      mode,
      projects,
      publishers: parseLocalPublishers(env.PURR_BACKEND_LOCAL_PUBLISHERS ?? "", projects),
      providers: parseLocalProviders(env.PURR_BACKEND_LOCAL_PROVIDERS, Boolean(env.PURR_BACKEND_DATABASE_URL?.trim())),
    };
  } else if (mode === "website") {
    const websiteUrl = env.PURR_WEBSITE_URL?.trim();
    const sharedSecret = env.PURR_WEBSITE_SECRET ?? "";
    if (!websiteUrl) throw new Error("PURR_BACKEND_IDENTITY=website needs PURR_WEBSITE_URL");
    let url: URL;
    try {
      url = new URL(websiteUrl);
    } catch {
      throw new Error(`PURR_WEBSITE_URL "${websiteUrl}" is not a URL`);
    }
    // Every lookup carries the shared secret, a project key and a player session.
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
      throw new Error("PURR_WEBSITE_URL must be https (http is accepted only for this machine)");
    }
    if (url.username || url.password) throw new Error("PURR_WEBSITE_URL must not carry credentials");
    if (sharedSecret.length < MIN_SECRET_LENGTH) {
      throw new Error(`PURR_WEBSITE_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
    }
    identity = { mode, websiteUrl: url.origin, sharedSecret };
  } else {
    throw new Error(`PURR_BACKEND_IDENTITY must be "local" or "website", got "${mode}"`);
  }

  const sealingKey = loadSealingKey(env);
  const awsHosting = loadAwsHosting(env);
  const hostingEgressAddresses = loadHostingEgressAddresses(env);
  // Hosted code on AWS reaches the backend through the egress proxy; without its addresses the backend cannot tell
  // those requests apart, and the hosting network's rule (server routes with a hosted grant only) is off. Never
  // start like that.
  if (awsHosting && hostingEgressAddresses.length === 0) {
    throw new Error(
      "PURR_BACKEND_HOSTING=aws needs PURR_BACKEND_HOSTING_EGRESS_ADDRESSES: set it to the egress proxy's public " +
        "address(es), the hosting stack's BackendEgressAddress output (comma-separated IP addresses)"
    );
  }

  const standaloneHostedHours = loadStandaloneHostedHours(env, awsHosting !== null && identity.mode === "local");

  const cacheMb = Number(env.PURR_BACKEND_OBJECT_CACHE_MB ?? 64);
  if (!Number.isFinite(cacheMb) || cacheMb < 0 || cacheMb > 16384) {
    throw new Error("PURR_BACKEND_OBJECT_CACHE_MB must be between 0 and 16384");
  }

  return {
    port,
    host,
    dataDir: resolve(env.PURR_BACKEND_DATA_DIR?.trim() || ".data"),
    identity,
    support: identity.mode === "website" ? "purrnet" : "operator",
    database: loadDatabase(env),
    s3: loadS3(env),
    objectCacheBytes: Math.floor(cacheMb * 1024 * 1024),
    valkey: loadValkey(env),
    privacyKey: loadPrivacyKey(env, identity, host),
    clientIpHeader: header,
    sealingKey,
    paymentsKey: loadPaymentsKey(env, sealingKey),
    paymentSales: loadPaymentSales(env),
    functionsLocalEndpoints: loadFunctionsLocalEndpoints(env, host),
    devHosting: loadDevHosting(env, host),
    publicUrl: loadPublicUrl(env),
    egressKey: loadEgressKey(env),
    hostingEgressAddresses,
    awsHosting,
    standaloneHostedHours,
  };
}

/**
 * `PURR_BACKEND_STANDALONE_HOSTED_HOURS`: AWS hosting with local identity has no
 * website, so no plan, allowance, admission or compute ceiling; hosted code we pay for would run without a bound. Not
 * refused (the live backend runs so, with standalone keys): it needs a ceiling of its own, and refuses to start
 * without one. Anywhere else the setting would be ignored, so it is refused there too.
 */
function loadStandaloneHostedHours(env: Record<string, string | undefined>, needed: boolean): number | null {
  const raw = env.PURR_BACKEND_STANDALONE_HOSTED_HOURS?.trim();
  if (!needed) {
    if (raw) {
      throw new Error(
        "PURR_BACKEND_STANDALONE_HOSTED_HOURS is only for PURR_BACKEND_HOSTING=aws with PURR_BACKEND_IDENTITY=local (the website's plans " +
          "set the ceiling otherwise): remove it"
      );
    }
    return null;
  }
  if (!raw || !/^[1-9][0-9]{0,5}$/.test(raw) || Number(raw) > 100_000) {
    throw new Error(
      "PURR_BACKEND_HOSTING=aws with local identity needs PURR_BACKEND_STANDALONE_HOSTED_HOURS: the hosted compute each project " +
        "may use in a month, in whole hours from 1 to 100000 (for example 20), since no website sets a ceiling here"
    );
  }
  return Number(raw);
}

/**
 * `PURR_BACKEND_HOSTING=aws`: the hosting account's region, the invoke-only credential, the deployer and the baseline,
 * all or nothing. Errors name the setting and never its value (the secret key is one of them).
 */
function loadAwsHosting(env: Record<string, string | undefined>): AwsHostingConfig | null {
  const mode = env.PURR_BACKEND_HOSTING?.trim();
  if (!mode) return null;
  if (mode !== "aws") throw new Error('PURR_BACKEND_HOSTING must be "aws" or unset');
  if (env.PURR_BACKEND_DEV_HOSTING?.trim()) throw new Error("PURR_BACKEND_DEV_HOSTING and PURR_BACKEND_HOSTING=aws exclude each other: set one");
  const read = (name: string, pattern: RegExp, what: string) => {
    const value = env[name]?.trim() ?? "";
    if (!pattern.test(value)) throw new Error(`PURR_BACKEND_HOSTING=aws needs ${name}: ${what}`);
    return value;
  };
  return {
    region: read("PURR_BACKEND_HOSTING_REGION", /^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/, "an AWS region, e.g. us-east-1"),
    accessKeyId: read("PURR_BACKEND_HOSTING_ACCESS_KEY_ID", /^[A-Z0-9]{16,128}$/, "an access key id"),
    secretAccessKey: read("PURR_BACKEND_HOSTING_SECRET_ACCESS_KEY", /^[A-Za-z0-9/+=]{30,128}$/, "the key's secret"),
    deployerFunction: read("PURR_BACKEND_HOSTING_DEPLOYER", /^purr-sys-[a-z0-9-]{1,55}$/, "the deployer's name, purr-sys-deployer"),
    baseline: Number(read("PURR_BACKEND_HOSTING_BASELINE", /^[1-9][0-9]{0,8}$/, "a whole number from 1")),
  };
}

/** The egress token's signing seed; never the sealing key, whose secrets the internet-facing proxy must never reach. */
function loadEgressKey(env: Record<string, string | undefined>): Buffer | null {
  if (!env.PURR_BACKEND_EGRESS_KEY?.trim()) return null;
  const key = readSealingKey(env.PURR_BACKEND_EGRESS_KEY, "PURR_BACKEND_EGRESS_KEY");
  if (loadSealingKey(env)?.equals(key)) throw new Error("PURR_BACKEND_EGRESS_KEY must not be the sealing key: make a key of its own (npm run egress-key)");
  return key;
}

/** The addresses hosted functions reach the backend from (the proxy's): a list of addresses, nothing else. */
function loadHostingEgressAddresses(env: Record<string, string | undefined>): string[] {
  const raw = env.PURR_BACKEND_HOSTING_EGRESS_ADDRESSES?.trim();
  if (!raw) return [];
  const addresses = raw.split(",").map((a) => a.trim());
  for (const address of addresses) {
    if (isIP(address) === 0) throw new Error("PURR_BACKEND_HOSTING_EGRESS_ADDRESSES must be addresses separated by commas (no ranges, no names)");
  }
  return addresses;
}

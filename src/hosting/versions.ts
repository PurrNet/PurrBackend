import { SIGNING_KEY_ID_RE, validateFunctions, type FunctionDefinition, type FunctionRegistry, type FunctionsProblem } from "../functions/registry.ts";
import { HOSTED_VERSION_RE, validPlatformTimeout } from "./names.ts";
import { hostedFunctionName } from "./owner-name.ts";

export { hostedFunctionName };

// The versions a hosted scope keeps, and the registry each deploy or rollback makes of them. The registry row names one version and holds that
// version's own functions, read from our compile, so the callers the backend checks are always those of the code it
// calls. The app saves the registry and these versions together, in one compare-and-set of the settings row.

/** Versions kept for rollback, the live one included. Older ones are dropped, and deleted from the platform. */
export const HOSTED_VERSIONS_KEPT = 5;
/**
 * How long after its deploy the backend's own check may still put the version before it back: long enough
 * for a version that breaks once warm or once traffic reaches it, short enough that a rollback never undoes a change
 * the studio has since built on.
 */
export const HOSTED_WATCH_MS = 10 * 60_000;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_BASELINE = 1_000_000;

/**
 * What the backend did when its own check found a version broken after its deploy: put the version before it back, or
 * not, and why not (none kept, one below the baseline, one that failed its own check too, hosting turned off).
 */
export type BrokenAfterDeployReason =
  | "rolled_back"
  | "no_previous_version"
  | "previous_below_baseline"
  | "previous_below_floor"
  | "previous_check_failed"
  | "hosting_off";
const BROKEN_REASONS: readonly string[] = [
  "rolled_back",
  "no_previous_version",
  "previous_below_baseline",
  "previous_below_floor",
  "previous_check_failed",
  "hosting_off",
];

export interface BrokenAfterDeploy {
  at: string;
  reason: BrokenAfterDeployReason;
  /** The version made live instead; null when nothing was rolled back. */
  rolledBackTo: string | null;
}

export interface HostedVersion {
  version: string;
  /** The version's functions, as our compile found them, validated, in name order. */
  functions: FunctionDefinition[];
  /** SHA-256 of the source it was built from (the source itself is not kept). */
  sourceSha256: string;
  /** The runtime baseline it was built at: the wrapper, compiler and runtime of that day. */
  baseline: number;
  deployedAt: string;
  /**
   * The signing key packaged with this version: its package accepts that key alone, so calls to
   * it, a rollback's included, are signed with it. Absent on versions kept from before: those were built with the
   * scope's hosting key of the day, and a rollback's ping tells whether that is still the one.
   */
  signingKeyId?: string;
  /**
   * How long the platform lets one call of it run, in whole seconds (its Lambda timeout, set by the deployer from its
   * functions' longest `timeoutMs`). Absent on versions kept from before: `HOSTED_PLATFORM_TIMEOUT_SECONDS`.
   */
  timeoutSeconds?: number;
  /**
   * Until when the backend's own check watches it (`HOSTED_WATCH_MS` after a deploy made it live). Only the version a
   * deploy made live has it; a rollback, by hand or by the check, ends it.
   */
  watchUntil?: string;
  /** Set when the backend's own check found it broken in its watch, with what was done. Never gone back to after. */
  brokenAfterDeploy?: BrokenAfterDeploy;
}

export interface HostedVersions {
  functionName: string;
  /** Newest first, at most `HOSTED_VERSIONS_KEPT`, each newer than the next. */
  versions: HostedVersion[];
  /**
   * The studio's "never roll back past this", set by the admin key: no rollback, a member's or the check
   * after a deploy's, makes a version older than it live. Kept with the versions, so it outlasts deploys and hosting
   * turned off and on; it may outlast the version itself too (still a bound on the numbers). Absent: none.
   */
  rollbackFloor?: string;
}

export interface HostedBuild {
  version: string;
  functions: unknown[];
  sourceSha256: string;
  baseline: number;
  /** The version's platform timeout, as the platform said it; absent when it did not. */
  timeoutSeconds?: number;
}

export type HostedChange =
  | { ok: true; registry: FunctionRegistry; versions: HostedVersions; dropped: string[] }
  | { ok: false; problem: "version_not_newer" | "invalid_build"; problems?: FunctionsProblem[] }
  | { ok: false; problem: "invalid_functions"; problems: FunctionsProblem[] };

export type HostedRollback =
  | { ok: true; registry: FunctionRegistry }
  | { ok: false; problem: "version_not_kept" | "below_rollback_floor" | "below_baseline" | "invalid_functions" };

function registryOf(ownerId: string, version: string, functions: unknown[], signingKeyId: string, timeoutSeconds?: number) {
  const endpoint = { kind: "hosted", functionName: hostedFunctionName(ownerId), version, signingKeyId, ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) };
  const checked = validateFunctions({ version: 1, endpoint, functions }, { hosted: { ownerId } });
  // At least a second past every function's own (the deployer's rule): shorter would end honest calls before the backend
  // gives up on them, and the call's place and grant (open for this long) before its answer.
  if (checked.ok && timeoutSeconds !== undefined && checked.registry.functions.some((f) => f.timeoutMs + 1000 > timeoutSeconds * 1000)) {
    return { ok: false as const, problems: [{ path: "/endpoint/timeoutSeconds", message: "must be at least a second longer than every function's timeoutMs" }] };
  }
  return checked;
}

/** The platform timeout of a version as a field to spread: nothing when it is not known. */
function timeoutOf(timeoutSeconds: number | undefined): { timeoutSeconds?: number } {
  return timeoutSeconds === undefined ? {} : { timeoutSeconds };
}

/**
 * A new published version made live: kept first in the list, the registry pointed at it with its own functions.
 * Its number must be newer than every kept one (Lambda numbers only grow): a number is never used for two builds.
 */
export function deployHosted(current: HostedVersions | null, ownerId: string, build: HostedBuild, at: string, signingKeyId: string): HostedChange {
  if (
    !HOSTED_VERSION_RE.test(build.version) ||
    !SHA256_RE.test(build.sourceSha256) ||
    !Number.isSafeInteger(build.baseline) ||
    build.baseline < 1 ||
    build.baseline > MAX_BASELINE ||
    (build.timeoutSeconds !== undefined && !validPlatformTimeout(build.timeoutSeconds))
  ) {
    return { ok: false, problem: "invalid_build" };
  }
  const kept = current?.versions ?? [];
  if (kept.some((v) => Number(v.version) >= Number(build.version))) return { ok: false, problem: "version_not_newer" };
  const checked = registryOf(ownerId, build.version, build.functions, signingKeyId, build.timeoutSeconds);
  if (!checked.ok) return { ok: false, problem: "invalid_functions", problems: checked.problems };
  const watchUntil = new Date(Date.parse(at) + HOSTED_WATCH_MS).toISOString();
  const all: HostedVersion[] = [
    {
      version: build.version,
      functions: checked.registry.functions,
      sourceSha256: build.sourceSha256,
      baseline: build.baseline,
      deployedAt: at,
      signingKeyId,
      ...timeoutOf(build.timeoutSeconds),
      watchUntil,
    },
    ...kept.map(unwatched),
  ];
  return {
    ok: true,
    registry: checked.registry,
    versions: { functionName: hostedFunctionName(ownerId), versions: all.slice(0, HOSTED_VERSIONS_KEPT), ...floorOf(current) },
    dropped: all.slice(HOSTED_VERSIONS_KEPT).map((v) => v.version).sort((a, b) => Number(a) - Number(b)),
  };
}

/** The signing key a kept version's package accepts: its own, or for a version from before, `fallback` (hosting's). */
export function signingKeyOf(version: HostedVersion, fallback: string): string {
  return version.signingKeyId ?? fallback;
}

/**
 * The registry pointed back at a kept version, with that version's own functions and the key it was built with
 * (`signingKeyOf`; `fallbackKeyId` for a version from before). Never one built below `minBaseline`: a wrapper,
 * compiler or runtime since fixed for a security reason does not come back.
 */
export function rollbackHosted(current: HostedVersions, ownerId: string, version: string, minBaseline: number, fallbackKeyId: string): HostedRollback {
  if (current.functionName !== hostedFunctionName(ownerId)) return { ok: false, problem: "invalid_functions" };
  const found = current.versions.find((v) => v.version === version);
  if (!found) return { ok: false, problem: "version_not_kept" };
  if (current.rollbackFloor !== undefined && Number(version) < Number(current.rollbackFloor)) return { ok: false, problem: "below_rollback_floor" };
  if (found.baseline < minBaseline) return { ok: false, problem: "below_baseline" };
  const checked = registryOf(ownerId, version, found.functions, signingKeyOf(found, fallbackKeyId), found.timeoutSeconds);
  if (!checked.ok) return { ok: false, problem: "invalid_functions" };
  return { ok: true, registry: checked.registry };
}

function unwatched(version: HostedVersion): HostedVersion {
  const { watchUntil: _ended, ...rest } = version;
  return rest;
}

/** The floor of `current` as a field to spread: nothing when there is none. */
function floorOf(current: HostedVersions | null): { rollbackFloor?: string } {
  return current?.rollbackFloor === undefined ? {} : { rollbackFloor: current.rollbackFloor };
}

/** The kept versions with no watch: a rollback by hand made another version live, or put this one back itself. */
export function endWatch(current: HostedVersions): HostedVersions {
  return { functionName: current.functionName, versions: current.versions.map(unwatched), ...floorOf(current) };
}

/**
 * The kept versions with `floor` as their rollback floor, or none (null). Whether it names a kept version is the
 * caller's to check (the admin route sets only a kept one).
 */
export function withRollbackFloor(current: HostedVersions, floor: string | null): HostedVersions {
  const { rollbackFloor: _old, ...rest } = current;
  return floor === null ? rest : { ...rest, rollbackFloor: floor };
}

/**
 * The version an automatic rollback from `version` goes back to: the newest kept one older than it that the check never
 * found broken. Null when there is none. Whether it may go live (its baseline, its ping) is the caller's to check.
 */
export function previousOf(current: HostedVersions, version: string): HostedVersion | null {
  return current.versions.find((v) => Number(v.version) < Number(version) && v.brokenAfterDeploy === undefined) ?? null;
}

/** The kept versions with `version` marked broken after its deploy (`mark`), and no watch left on any. */
export function markBroken(current: HostedVersions, version: string, mark: BrokenAfterDeploy): HostedVersions {
  return {
    functionName: current.functionName,
    versions: current.versions.map((v) => (v.version === version ? { ...unwatched(v), brokenAfterDeploy: mark } : unwatched(v))),
    ...floorOf(current),
  };
}

function readBrokenAfterDeploy(value: unknown): BrokenAfterDeploy {
  if (!isObject(value) || !exactly(value, ["at", "reason", "rolledBackTo"])) throw new Error("a hosted version in an unknown form");
  const { at, reason, rolledBackTo } = value;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) throw new Error("a hosted version in an unknown form");
  if (typeof reason !== "string" || !BROKEN_REASONS.includes(reason)) throw new Error("a hosted version in an unknown form");
  if (rolledBackTo !== null && (typeof rolledBackTo !== "string" || !HOSTED_VERSION_RE.test(rolledBackTo))) throw new Error("a hosted version in an unknown form");
  if ((reason === "rolled_back") !== (rolledBackTo !== null)) throw new Error("a hosted version in an unknown form");
  return { at, reason: reason as BrokenAfterDeployReason, rolledBackTo };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactly(value: Record<string, unknown>, fields: string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === fields.length && fields.every((f) => Object.hasOwn(value, f));
}

/** The stored versions of `ownerId`, checked whole; throws on anything else, including another owner's. */
export function readHostedVersions(text: string, ownerId: string): HostedVersions {
  const parsed: unknown = JSON.parse(text);
  if (!isObject(parsed) || !(exactly(parsed, ["functionName", "versions"]) || exactly(parsed, ["functionName", "versions", "rollbackFloor"]))) {
    throw new Error("hosted versions in an unknown form");
  }
  if (parsed.functionName !== hostedFunctionName(ownerId)) throw new Error("hosted versions of another scope");
  const floor = parsed.rollbackFloor;
  if (floor !== undefined && (typeof floor !== "string" || !HOSTED_VERSION_RE.test(floor))) throw new Error("hosted versions in an unknown form");
  const list = parsed.versions;
  if (!Array.isArray(list) || list.length > HOSTED_VERSIONS_KEPT) throw new Error("hosted versions in an unknown form");
  const versions: HostedVersion[] = list.map((entry: unknown) => {
    const fields = ["version", "functions", "sourceSha256", "baseline", "deployedAt"];
    // Each optional field once at most, nothing else: absent from versions kept from before.
    const optional = ["signingKeyId", "timeoutSeconds", "watchUntil", "brokenAfterDeploy"];
    if (!isObject(entry) || !exactly(entry, [...fields, ...optional.filter((f) => Object.hasOwn(entry, f))])) throw new Error("a hosted version in an unknown form");
    const { version, functions, sourceSha256, baseline, deployedAt, signingKeyId, timeoutSeconds, watchUntil } = entry;
    if (timeoutSeconds !== undefined && !validPlatformTimeout(timeoutSeconds)) throw new Error("a hosted version in an unknown form");
    if (watchUntil !== undefined && (typeof watchUntil !== "string" || Number.isNaN(Date.parse(watchUntil)))) throw new Error("a hosted version in an unknown form");
    const broken = entry.brokenAfterDeploy === undefined ? undefined : readBrokenAfterDeploy(entry.brokenAfterDeploy);
    if (signingKeyId !== undefined && (typeof signingKeyId !== "string" || !SIGNING_KEY_ID_RE.test(signingKeyId))) throw new Error("a hosted version in an unknown form");
    if (typeof version !== "string" || !HOSTED_VERSION_RE.test(version)) throw new Error("a hosted version in an unknown form");
    if (typeof sourceSha256 !== "string" || !SHA256_RE.test(sourceSha256)) throw new Error("a hosted version in an unknown form");
    if (typeof baseline !== "number" || !Number.isSafeInteger(baseline) || baseline < 1 || baseline > MAX_BASELINE) throw new Error("a hosted version in an unknown form");
    if (typeof deployedAt !== "string" || Number.isNaN(Date.parse(deployedAt))) throw new Error("a hosted version in an unknown form");
    if (!Array.isArray(functions)) throw new Error("a hosted version in an unknown form");
    const checked = registryOf(ownerId, version, functions, "fk_AAAAAAAAAAAAAAAA", timeoutSeconds as number | undefined);
    if (!checked.ok) throw new Error("a hosted version whose functions no longer validate");
    return {
      version,
      functions: checked.registry.functions,
      sourceSha256,
      baseline,
      deployedAt,
      ...(signingKeyId === undefined ? {} : { signingKeyId }),
      ...timeoutOf(timeoutSeconds as number | undefined),
      ...(watchUntil === undefined ? {} : { watchUntil }),
      ...(broken === undefined ? {} : { brokenAfterDeploy: broken }),
    };
  });
  for (let i = 1; i < versions.length; i++) {
    if (Number(versions[i].version) >= Number(versions[i - 1].version)) throw new Error("hosted versions out of order");
  }
  return { functionName: parsed.functionName, versions, ...(floor === undefined ? {} : { rollbackFloor: floor }) };
}

// The deployer: the one
// thing in the hosting account that creates, changes, publishes and deletes hosted functions. The backend invokes it;
// it invokes the builder (no network, a fresh process per build) and packages what was built with our runtime host.
//
// Every setting of a hosted function (role, network, memory, timeout, runtime) comes from this code and its own
// environment, set by CDK; never from the request. Its role is denied any other network, function URLs, resource
// policies, layers and IAM writes, so a deployer whose code is replaced still cannot put a function on the internet.
// It logs operations and outcomes only: never source, keys or what the builder said.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { zip } from "./zip.ts";

export interface DeployerSettings {
  executionRoleArn: string;
  subnetIds: string[];
  securityGroupId: string;
  /** The egress proxy, `address:port`: hosted code has no DNS. */
  proxy: string;
  builderFunction: string;
  baseline: number;
  /** Our runtime host and its libraries, put in every package. */
  hostedRuntimeDir: string;
}

/** What the deployer needs of Lambda: the SDK in production, a fake in tests. */
export interface LambdaApi {
  invokeBuilder(functionName: string, payload: string): Promise<{ functionError: boolean; payload: string }>;
  /** Whether the function exists, and its state: Pending while its network interface is made, Inactive when idle. */
  getFunction(functionName: string): Promise<{ exists: boolean; state?: string }>;
  /** Waits up to `maxSeconds` for the function to be Active; false when it was not by then. */
  waitUntilActive(functionName: string, maxSeconds: number): Promise<boolean>;
  /** Waits up to `maxSeconds` for a published version to be Active; false when it was not by then. */
  waitUntilVersionActive(functionName: string, version: string, maxSeconds: number): Promise<boolean>;
  createFunction(input: FunctionSetup & { zip: Buffer }): Promise<void>;
  updateConfiguration(input: FunctionSetup): Promise<void>;
  updateCode(functionName: string, zip: Buffer): Promise<{ codeSha256: string; revisionId: string }>;
  /** Waits until no update is in progress; answers the code and revision the finished function has. */
  waitUntilReady(functionName: string): Promise<{ codeSha256: string; revisionId: string }>;
  publishVersion(functionName: string, codeSha256: string, revisionId: string): Promise<{ version: string }>;
  deleteVersion(functionName: string, version: string): Promise<void>;
  /** Every hosted function of the account (`purr-fn-` names only), with when its code or configuration last changed. */
  listHosted(): Promise<{ functionName: string; lastModified: string }[]>;
  /**
   * The function's marks, read from its tags (`sweepMarks`): when the sweep meant to cap it (`purr:swept`), and whether
   * the operator's kill switch stopped it (`purr:stopped`); and whether it is capped (reserved concurrency 0). Throws
   * when either cannot be read: never "no marks" or "not capped".
   */
  marks(functionName: string): Promise<{ sweptAt: string | null; stopped: boolean; capped: boolean }>;
  /** The `purr:swept` tag set to `at`. */
  mark(functionName: string, at: string): Promise<void>;
  /** Reserved concurrency 0: the function takes no calls. */
  cap(functionName: string): Promise<void>;
  /** The reserved concurrency removed. */
  uncap(functionName: string): Promise<void>;
  /** The `purr:swept` tag removed. */
  unmark(functionName: string): Promise<void>;
  /** The function and every version and alias of it; one already gone is not an error. */
  deleteFunction(functionName: string): Promise<void>;
  /** Every published version of the function (`$LATEST` included, as Lambda lists them). */
  listVersions(functionName: string): Promise<string[]>;
}

/** The sweep's mark: when it capped a function no registry names. */
export const SWEPT_TAG = "purr:swept";
/** The kill switch's mark (scripts/kill-switch.mjs): an operator stopped the function; nothing automatic lifts it. */
export const STOPPED_TAG = "purr:stopped";

/**
 * The sweep's marks from a function's tags as ListTags answered them. No tags at all is an answer that could not be
 * read (GetFunction answers none without lambda:ListTags): it throws, so the function is skipped, never taken for
 * unmarked.
 */
export function sweepMarks(tags: Record<string, string> | undefined): { sweptAt: string | null; stopped: boolean } {
  if (!tags || typeof tags !== "object") throw new Error("the function's tags could not be read");
  return { sweptAt: tags[SWEPT_TAG] ?? null, stopped: tags[STOPPED_TAG] !== undefined };
}

/** The fixed settings of every hosted function. */
export interface FunctionSetup {
  functionName: string;
  roleArn: string;
  subnetIds: string[];
  securityGroupIds: string[];
  runtime: "dotnet10";
  handler: string;
  architecture: "arm64";
  memoryMb: number;
  timeoutSeconds: number;
}

/** The settings `UpdateFunctionConfiguration` is sent for a hosted function (the adapter in index.ts sends them). */
export function updateConfigurationRequest(input: FunctionSetup) {
  return {
    FunctionName: input.functionName,
    Role: input.roleArn,
    Runtime: input.runtime,
    Handler: input.handler,
    MemorySize: input.memoryMb,
    Timeout: input.timeoutSeconds,
    VpcConfig: { SubnetIds: input.subnetIds, SecurityGroupIds: input.securityGroupIds, Ipv6AllowedForDualStack: false },
    // Nothing of ours in the environment; no layers (the role is denied them anyway).
    Environment: { Variables: {} },
    Layers: [],
  };
}

/**
 * The settings `CreateFunction` is sent for a hosted function, without its code and tags. No `Environment` at all:
 * created with an empty one, Lambda keeps it encrypted with its KMS key and decrypts it as the execution role at every
 * start, which the account's SCP denies that role, so no call ever ran (KMSAccessDeniedException, 2026-12-04). An
 * update's empty environment clears it to none, so updates keep sending it.
 */
export function createFunctionRequest(input: FunctionSetup) {
  const { Environment: _none, ...rest } = updateConfigurationRequest(input);
  return { ...rest, Architectures: [input.architecture], PackageType: "Zip" as const };
}

/** 256 MB per call (review, open question 5). */
export const HOSTED_MEMORY_MB = 256;
/** The registry's longest timeout (15 s) and a second: the most any version's timeout is. */
export const HOSTED_TIMEOUT_SECONDS = 16;
/** The registry's bounds on a function's `timeoutMs` (src/functions/registry.ts, `FUNCTION_BOUNDS`). */
const TIMEOUT_MS_DEFAULT = 5_000;
const TIMEOUT_MS_MIN = 100;
const TIMEOUT_MS_MAX = 15_000;

/**
 * The Lambda timeout of a version: its longest function's `timeoutMs` and a second,
 * rounded up to whole seconds (Lambda's unit), at most `HOSTED_TIMEOUT_SECONDS`. Code that spins is ended there, not at
 * a fixed 16 s long after the backend gave up on it. A function without `timeoutMs` has the registry's default; one
 * with a value the registry would refuse counts as the longest, so no honest call is ever cut short here.
 */
export function versionTimeoutSeconds(functions: unknown[]): number {
  let longest = 0;
  for (const entry of functions) {
    const value = entry && typeof entry === "object" ? (entry as Record<string, unknown>).timeoutMs : undefined;
    const ms =
      value === undefined
        ? TIMEOUT_MS_DEFAULT
        : Number.isSafeInteger(value) && (value as number) >= TIMEOUT_MS_MIN && (value as number) <= TIMEOUT_MS_MAX
          ? (value as number)
          : TIMEOUT_MS_MAX;
    longest = Math.max(longest, ms);
  }
  if (longest === 0) longest = TIMEOUT_MS_MAX;
  return Math.min(HOSTED_TIMEOUT_SECONDS, Math.ceil((longest + 1000) / 1000));
}
/** Our runtime host: an executable assembly, run by Lambda's .NET runtime, that speaks the runtime API itself. */
export const HOSTED_HANDLER = "PurrNet.Functions.LambdaHost";
export const STUDIO_ASSEMBLY = "Purr.Studio.dll";
export const PACKAGE_SETTINGS = "purr-hosting.json";

const FUNCTION_NAME_RE = /^purr-fn-[0-9a-f]{40}$/;
const VERSION_RE = /^[1-9][0-9]{0,9}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const KEY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SOURCE_PATH_RE = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.cs$/;
const MAX_FILES = 200;
const MAX_SOURCE_BYTES = 1024 * 1024;
/**
 * The builder answers the assembly in base64 through Lambda, whose synchronous request and answer hold 6 MB each:
 * 4 MiB is about 5.6 MB in base64, with room for the function list. PurrServices'
 * builder holds its output to the same bound (`BuildLimits.maxOutputBytes`).
 */
const MAX_ASSEMBLY_BYTES = 4 * 1024 * 1024;
/** Lambda's synchronous payload, request or answer (6 MB), less room for what wraps it. */
export const MAX_LAMBDA_PAYLOAD_BYTES = 6 * 1024 * 1024 - 64 * 1024;
const MAX_PROBLEMS = 50;
const MAX_PROBLEM_TEXT = 500;
const MAX_VERSIONS_PER_DELETE = 10;
/** The most versions one prune deletes: what failed to delete since the last deploy, with room; the next prunes more. */
const MAX_PRUNED_PER_CALL = 50;
/** The most names a sweep's keep list holds: far above the hosted scopes the account's limits allow. */
const MAX_KEEP = 100_000;
/** A function changed this recently is never swept: a first deploy is published before the backend saves it. */
const SWEEP_QUIET_MS = 60 * 60_000;
/** A capped function is deleted only this long after the cap, so a wrong keep list stops calls before it loses code. */
const SWEEP_GRACE_MS = 24 * 60 * 60_000;
/**
 * The most functions one sweep caps. A keep list missing rows (a bug, a store that answered short) then stops a few
 * games a day, which the alarms see, rather than every game at once.
 */
const MAX_CAPS_PER_SWEEP = 5;
/**
 * How long a deploy waits for a new or woken function to be Active. A new network interface can take minutes (live
 * 2026-12-04: 3 min 52 s), longer than the editor and the website wait on one request, so past this the deploy answers
 * "preparing" and Lambda carries on: the studio deploys again shortly. A function that shares an existing interface
 * is Active well within it.
 */
const ACTIVE_WAIT_SECONDS = 20;
/** How long the answer waits for a published version to be Active; the backend's ping retries past it. */
const VERSION_WAIT_SECONDS = 20;
const PREPARING = { ok: false as const, preparing: true as const };

export type DeployerAnswer =
  /** `timeoutSeconds`: the version's own Lambda timeout, so the backend holds a call it gave up on until it ends. */
  | { ok: true; version: string; functions: unknown[]; baseline: number; timeoutSeconds: number }
  | { ok: false; problems: { file: string | null; line: number | null; code: string; message: string }[] }
  | { ok: false; preparing: true }
  | { ok: true }
  | { ok: true; capped: number; deleted: number; restored: number; heldBack: number; skipped: number }
  | { ok: true; deleted: number }
  | { ok: false; refused: string };

export function createDeployer(settings: DeployerSettings, lambda: LambdaApi, now: () => number = Date.now) {
  const hostedFiles = readHostedRuntime(settings.hostedRuntimeDir);

  function setup(functionName: string, timeoutSeconds: number): FunctionSetup {
    return {
      functionName,
      roleArn: settings.executionRoleArn,
      subnetIds: settings.subnetIds,
      securityGroupIds: [settings.securityGroupId],
      runtime: "dotnet10",
      handler: HOSTED_HANDLER,
      architecture: "arm64",
      memoryMb: HOSTED_MEMORY_MB,
      timeoutSeconds,
    };
  }

  /**
   * The mark first, then the cap: the mark is the sweep's intent, kept where every later
   * sweep reads it. A cap whose tag call failed left a function that takes no calls with nothing saying why, which a
   * later sweep never gave back. Now a failure in between leaves a marked function, which the next sweep finishes:
   * capped if still named by no registry, given back if named again (`sweep`).
   */
  async function capAndMark(functionName: string, at: string): Promise<void> {
    await lambda.mark(functionName, at);
    await lambda.cap(functionName);
  }

  async function publish(request: Record<string, unknown>): Promise<DeployerAnswer> {
    const functionName = request.functionName;
    const signingKey = request.signingKey as Record<string, unknown> | undefined;
    if (typeof functionName !== "string" || !FUNCTION_NAME_RE.test(functionName)) return { ok: false, refused: "functionName" };
    if (typeof request.sourceSha256 !== "string" || !SHA256_RE.test(request.sourceSha256)) return { ok: false, refused: "sourceSha256" };
    if (
      !signingKey ||
      typeof signingKey.id !== "string" ||
      !KEY_ID_RE.test(signingKey.id) ||
      typeof signingKey.secret !== "string" ||
      signingKey.secret.length < 32 ||
      signingKey.secret.length > 256
    ) {
      return { ok: false, refused: "signingKey" };
    }
    const files = readFiles(request.files);
    if (!files) return { ok: false, refused: "files" };

    // Still being prepared by an earlier deploy: nothing to build yet, and nothing changes.
    const found = await lambda.getFunction(functionName);
    if (found.exists && found.state === "Pending") return PREPARING;

    // Built by the builder, whose process exits after each build so no build shares an environment with another
    // (tenant isolation is not offered to the account): never here.
    // Within the source bound, text JSON writes as escapes can still grow past what Lambda carries: refused here with
    // what to do, rather than failing as the builder's error.
    const buildRequest = JSON.stringify({ files });
    const requestBytes = Buffer.byteLength(buildRequest, "utf8");
    if (requestBytes > MAX_LAMBDA_PAYLOAD_BYTES) {
      return {
        ok: false,
        problems: [
          {
            file: null,
            line: null,
            code: "too_large_request",
            message: `The source is ${requestBytes} bytes as a build request, over the ${MAX_LAMBDA_PAYLOAD_BYTES} that fit Lambda's 6 MB payload (control characters count 6 bytes each). Send less source, or fewer escaped characters.`,
          },
        ],
      };
    }
    const built = await lambda.invokeBuilder(settings.builderFunction, buildRequest);
    if (built.functionError) throw new Error("the builder failed");
    const answer = JSON.parse(built.payload) as Record<string, unknown>;
    if (answer.ok === false && Array.isArray(answer.problems)) {
      return { ok: false, problems: answer.problems.slice(0, MAX_PROBLEMS).map(readProblem) };
    }
    if (answer.ok !== true || typeof answer.assembly !== "string" || !Array.isArray(answer.functions)) throw new Error("the builder's answer is not one");
    const assembly = Buffer.from(answer.assembly, "base64");
    if (assembly.length === 0) throw new Error("the built assembly is empty");
    if (assembly.length > MAX_ASSEMBLY_BYTES) {
      // A builder of before bounds at 5 MB: the studio's to fix, said like the builder's own bound.
      return {
        ok: false,
        problems: [
          {
            file: null,
            line: null,
            code: "too_large_output",
            message: `The build is ${assembly.length} bytes; ${MAX_ASSEMBLY_BYTES} at most, so it fits Lambda's 6 MB answer. Make the code smaller.`,
          },
        ],
      };
    }

    // The package: our runtime host, the studio's assembly, and the scope's signing key with the proxy's address.
    // Nothing of ours goes in the environment, which the studio's code reads.
    const packageSettings = JSON.stringify({ signingKeys: { [signingKey.id]: signingKey.secret }, proxy: settings.proxy });
    const archive = zip([
      ...hostedFiles,
      { name: STUDIO_ASSEMBLY, data: assembly },
      { name: PACKAGE_SETTINGS, data: Buffer.from(packageSettings, "utf8") },
    ]);

    // Set before the publish, which keeps the configuration of that moment with the version: each version ends at its
    // own functions' longest timeout, and a rollback to an older one keeps that one's.
    const timeoutSeconds = versionTimeoutSeconds(answer.functions);
    const fn = setup(functionName, timeoutSeconds);
    if (!found.exists) {
      await lambda.createFunction({ ...fn, zip: archive });
    } else {
      // Every deploy sets the configuration again, so a function changed by hand goes back to ours. It also wakes an
      // idle (Inactive) one.
      await lambda.updateConfiguration(fn);
    }
    if (!(await lambda.waitUntilActive(functionName, ACTIVE_WAIT_SECONDS))) return PREPARING;
    await lambda.waitUntilReady(functionName);
    const uploaded = await lambda.updateCode(functionName, archive);
    // Finishing the update gives the function a new revision, so the code update's own is already stale: publish
    // with the revision the finished function has, and only if its code is still what was uploaded here.
    // Lambda checks both again on the publish, so nothing that lands in between is published.
    const ready = await lambda.waitUntilReady(functionName);
    if (ready.codeSha256 !== uploaded.codeSha256) throw new Error("the function's code changed after the upload");
    const { version } = await lambda.publishVersion(functionName, uploaded.codeSha256, ready.revisionId);
    if (!VERSION_RE.test(version)) throw new Error("the published version is not a number");
    // A version has its own state; invoked before it is Active, Lambda refuses the call. Not Active by then is left to
    // the backend's ping, which tries a refused call again for a while.
    await lambda.waitUntilVersionActive(functionName, version, VERSION_WAIT_SECONDS);
    return { ok: true, version, functions: answer.functions, baseline: settings.baseline, timeoutSeconds };
  }

  async function remove(request: Record<string, unknown>): Promise<DeployerAnswer> {
    const functionName = request.functionName;
    const versions = request.versions;
    if (typeof functionName !== "string" || !FUNCTION_NAME_RE.test(functionName)) return { ok: false, refused: "functionName" };
    if (!Array.isArray(versions) || versions.length === 0 || versions.length > MAX_VERSIONS_PER_DELETE) return { ok: false, refused: "versions" };
    if (!versions.every((v) => typeof v === "string" && VERSION_RE.test(v))) return { ok: false, refused: "versions" };
    for (const version of versions as string[]) await lambda.deleteVersion(functionName, version);
    return { ok: true };
  }

  /**
   * A purged project's teardown: the scope's function goes at once, with every version and alias, rather than after
   * the sweep's cap and the day after it. The backend derives the name from the owner id it tore down; here it must be
   * a hosted function's name exactly, so neither the deployer, the builder nor a version or alias can be named, and
   * nothing else is taken. A function already gone is done. Marked and capped first (concurrency 0, then
   * delete), so one whose deletion fails takes no calls and the sweep deletes it a day after the mark.
   */
  async function deleteWhole(request: Record<string, unknown>): Promise<DeployerAnswer> {
    const functionName = request.functionName;
    if (typeof functionName !== "string" || !FUNCTION_NAME_RE.test(functionName)) return { ok: false, refused: "functionName" };
    if (Object.keys(request).some((key) => key !== "op" && key !== "functionName")) return { ok: false, refused: "request" };
    if (!(await lambda.getFunction(functionName)).exists) return { ok: true };
    await capAndMark(functionName, new Date(now()).toISOString());
    await lambda.deleteFunction(functionName);
    return { ok: true };
  }

  /**
   * Reconciles a function's versions with what the backend keeps: every published version below
   * the newest kept one that `keep` does not name is deleted, so one whose deletion failed before goes now. A version
   * newer than every kept one is another deploy's, published and not saved yet: never touched here.
   */
  async function prune(request: Record<string, unknown>): Promise<DeployerAnswer> {
    const functionName = request.functionName;
    const keep = request.keep;
    if (typeof functionName !== "string" || !FUNCTION_NAME_RE.test(functionName)) return { ok: false, refused: "functionName" };
    if (!Array.isArray(keep) || keep.length === 0 || keep.length > MAX_VERSIONS_PER_DELETE) return { ok: false, refused: "keep" };
    if (!keep.every((v) => typeof v === "string" && VERSION_RE.test(v))) return { ok: false, refused: "keep" };
    const kept = new Set(keep as string[]);
    const newest = Math.max(...(keep as string[]).map(Number));
    const stale = (await lambda.listVersions(functionName))
      .filter((v) => VERSION_RE.test(v) && Number(v) < newest && !kept.has(v))
      .sort((a, b) => Number(a) - Number(b))
      .slice(0, MAX_PRUNED_PER_CALL);
    for (const version of stale) await lambda.deleteVersion(functionName, version);
    return { ok: true, deleted: stale.length };
  }

  /**
   * The daily sweep: `keep` is every function a registry names. Any other is capped to 0 and
   * marked, and deleted a day after its mark. A marked function named again gets its calls back. Only the sweep's own
   * mark is ever undone: a function the operator stopped (the kill switch's mark) stays capped, and one capped by hand
   * without a mark is never touched. A function whose tags cannot be read is skipped this run, never taken for unmarked.
   *
   * The mark goes on before the cap and comes off after the cap is lifted, so a sweep stopped in between (a failed
   * call, a timeout) leaves the mark, and the next sweep finishes the step: a marked function that is not capped and
   * named by no registry is capped then, with a new mark, so its day starts when its calls stop.
   */
  async function sweep(request: Record<string, unknown>): Promise<DeployerAnswer> {
    const keep = request.keep;
    if (!Array.isArray(keep) || keep.length > MAX_KEEP) return { ok: false, refused: "keep" };
    if (!keep.every((name) => typeof name === "string" && FUNCTION_NAME_RE.test(name))) return { ok: false, refused: "keep" };
    const named = new Set(keep as string[]);
    const at = now();
    let capped = 0;
    let deleted = 0;
    let restored = 0;
    let heldBack = 0;
    let skipped = 0;
    for (const { functionName, lastModified } of await lambda.listHosted()) {
      if (!FUNCTION_NAME_RE.test(functionName)) continue;
      let marks: { sweptAt: string | null; stopped: boolean; capped: boolean };
      try {
        marks = await lambda.marks(functionName);
      } catch {
        skipped++;
        continue;
      }
      const sweptAt = marks.sweptAt;
      if (named.has(functionName)) {
        if (sweptAt !== null) {
          // The operator's stop outlives the sweep's give-back: only the sweep's mark comes off. The cap is lifted only
          // where it is on (a mark whose cap never landed has none), and before the mark, which says it is still to do.
          if (!marks.stopped && marks.capped) await lambda.uncap(functionName);
          await lambda.unmark(functionName);
          restored++;
        }
        continue;
      }
      const changed = Date.parse(lastModified);
      if (!Number.isFinite(changed) || at - changed < SWEEP_QUIET_MS) continue;
      if (sweptAt === null || !marks.capped) {
        // Not marked, or marked and its cap never landed: both are a cap still to put on, held to the same bound.
        if (capped >= MAX_CAPS_PER_SWEEP) {
          heldBack++;
          continue;
        }
        await capAndMark(functionName, new Date(at).toISOString());
        capped++;
        continue;
      }
      const marked = Date.parse(sweptAt);
      // A mark we cannot read is never old enough: it waits for a person.
      if (Number.isFinite(marked) && at - marked >= SWEEP_GRACE_MS) {
        await lambda.deleteFunction(functionName);
        deleted++;
      }
    }
    return { ok: true, capped, deleted, restored, heldBack, skipped };
  }

  return {
    async handle(event: unknown): Promise<DeployerAnswer> {
      if (!event || typeof event !== "object" || Array.isArray(event)) return { ok: false, refused: "request" };
      const request = event as Record<string, unknown>;
      if (request.op === "publish") return publish(request);
      if (request.op === "delete") return remove(request);
      if (request.op === "deleteFunction") return deleteWhole(request);
      if (request.op === "prune") return prune(request);
      if (request.op === "sweep") return sweep(request);
      return { ok: false, refused: "op" };
    },
  };
}

function readFiles(value: unknown): { path: string; text: string }[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FILES) return null;
  let bytes = 0;
  const files: { path: string; text: string }[] = [];
  for (const file of value) {
    if (!file || typeof file !== "object") return null;
    const { path, text } = file as Record<string, unknown>;
    // The backend's own rule (src/hosting/source.ts): relative, forward slashes, `.cs`, no `.`/`..` segment, no hidden file.
    if (typeof path !== "string" || typeof text !== "string" || path.length > 200 || !SOURCE_PATH_RE.test(path)) return null;
    if (path.split("/").some((segment) => segment === "." || segment === "..")) return null;
    bytes += Buffer.byteLength(text, "utf8");
    if (bytes > MAX_SOURCE_BYTES) return null;
    files.push({ path, text });
  }
  return files;
}

function readProblem(value: unknown) {
  const p = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    file: typeof p.file === "string" ? p.file.slice(0, MAX_PROBLEM_TEXT) : null,
    line: typeof p.line === "number" && Number.isSafeInteger(p.line) && p.line > 0 ? p.line : null,
    code: typeof p.code === "string" ? p.code.slice(0, 32) : "build",
    message: typeof p.message === "string" ? p.message.slice(0, MAX_PROBLEM_TEXT) : "",
  };
}

/** Every file of the runtime host's directory, flat: it is our build output, checked when the deployer starts. */
function readHostedRuntime(dir: string): { name: string; data: Buffer }[] {
  const names = readdirSync(dir).filter((name) => !name.startsWith("."));
  if (!names.includes(`${HOSTED_HANDLER}.dll`)) throw new Error(`the hosted runtime at ${dir} has no ${HOSTED_HANDLER}.dll`);
  if (names.includes(STUDIO_ASSEMBLY) || names.includes(PACKAGE_SETTINGS)) throw new Error("the hosted runtime must not carry a studio assembly or settings");
  return names.map((name) => ({ name, data: readFileSync(join(dir, name)) }));
}

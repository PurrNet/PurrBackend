import { signRequest, type AwsCredentials } from "../aws/sigv4.ts";
import { HostingPlatformError, type HostedBuildProblem, type HostedPublishOutcome, type HostingPlatform } from "../ports.ts";
import { HOSTED_FUNCTION_NAME_RE, HOSTED_VERSION_RE, validPlatformTimeout } from "./names.ts";

// The hosting platform on AWS: the deployer function in the hosting account
// builds (through the builder function, which has no network) and publishes. The backend's credential may only invoke,
// so this is one signed Invoke of the deployer, sent once and never retried. What the deployer or
// AWS says is never logged or passed on: an answer that is not the deployer's own is `HostingPlatformError`.

export interface LambdaHostingConfig {
  region: string;
  /** The invoke-only credential, asked for on each request so rotated credentials are picked up. */
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
  /** The deployer's function name (CDK's `purr-sys-deployer`): never a hosted function's prefix. */
  deployerFunction: string;
  /** The lowest runtime baseline a version may run at; the deployer's answers below it are refused. */
  baseline: number;
}

const REGION_RE = /^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/;
const SYSTEM_FUNCTION_RE = /^purr-sys-[a-z0-9-]{1,55}$/;
/** A first deploy waits for the function's network interface (minutes for the first on a subnet). */
const DEPLOY_TIMEOUT_MS = 280_000;
const DELETE_TIMEOUT_MS = 60_000;
/** Lists the account's functions and reads each one's mark: well under the deployer's own limit. */
const SWEEP_TIMEOUT_MS = 280_000;
/** A hosted function's name exactly as the backend makes it (`hostedFunctionName`): the sweep keeps nothing else. */
const HOSTED_FUNCTION_RE = /^purr-fn-[0-9a-f]{40}$/;
/** The deployer's answer: a version and its function list, or up to 50 problems of 500 characters. */
const MAX_ANSWER_BYTES = 1024 * 1024;
const MAX_PROBLEMS = 50;
const MAX_PROBLEM_TEXT = 500;

export function createLambdaHostingPlatform(config: LambdaHostingConfig, doFetch: typeof fetch = fetch): HostingPlatform {
  if (!REGION_RE.test(config.region)) throw new Error("The hosting region must be an AWS region name, e.g. us-east-1");
  if (!SYSTEM_FUNCTION_RE.test(config.deployerFunction)) throw new Error("The deployer's name must start with purr-sys-");
  if (!Number.isSafeInteger(config.baseline) || config.baseline < 1) throw new Error("The hosting baseline must be a whole number from 1");
  const host = `lambda.${config.region}.amazonaws.com`;
  const path = `/2015-03-31/functions/${config.deployerFunction}/invocations`;

  /** The deployer's answer as an object, or `HostingPlatformError` for anything else. */
  async function ask(request: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    let credentials: AwsCredentials;
    try {
      credentials = await config.credentials();
    } catch {
      throw new HostingPlatformError();
    }
    const body = JSON.stringify(request);
    const headers = signRequest({
      method: "POST",
      host,
      path,
      query: [],
      headers: {
        "content-type": "application/json",
        "x-amz-invocation-type": "RequestResponse",
        // Never the log's tail: the deployer's output is not for the backend.
        "x-amz-log-type": "None",
      },
      body,
      region: config.region,
      service: "lambda",
      credentials,
      at: new Date(),
    });
    let response: Response;
    try {
      // Once: a deploy that may have run is answered by the next deploy's compare-and-set, never sent again.
      response = await doFetch(`https://${host}${path}`, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new HostingPlatformError();
    }
    try {
      if (response.status !== 200 || response.headers.has("x-amz-function-error")) throw new HostingPlatformError();
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > MAX_ANSWER_BYTES) throw new HostingPlatformError();
      const text = await response.text();
      if (text.length > MAX_ANSWER_BYTES) throw new HostingPlatformError();
      const answer: unknown = JSON.parse(text);
      if (!answer || typeof answer !== "object" || Array.isArray(answer)) throw new HostingPlatformError();
      return answer as Record<string, unknown>;
    } catch {
      await response.body?.cancel().catch(() => {});
      throw new HostingPlatformError();
    }
  }

  return {
    async publish(request): Promise<HostedPublishOutcome> {
      if (!HOSTED_FUNCTION_NAME_RE.test(request.functionName)) throw new HostingPlatformError();
      const answer = await ask(
        {
          op: "publish",
          functionName: request.functionName,
          files: request.files,
          sourceSha256: request.sourceSha256,
          signingKey: request.signingKey,
        },
        DEPLOY_TIMEOUT_MS
      );
      if (answer.ok === false && Array.isArray(answer.problems)) {
        return { ok: false, problems: answer.problems.slice(0, MAX_PROBLEMS).map(readProblem) };
      }
      if (answer.ok === false && answer.preparing === true) return { ok: false, preparing: true };
      // The version's Lambda timeout: absent from a deployer of before (16 s, the longest), and never past the longest.
      const timeoutSeconds = answer.timeoutSeconds;
      if (
        answer.ok !== true ||
        typeof answer.version !== "string" ||
        !HOSTED_VERSION_RE.test(answer.version) ||
        !Array.isArray(answer.functions) ||
        !Number.isSafeInteger(answer.baseline) ||
        (answer.baseline as number) < config.baseline ||
        (timeoutSeconds !== undefined && !validPlatformTimeout(timeoutSeconds))
      ) {
        throw new HostingPlatformError();
      }
      return {
        ok: true,
        version: answer.version,
        functions: answer.functions,
        baseline: answer.baseline as number,
        ...(timeoutSeconds === undefined ? {} : { timeoutSeconds: timeoutSeconds as number }),
      };
    },
    async deleteVersions(functionName, versions) {
      if (!HOSTED_FUNCTION_NAME_RE.test(functionName) || !versions.every((v) => HOSTED_VERSION_RE.test(v))) throw new HostingPlatformError();
      if (versions.length === 0) return;
      const answer = await ask({ op: "delete", functionName, versions }, DELETE_TIMEOUT_MS);
      if (answer.ok !== true) throw new HostingPlatformError();
    },
    async sweep(keep) {
      if (!keep.every((name) => HOSTED_FUNCTION_RE.test(name))) throw new HostingPlatformError();
      const answer = await ask({ op: "sweep", keep }, SWEEP_TIMEOUT_MS);
      const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null);
      // `skipped` is absent from a deployer of before: it skipped nothing.
      const [capped, deleted, restored, heldBack, skipped] = [answer.capped, answer.deleted, answer.restored, answer.heldBack, answer.skipped ?? 0].map(count);
      if (answer.ok !== true || capped === null || deleted === null || restored === null || heldBack === null || skipped === null) throw new HostingPlatformError();
      return { capped, deleted, restored, heldBack, skipped };
    },
    async prune(functionName, keep) {
      if (!HOSTED_FUNCTION_RE.test(functionName) || keep.length === 0 || !keep.every((v) => HOSTED_VERSION_RE.test(v))) throw new HostingPlatformError();
      const answer = await ask({ op: "prune", functionName, keep }, DELETE_TIMEOUT_MS);
      if (answer.ok !== true) throw new HostingPlatformError();
    },
    async deleteFunction(functionName) {
      // A hosted function's exact name or nothing: never the deployer, the builder, a version or an alias.
      if (!HOSTED_FUNCTION_RE.test(functionName)) throw new HostingPlatformError();
      const answer = await ask({ op: "deleteFunction", functionName }, DELETE_TIMEOUT_MS);
      if (answer.ok !== true) throw new HostingPlatformError();
    },
    baseline: () => config.baseline,
  };
}

function readProblem(value: unknown): HostedBuildProblem {
  const p = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const text = (v: unknown, fallback: string) => (typeof v === "string" ? v.slice(0, MAX_PROBLEM_TEXT) : fallback);
  return {
    file: typeof p.file === "string" ? p.file.slice(0, MAX_PROBLEM_TEXT) : null,
    line: typeof p.line === "number" && Number.isSafeInteger(p.line) && p.line > 0 ? p.line : null,
    code: text(p.code, "build").slice(0, 32),
    message: text(p.message, ""),
  };
}

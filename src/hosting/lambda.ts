import { signRequest, type AwsCredentials } from "../aws/sigv4.ts";
import { HostedRuntimeError, type HostedAnswer, type HostedFailureReason, type HostedInvocation, type HostedRuntime } from "../ports.ts";
import { HOSTED_FUNCTION_NAME_RE, HOSTED_VERSION_RE } from "./names.ts";

// Hosted functions on AWS Lambda: one request to the
// Invoke API, signed by hand, sent once. The credential it signs with can invoke and nothing else. What a
// function or AWS says is never logged or passed on: only the reason a call failed.

export interface LambdaRuntimeConfig {
  /** The hosting account's region, e.g. `us-east-1`. */
  region: string;
  /** The invoke-only credential. Asked for on each call, so rotated or temporary credentials are picked up. */
  credentials: () => AwsCredentials | Promise<AwsCredentials>;
}

/** A throttle's body is a short JSON of AWS's; read no more than this of it. */
const THROTTLE_BODY_BYTES = 4096;
const REGION_RE =/^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/;

// Refusals of the Invoke API that come before the function runs (API_Invoke.html): the code did not run.
const NOT_READY = new Set([
  "ResourceNotReadyException",
  "ENINotReadyException",
  "ResourceConflictException",
  "CodeArtifactUserPendingException",
  "SnapStartNotReadyException",
]);

function failure(reason: HostedFailureReason, ran: "no" | "maybe"): HostedRuntimeError {
  return new HostedRuntimeError(reason, ran);
}

/** Why AWS refused, from `x-amzn-errortype` (`Name:namespace`). */
function errorType(response: Response): string {
  return (response.headers.get("x-amzn-errortype") ?? "").split(":")[0];
}

/**
 * The status and error type of a refusal, read as AWS documents them. A 4xx is a request AWS would not take, so the
 * function did not run; a 5xx other than "not ready" may have come after it started.
 */
function refusal(response: Response): HostedRuntimeError {
  const type = errorType(response);
  if (response.status === 429) return failure("throttled", "no");
  if (NOT_READY.has(type)) return failure("not_ready", "no");
  if (response.status === 404) return failure("not_found", "no");
  if (response.status >= 400 && response.status < 500) return failure("failed", "no");
  return failure("failed", "maybe");
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to do: the connection goes either way.
  }
}

/** The body, or null when it is longer than `maxBytes` (read no further than that). */
async function readCapped(response: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discard(response);
    return null;
  }
  if (!response.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, size);
}

export function createLambdaRuntime(config: LambdaRuntimeConfig, doFetch: typeof fetch = fetch): HostedRuntime {
  if (!REGION_RE.test(config.region)) throw new Error("The hosting region must be an AWS region name, e.g. us-east-1");
  const host = `lambda.${config.region}.amazonaws.com`;

  return {
    async invoke(call: HostedInvocation): Promise<HostedAnswer> {
      // A name or version outside these patterns could address something else: refused before anything is sent.
      if (!HOSTED_FUNCTION_NAME_RE.test(call.functionName) || !HOSTED_VERSION_RE.test(call.version)) throw failure("failed", "no");
      let credentials: AwsCredentials;
      try {
        credentials = await config.credentials();
      } catch {
        throw failure("failed", "no");
      }
      const path = `/2015-03-31/functions/${call.functionName}/invocations`;
      const query: [string, string][] = [["Qualifier", call.version]];
      const headers = signRequest({
        method: "POST",
        host,
        path,
        query,
        headers: {
          "content-type": "application/json",
          "x-amz-invocation-type": "RequestResponse",
          // Never the log's tail: it is the studio's output and may hold player data.
          "x-amz-log-type": "None",
        },
        body: call.payload,
        region: config.region,
        service: "lambda",
        credentials,
        at: new Date(),
      });

      const signal = AbortSignal.timeout(call.timeoutMs);
      let response: Response;
      try {
        // Once. A call that may have run is never sent again; the caller decides.
        response = await doFetch(`https://${host}${path}?Qualifier=${call.version}`, {
          method: "POST",
          headers,
          body: call.payload,
          // The signature is for this host and the request goes nowhere else.
          redirect: "error",
          signal,
        });
      } catch {
        throw signal.aborted ? failure("timeout", "maybe") : failure("unreachable", "maybe");
      }

      if (response.status === 429) {
        // AWS's own body (never the studio's: the code did not run) says why. Reserved concurrency 0 is the operator's
        // kill switch (or the sweep's cap): the game hears its functions are paused, not that PurrNet is busy.
        const body = await readCapped(response, THROTTLE_BODY_BYTES).catch(() => null);
        let why: unknown = null;
        try {
          why = body ? (JSON.parse(body.toString("utf8")) as Record<string, unknown> | null)?.Reason : null;
        } catch {
          // Not JSON: an ordinary throttle.
        }
        throw failure(why === "ReservedFunctionConcurrentInvocationLimitExceeded" ? "stopped" : "throttled", "no");
      }
      if (response.status !== 200) {
        await discard(response);
        throw refusal(response);
      }
      // The version that ran must be the one named: anything else is not the code the registry describes.
      if (response.headers.get("x-amz-executed-version") !== call.version) {
        await discard(response);
        throw failure("failed", "maybe");
      }
      if (response.headers.has("x-amz-function-error")) {
        // An exception's message and stack are the studio's: never read further.
        await discard(response);
        return { kind: "function_error" };
      }
      let body: Buffer | null;
      try {
        body = await readCapped(response, call.maxBytes);
      } catch {
        throw signal.aborted ? failure("timeout", "maybe") : failure("unreachable", "maybe");
      }
      if (body === null) throw failure("too_large", "maybe");
      return { kind: "answer", body };
    },
  };
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { signRequest, signingKey } from "../src/aws/sigv4.ts";
import { createHostedGuard, HOSTED_GUARD_DEFAULTS } from "../src/hosting/guard.ts";
import { createLambdaRuntime } from "../src/hosting/lambda.ts";
import { createLocalHostedRuntime } from "../src/local/hosting.ts";
import { HostedRuntimeError } from "../src/ports.ts";
import { hostedRuntimeContract, type HostedBehaviour } from "./contracts.ts";

// AWS's own examples: the signing key of the IAM guide ("Examples of how to derive a signing key") and requests of the
// SigV4 test suite (get-vanilla, post-vanilla, get-vanilla-query-order-key-case).
const EXAMPLE = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const SUITE_TIME = new Date("2015-08-30T12:36:00Z");

test("the signing key is derived as AWS's example shows", () => {
  assert.equal(
    signingKey(EXAMPLE.secretAccessKey, "20120215", "us-east-1", "iam").toString("hex"),
    "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d"
  );
});

test("requests are signed as AWS's SigV4 test suite expects", () => {
  const sign = (method: string, query: [string, string][]) =>
    signRequest({ method, host: "example.amazonaws.com", path: "/", query, headers: {}, body: "", region: "us-east-1", service: "service", credentials: EXAMPLE, at: SUITE_TIME });
  const credential = "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=";
  assert.equal(sign("GET", []).authorization, `${credential}5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31`);
  assert.equal(sign("POST", []).authorization, `${credential}5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b`);
  assert.equal(
    sign("GET", [["Param2", "value2"], ["Param1", "value1"]]).authorization,
    `${credential}b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500`
  );
});

test("temporary credentials sign their session token, and the signed headers are the ones sent", () => {
  const headers = signRequest({
    method: "POST",
    host: "lambda.us-east-1.amazonaws.com",
    path: "/2015-03-31/functions/purr-fn-a/invocations",
    query: [["Qualifier", "1"]],
    headers: { "content-type": "application/json" },
    body: "{}",
    region: "us-east-1",
    service: "lambda",
    credentials: { ...EXAMPLE, sessionToken: "token" },
    at: SUITE_TIME,
  });
  assert.equal(headers["x-amz-security-token"], "token");
  assert.match(headers.authorization, /SignedHeaders=content-type;host;x-amz-date;x-amz-security-token,/);
  assert.equal(headers.host, undefined, "fetch sets host");
});

// A stand-in for the Lambda Invoke API: what AWS documents it answers (API_Invoke.html), behind the real client.
function fakeLambda(region = "us-east-1") {
  const functions = new Map<string, HostedBehaviour>();
  const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
  let override: ((url: URL) => Response | null) | null = null;
  const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    seen.push({ url: url.toString(), headers, body: String(init?.body ?? "") });
    assert.equal(url.host, `lambda.${region}.amazonaws.com`);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.match(headers.authorization ?? "", new RegExp(`^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/\\d{8}/${region}/lambda/aws4_request, `));
    assert.equal(headers["x-amz-invocation-type"], "RequestResponse");
    assert.equal(headers["x-amz-log-type"], "None");
    const forced = override?.(url);
    if (forced) return forced;
    const name = url.pathname.match(/^\/2015-03-31\/functions\/([^/]+)\/invocations$/)?.[1];
    const version = url.searchParams.get("Qualifier");
    const behaviour = name && version ? functions.get(`${decodeURIComponent(name)}:${version}`) : undefined;
    if (!behaviour) return new Response('{"Type":"User","message":"Function not found"}', { status: 404, headers: { "x-amzn-errortype": "ResourceNotFoundException" } });
    const ok = (body: string, extra: Record<string, string> = {}) => new Response(body, { status: 200, headers: { "x-amz-executed-version": version!, ...extra } });
    switch (behaviour.kind) {
      case "echo":
        return ok(String(init?.body));
      case "refuse":
        return ok('{"errorMessage":"secret details","stackTrace":["at Studio.Code"]}', { "x-amz-function-error": "Unhandled" });
      case "huge":
        return ok("x".repeat(64 * 1024));
      case "slow":
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, behaviour.ms);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(init.signal!.reason);
          });
        });
        return ok("{}");
    }
  }) as typeof fetch;
  return {
    functions,
    seen,
    doFetch,
    force(answer: (url: URL) => Response | null) {
      override = answer;
    },
  };
}

function lambdaUnderTest() {
  const fake = fakeLambda();
  const runtime = createLambdaRuntime({ region: "us-east-1", credentials: () => EXAMPLE }, fake.doFetch);
  return {
    fake,
    runtime,
    install: (name: string, version: string, behaviour: HostedBehaviour) => fake.functions.set(`${name}:${version}`, behaviour),
    calls: () => fake.seen.length,
  };
}

hostedRuntimeContract("lambda", lambdaUnderTest);

hostedRuntimeContract("local", () => {
  const local = createLocalHostedRuntime();
  let calls = 0;
  return {
    runtime: local,
    install(name, version, behaviour) {
      local.install(name, version, async (payload) => {
        calls++;
        switch (behaviour.kind) {
          case "echo":
            return { body: payload };
          case "refuse":
            throw new Error("secret details");
          case "huge":
            return { body: "x".repeat(64 * 1024) };
          case "slow":
            await new Promise((resolve) => setTimeout(resolve, behaviour.ms));
            return { body: "{}" };
        }
      });
    },
    // The local runtime runs what it has; a refused name or version reaches no handler.
    calls: () => calls,
  };
});

test("lambda: the call names the function, its version and the payload, signed for lambda", async () => {
  const h = lambdaUnderTest();
  h.install("purr-fn-a", "7", { kind: "echo" });
  await h.runtime.invoke({ functionName: "purr-fn-a", version: "7", payload: '{"a":1}', timeoutMs: 1_000, maxBytes: 1024 });
  const [sent] = h.fake.seen;
  assert.equal(sent.url, "https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/purr-fn-a/invocations?Qualifier=7");
  assert.equal(sent.body, '{"a":1}');
  assert.equal(sent.headers["content-type"], "application/json");
});

test("lambda: an answer from a version other than the one named is a failure", async () => {
  const h = lambdaUnderTest();
  h.fake.force(() => new Response("{}", { status: 200, headers: { "x-amz-executed-version": "6" } }));
  await assert.rejects(
    h.runtime.invoke({ functionName: "purr-fn-a", version: "7", payload: "{}", timeoutMs: 1_000, maxBytes: 1024 }),
    (err: unknown) => err instanceof HostedRuntimeError && err.reason === "failed" && err.ran === "maybe"
  );
});

test("lambda: each refusal of the platform is read as AWS documents it, and none is retried", async () => {
  const cases: [number, string, string, "no" | "maybe"][] = [
    [429, "TooManyRequestsException", "throttled", "no"],
    [502, "ResourceNotReadyException", "not_ready", "no"],
    [502, "ENINotReadyException", "not_ready", "no"],
    [409, "ResourceConflictException", "not_ready", "no"],
    [409, "CodeArtifactUserPendingException", "not_ready", "no"],
    [404, "ResourceNotFoundException", "not_found", "no"],
    [413, "RequestTooLargeException", "failed", "no"],
    [400, "InvalidRequestContentException", "failed", "no"],
    [403, "AccessDeniedException", "failed", "no"],
    [500, "ServiceException", "failed", "maybe"],
    [502, "EC2ThrottledException", "failed", "maybe"],
  ];
  for (const [status, type, reason, ran] of cases) {
    const h = lambdaUnderTest();
    h.fake.force(() => new Response('{"message":"from aws"}', { status, headers: { "x-amzn-errortype": `${type}:http://internal.amazon.com/coral/com.amazonaws.lambda/` } }));
    await assert.rejects(
      h.runtime.invoke({ functionName: "purr-fn-a", version: "1", payload: "{}", timeoutMs: 1_000, maxBytes: 1024 }),
      (err: unknown) => err instanceof HostedRuntimeError && err.reason === reason && err.ran === ran,
      `${status} ${type}`
    );
    assert.equal(h.fake.seen.length, 1, `${type}: sent once`);
  }
});

// AWS's throttle says why in its body (API_Invoke.html, TooManyRequestsException "Reason"): reserved concurrency 0 is
// the kill switch (or the sweep's cap), so the game is told its functions are paused rather than that PurrNet is busy.
test("lambda: a throttle because the function's reserved concurrency is 0 is read as stopped, anything else as throttled", async () => {
  const cases: [string, string][] = [
    ['{"Reason":"ReservedFunctionConcurrentInvocationLimitExceeded","message":"Rate Exceeded."}', "stopped"],
    ['{"Reason":"ConcurrentInvocationLimitExceeded","message":"Rate Exceeded."}', "throttled"],
    ['{"Reason":"CallerRateLimitExceeded"}', "throttled"],
    ["not json", "throttled"],
  ];
  for (const [body, reason] of cases) {
    const h = lambdaUnderTest();
    h.fake.force(() => new Response(body, { status: 429, headers: { "x-amzn-errortype": "TooManyRequestsException:http://internal.amazon.com/" } }));
    await assert.rejects(
      h.runtime.invoke({ functionName: "purr-fn-a", version: "1", payload: "{}", timeoutMs: 1_000, maxBytes: 1024 }),
      (err: unknown) => err instanceof HostedRuntimeError && err.reason === reason && err.ran === "no",
      body
    );
  }
});

test("lambda: a connection that fails is unreachable, sent once, and says nothing of the request", async () => {
  let sent = 0;
  const runtime = createLambdaRuntime({ region: "us-east-1", credentials: () => EXAMPLE }, (async () => {
    sent++;
    throw new TypeError("fetch failed");
  }) as typeof fetch);
  await assert.rejects(
    runtime.invoke({ functionName: "purr-fn-a", version: "1", payload: '{"grant":"fg_secret"}', timeoutMs: 1_000, maxBytes: 1024 }),
    (err: unknown) => err instanceof HostedRuntimeError && err.reason === "unreachable" && err.ran === "maybe" && !err.message.includes("fg_secret") && !err.message.includes("purr-fn-a")
  );
  assert.equal(sent, 1);
});

test("lambda: credentials that cannot be had fail the call without sending it", async () => {
  let sent = 0;
  const runtime = createLambdaRuntime({ region: "us-east-1", credentials: () => { throw new Error("no credentials"); } }, (async () => {
    sent++;
    return new Response("{}");
  }) as typeof fetch);
  await assert.rejects(
    runtime.invoke({ functionName: "purr-fn-a", version: "1", payload: "{}", timeoutMs: 1_000, maxBytes: 1024 }),
    (err: unknown) => err instanceof HostedRuntimeError && err.reason === "failed" && err.ran === "no"
  );
  assert.equal(sent, 0);
});

test("lambda: a region that is not a region is refused when the runtime is made", () => {
  for (const region of ["", "us-east-1.evil.example", "US-EAST-1", "us-east-1/x"]) {
    assert.throws(() => createLambdaRuntime({ region, credentials: () => EXAMPLE }), region);
  }
});

test("guard: past the calls in flight, a call is refused at once, and a slot is given back when it ends", () => {
  const guard = createHostedGuard({ maxInFlight: 2, tripAfter: 3, windowMs: 10_000, openMs: 5_000, now: () => 0 });
  const a = guard.enter();
  const b = guard.enter();
  assert.ok(typeof a === "object" && typeof b === "object");
  assert.equal(guard.enter(), "busy");
  a.leave("ok");
  const c = guard.enter();
  assert.ok(typeof c === "object");
});

// Without a share per project of the process's 256 hosted calls in flight, one project could take them all and every
// other project's calls would fail.
test("guard: one project holds at most its share of the calls in flight; other projects still get slots", () => {
  const guard = createHostedGuard({ maxInFlight: 10, maxPerProject: 2, tripAfter: 3, windowMs: 10_000, openMs: 5_000, now: () => 0 } as Parameters<typeof createHostedGuard>[0]);
  const a = guard.enter("p1");
  const b = guard.enter("p1");
  assert.ok(typeof a === "object" && typeof b === "object");
  assert.equal(guard.enter("p1"), "project_busy");
  assert.equal(typeof guard.enter("p2"), "object", "another project's own share");
  a.leave("ok");
  assert.equal(typeof guard.enter("p1"), "object", "given back when a call ends");
});

test("guard: the process's share per project is 32 of its 256 by default", () => {
  assert.equal((HOSTED_GUARD_DEFAULTS as Record<string, number>).maxPerProject, 32);
});

test("guard: transport failures open the breaker for every hosted call; a studio's slow or failing code never does", () => {
  let at = 0;
  const guard = createHostedGuard({ maxInFlight: 100, tripAfter: 3, windowMs: 10_000, openMs: 5_000, now: () => at });
  const run = (outcome: Parameters<Exclude<ReturnType<typeof guard.enter>, string>["leave"]>[0]) => {
    const slot = guard.enter();
    assert.ok(typeof slot === "object");
    slot.leave(outcome);
  };
  for (let i = 0; i < 10; i++) run("timeout");
  for (let i = 0; i < 10; i++) run("throttled");
  assert.equal(typeof guard.enter(), "object", "slow code and throttles never open it");
  const answered = createHostedGuard({ maxInFlight: 100, tripAfter: 3, windowMs: 10_000, openMs: 5_000, now: () => at });
  for (let i = 0; i < 10; i++) {
    const slot = answered.enter();
    assert.ok(typeof slot === "object");
    slot.leave("function_error");
  }
  assert.equal(typeof answered.enter(), "object", "a function's own failures are answers: the platform is up");
  run("unreachable");
  run("failed");
  run("unreachable");
  assert.equal(guard.enter(), "open");
  // After a while one call may try; its failure opens it again, its success closes it.
  at += 5_001;
  const probe = guard.enter();
  assert.ok(typeof probe === "object");
  assert.equal(guard.enter(), "open", "one probe at a time");
  probe.leave("unreachable");
  assert.equal(guard.enter(), "open");
  at += 5_001;
  const second = guard.enter();
  assert.ok(typeof second === "object");
  second.leave("ok");
  assert.equal(typeof guard.enter(), "object", "closed again");
});

test("guard: failures that are a minority of the calls do not open it", () => {
  const guard = createHostedGuard({ maxInFlight: 100, tripAfter: 3, windowMs: 10_000, openMs: 5_000, now: () => 0 });
  for (let i = 0; i < 20; i++) {
    const slot = guard.enter();
    assert.ok(typeof slot === "object");
    slot.leave(i % 5 === 0 ? "unreachable" : "ok");
  }
  assert.equal(typeof guard.enter(), "object");
});

test("guard: the failures counted are only those of the window", () => {
  let at = 0;
  const guard = createHostedGuard({ maxInFlight: 100, tripAfter: 3, windowMs: 10_000, openMs: 5_000, now: () => at });
  for (let i = 0; i < 2; i++) {
    const slot = guard.enter();
    assert.ok(typeof slot === "object");
    slot.leave("unreachable");
  }
  at += 10_001;
  const slot = guard.enter();
  assert.ok(typeof slot === "object");
  slot.leave("unreachable");
  assert.equal(typeof guard.enter(), "object");
});

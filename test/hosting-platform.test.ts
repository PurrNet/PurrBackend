import assert from "node:assert/strict";
import { test } from "node:test";
import { createLambdaHostingPlatform } from "../src/hosting/platform.ts";
import { HostingPlatformError } from "../src/ports.ts";

// The hosting platform on AWS: the backend asks the deployer function in the hosting account to build and publish
// it. Its credential may invoke and nothing else, so everything the
// deployer does is behind this one signed call, sent once.

const EXAMPLE = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const KEY = { id: "k1", secret: "s".repeat(43) };

function platformWith(answer: (body: Record<string, unknown>) => Response) {
  const seen: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const doFetch = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    seen.push({ url: String(url), body, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    return answer(body);
  }) as typeof fetch;
  const platform = createLambdaHostingPlatform(
    { region: "us-east-1", credentials: () => EXAMPLE, deployerFunction: "purr-sys-deployer", baseline: 3 },
    doFetch
  );
  return { platform, seen };
}

const json = (value: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status: 200, headers });

test("platform: a publish asks the deployer once, signed for lambda, and reads its version and functions", async () => {
  const { platform, seen } = platformWith(() => json({ ok: true, version: "4", functions: [{ name: "Grant" }], baseline: 3 }));
  const outcome = await platform.publish({
    functionName: "purr-fn-abc",
    files: [{ path: "A.cs", text: "class A {}" }],
    sourceSha256: "f".repeat(64),
    signingKey: KEY,
  });
  assert.deepEqual(outcome, { ok: true, version: "4", functions: [{ name: "Grant" }], baseline: 3 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/purr-sys-deployer/invocations");
  assert.match(seen[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/lambda\/aws4_request/);
  assert.equal(seen[0].headers["x-amz-log-type"], "None");
  assert.deepEqual(seen[0].body, {
    op: "publish",
    functionName: "purr-fn-abc",
    files: [{ path: "A.cs", text: "class A {}" }],
    sourceSha256: "f".repeat(64),
    signingKey: KEY,
  });
});

test("platform: a publish reads the version's Lambda timeout when the deployer says it, and refuses one out of bounds", async () => {
  const publish = (platform: ReturnType<typeof platformWith>["platform"]) =>
    platform.publish({ functionName: "purr-fn-abc", files: [], sourceSha256: "f".repeat(64), signingKey: KEY });
  const said = platformWith(() => json({ ok: true, version: "4", functions: [], baseline: 3, timeoutSeconds: 4 }));
  assert.deepEqual(await publish(said.platform), { ok: true, version: "4", functions: [], baseline: 3, timeoutSeconds: 4 });
  // A deployer of before says nothing: the backend takes the longest (16 s).
  const before = platformWith(() => json({ ok: true, version: "4", functions: [], baseline: 3 }));
  assert.deepEqual(await publish(before.platform), { ok: true, version: "4", functions: [], baseline: 3 });
  for (const timeoutSeconds of [0, 17, 900, 2.5, "4", null]) {
    const { platform } = platformWith(() => json({ ok: true, version: "4", functions: [], baseline: 3, timeoutSeconds }));
    await assert.rejects(publish(platform), (err: unknown) => err instanceof HostingPlatformError, String(timeoutSeconds));
  }
});

test("platform: build problems are an answer, bounded and read field by field", async () => {
  const problems = Array.from({ length: 80 }, (_, i) => ({ file: "A.cs", line: i + 1, code: "CS1002", message: "x".repeat(900), extra: 1 }));
  const { platform } = platformWith(() => json({ ok: false, problems }));
  const outcome = await platform.publish({ functionName: "purr-fn-abc", files: [], sourceSha256: "f".repeat(64), signingKey: KEY });
  assert.equal(outcome.ok, false);
  if (outcome.ok || !("problems" in outcome)) return assert.fail("not build problems");
  assert.equal(outcome.problems.length, 50);
  assert.deepEqual(Object.keys(outcome.problems[0]).sort(), ["code", "file", "line", "message"]);
  assert.equal(outcome.problems[0].message.length, 500);
});

test("platform: a function still being prepared is an answer, not a failure", async () => {
  const { platform } = platformWith(() => json({ ok: false, preparing: true }));
  const outcome = await platform.publish({ functionName: "purr-fn-abc", files: [], sourceSha256: "f".repeat(64), signingKey: KEY });
  assert.deepEqual(outcome, { ok: false, preparing: true });
});

test("platform: anything but the deployer's own answer is the platform's failure, and never retried", async () => {
  const answers: [string, () => Response][] = [
    ["a refusal", () => new Response("{}", { status: 429, headers: { "x-amzn-errortype": "TooManyRequestsException" } })],
    ["the deployer threw", () => json({ errorMessage: "boom" }, { "x-amz-function-error": "Unhandled" })],
    ["not json", () => new Response("<html>", { status: 200 })],
    ["a version that is not a number", () => json({ ok: true, version: "$LATEST", functions: [], baseline: 3 })],
    ["functions that are not a list", () => json({ ok: true, version: "4", functions: {}, baseline: 3 })],
    ["a baseline below ours", () => json({ ok: true, version: "4", functions: [], baseline: 2 })],
    ["no outcome", () => json({ version: "4" })],
  ];
  for (const [name, answer] of answers) {
    const { platform, seen } = platformWith(answer);
    await assert.rejects(
      platform.publish({ functionName: "purr-fn-abc", files: [], sourceSha256: "f".repeat(64), signingKey: KEY }),
      (err: unknown) => err instanceof HostingPlatformError,
      name
    );
    assert.equal(seen.length, 1, `${name}: sent once`);
  }
});

test("platform: a connection that fails is the platform's failure and says nothing of the request", async () => {
  let sent = 0;
  const platform = createLambdaHostingPlatform(
    { region: "us-east-1", credentials: () => EXAMPLE, deployerFunction: "purr-sys-deployer", baseline: 3 },
    (async () => {
      sent++;
      throw new TypeError("fetch failed");
    }) as typeof fetch
  );
  await assert.rejects(
    platform.publish({ functionName: "purr-fn-abc", files: [], sourceSha256: "f".repeat(64), signingKey: KEY }),
    (err: unknown) => err instanceof HostingPlatformError && !err.message.includes(KEY.secret)
  );
  assert.equal(sent, 1);
});

test("platform: names and versions outside their patterns are refused before anything is sent", async () => {
  const { platform, seen } = platformWith(() => json({ ok: true }));
  await assert.rejects(platform.publish({ functionName: "purr-fn-a:1", files: [], sourceSha256: "f".repeat(64), signingKey: KEY }), HostingPlatformError);
  await assert.rejects(platform.deleteVersions("purr-fn-a", ["$LATEST"]), HostingPlatformError);
  await assert.rejects(platform.deleteVersions("purr fn", ["1"]), HostingPlatformError);
  assert.equal(seen.length, 0);
});

test("platform: deleting versions asks the deployer and needs its ok", async () => {
  const { platform, seen } = platformWith(() => json({ ok: true }));
  await platform.deleteVersions("purr-fn-abc", ["1", "2"]);
  assert.deepEqual(seen[0].body, { op: "delete", functionName: "purr-fn-abc", versions: ["1", "2"] });
  const refused = platformWith(() => json({ ok: false }));
  await assert.rejects(refused.platform.deleteVersions("purr-fn-abc", ["1"]), HostingPlatformError);
});

test("platform: the sweep sends the names to keep and reads the deployer's counts", async () => {
  const name = `purr-fn-${"a".repeat(40)}`;
  const { platform, seen } = platformWith(() => json({ ok: true, capped: 1, deleted: 2, restored: 0, heldBack: 0 }));
  // A deployer of before answers no `skipped`: it skipped nothing.
  assert.deepEqual(await platform.sweep!([name]), { capped: 1, deleted: 2, restored: 0, heldBack: 0, skipped: 0 });
  assert.deepEqual(seen[0].body, { op: "sweep", keep: [name] });
  const skipping = platformWith(() => json({ ok: true, capped: 0, deleted: 0, restored: 0, heldBack: 0, skipped: 3 }));
  assert.equal((await skipping.platform.sweep!([name])).skipped, 3);
  for (const answer of [
    { ok: false, refused: "keep" },
    { ok: true },
    { ok: true, capped: -1, deleted: 0, restored: 0, heldBack: 0 },
    { ok: true, capped: 0, deleted: 0, restored: 0, heldBack: 0, skipped: "x" },
  ]) {
    await assert.rejects(platformWith(() => json(answer)).platform.sweep!([name]), HostingPlatformError, JSON.stringify(answer));
  }
  const refused = platformWith(() => json({}));
  await assert.rejects(refused.platform.sweep!(["purr-sys-deployer"]), HostingPlatformError);
  assert.equal(refused.seen.length, 0, "a name not a hosted function's is never sent");
});

test("platform: pruning sends the kept versions of a hosted function, and only those", async () => {
  const name = `purr-fn-${"a".repeat(40)}`;
  const { platform, seen } = platformWith(() => json({ ok: true, deleted: 2 }));
  await platform.prune!(name, ["7", "6"]);
  assert.deepEqual(seen[0].body, { op: "prune", functionName: name, keep: ["7", "6"] });
  const refused = platformWith(() => json({ ok: true, deleted: 0 }));
  for (const [fn, keep] of [["purr-sys-deployer", ["1"]], [name, []], [name, ["$LATEST"]]] as [string, string[]][]) {
    await assert.rejects(refused.platform.prune!(fn, keep), HostingPlatformError, JSON.stringify(keep));
  }
  assert.equal(refused.seen.length, 0);
  await assert.rejects(platformWith(() => json({ ok: false, refused: "keep" })).platform.prune!(name, ["1"]), HostingPlatformError);
});

test("platform: deleting a function sends a hosted function's name alone, and needs the deployer's ok", async () => {
  const name = `purr-fn-${"a".repeat(40)}`;
  const { platform, seen } = platformWith(() => json({ ok: true }));
  await platform.deleteFunction!(name);
  assert.deepEqual(seen[0].body, { op: "deleteFunction", functionName: name });
  const refused = platformWith(() => json({ ok: true }));
  for (const fn of ["purr-sys-deployer", "purr-sys-builder", `${name}:1`, "purr-fn-abc", ""]) {
    await assert.rejects(refused.platform.deleteFunction!(fn), HostingPlatformError, fn);
  }
  assert.equal(refused.seen.length, 0, "a name not a hosted function's is never sent");
  for (const answer of [{ ok: false, refused: "functionName" }, {}]) {
    await assert.rejects(platformWith(() => json(answer)).platform.deleteFunction!(name), HostingPlatformError, JSON.stringify(answer));
  }
});

test("platform: the baseline is ours, and the deployer's names are checked when the platform is made", () => {
  const { platform } = platformWith(() => json({}));
  assert.equal(platform.baseline(), 3);
  for (const deployerFunction of ["", "purr-fn-x", "a:b", "x".repeat(65)]) {
    assert.throws(() => createLambdaHostingPlatform({ region: "us-east-1", credentials: () => EXAMPLE, deployerFunction, baseline: 1 }), deployerFunction);
  }
  assert.throws(() => createLambdaHostingPlatform({ region: "us-east-1", credentials: () => EXAMPLE, deployerFunction: "purr-sys-deployer", baseline: 0 }));
});

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import * as deployerModule from "../deployer/deployer.ts";
import { createDeployer, HOSTED_HANDLER, type FunctionSetup, type LambdaApi } from "../deployer/deployer.ts";

/** How index.ts reads the sweep's tags from ListTags (looked up at call time: a test of it fails, not the file). */
const sweepMarks = (tags: Record<string, string> | undefined) =>
  (deployerModule as unknown as { sweepMarks: (tags: Record<string, string> | undefined) => { sweptAt: string | null; stopped: boolean } }).sweepMarks(tags);

const NAME = `purr-fn-${"a".repeat(40)}`;
const KEY = { id: "fk_1", secret: "s".repeat(43) };

function hostedRuntime(): string {
  const dir = mkdtempSync(join(tmpdir(), "purr-hosted-"));
  writeFileSync(join(dir, `${HOSTED_HANDLER}.dll`), "host");
  writeFileSync(join(dir, "PurrNet.Functions.dll"), "wrapper");
  return dir;
}

function fakeLambda(
  builderAnswer: Record<string, unknown>,
  exists = false,
  options: { state?: string; activeInTime?: boolean } = {}
) {
  const calls: string[] = [];
  // Like Lambda: a function is Pending while its network interface is made (minutes for a new one), and an idle one
  // is Inactive until something wakes it.
  const state = options.state ?? "Active";
  const activeInTime = options.activeInTime ?? true;
  let created: (FunctionSetup & { zip: Buffer }) | null = null;
  let configured: FunctionSetup | null = null;
  let uploaded: Buffer | null = null;
  let tenant = "";
  // Like Lambda: an update gives the function a revision, and finishing the update gives it another (seen live
  // 2026-12-03: PublishVersion with the code update's revision failed with PreconditionFailedException).
  let revision = "rev-0";
  let codeSha256 = "old-sha";
  let changedByHand = false;
  const api: LambdaApi = {
    async invokeBuilder(...args: unknown[]) {
      calls.push("build");
      // Two arguments (name, payload): a third would be a tenant id.
      tenant = args.length > 2 ? String(args[1]) : "";
      return { functionError: false, payload: JSON.stringify(builderAnswer) };
    },
    async getFunction() {
      return exists ? { exists, state } : { exists };
    },
    async waitUntilActive(_name, maxSeconds) {
      calls.push(`active:${maxSeconds}`);
      return activeInTime;
    },
    async waitUntilVersionActive(_name, version, maxSeconds) {
      calls.push(`version:${version}:${maxSeconds}`);
      return true;
    },
    async createFunction(input) {
      calls.push("create");
      created = input;
    },
    async updateConfiguration(input) {
      calls.push("configure");
      configured = input;
    },
    async updateCode(_name, zip) {
      calls.push("code");
      uploaded = zip;
      codeSha256 = "sha";
      revision = "rev-updating";
      return { codeSha256, revisionId: revision };
    },
    async waitUntilReady() {
      calls.push("wait");
      if (revision === "rev-updating") {
        revision = "rev-settled";
        // Someone else's code update landing between ours and the publish.
        if (changedByHand) codeSha256 = "other-sha";
      }
      return { codeSha256, revisionId: revision };
    },
    async publishVersion(_name, sha, revisionId) {
      calls.push(`publish:${sha}:${revisionId}`);
      if (revisionId !== revision) throw new Error("PreconditionFailedException: the revision is not the latest");
      if (sha !== codeSha256) throw new Error("InvalidParameterValueException: the code is not this hash");
      return { version: "3" };
    },
    async deleteVersion(_name, version) {
      calls.push(`delete:${version}`);
    },
    async listHosted() {
      calls.push("list");
      return [];
    },
    async marks() {
      return { sweptAt: null, stopped: false, capped: false };
    },
    async mark() {
      calls.push("mark");
    },
    async cap() {
      calls.push("cap");
    },
    async uncap() {
      calls.push("uncap");
    },
    async unmark() {
      calls.push("unmark");
    },
    async deleteFunction() {
      calls.push("remove");
    },
    async listVersions() {
      calls.push("versions");
      return [];
    },
  };
  return {
    api,
    calls,
    created: () => created,
    configured: () => configured,
    uploaded: () => uploaded,
    tenant: () => tenant,
    changeByHand: () => {
      changedByHand = true;
    },
  };
}

function deployerWith(lambda: LambdaApi) {
  return createDeployer(
    {
      executionRoleArn: "arn:aws:iam::111122223333:role/purr-hosted-exec",
      subnetIds: ["subnet-a", "subnet-b"],
      securityGroupId: "sg-functions",
      proxy: "10.40.0.10:47614",
      builderFunction: "purr-sys-builder",
      baseline: 1,
      hostedRuntimeDir: hostedRuntime(),
    },
    lambda
  );
}

/** The files of a zip the deployer made, read back from its local headers. */
function unzip(archive: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let at = 0;
  while (archive.readUInt32LE(at) === 0x04034b50) {
    const size = archive.readUInt32LE(at + 18);
    const nameLength = archive.readUInt16LE(at + 26);
    const name = archive.subarray(at + 30, at + 30 + nameLength).toString("utf8");
    const start = at + 30 + nameLength;
    files.set(name, inflateRawSync(archive.subarray(start, start + size)));
    at = start + size;
  }
  return files;
}

const publish = { op: "publish", functionName: NAME, files: [{ path: "Grant.cs", text: "class G {}" }], sourceSha256: "f".repeat(64), signingKey: KEY };
const built = { ok: true, assembly: Buffer.from("studio").toString("base64"), functions: [{ name: "Grant" }] };

test("a first deploy builds in the project's own builder environment, creates the function with our settings and publishes what it uploaded", async () => {
  const lambda = fakeLambda(built);
  const answer = await deployerWith(lambda.api).handle(publish);
  assert.deepEqual(answer, { ok: true, version: "3", functions: [{ name: "Grant" }], baseline: 1, timeoutSeconds: 6 });
  assert.equal(lambda.tenant(), "", "no tenant id: tenancy is not offered to the account; the builder exits after each build");
  assert.deepEqual(lambda.calls, ["build", "create", "active:20", "wait", "code", "wait", "publish:sha:rev-settled", "version:3:20"]);
  const created = lambda.created()!;
  assert.equal(created.roleArn, "arn:aws:iam::111122223333:role/purr-hosted-exec");
  assert.deepEqual(created.subnetIds, ["subnet-a", "subnet-b"]);
  assert.deepEqual(created.securityGroupIds, ["sg-functions"]);
  assert.equal(created.memoryMb, 256);
  // The registry's default timeoutMs (5000) and a second.
  assert.equal(created.timeoutSeconds, 6);
  assert.equal(created.runtime, "dotnet10");
});

test("the package holds our host, the studio's assembly and the signing key with the proxy, and nothing else", async () => {
  const lambda = fakeLambda(built, true);
  await deployerWith(lambda.api).handle(publish);
  const files = unzip(lambda.uploaded()!);
  assert.deepEqual([...files.keys()].sort(), [`${HOSTED_HANDLER}.dll`, "Purr.Studio.dll", "PurrNet.Functions.dll", "purr-hosting.json"].sort());
  assert.equal(files.get("Purr.Studio.dll")!.toString(), "studio");
  assert.deepEqual(JSON.parse(files.get("purr-hosting.json")!.toString()), { signingKeys: { fk_1: KEY.secret }, proxy: "10.40.0.10:47614" });
});

test("a later deploy sets our configuration again before the code, so a function changed by hand goes back", async () => {
  const lambda = fakeLambda(built, true);
  await deployerWith(lambda.api).handle(publish);
  assert.deepEqual(lambda.calls, ["build", "configure", "active:20", "wait", "code", "wait", "publish:sha:rev-settled", "version:3:20"]);
  assert.equal(lambda.configured()!.securityGroupIds[0], "sg-functions");
});

// A new function's network interface can take minutes (live 2026-12-04: 3 min 52 s), longer than the editor and the
// website wait on one request. The deploy answers "preparing" instead, and Lambda carries on making it.
test("a first deploy whose function is not ready within 20 s answers preparing, and publishes nothing", async () => {
  const lambda = fakeLambda(built, false, { activeInTime: false });
  const answer = await deployerWith(lambda.api).handle(publish);
  assert.deepEqual(answer, { ok: false, preparing: true });
  assert.deepEqual(lambda.calls, ["build", "create", "active:20"]);
});

test("a deploy while the function is still being prepared answers preparing at once, without building", async () => {
  const lambda = fakeLambda(built, true, { state: "Pending" });
  const answer = await deployerWith(lambda.api).handle(publish);
  assert.deepEqual(answer, { ok: false, preparing: true });
  assert.deepEqual(lambda.calls, [], "nothing built, nothing changed");
});

test("a function left idle (Inactive) is woken by the deploy's configuration, and answers preparing if it is slow", async () => {
  const lambda = fakeLambda(built, true, { state: "Inactive", activeInTime: false });
  const answer = await deployerWith(lambda.api).handle(publish);
  assert.deepEqual(answer, { ok: false, preparing: true });
  assert.deepEqual(lambda.calls, ["build", "configure", "active:20"]);
});

test("the answer waits for the published version to be Active, so the backend's ping finds it ready", async () => {
  const lambda = fakeLambda(built, true);
  await deployerWith(lambda.api).handle(publish);
  assert.equal(lambda.calls.at(-1), "version:3:20");
});

test("the publish names the revision the finished update left, not the one the code update answered", async () => {
  const lambda = fakeLambda(built, true);
  const answer = await deployerWith(lambda.api).handle(publish);
  assert.equal(answer.ok, true);
  assert.ok(lambda.calls.includes("publish:sha:rev-settled"));
});

test("code that changed between our upload and the publish is never published", async () => {
  const lambda = fakeLambda(built, true);
  lambda.changeByHand();
  await assert.rejects(deployerWith(lambda.api).handle(publish));
  assert.ok(!lambda.calls.some((call) => call.startsWith("publish:")), "no publish is tried");
});

// With a fixed 16 s timeout, code that spins past its timeoutMs would run on long after the backend gave up, released
// its places and metered only its wall time. Each version ends where its own longest function must.
test("each version's Lambda timeout is its longest timeoutMs plus a second, rounded up to whole seconds, at most 16 s", async () => {
  const cases: [unknown[], number][] = [
    [[{ name: "Fast", timeoutMs: 100 }], 2],
    [[{ name: "A", timeoutMs: 100 }, { name: "B", timeoutMs: 2500 }], 4],
    [[{ name: "Even", timeoutMs: 3000 }], 4],
    // No timeoutMs: the registry's default, 5000.
    [[{ name: "Grant" }], 6],
    [[{ name: "Longest", timeoutMs: 15_000 }], 16],
    // Not a bound the registry takes: never shorter than the longest a call may last.
    [[{ name: "Odd", timeoutMs: "fast" }, { name: "Big", timeoutMs: 99_999 }], 16],
  ];
  for (const [functions, seconds] of cases) {
    for (const exists of [false, true]) {
      const lambda = fakeLambda({ ...built, functions }, exists);
      const answer = await deployerWith(lambda.api).handle(publish);
      assert.equal(answer.ok, true);
      assert.equal((answer as { timeoutSeconds?: number }).timeoutSeconds, seconds, `${JSON.stringify(functions)}: told to the backend`);
      const set = exists ? lambda.configured()! : lambda.created()!;
      assert.equal(set.timeoutSeconds, seconds, `${JSON.stringify(functions)}: set before the version is published`);
    }
  }
});

test("settings in the request are never used: only project, source and key are read", async () => {
  const lambda = fakeLambda(built);
  await deployerWith(lambda.api).handle({ ...publish, memoryMb: 10240, timeoutSeconds: 900, roleArn: "arn:aws:iam::1:role/admin", subnetIds: ["subnet-evil"], proxy: "1.2.3.4:1" });
  const created = lambda.created()!;
  assert.equal(created.memoryMb, 256);
  assert.equal(created.roleArn, "arn:aws:iam::111122223333:role/purr-hosted-exec");
  assert.deepEqual(created.subnetIds, ["subnet-a", "subnet-b"]);
  const files = unzip(lambda.uploaded()!);
  assert.equal(JSON.parse(files.get("purr-hosting.json")!.toString()).proxy, "10.40.0.10:47614");
});

test("build problems come back bounded, and nothing is created", async () => {
  const problems = Array.from({ length: 70 }, () => ({ file: "G.cs", line: 3, code: "CS1002", message: "m".repeat(800) }));
  const lambda = fakeLambda({ ok: false, problems });
  const answer = await deployerWith(lambda.api).handle(publish);
  assert.equal(answer.ok, false);
  assert.ok("problems" in answer && answer.problems.length === 50 && answer.problems[0].message.length === 500);
  assert.deepEqual(lambda.calls, ["build"]);
});

test("names, files and keys outside their bounds are refused before the builder runs", async () => {
  const cases: [string, Record<string, unknown>][] = [
    ["a name not ours", { ...publish, functionName: "purr-sys-deployer" }],
    ["a name with a qualifier", { ...publish, functionName: `${NAME}:1` }],
    ["no files", { ...publish, files: [] }],
    ["a path that climbs", { ...publish, files: [{ path: "../x.cs", text: "" }] }],
    ["not C#", { ...publish, files: [{ path: "x.csproj", text: "" }] }],
    ["too much source", { ...publish, files: [{ path: "a.cs", text: "x".repeat(1024 * 1024 + 1) }] }],
    ["too many files", { ...publish, files: Array.from({ length: 201 }, (_, i) => ({ path: `f${i}.cs`, text: "" })) }],
    ["a short key", { ...publish, signingKey: { id: "fk_1", secret: "short" } }],
    ["no hash", { ...publish, sourceSha256: "x" }],
    ["an unknown op", { op: "invoke", functionName: NAME }],
  ];
  for (const [name, request] of cases) {
    const lambda = fakeLambda(built);
    const answer = await deployerWith(lambda.api).handle(request);
    assert.equal(answer.ok, false, name);
    assert.deepEqual(lambda.calls, [], `${name}: nothing called`);
  }
});

// The builder answers the assembly in base64 through Lambda, whose synchronous answer holds 6 MB. A 5 MB bound would
// become about 6.7 MB there, so a large build would fail as an unexplained builder error.
test("an assembly over 4 MiB is a build problem that says the bound, and nothing is created", async () => {
  const big = { ok: true, assembly: Buffer.alloc(4 * 1024 * 1024 + 1, 1).toString("base64"), functions: [{ name: "Grant" }] };
  const lambda = fakeLambda(big);
  const answer = await deployerWith(lambda.api).handle(publish);
  assert.equal(answer.ok, false);
  assert.ok("problems" in answer, JSON.stringify(answer).slice(0, 200));
  assert.equal(answer.problems[0].code, "too_large_output");
  assert.match(answer.problems[0].message, /4194304/);
  assert.deepEqual(lambda.calls, ["build"]);
  // 4 MiB exactly still goes out.
  const fits = fakeLambda({ ...big, assembly: Buffer.alloc(4 * 1024 * 1024, 1).toString("base64") });
  assert.equal((await deployerWith(fits.api).handle(publish)).ok, true);
});

test("source whose build request would not fit Lambda's 6 MB payload is refused before the build, saying so", async () => {
  // 1 MB of characters JSON writes as six bytes each: within the source bound, about 6 MB as a request.
  const text = "\u0001".repeat(1024 * 1024);
  const lambda = fakeLambda(built);
  const answer = await deployerWith(lambda.api).handle({ ...publish, files: [{ path: "A.cs", text }] });
  assert.equal(answer.ok, false);
  assert.ok("problems" in answer, JSON.stringify(answer).slice(0, 200));
  assert.equal(answer.problems[0].code, "too_large_request");
  assert.match(answer.problems[0].message, /6 MB/);
  assert.deepEqual(lambda.calls, [], "the builder is never asked");
});

test("a builder that failed or answered nonsense fails the deploy, and nothing is created", async () => {
  for (const answer of [{ ok: true, assembly: "", functions: [] }, { ok: true, functions: [] }, { nonsense: 1 }]) {
    const lambda = fakeLambda(answer);
    await assert.rejects(deployerWith(lambda.api).handle(publish));
    assert.deepEqual(lambda.calls, ["build"]);
  }
});

// The daily sweep: a function no registry names is capped to 0 first and deleted a day later, so
// a failed teardown heals and a mistake is noticed (calls fail) before anything is gone.

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const fn = (letter: string) => `purr-fn-${letter.repeat(40)}`;

interface SweptFunction {
  lastModified: string;
  sweptAt: string | null;
  /** Stopped by the operator's kill switch (its `purr:stopped` tag). */
  stopped?: boolean;
  /** Its tags could not be read (no permission, a throttled call). */
  unreadable?: boolean;
  /** Reserved concurrency 0. Unset: capped when marked or stopped, as a finished sweep or kill switch leaves it. */
  capped?: boolean;
}

function sweepLambda(functions: Record<string, SweptFunction>) {
  const calls: string[] = [];
  const marksOf = (functionName: string) => {
    const f = functions[functionName];
    if (f?.unreadable) throw new Error("AccessDeniedException: lambda:ListTags");
    const sweptAt = f?.sweptAt ?? null;
    const stopped = f?.stopped === true;
    return { sweptAt, stopped, capped: f?.capped ?? (sweptAt !== null || stopped) };
  };
  const api = {
    ...fakeLambda(built).api,
    async listHosted() {
      return Object.entries(functions).map(([functionName, f]) => ({ functionName, lastModified: f.lastModified }));
    },
    async marks(functionName: string) {
      return marksOf(functionName);
    },
    async mark(functionName: string, at: string) {
      calls.push(`mark:${functionName.slice(8, 9)}`);
      functions[functionName].sweptAt = at;
    },
    async cap(functionName: string) {
      calls.push(`cap:${functionName.slice(8, 9)}`);
      functions[functionName].capped = true;
    },
    async uncap(functionName: string) {
      calls.push(`uncap:${functionName.slice(8, 9)}`);
      functions[functionName].capped = false;
    },
    async unmark(functionName: string) {
      calls.push(`unmark:${functionName.slice(8, 9)}`);
      functions[functionName].sweptAt = null;
    },
    async deleteFunction(functionName: string) {
      calls.push(`remove:${functionName.slice(8, 9)}`);
      delete functions[functionName];
    },
  } as unknown as LambdaApi;
  return { api, calls };
}

function sweeper(lambda: LambdaApi) {
  return createDeployer(
    {
      executionRoleArn: "arn:aws:iam::111122223333:role/purr-hosted-exec",
      subnetIds: ["subnet-a"],
      securityGroupId: "sg-functions",
      proxy: "10.40.0.10:47614",
      builderFunction: "purr-sys-builder",
      baseline: 1,
      hostedRuntimeDir: hostedRuntime(),
    },
    lambda,
    () => NOW
  );
}

test("the sweep caps a function no registry names to 0 and marks when, and deletes nothing that day", async () => {
  const lambda = sweepLambda({ [fn("a")]: { lastModified: hoursAgo(48), sweptAt: null }, [fn("b")]: { lastModified: hoursAgo(48), sweptAt: null } });
  const answer = await sweeper(lambda.api).handle({ op: "sweep", keep: [fn("b")] });
  assert.deepEqual(answer, { ok: true, capped: 1, deleted: 0, restored: 0, heldBack: 0, skipped: 0 });
  // The mark first: it says why the function takes no calls, even when the cap's own call is the one that fails.
  assert.deepEqual(lambda.calls, ["mark:a", "cap:a"]);
});

test("the sweep deletes a function a day after it capped it, and not before", async () => {
  const lambda = sweepLambda({
    [fn("a")]: { lastModified: hoursAgo(72), sweptAt: hoursAgo(25) },
    [fn("c")]: { lastModified: hoursAgo(72), sweptAt: hoursAgo(23) },
  });
  const answer = await sweeper(lambda.api).handle({ op: "sweep", keep: [] });
  assert.deepEqual(answer, { ok: true, capped: 0, deleted: 1, restored: 0, heldBack: 0, skipped: 0 });
  assert.deepEqual(lambda.calls, ["remove:a"]);
});

test("a function named again after the sweep capped it is given back its calls", async () => {
  const lambda = sweepLambda({ [fn("a")]: { lastModified: hoursAgo(72), sweptAt: hoursAgo(25) } });
  const answer = await sweeper(lambda.api).handle({ op: "sweep", keep: [fn("a")] });
  assert.deepEqual(answer, { ok: true, capped: 0, deleted: 0, restored: 1, heldBack: 0, skipped: 0 });
  // The cap off first, the mark last: a give-back stopped in between is still marked, and the next sweep finishes it.
  assert.deepEqual(lambda.calls, ["uncap:a", "unmark:a"]);
});

test("a function named again whose cap never landed after its mark is given back by taking the mark off alone", async () => {
  const lambda = sweepLambda({ [fn("a")]: { lastModified: hoursAgo(72), sweptAt: hoursAgo(25), capped: false } });
  const answer = await sweeper(lambda.api).handle({ op: "sweep", keep: [fn("a")] });
  assert.deepEqual(answer, { ok: true, capped: 0, deleted: 0, restored: 1, heldBack: 0, skipped: 0 });
  assert.deepEqual(lambda.calls, ["unmark:a"]);
});

test("the sweep never touches a function changed in the last hour: a first deploy is saved after it is published", async () => {
  const lambda = sweepLambda({ [fn("a")]: { lastModified: hoursAgo(0.5), sweptAt: null } });
  const answer = await sweeper(lambda.api).handle({ op: "sweep", keep: [] });
  assert.deepEqual(answer, { ok: true, capped: 0, deleted: 0, restored: 0, heldBack: 0, skipped: 0 });
  assert.deepEqual(lambda.calls, []);
});

test("one sweep caps five functions at most: a keep list that lost its rows stops games one by one, not all at once", async () => {
  const functions: Record<string, SweptFunction> = {};
  for (const letter of "abcdef01") functions[fn(letter)] = { lastModified: hoursAgo(48), sweptAt: null };
  const lambda = sweepLambda(functions);
  const answer = await sweeper(lambda.api).handle({ op: "sweep", keep: [] });
  assert.deepEqual(answer, { ok: true, capped: 5, deleted: 0, restored: 0, heldBack: 3, skipped: 0 });
  assert.equal(lambda.calls.filter((call) => call.startsWith("cap:")).length, 5);
});

test("a function the operator stopped by hand (capped, never marked) is neither given back nor deleted while it is named", async () => {
  // The kill switch caps without the sweep's mark: only the sweep's own mark is ever undone.
  const lambda = sweepLambda({ [fn("a")]: { lastModified: hoursAgo(48), sweptAt: null } });
  await sweeper(lambda.api).handle({ op: "sweep", keep: [fn("a")] });
  assert.deepEqual(lambda.calls, []);
});

// Without lambda:ListTags, GetFunction answers no tags and every capped function would look unmarked. Tags that cannot
// be read skip the function for this run: never "unmarked", never "marked".
test("a function whose tags cannot be read is skipped this run, and the rest of the sweep goes on", async () => {
  const lambda = sweepLambda({
    [fn("a")]: { lastModified: hoursAgo(72), sweptAt: hoursAgo(25), unreadable: true },
    [fn("b")]: { lastModified: hoursAgo(72), sweptAt: null, unreadable: true },
    [fn("c")]: { lastModified: hoursAgo(72), sweptAt: null },
  });
  const answer = (await sweeper(lambda.api).handle({ op: "sweep", keep: [fn("b")] })) as Record<string, unknown>;
  assert.deepEqual([answer.ok, answer.capped, answer.deleted, answer.restored, answer.skipped], [true, 1, 0, 0, 2]);
  assert.deepEqual(lambda.calls, ["mark:c", "cap:c"]);
});

test("the sweep's tags are read with ListTags, and an answer without them is unreadable, never unmarked", () => {
  assert.deepEqual(sweepMarks({ "purr:hosted": "1" }), { sweptAt: null, stopped: false });
  assert.deepEqual(sweepMarks({ "purr:swept": "2026-12-04T00:00:00.000Z", "purr:stopped": "2026-12-04T01:00:00.000Z" }), {
    sweptAt: "2026-12-04T00:00:00.000Z",
    stopped: true,
  });
  assert.throws(() => sweepMarks(undefined), /tags/);
});

test("a function the operator stopped keeps its cap when the sweep gives back one it had capped: only the mark comes off", async () => {
  const lambda = sweepLambda({ [fn("a")]: { lastModified: hoursAgo(72), sweptAt: hoursAgo(25), stopped: true } });
  const answer = (await sweeper(lambda.api).handle({ op: "sweep", keep: [fn("a")] })) as Record<string, unknown>;
  assert.equal(answer.restored, 1);
  assert.deepEqual(lambda.calls, ["unmark:a"]);
});

// The mark goes on before the cap: with the cap first, a tag call that failed would leave a function capped with no
// mark. Named again, it would never be given back (only the sweep's own mark is undone), and nothing would say why it
// was stopped. Lambda's state is modelled here, a function's tags and reserved concurrency, so a call can fail in between.
interface LambdaFunctionState {
  lastModified: string;
  tags: Record<string, string>;
  /** Reserved concurrency: 0 is capped, null is none reserved. */
  reserved: number | null;
}

function lambdaModel(functions: Record<string, LambdaFunctionState>, faults: { tag?: boolean; cap?: boolean } = {}) {
  const tag = (functionName: string, at: string) => {
    if (faults.tag) throw new Error("ThrottlingException: TagResource");
    functions[functionName].tags["purr:swept"] = at;
  };
  const cap = (functionName: string) => {
    if (faults.cap) throw new Error("ThrottlingException: PutFunctionConcurrency");
    functions[functionName].reserved = 0;
  };
  const uncap = (functionName: string) => {
    functions[functionName].reserved = null;
  };
  const untag = (functionName: string) => {
    delete functions[functionName].tags["purr:swept"];
  };
  const api = {
    ...fakeLambda(built).api,
    async listHosted() {
      return Object.entries(functions).map(([functionName, f]) => ({ functionName, lastModified: f.lastModified }));
    },
    async marks(functionName: string) {
      return { ...sweepMarks(functions[functionName].tags), capped: functions[functionName].reserved === 0 };
    },
    async mark(functionName: string, at: string) {
      tag(functionName, at);
    },
    async cap(functionName: string) {
      cap(functionName);
    },
    async uncap(functionName: string) {
      uncap(functionName);
    },
    async unmark(functionName: string) {
      untag(functionName);
    },
    async deleteFunction(functionName: string) {
      delete functions[functionName];
    },
  } as unknown as LambdaApi;
  return { api };
}

test("a sweep whose tag call fails never leaves a function capped without its mark: named again, it takes calls", async () => {
  const functions: Record<string, LambdaFunctionState> = {
    [fn("a")]: { lastModified: hoursAgo(48), tags: { "purr:hosted": "1" }, reserved: null },
  };
  await assert.rejects(sweeper(lambdaModel(functions, { tag: true }).api).handle({ op: "sweep", keep: [] }));
  // The studio's registry names it again (or the keep list that missed it is whole again).
  await sweeper(lambdaModel(functions).api).handle({ op: "sweep", keep: [fn("a")] });
  assert.deepEqual(functions[fn("a")], { lastModified: hoursAgo(48), tags: { "purr:hosted": "1" }, reserved: null });
});

test("a marked function whose cap never landed is capped again and its day starts then: never deleted while it took calls", async () => {
  // Marked a day ago, and the cap after the mark failed (or a give-back lifted the cap and failed to take the mark off,
  // and the registry dropped it again): still named by no registry, the cap goes on now and the deletion waits a day.
  const functions: Record<string, LambdaFunctionState> = {
    [fn("a")]: { lastModified: hoursAgo(72), tags: { "purr:hosted": "1", "purr:swept": hoursAgo(25) }, reserved: null },
  };
  const answer = (await sweeper(lambdaModel(functions).api).handle({ op: "sweep", keep: [] })) as Record<string, unknown>;
  assert.ok(functions[fn("a")], "deleted a function that was never stopped from taking calls");
  assert.deepEqual(functions[fn("a")].reserved, 0);
  assert.equal(functions[fn("a")].tags["purr:swept"], new Date(NOW).toISOString());
  assert.deepEqual([answer.capped, answer.deleted], [1, 0]);
});

// A version whose deletion failed would stay in Lambda for good, so each deploy prunes: every version
// below the newest kept one that the backend no longer keeps. A newer one is another deploy's, still in flight.
test("pruning deletes the versions below the newest kept one that are not kept, and nothing newer", async () => {
  const lambda = fakeLambda(built);
  const api = { ...lambda.api, listVersions: async () => ["$LATEST", "1", "2", "4", "5", "7", "9", "10"] } as LambdaApi;
  const answer = await deployerWith(api).handle({ op: "prune", functionName: NAME, keep: ["9", "7", "5"] });
  assert.deepEqual(answer, { ok: true, deleted: 3 });
  assert.deepEqual(lambda.calls, ["delete:1", "delete:2", "delete:4"]);
  for (const keep of [[], ["$LATEST"], ["x"], Array.from({ length: 11 }, (_, i) => String(i + 1))]) {
    assert.equal((await deployerWith(api).handle({ op: "prune", functionName: NAME, keep })).ok, false, JSON.stringify(keep));
  }
  assert.equal((await deployerWith(api).handle({ op: "prune", functionName: "purr-sys-builder", keep: ["1"] })).ok, false);
});

test("a keep list that is not hosted function names is refused, and nothing is listed or changed", async () => {
  for (const keep of [undefined, "x", [fn("a"), "purr-sys-deployer"], [`${fn("a")}:1`], Array.from({ length: 100_001 }, () => fn("a"))]) {
    const lambda = sweepLambda({ [fn("b")]: { lastModified: hoursAgo(48), sweptAt: null } });
    const answer = await sweeper(lambda.api).handle({ op: "sweep", keep });
    assert.deepEqual(answer, { ok: false, refused: "keep" });
    assert.deepEqual(lambda.calls, []);
  }
});

test("deleting takes numbered versions of a hosted function only", async () => {
  const lambda = fakeLambda(built);
  const deployer = deployerWith(lambda.api);
  assert.deepEqual(await deployer.handle({ op: "delete", functionName: NAME, versions: ["1", "2"] }), { ok: true });
  assert.deepEqual(lambda.calls, ["delete:1", "delete:2"]);
  for (const versions of [["$LATEST"], ["live"], [], Array.from({ length: 11 }, (_, i) => String(i + 1))]) {
    assert.equal((await deployer.handle({ op: "delete", functionName: NAME, versions })).ok, false, JSON.stringify(versions));
  }
  assert.equal((await deployer.handle({ op: "delete", functionName: "purr-sys-builder", versions: ["1"] })).ok, false);
  assert.equal(lambda.calls.length, 2);
});

// A purged project's teardown asks for its scopes' functions to go at once, rather than waiting for the sweep's cap and
// the day after it. The name is a hosted function's and nothing else: never the deployer, the builder or a version.
test("deleting a function takes a hosted function's name only, caps it, then deletes it with every version and alias", async () => {
  const lambda = fakeLambda(built, true);
  const deployer = deployerWith(lambda.api);
  assert.deepEqual(await deployer.handle({ op: "deleteFunction", functionName: NAME }), { ok: true });
  // Marked and capped first: a deletion that fails leaves a function that takes no calls, and the sweep's
  // mark, put on before the cap so a failed cap is still the sweep's to finish.
  assert.deepEqual(lambda.calls, ["mark", "cap", "remove"]);
  // One already gone is done, and nothing is asked of it.
  const gone = fakeLambda(built, false);
  assert.deepEqual(await deployerWith(gone.api).handle({ op: "deleteFunction", functionName: NAME }), { ok: true });
  assert.deepEqual(gone.calls, []);
  for (const functionName of [undefined, "", "purr-sys-deployer", "purr-sys-builder", `${NAME}:1`, `${NAME}:live`, `purr-fn-${"A".repeat(40)}`, `arn:aws:lambda:us-east-1:1:function:${NAME}`]) {
    assert.deepEqual(await deployer.handle({ op: "deleteFunction", functionName }), { ok: false, refused: "functionName" }, String(functionName));
  }
  assert.deepEqual(await deployer.handle({ op: "deleteFunction", functionName: NAME, versions: ["1"] }), { ok: false, refused: "request" });
  assert.equal(lambda.calls.length, 3);
});

test("a new hosted function is created with no environment, so it never needs KMS to start", () => {
  // Created with `Environment: { Variables: {} }`, Lambda keeps an empty environment encrypted with its KMS key and
  // decrypts it as the execution role at every start; the account's SCP denies that role kms:Decrypt, so every call
  // to every version failed (KMSAccessDeniedException) and the first deploy of a scope never passed its check.
  // An update with the empty environment clears it to none: that is how a function created earlier is repaired, and
  // it stays.
  const setup: FunctionSetup = {
    functionName: NAME,
    roleArn: "arn:aws:iam::111122223333:role/purr-hosted-exec",
    subnetIds: ["subnet-1"],
    securityGroupIds: ["sg-1"],
    runtime: "dotnet10",
    handler: HOSTED_HANDLER,
    architecture: "arm64",
    memoryMb: 256,
    timeoutSeconds: 16,
  };
  assert.equal("Environment" in deployerModule.createFunctionRequest(setup), false);
  assert.deepEqual(deployerModule.updateConfigurationRequest(setup).Environment, { Variables: {} });
});

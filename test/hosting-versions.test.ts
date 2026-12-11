import assert from "node:assert/strict";
import { test } from "node:test";
import { validateFunctions } from "../src/functions/registry.ts";
import {
  deployHosted,
  endWatch,
  HOSTED_VERSIONS_KEPT,
  HOSTED_WATCH_MS,
  hostedFunctionName,
  markBroken,
  previousOf,
  readHostedVersions,
  rollbackHosted,
  withRollbackFloor,
  type HostedVersions,
} from "../src/hosting/versions.ts";

// The versions a hosted scope keeps, and how a deploy or a rollback turns them into the registry.
// Pure: the app saves the result in one
// compare-and-set of the settings row.

const OWNER = "project:p1:scope:production";
const KEY_ID = "fk_AAAAAAAAAAAAAAAA";
const AT = "2026-12-03T12:00:00.000Z";
const SHA = "a".repeat(64);
const build = (version: string, functions: unknown[] = [{ name: "claim" }], baseline = 1) => ({ version, functions, sourceSha256: SHA, baseline });

test("a scope's function is named from a hash of its owner: within Lambda's rules, and never shared", () => {
  const name = hostedFunctionName(OWNER);
  assert.match(name, /^purr-fn-[0-9a-f]{40}$/);
  assert.ok(name.length <= 64);
  assert.equal(hostedFunctionName(OWNER), name, "the same owner, the same name");
  // Scopes may hold periods and be long; a lossy conversion would give two scopes one function.
  const long = "a".repeat(60);
  const names = new Set(
    ["project:p1:scope:production", "project:p1:scope:pro.duction", "project:p1:scope:pro_duction", `project:p1:scope:${long}x`, `project:p1:scope:${long}y`, "project:p2:scope:production"].map(hostedFunctionName)
  );
  assert.equal(names.size, 6);
});

test("the first deploy keeps its version and points the registry at it, with its own functions", () => {
  const done = deployHosted(null, OWNER, build("1", [{ name: "openChest" }, { name: "claim", callers: "any" }]), AT, KEY_ID);
  assert.ok(done.ok, JSON.stringify(done));
  assert.deepEqual(done.registry.endpoint, { kind: "hosted", functionName: hostedFunctionName(OWNER), version: "1", signingKeyId: KEY_ID });
  assert.deepEqual(done.registry.functions.map((f) => [f.name, f.callers]), [["claim", "any"], ["openChest", "players"]]);
  assert.deepEqual(done.versions.versions.map((v) => v.version), ["1"]);
  assert.deepEqual(done.dropped, []);
  // What is saved reads back, and the registry validates as the backend's own.
  assert.deepEqual(readHostedVersions(JSON.stringify(done.versions), OWNER), done.versions);
  assert.ok(validateFunctions(done.registry, { hosted: { ownerId: OWNER } }).ok);
});

test("a version keeps its platform timeout: the registry says it, a rollback keeps it, and one no longer than a function's own is refused", () => {
  const first = deployHosted(null, OWNER, { ...build("1", [{ name: "claim", timeoutMs: 1000 }]), timeoutSeconds: 2 }, AT, KEY_ID);
  assert.ok(first.ok, JSON.stringify(first));
  assert.equal((first.registry.endpoint as { timeoutSeconds?: number }).timeoutSeconds, 2);
  assert.equal(first.versions.versions[0].timeoutSeconds, 2);
  assert.deepEqual(readHostedVersions(JSON.stringify(first.versions), OWNER), first.versions, "reads back");
  assert.ok(validateFunctions(first.registry, { hosted: { ownerId: OWNER } }).ok);
  // A version from before says none: the backend takes the longest when it calls it.
  const second = deployHosted(first.versions, OWNER, build("2"), AT, KEY_ID);
  assert.ok(second.ok);
  assert.equal("timeoutSeconds" in second.registry.endpoint, false);
  const back = rollbackHosted(second.versions, OWNER, "1", 1, KEY_ID);
  assert.ok(back.ok);
  assert.equal((back.registry.endpoint as { timeoutSeconds?: number }).timeoutSeconds, 2, "a rollback calls the version with its own");
  // The platform would end honest calls before the backend gives up on them, or the value is not one.
  for (const timeoutSeconds of [1, 0, 17, 1.5]) {
    const done = deployHosted(null, OWNER, { ...build("3", [{ name: "claim", timeoutMs: 1000 }]), timeoutSeconds }, AT, KEY_ID);
    assert.equal(done.ok, false, String(timeoutSeconds));
  }
  const stored = JSON.parse(JSON.stringify(first.versions));
  stored.versions[0].timeoutSeconds = 99;
  assert.throws(() => readHostedVersions(JSON.stringify(stored), OWNER), "a stored timeout out of bounds does not read");
});

test("a deploy keeps the newest versions only, and says which went so they can be deleted", () => {
  let versions: HostedVersions | null = null;
  const dropped: string[] = [];
  for (let v = 1; v <= HOSTED_VERSIONS_KEPT + 2; v++) {
    const done = deployHosted(versions, OWNER, build(String(v)), AT, KEY_ID);
    assert.ok(done.ok);
    versions = done.versions;
    dropped.push(...done.dropped);
  }
  assert.deepEqual(versions!.versions.map((v) => v.version), ["7", "6", "5", "4", "3"]);
  assert.deepEqual(dropped, ["1", "2"]);
});

test("a deploy's version must be newer than every kept one: a number is never used twice", () => {
  const first = deployHosted(null, OWNER, build("5"), AT, KEY_ID);
  assert.ok(first.ok);
  for (const version of ["5", "4", "1"]) {
    const done = deployHosted(first.versions, OWNER, build(version), AT, KEY_ID);
    assert.deepEqual(done, { ok: false, problem: "version_not_newer" });
  }
});

test("a deploy whose functions are not valid is refused, naming the problem", () => {
  const done = deployHosted(null, OWNER, build("1", [{ name: "_ping" }]), AT, KEY_ID);
  assert.ok(!done.ok && done.problem === "invalid_functions");
});

test("a rollback points the registry at a kept version with that version's own functions and callers", () => {
  const v1 = deployHosted(null, OWNER, build("1", [{ name: "grant", callers: "servers" }]), AT, KEY_ID);
  assert.ok(v1.ok);
  const v2 = deployHosted(v1.versions, OWNER, build("2", [{ name: "grant", callers: "players" }]), AT, KEY_ID);
  assert.ok(v2.ok);
  const back = rollbackHosted(v2.versions, OWNER, "1", 1, KEY_ID);
  assert.ok(back.ok);
  assert.deepEqual(back.registry.endpoint, { kind: "hosted", functionName: hostedFunctionName(OWNER), version: "1", signingKeyId: KEY_ID });
  // Never version 1's code with version 2's callers: the registry describes the code it calls.
  assert.deepEqual(back.registry.functions.map((f) => f.callers), ["servers"]);
});

test("a rollback to a version not kept, or below the runtime baseline, is refused", () => {
  const v1 = deployHosted(null, OWNER, build("1", [{ name: "a" }], 1), AT, KEY_ID);
  assert.ok(v1.ok);
  const v2 = deployHosted(v1.versions, OWNER, build("2", [{ name: "a" }], 2), AT, KEY_ID);
  assert.ok(v2.ok);
  assert.deepEqual(rollbackHosted(v2.versions, OWNER, "9", 1, KEY_ID), { ok: false, problem: "version_not_kept" });
  assert.deepEqual(rollbackHosted(v2.versions, OWNER, "1", 2, KEY_ID), { ok: false, problem: "below_baseline" });
  assert.ok(rollbackHosted(v2.versions, OWNER, "2", 2, KEY_ID).ok);
  // Another scope's kept versions never make this scope's registry.
  assert.deepEqual(rollbackHosted(v2.versions, "project:p2:scope:production", "2", 1, KEY_ID), { ok: false, problem: "invalid_functions" });
});

test("kept versions that are another owner's, malformed or too many do not read", () => {
  const done = deployHosted(null, OWNER, build("1"), AT, KEY_ID);
  assert.ok(done.ok);
  const text = JSON.stringify(done.versions);
  assert.throws(() => readHostedVersions(text, "project:p2:scope:production"));
  assert.throws(() => readHostedVersions("{", OWNER));
  assert.throws(() => readHostedVersions(JSON.stringify({ ...done.versions, extra: 1 }), OWNER));
  const many = { ...done.versions, versions: Array.from({ length: HOSTED_VERSIONS_KEPT + 1 }, (_, i) => ({ ...done.versions.versions[0], version: String(10 - i) })) };
  assert.throws(() => readHostedVersions(JSON.stringify(many), OWNER));
  const unordered = { ...done.versions, versions: [{ ...done.versions.versions[0], version: "1" }, { ...done.versions.versions[0], version: "2" }] };
  assert.throws(() => readHostedVersions(JSON.stringify(unordered), OWNER));
});

// The 10 minutes after a deploy, in which the backend's own check may put the version before it back.
test("a deploy watches its new version for 10 minutes, and only that one", () => {
  const v1 = deployHosted(null, OWNER, build("1"), AT, KEY_ID);
  assert.ok(v1.ok);
  assert.equal(HOSTED_WATCH_MS, 10 * 60_000);
  assert.equal(v1.versions.versions[0].watchUntil, "2026-12-03T12:10:00.000Z");
  const v2 = deployHosted(v1.versions, OWNER, build("2"), "2026-12-03T12:05:00.000Z", KEY_ID);
  assert.ok(v2.ok);
  assert.deepEqual(v2.versions.versions.map((v) => [v.version, v.watchUntil]), [["2", "2026-12-03T12:15:00.000Z"], ["1", undefined]]);
  assert.deepEqual(readHostedVersions(JSON.stringify(v2.versions), OWNER), v2.versions);
  // A rollback by hand ends the watch: a version made live by a rollback is never rolled back by the backend.
  assert.deepEqual(endWatch(v2.versions).versions.map((v) => v.watchUntil), [undefined, undefined]);
});

test("a version found broken after its deploy is marked and its watch ends; the one to go back to is the newest older one not found broken", () => {
  let versions: HostedVersions | null = null;
  for (const v of ["1", "2", "3"]) {
    const done = deployHosted(versions, OWNER, build(v), AT, KEY_ID);
    assert.ok(done.ok);
    versions = done.versions;
  }
  assert.equal(previousOf(versions!, "3")?.version, "2");
  assert.equal(previousOf(versions!, "1"), null);
  const marked = markBroken(versions!, "2", { at: AT, reason: "rolled_back", rolledBackTo: "1" });
  assert.deepEqual(marked.versions.find((v) => v.version === "2")?.brokenAfterDeploy, { at: AT, reason: "rolled_back", rolledBackTo: "1" });
  assert.ok(marked.versions.every((v) => v.watchUntil === undefined));
  assert.equal(previousOf(marked, "3")?.version, "1", "a version found broken is never gone back to");
  assert.deepEqual(readHostedVersions(JSON.stringify(marked), OWNER), marked);
  // A mark that is not one of ours does not read.
  const bad = (mark: unknown) => JSON.stringify({ ...marked, versions: marked.versions.map((v) => (v.version === "2" ? { ...v, brokenAfterDeploy: mark } : v)) });
  assert.throws(() => readHostedVersions(bad({ at: AT, reason: "players_complained", rolledBackTo: null }), OWNER));
  assert.throws(() => readHostedVersions(bad({ at: AT, reason: "rolled_back", rolledBackTo: "x" }), OWNER));
  assert.throws(() => readHostedVersions(bad({ at: AT, reason: "rolled_back", rolledBackTo: null, extra: 1 }), OWNER));
  assert.throws(() => readHostedVersions(JSON.stringify({ ...marked, versions: [{ ...marked.versions[0], watchUntil: "soon" }, ...marked.versions.slice(1)] }), OWNER));
});

// A studio's "never roll back past this", a floor below which neither a rollback by hand nor the check's goes.
test("the rollback floor keeps rollbacks at or above it, and stays through deploys, marks and the end of a watch", () => {
  let versions: HostedVersions | null = null;
  for (const v of ["1", "2", "3"]) {
    const done = deployHosted(versions, OWNER, build(v), AT, KEY_ID);
    assert.ok(done.ok);
    versions = done.versions;
  }
  const floored = withRollbackFloor(versions!, "2");
  assert.equal(floored.rollbackFloor, "2");
  assert.deepEqual(rollbackHosted(floored, OWNER, "1", 1, KEY_ID), { ok: false, problem: "below_rollback_floor" });
  assert.ok(rollbackHosted(floored, OWNER, "2", 1, KEY_ID).ok);
  assert.ok(rollbackHosted(floored, OWNER, "3", 1, KEY_ID).ok);
  // It stays with the versions: a deploy, a mark, a watch's end, and a read of what was saved.
  const next = deployHosted(floored, OWNER, build("4"), AT, KEY_ID);
  assert.ok(next.ok);
  assert.equal(next.versions.rollbackFloor, "2");
  assert.equal(endWatch(next.versions).rollbackFloor, "2");
  assert.equal(markBroken(next.versions, "4", { at: AT, reason: "previous_below_floor", rolledBackTo: null }).rollbackFloor, "2");
  assert.deepEqual(readHostedVersions(JSON.stringify(next.versions), OWNER), next.versions);
  // Cleared, it is gone; one that is not a version does not read.
  assert.equal(withRollbackFloor(floored, null).rollbackFloor, undefined);
  assert.ok(rollbackHosted(withRollbackFloor(floored, null), OWNER, "1", 1, KEY_ID).ok);
  assert.throws(() => readHostedVersions(JSON.stringify({ ...floored, rollbackFloor: "x" }), OWNER));
  assert.throws(() => readHostedVersions(JSON.stringify({ ...floored, rollbackFloor: 2 }), OWNER));
});

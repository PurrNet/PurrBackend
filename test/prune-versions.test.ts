import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { objectKey } from "../src/app.ts";
import { PLAYER_ENTITY } from "../src/ports.ts";
import {
  formatPruneReport,
  parsePruneArguments,
  pruneOrphanVersions,
  type IndexedObject,
  type PruneDeps,
} from "../src/prune-versions.ts";
import { createS3ObjectStorage, type ObjectVersion } from "../src/s3/storage.ts";

// The one-off pass over a versioned bucket: every version of a key the
// index no longer points at goes, nothing else does. These run on fakes; `test/production.test.ts` runs it against
// the local PostgreSQL and S3 containers, over objects the app itself wrote.

const NOW = new Date("2026-12-04T12:00:00.000Z");
const OLD = "2026-11-01T00:00:00.000Z";
const YOUNG = "2026-12-01T00:00:00.000Z";
const OWNER = "project:p1:scope:production";
const PROJECT = { projectId: "p1", scope: "production" };
const ALICE = "system-uuid:alice";
const ALICE_HASH = createHash("sha256").update(ALICE).digest("hex").slice(0, 32);

const fileRow = (name: string, objectId: string, updatedAt = OLD): IndexedObject => ({
  ownerId: OWNER,
  playerId: ALICE,
  entityId: PLAYER_ENTITY,
  name,
  objectId,
  updatedAt,
});
const queuedRow = (name: string, objectId: string): IndexedObject => ({ ...fileRow(name, objectId), updatedAt: null });
const keyOf = (name: string, objectId: string) => objectKey(PROJECT, ALICE, name, objectId);

function version(key: string, versionId: string, lastModified: string, size = 10, deleteMarker = false): ObjectVersion {
  return { key, versionId, lastModified, size: deleteMarker ? 0 : size, deleteMarker };
}

/** The bucket as `fake` lists it, in pages of `perPage`, and what was deleted from it. */
function fakeDeps(versions: ObjectVersion[], index: IndexedObject[], perPage = 2) {
  const deleted: string[] = [];
  const deps: PruneDeps = {
    async *listVersions(prefix) {
      assert.equal(prefix, "players/");
      for (let i = 0; i < versions.length; i += perPage) yield versions.slice(i, i + perPage);
    },
    readIndex: async () => index,
    async deleteVersion(key, versionId) {
      deleted.push(`${key}#${versionId}`);
    },
    now: () => NOW,
  };
  return { deps, deleted };
}

// A bucket with one of each: a file in use (with old versions of its own), an upload's object still queued, an
// orphan whose versions are all old, an orphan with one young version, and a key outside the players' layout.
const inUse = keyOf("save", "obj1");
const queued = keyOf("save", "obj0");
const orphanOld = keyOf("save", "gone1");
const orphanYoung = keyOf("slot2", "gone2");
const outside = "probe/abc";
const otherScope = objectKey({ projectId: "p2", scope: "editor" }, ALICE, "x", "gone3");
const bucket = [
  version(outside, "o1", OLD),
  version(otherScope, "s1", OLD, 7),
  version(inUse, "a1", OLD),
  version(inUse, "a2", OLD),
  version(orphanOld, "g1", OLD, 100),
  version(orphanOld, "g2", OLD, 200),
  version(orphanOld, "g3", OLD, 0, true),
  version(queued, "q1", OLD),
  version(orphanYoung, "y1", OLD, 5),
  version(orphanYoung, "y2", YOUNG, 0, true),
];
const index = [fileRow("save", "obj1"), queuedRow("save", "obj0")];

test("prune: a dry run deletes nothing and reports counts and bytes per project and scope, never a player", async () => {
  const { deps, deleted } = fakeDeps(bucket, index);
  const report = await pruneOrphanVersions(deps, { remove: false, olderThanDays: 7 });
  assert.deepEqual(deleted, []);
  assert.equal(report.deleted, null);
  assert.equal(report.refusal, null);
  const p1 = report.prefixes.find((p) => p.prefix === "players/p1/production/");
  assert.deepEqual(p1?.inUse, { keys: 2, versions: 3, bytes: 30 });
  assert.deepEqual(p1?.orphaned, { keys: 2, versions: 5, bytes: 305 });
  assert.deepEqual(p1?.due, { keys: 1, versions: 3, bytes: 300 });
  const p2 = report.prefixes.find((p) => p.prefix === "players/p2/editor/");
  assert.deepEqual(p2?.due, { keys: 1, versions: 1, bytes: 7 });
  assert.deepEqual(report.outside, { keys: 1, versions: 1, bytes: 10 });

  const text = formatPruneReport(report);
  assert.match(text, /players\/p1\/production\//);
  assert.match(text, /dry run/i);
  assert.doesNotMatch(text, new RegExp(ALICE_HASH), "no player's hash");
  assert.doesNotMatch(text, /alice/, "no player id");
  assert.doesNotMatch(text, /gone1|obj1/, "no object key");
});

test("prune: --delete removes every version of a key nothing points at once its newest is older than the safety age, and nothing else", async () => {
  const { deps, deleted } = fakeDeps(bucket, index);
  const report = await pruneOrphanVersions(deps, { remove: true, olderThanDays: 7 });
  assert.equal(report.refusal, null);
  assert.deepEqual(deleted.sort(), [`${orphanOld}#g1`, `${orphanOld}#g2`, `${orphanOld}#g3`, `${otherScope}#s1`].sort());
  assert.deepEqual(report.deleted, { keys: 2, versions: 4, bytes: 307 });

  // A longer safety age reaches nothing a younger version holds back.
  const longer = fakeDeps(bucket, index);
  await pruneOrphanVersions(longer.deps, { remove: true, olderThanDays: 60 });
  assert.deepEqual(longer.deleted, []);
});

test("prune: a listing that fails on any page stops it before anything is deleted", async () => {
  const { deps, deleted } = fakeDeps(bucket, index);
  deps.listVersions = async function* () {
    yield bucket.slice(0, 5);
    throw new Error("storage listing failed (500)");
  };
  await assert.rejects(pruneOrphanVersions(deps, { remove: true, olderThanDays: 7 }), /storage listing failed \(500\)/);
  assert.deepEqual(deleted, []);
});

test("prune: an index that cannot be read stops it before anything is deleted", async () => {
  const { deps, deleted } = fakeDeps(bucket, index);
  deps.readIndex = async () => {
    throw new Error("connection terminated");
  };
  await assert.rejects(pruneOrphanVersions(deps, { remove: true, olderThanDays: 7 }), /connection terminated/);
  assert.deepEqual(deleted, []);
});

test("prune: an index row whose owner is not a project scope stops it, since its object's key cannot be known", async () => {
  const { deps, deleted } = fakeDeps(bucket, [...index, { ...fileRow("save", "obj9"), ownerId: "imports:p1:scope:production" }]);
  await assert.rejects(pruneOrphanVersions(deps, { remove: true, olderThanDays: 7 }), /not a project scope/);
  assert.deepEqual(deleted, []);
});

test("prune: a file the index points at that the bucket does not hold refuses --delete (the key layout may not match)", async () => {
  // Written well before the listing began, so its bytes were in the bucket then: missing means the keys computed here
  // are not the app's, and every key would look orphaned.
  const { deps, deleted } = fakeDeps(bucket, [...index, fileRow("lost", "obj7")]);
  const report = await pruneOrphanVersions(deps, { remove: true, olderThanDays: 7 });
  assert.match(report.refusal ?? "", /1 file/);
  assert.equal(report.missing, 1);
  assert.equal(report.deleted, null);
  assert.deepEqual(deleted, []);

  // One written while the listing ran may not be listed yet: that is no sign of anything.
  const fresh = fakeDeps(bucket, [...index, fileRow("new", "obj8", NOW.toISOString())]);
  const freshReport = await pruneOrphanVersions(fresh.deps, { remove: true, olderThanDays: 7 });
  assert.equal(freshReport.refusal, null);
  assert.equal(freshReport.missing, 0);
});

test("prune: a delete that fails stops it, and the error names no key", async () => {
  const { deps, deleted } = fakeDeps(bucket, index);
  deps.deleteVersion = async (key, versionId) => {
    deleted.push(`${key}#${versionId}`);
    throw new Error(`storage delete failed (403)`);
  };
  await assert.rejects(pruneOrphanVersions(deps, { remove: true, olderThanDays: 7 }), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /storage delete failed \(403\)/);
    assert.doesNotMatch(err.message, /players\//);
    return true;
  });
  assert.ok(deleted.length < 4, "nothing more is tried after a failure");
});

test("prune arguments: a dry run and 7 days by default; anything else unknown or out of range is refused", () => {
  assert.deepEqual(parsePruneArguments([]), { remove: false, olderThanDays: 7 });
  assert.deepEqual(parsePruneArguments(["--delete"]), { remove: true, olderThanDays: 7 });
  assert.deepEqual(parsePruneArguments(["--older-than-days", "30", "--delete"]), { remove: true, olderThanDays: 30 });
  for (const bad of [["--older-than-days"], ["--older-than-days", "0"], ["--older-than-days", "-3"], ["--older-than-days", "1.5"], ["--older-than-days", "x"], ["--delte"], ["delete"]]) {
    assert.throws(() => parsePruneArguments(bad), Error, bad.join(" "));
  }
});

test("s3: listing versions walks every page under the prefix, reads sizes, times and markers, and a failed page names no key", async () => {
  const key = (n: number) => `players/p1/production/${ALICE_HASH}/save~o${n}`;
  const entry = (k: string, id: string, kind = "Version") =>
    `<${kind}><Key>${k}</Key><VersionId>${id}</VersionId><IsLatest>false</IsLatest><LastModified>${OLD}</LastModified>` +
    (kind === "Version" ? "<Size>12</Size>" : "") +
    `</${kind}>`;
  let failSecond = false;
  const seen: Array<string | null> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(init?.method ?? "GET", "GET");
    assert.equal(url.searchParams.get("prefix"), "players/");
    seen.push(url.searchParams.get("key-marker"));
    if (!url.searchParams.has("key-marker")) {
      return new Response(
        `<ListVersionsResult><IsTruncated>true</IsTruncated><NextKeyMarker>${key(1)}</NextKeyMarker>` +
          `<NextVersionIdMarker>v2</NextVersionIdMarker>${entry(key(1), "v1")}${entry(key(1), "v2", "DeleteMarker")}</ListVersionsResult>`
      );
    }
    assert.equal(url.searchParams.get("version-id-marker"), "v2");
    if (failSecond) return new Response(`<Error><Code>InternalError</Code><Message>${key(2)}</Message></Error>`, { status: 500 });
    return new Response(`<ListVersionsResult><IsTruncated>false</IsTruncated>${entry(key(2), "v3")}</ListVersionsResult>`);
  }) as typeof fetch;
  const store = createS3ObjectStorage(
    { endpoint: "https://s3.example.test", region: "us-east-1", bucket: "b", accessKeyId: "AK", secretAccessKey: "SK" },
    fakeFetch
  );
  const pages: ObjectVersion[][] = [];
  for await (const page of store.listVersions("players/")) pages.push(page);
  assert.deepEqual(seen, [null, key(1)]);
  assert.deepEqual(pages, [
    [
      { key: key(1), versionId: "v1", lastModified: OLD, size: 12, deleteMarker: false },
      { key: key(1), versionId: "v2", lastModified: OLD, size: 0, deleteMarker: true },
    ],
    [{ key: key(2), versionId: "v3", lastModified: OLD, size: 12, deleteMarker: false }],
  ]);

  failSecond = true;
  await assert.rejects(
    (async () => {
      for await (const _ of store.listVersions("players/")) void _;
    })(),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /storage listing failed \(500\)/);
      assert.doesNotMatch(err.message, /players\/|InternalError/);
      return true;
    }
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import type {
  BanStore,
  ConfigLog,
  DeletionFence,
  EntityStore,
  FileDownloadStore,
  FileEntry,
  FriendLimits,
  FriendStore,
  FriendWrite,
  InstanceUpdate,
  InventoryChange,
  InventoryGrant,
  InventoryOperation,
  InventoryStack,
  InventoryStore,
  ObjectStorage,
  PaymentOrder,
  PaymentSettingsStore,
  FunctionSettingsStore,
  HostedRuntime,
  HostingNotice,
  HostingNoticeStore,
  HostingLiveAlertStore,
  OpenCallStore,
  ProjectPurge,
  FunctionLogEntry,
  FunctionLogStore,
  DeliveryClaim,
  EventStore,
  ScheduleStore,
  PlayerDataStore,
  PlayerFileIndex,
  PolicyStore,
  PrivacyLog,
  RateLimiter,
  SeasonClaim,
  StatsStore,
  StatWrite,
  TicketStore,
  TradeLine,
  TradeOffer,
  TradeOfferResult,
  TradeRules,
  WriteFence,
} from "../src/ports.ts";
import type { EgressLedger } from "../src/ports.ts";
import {
  DeletionFencedError,
  EntityGoneError,
  FencedError,
  HostedRuntimeError,
  MAX_INSTANCES_PER_HOLDER,
  MAX_RULE_RUNS,
  MAX_SCHEDULE_RUNS,
  MAX_SETTLED_OFFERS_KEPT,
  PRIVACY_PRUNE_BATCH,
  ProjectDataLimitError,
  SERVER_CALLS_SUBJECT,
  SEASON_CLAIM_DAYS,
  TRADE_KEEP_DAYS,
} from "../src/ports.ts";
import { MAX_INSTANCES_PER_REQUEST, MAX_ITEM_DURATION } from "../src/items.ts";

/** Stores that share one database with their privacy log, as a deployment wires them (`WriteFence.subject`). */
export interface FencedStores {
  data: PlayerDataStore;
  files: PlayerFileIndex;
  stats: StatsStore;
  tickets: TicketStore;
  friends: FriendStore;
  functionLogs: FunctionLogStore;
  privacy: PrivacyLog;
}

/** One hosted call's log entry, for the contracts. */
const logEntry = (callId: string, at = "2026-11-18T12:00:00.000Z", lines = ["granted 5"]): FunctionLogEntry => ({
  callId: `call_${callId}`,
  function: "claim",
  at,
  outcome: "ok",
  lines,
});

/**
 * Every write a player's request makes checks, in its own atomic step, that no deletion of the player id began
 * after the write was decided: past one, nothing is written and `FencedError` is thrown. So a late write never
 * lands, and is never seen, not even for a moment.
 */
export function deletionFenceContract(name: string, create: () => Promise<FencedStores> | FencedStores): void {
  const DEFS = '{"version":1}';
  const subject = "subject-hash";
  const deletion = { action: "account_deleted" as const, actor: "player" as const, subject, at: "2026-11-18T12:00:00.000Z", retained: {} };
  const entry = (name: string) => ({ name, size: 1, contentType: "application/octet-stream", etag: "e".repeat(64), updatedAt: "2026-11-18T12:00:00.000Z" });
  /** Every kind of fenced write, under `fence`. */
  const writes = (s: FencedStores, fence: WriteFence, tag: string) => [
    () => s.data.set(OWNER, "p", `k${tag}`, "1", { maxKeys: 10, ...fence }),
    () => s.data.apply(OWNER, "p", [{ op: "set", key: `b${tag}`, value: "1" }], { maxKeys: 10, ...fence }),
    () => s.files.put(OWNER, "p", { ...entry(`f${tag}`), ...fence }, { maxFiles: 10, maxTotalBytes: 100 }),
    () => s.stats.apply(OWNER, "p", [{ name: `s${tag}`, period: "all", keep: ["all"], aggregation: "sum", value: 1 }], { at: "2026-11-18T12:00:00.000Z", definitions: DEFS, ...fence }),
    () => s.tickets.issue(OWNER, "p", `h${tag}`.padEnd(64, "0"), { expiresAt: "2026-11-18T13:00:00.000Z", now: "2026-11-18T12:00:00.000Z", max: 10, ...fence }),
    () => s.stats.setDisplayName(OWNER, "p", `Name ${tag}`, `tag${tag}`, fence),
    () => s.functionLogs.append(OWNER, "p", logEntry(`c${tag}`), { max: 10, ...fence }),
  ];

  test(`${name}: a write decided before a deletion began is refused in its own step, and writes nothing`, async () => {
    const s = await create();
    await s.stats.setDefinitions(OWNER, DEFS, []);
    for (const write of writes(s, { generation: "", writeId: "w0", subject }, "0")) await write();
    const before = { data: (await s.data.list(OWNER, "p")).length, files: (await s.files.list(OWNER, "p")).length, stats: (await s.stats.list(OWNER, "p")).length };
    const record = await s.privacy.append(OWNER, deletion);
    for (const [i, write] of writes(s, { generation: "", writeId: "late", subject }, "1").entries()) {
      await assert.rejects(write(), FencedError, `write ${i}`);
    }
    assert.deepEqual(
      { data: (await s.data.list(OWNER, "p")).length, files: (await s.files.list(OWNER, "p")).length, stats: (await s.stats.list(OWNER, "p")).length },
      before,
      "nothing of the refused writes is stored"
    );
    assert.equal(await s.stats.getDisplayName(OWNER, "p"), "Name 0");
    assert.equal(await s.tickets.redeem(OWNER, "p", "h1".padEnd(64, "0"), "2026-11-18T12:00:00.000Z"), false, "no ticket was issued");
    assert.deepEqual((await s.functionLogs.list(OWNER, "p", 10)).map((e) => e.callId), ["call_c0"], "no log was kept");
    // Decided under the deletion that is now the newest: written.
    for (const write of writes(s, { generation: record.id, writeId: "next", subject }, "2")) await write();
    assert.equal(await s.stats.getDisplayName(OWNER, "p"), "Name 2");
  });

  test(`${name}: a friend write is fenced by both players: either one's deletion refuses it, and nothing is written`, async () => {
    const s = await create();
    const limits = { maxFriends: 10, maxIncoming: 10, maxFollowing: 10, maxBlocked: 10 };
    const at = "2026-11-18T12:00:00.000Z";
    const friendWrite = (player: string, other: string, change: FriendWrite, mine: WriteFence, theirs: WriteFence) =>
      s.friends.write(OWNER, player, other, change, { at, limits, ...mine, other: theirs });
    const other = "other-subject-hash";
    await friendWrite("p", "q", "request", { generation: "", writeId: "w0", subject }, { generation: "", subject: other });
    const theirDeletion = await s.privacy.append(OWNER, { ...deletion, subject: other });
    for (const change of ["request", "accept", "block"] as const) {
      await assert.rejects(friendWrite("p", "r", change, { generation: "", subject }, { generation: "", subject: other }), FencedError, `${change}: the other's deletion`);
      await assert.rejects(friendWrite("r", "p", change, { generation: "", subject: other }, { generation: "", subject }), FencedError, `${change}: the player's own deletion`);
    }
    assert.deepEqual((await s.friends.list(OWNER, "p")).map((e) => `${e.playerId}:${e.state}`), ["q:outgoing"], "nothing of the refused writes is stored");
    assert.deepEqual(await s.friends.list(OWNER, "r"), []);
    const ownDeletion = await s.privacy.append(OWNER, deletion);
    // Decided under both players' newest deletions: written.
    const ok = await friendWrite("r", "p", "request", { generation: theirDeletion.id, subject: other }, { generation: ownDeletion.id, subject });
    assert.equal(ok.ok, true);
  });

  test(`${name}: a friend remove is fenced by both players too: a late unblock or cancel removes nothing`, async () => {
    const s = await create();
    const limits = { maxFriends: 10, maxIncoming: 10, maxFollowing: 10, maxBlocked: 10 };
    const at = "2026-11-18T12:00:00.000Z";
    const other = "other-subject-hash";
    await s.friends.write(OWNER, "p", "q", "request", { at, limits, generation: "", subject, other: { generation: "", subject: other } });
    await s.friends.write(OWNER, "p", "x", "block", { at, limits, generation: "", subject, other: {} });
    const own = await s.privacy.append(OWNER, deletion);
    await assert.rejects(s.friends.remove(OWNER, "p", "x", "unblock", { generation: "", subject, other: {} }), FencedError, "the player's own deletion");
    await s.privacy.append(OWNER, { ...deletion, subject: other });
    await assert.rejects(
      s.friends.remove(OWNER, "p", "q", "remove", { generation: own.id, subject, other: { generation: "", subject: other } }),
      FencedError,
      "the other's deletion"
    );
    assert.deepEqual((await s.friends.list(OWNER, "p")).map((e) => `${e.playerId}:${e.state}`), ["q:outgoing", "x:blocked"], "nothing was removed");
  });

  test(`${name}: a delete decided before a deletion began is refused in its own step, and never removes another generation's row`, async () => {
    const s = await create();
    await s.data.set(OWNER, "p", "k", "old", { maxKeys: 10, generation: "", writeId: "w0", subject });
    await s.files.put(OWNER, "p", { ...entry("f"), generation: "", writeId: "w0", subject }, { maxFiles: 10, maxTotalBytes: 100 });
    const record = await s.privacy.append(OWNER, deletion);
    // The deleted account's late delete: refused before it touches anything.
    await assert.rejects(s.data.delete(OWNER, "p", "k", undefined, undefined, { generation: "", subject }), FencedError, "data");
    await assert.rejects(s.files.delete(OWNER, "p", "f", undefined, undefined, { generation: "", subject }), FencedError, "files");
    assert.equal((await s.data.get(OWNER, "p", "k"))?.value, "old", "the value was not removed");
    assert.ok(await s.files.get(OWNER, "p", "f"), "the file entry was not removed");
    // The id's new account writes the same names; a delete of the old generation (no shared log to ask) leaves them.
    const next = { generation: record.id, writeId: "next", subject };
    await s.data.set(OWNER, "p", "k", "new", { maxKeys: 10, ...next });
    await s.files.put(OWNER, "p", { ...entry("f"), ...next }, { maxFiles: 10, maxTotalBytes: 100 });
    await assert.rejects(s.data.delete(OWNER, "p", "k", undefined, undefined, { generation: "" }), FencedError, "data, newer row");
    await assert.rejects(s.files.delete(OWNER, "p", "f", undefined, undefined, { generation: "" }), FencedError, "files, newer row");
    assert.equal((await s.data.get(OWNER, "p", "k"))?.value, "new");
    assert.ok(await s.files.get(OWNER, "p", "f"));
    // Decided under the newest deletion: removed.
    assert.equal(await s.data.delete(OWNER, "p", "k", undefined, undefined, next), true);
    assert.equal(await s.files.delete(OWNER, "p", "f", undefined, undefined, next), true);
    assert.equal(await s.data.get(OWNER, "p", "k"), null);
    assert.equal(await s.files.get(OWNER, "p", "f"), null);
  });

  test(`${name}: a batch's delete never removes another generation's row, exactly as a single delete`, async () => {
    const s = await create();
    await s.data.set(OWNER, "p", "old", "1", { maxKeys: 10, generation: "", writeId: "w0" });
    const record = await s.privacy.append(OWNER, deletion);
    const next = { generation: record.id, writeId: "next" };
    // The id's new account: the deleted account's row is not its to remove (no shared log to ask).
    assert.deepEqual(await s.data.apply(OWNER, "p", [{ op: "delete", key: "old" }], { maxKeys: 10, ...next }), {
      ok: true,
      results: [{ op: "delete", key: "old", deleted: false }],
    });
    assert.equal((await s.data.get(OWNER, "p", "old"))?.value, "1", "an older generation's row stays");
    // The deleted account's late batch: a newer generation's row means it is late, and nothing of it happens.
    await s.data.set(OWNER, "p", "new", "2", { maxKeys: 10, ...next });
    await assert.rejects(
      s.data.apply(OWNER, "p", [{ op: "set", key: "other", value: "3" }, { op: "delete", key: "new" }], { maxKeys: 10, generation: "" }),
      FencedError
    );
    assert.equal((await s.data.get(OWNER, "p", "new"))?.value, "2", "a newer generation's row stays");
    assert.equal(await s.data.get(OWNER, "p", "other"), null, "the refused batch wrote nothing");
    // Its own generation's row: removed.
    assert.deepEqual(await s.data.apply(OWNER, "p", [{ op: "delete", key: "new" }], { maxKeys: 10, ...next }), {
      ok: true,
      results: [{ op: "delete", key: "new", deleted: true }],
    });
  });

  test(`${name}: setting visibility with ifWriteId changes only the row that write left, never one written since`, async () => {
    const s = await create();
    await s.data.set(OWNER, "p", "k", "new", { maxKeys: 10, generation: "7", writeId: "since", visibility: "public" });
    await s.files.put(OWNER, "p", { ...entry("f"), generation: "7", writeId: "since", visibility: "public" }, { maxFiles: 10, maxTotalBytes: 100 });
    assert.equal(await s.data.setVisibility(OWNER, "p", "k", "owner", undefined, "late"), false);
    assert.equal(await s.files.setVisibility(OWNER, "p", "f", "owner", undefined, "late"), false);
    assert.equal((await s.data.get(OWNER, "p", "k"))?.visibility, "public", "the new account's value keeps its visibility");
    assert.equal((await s.files.get(OWNER, "p", "f"))?.visibility, "public", "the new account's file keeps its visibility");
    assert.equal(await s.data.setVisibility(OWNER, "p", "k", "owner", undefined, "since"), true);
    assert.equal(await s.files.setVisibility(OWNER, "p", "f", "owner", undefined, "since"), true);
    assert.equal((await s.data.get(OWNER, "p", "k"))?.visibility, "owner");
    assert.equal((await s.files.get(OWNER, "p", "f"))?.visibility, "owner");
  });

  test(`${name}: another player's deletion, or another owner's, fences nothing`, async () => {
    const s = await create();
    await s.stats.setDefinitions(OWNER, DEFS, []);
    await s.privacy.append(OWNER, { ...deletion, subject: "another-subject" });
    await s.privacy.append("project:p2:scope:production", deletion);
    for (const write of writes(s, { generation: "", writeId: "w", subject }, "0")) await write();
    // A write without a subject (no player's account) is never fenced.
    await s.privacy.append(OWNER, deletion);
    await s.data.set(OWNER, "p", "publisher", "1", { maxKeys: 10 });
  });
}

/** Stores an account deletion erases, sharing one database with their privacy log, as a deployment wires them. */
export interface ErasingStores extends FencedStores {
  entities: EntityStore;
  inventory: InventoryStore;
  events: EventStore;
}

/**
 * Every erasing step of an account deletion checks, in its own atomic step, that its deletion still holds the player
 * id (`DeletionFence`): its record is the subject's newest `account_deleted` record and has no finish. A step that
 * started on a confirmed lease and stalled past it removes nothing once a newer deletion holds the id, or once the
 * deletion lapsed and was closed, so it never erases what the id's next account wrote.
 */
export function deletionOwnershipContract(name: string, create: () => Promise<ErasingStores> | ErasingStores): void {
  const subject = "erased-subject-hash";
  const at = "2026-12-10T12:00:00.000Z";
  const deletion = { action: "account_deleted" as const, actor: "player" as const, subject, at, retained: {} };
  /** Every erasing step `erase` in app.ts runs, under `fence`. */
  const steps = (s: ErasingStores, fence: DeletionFence): [string, () => Promise<unknown>][] => [
    ["tickets.deleteAll", () => s.tickets.deleteAll(OWNER, "p", fence)],
    ["events.deletePlayer", () => s.events.deletePlayer(OWNER, "p", fence)],
    ["functionLogs.deleteAll", () => s.functionLogs.deleteAll(OWNER, "p", fence)],
    ["stats.deleteAll", () => s.stats.deleteAll(OWNER, "p", fence)],
    ["inventory.deleteAll", () => s.inventory.deleteAll(OWNER, "p", fence)],
    ["friends.deleteAll", () => s.friends.deleteAll(OWNER, "p", { subject, maxKept: 10, deletion: fence })],
    ["entities.deleteAll", () => s.entities.deleteAll(OWNER, "p", fence)],
    // A retained value or file is turned owner-only instead of removed (`eraseContents`): a step too.
    ["data.setVisibility", () => s.data.setVisibility(OWNER, "p", "k", "owner", undefined, undefined, fence)],
    ["files.setVisibility", () => s.files.setVisibility(OWNER, "p", "f", "owner", undefined, undefined, fence)],
    ["data.delete", () => s.data.delete(OWNER, "p", "k", undefined, undefined, undefined, fence)],
    ["data.delete (fenced)", () => s.data.delete(OWNER, "p", "k", undefined, undefined, {}, fence)],
    ["files.delete", () => s.files.delete(OWNER, "p", "f", undefined, undefined, undefined, fence)],
    ["files.pendingObjects", () => s.files.pendingObjects({ ownerId: OWNER, playerId: "p", limit: 10, deletion: fence })],
    ["files.deleteAll", () => s.files.deleteAll(OWNER, "p", fence)],
    ["data.deleteAll", () => s.data.deleteAll(OWNER, "p", fence)],
    // The import ledger's rows are under another owner id; the fence names the project scope's log.
    ["data.deleteAll (another owner's rows)", () => s.data.deleteAll(`imports:${OWNER}`, "index", fence)],
  ];
  const seed = async (s: ErasingStores) => {
    await s.data.set(OWNER, "p", "k", "1", { maxKeys: 10 });
    await s.data.set(`imports:${OWNER}`, "index", "k", "1", { maxKeys: 10 });
    await s.files.put(OWNER, "p", { name: "f", size: 1, contentType: "application/octet-stream", etag: "e".repeat(64), updatedAt: at }, { maxFiles: 10, maxTotalBytes: 100 });
    await s.files.queueObject(OWNER, "p", { entityId: "", name: "f", objectId: "o1" }, "2999-01-01T00:00:00.000Z");
    await s.tickets.issue(OWNER, "p", "h".padEnd(64, "0"), { expiresAt: "2026-12-10T13:00:00.000Z", now: at, max: 10 });
    await s.functionLogs.append(OWNER, "p", logEntry("c0", at), { max: 10 });
    await s.events.enqueue(OWNER, "p", [{ rule: "a", event: "{}" }], { at, max: 5, generation: "" });
  };
  const held = async (s: ErasingStores) => ({
    data: (await s.data.list(OWNER, "p")).length,
    ledger: (await s.data.list(`imports:${OWNER}`, "index")).length,
    files: (await s.files.list(OWNER, "p")).length,
    logs: (await s.functionLogs.list(OWNER, "p", 10)).length,
    events: (await s.events.waiting(OWNER, "p")).length,
  });

  test(`${name}: an erasing step of a deletion a newer one replaced removes nothing, in its own step`, async () => {
    const s = await create();
    await seed(s);
    const first = await s.privacy.append(OWNER, deletion);
    await s.privacy.append(OWNER, deletion);
    for (const [step, run] of steps(s, { ownerId: OWNER, subject, deletionId: first.id })) {
      await assert.rejects(run(), DeletionFencedError, step);
    }
    assert.deepEqual(await held(s), { data: 1, ledger: 1, files: 1, logs: 1, events: 1 }, "nothing was removed");
    assert.equal(await s.tickets.redeem(OWNER, "p", "h".padEnd(64, "0"), at), true, "the ticket is still there");
  });

  test(`${name}: an erasing step of a finished deletion removes nothing, and one of the holding deletion removes everything`, async () => {
    const s = await create();
    await seed(s);
    const closed = await s.privacy.append(OWNER, deletion);
    await s.privacy.finish(OWNER, closed.id, at);
    for (const [step, run] of steps(s, { ownerId: OWNER, subject, deletionId: closed.id })) {
      await assert.rejects(run(), DeletionFencedError, `${step}: finished`);
    }
    // Not the subject's record, not this owner's log, not an id at all: never the deletion's.
    const holding = await s.privacy.append(OWNER, deletion);
    for (const fence of [
      { ownerId: OWNER, subject: "another-subject", deletionId: holding.id },
      { ownerId: "project:p2:scope:production", subject, deletionId: holding.id },
      { ownerId: OWNER, subject, deletionId: "1 OR 1=1" },
    ]) {
      await assert.rejects(s.data.deleteAll(OWNER, "p", fence), DeletionFencedError, JSON.stringify(fence));
    }
    assert.deepEqual(await held(s), { data: 1, ledger: 1, files: 1, logs: 1, events: 1 }, "nothing was removed");
    const fence = { ownerId: OWNER, subject, deletionId: holding.id };
    for (const [step, run] of steps(s, fence)) await assert.doesNotReject(run(), step);
    assert.deepEqual(await held(s), { data: 0, ledger: 0, files: 0, logs: 0, events: 0 }, "everything was removed");
    assert.equal(await s.tickets.redeem(OWNER, "p", "h".padEnd(64, "0"), at), false, "the ticket went");
  });
}

// What every implementation of a port must do. A new implementation
// (Postgres, S3, ...) gets a test file that calls these with its own factory;
// passing them is what makes it interchangeable with the local one.

const OWNER = "project:p1:scope:production";

export function playerDataStoreContract(name: string, create: () => Promise<PlayerDataStore> | PlayerDataStore): void {
  test(`${name}: versions start at 1 and grow by one per write`, async () => {
    const store = await create();
    const first = await store.set(OWNER, "a", "k", '{"x":1}', { maxKeys: 10 });
    assert.ok(first.ok);
    assert.equal(first.entry.version, 1);
    const second = await store.set(OWNER, "a", "k", '{"x":2}', { maxKeys: 10 });
    assert.ok(second.ok);
    assert.equal(second.entry.version, 2);
    assert.deepEqual(await store.get(OWNER, "a", "k"), second.entry);
  });

  test(`${name}: ifVersion refuses a stale write and reports what is stored`, async () => {
    const store = await create();
    assert.deepEqual(await store.set(OWNER, "a", "k", "1", { ifVersion: 3, maxKeys: 10 }), {
      ok: false,
      reason: "version_conflict",
      version: 0,
    });
    assert.ok((await store.set(OWNER, "a", "k", "1", { ifVersion: 0, maxKeys: 10 })).ok);
    assert.deepEqual(await store.set(OWNER, "a", "k", "2", { ifVersion: 0, maxKeys: 10 }), {
      ok: false,
      reason: "version_conflict",
      version: 1,
    });
    assert.ok((await store.set(OWNER, "a", "k", "2", { ifVersion: 1, maxKeys: 10 })).ok);
    assert.equal((await store.get(OWNER, "a", "k"))?.value, "2");
  });

  test(`${name}: a new key past maxKeys is refused, an existing one still updates`, async () => {
    const store = await create();
    assert.ok((await store.set(OWNER, "a", "k1", "1", { maxKeys: 2 })).ok);
    assert.ok((await store.set(OWNER, "a", "k2", "1", { maxKeys: 2 })).ok);
    assert.deepEqual(await store.set(OWNER, "a", "k3", "1", { maxKeys: 2 }), { ok: false, reason: "key_limit" });
    assert.ok((await store.set(OWNER, "a", "k1", "2", { maxKeys: 2 })).ok);
  });

  test(`${name}: players and owners never see each other's entries`, async () => {
    const store = await create();
    await store.set(OWNER, "a", "k", '"a"', { maxKeys: 10 });
    await store.set(OWNER, "b", "k", '"b"', { maxKeys: 10 });
    await store.set("project:p1:scope:editor", "a", "k", '"editor"', { maxKeys: 10 });
    assert.equal((await store.get(OWNER, "a", "k"))?.value, '"a"');
    assert.equal((await store.get(OWNER, "b", "k"))?.value, '"b"');
    assert.deepEqual((await store.list(OWNER, "a")).map((e) => e.value), ['"a"']);
    await store.deleteAll(OWNER, "a");
    assert.equal(await store.get(OWNER, "a", "k"), null);
    assert.equal((await store.get(OWNER, "b", "k"))?.value, '"b"');
    assert.equal((await store.get("project:p1:scope:editor", "a", "k"))?.value, '"editor"');
  });

  test(`${name}: list is ordered by key, delete reports whether a row went`, async () => {
    const store = await create();
    for (const key of ["b", "a", "c"]) await store.set(OWNER, "a", key, "1", { maxKeys: 10 });
    assert.deepEqual((await store.list(OWNER, "a")).map((e) => e.key), ["a", "b", "c"]);
    assert.equal(await store.delete(OWNER, "a", "b"), true);
    assert.equal(await store.delete(OWNER, "a", "b"), false);
    // A key written again after a delete starts over.
    const again = await store.set(OWNER, "a", "b", "1", { ifVersion: 0, maxKeys: 10 });
    assert.ok(again.ok);
    assert.equal(again.entry.version, 1);
  });

  test(`${name}: apply writes and deletes several keys as one change, in the order asked`, async () => {
    const store = await create();
    await store.set(OWNER, "a", "gold", "100", { maxKeys: 10 });
    await store.set(OWNER, "a", "ticket", "1", { maxKeys: 10 });
    const applied = await store.apply(
      OWNER,
      "a",
      [
        { op: "set", key: "gold", value: "90", ifVersion: 1 },
        { op: "set", key: "sword", value: '{"damage":4}', ifVersion: 0 },
        { op: "delete", key: "ticket", ifVersion: 1 },
        { op: "delete", key: "never-there" },
      ],
      { maxKeys: 10 }
    );
    assert.ok(applied.ok);
    assert.deepEqual(
      applied.results.map((r) => (r.op === "set" ? [r.op, r.entry.key, r.entry.value, r.entry.version] : [r.op, r.key, r.deleted])),
      [
        ["set", "gold", "90", 2],
        ["set", "sword", '{"damage":4}', 1],
        ["delete", "ticket", true],
        ["delete", "never-there", false],
      ]
    );
    assert.deepEqual((await store.list(OWNER, "a")).map((e) => [e.key, e.value]), [["gold", "90"], ["sword", '{"damage":4}']]);
  });

  test(`${name}: apply changes nothing when one operation's version is stale, and names it`, async () => {
    const store = await create();
    await store.set(OWNER, "a", "gold", "100", { maxKeys: 10 });
    await store.set(OWNER, "a", "ticket", "1", { maxKeys: 10 });
    await store.set(OWNER, "a", "ticket", "2", { maxKeys: 10 });
    const before = await store.list(OWNER, "a");
    // The stale one is last: everything before it must be undone too.
    for (const stale of [
      { op: "set" as const, key: "ticket", value: "3", ifVersion: 1 },
      { op: "delete" as const, key: "ticket", ifVersion: 1 },
      { op: "delete" as const, key: "missing", ifVersion: 1 },
    ]) {
      const result = await store.apply(
        OWNER,
        "a",
        [{ op: "set", key: "gold", value: "0", ifVersion: 1 }, { op: "set", key: "new", value: "1" }, stale],
        { maxKeys: 10 }
      );
      assert.deepEqual(result, { ok: false, reason: "version_conflict", index: 2, version: stale.key === "missing" ? 0 : 2 });
      assert.deepEqual(await store.list(OWNER, "a"), before);
    }
  });

  test(`${name}: apply refuses to end past maxKeys when it creates a key, and changes nothing`, async () => {
    const store = await create();
    await store.set(OWNER, "a", "k1", "1", { maxKeys: 2 });
    await store.set(OWNER, "a", "k2", "1", { maxKeys: 2 });
    const before = await store.list(OWNER, "a");
    assert.deepEqual(
      await store.apply(OWNER, "a", [{ op: "set", key: "k1", value: "2" }, { op: "set", key: "k3", value: "1" }], { maxKeys: 2 }),
      { ok: false, reason: "key_limit" }
    );
    assert.deepEqual(await store.list(OWNER, "a"), before);
    // Making room in the same change is allowed: the count that matters is the one it ends with.
    const swapped = await store.apply(OWNER, "a", [{ op: "delete", key: "k2" }, { op: "set", key: "k3", value: "1" }], { maxKeys: 2 });
    assert.ok(swapped.ok);
    // A player already over a lowered limit can still change what they have.
    assert.ok((await store.apply(OWNER, "a", [{ op: "set", key: "k1", value: "3" }], { maxKeys: 1 })).ok);
  });

  test(`${name}: apply reaches only its own owner and player`, async () => {
    const store = await create();
    await store.set(OWNER, "b", "gold", '"b"', { maxKeys: 10 });
    await store.set("project:p1:scope:editor", "a", "gold", '"editor"', { maxKeys: 10 });
    await store.set("project:p2:scope:production", "a", "gold", '"p2"', { maxKeys: 10 });
    // Versions elsewhere do not satisfy (or block) this player's conditions.
    assert.deepEqual(await store.apply(OWNER, "a", [{ op: "delete", key: "gold", ifVersion: 1 }], { maxKeys: 10 }), {
      ok: false,
      reason: "version_conflict",
      index: 0,
      version: 0,
    });
    assert.ok((await store.apply(OWNER, "a", [{ op: "set", key: "gold", value: '"a"', ifVersion: 0 }], { maxKeys: 10 })).ok);
    assert.ok((await store.apply(OWNER, "a", [{ op: "delete", key: "gold" }], { maxKeys: 10 })).ok);
    assert.equal((await store.get(OWNER, "b", "gold"))?.value, '"b"');
    assert.equal((await store.get("project:p1:scope:editor", "a", "gold"))?.value, '"editor"');
    assert.equal((await store.get("project:p2:scope:production", "a", "gold"))?.value, '"p2"');
  });

  test(`${name}: concurrent applies on one player never both pass the same version or the key limit`, async () => {
    const store = await create();
    await store.set(OWNER, "a", "gold", "100", { maxKeys: 3 });
    const spends = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        store.apply(OWNER, "a", [{ op: "set", key: "gold", value: String(90 - i), ifVersion: 1 }, { op: "set", key: `item${i}`, value: "1" }], { maxKeys: 3 })
      )
    );
    assert.equal(spends.filter((r) => r.ok).length, 1);
    assert.equal((await store.list(OWNER, "a")).length, 2);
  });

  test(`${name}: entities of one root are separate: values, versions, limits and deletes`, async () => {
    const store = await create();
    const CHR = "chr_one";
    assert.ok((await store.set(OWNER, "a", "k", '"player"', { maxKeys: 1 })).ok);
    // The player's key does not count against the character's limit, nor its version.
    const own = await store.set(OWNER, "a", "k", '"character"', { ifVersion: 0, maxKeys: 1 }, CHR);
    assert.ok(own.ok);
    assert.equal(own.entry.version, 1);
    assert.deepEqual(await store.set(OWNER, "a", "k2", "1", { maxKeys: 1 }, CHR), { ok: false, reason: "key_limit" });
    assert.ok((await store.apply(OWNER, "a", [{ op: "set", key: "k", value: '"again"', ifVersion: 1 }], { maxKeys: 1 }, CHR)).ok);

    assert.equal((await store.get(OWNER, "a", "k"))?.value, '"player"');
    assert.equal((await store.get(OWNER, "a", "k", CHR))?.value, '"again"');
    assert.deepEqual((await store.list(OWNER, "a")).map((e) => e.value), ['"player"']);
    assert.deepEqual((await store.list(OWNER, "a", CHR)).map((e) => e.value), ['"again"']);
    assert.equal(await store.get(OWNER, "a", "k", "chr_other"), null);
    assert.deepEqual(await store.entities(OWNER, "a"), ["", CHR]);

    assert.equal(await store.delete(OWNER, "a", "k", CHR), true);
    assert.equal((await store.get(OWNER, "a", "k"))?.value, '"player"', "deleting the character's key left the player's");
    assert.deepEqual(await store.entities(OWNER, "a"), [""]);
  });

  test(`${name}: deleteAll removes every entity of the root and nothing of another root or owner`, async () => {
    const store = await create();
    for (const entity of ["", "chr_one", "chr_two"]) {
      await store.set(OWNER, "a", "k", '"a"', { maxKeys: 10 }, entity);
      await store.set(OWNER, "b", "k", '"b"', { maxKeys: 10 }, entity);
      await store.set("project:p1:scope:editor", "a", "k", '"editor"', { maxKeys: 10 }, entity);
    }
    await store.deleteAll(OWNER, "a");
    assert.deepEqual(await store.entities(OWNER, "a"), []);
    for (const entity of ["", "chr_one", "chr_two"]) {
      assert.equal(await store.get(OWNER, "a", "k", entity), null);
      assert.equal((await store.get(OWNER, "b", "k", entity))?.value, '"b"');
      assert.equal((await store.get("project:p1:scope:editor", "a", "k", entity))?.value, '"editor"');
    }
    assert.deepEqual(await store.entities(OWNER, "b"), ["", "chr_one", "chr_two"]);
  });

  test(`${name}: a value is owner-only unless written public, and a write that leaves visibility out keeps it`, async () => {
    const store = await create();
    const first = await store.set(OWNER, "a", "k", "1", { maxKeys: 10 });
    assert.ok(first.ok);
    assert.equal(first.entry.visibility, "owner");
    const made = await store.set(OWNER, "a", "k", "2", { maxKeys: 10, visibility: "public" });
    assert.ok(made.ok);
    assert.equal(made.entry.visibility, "public");
    const kept = await store.set(OWNER, "a", "k", "3", { maxKeys: 10 });
    assert.ok(kept.ok);
    assert.equal(kept.entry.visibility, "public", "left out: unchanged");
    assert.equal((await store.get(OWNER, "a", "k"))?.visibility, "public");
    assert.deepEqual((await store.list(OWNER, "a")).map((e) => e.visibility), ["public"]);
    // Another entity's value of the same name has its own.
    assert.equal(((await store.set(OWNER, "a", "k", "1", { maxKeys: 10 }, "chr_one")) as { entry: { visibility: string } }).entry.visibility, "owner");

    const applied = await store.apply(
      OWNER,
      "a",
      [
        { op: "set", key: "k", value: "4" },
        { op: "set", key: "shown", value: "1", visibility: "public" },
        { op: "set", key: "hidden", value: "1", visibility: "owner" },
      ],
      { maxKeys: 10 }
    );
    assert.ok(applied.ok);
    assert.deepEqual(
      applied.results.map((r) => (r.op === "set" ? [r.entry.key, r.entry.visibility] : null)),
      [["k", "public"], ["shown", "public"], ["hidden", "owner"]]
    );
    assert.deepEqual((await store.list(OWNER, "a")).map((e) => [e.key, e.visibility]), [["hidden", "owner"], ["k", "public"], ["shown", "public"]]);
    const back = await store.apply(OWNER, "a", [{ op: "set", key: "k", value: "5", visibility: "owner" }], { maxKeys: 10 });
    assert.ok(back.ok);
    assert.equal((await store.get(OWNER, "a", "k"))?.visibility, "owner");
  });

  test(`${name}: setVisibility changes only the visibility, of one value of one entity, and says whether there was one`, async () => {
    const store = await create();
    await store.set(OWNER, "a", "k", "1", { maxKeys: 10, visibility: "public" });
    await store.set(OWNER, "a", "k", "1", { maxKeys: 10, visibility: "public" }, "chr_one");
    await store.set(OWNER, "b", "k", "1", { maxKeys: 10, visibility: "public" });
    const before = await store.get(OWNER, "a", "k");
    assert.equal(await store.setVisibility(OWNER, "a", "k", "owner"), true);
    assert.deepEqual(await store.get(OWNER, "a", "k"), { ...before, visibility: "owner" }, "value, version and time unchanged");
    assert.equal((await store.get(OWNER, "a", "k", "chr_one"))?.visibility, "public");
    assert.equal((await store.get(OWNER, "b", "k"))?.visibility, "public");
    assert.equal(await store.setVisibility(OWNER, "a", "missing", "owner"), false);
  });

  test(`${name}: a write of another generation never builds on a row: it starts over, as if nothing were stored`, async () => {
    const store = await create();
    const old = { generation: "", writeId: "w1" };
    const next = { generation: "7", writeId: "w2" };
    await store.set(OWNER, "a", "k", "1", { maxKeys: 2, visibility: "public", ...old });
    await store.set(OWNER, "a", "k", "2", { maxKeys: 2, ...old });
    await store.set(OWNER, "a", "full", "1", { maxKeys: 2, ...old });
    // The next generation: version from 1, no visibility kept, ifVersion 0 holds, and the old rows count toward no limit.
    const fresh = await store.set(OWNER, "a", "k", "3", { maxKeys: 1, ifVersion: 0, ...next });
    assert.ok(fresh.ok, JSON.stringify(fresh));
    assert.deepEqual([fresh.entry.version, fresh.entry.visibility, fresh.entry.value], [1, "owner", "3"]);
    // The same generation builds on its own row as always.
    const again = await store.set(OWNER, "a", "k", "4", { maxKeys: 1, ifVersion: 1, ...next, writeId: "w3" });
    assert.ok(again.ok && again.entry.version === 2);
    const batch = await store.apply(OWNER, "a", [{ op: "set", key: "full", value: "5", ifVersion: 0 }], { maxKeys: 2, ...next });
    assert.ok(batch.ok && batch.results[0].op === "set" && batch.results[0].entry.version === 1, JSON.stringify(batch));
    // Without a fence (no player's account), nothing is compared: it builds on what is stored.
    const plain = await store.set(OWNER, "a", "full", "6", { maxKeys: 2 });
    assert.ok(plain.ok && plain.entry.version === 2);
  });

  test(`${name}: delete with ifWriteId removes a row only while it is still the one that write left`, async () => {
    const store = await create();
    await store.set(OWNER, "a", "k", "1", { maxKeys: 5, generation: "", writeId: "late" });
    await store.set(OWNER, "a", "k", "2", { maxKeys: 5, generation: "", writeId: "since" });
    await store.set(OWNER, "a", "mine", "1", { maxKeys: 5, generation: "", writeId: "late" });
    await store.apply(OWNER, "a", [{ op: "set", key: "batch", value: "1" }], { maxKeys: 5, generation: "", writeId: "late" });
    assert.equal(await store.delete(OWNER, "a", "k", undefined, "late"), false, "written since: stays");
    assert.equal(await store.delete(OWNER, "a", "mine", undefined, "late"), true);
    assert.equal(await store.delete(OWNER, "a", "batch", undefined, "late"), true, "a batch's rows carry its write id too");
    assert.equal((await store.get(OWNER, "a", "k"))?.value, "2");
    assert.equal(await store.get(OWNER, "a", "mine"), null);
  });

  test(`${name}: a project's stored data together stays under project.maxBytes, in every scope and entity; another project has its own`, async () => {
    const store = await create();
    const project = `data${randomBytes(4).toString("hex")}`;
    const production = `project:${project}:scope:production`;
    const editor = `project:${project}:scope:editor`;
    const other = `project:${project}x:scope:production`;
    // A row counts its key and value: "k" + 49 bytes = 50.
    const capped = { maxKeys: 10, project: { maxBytes: 150, maxScopes: 10 } };
    const v = (bytes: number) => "x".repeat(bytes - 1);
    const refused = async (write: Promise<unknown>, reason: string, limit: number) =>
      assert.rejects(write, (err: unknown) => err instanceof ProjectDataLimitError && err.reason === reason && err.limit === limit);

    const first = await store.set(production, "a", "k", v(50), capped);
    assert.ok(first.ok && first.projectBytes === 50, JSON.stringify(first));
    assert.ok((await store.set(editor, "b", "k", v(50), capped)).ok);
    assert.ok((await store.set(production, "c", "k", v(30), capped, "ship1")).ok, "an entity's values count too");
    await refused(store.set(production, "c", "j", v(30), capped), "project_data_full", 150);
    assert.equal(await store.get(production, "c", "j"), null, "nothing was written");
    await refused(store.apply(production, "d", [{ op: "set", key: "k", value: v(30) }], capped), "project_data_full", 150);
    assert.deepEqual(await store.list(production, "d"), []);
    const exact = await store.set(production, "c", "j", v(20), capped);
    assert.ok(exact.ok && exact.projectBytes === 150, "exactly at the cap fits");
    // A write that does not grow the total is never refused; a replacement frees its old size, a deletion all of it.
    assert.ok((await store.set(production, "a", "k", v(40), capped)).ok);
    assert.ok((await store.set(production, "a", "l", v(10), capped)).ok);
    assert.equal(await store.delete(editor, "b", "k"), true);
    await store.deleteAll(production, "c");
    const batch = await store.apply(production, "a", [{ op: "delete", key: "l" }, { op: "set", key: "m", value: v(100) }], capped);
    assert.ok(batch.ok && batch.projectBytes === 140, JSON.stringify(batch));
    await refused(store.set(editor, "b", "k", v(11), capped), "project_data_full", 150);
    assert.ok((await store.set(other, "a", "k", v(150), capped)).ok, "another project's budget is its own");
    // Without `project` (the app's own bookkeeping) nothing is refused.
    assert.ok((await store.set(production, "z", "k", v(500), { maxKeys: 10 })).ok);
  });

  test(`${name}: a project's staged imports count toward its own total and scopes, and a publisher's scopes share one total`, async () => {
    // `imports:` and `publisher:` owner ids each used to count as a project of their own.
    const store = await create();
    const project = `imp${randomBytes(4).toString("hex")}`;
    const production = `project:${project}:scope:production`;
    const ledger = `imports:${project}:scope:production`;
    const capped = { maxKeys: 10, project: { maxBytes: 150, maxScopes: 2 } };
    const v = (bytes: number) => "x".repeat(bytes - 1);
    assert.ok((await store.set(production, "a", "k", v(100), capped)).ok);
    await assert.rejects(
      store.apply(ledger, "legacy:playfab:1", [{ op: "set", key: "k", value: v(100) }], capped),
      (err: unknown) => err instanceof ProjectDataLimitError && err.reason === "project_data_full",
      "a staged bundle passed its project's cap"
    );
    const staged = await store.apply(ledger, "legacy:playfab:1", [{ op: "set", key: "k", value: v(50) }], capped);
    assert.ok(staged.ok && staged.projectBytes === 150, `the ledger is counted with its project: ${JSON.stringify(staged)}`);
    // The ledger of a scope is that scope: it takes no slot of its own.
    assert.ok((await store.set(`project:${project}:scope:editor`, "a", "j", "1", { maxKeys: 10, project: { maxBytes: 1_000, maxScopes: 2 } })).ok);

    const publisher = `pub${randomBytes(4).toString("hex")}`;
    const shelf = (scope: string) => `publisher:${publisher}:scope:${scope}`;
    const pubCapped = { maxKeys: 10, project: { maxBytes: 1_000_000, maxScopes: 2 } };
    assert.ok((await store.set(shelf("production"), ":project", "k", "1", pubCapped)).ok);
    assert.ok((await store.set(shelf("editor"), ":project", "k", "1", pubCapped)).ok);
    await assert.rejects(
      store.set(shelf("third"), ":project", "k", "1", pubCapped),
      (err: unknown) => err instanceof ProjectDataLimitError && err.reason === "project_scope_limit",
      "every scope name of a publisher had a total and a scope count of its own"
    );
  });

  test(`${name}: a project holds data in at most project.maxScopes scopes; a scope that holds some still writes`, async () => {
    const store = await create();
    const project = `scopes${randomBytes(4).toString("hex")}`;
    const scope = (name: string) => `project:${project}:scope:${name}`;
    const capped = { maxKeys: 10, project: { maxBytes: 1_000_000, maxScopes: 2 } };
    assert.ok((await store.set(scope("production"), "a", "k", "1", capped)).ok);
    assert.ok((await store.set(scope("editor"), "a", "k", "1", capped)).ok);
    await assert.rejects(
      store.set(scope("third"), "a", "k", "1", capped),
      (err: unknown) => err instanceof ProjectDataLimitError && err.reason === "project_scope_limit" && err.limit === 2
    );
    await assert.rejects(store.apply(scope("third"), "a", [{ op: "set", key: "k", value: "1" }], capped), ProjectDataLimitError);
    assert.ok((await store.set(scope("editor"), "b", "k", "1", capped)).ok, "a scope with data takes more");
    // Emptied, a scope no longer counts.
    await store.deleteAll(scope("editor"), "a");
    await store.deleteAll(scope("editor"), "b");
    assert.ok((await store.set(scope("third"), "a", "k", "1", capped)).ok);
  });
}

function file(name: string, size: number): FileEntry {
  return { name, size, contentType: "application/octet-stream", etag: "e".repeat(64), updatedAt: "2026-01-01T00:00:00.000Z", visibility: "owner" };
}

export function playerFileIndexContract(name: string, create: () => Promise<PlayerFileIndex> | PlayerFileIndex): void {
  const limits = { maxFiles: 2, maxTotalBytes: 100 };

  test(`${name}: put records an entry and hands back the one it replaced`, async () => {
    const index = await create();
    assert.deepEqual(await index.put(OWNER, "a", file("save", 10), limits), { ok: true, previous: null });
    assert.deepEqual(await index.put(OWNER, "a", file("save", 20), limits), { ok: true, previous: file("save", 10) });
    assert.deepEqual(await index.get(OWNER, "a", "save"), file("save", 20));
  });

  test(`${name}: limits count the player's own files, and a replacement frees its old size`, async () => {
    const index = await create();
    assert.ok((await index.put(OWNER, "a", file("one", 60), limits)).ok);
    assert.deepEqual(await index.put(OWNER, "a", file("two", 50), limits), { ok: false, reason: "byte_limit" });
    assert.ok((await index.put(OWNER, "a", file("two", 40), limits)).ok);
    assert.deepEqual(await index.put(OWNER, "a", file("three", 0), limits), { ok: false, reason: "file_limit" });
    assert.ok((await index.put(OWNER, "a", file("one", 55), limits)).ok);
    // Another player has their own budget.
    assert.ok((await index.put(OWNER, "b", file("one", 100), limits)).ok);
    // Without limits (restoring a previous entry) nothing is refused.
    assert.ok((await index.put(OWNER, "a", file("three", 500))).ok);
  });

  test(`${name}: a project's files together stay under maxProjectBytes, in every scope; another project has its own`, async () => {
    const index = await create();
    const project = `cap${randomBytes(4).toString("hex")}`;
    const production = `project:${project}:scope:production`;
    const editor = `project:${project}:scope:editor`;
    const other = `project:${project}x:scope:production`;
    const capped = { maxFiles: 10, maxTotalBytes: 1000, maxProjectBytes: 150 };

    assert.ok((await index.put(production, "a", file("one", 60), capped)).ok);
    assert.ok((await index.put(editor, "b", file("one", 60), capped)).ok);
    assert.deepEqual(await index.put(production, "c", file("one", 40), capped), { ok: false, reason: "project_byte_limit" });
    assert.ok((await index.put(production, "c", file("one", 30), capped)).ok, "exactly at the cap fits");
    // A replacement frees its old size; a deletion, of any kind, frees all of it.
    assert.ok((await index.put(production, "a", file("one", 50), capped)).ok);
    assert.ok((await index.put(production, "a", file("two", 10), capped)).ok);
    assert.equal(await index.delete(editor, "b", "one"), true);
    await index.deleteAll(production, "c");
    assert.ok((await index.put(editor, "b", file("big", 90), capped)).ok);
    assert.deepEqual(await index.put(editor, "b", file("more", 1), capped), { ok: false, reason: "project_byte_limit" });
    assert.ok((await index.put(other, "a", file("one", 150), capped)).ok, "another project's budget is its own");
    // Without limits (restoring a previous entry) nothing is refused.
    assert.ok((await index.put(production, "a", file("restore", 500))).ok);
  });

  test(`${name}: maxProjectBytes is exact when many players upload at once, from a project's very first file`, async () => {
    const index = await create();
    const owner = `project:race${randomBytes(4).toString("hex")}:scope:production`;
    const capped = { maxFiles: 10, maxTotalBytes: 1000, maxProjectBytes: 100 };
    // Twenty players at once, room for five: each check and its write are one step per project, so no two uploads
    // pass on the same free space. The project has no total yet, so the first ones race to start it too.
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => index.put(owner, `p${i}`, file("save", 20), capped)));
    assert.equal(results.filter((r) => r.ok).length, 5);
    assert.ok(results.every((r) => r.ok || r.reason === "project_byte_limit"));
    let stored = 0;
    for (let i = 0; i < 20; i++) stored += (await index.list(owner, `p${i}`)).reduce((sum, f) => sum + f.size, 0);
    assert.equal(stored, 100);
  });

  test(`${name}: capped uploads, deletes and deleteAll of the same files at once all finish, and the total stays true`, async () => {
    const index = await create();
    const owner = `project:mix${randomBytes(4).toString("hex")}:scope:production`;
    const capped = { maxFiles: 10, maxTotalBytes: 1000, maxProjectBytes: 10_000 };
    // Every path that changes a file row also changes the project's total: they must take the two in the same order,
    // or two of them wait for each other (a deadlock is an error here, not a refusal).
    const work: Promise<unknown>[] = [];
    for (let round = 0; round < 6; round++) {
      for (const player of ["a", "b"]) {
        for (const name of ["one", "two"]) work.push(index.put(owner, player, file(name, 10 + round), capped));
        work.push(index.delete(owner, player, "one"));
        work.push(index.deleteAll(owner, player));
      }
    }
    const settled = await Promise.allSettled(work);
    assert.deepEqual(settled.filter((s) => s.status === "rejected"), []);
    // The total still matches what is stored: a write that fits is never refused for space it does not take.
    let stored = 0;
    for (const player of ["a", "b"]) stored += (await index.list(owner, player)).reduce((sum, f) => sum + f.size, 0);
    const tight = { ...capped, maxProjectBytes: stored + 5 };
    assert.ok((await index.put(owner, "c", file("fits", 5), tight)).ok);
    assert.deepEqual(await index.put(owner, "c", file("over", 1), tight), { ok: false, reason: "project_byte_limit" });
  });

  test(`${name}: a put of another generation replaces as if nothing were stored, and delete with ifWriteId removes only its own`, async () => {
    const index = await create();
    const old = { generation: "", writeId: "late" };
    const next = { generation: "7", writeId: "since" };
    await index.put(OWNER, "a", { ...file("save", 60), visibility: "public", ...old }, limits);
    await index.put(OWNER, "a", { ...file("other", 40), ...old }, limits);
    // The old generation's files hand back no previous entry and count toward no limit. No visibility named:
    // a put of the same generation would keep the stored one.
    const { visibility: _, ...unnamed } = file("save", 90);
    assert.deepEqual(await index.put(OWNER, "a", { ...unnamed, ...next }, limits), { ok: true, previous: null });
    assert.equal((await index.get(OWNER, "a", "save"))?.visibility, "owner", "no visibility kept from another generation");
    assert.equal(await index.delete(OWNER, "a", "save", undefined, "late"), false, "written since: stays");
    assert.equal(await index.delete(OWNER, "a", "other", undefined, "late"), true);
    assert.equal((await index.get(OWNER, "a", "save"))?.size, 90);
    assert.equal(await index.delete(OWNER, "a", "save"), true, "without ifWriteId, whatever is there");
  });

  test(`${name}: deleteAll returns the names it removed, for one player only`, async () => {
    const index = await create();
    await index.put(OWNER, "a", file("b", 1), limits);
    await index.put(OWNER, "a", file("a", 1), limits);
    await index.put(OWNER, "b", file("keep", 1), limits);
    assert.deepEqual((await index.list(OWNER, "a")).map((f) => f.name), ["a", "b"]);
    assert.deepEqual((await index.deleteAll(OWNER, "a")).sort(), ["a", "b"]);
    assert.deepEqual(await index.list(OWNER, "a"), []);
    assert.equal(await index.delete(OWNER, "b", "keep"), true);
    assert.equal(await index.delete(OWNER, "b", "keep"), false);
  });

  test(`${name}: entities of one root are separate: entries, limits and deletes`, async () => {
    const index = await create();
    const CHR = "chr_one";
    assert.ok((await index.put(OWNER, "a", file("save", 60), limits)).ok);
    assert.ok((await index.put(OWNER, "a", file("other", 40), limits)).ok);
    // The player's files do not count against the character's limits.
    assert.deepEqual(await index.put(OWNER, "a", file("save", 70), limits, CHR), { ok: true, previous: null });
    assert.deepEqual(await index.put(OWNER, "a", file("big", 40), limits, CHR), { ok: false, reason: "byte_limit" });
    assert.deepEqual((await index.get(OWNER, "a", "save"))?.size, 60);
    assert.deepEqual((await index.get(OWNER, "a", "save", CHR))?.size, 70);
    assert.equal(await index.get(OWNER, "a", "save", "chr_other"), null);
    assert.deepEqual((await index.list(OWNER, "a", CHR)).map((f) => f.name), ["save"]);
    assert.deepEqual(await index.entities(OWNER, "a"), ["", CHR]);
    assert.equal(await index.delete(OWNER, "a", "save", CHR), true);
    assert.equal((await index.get(OWNER, "a", "save"))?.size, 60, "deleting the character's file left the player's");
  });

  test(`${name}: deleteAll removes every entity of the root, names where each was, and nothing else`, async () => {
    const index = await create();
    for (const entity of ["", "chr_one"]) {
      await index.put(OWNER, "a", file("save", 1), limits, entity);
      await index.put(OWNER, "b", file("save", 1), limits, entity);
      await index.put("project:p1:scope:editor", "a", file("save", 1), limits, entity);
    }
    assert.deepEqual((await index.deleteAll(OWNER, "a")).sort(), ["chr_one/save", "save"]);
    assert.deepEqual(await index.entities(OWNER, "a"), []);
    for (const entity of ["", "chr_one"]) {
      assert.equal((await index.get(OWNER, "b", "save", entity))?.size, 1);
      assert.equal((await index.get("project:p1:scope:editor", "a", "save", entity))?.size, 1);
    }
  });

  test(`${name}: a file is owner-only unless written public, and a write that leaves visibility out keeps it`, async () => {
    const index = await create();
    const { visibility: _, ...unsaid } = file("save", 1);
    assert.ok((await index.put(OWNER, "a", unsaid, limits)).ok);
    assert.equal((await index.get(OWNER, "a", "save"))?.visibility, "owner");
    assert.ok((await index.put(OWNER, "a", { ...unsaid, visibility: "public" }, limits)).ok);
    const replaced = await index.put(OWNER, "a", { ...unsaid, size: 2 }, limits);
    assert.deepEqual(replaced, { ok: true, previous: { ...file("save", 1), visibility: "public" } });
    assert.deepEqual(await index.get(OWNER, "a", "save"), { ...file("save", 2), visibility: "public" }, "left out: unchanged");
    assert.deepEqual((await index.list(OWNER, "a")).map((f) => f.visibility), ["public"]);
    assert.ok((await index.put(OWNER, "a", { ...unsaid, visibility: "owner" }, limits)).ok);
    assert.equal((await index.get(OWNER, "a", "save"))?.visibility, "owner");
  });

  test(`${name}: setVisibility changes only the visibility, of one file of one entity, and says whether there was one`, async () => {
    const index = await create();
    for (const entity of ["", "chr_one"]) await index.put(OWNER, "a", { ...file("save", 1), visibility: "public" }, limits, entity);
    await index.put(OWNER, "b", { ...file("save", 1), visibility: "public" }, limits);
    assert.equal(await index.setVisibility(OWNER, "a", "save", "owner"), true);
    assert.deepEqual(await index.get(OWNER, "a", "save"), file("save", 1));
    assert.equal((await index.get(OWNER, "a", "save", "chr_one"))?.visibility, "public");
    assert.equal((await index.get(OWNER, "b", "save"))?.visibility, "public");
    assert.equal(await index.setVisibility(OWNER, "a", "missing", "owner"), false);
  });

  const LATER = "2999-01-01T00:00:00.000Z";
  const NOW = "2026-11-24T00:00:00.000Z";
  const objectOf = (objectId: string, name = "save", entityId = "") => ({ entityId, name, objectId });
  const taken = async (index: PlayerFileIndex, options: Parameters<PlayerFileIndex["pendingObjects"]>[0]) =>
    (await index.pendingObjects(options)).map((p) => [p.ownerId, p.playerId, p.entityId, p.name, p.objectId]);

  test(`${name}: an upload claims its reserved object; one never reserved, or claimed already, is refused`, async () => {
    const index = await create();
    await index.queueObject(OWNER, "a", objectOf("o1"), LATER);
    assert.deepEqual(await index.put(OWNER, "a", { ...file("save", 1), objectId: "o1" }, limits), { ok: true, previous: null });
    assert.deepEqual(await index.locate(OWNER, "a", "save"), { ...file("save", 1), objectId: "o1" });
    assert.deepEqual(await taken(index, { at: NOW, limit: 10 }), [], "claimed: nothing to remove");
    assert.deepEqual(await index.put(OWNER, "a", { ...file("save", 2), objectId: "o1" }, limits), { ok: false, reason: "upload_expired" });
    assert.deepEqual(await index.put(OWNER, "a", { ...file("save", 2), objectId: "never" }, limits), { ok: false, reason: "upload_expired" });
    // Another player's reservation is not this player's to claim.
    await index.queueObject(OWNER, "b", objectOf("o2"), LATER);
    assert.deepEqual(await index.put(OWNER, "a", { ...file("save", 2), objectId: "o2" }, limits), { ok: false, reason: "upload_expired" });
    assert.deepEqual((await index.locate(OWNER, "a", "save"))?.objectId, "o1");
  });

  test(`${name}: a refused upload leaves its reservation as it was`, async () => {
    const index = await create();
    await index.queueObject(OWNER, "a", objectOf("big"), LATER);
    assert.deepEqual(await index.put(OWNER, "a", { ...file("save", 500), objectId: "big" }, limits), { ok: false, reason: "byte_limit" });
    assert.deepEqual(await taken(index, { at: LATER, limit: 10 }), [[OWNER, "a", "", "save", "big"]]);
  });

  test(`${name}: replacing, deleting or deleting all queues the old objects in the same step; visibility does not`, async () => {
    const index = await create();
    for (const id of ["o1", "o2", "o3", "o4"]) await index.queueObject(OWNER, "a", objectOf(id, id === "o4" ? "other" : "save", id === "o3" ? "ent_x" : ""), LATER);
    await index.put(OWNER, "a", { ...file("save", 1), objectId: "o1" }, limits);
    await index.put(OWNER, "a", { ...file("save", 2), objectId: "o2" }, limits);
    await index.setVisibility(OWNER, "a", "save", "public");
    assert.deepEqual(await taken(index, { at: NOW, limit: 10 }), [[OWNER, "a", "", "save", "o1"]]);
    await index.put(OWNER, "a", { ...file("save", 1), objectId: "o3" }, limits, "ent_x");
    await index.put(OWNER, "a", { ...file("other", 1), objectId: "o4" }, limits);
    assert.equal(await index.delete(OWNER, "a", "other"), true);
    // A file from before uploads had their own object: queued too, by its old place.
    await index.put(OWNER, "a", file("legacy", 1));
    await index.deleteAll(OWNER, "a");
    const left = (await taken(index, { at: NOW, limit: 10 })).sort();
    assert.deepEqual(left, [
      [OWNER, "a", "", "legacy", ""],
      [OWNER, "a", "", "other", "o4"],
      [OWNER, "a", "", "save", "o1"],
      [OWNER, "a", "", "save", "o2"],
      [OWNER, "a", "ent_x", "save", "o3"],
    ]);
  });

  test(`${name}: taking objects makes them due and unclaimable; removed ones are forgotten; a player's are theirs alone`, async () => {
    const index = await create();
    await index.queueObject(OWNER, "a", objectOf("ra"), LATER);
    await index.queueObject(OWNER, "b", objectOf("rb"), LATER);
    await index.queueObject("project:p2:scope:production", "a", objectOf("rc"), LATER);
    assert.deepEqual(await taken(index, { at: NOW, limit: 10 }), [], "reservations are not due yet");
    assert.deepEqual(await taken(index, { ownerId: OWNER, playerId: "a", at: NOW, limit: 10 }), []);
    // A deletion of the player takes theirs whatever the due time; nobody else's.
    const mine = await index.pendingObjects({ ownerId: OWNER, playerId: "a", limit: 10 });
    assert.deepEqual(mine.map((p) => p.objectId), ["ra"]);
    assert.deepEqual(await index.put(OWNER, "a", { ...file("save", 1), objectId: "ra" }, limits), { ok: false, reason: "upload_expired" }, "taken: never claimed");
    // A reservation a deletion took is a cancellation, held until the reservation runs out: its upload may still
    // complete the write until then. Removed now, it is not forgotten, and it is taken again
    // (its bytes removed once more) only then.
    await index.objectsRemoved(mine.map((p) => p.id));
    assert.deepEqual(await taken(index, { at: NOW, limit: 10 }), [], "held: not taken before the reservation runs out");
    assert.deepEqual(await index.pendingObjects({ ownerId: OWNER, playerId: "a", limit: 10 }), [], "a deletion does not take it twice");
    await index.queueObject(OWNER, "a", objectOf("ra"), LATER);
    assert.deepEqual(await index.put(OWNER, "a", { ...file("save", 1), objectId: "ra" }, limits), { ok: false, reason: "upload_expired" }, "held: never claimable again");
    const due = await index.pendingObjects({ at: LATER, limit: 10 });
    assert.deepEqual(due.map((p) => p.objectId).sort(), ["ra", "rb", "rc"]);
    await index.objectsRemoved(due.map((p) => p.id));
    assert.deepEqual(await taken(index, { at: LATER, limit: 10 }), [], "taken after it ran out, then forgotten");
    // A reservation queued again for now (an upload that gave up) is due now, and no longer claimable.
    await index.queueObject(OWNER, "b", objectOf("rd"), LATER);
    await index.queueObject(OWNER, "b", objectOf("rd"), null);
    assert.deepEqual(await index.put(OWNER, "b", { ...file("save", 1), objectId: "rd" }, limits), { ok: false, reason: "upload_expired" });
  });

  test(`${name}: a cancellation a deletion holds is told until it is forgotten, and an upload giving up does not end it early`, async () => {
    // The deletion must not be answered done while an upload it cancelled may still
    // land its bytes, so the store tells it how long the latest cancellation of the player is held.
    const index = await create();
    assert.equal(await index.heldUntil(OWNER, "a"), null);
    await index.queueObject(OWNER, "a", objectOf("h1"), LATER);
    await index.queueObject(OWNER, "b", objectOf("h2"), LATER);
    const taken = await index.pendingObjects({ ownerId: OWNER, playerId: "a", limit: 10 });
    await index.objectsRemoved(taken.map((p) => p.id));
    assert.equal(await index.heldUntil(OWNER, "a"), LATER);
    assert.equal(await index.heldUntil(OWNER, "b"), null, "another player's reservation is no cancellation");
    // The upload gives up (queued again for now): still held until the reservation runs out.
    await index.queueObject(OWNER, "a", objectOf("h1"), null);
    assert.deepEqual(await index.pendingObjects({ at: NOW, limit: 10 }), []);
    assert.equal(await index.heldUntil(OWNER, "a"), LATER);
    // Taken by the sweep once it ran out, its bytes removed again: forgotten, and no longer held.
    const due = await index.pendingObjects({ ownerId: OWNER, playerId: "a", at: LATER, limit: 10 });
    assert.deepEqual(due.map((p) => p.objectId), ["h1"]);
    await index.objectsRemoved(due.map((p) => p.id));
    assert.equal(await index.heldUntil(OWNER, "a"), null);
  });

  test(`${name}: a removal another sweep has taken but not finished still keeps the player's deletion from being done`, async () => {
    // The expiry boundary: a competing sweep takes a held cancellation at its due time,
    // which clears `held_until`, and removes its bytes after. Until it says they are gone, the row is a removal in
    // progress, not a completed one: the deletion's last check must still count it.
    const index = await create();
    await index.queueObject(OWNER, "a", objectOf("x1"), LATER);
    await index.pendingObjects({ ownerId: OWNER, playerId: "a", limit: 10 });
    assert.equal(await index.heldUntil(OWNER, "a"), LATER);
    const sweep = await index.pendingObjects({ at: LATER, limit: 10 });
    assert.deepEqual(sweep.map((p) => p.objectId), ["x1"]);
    assert.notEqual(await index.heldUntil(OWNER, "a"), null, "taken by the sweep, its bytes not yet removed");
    await index.objectsRemoved(sweep.map((p) => p.id));
    assert.equal(await index.heldUntil(OWNER, "a"), null, "removed: done");
    // An upload's reservation still running is no removal.
    await index.queueObject(OWNER, "a", objectOf("x2"), LATER);
    assert.equal(await index.heldUntil(OWNER, "a"), null);
  });
}

export function objectStorageContract(name: string, create: () => Promise<ObjectStorage> | ObjectStorage): void {
  test(`${name}: put, get, overwrite, delete`, async () => {
    const storage = await create();
    const key = "players/p1/production/abc/save.dat";
    assert.equal(await storage.get(key), null);
    await storage.put(key, Buffer.from("one"));
    assert.equal((await storage.get(key))?.toString(), "one");
    await storage.put(key, Buffer.from("two!"));
    assert.equal((await storage.get(key))?.toString(), "two!");
    if (storage.head) assert.equal((await storage.head(key))?.size, 4);
    await storage.del([key, "players/p1/production/abc/never-existed"]);
    assert.equal(await storage.get(key), null);
    if (storage.head) assert.equal(await storage.head(key), null);
  });

  test(`${name}: keys are distinct by every character, and awkward ones work`, async () => {
    const storage = await create();
    const keys = ["a/b", "a/B", "a/B.x", "a/b c", "a/b:c", "a/b%2Fc", "a/con", "a/b~", "a/ü"];
    for (const key of keys) await storage.put(key, Buffer.from(key));
    for (const key of keys) assert.equal((await storage.get(key))?.toString(), key, key);
  });

  test(`${name}: a key that could address something else is refused`, async () => {
    const storage = await create();
    for (const key of ["../escape", "a/../b", "a//b", "/a", "a/", "a/./b"]) {
      await assert.rejects(storage.put(key, Buffer.from("x")), /Invalid object storage key/, key);
    }
  });

  test(`${name}: a strict delete removes every key, a missing one included, and resolves only then`, async () => {
    const storage = await create();
    assert.ok(storage.delStrict, "a store the deletion queue relies on confirms its deletes");
    const keys = ["players/p1/production/abc/save~one", "players/p1/production/abc/save~two"];
    for (const key of keys) await storage.put(key, Buffer.from(key));
    await storage.delStrict([...keys, keys[0], "players/p1/production/abc/never-existed"]);
    for (const key of keys) assert.equal(await storage.get(key), null, key);
    // Deleting again is no error: a sweep may remove what another instance removed already.
    await storage.delStrict(keys);
  });
}

export function policyStoreContract(name: string, create: () => Promise<PolicyStore> | PolicyStore): void {
  test(`${name}: a policy is stored per owner, replaced whole, and removed`, async () => {
    const store = await create();
    const other = "project:p1:scope:editor";
    assert.equal(await store.get(OWNER), null);
    await store.set(OWNER, '{"version":1}');
    await store.set(OWNER, '{"version":1,"replaced":true}');
    assert.equal(await store.get(OWNER), '{"version":1,"replaced":true}');
    assert.equal(await store.get(other), null, "another scope of the same project has its own");
    await store.set(other, "other");
    assert.equal(await store.delete(OWNER), true);
    assert.equal(await store.delete(OWNER), false);
    assert.equal(await store.get(OWNER), null);
    assert.equal(await store.get(other), "other");
  });
}

/** Every privacy log: append-only per owner, newest first, paged, and exports forgettable per subject. */
export function privacyLogContract(name: string, create: () => Promise<PrivacyLog> | PrivacyLog): void {
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 16, 12, minute)).toISOString();
  const deletion = (subject: string, minute: number) => ({
    action: "account_deleted" as const,
    actor: "player" as const,
    subject,
    at: at(minute),
    retained: { security: 1 },
  });
  const exported = (subject: string, minute: number) => ({
    action: "data_exported" as const,
    actor: "server" as const,
    subject,
    at: at(minute),
    retained: null,
  });

  test(`${name}: records read back newest first, exactly as written`, async () => {
    const log = await create();
    const first = await log.append(OWNER, exported("s1", 1));
    const second = await log.append(OWNER, deletion("s1", 2));
    assert.notEqual(first.id, second.id);
    const listed = await log.list(OWNER, { limit: 10 });
    assert.deepEqual(listed, [second, first]);
    assert.deepEqual(listed[0].retained, { security: 1 });
    assert.equal(listed[1].retained, null);
  });

  test(`${name}: every kind of actor reads back as written, the dashboard's deletion included`, async () => {
    const log = await create();
    for (const actor of ["player", "server", "dashboard"] as const) await log.append(OWNER, { ...deletion(`s-${actor}`, 3), actor });
    await log.append(OWNER, { action: "data_viewed", actor: "support", subject: "s-support", at: at(4), retained: null });
    const listed = await log.list(OWNER, { limit: 10 });
    assert.deepEqual(listed.map((r) => r.actor).sort(), ["dashboard", "player", "server", "support"]);
  });

  test(`${name}: another owner's records are never listed or touched`, async () => {
    const log = await create();
    await log.append(OWNER, exported("s1", 1));
    await log.append("project:p2:scope:production", exported("s1", 1));
    await log.append("project:p1:scope:editor", deletion("s1", 1));
    assert.equal((await log.list(OWNER, { limit: 10 })).length, 1);
    assert.equal(await log.forgetExports("project:p2:scope:production", "s1"), 1);
    assert.equal((await log.list(OWNER, { limit: 10 })).length, 1, "forgetting another owner's exports left ours");
  });

  test(`${name}: pages by cursor and filters by subject`, async () => {
    const log = await create();
    for (let i = 0; i < 5; i++) await log.append(OWNER, exported(i % 2 ? "odd" : "even", i));
    const page1 = await log.list(OWNER, { limit: 2 });
    const page2 = await log.list(OWNER, { limit: 2, before: page1[1].id });
    const page3 = await log.list(OWNER, { limit: 2, before: page2[1].id });
    assert.deepEqual([...page1, ...page2, ...page3].map((r) => r.at), [at(4), at(3), at(2), at(1), at(0)]);
    assert.deepEqual((await log.list(OWNER, { limit: 10, subject: "odd" })).map((r) => r.at), [at(3), at(1)]);
    // A cursor that is not one of ours is no cursor, never an error or an injection.
    assert.equal((await log.list(OWNER, { limit: 10, before: "1 OR 1=1" })).length, 5);
  });

  test(`${name}: filters by action, with the subject or without`, async () => {
    const log = await create();
    await log.append(OWNER, deletion("s1", 1));
    for (let i = 2; i < 6; i++) await log.append(OWNER, exported("s1", i));
    await log.append(OWNER, deletion("s2", 6));
    const deletions = await log.list(OWNER, { limit: 1, subject: "s1", action: "account_deleted" });
    assert.deepEqual(deletions.map((r) => [r.action, r.subject, r.at]), [["account_deleted", "s1", at(1)]], "found past newer records of another action");
    assert.deepEqual((await log.list(OWNER, { limit: 10, action: "account_deleted" })).map((r) => r.subject), ["s2", "s1"]);
    assert.equal((await log.list(OWNER, { limit: 10, subject: "s1", action: "data_viewed" })).length, 0);
  });

  test(`${name}: a deletion's finish is recorded on that record only; other actions, owners and ids are untouched`, async () => {
    const log = await create();
    const gone = await log.append(OWNER, deletion("s1", 1));
    const viewed = await log.append(OWNER, exported("s1", 2));
    const elsewhere = await log.append("project:p2:scope:production", deletion("s1", 3));
    assert.equal(gone.finishedAt, null, "a new record has not finished");
    await log.finish(OWNER, gone.id, at(4));
    await log.finish(OWNER, viewed.id, at(4));
    await log.finish(OWNER, elsewhere.id, at(4));
    await log.finish(OWNER, "1 OR 1=1", at(4));
    const listed = await log.list(OWNER, { limit: 10 });
    assert.deepEqual(listed.map((r) => [r.action, r.finishedAt]), [["data_exported", null], ["account_deleted", at(4)]]);
    assert.equal((await log.list("project:p2:scope:production", { limit: 10 }))[0].finishedAt, null, "another owner's is untouched");
  });

  test(`${name}: a running deletion is renewed on its record only, and never once it finished`, async () => {
    const log = await create();
    const gone = await log.append(OWNER, deletion("s1", 1));
    const viewed = await log.append(OWNER, exported("s1", 2));
    await log.append("project:p2:scope:production", deletion("s1", 3));
    assert.equal(gone.renewedAt, null, "a new record was never renewed");
    assert.equal(await log.renew(OWNER, gone.id, at(4), at(0)), true);
    assert.equal(await log.renew(OWNER, viewed.id, at(4), at(0)), false);
    assert.equal(await log.renew(OWNER, "1 OR 1=1", at(4), at(0)), false);
    const [record] = await log.list(OWNER, { limit: 1, action: "account_deleted" });
    assert.deepEqual([record.renewedAt, record.finishedAt], [at(4), null]);
    assert.equal((await log.list("project:p2:scope:production", { limit: 1 }))[0].renewedAt, null, "another owner's is untouched");
    await log.finish(OWNER, gone.id, at(5));
    assert.equal(await log.renew(OWNER, gone.id, at(6), at(0)), false, "a finished deletion is not running");
    assert.equal((await log.list(OWNER, { limit: 1, action: "account_deleted" }))[0].renewedAt, at(4));
  });

  test(`${name}: a deletion whose record lapsed, or that is no longer the subject's newest, is never renewed`, async () => {
    const log = await create();
    const gone = await log.append(OWNER, deletion("s1", 1));
    assert.equal(await log.renew(OWNER, gone.id, at(3), at(2)), false, "last heard of before the bound: taken for over");
    assert.equal(await log.renew(OWNER, gone.id, at(3), at(1)), true, "heard of at the bound: still running");
    assert.equal(await log.renew(OWNER, gone.id, at(9), at(4)), false, "renewed at 3, lapsed by 4");
    assert.equal((await log.list(OWNER, { limit: 1 }))[0].renewedAt, at(3));
    const older = await log.append(OWNER, deletion("s2", 5));
    await log.append(OWNER, deletion("s2", 6));
    assert.equal(await log.renew(OWNER, older.id, at(7), at(0)), false, "a newer deletion of the subject owns it");
  });

  test(`${name}: a lapsed deletion is closed only while it is still lapsed, in one step with its renewals`, async () => {
    const log = await create();
    const gone = await log.append(OWNER, deletion("s1", 1));
    const finishedAt = async () => (await log.list(OWNER, { subject: "s1", action: "account_deleted", limit: 1 }))[0].finishedAt;
    assert.equal(await log.closeLapsed(OWNER, gone.id, at(3), at(1)), false, "heard of at the bound: still running");
    assert.equal(await log.renew(OWNER, gone.id, at(2), at(1)), true);
    assert.equal(await log.closeLapsed(OWNER, gone.id, at(4), at(2)), false, "renewed since: still running");
    assert.equal(await finishedAt(), null, "a running deletion is left as it is");
    assert.equal(await log.closeLapsed(OWNER, gone.id, at(5), at(3)), true, "last heard of before the bound: closed");
    assert.equal(await finishedAt(), at(5));
    assert.equal(await log.closeLapsed(OWNER, gone.id, at(6), at(9)), true, "closed already: closed, its finish kept");
    assert.equal(await finishedAt(), at(5));
    assert.equal(await log.renew(OWNER, gone.id, at(6), at(0)), false, "a closed deletion never runs again");
    // Not a deletion, not an id, another owner's: never closed.
    const viewed = await log.append(OWNER, exported("s1", 7));
    const elsewhere = await log.append("project:p2:scope:production", deletion("s1", 1));
    assert.equal(await log.closeLapsed(OWNER, viewed.id, at(8), at(8)), false);
    assert.equal(await log.closeLapsed(OWNER, "1 OR 1=1", at(8), at(8)), false);
    assert.equal(await log.closeLapsed(OWNER, elsewhere.id, at(8), at(8)), false);
    assert.equal((await log.list("project:p2:scope:production", { limit: 1 }))[0].finishedAt, null, "another owner's is untouched");
    // A renewal and a close at once: exactly one of them takes the record, never both.
    for (let i = 0; i < 10; i++) {
      const racing = await log.append(OWNER, deletion(`r${i}`, 1));
      const [renewed, closed] = await Promise.all([log.renew(OWNER, racing.id, at(2), at(1)), log.closeLapsed(OWNER, racing.id, at(2), at(2))]);
      assert.notEqual(renewed, closed, `round ${i}: renewed ${renewed}, closed ${closed}`);
    }
  });

  test(`${name}: a deletion is recorded only when no other deletion of the subject runs, in one step`, async () => {
    const log = await create();
    const { action: _, ...entry } = deletion("s1", 10);
    const begin = (minute: number, since: number, subject = "s1", owner = OWNER) =>
      log.beginDeletion(owner, { ...entry, subject, at: at(minute) }, at(since));
    // Of two at once, exactly one is recorded.
    const both = await Promise.all([begin(10, 9), begin(10, 9)]);
    assert.equal(both.filter((r) => r !== null).length, 1, JSON.stringify(both));
    const first = both.find((r) => r !== null)!;
    assert.equal(first.action, "account_deleted");
    // While it runs, another is refused and leaves no record.
    assert.equal(await begin(11, 10), null);
    assert.equal((await log.list(OWNER, { subject: "s1", action: "account_deleted", limit: 10 })).length, 1);
    // Another subject, another owner: unaffected.
    assert.ok(await begin(11, 10, "s2"));
    assert.ok(await begin(11, 10, "s1", "project:p2:scope:production"));
    // Renewed, it still runs; lapsed (last heard of before the bound), the next one is recorded.
    assert.equal(await log.renew(OWNER, first.id, at(12), at(10)), true);
    assert.equal(await begin(13, 12), null);
    const next = await begin(20, 13);
    assert.ok(next, "a lapsed deletion no longer holds the subject");
    assert.equal(await log.renew(OWNER, first.id, at(21), at(0)), false, "the lapsed one never gets it back");
    // Finished, the next is recorded at once.
    await log.finish(OWNER, next.id, at(21));
    assert.ok(await begin(21, 20));
  });

  test(`${name}: a deletion recorded before it erased anything takes what it kept when it finishes`, async () => {
    const log = await create();
    const started = await log.append(OWNER, { ...deletion("s1", 1), retained: {} });
    await log.finish(OWNER, started.id, at(2), { legal_obligation: 2 });
    assert.deepEqual((await log.list(OWNER, { limit: 1 }))[0].retained, { legal_obligation: 2 });
    const other = await log.append(OWNER, { ...deletion("s2", 3), retained: { fraud_prevention: 1 } });
    await log.finish(OWNER, other.id, at(4));
    assert.deepEqual((await log.list(OWNER, { limit: 1 }))[0].retained, { fraud_prevention: 1 }, "left as it was when not given");
  });

  test(`${name}: forgetting a subject's exports keeps its deletion record and other subjects`, async () => {
    const log = await create();
    await log.append(OWNER, exported("gone", 1));
    await log.append(OWNER, exported("gone", 2));
    await log.append(OWNER, deletion("gone", 3));
    await log.append(OWNER, exported("stays", 4));
    assert.equal(await log.forgetExports(OWNER, "gone"), 2);
    assert.deepEqual((await log.list(OWNER, { limit: 10 })).map((r) => [r.subject, r.action]), [
      ["stays", "data_exported"],
      ["gone", "account_deleted"],
    ]);
  });

  test(`${name}: pruning removes records older than the cutoff, of every owner, and nothing newer`, async () => {
    const log = await create();
    await log.append(OWNER, exported("old", 1));
    await log.append("project:p2:scope:production", exported("old", 2));
    await log.append(OWNER, deletion("new", 3));
    assert.equal(await log.prune(at(3)), 2);
    assert.deepEqual((await log.list(OWNER, { limit: 10 })).map((r) => r.subject), ["new"]);
    assert.equal((await log.list("project:p2:scope:production", { limit: 10 })).length, 0);
    assert.equal(await log.prune(at(3)), 0);
  });

  test(`${name}: pruning never removes a subject's newest deletion record, which is the generation of the id's live rows`, async () => {
    const log = await create();
    await log.append(OWNER, deletion("again", 1));
    await log.append(OWNER, deletion("again", 2));
    await log.append("project:p2:scope:production", deletion("again", 3));
    // Everything is past the cutoff: only the older deletion of the same owner and subject goes.
    assert.equal(await log.prune(at(10)), 1);
    const left = await log.list(OWNER, { limit: 10 });
    assert.deepEqual(left.map((r) => [r.subject, r.at]), [["again", at(2)]]);
    assert.equal((await log.list("project:p2:scope:production", { limit: 10 })).length, 1);
    assert.equal(await log.prune(at(10)), 0);
  });

  test(`${name}: a sweep larger than one batch removes every old record and still keeps each subject's newest deletion`, async () => {
    // The stores delete in bounded batches (`PRIVACY_PRUNE_BATCH`), never one unbounded DELETE that holds its
    // locks and grows its log for the whole backlog; batching must not stop early or take a kept record.
    const log = await create();
    const old = 2 * PRIVACY_PRUNE_BATCH + 3;
    for (let i = 0; i < old; i++) await log.append(OWNER, exported(`s${i % 7}`, i % 5));
    await log.append(OWNER, deletion("kept", 1));
    await log.append(OWNER, deletion("kept", 2));
    await log.append(OWNER, exported("new", 20));
    assert.equal(await log.prune(at(10)), old + 1);
    assert.deepEqual((await log.list(OWNER, { limit: 10 })).map((r) => [r.subject, r.at]), [["new", at(20)], ["kept", at(2)]]);
    assert.equal(await log.prune(at(10)), 0);
  });
}

/** Every ticket store: one live ticket redeems once, for its own owner and player only, and a player holds a bounded number. */
export function ticketStoreContract(name: string, create: () => Promise<TicketStore> | TicketStore): void {
  const at = (second: number) => new Date(Date.UTC(2026, 10, 17, 12, 0, second)).toISOString();
  const issue = (store: TicketStore, owner: string, player: string, hash: string, max = 10) =>
    store.issue(owner, player, hash, { expiresAt: at(120), now: at(0), max });

  test(`${name}: a ticket redeems exactly once`, async () => {
    const store = await create();
    assert.equal(await issue(store, OWNER, "a", "h1"), true);
    assert.equal(await store.redeem(OWNER, "a", "h1", at(1)), true);
    assert.equal(await store.redeem(OWNER, "a", "h1", at(2)), false);
  });

  test(`${name}: another player, another owner, an unknown hash or an expired ticket never redeems`, async () => {
    const store = await create();
    await issue(store, OWNER, "a", "h1");
    assert.equal(await store.redeem(OWNER, "b", "h1", at(1)), false);
    assert.equal(await store.redeem("project:p1:scope:editor", "a", "h1", at(1)), false);
    assert.equal(await store.redeem("project:p2:scope:production", "a", "h1", at(1)), false);
    assert.equal(await store.redeem(OWNER, "a", "h2", at(1)), false);
    assert.equal(await store.redeem(OWNER, "a", "h1", at(120)), false, "expired at expiresAt");
  });

  test(`${name}: a player holds at most max live tickets; expired ones free their place`, async () => {
    const store = await create();
    assert.equal(await issue(store, OWNER, "a", "h1", 2), true);
    assert.equal(await issue(store, OWNER, "a", "h2", 2), true);
    assert.equal(await issue(store, OWNER, "a", "h3", 2), false);
    assert.equal(await issue(store, OWNER, "b", "h3", 2), true, "another player's count is its own");
    assert.equal(await store.issue(OWNER, "a", "h4", { expiresAt: at(400), now: at(200), max: 2 }), true, "the expired two went");
  });

  test(`${name}: deleteAll removes one player's tickets only`, async () => {
    const store = await create();
    await issue(store, OWNER, "a", "h1");
    await issue(store, OWNER, "b", "h2");
    await store.deleteAll(OWNER, "a");
    assert.equal(await store.redeem(OWNER, "a", "h1", at(1)), false);
    assert.equal(await store.redeem(OWNER, "b", "h2", at(1)), true);
  });

  test(`${name}: concurrent redeems of one ticket succeed once, concurrent issues never pass max`, async () => {
    const store = await create();
    await issue(store, OWNER, "a", "h1");
    const redeemed = await Promise.all(Array.from({ length: 8 }, () => store.redeem(OWNER, "a", "h1", at(1))));
    assert.equal(redeemed.filter(Boolean).length, 1);
    const issued = await Promise.all(Array.from({ length: 8 }, (_, i) => issue(store, OWNER, "c", `c${i}`, 3)));
    assert.equal(issued.filter(Boolean).length, 3);
  });
}

/**
 * Every ban store: one ban per owner and subject, gone once it runs out, never seen or lifted from another owner. A read
 * never writes (a GET of a ban is a read); the rows of bans that ran out are swept by the owner's
 * next ban or lift. `rows` (the owner's rows, whatever their end) is given where the store's rows can be counted.
 */
export function banStoreContract(
  name: string,
  open: () => Promise<{ store: BanStore; rows?: (ownerId: string) => Promise<number> }> | { store: BanStore; rows?: (ownerId: string) => Promise<number> }
): void {
  const create = async () => (await open()).store;
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 24, 12, minute)).toISOString();
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const C = "c".repeat(64);

  test(`${name}: a ban reads back until it runs out; a permanent one never does`, async () => {
    const store = await create();
    assert.equal(await store.get(OWNER, A, at(0)), null, "no ban yet");
    await store.set(OWNER, A, at(10), at(0));
    assert.deepEqual(await store.get(OWNER, A, at(0)), { expiresAt: at(10) });
    assert.deepEqual(await store.get(OWNER, A, at(9)), { expiresAt: at(10) });
    assert.equal(await store.get(OWNER, A, at(10)), null, "ended at expiresAt");
    await store.set(OWNER, B, null, at(0));
    assert.deepEqual(await store.get(OWNER, B, "9999-12-31T23:59:59.999Z"), { expiresAt: null });
  });

  test(`${name}: a second ban replaces the first, longer or shorter, permanent or not`, async () => {
    const store = await create();
    await store.set(OWNER, A, null, at(0));
    await store.set(OWNER, A, at(5), at(0));
    assert.deepEqual(await store.get(OWNER, A, at(0)), { expiresAt: at(5) });
    await store.set(OWNER, A, at(30), at(0));
    assert.deepEqual(await store.get(OWNER, A, at(0)), { expiresAt: at(30) });
    await store.set(OWNER, A, null, at(0));
    assert.deepEqual(await store.get(OWNER, A, at(0)), { expiresAt: null });
  });

  test(`${name}: extend sets a ban or makes it longer, and never shortens one in force`, async () => {
    const store = await create();
    await store.extend(OWNER, A, at(10), at(0));
    assert.deepEqual(await store.get(OWNER, A, at(0)), { expiresAt: at(10) }, "none yet: set");
    await store.extend(OWNER, A, at(5), at(0));
    assert.deepEqual(await store.get(OWNER, A, at(0)), { expiresAt: at(10) }, "a shorter one changes nothing");
    await store.extend(OWNER, A, at(30), at(0));
    assert.deepEqual(await store.get(OWNER, A, at(0)), { expiresAt: at(30) });
    await store.extend(OWNER, A, at(50), at(40));
    assert.deepEqual(await store.get(OWNER, A, at(40)), { expiresAt: at(50) }, "one that ran out does not count");
    await store.extend(OWNER, A, null, at(40));
    assert.deepEqual(await store.get(OWNER, A, at(40)), { expiresAt: null });
    await store.extend(OWNER, A, at(59), at(40));
    assert.deepEqual(await store.get(OWNER, A, at(40)), { expiresAt: null }, "a permanent ban stays permanent");
    // At the same moment, in any order: the longest one stands.
    await Promise.all([at(20), null, at(30)].map((end) => store.extend(OWNER, B, end, at(0))));
    assert.deepEqual(await store.get(OWNER, B, at(0)), { expiresAt: null });
  });

  test(`${name}: lift ends a ban in force, and says false for none or one that ran out`, async () => {
    const store = await create();
    assert.equal(await store.lift(OWNER, A, at(0)), false);
    await store.set(OWNER, A, at(10), at(0));
    assert.equal(await store.lift(OWNER, A, at(0)), true);
    assert.equal(await store.get(OWNER, A, at(0)), null);
    assert.equal(await store.lift(OWNER, A, at(0)), false, "lifted once");
    await store.set(OWNER, A, at(10), at(0));
    assert.equal(await store.lift(OWNER, A, at(20)), false, "it had run out");
    assert.equal(await store.get(OWNER, A, at(0)), null, "and its row went with the lift");
  });

  test(`${name}: reading a ban that ran out writes nothing; the owner's next ban or lift sweeps it`, async (t) => {
    const { store, rows } = await open();
    if (!rows) return t.skip("rows cannot be counted here");
    const OTHER = "project:p2:scope:production";
    await store.set(OWNER, A, at(10), at(0));
    await store.set(OWNER, B, null, at(0));
    await store.set(OTHER, A, at(10), at(0));
    for (let i = 0; i < 3; i++) assert.equal(await store.get(OWNER, A, at(20)), null, "ran out");
    assert.equal(await rows(OWNER), 2, "a read never removes a row, even of a ban that ran out");
    await store.set(OWNER, C, at(30), at(20));
    assert.equal(await rows(OWNER), 2, "the ban that ran out went with the owner's next ban; B and C are in force");
    assert.equal(await rows(OTHER), 1, "never another owner's");
    assert.deepEqual(await store.get(OWNER, B, at(20)), { expiresAt: null });
    assert.deepEqual(await store.get(OWNER, C, at(20)), { expiresAt: at(30) });
    await store.set(OWNER, A, at(25), at(20));
    assert.equal(await store.lift(OWNER, B, at(40)), true, "a lift sweeps too");
    assert.equal(await rows(OWNER), 0, "A and C had run out, B was lifted");
  });

  test(`${name}: another subject, another scope and another project neither see nor lift a ban`, async () => {
    const store = await create();
    await store.set(OWNER, A, null, at(0));
    for (const owner of ["project:p1:scope:editor", "project:p2:scope:production"]) {
      assert.equal(await store.get(owner, A, at(0)), null, owner);
      assert.equal(await store.lift(owner, A, at(0)), false, owner);
      await store.set(owner, A, at(1), at(0));
    }
    assert.equal(await store.get(OWNER, B, at(0)), null);
    assert.equal(await store.lift(OWNER, B, at(0)), false);
    assert.deepEqual(await store.get(OWNER, A, at(5)), { expiresAt: null }, "untouched by the others' bans running out");
    assert.equal(await store.get("project:p1:scope:editor", A, at(5)), null, "theirs ran out on its own");
  });
}

/** Every friend store: two rows per relationship, blocks that are never revealed, limits per side, both sides deleted. */
export function friendStoreContract(name: string, create: () => Promise<FriendStore> | FriendStore): void {
  const LIMITS: FriendLimits = { maxFriends: 10, maxIncoming: 10, maxFollowing: 10, maxBlocked: 10 };
  let second = 0;
  const write = (store: FriendStore, player: string, other: string, change: FriendWrite, options: { limits?: FriendLimits; writeId?: string; owner?: string } = {}) =>
    store.write(options.owner ?? OWNER, player, other, change, {
      at: new Date(Date.UTC(2026, 10, 18, 12, 0, second++)).toISOString(),
      limits: options.limits ?? LIMITS,
      other: {},
      ...(options.writeId ? { writeId: options.writeId } : {}),
    });
  const sides = async (store: FriendStore, owner = OWNER, ...players: string[]) =>
    Object.fromEntries(await Promise.all(players.map(async (p) => [p, (await store.list(owner, p)).map((e) => `${e.playerId}:${e.state}`)])));

  test(`${name}: a request is a row on each side; asking back or accepting makes both friends`, async () => {
    const store = await create();
    const sent = await write(store, "a", "b", "request");
    assert.equal(sent.ok && sent.entry.state, "outgoing");
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: ["b:outgoing"], b: ["a:incoming"] });
    const again = await write(store, "a", "b", "request");
    assert.equal(again.ok && again.entry.state, "outgoing", "asking twice changes nothing");
    const back = await write(store, "b", "a", "request");
    assert.equal(back.ok && back.entry.state, "friends", "asking someone who asked you is accepting");
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: ["b:friends"], b: ["a:friends"] });

    await write(store, "c", "a", "request");
    const accepted = await write(store, "a", "c", "accept");
    assert.equal(accepted.ok && accepted.entry.state, "friends");
    assert.deepEqual(await sides(store, OWNER, "a", "c"), { a: ["b:friends", "c:friends"], c: ["a:friends"] });
    const friendsAgain = await write(store, "a", "c", "request");
    assert.equal(friendsAgain.ok && friendsAgain.entry.state, "friends", "asking a friend changes nothing");
  });

  test(`${name}: only a request the other made can be accepted`, async () => {
    const store = await create();
    assert.deepEqual(await write(store, "a", "b", "accept"), { ok: false, reason: "not_found" });
    await write(store, "a", "b", "request");
    assert.deepEqual(await write(store, "a", "b", "accept"), { ok: false, reason: "not_found" }, "not one's own request");
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: ["b:outgoing"], b: ["a:incoming"] });
  });

  test(`${name}: a block drops both sides, and the one blocked is never told`, async () => {
    const store = await create();
    await write(store, "a", "b", "request");
    await write(store, "b", "a", "accept");
    const blocked = await write(store, "b", "a", "block");
    assert.equal(blocked.ok && blocked.entry.state, "blocked");
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: [], b: ["a:blocked"] });

    // The one blocked asks: answered like any request, but nothing reaches the one who blocked.
    const asked = await write(store, "a", "b", "request");
    assert.equal(asked.ok && asked.entry.state, "outgoing");
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: ["b:outgoing"], b: ["a:blocked"] });
    // The one who blocked cannot ask or accept while the block stands: their own block, so they are told.
    assert.deepEqual(await write(store, "b", "a", "request"), { ok: false, reason: "blocked" });
    assert.deepEqual(await write(store, "b", "a", "accept"), { ok: false, reason: "blocked" });

    // Blocking back leaves the other's block where it is.
    await write(store, "a", "b", "block");
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: ["b:blocked"], b: ["a:blocked"] });
  });

  test(`${name}: remove ends a friendship or a request on both sides; unblock lifts only the block`, async () => {
    const store = await create();
    await write(store, "a", "b", "request");
    assert.equal(await store.remove(OWNER, "b", "a", "remove"), true, "declining");
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: [], b: [] });
    assert.equal(await store.remove(OWNER, "b", "a", "remove"), false);

    await write(store, "a", "b", "request");
    await write(store, "b", "a", "accept");
    assert.equal(await store.remove(OWNER, "a", "b", "remove"), true, "unfriending");
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: [], b: [] });

    await write(store, "a", "b", "block");
    assert.equal(await store.remove(OWNER, "a", "b", "remove"), false, "remove never lifts a block");
    assert.equal(await store.remove(OWNER, "b", "a", "unblock"), false, "the other cannot lift it");
    assert.equal(await store.remove(OWNER, "a", "b", "unblock"), true);
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: [], b: [] });
  });

  // A player's count is their `friends` plus `outgoing` rows. Only the side that gains a row of those gains a
  // count: the one asking (a new `outgoing`), or the one accepting (`incoming` becomes `friends`). The other
  // side's `outgoing` becoming `friends` was already counted.
  test(`${name}: the friend limit counts friends and requests sent, and holds for whoever gains one`, async () => {
    const store = await create();
    const small: FriendLimits = { maxFriends: 2, maxIncoming: 10, maxFollowing: 10, maxBlocked: 10 };
    assert.equal((await write(store, "a", "b", "request", { limits: small })).ok, true);
    assert.equal((await write(store, "a", "c", "request", { limits: small })).ok, true);
    assert.deepEqual(await write(store, "a", "d", "request", { limits: small }), { ok: false, reason: "friend_limit" });
    assert.equal((await write(store, "a", "b", "request", { limits: small })).ok, true, "asking again adds no row");
    // b accepting a turns a's outgoing row into friends: a still holds two.
    assert.equal((await write(store, "b", "a", "accept", { limits: small })).ok, true);
    // e asks a: a is full and cannot accept, by accepting or by asking back.
    assert.equal((await write(store, "e", "a", "request", { limits: small })).ok, true);
    assert.deepEqual(await write(store, "a", "e", "accept", { limits: small }), { ok: false, reason: "friend_limit" });
    assert.deepEqual(await write(store, "a", "e", "request", { limits: small }), { ok: false, reason: "friend_limit" });
    assert.deepEqual(await sides(store, OWNER, "a", "e"), { a: ["b:friends", "c:outgoing", "e:incoming"], e: ["a:outgoing"] });
    // a makes room; now it can.
    assert.equal(await store.remove(OWNER, "a", "c", "remove"), true);
    assert.equal((await write(store, "a", "e", "accept", { limits: small })).ok, true);
  });

  test(`${name}: requests waiting for a player are bounded, and so are their blocks`, async () => {
    const store = await create();
    const small: FriendLimits = { maxFriends: 10, maxIncoming: 1, maxFollowing: 10, maxBlocked: 1 };
    assert.equal((await write(store, "a", "b", "request", { limits: small })).ok, true);
    // b's requests are full: c's waits on c's side, answered like any request (it never depends on b's side).
    const waiting = await write(store, "c", "b", "request", { limits: small });
    assert.equal(waiting.ok && waiting.entry.state, "outgoing");
    assert.deepEqual(await sides(store, OWNER, "b", "c"), { b: ["a:incoming"], c: ["b:outgoing"] });
    assert.equal((await write(store, "b", "a", "accept", { limits: small })).ok, true);
    assert.equal((await write(store, "c", "b", "request", { limits: small })).ok, true, "accepting freed the place");
    assert.deepEqual(await sides(store, OWNER, "b"), { b: ["a:friends", "c:incoming"] }, "asking again delivers it");
    assert.equal((await write(store, "d", "e", "block", { limits: small })).ok, true);
    assert.equal((await write(store, "d", "e", "block", { limits: small })).ok, true, "blocking again adds no row");
    assert.deepEqual(await write(store, "d", "f", "block", { limits: small }), { ok: false, reason: "blocked_limit" });
  });

  test(`${name}: another owner's rows are its own`, async () => {
    const store = await create();
    await write(store, "a", "b", "request");
    await write(store, "a", "b", "block", { owner: "project:p1:scope:editor" });
    await write(store, "b", "a", "request", { owner: "project:p2:scope:production" });
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: ["b:outgoing"], b: ["a:incoming"] });
    assert.deepEqual(await sides(store, "project:p1:scope:editor", "a", "b"), { a: ["b:blocked"], b: [] });
    await store.deleteAll(OWNER, "a", { subject: "subject-a", maxKept: 10 });
    assert.deepEqual(await sides(store, "project:p1:scope:editor", "a"), { a: ["b:blocked"] });
    assert.deepEqual(await sides(store, "project:p2:scope:production", "a", "b"), { a: ["b:incoming"], b: ["a:outgoing"] });
  });

  test(`${name}: deleteAll removes the player's rows and every row about them; others' blocks of them are kept by subject only`, async () => {
    const store = await create();
    await write(store, "a", "b", "request");
    await write(store, "c", "a", "request");
    await write(store, "a", "c", "accept");
    await write(store, "d", "a", "block");
    await write(store, "a", "e", "block");
    await write(store, "b", "c", "request");
    await store.deleteAll(OWNER, "a", { subject: "subject-a", maxKept: 10 });
    assert.deepEqual(await sides(store, OWNER, "a", "b", "c", "d", "e"), { a: [], b: ["c:outgoing"], c: ["b:incoming"], d: [], e: [] }, "no row names a");
    assert.equal(await store.keptBlocks(OWNER, "d"), 1, "d's block of a is kept, without a's id");
    assert.equal(await store.keptBlocks(OWNER, "a"), 0);
    assert.equal(await store.keptBlocks(OWNER, "e"), 0, "a's own block of e went with a");
    await store.deleteAll(OWNER, "a", { subject: "subject-a", maxKept: 10 });
    assert.equal(await store.keptBlocks(OWNER, "d"), 1, "a second pass keeps nothing twice");
  });

  test(`${name}: a kept block applies to whoever comes back under the id, and becomes the blocker's block again`, async () => {
    const store = await create();
    const as = (player: string, other: string, change: FriendWrite) =>
      store.write(OWNER, player, other, change, { at: "2026-11-18T13:00:00.000Z", limits: LIMITS, other: {}, subjects: { player: `subject-${player}` }, writeId: "w9" });
    await write(store, "d", "a", "block");
    await store.deleteAll(OWNER, "a", { subject: "subject-a", maxKept: 10 });

    // The new account under a's id asks d: answered like any request, never reaching d, and d's block is back.
    const asked = await as("a", "d", "request");
    assert.equal(asked.ok && asked.entry.state, "outgoing");
    assert.deepEqual(await sides(store, OWNER, "a", "d"), { a: ["d:outgoing"], d: ["a:blocked"] });
    assert.equal(await store.keptBlocks(OWNER, "d"), 0, "it is a block row again, so d can see and lift it");
    await store.deleteWrittenBy(OWNER, "a", "w9", "both");
    assert.deepEqual(await sides(store, OWNER, "d"), { d: ["a:blocked"] }, "a late request never removes a block it brought back");

    // The blocker's own write never brings it back: answered as for any id, so whether this id was the account they
    // blocked is not theirs to learn. When the id's account deals with them, the block is back and ends the rest.
    await store.deleteAll(OWNER, "a", { subject: "subject-a", maxKept: 10 });
    const asking = await as("d", "a", "request");
    assert.equal(asking.ok && asking.entry.state, "outgoing");
    assert.equal(await store.keptBlocks(OWNER, "d"), 1);
    const answer = await as("a", "d", "accept");
    assert.deepEqual(answer, { ok: false, reason: "not_found" });
    assert.deepEqual(await sides(store, OWNER, "a", "d"), { a: [], d: ["a:blocked"] });
    await store.deleteAll(OWNER, "a", { subject: "subject-a", maxKept: 10 });
    assert.equal(await store.remove(OWNER, "d", "a", "unblock", { otherSubject: "subject-a" }), true);
    assert.equal(await store.keptBlocks(OWNER, "d"), 0);
    const free = await as("a", "d", "request");
    assert.equal(free.ok && free.entry.state, "outgoing");
    assert.deepEqual(await sides(store, OWNER, "d"), { d: ["a:incoming"] }, "unblocked: the request reaches d");
  });

  test(`${name}: kept blocks are bounded per blocker and go with the blocker's own account`, async () => {
    const store = await create();
    for (const [i, victim] of ["x1", "x2", "x3"].entries()) {
      await store.write(OWNER, "d", victim, "block", { at: `2026-11-18T12:00:0${i}.000Z`, limits: LIMITS, other: {} });
      await store.deleteAll(OWNER, victim, { subject: `subject-${victim}`, maxKept: 2 });
    }
    assert.equal(await store.keptBlocks(OWNER, "d"), 2);
    // The oldest (x1) went: x1 coming back is not blocked; x3 is.
    const back1 = await store.write(OWNER, "x1", "d", "request", { at: "2026-11-18T13:00:00.000Z", limits: LIMITS, other: {}, subjects: { player: "subject-x1" } });
    assert.ok(back1.ok);
    assert.deepEqual(await sides(store, OWNER, "d"), { d: ["x1:incoming"] });
    await store.deleteAll(OWNER, "d", { subject: "subject-d", maxKept: 2 });
    assert.equal(await store.keptBlocks(OWNER, "d"), 0);
    await store.write(OWNER, "x3", "d", "request", { at: "2026-11-18T13:00:00.000Z", limits: LIMITS, other: {}, subjects: { player: "subject-x3" } });
    assert.deepEqual(await sides(store, OWNER, "d"), { d: ["x3:incoming"] }, "d's kept blocks went with d");
  });

  test(`${name}: deleteWrittenBy removes what one write left on either side of the player, and nothing since`, async () => {
    const store = await create();
    await write(store, "a", "b", "request", { writeId: "w1" });
    await write(store, "c", "a", "request", { writeId: "w2" });
    await write(store, "d", "e", "request", { writeId: "w1" });
    await store.deleteWrittenBy(OWNER, "b", "w1", "both");
    assert.deepEqual(await sides(store, OWNER, "a", "b", "c", "d"), { a: ["c:incoming"], b: [], c: ["a:outgoing"], d: ["e:outgoing"] });
    // Accepted since by another write: no longer w2's on either side.
    await write(store, "a", "c", "accept", { writeId: "w3" });
    await store.deleteWrittenBy(OWNER, "a", "w2", "both");
    assert.deepEqual(await sides(store, OWNER, "a", "c"), { a: ["c:friends"], c: ["a:friends"] });
  });

  test(`${name}: concurrent requests never pass a limit`, async () => {
    const store = await create();
    const small: FriendLimits = { maxFriends: 3, maxIncoming: 3, maxFollowing: 3, maxBlocked: 3 };
    const sent = await Promise.all(Array.from({ length: 8 }, (_, i) => write(store, "a", `o${i}`, "request", { limits: small })));
    assert.equal(sent.filter((r) => r.ok).length, 3);
    // Every sender is answered alike; only three requests reach b, the rest wait on their senders' sides.
    const received = await Promise.all(Array.from({ length: 8 }, (_, i) => write(store, `s${i}`, "b", "request", { limits: small })));
    assert.equal(received.filter((r) => r.ok).length, 8);
    assert.equal((await store.list(OWNER, "b")).length, 3);
    const followed = await Promise.all(Array.from({ length: 8 }, (_, i) => write(store, "c", `f${i}`, "follow", { limits: small })));
    assert.equal(followed.filter((r) => r.ok).length, 3);
  });

  test(`${name}: a follow is one row on the follower's side; the one followed lists followers, never a row of their own`, async () => {
    const store = await create();
    const followed = await write(store, "a", "s", "follow");
    assert.equal(followed.ok && followed.entry.state, "following");
    await write(store, "b", "s", "follow");
    await write(store, "c", "s", "request");
    assert.deepEqual(await sides(store, OWNER, "a", "s"), { a: ["s:following"], s: ["c:incoming"] });
    assert.deepEqual((await store.followers(OWNER, "s", { limit: 10 })).map((f) => f.playerId), ["a", "b"]);
    assert.deepEqual((await store.followers(OWNER, "s", { limit: 1 })).map((f) => f.playerId), ["a"]);
    assert.deepEqual((await store.followers(OWNER, "s", { limit: 10, after: "a" })).map((f) => f.playerId), ["b"]);
    assert.deepEqual(await store.followers("project:p1:scope:editor", "s", { limit: 10 }), []);
    const again = await write(store, "a", "s", "follow");
    assert.equal(again.ok && again.entry.since, followed.ok && followed.entry.since, "following again changes nothing");
    // Asking to be friends replaces a follow with a request; a friend is never also a follow.
    await write(store, "a", "s", "request");
    assert.deepEqual(await sides(store, OWNER, "a"), { a: ["s:outgoing"] });
    await write(store, "s", "a", "accept");
    const friendFollow = await write(store, "a", "s", "follow");
    assert.equal(friendFollow.ok && friendFollow.entry.state, "friends");
    assert.deepEqual((await store.followers(OWNER, "s", { limit: 10 })).map((f) => f.playerId), ["b"]);
  });

  test(`${name}: following someone who asked you first is refused; their request is answered first`, async () => {
    const store = await create();
    await write(store, "a", "b", "request");
    assert.deepEqual(await write(store, "b", "a", "follow"), { ok: false, reason: "request_waiting" });
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: ["b:outgoing"], b: ["a:incoming"] });
  });

  test(`${name}: unfollowing and removing a follower each end one follow, never the other way's or a friendship`, async () => {
    const store = await create();
    await write(store, "a", "s", "follow");
    await write(store, "s", "a", "follow");
    assert.equal(await store.remove(OWNER, "a", "s", "remove"), false, "ending a friendship leaves follows alone");
    assert.equal(await store.remove(OWNER, "a", "s", "unfollow"), true);
    assert.deepEqual(await sides(store, OWNER, "a", "s"), { a: [], s: ["a:following"] }, "s still follows a");
    assert.equal(await store.remove(OWNER, "a", "s", "unfollow"), false);
    assert.equal(await store.remove(OWNER, "a", "s", "follower"), true, "a removes s as a follower");
    assert.deepEqual(await sides(store, OWNER, "a", "s"), { a: [], s: [] });
    await write(store, "a", "s", "request");
    await write(store, "s", "a", "accept");
    assert.equal(await store.remove(OWNER, "a", "s", "unfollow"), false, "a friend is not a follow");
    assert.equal(await store.remove(OWNER, "s", "a", "follower"), false);
    assert.deepEqual(await sides(store, OWNER, "a"), { a: ["s:friends"] });
  });

  test(`${name}: a block ends a follow, and hides the blocked follower's new follows`, async () => {
    const store = await create();

    await write(store, "a", "s", "follow");
    await write(store, "s", "a", "block");
    assert.deepEqual(await sides(store, OWNER, "a", "s"), { a: [], s: ["a:blocked"] });
    const blockedFollow = await write(store, "a", "s", "follow");
    assert.equal(blockedFollow.ok && blockedFollow.entry.state, "following", "the same answer as any follow");
    assert.deepEqual(await store.followers(OWNER, "s", { limit: 10 }), [], "but s never sees it");
    assert.deepEqual(await write(store, "s", "a", "follow"), { ok: false, reason: "blocked" });
  });

  test(`${name}: follows have their own limit, and deleteAll removes them both ways`, async () => {
    const store = await create();
    const small: FriendLimits = { maxFriends: 10, maxIncoming: 10, maxFollowing: 1, maxBlocked: 10 };
    assert.equal((await write(store, "a", "b", "follow", { limits: small })).ok, true);
    assert.deepEqual(await write(store, "a", "c", "follow", { limits: small }), { ok: false, reason: "following_limit" });
    assert.equal((await write(store, "a", "c", "request", { limits: small })).ok, true, "requests are counted apart");
    await write(store, "d", "a", "follow");
    await store.deleteAll(OWNER, "a", { subject: "subject-a", maxKept: 10 });
    assert.deepEqual(await sides(store, OWNER, "a", "d"), { a: [], d: [] });
    assert.deepEqual(await store.followers(OWNER, "b", { limit: 10 }), []);
  });

  test(`${name}: a request keeps the follow it replaced on either side; taken back or declined, the follow is back`, async () => {
    const store = await create();
    // s follows a; a asks s; a takes it back.
    await write(store, "s", "a", "follow");
    await write(store, "a", "s", "request");
    assert.deepEqual(await sides(store, OWNER, "a", "s"), { a: ["s:outgoing"], s: ["a:incoming"] });
    assert.equal(await store.remove(OWNER, "a", "s", "remove"), true);
    assert.deepEqual(await sides(store, OWNER, "a", "s"), { a: [], s: ["a:following"] });
    // a follows s too, asks, and s declines: both follows are back.
    await write(store, "a", "s", "follow");
    await write(store, "a", "s", "request");
    assert.equal(await store.remove(OWNER, "s", "a", "remove"), true);
    assert.deepEqual(await sides(store, OWNER, "a", "s"), { a: ["s:following"], s: ["a:following"] });
    // Accepted: friends, and the follows are part of it; ending it ends them too.
    await write(store, "a", "s", "request");
    await write(store, "s", "a", "accept");
    assert.equal(await store.remove(OWNER, "a", "s", "remove"), true);
    assert.deepEqual(await sides(store, OWNER, "a", "s"), { a: [], s: [] });
    // Unfollowing while the request waits: the request stays, and the follow does not come back.
    await write(store, "s", "a", "follow");
    await write(store, "a", "s", "request");
    assert.equal(await store.remove(OWNER, "s", "a", "unfollow"), true);
    assert.deepEqual(await sides(store, OWNER, "a", "s"), { a: ["s:outgoing"], s: ["a:incoming"] });
    assert.equal(await store.remove(OWNER, "a", "s", "remove"), true);
    assert.deepEqual(await sides(store, OWNER, "a", "s"), { a: [], s: [] });
    // A follow kept under a request counts toward the follow limit.
    const one: FriendLimits = { maxFriends: 10, maxIncoming: 10, maxFollowing: 1, maxBlocked: 10 };
    await write(store, "s", "a", "follow", { limits: one });
    await write(store, "a", "s", "request", { limits: one });
    assert.deepEqual(await write(store, "s", "b", "follow", { limits: one }), { ok: false, reason: "following_limit" });
  });

  test(`${name}: kept blocks count toward the block limit`, async () => {
    const store = await create();
    const two: FriendLimits = { maxFriends: 10, maxIncoming: 10, maxFollowing: 10, maxBlocked: 2 };
    await write(store, "d", "x1", "block", { limits: two });
    await write(store, "d", "x2", "block", { limits: two });
    await store.deleteAll(OWNER, "x1", { subject: "subject-x1", maxKept: 2 });
    assert.deepEqual(await write(store, "d", "x3", "block", { limits: two }), { ok: false, reason: "blocked_limit" });
    assert.equal(await store.remove(OWNER, "d", "x1", "unblock", { otherSubject: "subject-x1" }), true);
    assert.equal((await write(store, "d", "x3", "block", { limits: two })).ok, true);
  });

  test(`${name}: with the other's side closed (their account is going), only the player's own side is written`, async () => {
    const store = await create();
    await write(store, "b", "a", "request");
    await write(store, "b", "c", "block");
    const closed = (player: string, other: string, change: FriendWrite) =>
      store.write(OWNER, player, other, change, { at: "2026-11-18T13:00:00.000Z", limits: LIMITS, other: {}, otherGone: true });
    assert.deepEqual(await closed("a", "b", "accept"), { ok: false, reason: "not_found" }, "nothing of theirs is read either");
    const asked = await closed("c", "b", "request");
    assert.equal(asked.ok && asked.entry.state, "outgoing");
    assert.deepEqual(await sides(store, OWNER, "b", "c"), { b: ["a:outgoing", "c:blocked"], c: ["b:outgoing"] });
    assert.equal(await store.remove(OWNER, "a", "b", "remove", { otherGone: true }), true, "removing still removes both");
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: [], b: ["c:blocked"] });
  });

  test(`${name}: deleteWrittenBy with own removes only the player's own rows that one write left`, async () => {
    const store = await create();
    await write(store, "a", "b", "request", { writeId: "w1" });
    await store.deleteWrittenBy(OWNER, "b", "w1", "own");
    assert.deepEqual(await sides(store, OWNER, "a", "b"), { a: ["b:outgoing"], b: [] });
  });

  test(`${name}: taking back a request while it is accepted never leaves the two friends`, async () => {
    const store = await create();
    for (let i = 0; i < 25; i++) {
      const [a, b] = [`ra${i}`, `rb${i}`];
      await write(store, a, b, "request");
      const [removed] = await Promise.all([store.remove(OWNER, a, b, "remove"), write(store, b, a, "accept")]);
      assert.equal(removed, true);
      assert.deepEqual(await sides(store, OWNER, a, b), { [a]: [], [b]: [] }, `round ${i}`);
    }
    // Both taking it back at once, and one blocking while the other ends it: none waits on the other forever.
    for (let i = 0; i < 10; i++) {
      const [a, b] = [`da${i}`, `db${i}`];
      await write(store, a, b, "request");
      await write(store, b, a, "accept");
      await Promise.all([store.remove(OWNER, a, b, "remove"), store.remove(OWNER, b, a, "remove"), write(store, a, b, "block"), store.deleteAll(OWNER, b, { subject: `s-${b}`, maxKept: 10 })]);
    }
  });

  const at = "2026-11-18T12:00:00.000Z";

  test(`${name}: a friend code is the player's own, found by the exact code within the owner only`, async () => {
    const store = await create();
    assert.equal(await store.code(OWNER, "a"), null);
    assert.equal(await store.setCode(OWNER, "a", "AAAAABBBBB", { at }), true);
    assert.equal(await store.code(OWNER, "a"), "AAAAABBBBB");
    assert.equal(await store.findCode(OWNER, "AAAAABBBBB"), "a");
    assert.equal(await store.findCode(OWNER, "AAAAABBBBC"), null);
    assert.equal(await store.findCode(OWNER, "AAAAA"), null);
    assert.equal(await store.findCode("project:p2:scope:production", "AAAAABBBBB"), null);
    assert.equal(await store.code("project:p2:scope:production", "a"), null);
  });

  test(`${name}: a new code replaces the player's old one, which then finds nobody`, async () => {
    const store = await create();
    await store.setCode(OWNER, "a", "AAAAABBBBB", { at });
    assert.equal(await store.setCode(OWNER, "a", "CCCCCDDDDD", { at }), true);
    assert.equal(await store.code(OWNER, "a"), "CCCCCDDDDD");
    assert.equal(await store.findCode(OWNER, "AAAAABBBBB"), null);
    assert.equal(await store.findCode(OWNER, "CCCCCDDDDD"), "a");
  });

  test(`${name}: a code another player of the owner holds is refused and nothing changes; another owner's is free`, async () => {
    const store = await create();
    await store.setCode(OWNER, "a", "AAAAABBBBB", { at });
    await store.setCode(OWNER, "b", "CCCCCDDDDD", { at });
    assert.equal(await store.setCode(OWNER, "b", "AAAAABBBBB", { at }), false);
    assert.deepEqual([await store.code(OWNER, "a"), await store.code(OWNER, "b")], ["AAAAABBBBB", "CCCCCDDDDD"]);
    assert.equal(await store.setCode("project:p2:scope:production", "z", "AAAAABBBBB", { at }), true);
    // Two players drawing the same code at once: one gets it.
    const both = await Promise.all([store.setCode(OWNER, "c", "EEEEEFFFFF", { at }), store.setCode(OWNER, "d", "EEEEEFFFFF", { at })]);
    assert.deepEqual(both.sort(), [false, true]);
  });

  test(`${name}: claimCode gives a code only to a player without one; two first claims at once leave one code, and both callers get it`, async () => {
    const store = await create();
    assert.equal(await store.claimCode(OWNER, "a", "AAAAABBBBB", { at, writeId: "w1" }), "AAAAABBBBB");
    assert.equal(await store.claimCode(OWNER, "a", "CCCCCDDDDD", { at, writeId: "w2" }), "AAAAABBBBB", "the code held is answered");
    assert.equal(await store.code(OWNER, "a"), "AAAAABBBBB");
    assert.equal(await store.findCode(OWNER, "CCCCCDDDDD"), null, "the losing code was never stored");
    await store.deleteWrittenBy(OWNER, "a", "w2", "own");
    assert.equal(await store.code(OWNER, "a"), "AAAAABBBBB", "the claim that changed nothing left nothing to remove");
    assert.equal(await store.claimCode(OWNER, "b", "AAAAABBBBB", { at }), null, "another player's code: draw again");
    assert.equal(await store.code(OWNER, "b"), null);
    assert.equal(await store.claimCode("project:p2:scope:production", "a", "EEEEEFFFFF", { at }), "EEEEEFFFFF", "another owner's player");

    for (let round = 0; round < 5; round++) {
      const player = `racer${round}`;
      const [one, two] = [`GGGGG${round}AAAA`, `HHHHH${round}BBBB`];
      const answers = await Promise.all([store.claimCode(OWNER, player, one, { at, writeId: "x" }), store.claimCode(OWNER, player, two, { at, writeId: "y" })]);
      const held = await store.code(OWNER, player);
      assert.ok(held !== null);
      assert.deepEqual(answers, [held, held], "both callers get the code that is stored");
      const found = await Promise.all([store.findCode(OWNER, one), store.findCode(OWNER, two)]);
      assert.deepEqual(found.filter((p) => p !== null), [player], "one code, never two");
    }

    // A reset still replaces.
    assert.equal(await store.setCode(OWNER, "a", "JJJJJKKKKK", { at }), true);
    assert.equal(await store.code(OWNER, "a"), "JJJJJKKKKK");
    // A late claim is removed by its write id like a set.
    assert.equal(await store.claimCode(OWNER, "c", "MMMMMNNNNN", { at, writeId: "late" }), "MMMMMNNNNN");
    await store.deleteWrittenBy(OWNER, "c", "late", "both");
    assert.equal(await store.code(OWNER, "c"), null);
  });

  test(`${name}: a deleted account's code goes with it, and a late write's code is removed while still that write's`, async () => {
    const store = await create();
    await store.setCode(OWNER, "a", "AAAAABBBBB", { at });
    await store.deleteAll(OWNER, "a", { subject: "s-a", maxKept: 10 });
    assert.equal(await store.code(OWNER, "a"), null);
    assert.equal(await store.findCode(OWNER, "AAAAABBBBB"), null);

    await store.setCode(OWNER, "b", "CCCCCDDDDD", { at, writeId: "late" });
    await store.deleteWrittenBy(OWNER, "b", "other-write", "both");
    assert.equal(await store.code(OWNER, "b"), "CCCCCDDDDD");
    await store.deleteWrittenBy(OWNER, "b", "late", "own");
    assert.equal(await store.code(OWNER, "b"), null);
    // Replaced since by another write: no longer the late one's.
    await store.setCode(OWNER, "c", "EEEEEFFFFF", { at, writeId: "late" });
    await store.setCode(OWNER, "c", "GGGGGHHHHH", { at, writeId: "next" });
    await store.deleteWrittenBy(OWNER, "c", "late", "both");
    assert.equal(await store.code(OWNER, "c"), "GGGGGHHHHH");
  });
}

/** Every configuration history: per owner, listed across several owners newest first, paged, and bounded per owner. */
export function configLogContract(name: string, create: () => Promise<ConfigLog> | ConfigLog): void {
  const PUBLISHER = "publisher:acme:scope:production";
  const change = (minute: number, key: string | null = null) => ({
    area: key === null ? ("policy" as const) : ("publisher_data" as const),
    action: key === null ? ("replaced" as const) : ("written" as const),
    key,
    projectId: "p1",
    actorKind: "dashboard" as const,
    actorLabel: "Ada",
    at: new Date(Date.UTC(2026, 10, 16, 12, minute)).toISOString(),
  });

  test(`${name}: records read back newest first across the owners asked for, exactly as written`, async () => {
    const log = await create();
    const first = await log.append(OWNER, change(1), 100);
    const second = await log.append(PUBLISHER, change(2, "news"), 100);
    const third = await log.append(OWNER, change(3), 100);
    assert.deepEqual(await log.list([OWNER, PUBLISHER], { limit: 10 }), [third, second, first]);
    assert.deepEqual(await log.list([PUBLISHER], { limit: 10 }), [second]);
  });

  test(`${name}: another owner's records are never listed`, async () => {
    const log = await create();
    await log.append("project:p2:scope:production", change(1), 100);
    await log.append("project:p1:scope:editor", change(1), 100);
    await log.append("publisher:rival:scope:production", change(1, "news"), 100);
    assert.deepEqual(await log.list([OWNER, PUBLISHER], { limit: 10 }), []);
  });

  test(`${name}: the owners with a history under one prefix, each once, sorted, bounded, and none of another prefix`, async () => {
    const log = await create();
    for (const owner of ["project:p1:scope:production", "project:p1:scope:editor", "project:p1:scope:editor",
      "project:p10:scope:qa", "project:p2:scope:staging", "publisher:p1:scope:x", "project:p1:scope:a_%"]) {
      await log.append(owner, change(1), 100);
    }
    assert.deepEqual(await log.ownersWithPrefix("project:p1:scope:", 10),
      ["project:p1:scope:a_%", "project:p1:scope:editor", "project:p1:scope:production"]);
    assert.deepEqual(await log.ownersWithPrefix("project:p1:scope:", 2), ["project:p1:scope:a_%", "project:p1:scope:editor"]);
    // A prefix is matched as text, never as a pattern: _ and % are just characters.
    assert.deepEqual(await log.ownersWithPrefix("project:p_:scope:", 10), []);
    assert.deepEqual(await log.ownersWithPrefix("project:p%", 10), []);
    assert.deepEqual(await log.ownersWithPrefix("project:p3:scope:", 10), []);
  });

  test(`${name}: pages by cursor, and a cursor that is not ours is no cursor`, async () => {
    const log = await create();
    for (let i = 0; i < 5; i++) await log.append(i % 2 ? OWNER : PUBLISHER, change(i, i % 2 ? null : "news"), 100);
    const page1 = await log.list([OWNER, PUBLISHER], { limit: 2 });
    const page2 = await log.list([OWNER, PUBLISHER], { limit: 2, before: page1[1].id });
    const page3 = await log.list([OWNER, PUBLISHER], { limit: 2, before: page2[1].id });
    assert.equal([...page1, ...page2, ...page3].length, 5);
    assert.equal((await log.list([OWNER], { limit: 10, before: "1 OR 1=1" })).length, 2);
  });

  test(`${name}: every kind of actor reads back as written, a server's key included`, async () => {
    const log = await create();
    for (const actorKind of ["dashboard", "admin_key", "server_key", "mcp"] as const) {
      await log.append(OWNER, { ...change(1), area: "stats", action: "created", key: "coins", actorKind }, 100);
    }
    assert.deepEqual((await log.list([OWNER], { limit: 10 })).map((r) => [r.action, r.key, r.actorKind]), [
      ["created", "coins", "mcp"],
      ["created", "coins", "server_key"],
      ["created", "coins", "admin_key"],
      ["created", "coins", "dashboard"],
    ]);
  });

  test(`${name}: an owner keeps only its newest records, without touching another owner's`, async () => {
    const log = await create();
    await log.append(PUBLISHER, change(0, "kept"), 3);
    for (let i = 1; i <= 5; i++) await log.append(OWNER, change(i), 3);
    assert.deepEqual((await log.list([OWNER], { limit: 10 })).map((r) => r.at.slice(14, 16)), ["05", "04", "03"]);
    assert.equal((await log.list([PUBLISHER], { limit: 10 })).length, 1);
  });
}

/**
 * Every rate limiter: a fixed window per subject and window length, counted
 * exactly under concurrency. Real time (a shared store keeps its own clock),
 * so windows are short and every test uses subjects of its own.
 */
export function rateLimiterContract(name: string, create: () => Promise<RateLimiter> | RateLimiter): void {
  const subject = (label: string) => `${label}:${randomBytes(6).toString("hex")}`;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test(`${name}: allows up to the limit, then refuses with a Retry-After inside the window`, async () => {
    const limiter = await create();
    const s = subject("limit");
    for (let i = 0; i < 3; i++) assert.deepEqual(await limiter.check(s, 3, 60_000), { limited: false, retryAfterSeconds: 0 });
    const refused = await limiter.check(s, 3, 60_000);
    assert.equal(refused.limited, true);
    assert.ok(refused.retryAfterSeconds >= 1 && refused.retryAfterSeconds <= 60, String(refused.retryAfterSeconds));
    // Refused requests still count: hammering does not reopen the window.
    assert.equal((await limiter.check(s, 3, 60_000)).limited, true);
  });

  test(`${name}: subjects and window lengths are counted apart`, async () => {
    const limiter = await create();
    const a = subject("a");
    const b = subject("b");
    assert.equal((await limiter.check(a, 1, 60_000)).limited, false);
    assert.equal((await limiter.check(a, 1, 60_000)).limited, true);
    assert.equal((await limiter.check(b, 1, 60_000)).limited, false);
    // The same subject under another window length is another budget (per minute vs per hour).
    assert.equal((await limiter.check(a, 1, 3_600_000)).limited, false);
  });

  test(`${name}: a window ends and the budget comes back`, async () => {
    const limiter = await create();
    const s = subject("reset");
    assert.equal((await limiter.check(s, 1, 300)).limited, false);
    assert.equal((await limiter.check(s, 1, 300)).limited, true);
    await sleep(450);
    assert.equal((await limiter.check(s, 1, 300)).limited, false);
  });

  test(`${name}: concurrent requests are counted exactly, never more than the limit get through`, async () => {
    const limiter = await create();
    const s = subject("race");
    const decisions = await Promise.all(Array.from({ length: 60 }, () => limiter.check(s, 25, 60_000)));
    assert.equal(decisions.filter((d) => !d.limited).length, 25);
  });

  test(`${name}: a request can cost more than one, and one that would pass the limit is refused`, async () => {
    const limiter = await create();
    const s = subject("cost");
    assert.equal((await limiter.check(s, 10, 60_000, 6)).limited, false);
    assert.equal((await limiter.check(s, 10, 60_000, 5)).limited, true);
    // The refused one still counted, so even a single request is now over.
    assert.equal((await limiter.check(s, 10, 60_000)).limited, true);
  });

  test(`${name}: a subject of any length or content is its own budget`, async () => {
    const limiter = await create();
    const long = subject("x".repeat(2_000));
    const odd = subject("player:é\n\u0000 *?[]{}");
    assert.equal((await limiter.check(long, 1, 60_000)).limited, false);
    assert.equal((await limiter.check(long, 1, 60_000)).limited, true);
    assert.equal((await limiter.check(odd, 1, 60_000)).limited, false);
  });
}

/**
 * Every stats store: values per owner and player, aggregated atomically, ranked across one owner's players
 * only, pruned to the periods asked for, and removed with their definition or their player.
 */
/**
 * A stats store with the configuration history it writes into: the same database (or, in memory, the same log),
 * and a way to make that history refuse every record from then on.
 */
export type StatsWithHistory = { store: StatsStore; log: ConfigLog; breakHistory(): Promise<void> | void };

export function statsStoreContract(
  name: string,
  create: () => Promise<StatsStore> | StatsStore,
  withHistory: () => Promise<StatsWithHistory> | StatsWithHistory
): void {
  const DEFS = '{"version":1}';
  const at = (second: number) => new Date(Date.UTC(2026, 10, 17, 12, 0, second)).toISOString();
  const write = (stat: string, value: number, aggregation: StatWrite["aggregation"] = "set", period = "all", keep = [period]): StatWrite => ({
    name: stat,
    period,
    keep,
    aggregation,
    value,
  });
  const apply = (store: StatsStore, owner: string, player: string, writes: StatWrite[], second = 0, definitions: string | null = DEFS) =>
    store.apply(owner, player, writes, { at: at(second), definitions });
  async function ready(owner = OWNER): Promise<StatsStore> {
    const store = await create();
    await store.setDefinitions(owner, DEFS, ["a", "b", "score", "kills"]);
    return store;
  }

  test(`${name}: definitions are stored per owner, replaced whole, and removed`, async () => {
    const store = await create();
    assert.equal(await store.getDefinitions(OWNER), null);
    await store.setDefinitions(OWNER, DEFS, []);
    await store.setDefinitions(OWNER, '{"version":1,"x":1}', []);
    assert.equal(await store.getDefinitions(OWNER), '{"version":1,"x":1}');
    assert.equal(await store.getDefinitions("project:p1:scope:editor"), null);
    await store.setDefinitions(OWNER, null, []);
    assert.equal(await store.getDefinitions(OWNER), null);
  });

  test(`${name}: each aggregation changes the stored value its own way, all in one change`, async () => {
    const store = await ready();
    await apply(store, OWNER, "p", [write("a", 10, "set"), write("b", 10, "max"), write("score", 10, "min"), write("kills", 10, "sum")], 1);
    const result = await apply(store, OWNER, "p", [write("a", 3, "set"), write("b", 3, "max"), write("score", 3, "min"), write("kills", 3, "sum")], 2);
    assert.ok(result.ok);
    assert.deepEqual(
      result.values.map((v) => [v.name, v.value, v.updatedAt]),
      [["a", 3, at(2)], ["b", 10, at(1)], ["score", 3, at(2)], ["kills", 13, at(2)]],
      "a max that was not beaten keeps when it was reached"
    );
    assert.deepEqual(
      (await store.list(OWNER, "p")).map((v) => [v.name, v.period, v.value, v.updatedAt]),
      [["a", "all", 3, at(2)], ["b", "all", 10, at(1)], ["kills", "all", 13, at(2)], ["score", "all", 3, at(2)]]
    );
  });

  test(`${name}: a sum that would leave the safe range changes nothing and names the write`, async () => {
    const store = await ready();
    await apply(store, OWNER, "p", [write("kills", Number.MAX_SAFE_INTEGER - 1, "sum")]);
    const result = await apply(store, OWNER, "p", [write("a", 5), write("kills", 2, "sum")]);
    assert.deepEqual(result, { ok: false, reason: "out_of_range", index: 1 });
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => [v.name, v.value]), [["kills", Number.MAX_SAFE_INTEGER - 1]]);
    assert.ok((await apply(store, OWNER, "p", [write("kills", 1, "sum")])).ok, "up to the limit itself");
    assert.ok((await apply(store, OWNER, "q", [write("kills", -Number.MAX_SAFE_INTEGER, "sum")])).ok);
    assert.deepEqual(await apply(store, OWNER, "q", [write("kills", -1, "sum")]), { ok: false, reason: "out_of_range", index: 0 });
    assert.deepEqual((await store.list(OWNER, "q")).map((v) => v.value), [-Number.MAX_SAFE_INTEGER]);
  });

  test(`${name}: a write whose result would leave its bounds changes nothing and names the write`, async () => {
    const store = await ready();
    const bounded = (w: StatWrite, min?: number, max?: number): StatWrite => ({ ...w, ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) });
    await apply(store, OWNER, "p", [bounded(write("kills", 90, "sum"), 0, 100)]);
    // The sum is decided on what it would store: 90 + 20.
    const over = await apply(store, OWNER, "p", [write("a", 5), bounded(write("kills", 20, "sum"), 0, 100)]);
    assert.deepEqual(over, { ok: false, reason: "out_of_bounds", index: 1 });
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => [v.name, v.value]), [["kills", 90]]);
    assert.ok((await apply(store, OWNER, "p", [bounded(write("kills", 10, "sum"), 0, 100)])).ok, "up to the bound itself");
    assert.deepEqual(await apply(store, OWNER, "p", [bounded(write("kills", -101, "sum"), 0)]), { ok: false, reason: "out_of_bounds", index: 0 });
    // set, max and min are decided on the value sent, even where the stored value would stand.
    await apply(store, OWNER, "q", [write("b", 50, "max"), write("score", 50, "min")]);
    assert.deepEqual(await apply(store, OWNER, "q", [bounded(write("b", -1, "max"), 0, 100)]), { ok: false, reason: "out_of_bounds", index: 0 });
    assert.deepEqual(await apply(store, OWNER, "q", [bounded(write("score", 101, "min"), 0, 100)]), { ok: false, reason: "out_of_bounds", index: 0 });
    assert.deepEqual(await apply(store, OWNER, "q", [bounded(write("a", 7, "set"), 8)]), { ok: false, reason: "out_of_bounds", index: 0 });
    assert.deepEqual((await store.list(OWNER, "q")).map((v) => [v.name, v.value]), [["b", 50], ["score", 50]]);
    // A refused write creates no stat either.
    const created = await store.apply(OWNER, "q", [bounded(write("fresh", 1), 2)], { at: at(0), definitions: DEFS, newDefinitions: '{"version":1,"new":true}' });
    assert.deepEqual(created, { ok: false, reason: "out_of_bounds", index: 0 });
    assert.equal(await store.getDefinitions(OWNER), DEFS);
  });

  test(`${name}: a write that would move a value more than its maxChange changes nothing and names the write`, async () => {
    const store = await ready();
    const capped = (w: StatWrite, maxChange: number): StatWrite => ({ ...w, maxChange });
    await apply(store, OWNER, "p", [capped(write("kills", 10, "sum"), 10), capped(write("best", 10, "max"), 10)]);
    // Measured on what the write would store against what is stored: nothing stored counts as 0.
    assert.deepEqual(await apply(store, OWNER, "q", [capped(write("kills", 11, "sum"), 10)]), { ok: false, reason: "change_too_large", index: 0 });
    assert.deepEqual(await apply(store, OWNER, "p", [write("a", 5), capped(write("kills", -11, "sum"), 10)]), { ok: false, reason: "change_too_large", index: 1 });
    assert.deepEqual(await apply(store, OWNER, "p", [capped(write("best", 21, "max"), 10)]), { ok: false, reason: "change_too_large", index: 0 });
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => [v.name, v.value]), [["best", 10], ["kills", 10]]);
    assert.ok((await apply(store, OWNER, "p", [capped(write("best", 20, "max"), 10)])).ok, "up to the limit itself");
    assert.ok((await apply(store, OWNER, "p", [capped(write("best", -500, "max"), 10)])).ok, "a max not beaten moves nothing");
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => [v.name, v.value]), [["best", 20], ["kills", 10]]);
  });

  test(`${name}: concurrent sums on one player never pass a max together`, async () => {
    const store = await ready();
    const results = await Promise.all(Array.from({ length: 20 }, () => apply(store, OWNER, "p", [{ ...write("kills", 1, "sum"), max: 12 }])));
    assert.equal(results.filter((r) => r.ok).length, 12, JSON.stringify(results));
    assert.ok(results.every((r) => r.ok || r.reason === "out_of_bounds"));
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => v.value), [12]);
  });

  test(`${name}: a write decided under other definitions than the stored ones writes nothing`, async () => {
    const store = await ready();
    assert.deepEqual(await apply(store, OWNER, "p", [write("a", 1)], 0, '{"version":1,"old":true}'), { ok: false, reason: "definitions_changed" });
    assert.deepEqual(await apply(store, OWNER, "p", [write("a", 1)], 0, null), { ok: false, reason: "definitions_changed" });
    assert.deepEqual(await store.list(OWNER, "p"), []);
  });

  test(`${name}: a write that creates stats stores the new definitions and its values in one step`, async () => {
    const store = await ready();
    const NEW = '{"version":1,"new":true}';
    const result = await store.apply(OWNER, "p", [write("a", 1), write("fresh", 2)], { at: at(0), definitions: DEFS, newDefinitions: NEW });
    assert.ok(result.ok);
    assert.equal(await store.getDefinitions(OWNER), NEW);
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => [v.name, v.value]), [["a", 1], ["fresh", 2]]);
    assert.equal(await store.getDefinitions("project:p1:scope:editor"), null, "another owner's definitions are untouched");

    // From no definitions at all, too.
    const empty = await create();
    assert.ok((await empty.apply(OWNER, "p", [write("fresh", 3)], { at: at(0), definitions: null, newDefinitions: NEW })).ok);
    assert.equal(await empty.getDefinitions(OWNER), NEW);
  });

  test(`${name}: a write that creates stats under other definitions than the stored ones changes nothing`, async () => {
    const store = await ready();
    const NEW = '{"version":1,"new":true}';
    const stale = await store.apply(OWNER, "p", [write("fresh", 2)], { at: at(0), definitions: '{"version":1,"old":true}', newDefinitions: NEW });
    assert.deepEqual(stale, { ok: false, reason: "definitions_changed" });
    await apply(store, OWNER, "q", [write("kills", Number.MAX_SAFE_INTEGER, "sum")]);
    const overflow = await store.apply(OWNER, "q", [write("fresh", 1), write("kills", 1, "sum")], { at: at(0), definitions: DEFS, newDefinitions: NEW });
    assert.deepEqual(overflow, { ok: false, reason: "out_of_range", index: 1 });
    assert.equal(await store.getDefinitions(OWNER), DEFS, "a refused write creates nothing");
    assert.deepEqual(await store.list(OWNER, "p"), []);
    assert.deepEqual((await store.list(OWNER, "q")).map((v) => v.name), ["kills"]);
  });

  const created = (key: string, minute = 0) => ({
    area: "stats" as const,
    action: "created" as const,
    key,
    projectId: "p1",
    actorKind: "server_key" as const,
    actorLabel: "a game server (secret key)",
    at: new Date(Date.UTC(2026, 10, 17, 12, minute)).toISOString(),
  });

  test(`${name}: a write that creates stats records them in the history in the same step, trimmed to the newest kept`, async () => {
    const { store, log } = await withHistory();
    await store.setDefinitions(OWNER, DEFS, []);
    await log.append(OWNER, { ...created("old"), area: "policy", action: "replaced", key: null, actorKind: "admin_key" }, 100);
    const NEW = '{"version":1,"new":true}';
    const result = await store.apply(OWNER, "p", [write("fresh", 1), write("other", 2)], {
      at: at(0),
      definitions: DEFS,
      newDefinitions: NEW,
      history: { records: [created("fresh", 1), created("other", 2)], keep: 2 },
    });
    assert.ok(result.ok);
    assert.deepEqual((await log.list([OWNER], { limit: 10 })).map((r) => [r.area, r.action, r.key, r.actorKind, r.at]), [
      ["stats", "created", "other", "server_key", created("other", 2).at],
      ["stats", "created", "fresh", "server_key", created("fresh", 1).at],
    ]);
    assert.deepEqual(await log.list(["project:p1:scope:editor"], { limit: 10 }), [], "another owner's history is untouched");
  });

  test(`${name}: a write refused for any reason records nothing in the history`, async () => {
    const { store, log } = await withHistory();
    await store.setDefinitions(OWNER, DEFS, []);
    const history = { records: [created("fresh")], keep: 100 };
    const NEW = '{"version":1,"new":true}';
    const stale = await store.apply(OWNER, "p", [write("fresh", 1)], { at: at(0), definitions: '{"version":1,"old":true}', newDefinitions: NEW, history });
    assert.deepEqual(stale, { ok: false, reason: "definitions_changed" });
    const bounded = await store.apply(OWNER, "p", [{ ...write("fresh", 1), max: 0 }], { at: at(0), definitions: DEFS, newDefinitions: NEW, history });
    assert.deepEqual(bounded, { ok: false, reason: "out_of_bounds", index: 0 });
    assert.deepEqual(await log.list([OWNER], { limit: 10 }), []);
  });

  test(`${name}: when the history cannot be written, neither the new definitions nor the values are`, async () => {
    const { store, log, breakHistory } = await withHistory();
    await store.setDefinitions(OWNER, DEFS, []);
    await apply(store, OWNER, "p", [write("a", 1)]);
    await breakHistory();
    const NEW = '{"version":1,"new":true}';
    await assert.rejects(
      store.apply(OWNER, "p", [write("a", 5), write("fresh", 2)], {
        at: at(1),
        definitions: DEFS,
        newDefinitions: NEW,
        history: { records: [created("fresh")], keep: 100 },
      })
    );
    assert.equal(await store.getDefinitions(OWNER), DEFS, "the stat was not created");
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => [v.name, v.value]), [["a", 1]], "nothing was written");
    assert.deepEqual(await log.list([OWNER], { limit: 10 }), []);
  });

  test(`${name}: of concurrent writes creating stats from the same definitions, exactly one replaces them`, async () => {
    const store = await ready();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        store.apply(OWNER, `p${i}`, [write("fresh", i)], { at: at(0), definitions: DEFS, newDefinitions: `{"version":1,"by":${i}}` })
      )
    );
    const won = results.flatMap((r, i) => (r.ok ? [i] : []));
    assert.equal(won.length, 1, JSON.stringify(results));
    assert.ok(results.every((r) => r.ok || r.reason === "definitions_changed"));
    assert.equal(await store.getDefinitions(OWNER), `{"version":1,"by":${won[0]}}`);
    assert.deepEqual((await store.top(OWNER, "fresh", "all", { order: "desc", limit: 10, offset: 0 })).map((r) => r.playerId), [`p${won[0]}`]);
  });

  test(`${name}: another owner, scope or player is never reached by a write, a list, a ranking or a deletion`, async () => {
    const store = await ready();
    const EDITOR = "project:p1:scope:editor";
    const OTHER = "project:p2:scope:production";
    await store.setDefinitions(EDITOR, DEFS, ["score"]);
    await store.setDefinitions(OTHER, DEFS, ["score"]);
    await apply(store, OWNER, "p", [write("score", 1)]);
    await apply(store, EDITOR, "p", [write("score", 2)]);
    await apply(store, OTHER, "p", [write("score", 3)]);
    await apply(store, OWNER, "q", [write("score", 4)]);
    await store.setDisplayName(OWNER, "p", "Pat", "s1");
    await store.setDisplayName(OTHER, "p", "Other Pat", "s1");

    assert.deepEqual((await store.list(OWNER, "p")).map((v) => v.value), [1]);
    assert.deepEqual((await store.list(EDITOR, "p")).map((v) => v.value), [2]);
    const ranked = await store.top(OWNER, "score", "all", { order: "desc", limit: 10, offset: 0 });
    assert.deepEqual(ranked.map((r) => [r.playerId, r.value, r.displayName]), [["q", 4, null], ["p", 1, "Pat"]]);
    assert.deepEqual(await store.position(OWNER, "p", "score", "all", "desc", 100), { rank: 2, value: 1 });
    assert.equal(await store.position(OWNER, "nobody", "score", "all", "desc", 100), null);

    await store.deleteAll(OWNER, "p");
    assert.deepEqual(await store.list(OWNER, "p"), []);
    assert.equal(await store.getDisplayName(OWNER, "p"), null);
    assert.deepEqual((await store.list(OWNER, "q")).map((v) => v.value), [4]);
    assert.deepEqual((await store.list(EDITOR, "p")).map((v) => v.value), [2]);
    assert.deepEqual((await store.list(OTHER, "p")).map((v) => v.value), [3]);
    assert.equal(await store.getDisplayName(OTHER, "p"), "Other Pat");
  });

  test(`${name}: valuesOf and getDisplayNames read exactly the players named, of one owner, stat and period`, async () => {
    const OTHER = "project:p2:scope:production";
    const store = await ready();
    await store.setDefinitions(OTHER, DEFS, ["score"]);
    await apply(store, OWNER, "p", [write("score", 1)], 1);
    await apply(store, OWNER, "q", [write("score", 4)], 2);
    await apply(store, OWNER, "r", [write("score", 9)], 3);
    await apply(store, OWNER, "q", [write("kills", 7)], 4);
    await apply(store, OTHER, "s", [write("score", 5)], 5);
    await store.apply(OWNER, "p", [write("score", 50)], { at: at(6), definitions: DEFS }, "chr_AAAAAAAAAAAAAAAAAAAAAA");
    await store.setDisplayName(OWNER, "p", "Pat", "s1");
    await store.setDisplayName(OWNER, "r", "Rae", "s1");
    await store.setDisplayName(OTHER, "q", "Other Q", "s1");

    const values = await store.valuesOf(OWNER, "score", "all", ["p", "q", "s", "nobody"]);
    assert.deepEqual(
      values.map((v) => [v.playerId, v.value, v.displayName, v.updatedAt]).sort(),
      [["p", 1, "Pat", at(1)], ["q", 4, null, at(2)]],
      "not r (not named), not s (another owner), not p's character, not another stat"
    );
    assert.deepEqual(await store.valuesOf(OWNER, "score", "all", []), []);
    assert.deepEqual(await store.getDisplayNames(OWNER, ["p", "q", "r", "nobody"]), { p: "Pat", r: "Rae" });
    assert.deepEqual(await store.getDisplayNames(OWNER, []), {});
    assert.deepEqual(await store.getDisplayNames(OTHER, ["q", "p"]), { q: "Other Q" });
  });

  test(`${name}: concurrent sums on one player never lose an update`, async () => {
    const store = await ready();
    const results = await Promise.all(Array.from({ length: 20 }, () => apply(store, OWNER, "p", [write("kills", 1, "sum")])));
    assert.ok(results.every((r) => r.ok));
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => v.value), [20]);
  });

  test(`${name}: a ranking is by value, then who reached it first, then player id, and pages by offset`, async () => {
    const store = await ready();
    await apply(store, OWNER, "d", [write("score", 50)], 1);
    await apply(store, OWNER, "c", [write("score", 70)], 2);
    await apply(store, OWNER, "b", [write("score", 50)], 3);
    await apply(store, OWNER, "a", [write("score", 50)], 3);
    await apply(store, OWNER, "e", [write("score", -5)], 4);

    const desc = await store.top(OWNER, "score", "all", { order: "desc", limit: 10, offset: 0 });
    assert.deepEqual(desc.map((r) => r.playerId), ["c", "d", "a", "b", "e"]);
    assert.deepEqual(desc[1], { playerId: "d", value: 50, updatedAt: at(1), displayName: null });
    const asc = await store.top(OWNER, "score", "all", { order: "asc", limit: 10, offset: 0 });
    assert.deepEqual(asc.map((r) => r.playerId), ["e", "d", "a", "b", "c"]);
    assert.deepEqual((await store.top(OWNER, "score", "all", { order: "desc", limit: 2, offset: 2 })).map((r) => r.playerId), ["a", "b"]);
    assert.deepEqual(await store.top(OWNER, "score", "all", { order: "desc", limit: 2, offset: 5 }), []);
    for (const [index, id] of ["c", "d", "a", "b", "e"].entries()) {
      assert.equal((await store.position(OWNER, id, "score", "all", "desc", 100))?.rank, index + 1, id);
    }
    assert.deepEqual(await store.position(OWNER, "c", "score", "all", "asc", 100), { rank: 5, value: 70 });
    // Counted no further than asked: with that many ahead or more, the value and no rank.
    assert.deepEqual(await store.position(OWNER, "b", "score", "all", "desc", 4), { rank: 4, value: 50 });
    assert.deepEqual(await store.position(OWNER, "e", "score", "all", "desc", 4), { rank: null, value: -5 });
    assert.deepEqual(await store.position(OWNER, "c", "score", "all", "asc", 4), { rank: null, value: 70 });
  });

  test(`${name}: periods are ranked apart, the ones asked to be kept stay, older ones go when the player writes`, async () => {
    const store = await ready();
    await apply(store, OWNER, "p", [write("kills", 5, "sum", "2026-W45", ["2026-W45"])]);
    await apply(store, OWNER, "p", [write("kills", 7, "sum", "2026-W46", ["2026-W46", "2026-W45"])]);
    await apply(store, OWNER, "q", [write("kills", 1, "sum", "2026-W46", ["2026-W46", "2026-W45"])]);
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => [v.period, v.value]), [["2026-W45", 5], ["2026-W46", 7]]);
    assert.deepEqual((await store.top(OWNER, "kills", "2026-W45", { order: "desc", limit: 10, offset: 0 })).map((r) => r.value), [5]);

    await apply(store, OWNER, "p", [write("kills", 2, "sum", "2026-W47", ["2026-W47", "2026-W46"])]);
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => [v.period, v.value]), [["2026-W46", 7], ["2026-W47", 2]]);
    // Only the writing player's own rows are pruned.
    assert.deepEqual((await store.list(OWNER, "q")).map((v) => v.period), ["2026-W46"]);
  });

  test(`${name}: new definitions remove every value of a stat not kept, of that owner only`, async () => {
    const store = await ready();
    await store.setDefinitions("project:p2:scope:production", DEFS, ["a"]);
    await apply(store, OWNER, "p", [write("a", 1), write("b", 2)]);
    await apply(store, OWNER, "q", [write("a", 3)]);
    await apply(store, "project:p2:scope:production", "p", [write("a", 4)]);
    await store.setDefinitions(OWNER, '{"version":1,"b":true}', ["b"]);
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => v.name), ["b"]);
    assert.deepEqual(await store.list(OWNER, "q"), []);
    assert.deepEqual((await store.list("project:p2:scope:production", "p")).map((v) => v.value), [4]);
    await store.setDefinitions(OWNER, null, []);
    assert.deepEqual(await store.list(OWNER, "p"), []);
  });

  test(`${name}: a leaderboard name is per owner and player, replaced, and shown on the ranking`, async () => {
    const store = await ready();
    await store.setDisplayName(OWNER, "p", "First", "s1");
    await store.setDisplayName(OWNER, "p", "Second", "s1");
    await store.setDisplayName(OWNER, "p", "Second", "s1");
    assert.equal(await store.getDisplayName(OWNER, "p"), "Second");
    assert.equal(await store.getDisplayName(OWNER, "q"), null);
    await apply(store, OWNER, "p", [write("score", 1)]);
    assert.equal((await store.top(OWNER, "score", "all", { order: "desc", limit: 1, offset: 0 }))[0].displayName, "Second");
  });

  test(`${name}: entities of one root hold their own values, and only the player's own are ranked`, async () => {
    const store = await ready();
    const CHR = "chr_one";
    await apply(store, OWNER, "p", [write("kills", 5, "sum")]);
    const own = await store.apply(OWNER, "p", [write("kills", 100, "sum")], { at: at(1), definitions: DEFS }, CHR);
    assert.ok(own.ok);
    assert.deepEqual(own.values.map((v) => v.value), [100], "the character's sum started from nothing");
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => v.value), [5]);
    assert.deepEqual((await store.list(OWNER, "p", CHR)).map((v) => v.value), [100]);
    assert.deepEqual(await store.entities(OWNER, "p"), ["", CHR]);
    assert.deepEqual((await store.top(OWNER, "kills", "all", { order: "desc", limit: 10, offset: 0 })).map((r) => [r.playerId, r.value]), [["p", 5]]);
    assert.deepEqual(await store.position(OWNER, "p", "kills", "all", "desc", 100), { rank: 1, value: 5 });
    // A character alone does not put its player on the board.
    await store.apply(OWNER, "q", [write("kills", 1, "sum")], { at: at(1), definitions: DEFS }, CHR);
    assert.equal(await store.position(OWNER, "q", "kills", "all", "desc", 100), null);
    // Removing a stat from the definitions removes it from every entity.
    await store.setDefinitions(OWNER, DEFS, ["a"]);
    assert.deepEqual(await store.list(OWNER, "p", CHR), []);
  });

  test(`${name}: deleteAll removes every entity of the root and nothing of another root or owner`, async () => {
    const store = await ready();
    await store.setDefinitions("project:p1:scope:editor", DEFS, ["score"]);
    for (const entity of ["", "chr_one"]) {
      for (const [owner, player] of [[OWNER, "p"], [OWNER, "q"], ["project:p1:scope:editor", "p"]]) {
        await store.apply(owner, player, [write("score", 1)], { at: at(0), definitions: DEFS }, entity);
      }
    }
    await store.deleteAll(OWNER, "p");
    assert.deepEqual(await store.entities(OWNER, "p"), []);
    assert.deepEqual(await store.list(OWNER, "p", "chr_one"), []);
    assert.deepEqual(await store.entities(OWNER, "q"), ["", "chr_one"]);
    assert.deepEqual(await store.entities("project:p1:scope:editor", "p"), ["", "chr_one"]);
  });

  test(`${name}: a write of another generation never builds on a value: a sum, max or min starts over`, async () => {
    const store = await ready();
    const fenced = (writes: StatWrite[], generation: string, writeId: string, second = 0) =>
      store.apply(OWNER, "p", writes, { at: at(second), definitions: DEFS, generation, writeId });
    await fenced([write("kills", 7, "sum"), write("best", 100, "max")], "", "late");
    // The next generation adds to nothing and is beaten by nothing the old one left.
    const next = await fenced([write("kills", 3, "sum"), write("best", 50, "max")], "7", "since", 1);
    assert.ok(next.ok, JSON.stringify(next));
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => [v.name, v.value]), [["best", 50], ["kills", 3]]);
    // Within one generation, as always.
    await fenced([write("kills", 2, "sum")], "7", "later", 2);
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => [v.name, v.value]), [["best", 50], ["kills", 5]]);
  });

  test(`${name}: deleteWrittenBy removes the values a write left, and none written since`, async () => {
    const store = await ready();
    await store.setDefinitions("project:p1:scope:editor", DEFS, ["a", "b"]);
    const fenced = (player: string, writes: StatWrite[], writeId: string, entity?: string, owner = OWNER) =>
      store.apply(owner, player, writes, { at: at(0), definitions: DEFS, generation: "", writeId }, entity);
    await fenced("p", [write("a", 1, "set", "2026-W46", ["2026-W46", "2026-W47"])], "late");
    await fenced("p", [write("a", 2, "set", "2026-W47", ["2026-W46", "2026-W47"]), write("b", 3)], "late");
    await fenced("p", [write("a", 4)], "late", "chr_one");
    await fenced("q", [write("a", 5)], "late");
    await fenced("p", [write("a", 6)], "late", undefined, "project:p1:scope:editor");
    await store.setDisplayName(OWNER, "p", "Pat", "s1");
    // b written since by another request: it stays.
    await fenced("p", [write("b", 7)], "since");

    await store.deleteWrittenBy(OWNER, "p", "late");
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => [v.name, v.value]), [["b", 7]]);
    assert.deepEqual((await store.list(OWNER, "p", "chr_one")).map((v) => v.value), [4], "another entity's stays");
    assert.deepEqual((await store.list(OWNER, "q")).map((v) => v.value), [5], "another player's stays");
    assert.deepEqual((await store.list("project:p1:scope:editor", "p")).map((v) => v.value), [6], "another owner's stays");
    assert.equal(await store.getDisplayName(OWNER, "p"), "Pat", "the leaderboard name stays");
    await store.deleteWrittenBy(OWNER, "p", "late", "chr_one");
    assert.deepEqual(await store.list(OWNER, "p", "chr_one"), []);
  });

  test(`${name}: setDisplayName says whether it stored anything; the same name from another session is a change`, async () => {
    const store = await ready();
    assert.equal(await store.setDisplayName(OWNER, "p", "Pat", "s1"), true, "a first name");
    assert.equal(await store.setDisplayName(OWNER, "p", "Pat", "s1"), false, "the same name and session change nothing");
    assert.equal(await store.setDisplayName(OWNER, "p", "Pat", "s2"), true, "the same name from another session");
    assert.equal(await store.setDisplayName(OWNER, "p", "Patricia", "s2"), true, "a new name");
    assert.equal(await store.getDisplayName(OWNER, "p"), "Patricia");
  });

  test(`${name}: hasDisplayName is true only for the very name from the very session stored`, async () => {
    const store = await ready();
    assert.equal(await store.hasDisplayName(OWNER, "p", "Pat", "s1"), false, "nothing stored");
    await store.setDisplayName(OWNER, "p", "Pat", "s1");
    assert.equal(await store.hasDisplayName(OWNER, "p", "Pat", "s1"), true);
    assert.equal(await store.hasDisplayName(OWNER, "p", "Pat", "s2"), false, "the same name from another session");
    assert.equal(await store.hasDisplayName(OWNER, "p", "Patricia", "s1"), false);
    assert.equal(await store.hasDisplayName("project:p1:scope:editor", "p", "Pat", "s1"), false, "another owner");
  });

  test(`${name}: deleteDisplayName with a name and session removes it only while both are still the ones stored`, async () => {
    const store = await ready();
    await store.setDisplayName(OWNER, "p", "Pat", "s1");
    await store.setDisplayName(OWNER, "p", "Pat", "s2");
    await store.deleteDisplayName(OWNER, "p", { displayName: "Pat", sessionTag: "s1" });
    assert.equal(await store.getDisplayName(OWNER, "p"), "Pat", "stored again by another session since: it stays");
    await store.deleteDisplayName(OWNER, "p", { displayName: "Patricia", sessionTag: "s2" });
    assert.equal(await store.getDisplayName(OWNER, "p"), "Pat", "another name: it stays");
    await store.deleteDisplayName(OWNER, "p", { displayName: "Pat", sessionTag: "s2" });
    assert.equal(await store.getDisplayName(OWNER, "p"), null);
  });

  test(`${name}: deleteDisplayName removes one player's leaderboard name and nothing else`, async () => {
    const store = await ready();
    await apply(store, OWNER, "p", [write("a", 1)]);
    await store.setDisplayName(OWNER, "p", "Pat", "s1");
    await store.setDisplayName(OWNER, "q", "Quinn", "s1");
    await store.setDisplayName("project:p1:scope:editor", "p", "Pat", "s1");
    await store.deleteDisplayName(OWNER, "p");
    assert.equal(await store.getDisplayName(OWNER, "p"), null);
    assert.equal(await store.getDisplayName(OWNER, "q"), "Quinn");
    assert.equal(await store.getDisplayName("project:p1:scope:editor", "p"), "Pat");
    assert.deepEqual((await store.list(OWNER, "p")).map((v) => v.value), [1], "the values stay");
  });
}

const entityId = (n: number) => `ent_${String(n).padStart(22, "0")}`;
const entity = (n: number, type = "characters", name = `e${n}`) => ({ entityId: entityId(n), type, name, createdAt: `2026-11-18T12:00:${String(n % 60).padStart(2, "0")}.000Z` });

/** The registry of a player's entities (`EntityStore`). */
export function entityStoreContract(name: string, create: () => Promise<EntityStore> | EntityStore): void {
  const room = { maxOfType: 10, maxTotal: 10 };

  test(`${name}: an entity is created, read, listed oldest first, renamed and deleted, under its own player only`, async () => {
    const store = await create();
    const made = await store.create(OWNER, "p", entity(2), room);
    assert.deepEqual(made, { ok: true, entity: entity(2) });
    await store.create(OWNER, "p", entity(1, "pets"), room);
    await store.create(OWNER, "p", entity(3), room);
    assert.deepEqual(await store.get(OWNER, "p", entityId(2)), entity(2));
    assert.deepEqual((await store.list(OWNER, "p")).map((e) => e.entityId), [entityId(1), entityId(2), entityId(3)]);
    assert.deepEqual((await store.list(OWNER, "p", "characters")).map((e) => e.entityId), [entityId(2), entityId(3)]);
    assert.deepEqual(await store.list(OWNER, "p", "dragons"), []);
    assert.equal(await store.rename(OWNER, "p", entityId(2), "Renamed"), true);
    assert.deepEqual(await store.get(OWNER, "p", entityId(2)), { ...entity(2), name: "Renamed" });
    assert.equal(await store.rename(OWNER, "p", entityId(9), "x"), false);
    assert.equal(await store.delete(OWNER, "p", entityId(2)), true);
    assert.equal(await store.delete(OWNER, "p", entityId(2)), false);
    assert.equal(await store.get(OWNER, "p", entityId(2)), null);
    assert.deepEqual((await store.list(OWNER, "p")).map((e) => e.entityId), [entityId(1), entityId(3)]);
  });

  test(`${name}: another player, another scope and another project never read, rename or delete an entity`, async () => {
    const store = await create();
    await store.create(OWNER, "p", entity(1), room);
    for (const [owner, player] of [[OWNER, "q"], ["project:p1:scope:editor", "p"], ["project:p2:scope:production", "p"]] as const) {
      assert.equal(await store.get(owner, player, entityId(1)), null);
      assert.deepEqual(await store.list(owner, player), []);
      assert.equal(await store.rename(owner, player, entityId(1), "Stolen"), false);
      assert.equal(await store.delete(owner, player, entityId(1)), false);
      await store.deleteAll(owner, player);
    }
    assert.deepEqual(await store.get(OWNER, "p", entityId(1)), entity(1));
  });

  test(`${name}: find looks one exact id up within one owner, never a prefix, a pattern or another owner's`, async () => {
    const store = await create();
    await store.create(OWNER, "p", entity(1), room);
    await store.create("project:p2:scope:production", "q", entity(2), room);
    assert.deepEqual(await store.find(OWNER, entityId(1)), { ...entity(1), playerId: "p" });
    for (const id of [entityId(2), entityId(1).slice(0, 10), "ent_%", "%", "", `${entityId(1)}0`, "e1"]) {
      assert.equal(await store.find(OWNER, id), null, JSON.stringify(id));
    }
    assert.equal(await store.find("project:p1:scope:editor", entityId(1)), null);
    assert.deepEqual(await store.find("project:p2:scope:production", entityId(2)), { ...entity(2), playerId: "q" });
  });

  test(`${name}: an id belongs to one entity of an owner: a second create under it is refused and changes nothing`, async () => {
    const store = await create();
    await store.create(OWNER, "p", entity(1), room);
    await assert.rejects(store.create(OWNER, "q", { ...entity(1), name: "Taken" }, room));
    await assert.rejects(store.create(OWNER, "p", { ...entity(1), name: "Taken" }, room));
    assert.deepEqual(await store.find(OWNER, entityId(1)), { ...entity(1), playerId: "p" });
    assert.deepEqual(await store.list(OWNER, "q"), []);
  });

  test(`${name}: the per-type limit and the total across types hold, also for creates at once`, async () => {
    const store = await create();
    const limits = { maxOfType: 3, maxTotal: 5 };
    const first = await Promise.all(Array.from({ length: 12 }, (_, i) => store.create(OWNER, "p", entity(i), limits)));
    assert.equal(first.filter((r) => r.ok).length, 3);
    assert.ok(first.every((r) => r.ok || r.reason === "type_limit"));
    const second = await Promise.all(Array.from({ length: 12 }, (_, i) => store.create(OWNER, "p", entity(20 + i, i % 2 ? "pets" : "mounts"), limits)));
    assert.equal(second.filter((r) => r.ok).length, 2, "the total stops what the types would allow");
    assert.ok(second.some((r) => !r.ok && r.reason === "total_limit"));
    assert.equal((await store.list(OWNER, "p")).length, 5);
    // Another player, and the same player in another owner, count for themselves.
    assert.equal((await store.create(OWNER, "q", entity(40), limits)).ok, true);
    assert.equal((await store.create("project:p1:scope:editor", "p", entity(41), limits)).ok, true);
    // A delete makes room for exactly one.
    const [oldest] = await store.list(OWNER, "p");
    await store.delete(OWNER, "p", oldest.entityId);
    const third = await Promise.all(Array.from({ length: 4 }, (_, i) => store.create(OWNER, "p", entity(50 + i, "pets"), limits)));
    assert.equal(third.filter((r) => r.ok).length, 1);
  });

  test(`${name}: deleteAll removes every entity of the player, and of nobody else`, async () => {
    const store = await create();
    for (const [n, player] of [[1, "p"], [2, "p"], [3, "q"]] as const) await store.create(OWNER, player, entity(n), room);
    await store.create("project:p1:scope:editor", "p", entity(4), room);
    await store.deleteAll(OWNER, "p");
    assert.deepEqual(await store.list(OWNER, "p"), []);
    assert.equal(await store.find(OWNER, entityId(1)), null);
    assert.equal((await store.list(OWNER, "q")).length, 1);
    assert.equal((await store.list("project:p1:scope:editor", "p")).length, 1);
  });

  test(`${name}: a fenced create counts only its own generation, and a row is removed by the write that left it alone`, async () => {
    const store = await create();
    const limits = { maxOfType: 1, maxTotal: 1 };
    assert.equal((await store.create(OWNER, "p", entity(1), { ...limits, generation: "", writeId: "w1" })).ok, true);
    // The account under the id was deleted and another signed in: what the old one left counts toward nothing.
    assert.equal((await store.create(OWNER, "p", entity(2), { ...limits, generation: "7", writeId: "w2" })).ok, true);
    assert.deepEqual(await store.create(OWNER, "p", entity(3), { ...limits, generation: "7", writeId: "w3" }), { ok: false, reason: "type_limit" });
    assert.equal(await store.delete(OWNER, "p", entityId(2), "w1"), false, "not that write's row");
    assert.equal(await store.delete(OWNER, "p", entityId(2), "w2"), true);
    // A rename makes the row the renaming write's.
    assert.equal(await store.rename(OWNER, "p", entityId(1), "Renamed", { writeId: "w9" }), true);
    assert.equal(await store.delete(OWNER, "p", entityId(1), "w1"), false);
    assert.equal(await store.delete(OWNER, "p", entityId(1), "w9"), true);
  });

  test(`${name}: a fenced rename changes only a row of its own generation: another account's entity is absent to it`, async () => {
    const store = await create();
    await store.create(OWNER, "p", entity(1), { ...room, generation: "", writeId: "w1" });
    assert.equal(await store.rename(OWNER, "p", entityId(1), "Late", { generation: "7", writeId: "w2" }), false);
    assert.deepEqual(await store.get(OWNER, "p", entityId(1)), entity(1));
    assert.equal(await store.delete(OWNER, "p", entityId(1), "w2"), false, "the refused rename did not make the row its own");
    assert.equal(await store.rename(OWNER, "p", entityId(1), "Mine", { generation: "", writeId: "w3" }), true);
    assert.equal((await store.get(OWNER, "p", entityId(1)))?.name, "Mine");
    // Unfenced (no player's request): whatever generation the row is.
    assert.equal(await store.rename(OWNER, "p", entityId(1), "Any"), true);
  });

  const AT = "2026-12-21T12:00:00.000Z";
  const naming = (key: string, pool: string | null = "type:characters", at = AT, releaseAfterMs = 0) => ({ pool, key, at, releaseAfterMs });
  const taken = (err: unknown) => err instanceof Error && err.name === "NameTakenError";

  test(`${name}: a unique name is held by one entity of its pool: a second create or rename with it is refused and writes nothing`, async () => {
    const store = await create();
    assert.equal((await store.create(OWNER, "p", entity(1, "characters", "Ash"), { ...room, naming: naming("ash") })).ok, true);
    // Another player of the same project and scope, in the same pool.
    await assert.rejects(store.create(OWNER, "q", entity(2, "characters", "ASH"), { ...room, naming: naming("ash") }), taken);
    assert.equal(await store.get(OWNER, "q", entityId(2)), null, "the refused create registered nothing");
    assert.equal((await store.create(OWNER, "q", entity(3, "characters", "Bea"), { ...room, naming: naming("bea") })).ok, true);
    await assert.rejects(store.rename(OWNER, "q", entityId(3), "Ash", {}, naming("ash")), taken);
    assert.equal((await store.get(OWNER, "q", entityId(3)))?.name, "Bea", "the refused rename changed nothing");
    // The same player's own other entity is refused too: a name is one entity's.
    assert.equal((await store.create(OWNER, "p", entity(4, "characters", "Cy"), { ...room, naming: naming("cy") })).ok, true);
    await assert.rejects(store.rename(OWNER, "p", entityId(4), "ash", {}, naming("ash")), taken);
  });

  test(`${name}: pools, scopes and projects keep their names apart, and a type without unique names claims nothing`, async () => {
    const store = await create();
    await store.create(OWNER, "p", entity(1, "characters", "Ash"), { ...room, naming: naming("ash") });
    assert.equal((await store.create(OWNER, "q", entity(2, "pets", "Ash"), { ...room, naming: naming("ash", "type:pets") })).ok, true);
    assert.equal((await store.create("project:p1:scope:editor", "q", entity(3, "characters", "Ash"), { ...room, naming: naming("ash") })).ok, true);
    assert.equal((await store.create("project:p2:scope:production", "q", entity(4, "characters", "Ash"), { ...room, naming: naming("ash") })).ok, true);
    // No pool: nothing claimed, and the name is no bar to anyone.
    assert.equal((await store.create(OWNER, "r", entity(5, "characters", "Dee"), { ...room, naming: naming("dee", null) })).ok, true);
    assert.equal((await store.create(OWNER, "s", entity(6, "characters", "Dee"), { ...room, naming: naming("dee") })).ok, true);
    assert.deepEqual((await store.names(OWNER, "r")), []);
  });

  test(`${name}: a rename frees the old name at once, a case-only change keeps its claim, and deleting frees the name`, async () => {
    const store = await create();
    await store.create(OWNER, "p", entity(1, "characters", "Ash"), { ...room, naming: naming("ash") });
    assert.equal(await store.rename(OWNER, "p", entityId(1), "ASH", {}, naming("ash")), true);
    assert.deepEqual((await store.names(OWNER, "p")).map((n) => [n.key, n.entityId, n.reservedUntil]), [["ash", entityId(1), null]]);
    assert.equal(await store.rename(OWNER, "p", entityId(1), "Bea", {}, naming("bea")), true);
    assert.deepEqual((await store.names(OWNER, "p")).map((n) => n.key), ["bea"]);
    assert.equal((await store.create(OWNER, "q", entity(2, "characters", "Ash"), { ...room, naming: naming("ash") })).ok, true, "the old name is free");
    assert.equal(await store.delete(OWNER, "p", entityId(1)), true);
    assert.deepEqual(await store.names(OWNER, "p"), []);
    assert.equal((await store.create(OWNER, "q", entity(3, "characters", "Bea"), { ...room, naming: naming("bea") })).ok, true, "deleting freed it");
    // A rename in a type that no longer keeps names unique releases what the entity held.
    assert.equal(await store.rename(OWNER, "q", entityId(3), "Bea2", {}, naming("bea2", null)), true);
    assert.deepEqual((await store.names(OWNER, "q")).map((n) => n.key), ["ash"]);
  });

  test(`${name}: a reserved old name stays its player's until it runs out; then anyone takes it`, async () => {
    const store = await create();
    const hour = 3_600_000;
    await store.create(OWNER, "p", entity(1, "characters", "Ash"), { ...room, naming: naming("ash") });
    assert.equal(await store.rename(OWNER, "p", entityId(1), "Bea", {}, naming("bea", "type:characters", AT, hour)), true);
    const held = await store.names(OWNER, "p");
    assert.deepEqual(held.map((n) => [n.key, n.reservedUntil]).sort(), [["ash", "2026-12-21T13:00:00.000Z"], ["bea", null]]);
    await assert.rejects(store.create(OWNER, "q", entity(2, "characters", "Ash"), { ...room, naming: naming("ash", "type:characters", "2026-12-21T12:59:59.000Z") }), taken);
    // Its own player takes it back, with another of their entities too.
    assert.equal((await store.create(OWNER, "p", entity(3, "characters", "Ash"), { ...room, naming: naming("ash", "type:characters", "2026-12-21T12:30:00.000Z") })).ok, true);
    await store.delete(OWNER, "p", entityId(3));
    await store.rename(OWNER, "p", entityId(1), "Cy", {}, naming("cy", "type:characters", AT, hour));
    assert.equal((await store.create(OWNER, "q", entity(4, "characters", "Bea"), { ...room, naming: naming("bea", "type:characters", "2026-12-21T13:00:00.000Z") })).ok, true, "run out");
  });

  test(`${name}: renaming again and again keeps only the latest old name reserved: an entity never squats a trail of names`, async () => {
    const store = await create();
    const hour = 3_600_000;
    await store.create(OWNER, "p", entity(1, "characters", "Ash"), { ...room, naming: naming("ash") });
    for (const next of ["bea", "cy", "dee"]) {
      assert.equal(await store.rename(OWNER, "p", entityId(1), next, {}, naming(next, "type:characters", AT, hour)), true);
    }
    const held = await store.names(OWNER, "p");
    assert.deepEqual(held.map((n) => [n.key, n.reservedUntil]).sort(), [["cy", "2026-12-21T13:00:00.000Z"], ["dee", null]]);
    assert.equal((await store.create(OWNER, "q", entity(2, "characters", "Ash"), { ...room, naming: naming("ash") })).ok, true);
  });

  test(`${name}: a player's own rename waits out the cooldown, checked and recorded in its step; a server's neither waits nor restarts it`, async () => {
    const store = await create();
    const hour = 3_600_000;
    const later = (ms: number) => new Date(Date.parse(AT) + ms).toISOString();
    const own = (key: string, at: string) => ({ ...naming(key, null, at), playerRename: { cooldownMs: hour } });
    await store.create(OWNER, "p", entity(1, "characters", "Ash"), { ...room, naming: naming("ash", null) });
    assert.equal(await store.rename(OWNER, "p", entityId(1), "Bea", {}, own("bea", AT)), true, "creating one starts no cooldown");
    const refused = await store.rename(OWNER, "p", entityId(1), "Cy", {}, own("cy", later(60_000))).then(
      () => null,
      (err: unknown) => err
    );
    assert.ok(refused instanceof Error && refused.name === "RenameCooldownError", String(refused));
    assert.equal((refused as Error & { until: string }).until, later(hour));
    assert.equal((await store.get(OWNER, "p", entityId(1)))?.name, "Bea", "nothing changed");
    // A server's rename: neither held to the cooldown nor restarting it.
    assert.equal(await store.rename(OWNER, "p", entityId(1), "Dee", {}, naming("dee", null, later(120_000))), true);
    assert.equal(await store.rename(OWNER, "p", entityId(1), "Eve", {}, own("eve", later(hour))), true, "the cooldown counts from the player's own rename");
    // No cooldown set: a player's rename is still recorded, and nothing waits.
    const free = (key: string, at: string) => ({ ...naming(key, null, at), playerRename: { cooldownMs: 0 } });
    assert.equal(await store.rename(OWNER, "p", entityId(1), "Fay", {}, free("fay", later(hour + 1))), true);
    assert.equal(await store.rename(OWNER, "p", entityId(1), "Gil", {}, free("gil", later(hour + 2))), true);
  });

  test(`${name}: who holds a name: a live claim or a reservation still running, never a stale one; only a reservation can be freed`, async () => {
    const store = await create();
    const hour = 3_600_000;
    await store.create(OWNER, "p", entity(1, "characters", "Ash"), { ...room, naming: naming("ash") });
    assert.deepEqual(await store.nameHolder(OWNER, "type:characters", "ash", AT), { playerId: "p", entityId: entityId(1), reservedUntil: null });
    assert.equal(await store.nameHolder(OWNER, "type:characters", "bea", AT), null);
    assert.equal(await store.nameHolder(OWNER, "type:pets", "ash", AT), null, "another pool");
    assert.equal(await store.releaseReservation(OWNER, "p", "type:characters", "ash"), false, "a name in use is never freed this way");

    await store.rename(OWNER, "p", entityId(1), "Bea", {}, naming("bea", "type:characters", AT, hour));
    assert.deepEqual(await store.nameHolder(OWNER, "type:characters", "ash", AT), { playerId: "p", entityId: entityId(1), reservedUntil: "2026-12-21T13:00:00.000Z" });
    assert.equal(await store.nameHolder(OWNER, "type:characters", "ash", "2026-12-21T13:00:00.001Z"), null, "run out");
    assert.equal(await store.releaseReservation(OWNER, "q", "type:characters", "ash"), false, "only its own player's reservation");
    assert.equal(await store.releaseReservation(OWNER, "p", "type:characters", "ash"), true);
    assert.equal(await store.nameHolder(OWNER, "type:characters", "ash", AT), null);
    assert.equal((await store.create(OWNER, "q", entity(2, "characters", "Ash"), { ...room, naming: naming("ash") })).ok, true, "free for anyone");
    assert.equal(await store.releaseReservation(OWNER, "p", "type:characters", "nobody"), false);

    // A claim whose entity is gone holds nothing.
    await store.delete(OWNER, "q", entityId(2));
    assert.equal(await store.nameHolder(OWNER, "type:characters", "ash", AT), null);
  });

  test(`${name}: a claim whose entity is gone, or a late create's, never holds a name`, async () => {
    const store = await create();
    await store.create(OWNER, "p", entity(1, "characters", "Ash"), { ...room, naming: naming("ash"), generation: "", writeId: "w1" });
    assert.equal(await store.delete(OWNER, "p", entityId(1), "w1"), true, "removeLate's undo");
    assert.equal((await store.create(OWNER, "q", entity(2, "characters", "Ash"), { ...room, naming: naming("ash") })).ok, true);
  });

  test(`${name}: deleting an account removes every name its entities claimed or kept, and no other player's`, async () => {
    const store = await create();
    await store.create(OWNER, "p", entity(1, "characters", "Ash"), { ...room, naming: naming("ash") });
    await store.rename(OWNER, "p", entityId(1), "Bea", {}, naming("bea", "type:characters", AT, 3_600_000));
    await store.create(OWNER, "q", entity(2, "characters", "Cy"), { ...room, naming: naming("cy") });
    await store.deleteAll(OWNER, "p");
    assert.deepEqual(await store.names(OWNER, "p"), []);
    assert.deepEqual((await store.names(OWNER, "q")).map((n) => n.key), ["cy"]);
    assert.equal((await store.create(OWNER, "r", entity(3, "characters", "Ash"), { ...room, naming: naming("ash") })).ok, true);
  });

  test(`${name}: names claimed at once by two players: exactly one holds it`, async () => {
    const store = await create();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => store.create(OWNER, `p${i}`, entity(10 + i, "characters", "Ash"), { ...room, naming: naming("ash") }))
    );
    assert.equal(results.filter((r) => r.status === "fulfilled" && r.value.ok).length, 1);
    assert.ok(results.every((r) => r.status === "fulfilled" || taken(r.reason)), "every other is name_taken");
  });
}

/** The stores that hold what an entity holds, and the registry they share a database with (`WriteFence.registered`). */
export interface EntityStores {
  entities: EntityStore;
  /** Absent where a store has no implementation beside this registry (memory: only the stats). */
  data?: PlayerDataStore;
  files?: PlayerFileIndex;
  stats: StatsStore;
  /** With one, the registry's own writes are fenced by it like every other write. */
  privacy?: PrivacyLog;
}

/**
 * A write to an entity that says so (`registered`) finds the entity in the registry in its own atomic step, or
 * writes nothing: nothing ever lands under an entity that was deleted, or never was.
 */
export function entityWritesContract(name: string, create: () => Promise<EntityStores> | EntityStores): void {
  const DEFS = '{"version":1}';
  const at = "2026-11-18T12:00:00.000Z";
  const room = { maxOfType: 10, maxTotal: 10 };
  const stat = (statName: string, value: number): StatWrite => ({ name: statName, period: "all", keep: ["all"], aggregation: "sum", value });
  const entry = { name: "save", size: 1, contentType: "application/octet-stream", etag: "e".repeat(64), updatedAt: at };
  /** Every kind of write to an entity, each saying it must be registered. */
  const writes = (s: EntityStores, player: string, id: string) => [
    ...(s.data ? [() => s.data!.set(OWNER, player, "k", "1", { maxKeys: 10, registered: true }, id)] : []),
    ...(s.data ? [() => s.data!.apply(OWNER, player, [{ op: "set", key: "b", value: "1" }], { maxKeys: 10, registered: true }, id)] : []),
    ...(s.files ? [() => s.files!.put(OWNER, player, { ...entry, registered: true }, { maxFiles: 10, maxTotalBytes: 100 }, id)] : []),
    () => s.stats.apply(OWNER, player, [stat("xp", 1)], { at, definitions: DEFS, registered: true }, id),
  ];
  const nothingUnder = async (s: EntityStores, player: string) => {
    for (const store of [s.data, s.files, s.stats]) if (store) assert.deepEqual((await store.entities(OWNER, player)).filter((e) => e !== ""), []);
  };

  test(`${name}: a write to an entity that is not registered is refused in its own step and writes nothing`, async () => {
    const s = await create();
    await s.stats.setDefinitions(OWNER, DEFS, []);
    for (const [i, write] of writes(s, "p", entityId(1)).entries()) await assert.rejects(write(), EntityGoneError, `write ${i}`);
    await nothingUnder(s, "p");
    // Registered under another player, another scope or another project is not registered here.
    await s.entities.create(OWNER, "q", entity(1), room);
    await s.entities.create("project:p1:scope:editor", "p", entity(2), room);
    for (const id of [entityId(1), entityId(2)]) {
      for (const [i, write] of writes(s, "p", id).entries()) await assert.rejects(write(), EntityGoneError, `${id}, write ${i}`);
    }
    await nothingUnder(s, "p");
  });

  test(`${name}: a write to a registered entity lands, and after the entity is deleted the same write is refused`, async () => {
    const s = await create();
    await s.stats.setDefinitions(OWNER, DEFS, []);
    await s.entities.create(OWNER, "p", entity(1), room);
    for (const write of writes(s, "p", entityId(1))) await write();
    assert.deepEqual((await s.stats.list(OWNER, "p", entityId(1))).map((v) => v.value), [1]);
    assert.equal(await s.entities.delete(OWNER, "p", entityId(1)), true);
    for (const [i, write] of writes(s, "p", entityId(1)).entries()) await assert.rejects(write(), EntityGoneError, `write ${i}`);
    assert.deepEqual((await s.stats.list(OWNER, "p", entityId(1))).map((v) => v.value), [1], "the refused sum added nothing");
    // A write that does not ask is not checked: that is the app's to set, on every write to an entity.
    if (s.data) assert.equal((await s.data.set(OWNER, "p", "k", "1", { maxKeys: 10 }, entityId(1))).ok, true);
  });

  test(`${name}: writes and a delete of the entity at once never leave anything under it`, async () => {
    const s = await create();
    await s.stats.setDefinitions(OWNER, DEFS, []);
    for (let round = 0; round < 5; round++) {
      const id = entityId(100 + round);
      await s.entities.create(OWNER, "p", entity(100 + round), room);
      const racing = writes(s, "p", id).map((write) => write().catch((err: unknown) => err));
      // The deletion as the app runs it: the row first, then what the entity holds.
      const deletion = (async () => {
        await s.entities.delete(OWNER, "p", id);
        await s.stats.deleteEntity(OWNER, "p", id);
        for (const e of s.data ? await s.data.list(OWNER, "p", id) : []) await s.data!.delete(OWNER, "p", e.key, id);
        for (const f of s.files ? await s.files.list(OWNER, "p", id) : []) await s.files!.delete(OWNER, "p", f.name, id);
      })();
      const results = await Promise.all(racing);
      await deletion;
      for (const result of results) assert.ok(!(result instanceof Error) || result instanceof EntityGoneError, String(result));
      await nothingUnder(s, "p");
    }
  });

  test(`${name}: a board of entities ranks registered entities of one type only: no player's own value, no other type, nothing deleted`, async () => {
    const s = await create();
    await s.stats.setDefinitions(OWNER, DEFS, []);
    await s.stats.setDisplayName(OWNER, "p", "Pat", "s1");
    await s.entities.create(OWNER, "p", entity(1, "characters", "Hero"), room);
    await s.entities.create(OWNER, "p", entity(2, "characters", "Mage"), room);
    await s.entities.create(OWNER, "q", entity(3, "characters", "Rogue"), room);
    await s.entities.create(OWNER, "q", entity(4, "pets", "Rex"), room);
    await s.entities.create("project:p1:scope:editor", "p", entity(5, "characters", "Elsewhere"), room);
    const put = (owner: string, player: string, value: number, id?: string, when = at) =>
      s.stats.apply(owner, player, [{ name: "xp", period: "all", keep: ["all"], aggregation: "set", value }], { at: when, definitions: owner === OWNER ? DEFS : null }, id);
    await put(OWNER, "p", 50, entityId(1));
    await put(OWNER, "p", 90, entityId(2));
    await put(OWNER, "q", 90, entityId(3), "2026-11-18T11:00:00.000Z");
    await put(OWNER, "q", 999, entityId(4));
    await put(OWNER, "p", 999);
    await put(OWNER, "p", 999, entityId(7));
    await put("project:p1:scope:editor", "p", 999, entityId(5));
    const page = { order: "desc" as const, limit: 10, offset: 0 };
    const top = await s.stats.topEntities(OWNER, "xp", "all", "characters", page);
    // Equal values: the earlier one first.
    assert.deepEqual(top.map((r) => [r.entityId, r.type, r.name, r.playerId, r.value, r.displayName]), [
      [entityId(3), "characters", "Rogue", "q", 90, null],
      [entityId(2), "characters", "Mage", "p", 90, "Pat"],
      [entityId(1), "characters", "Hero", "p", 50, "Pat"],
    ]);
    assert.deepEqual((await s.stats.topEntities(OWNER, "xp", "all", "characters", { order: "asc", limit: 1, offset: 1 })).map((r) => r.entityId), [entityId(3)]);
    assert.deepEqual((await s.stats.topEntities(OWNER, "xp", "all", "pets", page)).map((r) => r.value), [999]);
    assert.deepEqual(await s.stats.topEntities(OWNER, "xp", "all", "dragons", page), []);
    // A board of players holds the player's own value alone.
    assert.deepEqual((await s.stats.top(OWNER, "xp", "all", page)).map((r) => [r.playerId, r.value]), [["p", 999]]);
    // A deleted entity is off its board at once, and its values go with `deleteEntity`, never the player's own.
    await s.entities.delete(OWNER, "p", entityId(2));
    assert.deepEqual((await s.stats.topEntities(OWNER, "xp", "all", "characters", page)).map((r) => r.entityId), [entityId(3), entityId(1)]);
    await s.stats.deleteEntity(OWNER, "p", entityId(2));
    await s.stats.deleteEntity(OWNER, "p", "");
    assert.deepEqual(await s.stats.list(OWNER, "p", entityId(2)), []);
    assert.deepEqual((await s.stats.list(OWNER, "p")).map((v) => v.value), [999]);
    assert.deepEqual((await s.stats.list(OWNER, "p", entityId(1))).map((v) => v.value), [50]);
  });

  test(`${name}: creating or renaming an entity is fenced like every write: past a deletion of the player it does nothing`, async (t) => {
    const s = await create();
    if (!s.privacy) return t.skip("no privacy log beside this registry");
    const subject = "entity-subject-hash";
    const fence = { generation: "", writeId: "w", subject };
    assert.equal((await s.entities.create(OWNER, "p", entity(1), { ...room, ...fence })).ok, true);
    const record = await s.privacy.append(OWNER, { action: "account_deleted", actor: "player", subject, at, retained: {} });
    await assert.rejects(s.entities.create(OWNER, "p", entity(2), { ...room, ...fence }), FencedError);
    await assert.rejects(s.entities.rename(OWNER, "p", entityId(1), "Late", fence), FencedError);
    assert.deepEqual((await s.entities.list(OWNER, "p")).map((e) => e.name), ["e1"]);
    assert.equal((await s.entities.create(OWNER, "p", entity(3), { ...room, ...fence, generation: record.id })).ok, true);
  });
}

/** An inventory store, and what it shares its database with: the registry of entities and the privacy log, when it has them. */
export interface InventoryStores {
  inventory: InventoryStore;
  /** Absent where the store sees no registry: then every write that asks for one is refused. */
  entities?: EntityStore;
  /** With one, writes are fenced by it in their own step (`WriteFence.subject`). */
  privacy?: PrivacyLog;
}

/**
 * Inventories (`InventoryStore`): a change is applied whole or not at all, in order against running counts, with
 * the checks of `applyInventory` in the store's own atomic step; one root's changes never overlap.
 */
export function inventoryStoreContract(name: string, create: () => Promise<InventoryStores> | InventoryStores): void {
  const DEFS = '{"version":1}';
  const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 12, 0, second)).toISOString();
  const MAX = Number.MAX_SAFE_INTEGER;
  const grant = (item: string, amount: number, maxStack = MAX): InventoryOperation => ({ op: "grant", item, amount, maxStack });
  const consume = (item: string, amount: number, maxStack = MAX): InventoryOperation => ({ op: "consume", item, amount, maxStack });
  const purchase = (item: string, amount: number, price: Record<string, number>, maxStack = MAX): InventoryOperation => ({
    op: "purchase",
    item,
    amount,
    maxStack,
    price: Object.entries(price).map(([currency, cost]) => ({ currency, amount: cost })),
  });
  type By = WriteFence & { actor?: "player" | "server" };
  const apply = (store: InventoryStore, owner: string, player: string, operations: InventoryChange[], second = 0, fence: By = {}, entityId?: string) =>
    store.apply(owner, player, operations, { at: at(second), definitions: DEFS, actor: "server", ...fence }, entityId);
  const counts = async (store: InventoryStore, owner = OWNER, player = "p", entityId?: string) =>
    (await store.list(owner, player, entityId)).map((s) => [s.item, s.count]);
  const HOUR = 3600;
  /** A grant of a timed item: `amount` times `duration` seconds. */
  const timed = (item: string, amount: number, duration = HOUR): InventoryOperation => ({ op: "grant", item, amount, maxStack: 1, duration });
  const revoke = (item: string): InventoryOperation => ({ op: "revoke", item, amount: 1, maxStack: 1, duration: HOUR });
  /** A holder's history, newest first: [actor, op, item, delta, count, ref]. */
  const historyOf = async (store: InventoryStore, owner = OWNER, player = "p", entityId?: string) =>
    (await store.history(owner, player, { limit: 1000 }, entityId)).map((e) => [e.actor, e.op, e.item, e.delta, e.count, e.ref]);
  async function ready(owner = OWNER): Promise<InventoryStores> {
    const stores = await create();
    await stores.inventory.setDefinitions(owner, DEFS, { remove: [] });
    return stores;
  }

  test(`${name}: a paid rename takes the item and renames the entity in one step: never one without the other`, async (t) => {
    const s = await ready();
    if (!s.entities) return t.skip("no registry beside this store");
    const naming = (key: string) => ({ pool: "type:characters", key, at: at(0), releaseAfterMs: 0 });
    const room = { maxOfType: 10, maxTotal: 10 };
    const taken = (err: unknown) => err instanceof Error && err.name === "NameTakenError";
    const gone = (err: unknown) => err instanceof EntityGoneError;
    await s.entities.create(OWNER, "p", entity(1, "characters", "Ash"), { ...room, naming: naming("ash") });
    await s.entities.create(OWNER, "q", entity(2, "characters", "Bea"), { ...room, naming: naming("bea") });
    await apply(s.inventory, OWNER, "p", [grant("token", 1)]);
    const pay = (id: string): InventoryChange[] => [{ ...consume("token", 1), ref: `rename:${id}` }];
    const rename = (id: string, name: string, key: string) =>
      s.inventory.apply(OWNER, "p", pay(id), { at: at(1), definitions: DEFS, actor: "player", rename: { entityId: id, name, naming: naming(key) } });
    // Taken: nothing is consumed and nothing renamed.
    await assert.rejects(rename(entityId(1), "BEA", "bea"), taken);
    assert.deepEqual(await counts(s.inventory), [["token", 1]]);
    assert.equal((await s.entities.get(OWNER, "p", entityId(1)))?.name, "Ash");
    // Not the player's entity: the same, whoever's it is.
    await assert.rejects(rename(entityId(2), "Cy", "cy"), gone);
    assert.equal((await s.entities.get(OWNER, "q", entityId(2)))?.name, "Bea");
    assert.deepEqual(await counts(s.inventory), [["token", 1]]);
    // Paid: both, and the history names what was renamed.
    assert.equal((await rename(entityId(1), "Cy", "cy")).ok, true);
    assert.equal((await s.entities.get(OWNER, "p", entityId(1)))?.name, "Cy");
    assert.deepEqual(await counts(s.inventory), []);
    assert.deepEqual((await historyOf(s.inventory))[0], ["player", "consume", "token", -1, 0, `rename:${entityId(1)}`]);
    // Nothing left to pay with: refused, and the name stays.
    assert.deepEqual(await rename(entityId(1), "Dee", "dee"), { ok: false, reason: "insufficient_items", index: 0, item: "token" });
    assert.equal((await s.entities.get(OWNER, "p", entityId(1)))?.name, "Cy");
    assert.deepEqual((await s.entities.names(OWNER, "p")).map((n) => n.key), ["cy"]);
  });

  test(`${name}: the catalog is stored per owner, replaced whole only while it is the one expected, and removed`, async () => {
    const { inventory } = await create();
    assert.equal(await inventory.getDefinitions(OWNER), null);
    assert.equal(await inventory.setDefinitions(OWNER, DEFS, { remove: [] }), true);
    assert.equal(await inventory.setDefinitions(OWNER, '{"version":1,"x":1}', { remove: [] }, "something else"), false);
    assert.equal(await inventory.getDefinitions(OWNER), DEFS);
    assert.equal(await inventory.setDefinitions(OWNER, '{"version":1,"x":1}', { remove: [] }, DEFS), true);
    assert.equal(await inventory.getDefinitions(OWNER), '{"version":1,"x":1}');
    assert.equal(await inventory.getDefinitions("project:p1:scope:editor"), null);
    assert.equal(await inventory.setDefinitions("project:p1:scope:editor", DEFS, { remove: [] }, null), true, "none stored is expected as null");
    await inventory.setDefinitions(OWNER, null, { remove: [] });
    assert.equal(await inventory.getDefinitions(OWNER), null);
  });

  test(`${name}: grants, consumes and purchases apply in order as one change; an emptied stack goes and is answered with 0`, async () => {
    const { inventory } = await ready();
    const first = await apply(inventory, OWNER, "p", [grant("gold", 100), grant("potion", 3)], 1);
    assert.ok(first.ok);
    assert.deepEqual(first.stacks, [{ item: "gold", count: 100, updatedAt: at(1), expiresAt: null }, { item: "potion", count: 3, updatedAt: at(1), expiresAt: null }]);
    // The gold the grant adds pays for the sword in the same change, and the potions are used up.
    const second = await apply(inventory, OWNER, "p", [grant("gold", 50), purchase("sword", 1, { gold: 150 }), consume("potion", 3)], 2);
    assert.ok(second.ok);
    assert.deepEqual(second.stacks.map((s) => [s.item, s.count, s.updatedAt]), [["gold", 0, at(2)], ["sword", 1, at(2)], ["potion", 0, at(2)]]);
    assert.deepEqual(await counts(inventory), [["sword", 1]], "stacks at 0 are not kept");
    // A price in two currencies pays both.
    await apply(inventory, OWNER, "p", [grant("gold", 10), grant("gems", 10)], 3);
    const both = await apply(inventory, OWNER, "p", [purchase("shield", 2, { gold: 5, gems: 3 })], 4);
    assert.ok(both.ok);
    assert.deepEqual(await counts(inventory), [["gems", 4], ["shield", 2], ["sword", 1]]);
    assert.deepEqual((await inventory.list(OWNER, "p")).map((s) => s.updatedAt), [at(4), at(4), at(2)]);
  });

  test(`${name}: a change that would leave a count below 0 changes nothing and names the item, or the currency it pays with`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [grant("gold", 100), grant("potion", 2)]);
    assert.deepEqual(await apply(inventory, OWNER, "p", [grant("arrow", 5), consume("potion", 3)]), { ok: false, reason: "insufficient_items", index: 1, item: "potion" });
    assert.deepEqual(
      await apply(inventory, OWNER, "p", [purchase("sword", 1, { gold: 60 }), purchase("bow", 1, { gold: 60 })]),
      { ok: false, reason: "insufficient_items", index: 1, item: "gold" },
      "the last purchase that paid with it"
    );
    assert.deepEqual(await apply(inventory, OWNER, "p", [consume("nothing", 1)]), { ok: false, reason: "insufficient_items", index: 0, item: "nothing" });
    assert.deepEqual(await counts(inventory), [["gold", 100], ["potion", 2]], "nothing of a refused change is written");
    assert.ok((await apply(inventory, OWNER, "p", [purchase("sword", 1, { gold: 100 })])).ok, "down to 0 itself");
  });

  test(`${name}: a change that would leave a stack above its maxStack changes nothing; a lowered cap never refuses taking away`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [grant("potion", 20, 20), grant("gold", 1000)]);
    assert.deepEqual(await apply(inventory, OWNER, "p", [grant("gold", 1), grant("potion", 1, 20)]), { ok: false, reason: "stack_limit", index: 1, item: "potion", maxStack: 20 });
    assert.deepEqual(
      await apply(inventory, OWNER, "p", [purchase("ring", 2, { gold: 1 }, 1)]),
      { ok: false, reason: "stack_limit", index: 0, item: "ring", maxStack: 1 }
    );
    // The cap went down to 10 since: 20 are held. Taking some away is fine; adding is refused while above it.
    assert.ok((await apply(inventory, OWNER, "p", [consume("potion", 5, 10)])).ok);
    assert.deepEqual(await apply(inventory, OWNER, "p", [purchase("potion", 1, { gold: 1 }, 10)]), { ok: false, reason: "stack_limit", index: 0, item: "potion", maxStack: 10 });
    assert.deepEqual(await counts(inventory), [["gold", 1000], ["potion", 15]]);
  });

  test(`${name}: a price times an amount, or a total, past 2^53 - 1 changes nothing and names the operation`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [grant("gold", MAX - 1)]);
    assert.deepEqual(await apply(inventory, OWNER, "p", [grant("gem", 1), grant("gold", 2)]), { ok: false, reason: "out_of_range", index: 1, item: "gold" });
    assert.deepEqual(await apply(inventory, OWNER, "p", [purchase("castle", 3, { gold: Math.floor(MAX / 2) })]), { ok: false, reason: "out_of_range", index: 0, item: "gold" });
    assert.deepEqual(await counts(inventory), [["gold", MAX - 1]]);
    assert.ok((await apply(inventory, OWNER, "p", [grant("gold", 1)])).ok, "up to the limit itself");
    assert.deepEqual(await counts(inventory), [["gold", MAX]]);
  });

  test(`${name}: only the final counts are judged, so the order of a change's operations never decides whether it fits`, async () => {
    for (const reversed of [false, true]) {
      const { inventory } = await ready();
      await apply(inventory, OWNER, "p", [grant("gold", 10), grant("potion", 3, 3)]);
      // Passing 2^53 - 1, or 0, on the way is fine when the end is within range.
      const operations = [grant("gold", MAX - 5), purchase("ring", 1, { gold: 50 }), consume("potion", 3, 3)];
      const result = await apply(inventory, OWNER, "p", reversed ? [...operations].reverse() : operations);
      assert.ok(result.ok, `${reversed}: ${JSON.stringify(result)}`);
      assert.deepEqual(await counts(inventory), [["gold", MAX - 45], ["ring", 1]], String(reversed));
    }
    // A total past 2^53 - 1 at the end is still refused, naming the last operation that added to it.
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [grant("gold", MAX - 1)]);
    assert.deepEqual(await apply(inventory, OWNER, "p", [grant("gold", 3), purchase("ring", 1, { gold: 1 })]), { ok: false, reason: "out_of_range", index: 0, item: "gold" });
  });

  test(`${name}: a change decided under another catalog than the stored one writes nothing`, async () => {
    const { inventory } = await ready();
    assert.deepEqual(
      await inventory.apply(OWNER, "p", [grant("gold", 1)], { at: at(0), definitions: '{"version":1,"old":true}', actor: "server" }),
      { ok: false, reason: "definitions_changed" }
    );
    assert.deepEqual(await inventory.apply(OWNER, "p", [grant("gold", 1)], { at: at(0), definitions: null, actor: "server" }), {
      ok: false,
      reason: "definitions_changed",
    });
    assert.deepEqual(await counts(inventory), []);
  });

  test(`${name}: concurrent purchases never spend the same gold, and concurrent grants never lose one`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [grant("gold", 100)]);
    const results = await Promise.all(Array.from({ length: 20 }, () => apply(inventory, OWNER, "p", [purchase("potion", 1, { gold: 10 })])));
    assert.equal(results.filter((r) => r.ok).length, 10, JSON.stringify(results));
    assert.ok(results.every((r) => r.ok || r.reason === "insufficient_items"));
    assert.deepEqual(await counts(inventory), [["potion", 10]], "every gold spent once, and the gold stack is gone");
    await Promise.all(Array.from({ length: 20 }, () => apply(inventory, OWNER, "q", [grant("gold", 1)])));
    assert.deepEqual(await counts(inventory, OWNER, "q"), [["gold", 20]]);
  });

  test(`${name}: replacing the catalog removes the stacks of every item named to remove, of every holder of that owner only`, async () => {
    const { inventory } = await ready();
    const EDITOR = "project:p1:scope:editor";
    await inventory.setDefinitions(EDITOR, DEFS, { remove: [] });
    await apply(inventory, OWNER, "p", [grant("gold", 5), grant("sword", 1)]);
    await apply(inventory, OWNER, "q", [grant("sword", 1), grant("potion", 2), grant("arrow", 9)]);
    await apply(inventory, OWNER, "p", [grant("arrow", 1)], 0, {}, entityId(1));
    await apply(inventory, EDITOR, "p", [grant("sword", 1), grant("arrow", 1)]);
    assert.equal(await inventory.setDefinitions(OWNER, '{"version":1,"x":2}', { remove: ["sword", "arrow", "never.held"] }, DEFS), true);
    assert.deepEqual(await counts(inventory), [["gold", 5]]);
    assert.deepEqual(await counts(inventory, OWNER, "q"), [["potion", 2]]);
    assert.deepEqual(await counts(inventory, OWNER, "p", entityId(1)), [], "an entity's stacks too");
    assert.deepEqual(await counts(inventory, EDITOR), [["arrow", 1], ["sword", 1]], "another owner's stacks stay");
    // Nothing to remove: every stack stays.
    assert.equal(await inventory.setDefinitions(OWNER, DEFS, { remove: [] }), true);
    assert.deepEqual(await counts(inventory, OWNER, "q"), [["potion", 2]]);
    // Refused (not the catalog expected): nothing is removed.
    assert.equal(await inventory.setDefinitions(OWNER, '{"version":1,"x":3}', { remove: ["gold", "potion"] }, '{"version":1,"x":2}'), false);
    assert.deepEqual(await counts(inventory), [["gold", 5]]);
    await inventory.setDefinitions(OWNER, null, { remove: ["gold", "potion"] });
    assert.deepEqual([await counts(inventory), await counts(inventory, OWNER, "q")], [[], []]);
  });

  test(`${name}: replacing a catalog with keepOnly removes the stacks of every other item, of that owner only`, async () => {
    // For a stored catalog nobody can read: which items it held is unknown, so what is kept is named instead.
    const { inventory } = await ready();
    const EDITOR = "project:p1:scope:editor";
    await inventory.setDefinitions(EDITOR, DEFS, { remove: [] });
    await apply(inventory, OWNER, "p", [grant("gold", 5), grant("sword", 1)]);
    await apply(inventory, OWNER, "q", [grant("potion", 2), grant("arrow", 9)], 0, {}, entityId(1));
    await apply(inventory, EDITOR, "p", [grant("sword", 1)]);
    assert.equal(await inventory.setDefinitions(OWNER, '{"version":1,"x":2}', { keepOnly: ["gold", "potion"] }, DEFS), true);
    assert.deepEqual(await counts(inventory), [["gold", 5]]);
    assert.deepEqual(await counts(inventory, OWNER, "q", entityId(1)), [["potion", 2]]);
    assert.deepEqual(await counts(inventory, EDITOR), [["sword", 1]], "another owner's stacks stay");
    assert.equal(await inventory.setDefinitions(OWNER, null, { keepOnly: [] }), true);
    assert.deepEqual([await counts(inventory), await counts(inventory, OWNER, "q", entityId(1))], [[], []]);
  });

  test(`${name}: another owner, scope, player or entity is never reached by a change, a list or a deletion`, async () => {
    const { inventory } = await ready();
    const EDITOR = "project:p1:scope:editor";
    const OTHER = "project:p2:scope:production";
    for (const owner of [EDITOR, OTHER]) await inventory.setDefinitions(owner, DEFS, { remove: [] });
    await apply(inventory, OWNER, "p", [grant("gold", 1)]);
    await apply(inventory, EDITOR, "p", [grant("gold", 2)]);
    await apply(inventory, OTHER, "p", [grant("gold", 3)]);
    await apply(inventory, OWNER, "q", [grant("gold", 4)]);
    await apply(inventory, OWNER, "p", [grant("gold", 5)], 0, {}, entityId(1));
    await apply(inventory, OWNER, "p", [grant("gold", 6)], 0, {}, entityId(2));
    // One holder's gold never pays for another's purchase.
    assert.deepEqual(await apply(inventory, OWNER, "q", [purchase("sword", 1, { gold: 5 })]), { ok: false, reason: "insufficient_items", index: 0, item: "gold" });
    assert.deepEqual(await apply(inventory, OWNER, "p", [purchase("sword", 1, { gold: 2 })], 0, {}, entityId(1)), {
      ok: true,
      stacks: [{ item: "sword", count: 1, updatedAt: at(0), expiresAt: null }, { item: "gold", count: 3, updatedAt: at(0), expiresAt: null }],
    });
    assert.deepEqual(await counts(inventory), [["gold", 1]]);
    assert.deepEqual(await counts(inventory, EDITOR), [["gold", 2]]);
    assert.deepEqual(await counts(inventory, OTHER), [["gold", 3]]);
    assert.deepEqual(await counts(inventory, OWNER, "p", entityId(1)), [["gold", 3], ["sword", 1]]);
    assert.deepEqual(await inventory.entities(OWNER, "p"), ["", entityId(1), entityId(2)]);

    await inventory.deleteEntity(OWNER, "p", entityId(1));
    await inventory.deleteEntity(OWNER, "p", "");
    assert.deepEqual(await inventory.entities(OWNER, "p"), ["", entityId(2)], "an entity's deletion never removes the player's own");
    await inventory.deleteAll(OWNER, "p");
    assert.deepEqual(await inventory.entities(OWNER, "p"), []);
    assert.deepEqual(await counts(inventory, OWNER, "q"), [["gold", 4]]);
    assert.deepEqual(await counts(inventory, EDITOR), [["gold", 2]]);
    assert.deepEqual(await counts(inventory, OTHER), [["gold", 3]]);
  });

  test(`${name}: a change of another generation never builds on a stack; deleteWrittenBy removes only what is still that write's`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [grant("gold", 100), grant("potion", 1)], 0, { generation: "", writeId: "old" });
    // The next account under the same id: the old gold is no gold of its own.
    assert.deepEqual(
      await apply(inventory, OWNER, "p", [purchase("sword", 1, { gold: 10 })], 1, { generation: "7", writeId: "new" }),
      { ok: false, reason: "insufficient_items", index: 0, item: "gold" }
    );
    const granted = await apply(inventory, OWNER, "p", [grant("gold", 5)], 1, { generation: "7", writeId: "new" });
    assert.ok(granted.ok);
    assert.deepEqual(granted.stacks.map((s) => s.count), [5], "started over, as if nothing were stored");
    await apply(inventory, OWNER, "p", [grant("arrow", 2)], 2, { generation: "7", writeId: "late" });
    await apply(inventory, OWNER, "p", [grant("gold", 1)], 3, { generation: "7", writeId: "later" });
    await inventory.deleteWrittenBy(OWNER, "p", "old");
    await inventory.deleteWrittenBy(OWNER, "p", "new");
    assert.deepEqual(await counts(inventory), [["arrow", 2], ["gold", 6]], "the potion was still the old write's; the gold is a later one's");
    await inventory.deleteWrittenBy(OWNER, "p", "late", entityId(1));
    assert.deepEqual(await counts(inventory), [["arrow", 2], ["gold", 6]], "another entity's rows only");
    await inventory.deleteWrittenBy(OWNER, "p", "late");
    assert.deepEqual(await counts(inventory), [["gold", 6]]);
  });

  test(`${name}: a change to an entity that is not registered, or no longer, is refused in its own step and writes nothing`, async () => {
    const s = await ready();
    for (const id of [entityId(1), entityId(2)]) {
      await assert.rejects(apply(s.inventory, OWNER, "p", [grant("gold", 1)], 0, { registered: true }, id), EntityGoneError, id);
    }
    if (!s.entities) return;
    await s.entities.create(OWNER, "q", entity(2), { maxOfType: 10, maxTotal: 10 });
    await s.entities.create(OWNER, "p", entity(1), { maxOfType: 10, maxTotal: 10 });
    await assert.rejects(apply(s.inventory, OWNER, "p", [grant("gold", 1)], 0, { registered: true }, entityId(2)), EntityGoneError, "another player's entity");
    assert.ok((await apply(s.inventory, OWNER, "p", [grant("gold", 1)], 0, { registered: true }, entityId(1))).ok);
    await s.entities.delete(OWNER, "p", entityId(1));
    await assert.rejects(apply(s.inventory, OWNER, "p", [grant("gold", 1)], 0, { registered: true }, entityId(1)), EntityGoneError);
    assert.deepEqual(await counts(s.inventory, OWNER, "p", entityId(1)), [["gold", 1]], "the refused grant added nothing");
    assert.deepEqual(await s.inventory.entities(OWNER, "q"), []);
  });

  test(`${name}: a change decided before a deletion of the player began is refused in its own step, and writes nothing`, async (t) => {
    const s = await ready();
    if (!s.privacy) return t.skip("no privacy log beside this store");
    const subject = "inventory-subject";
    await apply(s.inventory, OWNER, "p", [grant("gold", 10)], 0, { generation: "", writeId: "w0", subject });
    const record = await s.privacy.append(OWNER, { action: "account_deleted", actor: "player", subject, at: at(1), retained: {} });
    await assert.rejects(apply(s.inventory, OWNER, "p", [grant("gold", 5)], 2, { generation: "", writeId: "late", subject }), FencedError);
    await assert.rejects(apply(s.inventory, OWNER, "p", [purchase("sword", 1, { gold: 10 })], 2, { generation: "", writeId: "late", subject }), FencedError);
    assert.deepEqual(await counts(s.inventory), [["gold", 10]]);
    assert.ok((await apply(s.inventory, OWNER, "p", [grant("gold", 1)], 3, { generation: record.id, writeId: "next", subject })).ok);
    assert.deepEqual((await historyOf(s.inventory)).length, 2, "nor did the refused changes write history");
  });

  // --- history, timed items, bundles, consumeGrants, purchase limits ---

  test(`${name}: every change writes one history entry per item it moved, in its own step; a refused change writes none`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [grant("gold", 100), grant("potion", 2)], 1);
    await apply(inventory, OWNER, "p", [purchase("sword", 1, { gold: 30 }), consume("potion", 1)], 2, { actor: "player" });
    assert.deepEqual(await apply(inventory, OWNER, "p", [grant("arrow", 1), consume("potion", 5)], 3), { ok: false, reason: "insufficient_items", index: 1, item: "potion" });
    // Newest first; `count` is what the holder has of the item after the change; a price paid names what it bought.
    assert.deepEqual(await historyOf(inventory), [
      ["player", "consume", "potion", -1, 1, null],
      ["player", "pay", "gold", -30, 70, "sword"],
      ["player", "purchase", "sword", 1, 1, null],
      ["server", "grant", "potion", 2, 2, null],
      ["server", "grant", "gold", 100, 100, null],
    ]);
    const all = await inventory.history(OWNER, "p", { limit: 100 });
    assert.deepEqual(all.map((e) => [e.at, e.expiresAt]), [[at(2), null], [at(2), null], [at(2), null], [at(1), null], [at(1), null]]);
    assert.ok(all.every((e, i) => i === 0 || BigInt(e.id) < BigInt(all[i - 1].id)), "ids decrease, newest first");
    // Pages: `before` an id, `limit` at most.
    const page = await inventory.history(OWNER, "p", { limit: 2, before: all[1].id });
    assert.deepEqual(page.map((e) => e.id), [all[2].id, all[3].id]);
    assert.deepEqual(await inventory.history(OWNER, "p", { limit: 2, before: all[4].id }), []);
    // Each holder's own: another player, entity, scope or project has none of it.
    const others: [string, string, string | undefined][] = [
      [OWNER, "q", undefined],
      [OWNER, "p", entityId(1)],
      ["project:p1:scope:editor", "p", undefined],
      ["project:p2:scope:production", "p", undefined],
    ];
    for (const [owner, player, entity] of others) {
      assert.deepEqual(await historyOf(inventory, owner, player, entity), [], `${owner} ${player} ${entity}`);
    }
  });

  test(`${name}: history keeps a holder's newest 1000 entries and 365 days, pruned in the write step`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "q", [grant("gold", 1)], 0);
    assert.ok((await apply(inventory, OWNER, "p", Array.from({ length: 1005 }, (_, i) => grant(`i${i}`, 1)), 1)).ok);
    const kept = await inventory.history(OWNER, "p", { limit: 2000 });
    assert.equal(kept.length, 1000);
    assert.deepEqual([kept[0].item, kept[999].item], ["i1004", "i5"], "the oldest five went");
    // A year and a day later, the next write takes everything older than 365 days with it.
    await apply(inventory, OWNER, "p", [grant("gold", 1)], 366 * 24 * HOUR);
    assert.deepEqual((await inventory.history(OWNER, "p", { limit: 2000 })).map((e) => e.item), ["gold"]);
    assert.equal((await inventory.history(OWNER, "q", { limit: 10 })).length, 1, "another holder's are pruned by its own writes only");
  });

  test(`${name}: a timed item extends from when it runs out, or from now; ten years ahead at most; expired, it is absent`, async () => {
    const { inventory } = await ready();
    const first = await apply(inventory, OWNER, "p", [timed("vip", 2)], 0);
    assert.deepEqual(first.ok && first.stacks, [{ item: "vip", count: 1, updatedAt: at(0), expiresAt: at(2 * HOUR) }]);
    // Still active: extended from when it runs out, not from now.
    await apply(inventory, OWNER, "p", [timed("vip", 1)], 600);
    assert.deepEqual((await inventory.list(OWNER, "p")).map((s) => [s.item, s.count, s.expiresAt]), [["vip", 1, at(3 * HOUR)]]);
    // Past ten years ahead of now: refused whole.
    assert.deepEqual(await apply(inventory, OWNER, "p", [grant("gold", 1), timed("vip", 87600)], 600), { ok: false, reason: "duration_limit", index: 1, item: "vip", max: MAX_ITEM_DURATION });
    assert.ok((await apply(inventory, OWNER, "p", [timed("long", 87600)], 600)).ok, "ten years exactly");
    // Run out: the row stays (a season's pass that ran out at the end proves it for the claim days after), and the
    // holder's first write once it has been run out that long removes it.
    await apply(inventory, OWNER, "p", [grant("gold", 1)], 4 * HOUR);
    assert.deepEqual((await inventory.list(OWNER, "p")).map((s) => s.item), ["gold", "long", "vip"]);
    await apply(inventory, OWNER, "q", [timed("vip", 1)], 0);
    await apply(inventory, OWNER, "q", [grant("gold", 1)], HOUR + SEASON_CLAIM_DAYS * 86400 - 1);
    assert.deepEqual((await inventory.list(OWNER, "q")).map((s) => s.item), ["gold", "vip"]);
    await apply(inventory, OWNER, "q", [grant("gold", 1)], HOUR + SEASON_CLAIM_DAYS * 86400);
    assert.deepEqual((await inventory.list(OWNER, "q")).map((s) => s.item), ["gold"]);
    // A grant counts from now.
    const again = await apply(inventory, OWNER, "p", [timed("vip", 1)], 5 * HOUR);
    assert.deepEqual(again.ok && again.stacks.map((s) => [s.count, s.expiresAt]), [[1, at(6 * HOUR)]]);
    assert.deepEqual((await historyOf(inventory)).slice(0, 1), [["server", "grant", "vip", HOUR, 1, null]], "a timed item's delta is in seconds");
    assert.equal((await inventory.history(OWNER, "p", { limit: 1 }))[0].expiresAt, at(6 * HOUR));
  });

  test(`${name}: revoking a timed item ends it now, with a history entry; revoking one not held changes nothing`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [timed("vip", 1)], 0);
    const revoked = await apply(inventory, OWNER, "p", [revoke("vip")], 60);
    assert.deepEqual(revoked.ok && revoked.stacks, [{ item: "vip", count: 0, updatedAt: at(60), expiresAt: null }]);
    assert.deepEqual(await counts(inventory), []);
    assert.deepEqual((await historyOf(inventory))[0], ["server", "revoke", "vip", -(HOUR - 60), 0, null]);
    const twice = await apply(inventory, OWNER, "p", [revoke("vip")], 120);
    assert.ok(twice.ok);
    assert.equal((await historyOf(inventory)).length, 2, "nothing moved, nothing recorded");
  });

  test(`${name}: a bundle grants its contents instead of itself, and its price is paid once per bundle`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [grant("gold", 100)], 0);
    const starter: InventoryOperation = {
      op: "purchase",
      item: "starter",
      amount: 2,
      maxStack: 1,
      price: [{ currency: "gold", amount: 40 }],
      contents: [{ item: "potion", amount: 3, maxStack: 20 }, { item: "gold", amount: 5, maxStack: MAX }, { item: "vip", amount: 1, maxStack: 1, duration: HOUR }],
    };
    const bought = await apply(inventory, OWNER, "p", [starter], 1, { actor: "player" });
    assert.deepEqual(bought.ok && bought.stacks.map((s) => [s.item, s.count]), [["potion", 6], ["gold", 30], ["vip", 1]]);
    assert.deepEqual(await counts(inventory), [["gold", 30], ["potion", 6], ["vip", 1]], "the bundle itself is never held");
    assert.deepEqual((await historyOf(inventory)).slice(0, 4), [
      ["player", "pay", "gold", -80, 30, "starter"],
      ["player", "bundle", "vip", 2 * HOUR, 1, "starter"],
      ["player", "bundle", "gold", 10, 30, "starter"],
      ["player", "bundle", "potion", 6, 6, "starter"],
    ]);
    // Granted the same way; its contents keep their own caps.
    const granted = await apply(inventory, OWNER, "p", [{ ...starter, op: "grant", price: undefined, amount: 5 }], 2);
    assert.deepEqual(granted, { ok: false, reason: "stack_limit", index: 0, item: "potion", maxStack: 20 });
    assert.ok((await apply(inventory, OWNER, "p", [{ ...starter, op: "grant", price: undefined, amount: 1 }], 2)).ok);
    assert.deepEqual(await counts(inventory), [["gold", 35], ["potion", 9], ["vip", 1]]);
    assert.equal((await historyOf(inventory))[0][1], "bundle");
  });

  test(`${name}: consuming an item with consumeGrants grants them in the same step`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [grant("chest", 2)], 0);
    const chest: InventoryOperation = {
      op: "consume",
      item: "chest",
      amount: 2,
      maxStack: MAX,
      consumeGrants: [{ item: "gold", amount: 50, maxStack: MAX }, { item: "vip", amount: 1, maxStack: 1, duration: HOUR }],
    };
    const opened = await apply(inventory, OWNER, "p", [chest], 1, { actor: "player" });
    assert.deepEqual(opened.ok && opened.stacks.map((s) => [s.item, s.count, s.expiresAt]), [["chest", 0, null], ["gold", 100, null], ["vip", 1, at(1 + 2 * HOUR)]]);
    assert.deepEqual((await historyOf(inventory)).slice(0, 3), [
      ["player", "use", "vip", 2 * HOUR, 1, "chest"],
      ["player", "use", "gold", 100, 100, "chest"],
      ["player", "consume", "chest", -2, 0, null],
    ]);
    // Not held: nothing is granted either.
    assert.deepEqual(await apply(inventory, OWNER, "p", [chest], 2), { ok: false, reason: "insufficient_items", index: 0, item: "chest" });
    assert.deepEqual(await counts(inventory), [["gold", 100], ["vip", 1]]);
  });

  /** A purchase of `item` for 1 gold each, limited to `count` per `per` in the period `period`. */
  const limited = (item: string, amount: number, count: number, period: string, per: "ever" | "daily" = "daily"): InventoryOperation => ({
    ...purchase(item, amount, { gold: 1 }),
    purchaseLimit: { count, per, period },
  });

  test(`${name}: a purchase limit is counted per holder and period in the store's step; grants never count`, async () => {
    const { inventory } = await ready();
    for (const [player, entity] of [["p", undefined], ["q", undefined], ["p", entityId(1)]] as const) {
      await apply(inventory, OWNER, player, [grant("gold", 1000)], 0, {}, entity);
    }
    assert.ok((await apply(inventory, OWNER, "p", [limited("deal", 1, 2, "2026-12-01")], 1)).ok);
    assert.ok((await apply(inventory, OWNER, "p", [limited("deal", 1, 2, "2026-12-01")], 2)).ok);
    assert.deepEqual(await apply(inventory, OWNER, "p", [grant("gems", 1), limited("deal", 1, 2, "2026-12-01")], 3), {
      ok: false,
      reason: "purchase_limit",
      index: 1,
      item: "deal",
      limit: 2,
      per: "daily",
    });
    assert.deepEqual(await counts(inventory), [["deal", 2], ["gold", 998]], "nothing of the refused change was written");
    // Another holder has its own count; a server's grant counts toward none.
    assert.ok((await apply(inventory, OWNER, "q", [limited("deal", 2, 2, "2026-12-01")], 4)).ok);
    assert.ok((await apply(inventory, OWNER, "p", [limited("deal", 2, 2, "2026-12-01")], 4, {}, entityId(1))).ok);
    assert.ok((await apply(inventory, OWNER, "p", [grant("deal", 5)], 5)).ok);
    assert.deepEqual((await inventory.purchases(OWNER, "p")).map((c) => [c.item, c.period, c.count, c.updatedAt]), [["deal", "2026-12-01", 2, at(2)]]);
    // The next period starts over; more than the limit in one purchase is refused too.
    assert.equal((await apply(inventory, OWNER, "p", [limited("deal", 3, 2, "2026-12-02")], 6)).ok, false);
    assert.ok((await apply(inventory, OWNER, "p", [limited("deal", 2, 2, "2026-12-02")], 6)).ok);
    assert.deepEqual((await inventory.purchases(OWNER, "p")).map((c) => [c.item, c.period, c.count]), [["deal", "2026-12-02", 2]]);
    // Another generation's count is no count to build on (nor its gold).
    const next = { generation: "7", writeId: "next" };
    assert.ok((await apply(inventory, OWNER, "p", [grant("gold", 2), limited("deal", 2, 2, "2026-12-02")], 7, next)).ok);
  });

  test(`${name}: two purchases at once never pass a purchase limit together`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [grant("gold", 1000)], 0);
    const results = await Promise.all(Array.from({ length: 12 }, () => apply(inventory, OWNER, "p", [limited("pack", 1, 3, "all", "ever")], 1)));
    assert.equal(results.filter((r) => r.ok).length, 3, JSON.stringify(results));
    assert.ok(results.every((r) => r.ok || r.reason === "purchase_limit"));
    assert.deepEqual(await counts(inventory), [["gold", 997], ["pack", 3]]);
    assert.deepEqual((await inventory.purchases(OWNER, "p")).map((c) => [c.item, c.count]), [["pack", 3]]);
  });

  test(`${name}: a catalog change records each stack it removes as removed by admin, and drops those items' purchase counts`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [grant("gold", 5), grant("sword", 1), limited("deal", 1, 5, "all", "ever")], 0);
    await apply(inventory, OWNER, "q", [grant("sword", 1), timed("vip", 1)], 0, {}, entityId(1));
    await apply(inventory, OWNER, "q", [timed("old", 1, 60)], 0);
    // A minute before the vip runs out; q's "old" ran out long ago: its row goes, but it was not held, so nothing
    // is recorded for it.
    assert.equal(await inventory.setDefinitions(OWNER, '{"version":1,"x":2}', { remove: ["sword", "vip", "deal", "old"] }, DEFS, at(HOUR - 60)), true);
    const removedOf = async (player: string, entity?: string) =>
      (await historyOf(inventory, OWNER, player, entity)).filter((e) => e[1] === "removed").map((e) => [e[0], e[2], e[3], e[4]]).sort((a, b) => String(a[1]).localeCompare(String(b[1])));
    assert.deepEqual(await removedOf("p"), [["admin", "deal", -1, 0], ["admin", "sword", -1, 0]]);
    assert.deepEqual(await removedOf("q", entityId(1)), [["admin", "sword", -1, 0], ["admin", "vip", -60, 0]], "a timed item's remaining seconds");
    assert.deepEqual(await removedOf("q"), []);
    assert.equal((await inventory.history(OWNER, "p", { limit: 10 })).find((e) => e.op === "removed")?.at, at(HOUR - 60));
    assert.deepEqual((await inventory.list(OWNER, "q")).map((s) => s.item), [], "the run-out row went too");
    assert.deepEqual(await inventory.purchases(OWNER, "p"), []);
    assert.deepEqual(await counts(inventory), [["gold", 4]]);
    assert.deepEqual(await counts(inventory, OWNER, "q"), []);
    // keepOnly (a stored catalog nobody can read) records the same way.
    assert.equal(await inventory.setDefinitions(OWNER, null, { keepOnly: [] }, undefined, at(3 * HOUR)), true);
    assert.deepEqual((await removedOf("p")).map((e) => e[1]), ["deal", "gold", "sword"]);
  });

  test(`${name}: history and purchase counts go with the account, with an entity, and with the write that left them`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [grant("gold", 100)], 0, { generation: "", writeId: "a" });
    await apply(inventory, OWNER, "p", [limited("deal", 1, 5, "all", "ever")], 1, { generation: "", writeId: "b" });
    await apply(inventory, OWNER, "p", [grant("gold", 1)], 2, { generation: "", writeId: "c" }, entityId(1));
    // An entity that holds nothing any more still has its history: it is listed, so an export covers it.
    await apply(inventory, OWNER, "p", [grant("arrow", 1)], 3, {}, entityId(2));
    await apply(inventory, OWNER, "p", [consume("arrow", 1)], 4, {}, entityId(2));
    await apply(inventory, OWNER, "q", [grant("gold", 1), limited("deal", 1, 5, "all", "ever")], 5);
    assert.deepEqual(await inventory.entities(OWNER, "p"), ["", entityId(1), entityId(2)]);

    await inventory.deleteWrittenBy(OWNER, "p", "b");
    assert.deepEqual((await historyOf(inventory)).map((e) => [e[1], e[2]]), [["grant", "gold"]], "the late write's entries went, the earlier write's stay");
    assert.deepEqual(await inventory.purchases(OWNER, "p"), []);
    await inventory.deleteEntity(OWNER, "p", entityId(2));
    assert.deepEqual(await historyOf(inventory, OWNER, "p", entityId(2)), []);
    assert.deepEqual(await inventory.entities(OWNER, "p"), ["", entityId(1)]);
    await inventory.deleteAll(OWNER, "p");
    assert.deepEqual([await historyOf(inventory), await historyOf(inventory, OWNER, "p", entityId(1)), await inventory.entities(OWNER, "p")], [[], [], []]);
    assert.equal((await historyOf(inventory, OWNER, "q")).length, 3, "another player's stay");
    assert.equal((await inventory.purchases(OWNER, "q")).length, 1);
  });

  // --- instances ---

  const INSTANCE_ID = /^ins_[A-Za-z0-9_-]{22}$/;
  /** A grant of `amount` new instances of an instanced item, each starting with `data`. */
  const forge = (item: string, amount: number, data = '{"level":1}', maxStack = MAX_INSTANCES_PER_HOLDER): InventoryOperation => ({
    op: "grant",
    item,
    amount,
    maxStack,
    instanced: { data },
  });
  /** A consume of exactly these instances of an instanced item. */
  const consumeIds = (item: string, ids: string[], consumeGrants?: InventoryOperation["consumeGrants"]): InventoryOperation => ({
    op: "consume",
    item,
    amount: ids.length,
    maxStack: MAX_INSTANCES_PER_HOLDER,
    instances: ids,
    ...(consumeGrants ? { consumeGrants } : {}),
  });
  const update = (instance: string, change: Omit<InstanceUpdate, "op" | "instance">): InstanceUpdate => ({ op: "update", instance, ...change });
  /** A holder's instances as [item, id, data, version, bound, createdAt], in the order listed. */
  const instancesOf = async (store: InventoryStore, owner = OWNER, player = "p", entityId?: string) =>
    (await store.list(owner, player, entityId)).flatMap((s) => (s.instances ?? []).map((i) => [s.item, i.id, i.data, i.version, i.bound, i.createdAt]));
  const idsOf = async (store: InventoryStore, item: string, owner = OWNER, player = "p", entityId?: string) =>
    (await store.list(owner, player, entityId)).find((s) => s.item === item)?.instances?.map((i) => i.id) ?? [];
  /** A holder's history, newest first: [op, item, delta, instance, count]. */
  const instanceHistoryOf = async (store: InventoryStore, owner = OWNER, player = "p", entityId?: string) =>
    (await store.history(owner, player, { limit: 1000 }, entityId)).map((e) => [e.op, e.item, e.delta, e.instance, e.count]);

  test(`${name}: an instanced grant creates one instance per unit, each with its own id and data; the count is how many are held`, async () => {
    const { inventory } = await ready();
    const first = await apply(inventory, OWNER, "p", [forge("sword", 3), grant("gold", 5)], 1);
    assert.ok(first.ok, JSON.stringify(first));
    const [swords, gold] = first.stacks;
    assert.deepEqual([swords.item, swords.count, gold.instances], ["sword", 3, undefined], "only an instanced stack lists instances");
    const created = swords.instances ?? [];
    assert.equal(created.length, 3);
    assert.ok(created.every((i) => INSTANCE_ID.test(i.id)), JSON.stringify(created));
    assert.equal(new Set(created.map((i) => i.id)).size, 3, "every id its own");
    assert.deepEqual(created.map((i) => [i.data, i.version, i.bound, i.createdAt]), Array(3).fill(['{"level":1}', 1, false, at(1)]));
    // Ordered by when each was created, then by id.
    const sorted = [...created].map((i) => i.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(created.map((i) => i.id), sorted);
    await apply(inventory, OWNER, "p", [forge("sword", 1, '{"level":9}')], 2);
    const listed = await instancesOf(inventory);
    assert.deepEqual(listed.map((i) => [i[0], i[2], i[5]]), [...Array(3).fill(["sword", '{"level":1}', at(1)]), ["sword", '{"level":9}', at(2)]]);
    assert.deepEqual((await inventory.list(OWNER, "p")).map((s) => [s.item, s.count]), [["gold", 5], ["sword", 4]]);
    // One history entry per instance, naming it; every other entry names none.
    const history = await instanceHistoryOf(inventory);
    assert.deepEqual(history.map((e) => [e[0], e[1], e[2], e[4]]), [["grant", "sword", 1, 4], ["grant", "gold", 5, 5], ...Array(3).fill(["grant", "sword", 1, 3])]);
    assert.deepEqual(new Set(history.filter((e) => e[1] === "sword").map((e) => e[3])), new Set(listed.map((i) => i[1])));
    assert.equal(history[1][3], null);
  });

  test(`${name}: a consume by id takes exactly those instances; an id this holder does not hold is not_found, and nothing changes`, async () => {
    const { inventory } = await ready();
    const EDITOR = "project:p1:scope:editor";
    const OTHER = "project:p2:scope:production";
    for (const owner of [EDITOR, OTHER]) await inventory.setDefinitions(owner, DEFS, { remove: [] });
    await apply(inventory, OWNER, "p", [forge("sword", 3), forge("shield", 1)]);
    await apply(inventory, OWNER, "q", [forge("sword", 1)]);
    await apply(inventory, OWNER, "p", [forge("sword", 1)], 0, {}, entityId(1));
    await apply(inventory, EDITOR, "p", [forge("sword", 1)]);
    await apply(inventory, OTHER, "p", [forge("sword", 1)]);
    const mine = await idsOf(inventory, "sword");
    const [shield] = await idsOf(inventory, "shield");
    const elsewhere = [
      ...(await idsOf(inventory, "sword", OWNER, "q")),
      ...(await idsOf(inventory, "sword", OWNER, "p", entityId(1))),
      ...(await idsOf(inventory, "sword", EDITOR)),
      ...(await idsOf(inventory, "sword", OTHER)),
      "ins_AAAAAAAAAAAAAAAAAAAAAA",
      shield,
    ];
    assert.equal(elsewhere.length, 6);
    // Another player's, entity's, scope's or project's instance, one nobody has, and one of another item: all alike.
    for (const id of elsewhere) {
      assert.deepEqual(await apply(inventory, OWNER, "p", [consumeIds("sword", [mine[0], id])]), { ok: false, reason: "not_found", index: 0, instance: id }, id);
      // An update names no item: the shield is p's own, and only the others are absent for it.
      if (id === shield) continue;
      assert.deepEqual(await apply(inventory, OWNER, "p", [grant("gold", 1), update(id, { bound: true })]), { ok: false, reason: "not_found", index: 1, instance: id }, id);
    }
    assert.deepEqual(await idsOf(inventory, "sword"), mine, "nothing of a refused change was written");
    assert.equal((await idsOf(inventory, "sword", OWNER, "q")).length, 1);
    assert.deepEqual((await instancesOf(inventory, OWNER, "q")).map((i) => [i[3], i[4]]), [[1, false]], "nor was another's instance updated");

    const used = await apply(inventory, OWNER, "p", [consumeIds("sword", [mine[2], mine[0]])], 1, { actor: "player" });
    assert.ok(used.ok);
    assert.deepEqual(used.stacks.map((s) => [s.item, s.count, s.instances?.map((i) => i.id)]), [["sword", 1, [mine[1]]]]);
    assert.deepEqual((await instanceHistoryOf(inventory)).slice(0, 2), [["consume", "sword", -1, mine[0], 1], ["consume", "sword", -1, mine[2], 1]]);
    // Taken once: the same id again is not_found; the last one empties the stack.
    assert.deepEqual(await apply(inventory, OWNER, "p", [consumeIds("sword", [mine[0]])]), { ok: false, reason: "not_found", index: 0, instance: mine[0] });
    const last = await apply(inventory, OWNER, "p", [consumeIds("sword", [mine[1]])], 2);
    assert.deepEqual(last.ok && last.stacks.map((s) => [s.item, s.count, s.instances]), [["sword", 0, []]]);
    assert.deepEqual((await inventory.list(OWNER, "p")).map((s) => s.item), ["shield"]);
  });

  test(`${name}: an update replaces data and bound and counts a version; ifVersion is checked in the step`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [forge("sword", 2)], 0);
    const [id, other] = await idsOf(inventory, "sword");
    const first = await apply(inventory, OWNER, "p", [update(id, { data: '{"level":2}' })], 1);
    assert.ok(first.ok);
    assert.deepEqual(first.stacks.map((s) => [s.item, s.count, s.instances?.map((i) => [i.id, i.data, i.version, i.bound])]), [
      ["sword", 2, [[id, '{"level":2}', 2, false], [other, '{"level":1}', 1, false]].sort((a, b) => (a[0] < b[0] ? -1 : 1))],
    ]);
    assert.ok((await apply(inventory, OWNER, "p", [update(id, { bound: true })], 2)).ok);
    const bound = (await instancesOf(inventory)).find((i) => i[1] === id);
    assert.deepEqual(bound?.slice(2), ['{"level":2}', 3, true, at(0)], "the data stays; the time is when it was created");
    // A version that is not the stored one changes nothing, and says which it is.
    assert.deepEqual(await apply(inventory, OWNER, "p", [update(other, { data: "{}" }), update(id, { bound: false, ifVersion: 2 })], 3), {
      ok: false,
      reason: "version_conflict",
      index: 1,
      instance: id,
      version: 3,
    });
    assert.deepEqual((await instancesOf(inventory)).map((i) => i[3]).sort(), [1, 3]);
    assert.ok((await apply(inventory, OWNER, "p", [update(id, { bound: false, ifVersion: 3 }), update(other, { data: '{"x":[1]}', bound: true })], 4)).ok);
    assert.deepEqual(
      (await instancesOf(inventory)).map((i) => i.slice(1, 5)).sort(),
      [[id, '{"level":2}', 4, false], [other, '{"x":[1]}', 2, true]].sort()
    );
    // History: one `update` per instance, moving nothing.
    assert.deepEqual((await instanceHistoryOf(inventory)).slice(0, 2).sort(), [["update", "sword", 0, id, 2], ["update", "sword", 0, other, 2]].sort());
  });

  test(`${name}: a bundle or consumeGrants creates instances of an instanced item it names, recorded per instance`, async () => {
    const { inventory } = await ready();
    const kit: InventoryOperation = {
      op: "grant",
      item: "kit",
      amount: 2,
      maxStack: 1,
      contents: [{ item: "sword", amount: 2, maxStack: 10, instanced: { data: '{"kit":true}' } }, { item: "gold", amount: 5, maxStack: MAX }],
    };
    const granted = await apply(inventory, OWNER, "p", [kit, forge("chest", 1, "{}")], 1);
    assert.deepEqual(granted.ok && granted.stacks.map((s) => [s.item, s.count, s.instances?.length]), [["sword", 4, 4], ["gold", 10, undefined], ["chest", 1, 1]]);
    assert.deepEqual((await instancesOf(inventory)).filter((i) => i[0] === "sword").map((i) => i[2]), Array(4).fill('{"kit":true}'));
    assert.deepEqual((await instanceHistoryOf(inventory)).filter((e) => e[1] === "sword").map((e) => [e[0], e[2], e[4]]), Array(4).fill(["bundle", 1, 4]));
    const [chest] = await idsOf(inventory, "chest");
    const opened = await apply(inventory, OWNER, "p", [consumeIds("chest", [chest], [{ item: "relic", amount: 3, maxStack: 5, instanced: { data: '{"r":1}' } }])], 2);
    assert.deepEqual(opened.ok && opened.stacks.map((s) => [s.item, s.count, s.instances?.length]), [["chest", 0, 0], ["relic", 3, 3]]);
    const relics = (await instanceHistoryOf(inventory)).slice(0, 4);
    assert.deepEqual(relics.map((e) => [e[0], e[1], e[2]]), [["use", "relic", 1], ["use", "relic", 1], ["use", "relic", 1], ["consume", "chest", -1]]);
    assert.ok(relics.every((e) => typeof e[3] === "string" && INSTANCE_ID.test(e[3])));
    // A cap holds as for any stack: the count is the number of instances.
    assert.deepEqual(await apply(inventory, OWNER, "p", [{ ...kit, amount: 1 }, forge("relic", 3, "{}", 5)], 3), { ok: false, reason: "stack_limit", index: 1, item: "relic", maxStack: 5 });
  });

  test(`${name}: a holder has at most ${MAX_INSTANCES_PER_HOLDER} instances, counted in the step, even when changes run at once`, async () => {
    const { inventory } = await ready();
    const full = MAX_INSTANCES_PER_HOLDER - 10;
    for (let made = 0, n = 0; made < full; made += MAX_INSTANCES_PER_REQUEST, n++) {
      assert.ok((await apply(inventory, OWNER, "p", [forge(`gem${n % 3}`, Math.min(MAX_INSTANCES_PER_REQUEST, full - made))])).ok);
    }
    // Ten more fit: of twenty changes adding one each at once, exactly ten land.
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => apply(inventory, OWNER, "p", [forge(`ring${i % 2}`, 1)])));
    assert.equal(results.filter((r) => r.ok).length, 10, JSON.stringify(results.filter((r) => !r.ok)[0]));
    assert.ok(results.every((r) => r.ok || (r.reason === "instance_limit" && r.limit === MAX_INSTANCES_PER_HOLDER && r.index === 0)));
    assert.equal((await instancesOf(inventory)).length, MAX_INSTANCES_PER_HOLDER);
    assert.deepEqual(await apply(inventory, OWNER, "p", [grant("gold", 1), forge("ring0", 1)]), { ok: false, reason: "instance_limit", index: 1, limit: MAX_INSTANCES_PER_HOLDER });
    // Taking away is never refused for it, and makes room; another holder has its own.
    const [one, two] = await idsOf(inventory, "ring0");
    assert.ok((await apply(inventory, OWNER, "p", [consumeIds("ring0", [one, two]), forge("ring1", 2)])).ok, "two out, two in: still the limit");
    assert.ok((await apply(inventory, OWNER, "p", [forge("ring0", 1)], 0, {}, entityId(1))).ok);
    assert.ok((await apply(inventory, OWNER, "q", [forge("ring0", 1)])).ok);
  });

  test(`${name}: a catalog change deletes the instances of the items it removes, recording each one as removed`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [forge("sword", 2), grant("gold", 3), forge("relic", 1)]);
    await apply(inventory, OWNER, "q", [forge("sword", 1)], 0, {}, entityId(1));
    const swords = await idsOf(inventory, "sword");
    const theirs = await idsOf(inventory, "sword", OWNER, "q", entityId(1));
    assert.equal(await inventory.setDefinitions(OWNER, '{"version":1,"x":2}', { remove: ["sword", "gold"] }, DEFS, at(10)), true);
    const removed = (await instanceHistoryOf(inventory)).filter((e) => e[0] === "removed");
    assert.deepEqual(removed.map((e) => [e[1], e[2], e[3], e[4]]).sort(), [["gold", -3, null, 0], ["sword", -1, swords[0], 0], ["sword", -1, swords[1], 0]].sort());
    assert.deepEqual((await instanceHistoryOf(inventory, OWNER, "q", entityId(1))).filter((e) => e[0] === "removed").map((e) => [e[1], e[2], e[3]]), [["sword", -1, theirs[0]]]);
    assert.deepEqual((await instancesOf(inventory)).map((i) => i[0]), ["relic"]);
    assert.deepEqual(await instancesOf(inventory, OWNER, "q", entityId(1)), []);
    // An instance of a removed item is gone for good: not consumed, not updated.
    const now = { at: at(11), definitions: '{"version":1,"x":2}', actor: "server" } as const;
    assert.deepEqual(await inventory.apply(OWNER, "p", [update(swords[0], { bound: true })], now), { ok: false, reason: "not_found", index: 0, instance: swords[0] });
    // keepOnly records the same way.
    await inventory.setDefinitions(OWNER, null, { keepOnly: [] }, undefined, at(20));
    assert.equal((await instanceHistoryOf(inventory)).filter((e) => e[0] === "removed" && e[1] === "relic" && e[3] !== null).length, 1);
    assert.deepEqual(await instancesOf(inventory), []);
  });

  test(`${name}: instances go with the account, with an entity, and with the write that left them; another generation's are none of its own`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [forge("sword", 2)], 0, { generation: "", writeId: "old" });
    const old = await idsOf(inventory, "sword");
    // The next account under the same id: the old instances are none to consume, update or count.
    const next = { generation: "7", writeId: "new" };
    assert.deepEqual(await apply(inventory, OWNER, "p", [consumeIds("sword", [old[0]])], 1, next), { ok: false, reason: "not_found", index: 0, instance: old[0] });
    assert.deepEqual(await apply(inventory, OWNER, "p", [update(old[1], { bound: true })], 1, next), { ok: false, reason: "not_found", index: 0, instance: old[1] });
    const fresh = await apply(inventory, OWNER, "p", [forge("sword", 1)], 1, next);
    assert.deepEqual(fresh.ok && fresh.stacks.map((s) => [s.count, s.instances?.length]), [[1, 1]], "started over, as if nothing were stored");
    assert.deepEqual((await instancesOf(inventory)).length, 1, "the old generation's instances of the item went with it");
    await apply(inventory, OWNER, "p", [forge("shield", 1)], 2, { generation: "7", writeId: "late" });
    const [own] = await idsOf(inventory, "sword");
    await apply(inventory, OWNER, "p", [update(own, { bound: true })], 3, { generation: "7", writeId: "later" });
    await inventory.deleteWrittenBy(OWNER, "p", "late");
    assert.deepEqual((await instancesOf(inventory)).map((i) => [i[0], i[4]]), [["sword", true]], "only the late write's stack went, with its instance");
    assert.deepEqual((await instanceHistoryOf(inventory)).filter((e) => e[1] === "shield"), [], "and its history entry");
    // An instance lives and goes with its stack: an update is a change of the stack, so a later write's.
    await inventory.deleteWrittenBy(OWNER, "p", "new");
    assert.deepEqual((await instancesOf(inventory)).length, 1, "updated since by another write: it stays");
    await inventory.deleteWrittenBy(OWNER, "p", "later");
    assert.deepEqual([await instancesOf(inventory), await counts(inventory)], [[], []], "the update's write takes the stack, and so every instance of it");

    await apply(inventory, OWNER, "p", [forge("sword", 1)], 4, next);
    await apply(inventory, OWNER, "p", [forge("sword", 1)], 4, {}, entityId(1));
    await apply(inventory, OWNER, "q", [forge("sword", 1)], 4);
    assert.deepEqual(await inventory.entities(OWNER, "p"), ["", entityId(1)]);
    await inventory.deleteEntity(OWNER, "p", entityId(1));
    assert.deepEqual(await instancesOf(inventory, OWNER, "p", entityId(1)), []);
    assert.equal((await instancesOf(inventory)).length, 1, "an entity's deletion never removes the player's own");
    await inventory.deleteAll(OWNER, "p");
    assert.deepEqual([await instancesOf(inventory), await inventory.entities(OWNER, "p")], [[], []]);
    assert.equal((await instancesOf(inventory, OWNER, "q")).length, 1, "another player's stay");
  });

  test(`${name}: an instance change decided before a deletion of the player began is refused in its own step`, async (t) => {
    const s = await ready();
    if (!s.privacy) return t.skip("no privacy log beside this store");
    const subject = "instance-subject";
    await apply(s.inventory, OWNER, "p", [forge("sword", 2)], 0, { generation: "", writeId: "w0", subject });
    const [id] = await idsOf(s.inventory, "sword");
    await s.privacy.append(OWNER, { action: "account_deleted", actor: "player", subject, at: at(1), retained: {} });
    for (const change of [[forge("sword", 1)], [consumeIds("sword", [id])], [update(id, { bound: true })]]) {
      await assert.rejects(apply(s.inventory, OWNER, "p", change, 2, { generation: "", writeId: "late", subject }), FencedError);
    }
    assert.deepEqual((await instancesOf(s.inventory)).map((i) => [i[3], i[4]]), [[1, false], [1, false]]);
  });

  // --- seasons -------------------------------------------------------------------------------------------------

  const ENDS = at(10 * HOUR);
  const reward = (item: string, amount: number, extra: Partial<InventoryGrant> = {}): InventoryGrant => ({ item, amount, maxStack: MAX, ...extra });
  /** Tier 1: free gold and premium gems; tier 2: free gold only; tier 3: a premium skin only. */
  const TIERS: SeasonClaim["tiers"] = [
    { tier: 1, free: [reward("gold", 10)], premium: [reward("gems", 5)] },
    { tier: 2, free: [reward("gold", 20)] },
    { tier: 3, premium: [reward("skin", 1, { maxStack: 1 })] },
  ];
  const season = (tiers = TIERS, named = false, endsAt = ENDS): SeasonClaim => ({ season: "s1", pass: { item: "s1.pass", endsAt }, tiers, named });
  const claimFor = (store: InventoryStore, claim: SeasonClaim, second = 0, fence: By = {}, player = "p", entity?: string, owner = OWNER) =>
    store.apply(owner, player, [], { at: at(second), definitions: DEFS, actor: fence.actor ?? "player", claim, ...fence }, entity);
  /** The season's pass, held until the season ends. */
  const pass = (op: "grant" | "purchase" = "grant", endsAt = ENDS): InventoryOperation => ({ op, item: "s1.pass", amount: 1, maxStack: 1, until: endsAt });
  const claimsOf = async (store: InventoryStore, player = "p", entity?: string, owner = OWNER) =>
    (await store.claims(owner, player, entity)).map((c) => [c.season, c.tier, c.track]);

  test(`${name}: a claim grants each unlocked tier's free rewards once, and its premium ones once while the pass is held`, async () => {
    const { inventory } = await ready();
    const first = await claimFor(inventory, season(), 1);
    assert.ok(first.ok, JSON.stringify(first));
    assert.deepEqual(first.claimed, [{ tier: 1, track: "free" }, { tier: 2, track: "free" }]);
    assert.deepEqual(first.stacks.map((s) => [s.item, s.count]), [["gold", 30]], "summed by item into one change");
    assert.deepEqual((await historyOf(inventory))[0], ["player", "claim", "gold", 30, 30, "s1"]);
    // Nothing left: an unnamed claim claims nothing and writes nothing.
    const again = await claimFor(inventory, season(), 2);
    assert.deepEqual(again, { ok: true, stacks: [], claimed: [] });
    // The pass bought later: the premium rewards of tiers claimed free are not lost.
    assert.ok((await apply(inventory, OWNER, "p", [pass()], 3)).ok);
    const premium = await claimFor(inventory, season(), 4);
    assert.ok(premium.ok);
    assert.deepEqual(premium.claimed, [{ tier: 1, track: "premium" }, { tier: 3, track: "premium" }]);
    assert.deepEqual(await counts(inventory), [["gems", 5], ["gold", 30], ["s1.pass", 1], ["skin", 1]]);
    assert.deepEqual(await claimsOf(inventory), [["s1", 1, "free"], ["s1", 1, "premium"], ["s1", 2, "free"], ["s1", 3, "premium"]]);
    assert.deepEqual((await inventory.claims(OWNER, "p")).map((c) => c.claimedAt), [at(1), at(4), at(1), at(4)]);
  });

  test(`${name}: named tiers are claimed whole or not at all: one with nothing left is tier_claimed, one waiting for the pass pass_required`, async () => {
    const { inventory } = await ready();
    assert.ok((await claimFor(inventory, season([TIERS[0]], true), 1)).ok);
    assert.deepEqual(await claimFor(inventory, season([TIERS[1], TIERS[0]], true), 2), { ok: false, reason: "pass_required", tier: 1 });
    assert.deepEqual(await claimFor(inventory, season([TIERS[2]], true), 2), { ok: false, reason: "pass_required", tier: 3 });
    assert.deepEqual(await counts(inventory), [["gold", 10]], "tier 2 was not claimed either");
    assert.ok((await apply(inventory, OWNER, "p", [pass()], 3)).ok);
    assert.ok((await claimFor(inventory, season([TIERS[0]], true), 4)).ok, "its premium rewards, now the pass is held");
    assert.deepEqual(await claimFor(inventory, season([TIERS[1], TIERS[0]], true), 5), { ok: false, reason: "tier_claimed", tier: 1 });
    assert.deepEqual(await claimsOf(inventory), [["s1", 1, "free"], ["s1", 1, "premium"]]);
  });

  test(`${name}: two claims at once never claim one track twice`, async () => {
    const { inventory } = await ready();
    await apply(inventory, OWNER, "p", [pass()], 0);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => claimFor(inventory, season(TIERS, i % 2 === 0), 1)));
    assert.equal(results.filter((r) => r.ok && (r.claimed?.length ?? 0) > 0).length, 1, JSON.stringify(results));
    assert.ok(results.every((r) => r.ok || r.reason === "tier_claimed"));
    assert.deepEqual(await counts(inventory), [["gems", 5], ["gold", 30], ["s1.pass", 1], ["skin", 1]]);
    assert.equal((await claimsOf(inventory)).length, 4);
  });

  test(`${name}: a pass is held once, until the season ends; after the end it still counts for the claim days, unless revoked`, async () => {
    const { inventory } = await ready();
    const bought = await apply(inventory, OWNER, "p", [grant("gems", 10), { ...pass("purchase"), price: [{ currency: "gems", amount: 10 }] }], 0);
    assert.deepEqual(bought.ok && bought.stacks.map((s) => [s.item, s.count, s.expiresAt]), [["gems", 0, null], ["s1.pass", 1, ENDS]]);
    assert.deepEqual((await historyOf(inventory))[1], ["server", "purchase", "s1.pass", 10 * HOUR, 1, null], "its delta: the seconds until the end");
    assert.deepEqual(await apply(inventory, OWNER, "p", [pass()], 1), { ok: false, reason: "stack_limit", index: 0, item: "s1.pass", maxStack: 1 });
    assert.deepEqual(await apply(inventory, OWNER, "q", [{ ...pass(), amount: 2 }], 1), { ok: false, reason: "stack_limit", index: 0, item: "s1.pass", maxStack: 1 });
    // After the end the row ran out (absent to readers), but stays for the claim days, and the premium rewards are claimed.
    const after = 10 * HOUR + 3600;
    await apply(inventory, OWNER, "p", [grant("gold", 1)], after);
    assert.deepEqual((await inventory.list(OWNER, "p")).map((s) => [s.item, s.expiresAt]), [["gold", null], ["s1.pass", ENDS]]);
    const late = await claimFor(inventory, season(), after + 1);
    assert.deepEqual(late.ok && late.claimed?.map((c) => c.track), ["free", "premium", "free", "premium"]);
    // Gone once it has been run out for the claim days, with the next write.
    await apply(inventory, OWNER, "p", [grant("gold", 1)], 10 * HOUR + SEASON_CLAIM_DAYS * 86400);
    assert.deepEqual((await inventory.list(OWNER, "p")).map((s) => s.item), ["gems", "gold", "skin"]);
    // A revoked pass is not held, now or after the end.
    await apply(inventory, OWNER, "q", [pass()], 0);
    await apply(inventory, OWNER, "q", [{ op: "revoke", item: "s1.pass", amount: 1, maxStack: 1, until: ENDS }], 1);
    const revoked = await claimFor(inventory, season(), after, {}, "q");
    assert.deepEqual(revoked.ok && revoked.claimed, [{ tier: 1, track: "free" }, { tier: 2, track: "free" }]);
    // Revoked after the end (a refund once it ran out): its row goes, so it no longer counts for the claim days.
    await apply(inventory, OWNER, "t", [pass()], 0);
    const refunded = await apply(inventory, OWNER, "t", [{ op: "revoke", item: "s1.pass", amount: 1, maxStack: 1, until: ENDS }], after);
    assert.deepEqual(refunded.ok && refunded.stacks.map((s) => [s.item, s.count, s.expiresAt]), [["s1.pass", 0, null]]);
    assert.deepEqual(await counts(inventory, OWNER, "t"), []);
    assert.deepEqual((await historyOf(inventory, OWNER, "t"))[0], ["server", "revoke", "s1.pass", 0, 0, null]);
    const lost = await claimFor(inventory, season(), after + 1, {}, "t");
    assert.deepEqual(lost.ok && lost.claimed?.map((c) => c.track), ["free", "free"]);
    // A pass that ran out before the end (the season was made longer since) is not held after its own end.
    await apply(inventory, OWNER, "r", [pass("grant", at(HOUR))], 0);
    const lengthened = await claimFor(inventory, season(TIERS, false, ENDS), 2 * HOUR, {}, "r");
    assert.deepEqual(lengthened.ok && lengthened.claimed?.map((c) => c.track), ["free", "free"]);
  });

  test(`${name}: a claim that would create more than ${MAX_INSTANCES_PER_REQUEST} instances is refused whole`, async () => {
    const { inventory } = await ready();
    const sword = (amount: number) => reward("sword", amount, { maxStack: 500, instanced: { data: "{}" } });
    const tiers = [{ tier: 1, free: [sword(20)] }, { tier: 2, free: [sword(10)] }];
    assert.deepEqual(await claimFor(inventory, season(tiers), 1), { ok: false, reason: "claim_too_large", limit: MAX_INSTANCES_PER_REQUEST });
    assert.deepEqual([await counts(inventory), await claimsOf(inventory)], [[], []]);
    const one = await claimFor(inventory, season([tiers[0]], true), 2);
    assert.deepEqual(one.ok && one.stacks.map((s) => [s.item, s.count, s.instances?.length]), [["sword", 20, 20]]);
    assert.equal((await inventory.history(OWNER, "p", { limit: 100 })).filter((e) => e.op === "claim" && e.instance !== null).length, 20);
  });

  test(`${name}: claims are the holder's own: another player, entity or owner claims its own, and a refused change claims nothing`, async () => {
    const { inventory } = await ready();
    const EDITOR = "project:p1:scope:editor";
    await inventory.setDefinitions(EDITOR, DEFS, { remove: [] });
    assert.ok((await claimFor(inventory, season(), 1)).ok);
    for (const [player, entity, owner] of [["q", undefined, OWNER], ["p", entityId(1), OWNER], ["p", undefined, EDITOR]] as const) {
      const result = await claimFor(inventory, season(), 2, {}, player, entity, owner);
      assert.deepEqual(result.ok && result.claimed?.length, 2, `${player} ${entity} ${owner}`);
      assert.deepEqual(await claimsOf(inventory, player, entity, owner), [["s1", 1, "free"], ["s1", 2, "free"]]);
    }
    // The rewards do not fit (a cap): nothing is claimed, so nothing is lost.
    const capped = [{ tier: 1, free: [reward("gold", 10, { maxStack: 5 })] }];
    assert.deepEqual(await claimFor(inventory, season(capped), 3, {}, "r"), { ok: false, reason: "stack_limit", index: 0, item: "gold", maxStack: 5 });
    assert.deepEqual(await claimsOf(inventory, "r"), []);
    // Another catalog than the one decided under: nothing.
    assert.deepEqual(
      await inventory.apply(OWNER, "r", [], { at: at(3), definitions: '{"version":1,"old":true}', actor: "player", claim: season() }),
      { ok: false, reason: "definitions_changed" }
    );
  });

  test(`${name}: claims go with the account, with an entity, and with the write that left them; another generation's are none of its own`, async () => {
    const { inventory } = await ready();
    assert.ok((await claimFor(inventory, season([TIERS[1]], true), 0, { generation: "", writeId: "old" })).ok);
    // The next account under the same id claims again, replacing the old claim.
    const next = { generation: "7", writeId: "new" };
    const again = await claimFor(inventory, season([TIERS[1]], true), 1, next);
    assert.deepEqual(again.ok && again.claimed, [{ tier: 2, track: "free" }]);
    assert.deepEqual(await claimsOf(inventory), [["s1", 2, "free"]]);
    assert.deepEqual(await claimFor(inventory, season([TIERS[1]], true), 2, next), { ok: false, reason: "tier_claimed", tier: 2 });
    // A pass of another generation is none of this one's.
    await apply(inventory, OWNER, "q", [pass()], 0, { generation: "", writeId: "x" });
    const other = await claimFor(inventory, season([TIERS[0]]), 1, { generation: "8", writeId: "y" }, "q");
    assert.deepEqual(other.ok && other.claimed, [{ tier: 1, track: "free" }]);
    // A late claim's rows go with its write id, its rewards and history too.
    assert.ok((await claimFor(inventory, season([TIERS[0]], true), 3, { generation: "7", writeId: "late" })).ok);
    await inventory.deleteWrittenBy(OWNER, "p", "late");
    assert.deepEqual(await claimsOf(inventory), [["s1", 2, "free"]]);
    assert.deepEqual((await historyOf(inventory)).filter((e) => e[2] === "gold").length, 2, "the late claim's entry went");
    // An entity holding only a claim is listed, so an export covers it.
    await claimFor(inventory, season([TIERS[1]]), 4, { writeId: "e1" }, "p", entityId(1));
    await claimFor(inventory, season([TIERS[1]]), 4, {}, "p", entityId(2));
    await inventory.deleteWrittenBy(OWNER, "p", "e1", entityId(1));
    await claimFor(inventory, season([TIERS[1]]), 4, {}, "q");
    assert.deepEqual(await inventory.entities(OWNER, "p"), ["", entityId(2)]);
    await inventory.deleteEntity(OWNER, "p", entityId(2));
    assert.deepEqual(await claimsOf(inventory, "p", entityId(2)), []);
    assert.deepEqual(await claimsOf(inventory), [["s1", 2, "free"]], "an entity's deletion never removes the player's own");
    await inventory.deleteAll(OWNER, "p");
    assert.deepEqual([await claimsOf(inventory), await inventory.entities(OWNER, "p")], [[], []]);
    assert.equal((await claimsOf(inventory, "q")).length, 2, "another player's stay");
  });

  test(`${name}: a list answers each stack with its instances of the same moment, while changes run`, async () => {
    const { inventory } = await ready();
    const sword = (amount: number): InventoryOperation => ({ op: "grant", item: "sword", amount, maxStack: 500, instanced: { data: "{}" } });
    const lists: Promise<InventoryStack[]>[] = [];
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i++) {
      writes.push(apply(inventory, OWNER, "p", [sword(1)], i));
      lists.push(inventory.list(OWNER, "p"));
    }
    await Promise.all(writes);
    for (const listed of await Promise.all(lists)) {
      for (const stack of listed) assert.equal(stack.instances?.length, stack.count, JSON.stringify(stack));
    }
  });

  test(`${name}: deleting players while the catalog removes their items never deadlocks, and leaves nothing`, async () => {
    const { inventory } = await ready();
    const sword = (amount: number): InventoryOperation => ({ op: "grant", item: "sword", amount, maxStack: 500, instanced: { data: "{}" } });
    const players = Array.from({ length: 8 }, (_, i) => `d${i}`);
    for (let round = 0; round < 3; round++) {
      for (const player of players) assert.ok((await apply(inventory, OWNER, player, [sword(3), grant("gold", 5)], round)).ok);
      await Promise.all([
        inventory.setDefinitions(OWNER, DEFS, { remove: ["sword", "gold"] }, undefined, at(round)),
        ...players.map((player) => inventory.deleteAll(OWNER, player)),
        inventory.setDefinitions(OWNER, DEFS, { remove: ["sword"] }, undefined, at(round)),
      ]);
      for (const player of players) assert.deepEqual(await inventory.list(OWNER, player), [], player);
    }
  });

  test(`${name}: a write that finds a row of a newer generation is late: refused in its step, and the newer instances stay`, async () => {
    const { inventory } = await ready();
    const sword = (amount: number): InventoryOperation => ({ op: "grant", item: "sword", amount, maxStack: 50, instanced: { data: "{}" } });
    assert.ok((await apply(inventory, OWNER, "p", [sword(2)], 1, { generation: "12", writeId: "new" })).ok);
    assert.ok((await claimFor(inventory, season([TIERS[1]]), 1, { generation: "12", writeId: "new" })).ok);
    // '' (never deleted), a shorter id, and a smaller one of the same length are all older: never compared as text alone.
    for (const old of ["", "9", "11"]) {
      await assert.rejects(apply(inventory, OWNER, "p", [sword(1)], 2, { generation: old, writeId: "late" }), FencedError, JSON.stringify(old));
      await assert.rejects(claimFor(inventory, season(), 2, { generation: old, writeId: "late" }), FencedError, JSON.stringify(old));
    }
    const [gold, held] = await inventory.list(OWNER, "p");
    assert.deepEqual([held.item, held.count, held.instances?.length, gold.count], ["sword", 2, 2, 20]);
    assert.equal((await inventory.history(OWNER, "p", { limit: 10 })).length, 3, "nothing of a late write");
    // A newer generation builds on nothing older, and its write takes the older instances' place.
    const next = await apply(inventory, OWNER, "p", [sword(1)], 3, { generation: "100", writeId: "next" });
    assert.deepEqual(next.ok && next.stacks.map((s) => [s.item, s.count, s.instances?.length]), [["sword", 1, 1]]);
  });

  test(`${name}: the season calendar is stored per owner, replaced only while it is the one expected, and moves the passes held`, async () => {
    const { inventory } = await ready();
    const EDITOR = "project:p1:scope:editor";
    await inventory.setDefinitions(EDITOR, DEFS, { remove: [] });
    assert.equal(await inventory.getSeasons(OWNER), null);
    const none = { definitions: DEFS, moves: [], pruned: [] };
    assert.equal(await inventory.setSeasons(OWNER, '{"v":1}', { ...none, expected: "other" }), false);
    // Decided under another catalog (which pass items move): nothing changes either.
    assert.equal(await inventory.setSeasons(OWNER, '{"v":1}', { ...none, expected: null, definitions: '{"version":1,"other":true}' }), false);
    assert.equal(await inventory.getSeasons(OWNER), null);
    assert.equal(await inventory.setSeasons(OWNER, '{"v":1}', { ...none, expected: null }), true);
    assert.equal(await inventory.getSeasons(OWNER), '{"v":1}');
    assert.equal(await inventory.getSeasons(EDITOR), null, "another owner's is its own");
    // Passes of the season, of every holder, move with its end; other items, other ends and other owners do not.
    await apply(inventory, OWNER, "p", [pass()], 0);
    await apply(inventory, OWNER, "q", [pass()], 0, {}, entityId(1));
    await apply(inventory, OWNER, "r", [pass("grant", at(HOUR))], 0);
    await apply(inventory, OWNER, "p", [timed("vip", 3)], 0);
    await apply(inventory, EDITOR, "p", [pass()], 0);
    const later = at(20 * HOUR);
    assert.equal(await inventory.setSeasons(OWNER, '{"v":2}', { ...none, expected: '{"v":1}', moves: [{ items: ["s1.pass", "vip"], from: ENDS, to: later }] }), true);
    const endOf = async (player: string, item: string, owner = OWNER, entity?: string) => (await inventory.list(owner, player, entity)).find((s) => s.item === item)?.expiresAt;
    assert.deepEqual(
      [await endOf("p", "s1.pass"), await endOf("q", "s1.pass", OWNER, entityId(1)), await endOf("r", "s1.pass"), await endOf("p", "vip"), await endOf("p", "s1.pass", EDITOR)],
      [later, later, at(HOUR), at(3 * HOUR), ENDS]
    );
    // A change decided under another calendar writes nothing.
    assert.deepEqual(await inventory.apply(OWNER, "s", [pass()], { at: at(0), definitions: DEFS, actor: "server", seasons: '{"v":1}' }), { ok: false, reason: "definitions_changed" });
    assert.ok((await inventory.apply(OWNER, "s", [pass()], { at: at(0), definitions: DEFS, actor: "server", seasons: '{"v":2}' })).ok);
    assert.equal(await inventory.setSeasons(OWNER, null, { ...none, expected: '{"v":2}' }), true);
    assert.equal(await inventory.getSeasons(OWNER), null);
  });

  test(`${name}: a season pruned from the calendar takes every claim of it, of every holder of the owner, and nothing else`, async () => {
    const { inventory } = await ready();
    const EDITOR = "project:p1:scope:editor";
    await inventory.setDefinitions(EDITOR, DEFS, { remove: [] });
    const s2 = (tiers = TIERS): SeasonClaim => ({ ...season(tiers), season: "s2" });
    await claimFor(inventory, season(), 1);
    await claimFor(inventory, season(), 1, {}, "q", entityId(1));
    await claimFor(inventory, s2(), 1);
    await claimFor(inventory, season(), 1, {}, "p", undefined, EDITOR);
    const none = { definitions: DEFS, moves: [], pruned: [] };
    assert.equal(await inventory.setSeasons(OWNER, '{"v":1}', { ...none, expected: null }), true);
    assert.equal(await inventory.setSeasons(OWNER, '{"v":2}', { ...none, expected: '{"v":1}', pruned: ["s1"] }), true);
    assert.deepEqual(await claimsOf(inventory), [["s2", 1, "free"], ["s2", 2, "free"]]);
    assert.deepEqual(await claimsOf(inventory, "q", entityId(1)), []);
    assert.equal((await claimsOf(inventory, "p", undefined, EDITOR)).length, 2, "another owner's stay");
    assert.deepEqual(await counts(inventory), [["gold", 60]], "what was claimed stays claimed");
  });

  test(`${name}: a claim decided before a deletion of the player began is refused in its own step`, async (t) => {
    const s = await ready();
    if (!s.privacy) return t.skip("no privacy log beside this store");
    const subject = "claim-subject";
    await s.privacy.append(OWNER, { action: "account_deleted", actor: "player", subject, at: at(0), retained: {} });
    await assert.rejects(claimFor(s.inventory, season(), 1, { generation: "", writeId: "late", subject }), FencedError);
    assert.deepEqual([await claimsOf(s.inventory), await counts(s.inventory)], [[], []]);
  });
}

/** An inventory store and the friend store it shares its database (or, in memory, its one step) with. */
export interface TradeStores {
  inventory: InventoryStore;
  friends: FriendStore;
  /** With one, both players' writes are fenced by it in the trade's own step (`WriteFence.subject`). */
  privacy?: PrivacyLog;
}

/**
 * Direct trade offers (`InventoryStore.offerTrade`, `settleTrade`, `endTrade`): nothing is held while an offer is
 * open, and accepting checks everything again and moves both players' parts in one atomic step over both.
 */
export function tradeStoreContract(name: string, make: () => Promise<TradeStores> | TradeStores): void {
  const DEFS = '{"version":1,"trading":true}';
  /** The stores, with the catalog text every change below is decided under stored for both owners. */
  const create = async (): Promise<TradeStores> => {
    const stores = await make();
    for (const owner of [OWNER, "project:p1:scope:editor"]) await stores.inventory.setDefinitions(owner, DEFS, { remove: [] });
    return stores;
  };
  const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 12, 0, 0) + second * 1000).toISOString();
  const DAY = "2026-12-01";
  const LIMITS: FriendLimits = { maxFriends: 10, maxIncoming: 10, maxFollowing: 10, maxBlocked: 10 };
  const MAX = Number.MAX_SAFE_INTEGER;
  const ITEMS: TradeRules["items"] = {
    gold: { maxStack: MAX, instanced: false },
    potion: { maxStack: 20, instanced: false },
    sword: { maxStack: 10, instanced: true },
  };
  const rules = (change: Partial<TradeRules> = {}): TradeRules => ({
    with: "anyone",
    hold: 0,
    maxOpenOffers: 10,
    maxOffersPerPair: 10,
    approvalWindow: 600,
    items: ITEMS,
    day: DAY,
    ...change,
  });
  let serial = 0;
  const tradeId = () => `trd_${String(serial++).padStart(22, "0")}`;
  const grant = (store: InventoryStore, player: string, item: string, amount: number, owner = OWNER) =>
    store.apply(owner, player, [{ op: "grant", item, amount, maxStack: MAX, ...(ITEMS[item]?.instanced ? { instanced: { data: `{"n":${amount}}` } } : {}) }], {
      at: at(0),
      definitions: DEFS,
      actor: "server",
    });
  const counts = async (store: InventoryStore, player: string, owner = OWNER) => (await store.list(owner, player)).map((s) => [s.item, s.count]);
  const swords = async (store: InventoryStore, player: string) => (await store.list(OWNER, player)).find((s) => s.item === "sword")?.instances ?? [];
  type Offer = { from: string; to: string; give: TradeLine[]; want?: TradeLine[]; id?: string; second?: number; ttl?: number; owner?: string };
  const offer = (store: InventoryStore, o: Offer, options: { rules?: TradeRules; fence?: WriteFence; subject?: string } = {}) =>
    store.offerTrade(
      o.owner ?? OWNER,
      { id: o.id ?? tradeId(), from: o.from, to: o.to, give: o.give, want: o.want ?? [], createdAt: at(o.second ?? 1), expiresAt: at((o.second ?? 1) + (o.ttl ?? 3600)) },
      { definitions: DEFS, rules: options.rules ?? rules(), ...(options.subject ? { subject: options.subject } : {}), ...(options.fence ?? {}) }
    );
  const accept = (
    store: InventoryStore,
    id: string,
    receiver: string,
    options: { second?: number; rules?: TradeRules; approval?: boolean; fence?: WriteFence; other?: WriteFence; definitions?: string; owner?: string } = {}
  ) =>
    store.settleTrade(options.owner ?? OWNER, id, {
      as: receiver,
      at: at(options.second ?? 10),
      definitions: options.definitions ?? DEFS,
      rules: options.rules ?? rules(),
      approval: options.approval ?? false,
      ...(options.fence ?? {}),
      other: options.other ?? {},
    });
  const approve = (store: InventoryStore, id: string, options: { second?: number; rules?: TradeRules } = {}) =>
    store.settleTrade(OWNER, id, { as: null, at: at(options.second ?? 20), definitions: DEFS, rules: options.rules ?? rules(), approval: true, other: {} });
  const friendsWith = async (s: TradeStores, a: string, b: string) => {
    await s.friends.write(OWNER, a, b, "request", { at: at(0), limits: LIMITS, other: {} });
    await s.friends.write(OWNER, b, a, "accept", { at: at(0), limits: LIMITS, other: {} });
  };
  const block = (s: TradeStores, blocker: string, blocked: string) => s.friends.write(OWNER, blocker, blocked, "block", { at: at(0), limits: LIMITS, other: {} });
  const ids = (offers: TradeOffer[]) => offers.map((o) => o.id);
  const made = (result: TradeOfferResult): TradeOffer => {
    assert.ok(result.ok, JSON.stringify(result));
    return result.offer;
  };

  test(`${name}: an accepted offer swaps stacks, currencies and instances in one step; instances keep their id, data and version`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 100);
    await grant(s.inventory, "a", "sword", 2);
    await grant(s.inventory, "b", "potion", 5);
    const [sword, kept] = await swords(s.inventory, "a");
    const o = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 40 }, { instance: sword.id }], want: [{ item: "potion", amount: 3 }] }));
    assert.deepEqual([o.state, o.from, o.to, o.settledAt], ["open", "a", "b", null]);
    // The sender's instance is named with what the receiver accepts: its item, version and data as offered.
    assert.deepEqual(o.give, [{ item: "gold", amount: 40 }, { instance: sword.id, item: "sword", version: 1, data: sword.data }]);
    assert.deepEqual(o.want, [{ item: "potion", amount: 3 }]);
    assert.deepEqual(await s.inventory.findTrade(OWNER, o.id), o);
    // Nothing is held in escrow while it is open.
    assert.deepEqual(await counts(s.inventory, "a"), [["gold", 100], ["sword", 2]]);

    const done = await accept(s.inventory, o.id, "b");
    assert.ok(done.ok, JSON.stringify(done));
    assert.deepEqual([done.offer.state, done.offer.settledAt], ["done", at(10)]);
    assert.deepEqual(await counts(s.inventory, "a"), [["gold", 60], ["potion", 3], ["sword", 1]]);
    assert.deepEqual(await counts(s.inventory, "b"), [["gold", 40], ["potion", 2], ["sword", 1]]);
    assert.deepEqual((await swords(s.inventory, "a")).map((i) => i.id), [kept.id]);
    const moved = await swords(s.inventory, "b");
    assert.deepEqual(moved.map(({ id, data, version, bound, createdAt }) => ({ id, data, version, bound, createdAt })), [
      { id: sword.id, data: sword.data, version: 1, bound: false, createdAt: sword.createdAt },
    ]);
    // History on both sides, by the trade's id only: never the other player's.
    const history = async (player: string) =>
      (await s.inventory.history(OWNER, player, { limit: 10 })).filter((e) => e.ref === o.id).map((e) => [e.op, e.item, e.delta, e.instance, e.count]);
    assert.deepEqual((await history("a")).sort(), [["trade_in", "potion", 3, null, 3], ["trade_out", "gold", -40, null, 60], ["trade_out", "sword", -1, sword.id, 1]].sort());
    assert.deepEqual((await history("b")).sort(), [["trade_in", "gold", 40, null, 40], ["trade_in", "sword", 1, sword.id, 1], ["trade_out", "potion", -3, null, 2]].sort());
    // Settled once: a second accept moves nothing.
    assert.deepEqual(await accept(s.inventory, o.id, "b", { second: 11 }), { ok: false, reason: "trade_closed", state: "done" });
    assert.deepEqual(await counts(s.inventory, "b"), [["gold", 40], ["potion", 2], ["sword", 1]]);
  });

  test(`${name}: a gift wants nothing; the receiver's want is checked at accept, never when offered`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 10);
    const gift = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 10 }] }));
    assert.ok((await accept(s.inventory, gift.id, "b")).ok);
    assert.deepEqual([await counts(s.inventory, "a"), await counts(s.inventory, "b")], [[], [["gold", 10]]]);
    // Wanting what the receiver does not hold is offered (the sender learns nothing of their side), and fails at accept.
    await grant(s.inventory, "a", "gold", 5);
    const asks = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 5 }], want: [{ item: "potion", amount: 1 }, { instance: "ins_0000000000000000000000" }] }));
    assert.deepEqual(await accept(s.inventory, asks.id, "b"), { ok: false, reason: "trade_unavailable" });
    assert.equal((await s.inventory.findTrade(OWNER, asks.id))?.state, "open", "it stays open");
  });

  test(`${name}: a sender who no longer holds the offer gets nothing moved at accept: trade_unavailable, and it stays open`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 50);
    await grant(s.inventory, "a", "sword", 1);
    await grant(s.inventory, "b", "potion", 5);
    const [sword] = await swords(s.inventory, "a");
    const o = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 50 }, { instance: sword.id }], want: [{ item: "potion", amount: 1 }] }));
    // Offering what one does not hold is refused at once: it is the sender's own side.
    assert.deepEqual(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 51 }] }), { ok: false, reason: "trade_unavailable" });
    assert.deepEqual(await offer(s.inventory, { from: "a", to: "b", give: [{ instance: "ins_1111111111111111111111" }] }), { ok: false, reason: "trade_unavailable" });
    await s.inventory.apply(OWNER, "a", [{ op: "consume", item: "gold", amount: 1, maxStack: MAX }], { at: at(2), definitions: DEFS, actor: "server" });
    assert.deepEqual(await accept(s.inventory, o.id, "b"), { ok: false, reason: "trade_unavailable" });
    assert.deepEqual([await counts(s.inventory, "a"), await counts(s.inventory, "b")], [[["gold", 49], ["sword", 1]], [["potion", 5]]]);
    // An instance changed since it was offered is not what the receiver read: refused too.
    await s.inventory.apply(OWNER, "a", [{ op: "grant", item: "gold", amount: 1, maxStack: MAX }, { op: "update", instance: sword.id, data: '{"n":9}' }], { at: at(3), definitions: DEFS, actor: "server" });
    assert.deepEqual(await accept(s.inventory, o.id, "b"), { ok: false, reason: "trade_unavailable" });
    assert.equal((await s.inventory.findTrade(OWNER, o.id))?.state, "open");
  });

  test(`${name}: two accepts of one offer at once move it once`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 100);
    const o = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 100 }] }));
    const results = await Promise.all([accept(s.inventory, o.id, "b"), accept(s.inventory, o.id, "b")]);
    assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
    assert.deepEqual(results.find((r) => !r.ok), { ok: false, reason: "trade_closed", state: "done" });
    assert.deepEqual([await counts(s.inventory, "a"), await counts(s.inventory, "b")], [[], [["gold", 100]]]);
  });

  test(`${name}: two offers of the same sword accepted at once: only one moves it`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "sword", 1);
    const [sword] = await swords(s.inventory, "a");
    const toB = made(await offer(s.inventory, { from: "a", to: "b", give: [{ instance: sword.id }] }));
    const toC = made(await offer(s.inventory, { from: "a", to: "c", give: [{ instance: sword.id }] }));
    const results = await Promise.all([accept(s.inventory, toB.id, "b"), accept(s.inventory, toC.id, "c")]);
    assert.deepEqual(results.map((r) => (r.ok ? "ok" : r.reason)).sort(), ["ok", "trade_unavailable"]);
    const holders = [await swords(s.inventory, "a"), await swords(s.inventory, "b"), await swords(s.inventory, "c")].map((l) => l.map((i) => i.id));
    assert.deepEqual(holders.flat(), [sword.id], "exactly one holder, never duplicated");
  });

  test(`${name}: trades in opposite directions between the same two players at once both complete`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 100);
    await grant(s.inventory, "b", "potion", 10);
    const pairs = [];
    for (let i = 0; i < 5; i++) {
      const ab = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }] }));
      const ba = made(await offer(s.inventory, { from: "b", to: "a", give: [{ item: "potion", amount: 1 }] }));
      pairs.push(accept(s.inventory, ab.id, "b"), accept(s.inventory, ba.id, "a"));
    }
    const results = await Promise.all(pairs);
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
    assert.deepEqual([await counts(s.inventory, "a"), await counts(s.inventory, "b")], [[["gold", 95], ["potion", 5]], [["gold", 5], ["potion", 5]]]);
  });

  test(`${name}: what is received in a trade is held: never traded on or consumed by the player until then; a server consumes it`, async () => {
    const s = await create();
    const held = rules({ hold: 3600 });
    await grant(s.inventory, "a", "gold", 100);
    await grant(s.inventory, "a", "sword", 1);
    await grant(s.inventory, "b", "gold", 10);
    const [sword] = await swords(s.inventory, "a");
    const o = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 30 }, { instance: sword.id }] }, { rules: held }));
    assert.ok((await accept(s.inventory, o.id, "b", { rules: held })).ok);
    const gold = (await s.inventory.list(OWNER, "b")).find((x) => x.item === "gold");
    assert.deepEqual([gold?.count, gold?.held, gold?.heldUntil], [40, 30, at(3610)]);
    assert.equal((await swords(s.inventory, "b"))[0].heldUntil, at(3610));
    // Only what was not received is traded on; held gold, and the held sword, are not.
    assert.deepEqual(await offer(s.inventory, { from: "b", to: "c", give: [{ item: "gold", amount: 11 }], second: 20 }, { rules: held }), { ok: false, reason: "trade_unavailable" });
    assert.deepEqual(await offer(s.inventory, { from: "b", to: "c", give: [{ instance: sword.id }], second: 20 }, { rules: held }), { ok: false, reason: "trade_unavailable" });
    const unheld = made(await offer(s.inventory, { from: "b", to: "c", give: [{ item: "gold", amount: 10 }], second: 20 }, { rules: held }));
    // The player neither consumes nor spends it; the game's server does.
    const consume = (actor: "player" | "server", amount: number, second: number) =>
      s.inventory.apply(OWNER, "b", [{ op: "consume", item: "gold", amount, maxStack: MAX }], { at: at(second), definitions: DEFS, actor });
    assert.deepEqual(await consume("player", 11, 30), { ok: false, reason: "item_held", index: 0, item: "gold" });
    assert.deepEqual(
      await s.inventory.apply(OWNER, "b", [{ op: "consume", item: "sword", amount: 1, maxStack: 10, instances: [sword.id] }], { at: at(30), definitions: DEFS, actor: "player" }),
      { ok: false, reason: "item_held", index: 0, item: "sword", instance: sword.id }
    );
    assert.ok((await consume("player", 5, 31)).ok, "what was not received is the player's to use");
    assert.ok((await consume("server", 30, 32)).ok, "a server takes held units, and the hold shrinks with them");
    const after = (await s.inventory.list(OWNER, "b")).find((x) => x.item === "gold");
    assert.deepEqual([after?.count, after?.held], [5, 5]);
    // Once the hold is over, it is the player's like anything else.
    assert.ok((await accept(s.inventory, unheld.id, "c", { rules: held, second: 40 })).ok === false, "only 5 left to give");
    assert.ok((await consume("player", 5, 3611)).ok);
  });

  test(`${name}: a daily limit counts what one player sends per UTC day, on both sides; another day starts over`, async () => {
    const s = await create();
    const limited = rules({ items: { ...ITEMS, gold: { maxStack: MAX, instanced: false, dailyLimit: 50 }, potion: { maxStack: 20, instanced: false, dailyLimit: 3 } } });
    await grant(s.inventory, "a", "gold", 200);
    await grant(s.inventory, "b", "potion", 10);
    const first = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 30 }], want: [{ item: "potion", amount: 2 }] }, { rules: limited }));
    assert.ok((await accept(s.inventory, first.id, "b", { rules: limited })).ok);
    const second = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 30 }] }, { rules: limited }));
    assert.deepEqual(await accept(s.inventory, second.id, "b", { rules: limited }), { ok: false, reason: "daily_limit", side: "from", item: "gold", limit: 50 });
    const third = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }], want: [{ item: "potion", amount: 2 }] }, { rules: limited }));
    assert.deepEqual(await accept(s.inventory, third.id, "b", { rules: limited }), { ok: false, reason: "daily_limit", side: "to", item: "potion", limit: 3 });
    assert.deepEqual([await counts(s.inventory, "a"), await counts(s.inventory, "b")], [[["gold", 170], ["potion", 2]], [["gold", 30], ["potion", 8]]]);
    // Counted per player, only what has a limit: theirs, so in their export.
    assert.deepEqual(await s.inventory.tradeCounts(OWNER, "a"), [{ item: "gold", day: DAY, amount: 30 }]);
    assert.deepEqual(await s.inventory.tradeCounts(OWNER, "b"), [{ item: "potion", day: DAY, amount: 2 }]);
    // The next UTC day starts over.
    assert.ok((await accept(s.inventory, second.id, "b", { rules: { ...limited, day: "2026-12-02" } })).ok);
    assert.deepEqual(await s.inventory.tradeCounts(OWNER, "a"), [{ item: "gold", day: "2026-12-02", amount: 30 }]);
    await s.inventory.deleteAll(OWNER, "a");
    assert.deepEqual(await s.inventory.tradeCounts(OWNER, "a"), []);
  });

  test(`${name}: the receiving side's maxStack and instance limit hold; a bound instance is never traded`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "potion", 20);
    await grant(s.inventory, "b", "potion", 15);
    const full = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "potion", amount: 6 }] }));
    assert.deepEqual(await accept(s.inventory, full.id, "b"), { ok: false, reason: "trade_unavailable" });
    await grant(s.inventory, "a", "sword", 2);
    const [bound, free] = await swords(s.inventory, "a");
    await s.inventory.apply(OWNER, "a", [{ op: "update", instance: bound.id, bound: true }], { at: at(1), definitions: DEFS, actor: "server" });
    assert.deepEqual(await offer(s.inventory, { from: "a", to: "b", give: [{ instance: bound.id }] }), { ok: false, reason: "trade_unavailable" });
    const o = made(await offer(s.inventory, { from: "a", to: "b", give: [{ instance: free.id }] }));
    await s.inventory.apply(OWNER, "a", [{ op: "update", instance: free.id, bound: true }], { at: at(2), definitions: DEFS, actor: "server" });
    assert.deepEqual(await accept(s.inventory, o.id, "b"), { ok: false, reason: "trade_unavailable" }, "bound since it was offered");
    // An item no longer tradable (not in the rules) is refused at accept too.
    const potions = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "potion", amount: 1 }] }));
    assert.deepEqual(await accept(s.inventory, potions.id, "b", { rules: rules({ items: { gold: ITEMS.gold } }) }), { ok: false, reason: "trade_unavailable" });
    assert.deepEqual(await accept(s.inventory, potions.id, "b", { definitions: '{"version":1,"other":true}' }), { ok: false, reason: "definitions_changed" });
  });

  test(`${name}: a wanted instance with a version is taken only at that version, at accept and at approve`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 100);
    await grant(s.inventory, "b", "sword", 1);
    const [sword] = await swords(s.inventory, "b");
    const pinned = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 10 }], want: [{ instance: sword.id, version: 1 }] }));
    assert.deepEqual(pinned.want, [{ instance: sword.id, version: 1 }]);
    const waiting = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 10 }], want: [{ instance: sword.id, version: 1 }] }));
    assert.ok((await accept(s.inventory, waiting.id, "b", { approval: true })).ok);
    // The receiver changes the sword after the offer (as a server update does): neither takes it any more.
    await s.inventory.apply(OWNER, "b", [{ op: "update", instance: sword.id, data: '{"n":9}' }], { at: at(11), definitions: DEFS, actor: "server" });
    assert.deepEqual(await accept(s.inventory, pinned.id, "b", { second: 12 }), { ok: false, reason: "trade_unavailable" });
    assert.deepEqual(await approve(s.inventory, waiting.id), { ok: false, reason: "trade_unavailable" });
    // Without a version, the instance is taken as it is at accept.
    const loose = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 10 }], want: [{ instance: sword.id }] }));
    assert.ok((await accept(s.inventory, loose.id, "b", { second: 13 })).ok);
    assert.equal((await swords(s.inventory, "a"))[0]?.version, 2);
  });

  test(`${name}: with friends, only mutual friends trade; ending the friendship cancels the remover's open offers, never the other's`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 100);
    await grant(s.inventory, "b", "gold", 100);
    const friendsOnly = rules({ with: "friends" });
    assert.deepEqual(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }] }, { rules: friendsOnly }), { ok: false, reason: "trade_refused" });
    await friendsWith(s, "a", "b");
    const o = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }] }, { rules: friendsOnly }));
    const back = made(await offer(s.inventory, { from: "b", to: "a", give: [{ item: "gold", amount: 1 }] }, { rules: friendsOnly }));
    await s.friends.remove(OWNER, "a", "b", "remove", { at: at(5) });
    // Read exactly as a's own cancel at that moment.
    assert.deepEqual(await s.inventory.findTrade(OWNER, o.id), { ...o, state: "cancelled", settledAt: at(5) });
    assert.deepEqual(await accept(s.inventory, o.id, "b", { rules: friendsOnly }), { ok: false, reason: "trade_closed", state: "cancelled" });
    // b's offer to a is b's: it stays open, and is refused at accept since the two are no longer friends.
    assert.equal((await s.inventory.findTrade(OWNER, back.id))?.state, "open");
    assert.deepEqual(await accept(s.inventory, back.id, "a", { rules: friendsOnly }), { ok: false, reason: "trade_refused" }, "no longer friends");
  });

  test(`${name}: the sender's block cancels their open and waiting offers to the receiver in its own step, as a cancel would; settled ones stay`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 100);
    await grant(s.inventory, "e", "gold", 100);
    // The sender's own block refuses a new offer.
    await block(s, "a", "c");
    assert.deepEqual(await offer(s.inventory, { from: "a", to: "c", give: [{ item: "gold", amount: 1 }] }), { ok: false, reason: "trade_refused" });
    const done = made(await offer(s.inventory, { from: "a", to: "e", give: [{ item: "gold", amount: 1 }] }));
    assert.ok((await accept(s.inventory, done.id, "e", { second: 2 })).ok);
    const waiting = made(await offer(s.inventory, { from: "a", to: "e", give: [{ item: "gold", amount: 2 }] }));
    assert.ok((await accept(s.inventory, waiting.id, "e", { second: 3, approval: true })).ok);
    const open = made(await offer(s.inventory, { from: "a", to: "e", give: [{ item: "gold", amount: 3 }] }));
    const short = made(await offer(s.inventory, { from: "a", to: "e", give: [{ item: "gold", amount: 4 }], ttl: 2 }));
    const toOther = made(await offer(s.inventory, { from: "a", to: "f", give: [{ item: "gold", amount: 1 }] }));
    const fromE = made(await offer(s.inventory, { from: "e", to: "a", give: [{ item: "gold", amount: 1 }] }));
    await s.friends.write(OWNER, "a", "e", "block", { at: at(5), limits: LIMITS, other: {} });
    assert.deepEqual(await s.inventory.findTrade(OWNER, open.id), { ...open, state: "cancelled", settledAt: at(5) });
    assert.deepEqual(await s.inventory.findTrade(OWNER, waiting.id), { ...waiting, state: "cancelled", settledAt: at(5), expiresAt: at(3 + 600) });
    assert.equal((await s.inventory.findTrade(OWNER, short.id))?.state, "open", "an expired one stays expired");
    assert.equal((await s.inventory.findTrade(OWNER, toOther.id))?.state, "open", "only those to the blocked player");
    assert.equal((await s.inventory.findTrade(OWNER, fromE.id))?.state, "open", "never the blocked player's own");
    assert.deepEqual(await accept(s.inventory, open.id, "e", { second: 6 }), { ok: false, reason: "trade_closed", state: "cancelled" });
    assert.deepEqual(await approve(s.inventory, waiting.id), { ok: false, reason: "trade_closed", state: "cancelled" });
    const seen = await s.inventory.trades(OWNER, "e", { at: at(6), settled: 50 });
    assert.deepEqual(ids(seen.incoming), []);
    assert.deepEqual(ids(seen.settled).sort(), [done.id, open.id, short.id, waiting.id].sort(), "nothing disappears");
    assert.deepEqual(ids(seen.outgoing), [fromE.id]);
  });

  test(`${name}: the receiver's own block hides offers from the blocked sender, made before or after, but never a done trade`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 100);
    const done = made(await offer(s.inventory, { from: "a", to: "d", give: [{ item: "gold", amount: 1 }] }));
    assert.ok((await accept(s.inventory, done.id, "d", { second: 2 })).ok);
    const before = made(await offer(s.inventory, { from: "a", to: "d", give: [{ item: "gold", amount: 2 }] }));
    await block(s, "d", "a");
    // The receiver's block is not the sender's to learn: the offer is made, and reads open to them.
    const hidden = made(await offer(s.inventory, { from: "a", to: "d", give: [{ item: "gold", amount: 3 }] }));
    assert.deepEqual(ids((await s.inventory.trades(OWNER, "a", { at: at(5), settled: 50 })).outgoing), [hidden.id, before.id]);
    const seen = await s.inventory.trades(OWNER, "d", { at: at(5), settled: 50 });
    assert.deepEqual([ids(seen.incoming), ids(seen.settled)], [[], [done.id]]);
    for (const id of [before.id, hidden.id]) {
      assert.deepEqual(await accept(s.inventory, id, "d"), { ok: false, reason: "not_found" });
      assert.deepEqual(await s.inventory.endTrade(OWNER, id, { as: "d", at: at(6) }), { ok: false, reason: "not_found" });
    }
    // Every one is in the receiver's export (`all`).
    const all = await s.inventory.trades(OWNER, "d", { at: at(5), settled: 50, all: true });
    assert.deepEqual([ids(all.incoming).sort(), ids(all.settled)], [[before.id, hidden.id].sort(), [done.id]]);
  });

  test(`${name}: an offer brings back the receiver's kept block of the sender's account, as a friend write does`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 10);
    await block(s, "r", "a");
    await s.friends.deleteAll(OWNER, "a", { subject: "subject-of-a", maxKept: 10 });
    // The id's new account offers: the block comes back, and its offer is hidden like any blocked one.
    const o = made(await offer(s.inventory, { from: "a", to: "r", give: [{ item: "gold", amount: 1 }] }, { subject: "subject-of-a" }));
    assert.deepEqual((await s.friends.list(OWNER, "r")).map((e) => `${e.playerId}:${e.state}`), ["a:blocked"]);
    assert.deepEqual(await accept(s.inventory, o.id, "r"), { ok: false, reason: "not_found" });
  });

  test(`${name}: an accept that brings back the sender's kept block of the receiver's account finds the offer cancelled`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 10);
    await block(s, "a", "r");
    await s.friends.deleteAll(OWNER, "r", { subject: "subject-of-r", maxKept: 10 });
    // A kept block is no row: a's offer to the id is made as to anyone.
    const o = made(await offer(s.inventory, { from: "a", to: "r", give: [{ item: "gold", amount: 1 }] }));
    const answer = await s.inventory.settleTrade(OWNER, o.id, { as: "r", at: at(10), definitions: DEFS, rules: rules(), approval: false, subject: "subject-of-r", other: {} });
    assert.deepEqual(answer, { ok: false, reason: "trade_closed", state: "cancelled" });
    assert.deepEqual(await s.inventory.findTrade(OWNER, o.id), { ...o, state: "cancelled", settledAt: at(10) });
    assert.deepEqual((await s.friends.list(OWNER, "a")).map((e) => `${e.playerId}:${e.state}`), ["r:blocked"]);
  });

  test(`${name}: a sender has at most maxOpenOffers open; a receiver sees only the newest 20, and an expired one is closed`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 1000);
    const two = rules({ maxOpenOffers: 2 });
    const first = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }], ttl: 100 }, { rules: two }));
    made(await offer(s.inventory, { from: "a", to: "c", give: [{ item: "gold", amount: 1 }] }, { rules: two }));
    assert.deepEqual(await offer(s.inventory, { from: "a", to: "d", give: [{ item: "gold", amount: 1 }] }, { rules: two }), { ok: false, reason: "open_offer_limit" });
    // One that expired no longer counts, and can no longer be accepted.
    assert.ok((await offer(s.inventory, { from: "a", to: "d", give: [{ item: "gold", amount: 1 }], second: 200 }, { rules: two })).ok);
    assert.deepEqual(await accept(s.inventory, first.id, "b", { second: 200 }), { ok: false, reason: "trade_closed", state: "expired" });

    // One sender fills no more than maxOffersPerPair of one receiver's slots; waiting ones count, settled ones not.
    const pair = rules({ maxOpenOffers: 50, maxOffersPerPair: 2 });
    await grant(s.inventory, "p", "gold", 10);
    const p1 = made(await offer(s.inventory, { from: "p", to: "q", give: [{ item: "gold", amount: 1 }] }, { rules: pair }));
    assert.ok((await accept(s.inventory, p1.id, "q", { approval: true })).ok);
    made(await offer(s.inventory, { from: "p", to: "q", give: [{ item: "gold", amount: 1 }] }, { rules: pair }));
    assert.deepEqual(await offer(s.inventory, { from: "p", to: "q", give: [{ item: "gold", amount: 1 }] }, { rules: pair }), { ok: false, reason: "pair_offer_limit" });
    assert.ok((await offer(s.inventory, { from: "p", to: "x", give: [{ item: "gold", amount: 1 }] }, { rules: pair })).ok, "another receiver is another pair");
    assert.ok((await s.inventory.endTrade(OWNER, p1.id, { as: "p", at: at(5) })).ok);
    assert.ok((await offer(s.inventory, { from: "p", to: "q", give: [{ item: "gold", amount: 1 }], second: 6 }, { rules: pair })).ok);

    const senders = Array.from({ length: 22 }, (_, i) => `s${String(i).padStart(2, "0")}`);
    const sent: string[] = [];
    for (const [i, sender] of senders.entries()) {
      await grant(s.inventory, sender, "gold", 1);
      sent.push(made(await offer(s.inventory, { from: sender, to: "r", give: [{ item: "gold", amount: 1 }], second: 10 + i })).id);
    }
    const seen = await s.inventory.trades(OWNER, "r", { at: at(40), settled: 50 });
    assert.deepEqual(ids(seen.incoming), sent.slice(2).reverse(), "newest first, the oldest two beyond the window");
    assert.deepEqual(await accept(s.inventory, sent[0], "r", { second: 40 }), { ok: false, reason: "not_found" });
    // The two oldest still read as open to their senders: the receiver's side is not theirs to learn.
    assert.equal((await s.inventory.trades(OWNER, "s00", { at: at(40), settled: 50 })).outgoing[0]?.state, "open");
    // A newer one going brings an older one back into the window.
    assert.ok((await s.inventory.endTrade(OWNER, sent[21], { as: "r", at: at(41) })).ok);
    assert.ok((await accept(s.inventory, sent[1], "r", { second: 42 })).ok);
  });

  test(`${name}: a sender's settled offers are kept only their newest ${MAX_SETTLED_OFFERS_KEPT} and ${TRADE_KEEP_DAYS} days, pruned by either player's next trade write`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 1000);
    await grant(s.inventory, "b", "gold", 10);
    const many = rules({ maxOpenOffers: 50, maxOffersPerPair: 50 });
    const old = made(await offer(s.inventory, { from: "b", to: "d", give: [{ item: "gold", amount: 1 }], second: 1 }));
    assert.ok((await s.inventory.endTrade(OWNER, old.id, { as: "b", at: at(2) })).ok);
    // Offer and cancel, again and again: what one sender leaves at one receiver stays bounded.
    const spam: string[] = [];
    for (let i = 0; i < MAX_SETTLED_OFFERS_KEPT + 5; i++) {
      const o = made(await offer(s.inventory, { from: "a", to: "c", give: [{ item: "gold", amount: 1 }], second: 10 + 2 * i }, { rules: many }));
      assert.ok((await s.inventory.endTrade(OWNER, o.id, { as: "a", at: at(11 + 2 * i) })).ok);
      spam.push(o.id);
    }
    const kept = await s.inventory.trades(OWNER, "c", { at: at(1000), settled: 0, all: true });
    assert.deepEqual(ids(kept.settled), spam.slice(5).reverse(), "the newest only, by when they settled");
    // Past the days, a trade write prunes what names either of its players: a's offer to b prunes b's old one to d.
    const later = 1 + TRADE_KEEP_DAYS * 86400 + 10;
    assert.notEqual(await s.inventory.findTrade(OWNER, old.id), null);
    made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }], second: later }, { rules: many }));
    assert.equal(await s.inventory.findTrade(OWNER, old.id), null);
  });

  test(`${name}: the sender cancels, the receiver declines, the server rejects a waiting trade; each once, and only theirs`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 100);
    const o1 = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }] }));
    const o2 = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }] }));
    assert.deepEqual(await s.inventory.endTrade(OWNER, o1.id, { as: "c", at: at(5) }), { ok: false, reason: "not_found" }, "not a third player's");
    const cancelled = await s.inventory.endTrade(OWNER, o1.id, { as: "a", at: at(5) });
    assert.deepEqual(cancelled.ok && [cancelled.offer.state, cancelled.offer.settledAt], ["cancelled", at(5)]);
    assert.deepEqual(await s.inventory.endTrade(OWNER, o1.id, { as: "b", at: at(6) }), { ok: false, reason: "trade_closed", state: "cancelled" });
    const declined = await s.inventory.endTrade(OWNER, o2.id, { as: "b", at: at(6) });
    assert.equal(declined.ok && declined.offer.state, "declined");
    assert.deepEqual(await accept(s.inventory, o1.id, "b"), { ok: false, reason: "trade_closed", state: "cancelled" });
    assert.deepEqual(await accept(s.inventory, o1.id, "a"), { ok: false, reason: "not_found" }, "the sender never accepts their own");
    // The server rejects only a trade waiting for it.
    const o3 = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }] }));
    assert.deepEqual(await s.inventory.endTrade(OWNER, o3.id, { as: null, at: at(7) }), { ok: false, reason: "trade_closed", state: "open" });
    assert.equal((await accept(s.inventory, o3.id, "b", { approval: true })).ok, true);
    const rejected = await s.inventory.endTrade(OWNER, o3.id, { as: null, at: at(8) });
    assert.equal(rejected.ok && rejected.offer.state, "declined");
    assert.deepEqual(await counts(s.inventory, "a"), [["gold", 100]]);
    // Listing: what is settled, newest first.
    const listed = await s.inventory.trades(OWNER, "a", { at: at(9), settled: 2 });
    assert.deepEqual([ids(listed.outgoing), ids(listed.settled)], [[], [o3.id, o2.id]]);
  });

  test(`${name}: with approval, an accepted trade waits; the server's approve checks everything again and moves it`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 100);
    const o = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 60 }] }));
    assert.deepEqual(await approve(s.inventory, o.id), { ok: false, reason: "trade_closed", state: "open" }, "nothing to approve before an accept");
    const waiting = await accept(s.inventory, o.id, "b", { approval: true });
    // It waits for the approval window from the accept (`rules.approvalWindow`), whatever was left of the offer's time.
    assert.deepEqual(waiting.ok && [waiting.offer.state, waiting.offer.settledAt, waiting.offer.expiresAt], ["pending_approval", null, at(10 + 600)]);
    assert.equal((await s.inventory.findTrade(OWNER, o.id))?.expiresAt, at(10 + 600));
    assert.deepEqual(await counts(s.inventory, "b"), [], "nothing moves yet");
    assert.deepEqual(await accept(s.inventory, o.id, "b", { approval: true }), { ok: false, reason: "trade_closed", state: "pending_approval" });
    await s.inventory.apply(OWNER, "a", [{ op: "consume", item: "gold", amount: 50, maxStack: MAX }], { at: at(15), definitions: DEFS, actor: "server" });
    assert.deepEqual(await approve(s.inventory, o.id), { ok: false, reason: "trade_unavailable" });
    await grant(s.inventory, "a", "gold", 50);
    const approved = await approve(s.inventory, o.id, { second: 21 });
    assert.deepEqual(approved.ok && [approved.offer.state, approved.offer.settledAt], ["done", at(21)]);
    assert.deepEqual([await counts(s.inventory, "a"), await counts(s.inventory, "b")], [[["gold", 40]], [["gold", 60]]]);
    const history = await s.inventory.history(OWNER, "b", { limit: 1 });
    assert.deepEqual([history[0].actor, history[0].op, history[0].ref], ["server", "trade_in", o.id]);
  });

  test(`${name}: offers never reach another owner; a deletion removes a player's offers sent and received, and their counts`, async () => {
    const s = await create();
    const EDITOR = "project:p1:scope:editor";
    await grant(s.inventory, "a", "gold", 100);
    await grant(s.inventory, "a", "gold", 100, EDITOR);
    const o = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }] }));
    assert.equal(await s.inventory.findTrade(EDITOR, o.id), null);
    assert.deepEqual(await accept(s.inventory, o.id, "b", { owner: EDITOR }), { ok: false, reason: "not_found" });
    assert.deepEqual(await s.inventory.endTrade(EDITOR, o.id, { as: "a", at: at(5) }), { ok: false, reason: "not_found" });
    assert.deepEqual((await s.inventory.trades(EDITOR, "b", { at: at(5), settled: 50 })).incoming, []);
    const other = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }], owner: EDITOR }));
    await grant(s.inventory, "c", "gold", 1);
    const toA = made(await offer(s.inventory, { from: "c", to: "a", give: [{ item: "gold", amount: 1 }] }));
    const bystander = made(await offer(s.inventory, { from: "c", to: "b", give: [{ item: "gold", amount: 1 }] }));

    await s.inventory.deleteAll(OWNER, "b");
    assert.equal(await s.inventory.findTrade(OWNER, o.id), null, "received: gone");
    assert.equal(await s.inventory.findTrade(OWNER, bystander.id), null);
    assert.notEqual(await s.inventory.findTrade(OWNER, toA.id), null, "between others: kept");
    await s.inventory.deleteAll(OWNER, "c");
    assert.equal(await s.inventory.findTrade(OWNER, toA.id), null, "sent: gone");
    assert.deepEqual((await s.inventory.trades(OWNER, "a", { at: at(5), settled: 50 })), { incoming: [], outgoing: [], settled: [] });
    assert.notEqual(await s.inventory.findTrade(EDITOR, other.id), null, "another owner's are its own");
  });

  test(`${name}: what one request wrote of trades is removed by its write id: offers, and the stacks it moved on each side`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 100);
    const o = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 10 }] }, { fence: { generation: "", writeId: "offer-w" } }));
    const kept = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 10 }] }, { fence: { generation: "", writeId: "other-w" } }));
    await s.inventory.deleteWrittenBy(OWNER, "a", "offer-w");
    assert.equal(await s.inventory.findTrade(OWNER, o.id), null);
    assert.ok((await accept(s.inventory, kept.id, "b", { fence: { generation: "", writeId: "accept-w" }, other: { generation: "", writeId: "accept-w" } })).ok);
    // An offer is its sender's write even after the receiver changed it last: a late offer goes by the write that made it.
    const declined = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }] }, { fence: { generation: "", writeId: "late-w" } }));
    assert.ok((await s.inventory.endTrade(OWNER, declined.id, { as: "b", at: at(5), generation: "", writeId: "decline-w" })).ok);
    await s.inventory.deleteWrittenBy(OWNER, "a", "late-w");
    assert.equal(await s.inventory.findTrade(OWNER, declined.id), null);
    // The receiver's side of a late accept goes; the sender's stays as the trade left it.
    await s.inventory.deleteWrittenBy(OWNER, "b", "accept-w");
    assert.deepEqual([await counts(s.inventory, "a"), await counts(s.inventory, "b")], [[["gold", 90]], []]);
    assert.deepEqual(await s.inventory.history(OWNER, "b", { limit: 10 }), []);
  });

  test(`${name}: a row of another generation is none to trade with; an offer of another generation is none to accept`, async () => {
    const s = await create();
    await grant(s.inventory, "a", "gold", 100);
    // The offer is of a's generation ''; a's account was deleted and the id came back as generation 7.
    const o = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 10 }] }, { fence: { generation: "" } }));
    assert.deepEqual(await accept(s.inventory, o.id, "b", { fence: { generation: "" }, other: { generation: "7" } }), { ok: false, reason: "not_found" });
    assert.deepEqual(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 10 }] }, { fence: { generation: "7" } }), { ok: false, reason: "trade_unavailable" });
  });

  test(`${name}: an accept decided before a deletion of either player began is refused in its own step`, async (t) => {
    const s = await create();
    if (!s.privacy) return t.skip("no privacy log beside this store");
    await grant(s.inventory, "a", "gold", 100);
    const o = made(await offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 10 }] }));
    const deletion = await s.privacy.append(OWNER, { action: "account_deleted", actor: "player", subject: "subject-a", at: at(1), retained: {} });
    const fences = { fence: { generation: "", writeId: "w", subject: "subject-b" }, other: { generation: "", writeId: "w", subject: "subject-a" } };
    await assert.rejects(accept(s.inventory, o.id, "b", fences), FencedError);
    await assert.rejects(accept(s.inventory, o.id, "b", { fence: fences.other, other: fences.fence }), FencedError, "the receiver's own too");
    await assert.rejects(offer(s.inventory, { from: "a", to: "b", give: [{ item: "gold", amount: 1 }] }, { fence: fences.other }), FencedError);
    assert.deepEqual([await counts(s.inventory, "a"), await counts(s.inventory, "b")], [[["gold", 100]], []]);
    assert.equal((await s.inventory.findTrade(OWNER, o.id))?.state, "open");
    assert.ok(deletion.id);
  });
}

/** Payment settings (`PaymentSettingsStore`): per owner and provider, webhook ids minted once and found by exact id. */
export function paymentSettingsContract(name: string, create: () => Promise<PaymentSettingsStore> | PaymentSettingsStore): void {
  const at = "2026-12-01T12:00:00.000Z";
  const record = (provider: string, secrets = "sealed-1") => ({ provider, enabled: true, settings: { appId: "480" }, secrets });

  test(`${name}: a row is stored per owner and provider, keeps the webhook id it was made with, and is removed`, async () => {
    const s = await create();
    assert.deepEqual(await s.list(OWNER), []);
    const made = await s.put(OWNER, record("steam"), { webhookId: "wh_one", at });
    assert.deepEqual(made, { ...record("steam"), webhookId: "wh_one", updatedAt: at });
    const replaced = await s.put(OWNER, { ...record("steam", "sealed-2"), enabled: false }, { webhookId: "wh_two", at: "2026-12-01T13:00:00.000Z" });
    assert.equal(replaced?.webhookId, "wh_one", "a replaced row keeps its webhook id");
    assert.equal(replaced?.enabled, false);
    await s.put(OWNER, record("apple"), { webhookId: "wh_apple", at });
    assert.deepEqual((await s.list(OWNER)).map((r) => r.provider), ["apple", "steam"]);
    assert.deepEqual(await s.get(OWNER, "steam"), replaced);
    assert.deepEqual(await s.findWebhook("wh_one"), { ownerId: OWNER, provider: "steam" });
    assert.equal(await s.findWebhook("wh_two"), null);
    assert.equal(await s.delete(OWNER, "steam"), true);
    assert.equal(await s.delete(OWNER, "steam"), false);
    assert.equal(await s.findWebhook("wh_one"), null);
    assert.equal(await s.get(OWNER, "steam"), null);
  });

  test(`${name}: one owner's settings are never another's`, async () => {
    const s = await create();
    await s.put(OWNER, record("steam"), { webhookId: "wh_a", at });
    assert.deepEqual(await s.list("project:p2:scope:production"), []);
    assert.equal(await s.get("project:p1:scope:editor", "steam"), null);
    assert.equal(await s.delete("project:p2:scope:production", "steam"), false);
    await s.put("project:p2:scope:production", record("steam", "theirs"), { webhookId: "wh_b", at });
    assert.equal((await s.get(OWNER, "steam"))?.secrets, "sealed-1");
    assert.deepEqual(await s.findWebhook("wh_b"), { ownerId: "project:p2:scope:production", provider: "steam" });
  });

  test(`${name}: a replacement made against secrets that changed since changes nothing`, async () => {
    const s = await create();
    assert.equal(await s.put(OWNER, record("steam"), { webhookId: "wh_a", at, expected: "sealed-0" }), null, "expected a row that is not there");
    assert.ok(await s.put(OWNER, record("steam"), { webhookId: "wh_a", at, expected: null }));
    assert.equal(await s.put(OWNER, record("steam", "x"), { webhookId: "wh_a", at, expected: null }), null, "expected none, one is there");
    assert.equal(await s.put(OWNER, record("steam", "x"), { webhookId: "wh_a", at, expected: "other" }), null);
    assert.equal((await s.put(OWNER, record("steam", "x"), { webhookId: "wh_a", at, expected: "sealed-1" }))?.secrets, "x");
  });
}

/** Cloud code settings (`FunctionSettingsStore`): one row per owner, replaced only against the revision it was read at. */
export function functionSettingsContract(name: string, create: () => Promise<FunctionSettingsStore> | FunctionSettingsStore): void {
  const at = "2026-12-01T12:00:00.000Z";
  const later = "2026-12-01T13:00:00.000Z";

  const row = (
    signingKeys: string,
    registry: string | null = null,
    deployTrust: string | null = null,
    hostedVersions: string | null = null,
    secrets: string | null = null,
    hosting: string | null = null
  ) => ({
    registry,
    signingKeys,
    deployTrust,
    hostedVersions,
    secrets,
    hosting,
  });

  test(`${name}: a row is made at revision 1, each replacement counts one more, and it is removed`, async () => {
    const s = await create();
    assert.equal(await s.get(OWNER), null);
    const made = await s.put(OWNER, row("sealed-1"), { at, expected: null });
    assert.deepEqual(made, { ...row("sealed-1"), revision: 1, updatedAt: at });
    const full = row("sealed-2", '{"version":1}', '{"version":1,"repositories":[]}', '{"functionName":"purr-fn-x","versions":[]}', "sealed-secrets", '{"deployFrom":"both"}');
    const replaced = await s.put(OWNER, full, { at: later, expected: 1 });
    assert.deepEqual(replaced, { ...full, revision: 2, updatedAt: later });
    // The registry and the kept versions change in the same step: a deploy or a rollback is one replacement.
    const cleared = await s.put(OWNER, row("sealed-2", '{"version":1}'), { at: later, expected: 2 });
    assert.deepEqual([cleared?.hostedVersions, cleared?.secrets, cleared?.hosting], [null, null, null]);
    assert.deepEqual(await s.get(OWNER), cleared);
    assert.ok(await s.put(OWNER, full, { at: later, expected: 3 }));
    replaced!.revision = 4;
    assert.deepEqual(await s.get(OWNER), replaced);
    assert.equal(await s.delete(OWNER), true);
    assert.equal(await s.delete(OWNER), false);
    assert.equal(await s.get(OWNER), null);
  });

  test(`${name}: the hosted owners are the rows that keep hosted versions, and nothing else of any row is answered`, async () => {
    const s = await create();
    assert.deepEqual(await s.hostedOwners(), []);
    const versions = '{"functionName":"purr-fn-x","versions":[]}';
    await s.put(OWNER, row("a", null, null, versions), { at, expected: null });
    await s.put("project:p2:scope:production", row("b", '{"version":1}', null, null, null, '{"deployFrom":"both"}'), { at, expected: null });
    await s.put("project:p3:scope:production", row("c", null, null, versions), { at, expected: null });
    assert.deepEqual((await s.hostedOwners()).sort(), [OWNER, "project:p3:scope:production"].sort());
    // Versions cleared (a scope set back to its own endpoint): no longer hosted.
    await s.put("project:p3:scope:production", row("c"), { at, expected: 1 });
    assert.deepEqual(await s.hostedOwners(), [OWNER]);
  });

  test(`${name}: a pending hosted deploy lists its owner until the note is cleared, and changes no revision`, async () => {
    const s = await create();
    assert.equal(await s.markHostedPending(OWNER, at), null, "no row: nothing noted");
    assert.equal(await s.hostedPending(OWNER), null);
    await s.put(OWNER, row("a"), { at, expected: null });
    await s.put("project:p2:scope:production", row("b"), { at, expected: null });
    assert.deepEqual(await s.hostedOwners(), []);
    assert.equal(await s.markHostedPending(OWNER, at), null, "answers the note that was there before: none");
    assert.equal(await s.markHostedPending(OWNER, later), at);
    assert.equal(await s.hostedPending(OWNER), later);
    assert.deepEqual(await s.hostedOwners(), [OWNER]);
    assert.deepEqual(await s.hostedOwnersChangedSince(at), [], "a watch needs saved versions, not a pending deploy");
    assert.equal((await s.get(OWNER))?.revision, 1, "the note is not a change of the settings");
    // A replacement keeps the note; only clearing (or deleting the row) removes it.
    assert.ok(await s.put(OWNER, row("a2"), { at: later, expected: 1 }));
    assert.equal(await s.hostedPending(OWNER), later);
    await s.clearHostedPending(OWNER, at);
    assert.equal(await s.hostedPending(OWNER), later, "another deploy's note stays");
    await s.clearHostedPending(OWNER, later);
    assert.equal(await s.hostedPending(OWNER), null);
    await s.markHostedPending(OWNER, later);
    await s.clearHostedPending(OWNER);
    assert.equal(await s.hostedPending(OWNER), null);
    assert.deepEqual(await s.hostedOwners(), []);
    await s.markHostedPending(OWNER, at);
    await s.delete(OWNER);
    assert.deepEqual(await s.hostedOwners(), []);
    assert.ok(await s.put(OWNER, row("a"), { at, expected: null }));
    assert.equal(await s.hostedPending(OWNER), null, "a new row starts without the old one's note");
  });

  test(`${name}: the hosted owners changed since a time are the rows keeping hosted versions saved at or after it, owner ids only`, async () => {
    const s = await create();
    const versions = '{"functionName":"purr-fn-x","versions":[]}';
    assert.deepEqual(await s.hostedOwnersChangedSince(at), []);
    await s.put(OWNER, row("a", null, null, versions), { at, expected: null });
    await s.put("project:p2:scope:production", row("b", null, null, versions), { at: later, expected: null });
    await s.put("project:p3:scope:production", row("c"), { at: later, expected: null }); // nothing hosted
    assert.deepEqual((await s.hostedOwnersChangedSince(at)).sort(), [OWNER, "project:p2:scope:production"].sort());
    assert.deepEqual(await s.hostedOwnersChangedSince("2026-12-01T12:30:00.000Z"), ["project:p2:scope:production"]);
    assert.deepEqual(await s.hostedOwnersChangedSince(later), ["project:p2:scope:production"], "at the time itself too");
    assert.deepEqual(await s.hostedOwnersChangedSince("2026-12-01T14:00:00.000Z"), []);
    // Saved again later: changed since then.
    await s.put(OWNER, row("a", null, null, versions), { at: "2026-12-01T15:00:00.000Z", expected: 1 });
    assert.deepEqual(await s.hostedOwnersChangedSince("2026-12-01T14:00:00.000Z"), [OWNER]);
  });

  test(`${name}: a replacement made against a revision that changed since changes nothing`, async () => {
    const s = await create();
    assert.equal(await s.put(OWNER, row("a"), { at, expected: 1 }), null, "expected a row that is not there");
    assert.ok(await s.put(OWNER, row("a"), { at, expected: null }));
    assert.equal(await s.put(OWNER, row("b"), { at, expected: null }), null, "expected none, one is there");
    assert.equal(await s.put(OWNER, row("b"), { at, expected: 2 }), null);
    assert.equal((await s.get(OWNER))?.signingKeys, "a");
    const [first, second] = await Promise.all([s.put(OWNER, row("c"), { at, expected: 1 }), s.put(OWNER, row("d"), { at, expected: 1 })]);
    assert.equal([first, second].filter((r) => r !== null).length, 1, "two replacements of the same revision: one lands");
  });

  test(`${name}: one owner's settings are never another's`, async () => {
    const s = await create();
    await s.put(OWNER, row("mine", "mine", "mine"), { at, expected: null });
    assert.equal(await s.get("project:p2:scope:production"), null);
    assert.equal(await s.get("project:p1:scope:editor"), null);
    assert.equal(await s.delete("project:p2:scope:production"), false);
    await s.put("project:p2:scope:production", row("theirs", "theirs", "theirs"), { at, expected: null });
    assert.deepEqual([(await s.get(OWNER))?.registry, (await s.get(OWNER))?.deployTrust], ["mine", "mine"]);
  });
}

/**
 * Scheduled functions (`ScheduleStore`): replacing a scope's schedules is a compare-and-swap that resets their run
 * states; a due schedule is claimed by one caller until its lease runs out; finishing needs the claim's token.
 */
export function scheduleStoreContract(name: string, create: () => Promise<ScheduleStore> | ScheduleStore): void {
  const at = "2026-12-01T12:00:00.000Z";
  const set = (names: { name: string; nextRunAt: string | null }[]) => ({ schedules: '{"version":1}', projectId: "p1", scope: "production", states: names });

  test(`${name}: schedules are replaced against their revision, and their run states with them`, async () => {
    const s = await create();
    assert.equal(await s.get(OWNER), null);
    const made = await s.put(OWNER, set([{ name: "a", nextRunAt: "2026-12-01T13:00:00.000Z" }]), { at, expected: null });
    assert.deepEqual(made, { schedules: '{"version":1}', revision: 1, updatedAt: at });
    assert.equal(await s.put(OWNER, set([]), { at, expected: null }), null, "a set is there");
    const [x, y] = await Promise.all([s.put(OWNER, set([{ name: "b", nextRunAt: null }]), { at, expected: 1 }), s.put(OWNER, set([]), { at, expected: 1 })]);
    assert.equal([x, y].filter((r) => r !== null).length, 1, "two replacements of the same revision: one lands");
    const got = await s.get(OWNER);
    assert.equal(got?.record.revision, 2);
    assert.equal(await s.delete(OWNER), true);
    assert.equal(await s.delete(OWNER), false);
    assert.equal(await s.get(OWNER), null);
  });

  test(`${name}: states are listed in byte order of their names, whatever the database's collation`, async () => {
    const s = await create();
    await s.put(OWNER, set(["ab", "a_b", "B", "a"].map((n) => ({ name: n, nextRunAt: null }))), { at, expected: null });
    assert.deepEqual((await s.get(OWNER))?.states.map((t) => t.name), ["B", "a", "a_b", "ab"]);
  });

  test(`${name}: a due schedule is claimed once until it is finished or its lease runs out, and says whose it is`, async () => {
    const s = await create();
    await s.put(OWNER, set([{ name: "due", nextRunAt: "2026-12-01T12:00:00.000Z" }, { name: "later", nextRunAt: "2026-12-01T18:00:00.000Z" }, { name: "off", nextRunAt: null }]), { at, expected: null });
    const [claim] = await s.claimDue("2026-12-01T12:01:00.000Z", "2026-12-01T12:03:00.000Z", 10);
    assert.deepEqual([claim?.ownerId, claim?.projectId, claim?.scope, claim?.name, claim?.dueAt], [OWNER, "p1", "production", "due", "2026-12-01T12:00:00.000Z"]);
    assert.deepEqual(await s.claimDue("2026-12-01T12:02:00.000Z", "2026-12-01T12:04:00.000Z", 10), [], "leased");
    const again = await s.claimDue("2026-12-01T12:03:00.000Z", "2026-12-01T12:05:00.000Z", 10);
    assert.equal(again.length, 1, "the lease ran out: another may take it");
    assert.equal(await s.finish(claim, { nextRunAt: "2026-12-01T13:00:00.000Z", failures: 0, pausedAt: null }), false, "the first claim was lost");
    assert.equal(await s.finish(again[0], { nextRunAt: "2026-12-01T13:00:00.000Z", failures: 2, pausedAt: null }), true);
    const state = (await s.get(OWNER))?.states.find((t) => t.name === "due");
    assert.deepEqual(state, { name: "due", nextRunAt: "2026-12-01T13:00:00.000Z", failures: 2, pausedAt: null });
    const [paused] = await s.claimDue("2026-12-01T13:00:00.000Z", "2026-12-01T13:02:00.000Z", 10);
    await s.finish(paused, { nextRunAt: "2026-12-01T14:00:00.000Z", failures: 10, pausedAt: "2026-12-01T13:00:30.000Z" });
    const pausedState = (await s.get(OWNER))?.states.find((t) => t.name === "due");
    assert.deepEqual([pausedState?.nextRunAt, pausedState?.pausedAt], [null, "2026-12-01T13:00:30.000Z"], "a pause clears the next run");
  });

  // Schedules used to be claimed oldest first across every scope, so a scope with many due
  // schedules filled each claim and the others waited.
  test(`${name}: a claim takes each scope's oldest due schedule in turn, so one scope's many never starve another`, async () => {
    const s = await create();
    const second = "project:p2:scope:production";
    const many = Array.from({ length: 10 }, (_, i) => ({ name: `s${i}`, nextRunAt: `2026-12-01T11:0${i}:00.000Z` }));
    await s.put(OWNER, set(many), { at, expected: null });
    await s.put(second, { ...set([{ name: "late", nextRunAt: "2026-12-01T11:59:00.000Z" }]), projectId: "p2" }, { at, expected: null });
    const claims = await s.claimDue(at, "2026-12-01T12:02:00.000Z", 3);
    assert.deepEqual(
      claims.map((c) => `${c.ownerId === OWNER ? "first" : "second"}:${c.name}`).sort(),
      ["first:s0", "first:s1", "second:late"],
      "each scope's oldest first, in turn"
    );
    const rest = await s.claimDue(at, "2026-12-01T12:02:00.000Z", 20);
    assert.deepEqual(rest.map((c) => c.name).sort(), ["s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"]);
  });

  test(`${name}: runs are kept newest first, at most the newest ${MAX_SCHEDULE_RUNS}, and go with their schedule`, async () => {
    const s = await create();
    await s.put(OWNER, set([{ name: "a", nextRunAt: null }, { name: "b", nextRunAt: null }]), { at, expected: null });
    for (let i = 0; i < MAX_SCHEDULE_RUNS + 3; i++) {
      await s.addRun(OWNER, { name: "a", at: new Date(Date.parse(at) + i * 60_000).toISOString(), trigger: "schedule", outcome: "ok", functionError: null, durationMs: i });
    }
    await s.addRun(OWNER, { name: "b", at, trigger: "manual", outcome: "function_error", functionError: "nope", durationMs: 5 });
    const runs = await s.runs(OWNER, "a", 100);
    assert.equal(runs.length, MAX_SCHEDULE_RUNS);
    assert.equal(runs[0].durationMs, MAX_SCHEDULE_RUNS + 2);
    assert.deepEqual(await s.runs(OWNER, "b", 10), [{ name: "b", at, trigger: "manual", outcome: "function_error", functionError: "nope", durationMs: 5 }]);
    assert.deepEqual(await s.runs("project:p2:scope:production", "a", 10), [], "another owner's");
    await s.put(OWNER, set([{ name: "b", nextRunAt: null }]), { at, expected: 1 });
    assert.deepEqual(await s.runs(OWNER, "a", 10), [], "a removed schedule's runs go with it");
    assert.equal((await s.runs(OWNER, "b", 10)).length, 1);
  });

  test(`${name}: one owner's schedules are never another's`, async () => {
    const s = await create();
    await s.put(OWNER, set([{ name: "a", nextRunAt: "2026-12-01T12:00:00.000Z" }]), { at, expected: null });
    assert.equal(await s.get("project:p2:scope:production"), null);
    assert.equal(await s.delete("project:p1:scope:editor"), false);
    await s.put("project:p2:scope:production", { ...set([]), projectId: "p2" }, { at, expected: null });
    assert.equal((await s.get(OWNER))?.states.length, 1);
  });
}

/**
 * Payment orders (`InventoryStore` with `order`, `completeOrder`, `refundOrder`, `createOrder`, `updateOrder`,
 * `orders`, `findOrder`): an order and its grant are one step, and a store's transaction grants once per owner.
 */
export function paymentOrderContract(name: string, create: () => Promise<InventoryStores> | InventoryStores): void {
  const DEFS = '{"version":1,"products":1}';
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 12, minute)).toISOString();
  const MAX = Number.MAX_SAFE_INTEGER;
  const gems = (amount: number): InventoryOperation => ({ op: "grant", item: "gems", amount, maxStack: MAX });
  let n = 0;
  const order = (patch: Partial<PaymentOrder> = {}): PaymentOrder => ({
    id: `ord_${String(++n).padStart(22, "0")}`,
    provider: "store",
    product: "gems_500",
    quantity: 1,
    state: "granted",
    transactionId: `tx${n}`,
    storeRef: null,
    sandbox: false,
    paid: { amount: 499, currency: "USD" },
    granted: [],
    owed: [],
    createdAt: at(0),
    updatedAt: at(0),
    ...patch,
  });
  const pending = (patch: Partial<PaymentOrder> = {}) => order({ state: "pending", transactionId: null, paid: null, ...patch });
  type Options = Partial<Parameters<InventoryStore["apply"]>[3]>;
  const apply = (s: InventoryStores, player: string, operations: InventoryChange[], options: Options, owner = OWNER) =>
    s.inventory.apply(owner, player, operations, { at: at(1), definitions: DEFS, actor: "server", ...options });
  const held = async (s: InventoryStores, player = "p") => (await s.inventory.list(OWNER, player)).map((x) => [x.item, x.count]);
  async function ready(): Promise<InventoryStores> {
    const s = await create();
    await s.inventory.setDefinitions(OWNER, DEFS, { remove: [] });
    await s.inventory.setDefinitions("project:p2:scope:production", DEFS, { remove: [] });
    return s;
  }

  test(`${name}: a receipt's order is written with its grant, in one step, and found by id or by transaction`, async () => {
    const s = await ready();
    const o = order();
    const result = await apply(s, "p", [gems(500)], { order: o, generation: "", writeId: "w1" });
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.order, { ...o, granted: [{ item: "gems", amount: 500 }], updatedAt: at(1) });
    assert.deepEqual(await held(s), [["gems", 500]]);
    assert.deepEqual((await s.inventory.history(OWNER, "p", { limit: 10 })).map((e) => [e.op, e.item, e.delta, e.ref]), [["grant", "gems", 500, o.id]]);
    assert.deepEqual(await s.inventory.orders(OWNER, "p", { at: at(2) }), [result.order]);
    assert.deepEqual(await s.inventory.orders(OWNER, "p", { at: at(2), id: o.id }), [result.order]);
    assert.deepEqual(await s.inventory.findOrder(OWNER, { id: o.id }, at(2)), { ...result.order, playerId: "p" });
    assert.deepEqual(await s.inventory.findOrder(OWNER, { provider: "store", transactionId: o.transactionId as string }, at(2)), { ...result.order, playerId: "p" });
    // Another player, scope or project reads none of it.
    assert.deepEqual(await s.inventory.orders(OWNER, "q", { at: at(2) }), []);
    assert.deepEqual(await s.inventory.orders(OWNER, "q", { at: at(2), id: o.id }), []);
    assert.equal(await s.inventory.findOrder("project:p2:scope:production", { id: o.id }, at(2)), null);
    assert.equal(await s.inventory.findOrder(OWNER, { provider: "other", transactionId: o.transactionId as string }, at(2)), null);
  });

  test(`${name}: bought sums one product's paid, granted and refunded orders of one player, nothing else`, async () => {
    const s = await ready();
    assert.equal(await s.inventory.bought(OWNER, "p", "gems_500"), 0);
    assert.ok((await apply(s, "p", [gems(1)], { order: order({ quantity: 2 }), generation: "" })).ok);
    assert.ok((await apply(s, "p", [gems(1)], { order: order({ quantity: 3 }), generation: "" })).ok);
    assert.ok((await apply(s, "p", [gems(1)], { order: order({ product: "other" }), generation: "" })).ok);
    assert.ok((await apply(s, "q", [gems(1)], { order: order(), generation: "" })).ok);
    await s.inventory.createOrder(OWNER, "p", pending({ quantity: 7 }), { at: at(0), maxPending: 10, generation: "" });
    assert.equal(await s.inventory.bought(OWNER, "p", "gems_500"), 5, "pending and other products and players are not counted");
    // Paid, its grant refused: the store has the money, so it is bought.
    const paid = pending({ quantity: 4 });
    await s.inventory.createOrder(OWNER, "p", paid, { at: at(0), maxPending: 10, generation: "" });
    assert.ok((await s.inventory.recordPayment(OWNER, "p", paid.id, { transactionId: "tx-bought-paid", sandbox: false, paid: null }, { at: at(1), generation: "" })).ok);
    assert.equal(await s.inventory.bought(OWNER, "p", "gems_500"), 9);
    assert.equal(await s.inventory.bought("project:p2:scope:production", "p", "gems_500"), 0);
  });

  test(`${name}: a receipt's order owing its store word is written owing it in the grant's own step, and a refused one owes nothing`, async () => {
    // Written after the grant, what Google Play was owed used to be lost when the process stopped between
    // the two, and Play refunded a purchase the player kept.
    const s = await ready();
    const owed = order({ createdAt: at(0) });
    const fulfillment = { receipt: "sealed-owed", dueAt: at(5) };
    assert.ok((await apply(s, "p", [gems(1)], { order: owed, generation: "", fulfillment })).ok);
    assert.deepEqual(await s.inventory.fulfillmentsDue(at(5), at(30), 10), [
      { ownerId: OWNER, playerId: "p", id: owed.id, provider: "store", createdAt: at(0), receipt: "sealed-owed" },
    ]);
    // The same transaction again is refused: nothing is written, the first order's lease is untouched.
    const again = await apply(s, "p", [gems(1)], { order: order({ transactionId: owed.transactionId }), generation: "", fulfillment: { receipt: "other", dueAt: at(5) } });
    assert.equal(again.ok, false);
    assert.deepEqual(await s.inventory.fulfillmentsDue(at(29), at(40), 10), []);
    // Kept only with the order a receipt makes.
    await assert.rejects(apply(s, "p", [], { refundOrder: { id: owed.id }, fulfillment }));
  });

  test(`${name}: a store still owed word of a delivery is kept on the order, taken once per lease, and goes with the order`, async () => {
    const s = await ready();
    const first = order({ createdAt: at(0) });
    const second = order({ createdAt: at(1) });
    assert.ok((await apply(s, "p", [gems(1)], { order: first, generation: "" })).ok);
    assert.ok((await apply(s, "q", [gems(1)], { order: second, generation: "" })).ok);
    assert.equal(await s.inventory.setFulfillment(OWNER, "p", first.id, { receipt: "sealed-1", dueAt: at(5) }), true);
    assert.equal(await s.inventory.setFulfillment(OWNER, "q", second.id, { receipt: "sealed-2", dueAt: at(5) }), true);
    // Only the player's own order, of the generation named.
    assert.equal(await s.inventory.setFulfillment(OWNER, "q", first.id, { receipt: "x", dueAt: at(5) }), false);
    assert.equal(await s.inventory.setFulfillment("project:p2:scope:production", "p", first.id, { receipt: "x", dueAt: at(5) }), false);
    assert.equal(await s.inventory.setFulfillment(OWNER, "p", first.id, { receipt: "x", dueAt: at(5) }, { generation: "7" }), false);

    assert.deepEqual(await s.inventory.fulfillmentsDue(at(4), at(30), 10), [], "not due yet");
    const due = await s.inventory.fulfillmentsDue(at(5), at(30), 1);
    assert.deepEqual(due, [{ ownerId: OWNER, playerId: "p", id: first.id, provider: "store", createdAt: at(0), receipt: "sealed-1" }], "oldest first, at most limit");
    assert.deepEqual((await s.inventory.fulfillmentsDue(at(6), at(30), 10)).map((d) => d.id), [second.id], "the one taken is leased");
    assert.deepEqual((await s.inventory.fulfillmentsDue(at(31), at(40), 10)).map((d) => d.id).sort(), [first.id, second.id].sort(), "the lease runs out");
    // Told: cleared. The orders themselves never show any of it.
    assert.equal(await s.inventory.setFulfillment(OWNER, "p", first.id, null), true);
    assert.deepEqual((await s.inventory.fulfillmentsDue(at(59), at(60), 10)).map((d) => d.id), [second.id]);
    assert.deepEqual(Object.keys((await s.inventory.orders(OWNER, "q", { at: at(2) }))[0]).sort(), Object.keys(second).sort());
    // The account's deletion removes the order, and what was owed with it.
    await s.inventory.deleteAll(OWNER, "q");
    assert.deepEqual(await s.inventory.fulfillmentsDue(at(59), at(60), 10), []);
  });

  test(`${name}: what stores are owed is taken by when it was due, a few per owner, and by provider`, async () => {
    // Taken by the order's age, a project's old checkouts that could never be closed kept every newer delivery waiting.
    const s = await ready();
    const other = "project:p2:scope:production";
    const make = async (owner: string, provider: string, created: number, due: number) => {
      const o = order({ provider, createdAt: at(created) });
      assert.ok((await apply(s, "p", [gems(1)], { order: o, generation: "" }, owner)).ok);
      assert.equal(await s.inventory.setFulfillment(owner, "p", o.id, { receipt: `r-${o.id}`, dueAt: at(due) }), true);
      return o.id;
    };
    const old = [await make(OWNER, "store", 0, 9), await make(OWNER, "store", 1, 9), await make(OWNER, "store", 2, 9)];
    const waitedLonger = await make(other, "store", 8, 5);
    const closing = await make(OWNER, "web", 0, 4);
    const taken = async (limit: number, options: Parameters<InventoryStore["fulfillmentsDue"]>[3]) =>
      (await s.inventory.fulfillmentsDue(at(10), at(30), limit, options)).map((d) => d.id).sort();
    assert.deepEqual(await taken(1, { except: ["web"] }), [waitedLonger], "the longest due first, whatever the order's age");
    assert.deepEqual(await taken(10, { except: ["web"], perOwner: 2 }), [old[0], old[1]].sort(), "at most so many of one owner");
    assert.deepEqual(await taken(10, { only: ["web"] }), [closing]);
    assert.deepEqual(await taken(10, {}), [old[2]], "the rest");
  });

  test(`${name}: a store's transaction grants once: again by the same player answers that order, by anyone else nothing`, async () => {
    const s = await ready();
    const first = order({ transactionId: "tx-shared" });
    const granted = await apply(s, "p", [gems(500)], { order: first, generation: "" });
    assert.ok(granted.ok);
    const again = await apply(s, "p", [gems(500)], { order: order({ transactionId: "tx-shared" }), generation: "" });
    assert.deepEqual(again, { ok: false, reason: "transaction_used", order: granted.order });
    const other = await apply(s, "q", [gems(500)], { order: order({ transactionId: "tx-shared" }), generation: "" });
    assert.deepEqual(other, { ok: false, reason: "transaction_used", order: null }, "never another player's order");
    // The same transaction id of another provider, or in another project, is another transaction.
    assert.ok((await apply(s, "q", [gems(1)], { order: order({ transactionId: "tx-shared", provider: "elsewhere" }) })).ok);
    assert.ok((await apply(s, "p", [gems(1)], { order: order({ transactionId: "tx-shared" }) }, "project:p2:scope:production")).ok);
    assert.deepEqual([await held(s), await held(s, "q")], [[["gems", 500]], [["gems", 1]]]);
    assert.equal((await s.inventory.orders(OWNER, "p", { at: at(2) })).length, 1);
  });

  test(`${name}: a refund heard before its payment marks the transaction, so its payment never grants; after, it finds the order`, async () => {
    const s = await ready();
    assert.equal(await s.inventory.noteRefund(OWNER, "store", "tx-early", at(1)), null, "no order paid with it yet");
    const checkout = pending();
    await s.inventory.createOrder(OWNER, "p", checkout, { at: at(0), maxPending: 10, generation: "" });
    const paid = { transactionId: "tx-early", sandbox: false, paid: null };
    assert.deepEqual(await apply(s, "p", [gems(9)], { completeOrder: { id: checkout.id, ...paid }, generation: "" }), { ok: false, reason: "transaction_used", order: null });
    assert.deepEqual(await s.inventory.recordPayment(OWNER, "p", checkout.id, paid, { at: at(1), generation: "" }), { ok: false, reason: "transaction_used", order: null });
    assert.deepEqual(await apply(s, "q", [gems(500)], { order: order({ transactionId: "tx-early" }) }), { ok: false, reason: "transaction_used", order: null });
    assert.deepEqual(await held(s), []);
    // Twice is the same mark.
    assert.equal(await s.inventory.noteRefund(OWNER, "store", "tx-early", at(2)), null);
    // Only that transaction of that provider in that owner.
    assert.ok((await apply(s, "p", [gems(1)], { order: order({ transactionId: "tx-early", provider: "elsewhere" }) })).ok);
    assert.ok((await apply(s, "p", [gems(1)], { order: order({ transactionId: "tx-early" }) }, "project:p2:scope:production")).ok);
    // Heard after the payment, it is that order, and nothing is marked.
    const granted = await apply(s, "p", [gems(5)], { order: order({ transactionId: "tx-late-refund" }), generation: "" });
    assert.ok(granted.ok);
    assert.deepEqual(await s.inventory.noteRefund(OWNER, "store", "tx-late-refund", at(2)), { ...granted.order, playerId: "p" });
  });

  test(`${name}: a deleted account's transactions never grant again, on another account or the same id signed in again`, async () => {
    const s = await ready();
    assert.ok((await apply(s, "p", [gems(500)], { order: order({ transactionId: "tx-kept" }), generation: "" })).ok);
    const checkout = pending();
    await s.inventory.createOrder(OWNER, "p", checkout, { at: at(0), maxPending: 10, generation: "" });
    const paid = { transactionId: "tx-checkout-kept", sandbox: false, paid: null };
    assert.ok((await apply(s, "p", [gems(9)], { completeOrder: { id: checkout.id, ...paid }, generation: "" })).ok);
    await s.inventory.deleteAll(OWNER, "p");
    assert.deepEqual(await s.inventory.orders(OWNER, "p", { at: at(2) }), [], "the orders themselves go");
    for (const [player, generation] of [["q", ""], ["p", "7"]]) {
      // The receipt again, and a checkout completed or recorded with the same transaction: all refused, nothing granted.
      assert.deepEqual(await apply(s, player, [gems(500)], { order: order({ transactionId: "tx-kept" }), generation }), { ok: false, reason: "transaction_used", order: null });
      const next = pending();
      await s.inventory.createOrder(OWNER, player, next, { at: at(0), maxPending: 10, generation });
      assert.deepEqual(await apply(s, player, [gems(9)], { completeOrder: { id: next.id, ...paid }, generation }), { ok: false, reason: "transaction_used", order: null });
      assert.deepEqual(await s.inventory.recordPayment(OWNER, player, next.id, paid, { at: at(1), generation }), { ok: false, reason: "transaction_used", order: null });
      assert.deepEqual(await held(s, player), []);
    }
    // Only that transaction of that provider in that project and scope.
    assert.ok((await apply(s, "q", [gems(1)], { order: order({ transactionId: "tx-kept", provider: "elsewhere" }) })).ok);
    assert.ok((await apply(s, "q", [gems(1)], { order: order({ transactionId: "tx-kept" }) }, "project:p2:scope:production")).ok);
    // A late write removed by its write id leaves no mark: its grant went with it.
    await s.inventory.deleteAll(OWNER, "r");
    assert.ok((await apply(s, "r", [gems(1)], { order: order({ transactionId: "tx-late" }), generation: "", writeId: "late" })).ok);
    await s.inventory.deleteWrittenBy(OWNER, "r", "late");
    assert.ok((await apply(s, "q", [gems(1)], { order: order({ transactionId: "tx-late" }) })).ok);
  });

  test(`${name}: a store's transaction grants once in all the scopes of a project, and says nothing of where`, async () => {
    const s = await ready();
    const STAGING = "project:p1:scope:staging";
    await s.inventory.setDefinitions(STAGING, DEFS, { remove: [] });
    const heldIn = async (owner: string, player: string) => (await s.inventory.list(owner, player)).map((x) => [x.item, x.count]);
    const granted = await apply(s, "p", [gems(500)], { order: order({ transactionId: "tx-scopes" }), generation: "" });
    assert.ok(granted.ok);
    // The same player id (or another) in another scope of the project: refused, and never shown the order.
    for (const player of ["p", "q"]) {
      assert.deepEqual(await apply(s, player, [gems(500)], { order: order({ transactionId: "tx-scopes" }), generation: "" }, STAGING), { ok: false, reason: "transaction_used", order: null });
      const next = pending();
      await s.inventory.createOrder(STAGING, player, next, { at: at(0), maxPending: 10, generation: "" });
      const paid = { transactionId: "tx-scopes", sandbox: false, paid: null };
      assert.deepEqual(await apply(s, player, [gems(9)], { completeOrder: { id: next.id, ...paid }, generation: "" }, STAGING), { ok: false, reason: "transaction_used", order: null });
      assert.deepEqual(await s.inventory.recordPayment(STAGING, player, next.id, paid, { at: at(1), generation: "" }), { ok: false, reason: "transaction_used", order: null });
      assert.deepEqual(await heldIn(STAGING, player), []);
    }
    // In its own scope the same player's retry still answers the order.
    assert.deepEqual(await apply(s, "p", [gems(500)], { order: order({ transactionId: "tx-scopes" }), generation: "" }), { ok: false, reason: "transaction_used", order: granted.order });
    // Another provider's transaction of the same id, and another project, are other transactions.
    assert.ok((await apply(s, "p", [gems(1)], { order: order({ transactionId: "tx-scopes", provider: "elsewhere" }) }, STAGING)).ok);
    assert.ok((await apply(s, "p", [gems(1)], { order: order({ transactionId: "tx-scopes" }) }, "project:p2:scope:production")).ok);

    // A deleted account's transaction stays used in every scope of the project.
    assert.ok((await apply(s, "r", [gems(5)], { order: order({ transactionId: "tx-scopes-deleted" }), generation: "" })).ok);
    await s.inventory.deleteAll(OWNER, "r");
    assert.deepEqual(await apply(s, "r", [gems(5)], { order: order({ transactionId: "tx-scopes-deleted" }), generation: "" }, STAGING), { ok: false, reason: "transaction_used", order: null });
    // A refund heard in one scope before its payment keeps it from granting in another.
    assert.equal(await s.inventory.noteRefund(STAGING, "store", "tx-scopes-refunded", at(1)), null);
    assert.deepEqual(await apply(s, "p", [gems(5)], { order: order({ transactionId: "tx-scopes-refunded" }), generation: "" }), { ok: false, reason: "transaction_used", order: null });
    // A late write removed by its write id frees the transaction for the other scopes: its grant went with it.
    assert.ok((await apply(s, "t", [gems(1)], { order: order({ transactionId: "tx-scopes-late" }), generation: "", writeId: "late" }, STAGING)).ok);
    await s.inventory.deleteWrittenBy(STAGING, "t", "late");
    assert.ok((await apply(s, "t", [gems(1)], { order: order({ transactionId: "tx-scopes-late" }), generation: "" })).ok);
  });

  test(`${name}: a checkout is refused once the player's bought and waiting orders of the product fill its limit`, async () => {
    const s = await ready();
    const options = { at: at(0), maxPending: 10, productLimit: 2, generation: "" };
    assert.ok((await apply(s, "p", [gems(1)], { order: order(), generation: "" })).ok, "one bought");
    assert.ok((await s.inventory.createOrder(OWNER, "p", pending(), options)).ok, "one waiting: two of two");
    assert.deepEqual(await s.inventory.createOrder(OWNER, "p", pending(), options), { ok: false, reason: "product_limit", limit: 2 });
    // Another product, another player, or a waiting order that ran out (a day) leaves room.
    assert.ok((await s.inventory.createOrder(OWNER, "p", pending({ product: "other" }), options)).ok);
    assert.ok((await s.inventory.createOrder(OWNER, "q", pending(), options)).ok);
    const dayLater = { ...options, at: new Date(Date.parse(at(0)) + 25 * 3600_000).toISOString() };
    assert.ok((await s.inventory.createOrder(OWNER, "p", pending(), dayLater)).ok);
    // No limit given: only the pending cap counts.
    assert.ok((await s.inventory.createOrder(OWNER, "p", pending(), { at: at(0), maxPending: 10, generation: "" })).ok);
  });

  test(`${name}: a waiting order of a store that confirms on its own keeps its place in the limit at any age, until it ends`, async () => {
    const s = await ready();
    const options = { at: at(0), maxPending: 10, productLimit: 1, heldProviders: ["web"], generation: "" };
    const web = pending({ provider: "web" });
    assert.ok((await s.inventory.createOrder(OWNER, "p", web, options)).ok);
    const daysLater = { ...options, at: new Date(Date.parse(at(0)) + 3 * 24 * 3600_000).toISOString() };
    assert.deepEqual(await s.inventory.createOrder(OWNER, "p", pending({ provider: "store" }), daysLater), { ok: false, reason: "product_limit", limit: 1 });
    // Only the pending cap is on the clock: it does not count there any more.
    assert.ok((await s.inventory.createOrder(OWNER, "p", pending({ product: "other", provider: "web" }), { ...daysLater, productLimit: undefined, maxPending: 1 })).ok);
    // Weeks later no store still takes the payment, so a checkout nobody ever heard of again holds it no longer; a
    // payment that still came would be granted or kept as paid.
    const weeksLater = { ...options, at: new Date(Date.parse(at(0)) + 21 * 24 * 3600_000).toISOString() };
    const freed = pending({ provider: "store", createdAt: weeksLater.at });
    assert.ok((await s.inventory.createOrder(OWNER, "p", freed, weeksLater)).ok);
    await s.inventory.updateOrder(OWNER, "p", freed.id, { state: "failed" }, { at: weeksLater.at, generation: "" });
    // Ended by the store's word: its place is free.
    assert.ok(await s.inventory.updateOrder(OWNER, "p", web.id, { state: "failed" }, { at: daysLater.at, generation: "" }));
    assert.ok((await s.inventory.createOrder(OWNER, "p", pending({ provider: "store" }), daysLater)).ok);
  });

  test(`${name}: two redeems of one transaction at once grant once`, async () => {
    const s = await ready();
    const results = await Promise.all(["p", "q", "p", "r"].map((player) => apply(s, player, [gems(500)], { order: order({ transactionId: "tx-race" }) })));
    assert.equal(results.filter((r) => r.ok).length, 1);
    const total = (await Promise.all(["p", "q", "r"].map((p) => held(s, p)))).flat().reduce((sum, [, count]) => sum + Number(count), 0);
    assert.equal(total, 500);
  });

  test(`${name}: two redeems of one transaction at once in two scopes of a project grant once`, async () => {
    const s = await ready();
    const scopes = [OWNER, "project:p1:scope:staging", "project:p1:scope:dev"];
    for (const owner of scopes.slice(1)) await s.inventory.setDefinitions(owner, DEFS, { remove: [] });
    const runs = scopes.flatMap((owner) => ["p", "q"].map((player) => ({ owner, player })));
    const results = await Promise.all(runs.map(({ owner, player }) => apply(s, player, [gems(500)], { order: order({ transactionId: "tx-race-scopes" }) }, owner)));
    assert.equal(results.filter((r) => r.ok).length, 1);
    const holdings = await Promise.all(runs.map(({ owner, player }) => s.inventory.list(owner, player)));
    assert.equal(holdings.flat().reduce((sum, x) => sum + x.count, 0), 500);
  });

  test(`${name}: a checkout is a pending order, completed once with its grant; never another player's`, async () => {
    const s = await ready();
    const o = pending();
    const made = await s.inventory.createOrder(OWNER, "p", o, { at: at(0), maxPending: 10, generation: "", writeId: "w1" });
    assert.deepEqual(made, { ok: true, order: o });
    assert.deepEqual(await s.inventory.updateOrder(OWNER, "p", o.id, { storeRef: "ref-1" }, { at: at(1), generation: "", writeId: "w2" }), { ...o, storeRef: "ref-1", updatedAt: at(1) });
    const completion = { id: o.id, transactionId: "tx-checkout", sandbox: true, paid: { amount: 199, currency: "EUR" } };
    assert.deepEqual(await apply(s, "q", [gems(500)], { completeOrder: completion }), { ok: false, reason: "order_not_found" }, "another player's order is none");
    const done = await apply(s, "p", [gems(500)], { completeOrder: completion, generation: "" });
    assert.ok(done.ok);
    assert.deepEqual(done.order, { ...o, storeRef: "ref-1", state: "granted", transactionId: "tx-checkout", sandbox: true, paid: completion.paid, granted: [{ item: "gems", amount: 500 }], updatedAt: at(1) });
    const twice = await apply(s, "p", [gems(500)], { completeOrder: completion, generation: "" });
    assert.deepEqual(twice, { ok: false, reason: "order_closed", order: done.order });
    assert.deepEqual(await held(s), [["gems", 500]]);
    assert.equal(await s.inventory.updateOrder(OWNER, "p", o.id, { state: "failed" }, { at: at(2) }), null, "only a pending order changes");
    // A transaction granted already, by another order, never completes this one.
    const other = pending();
    await s.inventory.createOrder(OWNER, "p", other, { at: at(0), maxPending: 10 });
    assert.deepEqual(await apply(s, "p", [gems(500)], { completeOrder: { ...completion, id: other.id } }), { ok: false, reason: "transaction_used", order: done.order });
  });

  test(`${name}: at most so many orders pending; one pending a day reads failed, counts no more, and still completes`, async () => {
    const s = await ready();
    const day = 24 * 60;
    for (let i = 0; i < 3; i++) assert.equal((await s.inventory.createOrder(OWNER, "p", pending(), { at: at(0), maxPending: 3 })).ok, true);
    assert.deepEqual(await s.inventory.createOrder(OWNER, "p", pending(), { at: at(0), maxPending: 3 }), { ok: false, reason: "pending_limit", limit: 3 });
    assert.equal((await s.inventory.createOrder(OWNER, "q", pending(), { at: at(0), maxPending: 3 })).ok, true, "each player's own");
    const [newest] = await s.inventory.orders(OWNER, "p", { at: at(day) });
    assert.equal(newest.state, "failed");
    assert.equal((await s.inventory.findOrder(OWNER, { id: newest.id }, at(day)))?.state, "failed");
    assert.equal((await s.inventory.createOrder(OWNER, "p", pending({ createdAt: at(day) }), { at: at(day), maxPending: 3 })).ok, true);
    const late = await s.inventory.apply(OWNER, "p", [gems(5)], { at: at(day + 1), definitions: DEFS, actor: "server", completeOrder: { id: newest.id, transactionId: "late", sandbox: false, paid: null } });
    assert.ok(late.ok, "a payment confirmed late is still granted");
    const failed = pending();
    await s.inventory.createOrder(OWNER, "q", failed, { at: at(0), maxPending: 3 });
    assert.equal((await s.inventory.updateOrder(OWNER, "q", failed.id, { state: "failed" }, { at: at(1) }))?.state, "failed");
    // The store's later word that it was paid still lands: it has the money. Granted, or recorded when the grant is refused.
    assert.ok((await apply(s, "q", [gems(5)], { completeOrder: { id: failed.id, transactionId: "x", sandbox: false, paid: null } })).ok);
    const other = pending();
    await s.inventory.createOrder(OWNER, "q", other, { at: at(0), maxPending: 3 });
    await s.inventory.updateOrder(OWNER, "q", other.id, { state: "failed" }, { at: at(1) });
    const recorded = await s.inventory.recordPayment(OWNER, "q", other.id, { transactionId: "y", sandbox: false, paid: null }, { at: at(2) });
    assert.deepEqual(recorded.ok && [recorded.order.state, recorded.order.transactionId], ["paid", "y"]);
  });

  test(`${name}: a product's limit counts the player's granted and refunded orders of it, in the same step`, async () => {
    const s = await ready();
    assert.ok((await apply(s, "p", [gems(1)], { order: order({ product: "starter" }), productLimit: 2 })).ok);
    assert.ok((await apply(s, "p", [gems(1)], { order: order({ product: "other" }), productLimit: 1 })).ok, "another product counts apart");
    const refunded = await apply(s, "p", [gems(1)], { order: order({ product: "starter" }), productLimit: 2 });
    assert.ok(refunded.ok && refunded.order);
    assert.ok((await apply(s, "p", [], { refundOrder: { id: refunded.order.id } })).ok);
    assert.deepEqual(await apply(s, "p", [gems(1)], { order: order({ product: "starter" }), productLimit: 2 }), { ok: false, reason: "product_limit", product: "starter", limit: 2 });
    assert.ok((await apply(s, "q", [gems(1)], { order: order({ product: "starter" }), productLimit: 2 })).ok, "each player's own");
    const results = await Promise.all([1, 2, 3].map(() => apply(s, "r", [gems(1)], { order: order({ product: "starter" }), productLimit: 2 })));
    assert.equal(results.filter((r) => r.ok).length, 2, "two at once never pass it together");
  });

  test(`${name}: a refund takes back what is still held, never below 0, and records the rest as owed; once`, async () => {
    const s = await ready();
    const o = order();
    await apply(s, "p", [gems(500), { op: "grant", item: "sword", amount: 1, maxStack: 1 }], { order: o });
    await apply(s, "p", [{ op: "consume", item: "gems", amount: 450, maxStack: MAX }], {});
    const refunded = await apply(s, "p", [], { refundOrder: { id: o.id }, writeId: "refund" });
    assert.ok(refunded.ok);
    assert.equal(refunded.order?.state, "refunded");
    assert.deepEqual(refunded.order?.owed, [{ item: "gems", amount: 450 }]);
    assert.deepEqual(await held(s), []);
    const history = (await s.inventory.history(OWNER, "p", { limit: 10 })).map((e) => [e.op, e.item, e.delta, e.ref]);
    assert.deepEqual(history.slice(0, 2).sort(), [["reclaim", "gems", -50, o.id], ["reclaim", "sword", -1, o.id]]);
    assert.deepEqual(await apply(s, "p", [], { refundOrder: { id: o.id } }), { ok: false, reason: "order_closed", order: refunded.order });
    assert.deepEqual(await apply(s, "q", [], { refundOrder: { id: o.id } }), { ok: false, reason: "order_not_found" });
    const open = pending();
    await s.inventory.createOrder(OWNER, "p", open, { at: at(0), maxPending: 10 });
    assert.equal((await apply(s, "p", [], { refundOrder: { id: open.id } })).ok, false, "only a granted order is refunded");
  });

  test(`${name}: orders carry their write's generation and id: a late one goes by its write id, an older account's is none`, async () => {
    const s = await ready();
    const o = order();
    await apply(s, "p", [gems(5)], { order: o, generation: "", writeId: "early" });
    const p = pending();
    await s.inventory.createOrder(OWNER, "p", p, { at: at(0), maxPending: 10, generation: "", writeId: "late" });
    await s.inventory.deleteWrittenBy(OWNER, "p", "late");
    assert.deepEqual((await s.inventory.orders(OWNER, "p", { at: at(1) })).map((x) => x.id), [o.id]);
    // The id's next account (generation "7") finds nothing of the old one to act on, and a write of the old one after is late.
    assert.deepEqual(await apply(s, "p", [], { refundOrder: { id: o.id }, generation: "7" }), { ok: false, reason: "order_not_found" });
    assert.equal((await s.inventory.createOrder(OWNER, "p", pending(), { at: at(0), maxPending: 1, generation: "7" })).ok, true, "the old account's pending orders count for none");
    const newer = order();
    assert.ok((await apply(s, "p", [gems(1)], { order: newer, generation: "7" })).ok);
    await assert.rejects(apply(s, "p", [], { refundOrder: { id: newer.id }, generation: "" }), FencedError);
    await s.inventory.deleteAll(OWNER, "p");
    assert.deepEqual(await s.inventory.orders(OWNER, "p", { at: at(1) }), []);
    assert.equal(await s.inventory.findOrder(OWNER, { id: o.id }, at(1)), null);
  });

  test(`${name}: a payment the inventory refused is recorded as paid, its transaction unique, and granted once when tried again`, async () => {
    const s = await ready();
    const o = pending();
    await s.inventory.createOrder(OWNER, "p", o, { at: at(0), maxPending: 10, generation: "", writeId: "w1" });
    const payment = { transactionId: "tx-paid", sandbox: false, paid: { amount: 499, currency: "USD" } };
    assert.deepEqual(await s.inventory.recordPayment(OWNER, "q", o.id, payment, { at: at(1) }), { ok: false, reason: "order_not_found" }, "another player's order is none");
    const recorded = await s.inventory.recordPayment(OWNER, "p", o.id, payment, { at: at(1), generation: "", writeId: "w2" });
    assert.deepEqual(recorded, { ok: true, order: { ...o, state: "paid", transactionId: "tx-paid", paid: payment.paid, updatedAt: at(1) } });
    assert.deepEqual(await s.inventory.recordPayment(OWNER, "p", o.id, payment, { at: at(2) }), recorded, "recorded again: as it is");
    assert.equal((await s.inventory.findOrder(OWNER, { provider: "store", transactionId: "tx-paid" }, at(2)))?.id, o.id);
    // Its transaction is taken: no other order records or grants it.
    const other = pending();
    await s.inventory.createOrder(OWNER, "p", other, { at: at(0), maxPending: 10 });
    assert.equal((await s.inventory.recordPayment(OWNER, "p", other.id, payment, { at: at(1) })).ok, false);
    assert.deepEqual(await apply(s, "p", [gems(1)], { order: order({ transactionId: "tx-paid" }) }), { ok: false, reason: "transaction_used", order: recorded.ok ? recorded.order : null });
    // Paid holds its place in the product's limit (the store has the money): no other order of
    // the product is granted or started past it, while it is not counted against its own grant tried again.
    assert.deepEqual(await apply(s, "p", [gems(1)], { order: order({ product: "gems_500" }), productLimit: 1 }), { ok: false, reason: "product_limit", product: "gems_500", limit: 1 });
    assert.deepEqual(await s.inventory.createOrder(OWNER, "p", pending(), { at: at(0), maxPending: 10, productLimit: 1 }), { ok: false, reason: "product_limit", limit: 1 });
    assert.equal(await s.inventory.bought(OWNER, "p", "gems_500"), 1);
    // Another transaction never completes it; the same one grants it, once.
    assert.deepEqual((await apply(s, "p", [gems(500)], { completeOrder: { ...payment, id: o.id, transactionId: "tx-other" } })).ok, false);
    const granted = await apply(s, "p", [gems(500)], { completeOrder: { ...payment, id: o.id }, productLimit: 1 });
    assert.ok(granted.ok, JSON.stringify(granted));
    assert.equal(granted.order?.state, "granted");
    assert.equal((await apply(s, "p", [gems(500)], { completeOrder: { ...payment, id: o.id } })).ok, false);
    assert.deepEqual(await held(s), [["gems", 500]]);
    // A paid order refunded takes nothing back: it never granted.
    const third = pending();
    await s.inventory.createOrder(OWNER, "p", third, { at: at(0), maxPending: 10 });
    await s.inventory.recordPayment(OWNER, "p", third.id, { ...payment, transactionId: "tx-third" }, { at: at(1) });
    const refunded = await apply(s, "p", [], { refundOrder: { id: third.id } });
    assert.deepEqual([refunded.ok, refunded.ok && refunded.order?.state, refunded.ok && refunded.order?.owed], [true, "refunded", []]);
    assert.deepEqual(await held(s), [["gems", 500]]);
    // Written by its write: a late record goes with its write id.
    const late = pending();
    await s.inventory.createOrder(OWNER, "p", late, { at: at(0), maxPending: 10, writeId: "early" });
    await s.inventory.recordPayment(OWNER, "p", late.id, { ...payment, transactionId: "tx-late" }, { at: at(1), writeId: "late" });
    await s.inventory.deleteWrittenBy(OWNER, "p", "late");
    assert.equal(await s.inventory.findOrder(OWNER, { id: late.id }, at(1)), null);
  });

  test(`${name}: what a checkout asked for and why a paid order waits are kept on the order, and in no order as answered`, async () => {
    const s = await ready();
    const o = pending();
    const asked = '{"sandbox":false,"sku":"x"}';
    const recordOf = async (id: string) => (await s.inventory.ordersOf(OWNER, { at: at(3), limit: 10, id }))[0];
    assert.ok((await s.inventory.createOrder(OWNER, "p", o, { at: at(0), maxPending: 10 })).ok);
    assert.deepEqual(await recordOf(o.id), { ...o, playerId: "p", asked: null, problem: null });
    const updated = await s.inventory.updateOrder(OWNER, "p", o.id, { storeRef: "r", asked }, { at: at(1) });
    assert.deepEqual(updated, { ...o, storeRef: "r", updatedAt: at(1) });
    const payment = { transactionId: "tx-asked", sandbox: false, paid: null };
    const recorded = await s.inventory.recordPayment(OWNER, "p", o.id, { ...payment, problem: "payment_mismatch" }, { at: at(2) });
    assert.deepEqual(recorded.ok && Object.keys(recorded.order).sort(), Object.keys(o).sort());
    assert.deepEqual([(await recordOf(o.id)).asked, (await recordOf(o.id)).problem], [asked, "payment_mismatch"]);
    // Granted after all: nothing is wrong with it any more.
    assert.ok((await apply(s, "p", [gems(5)], { completeOrder: { id: o.id, ...payment } })).ok);
    assert.deepEqual([(await recordOf(o.id)).state, (await recordOf(o.id)).asked, (await recordOf(o.id)).problem], ["granted", asked, null]);
    // An order may be made with it (a second payment on one checkout).
    const again = pending();
    await s.inventory.createOrder(OWNER, "p", again, { at: at(0), maxPending: 10, asked });
    assert.equal((await recordOf(again.id)).asked, asked);
  });

  test(`${name}: a checkout the store refused is dropped: only a pending order of the player and generation, never one paid or ended`, async () => {
    const s = await ready();
    const left = async () => (await s.inventory.orders(OWNER, "p", { at: at(1) })).map((x) => x.state);
    const o = pending();
    await s.inventory.createOrder(OWNER, "p", o, { at: at(0), maxPending: 10, generation: "" });
    assert.equal(await s.inventory.dropOrder(OWNER, "q", o.id, {}), false, "another player's");
    assert.equal(await s.inventory.dropOrder("project:p2:scope:production", "p", o.id, {}), false, "another project's");
    assert.equal(await s.inventory.dropOrder(OWNER, "p", o.id, { generation: "7" }), false, "another account's");
    assert.deepEqual(await left(), ["pending"]);
    assert.equal(await s.inventory.dropOrder(OWNER, "p", o.id, { generation: "" }), true);
    assert.deepEqual([await left(), await s.inventory.dropOrder(OWNER, "p", o.id, {})], [[], false]);
    const paid = pending();
    await s.inventory.createOrder(OWNER, "p", paid, { at: at(0), maxPending: 10 });
    assert.ok((await s.inventory.recordPayment(OWNER, "p", paid.id, { transactionId: "tx-not-dropped", sandbox: false, paid: null }, { at: at(1) })).ok);
    assert.equal(await s.inventory.dropOrder(OWNER, "p", paid.id, {}), false);
    const ended = pending();
    await s.inventory.createOrder(OWNER, "p", ended, { at: at(0), maxPending: 10 });
    await s.inventory.updateOrder(OWNER, "p", ended.id, { state: "failed" }, { at: at(1) });
    assert.equal(await s.inventory.dropOrder(OWNER, "p", ended.id, {}), false);
    assert.deepEqual((await left()).sort(), ["failed", "paid"]);
  });

  test(`${name}: an owner's orders are listed across its players, newest first, by state, store, transaction or player, in pages`, async () => {
    const s = await ready();
    const day = 24 * 60;
    const list = async (filter: Partial<Parameters<InventoryStore["ordersOf"]>[1]> = {}, owner = OWNER) =>
      (await s.inventory.ordersOf(owner, { at: at(day), limit: 10, ...filter })).map((x) => x.id);
    const old = pending({ createdAt: at(0) });
    const granted = order({ createdAt: at(1), transactionId: "tx-g" });
    const paid = pending({ createdAt: at(2), provider: "web" });
    const open = pending({ createdAt: at(3) });
    const same = pending({ createdAt: at(3), product: "other" });
    const elsewhere = pending({ createdAt: at(4) });
    await s.inventory.createOrder(OWNER, "p", old, { at: at(0), maxPending: 10 });
    assert.ok((await apply(s, "q", [gems(1)], { order: granted })).ok);
    await s.inventory.createOrder(OWNER, "q", paid, { at: at(2), maxPending: 10 });
    await s.inventory.recordPayment(OWNER, "q", paid.id, { transactionId: "tx-p", sandbox: false, paid: null, problem: "stack_limit" }, { at: at(2) });
    await s.inventory.createOrder(OWNER, "p", open, { at: at(3), maxPending: 10 });
    await s.inventory.createOrder(OWNER, "q", same, { at: at(3), maxPending: 10 });
    await s.inventory.createOrder("project:p2:scope:production", "p", elsewhere, { at: at(4), maxPending: 10 });
    assert.deepEqual(await list(), [same.id, open.id, paid.id, granted.id, old.id]);
    assert.deepEqual(await list({}, "project:p2:scope:production"), [elsewhere.id]);
    assert.deepEqual(await list({ id: elsewhere.id }), [], "another project's order is none");
    // As read at that time: one pending a day is failed.
    assert.deepEqual(await list({ state: "pending" }), [same.id, open.id]);
    assert.deepEqual(await list({ state: "failed" }), [old.id]);
    assert.deepEqual(await list({ state: "paid" }), [paid.id]);
    assert.deepEqual(await list({ state: "granted" }), [granted.id]);
    assert.deepEqual(await list({ provider: "web" }), [paid.id]);
    assert.deepEqual(await list({ state: "paid", provider: "store" }), []);
    assert.deepEqual(await list({ transactionId: "tx-g" }), [granted.id]);
    assert.deepEqual(await list({ playerId: "p" }), [open.id, old.id]);
    // Pages go on after the last one shown, ones made in the same moment included.
    assert.deepEqual(await list({ limit: 1 }), [same.id]);
    assert.deepEqual(await list({ limit: 2, before: { createdAt: at(3), id: same.id } }), [open.id, paid.id]);
    assert.deepEqual(await list({ state: "paid", before: { createdAt: at(2), id: paid.id } }), []);
  });

  test(`${name}: an order write decided before a deletion began is refused in its own step`, async (t) => {
    const s = await ready();
    if (!s.privacy) return t.skip("no privacy log in this store's database");
    const subject = "order-subject";
    await s.privacy.append(OWNER, { action: "account_deleted", actor: "player", subject, at: at(0), retained: {} });
    await assert.rejects(apply(s, "p", [gems(5)], { order: order(), generation: "", subject }), FencedError);
    await assert.rejects(s.inventory.createOrder(OWNER, "p", pending(), { at: at(0), maxPending: 10, generation: "", subject }), FencedError);
    assert.deepEqual(await s.inventory.orders(OWNER, "p", { at: at(1) }), []);
    assert.deepEqual(await held(s), []);
  });
}

/**
 * Events and rules (`EventStore`): replacing a scope's rules is a compare-and-swap that keeps the states of the rules
 * named in `keep`, starts the others fresh and removes what a removed rule left; the queue is bounded per scope, a delivery is claimed by one caller until its lease runs out,
 * and a player's waiting deliveries are listed, removed with them, and removed by the write that queued them. With the
 * privacy log in the same database, a delivery queued past a deletion is refused like any write.
 */
export function eventStoreContract(
  name: string,
  create: () => Promise<{ events: EventStore; privacy?: PrivacyLog }> | { events: EventStore; privacy?: PrivacyLog }
): void {
  const at = "2026-12-01T12:00:00.000Z";
  const set = (names: string[], projectId = "p1") => ({ rules: '{"version":1}', projectId, scope: "production", names });
  const queueOptions = (extra: Partial<WriteFence> = {}) => ({ at, max: 5, generation: "", writeId: "w1", ...extra });

  test(`${name}: rules are replaced against their revision, with their states, and take what a removed rule left`, async () => {
    const { events: s } = await create();
    assert.equal(await s.getRules(OWNER), null);
    const made = await s.putRules(OWNER, set(["a", "b"]), { at, expected: null });
    assert.deepEqual(made, { rules: '{"version":1}', revision: 1, updatedAt: at });
    assert.equal(await s.putRules(OWNER, set([]), { at, expected: null }), null, "rules are there");
    await s.enqueue(OWNER, "p", [{ rule: "a", event: "{}" }, { rule: "b", event: "{}" }], queueOptions());
    await s.addRun(OWNER, { name: "a", at, trigger: "event", outcome: "ok", functionError: null, durationMs: 1, attempt: 1 });
    await s.countDropped(OWNER, ["b"]);
    const [x, y] = await Promise.all([s.putRules(OWNER, set(["b"]), { at, expected: 1 }), s.putRules(OWNER, set(["b"]), { at, expected: 1 })]);
    assert.equal([x, y].filter((r) => r !== null).length, 1, "two replacements of the same revision: one lands");
    const got = await s.getRules(OWNER);
    assert.deepEqual(got?.states, [{ name: "b", failures: 0, pausedAt: null, delivered: 0, failed: 0, droppedCap: 0, droppedFull: 0 }], "states start over");
    assert.deepEqual((await s.waiting(OWNER, "p")).map((w) => w.rule), ["b"], "a removed rule's deliveries go");
    assert.deepEqual(await s.runs(OWNER, "a", 10), [], "and its runs");
    assert.equal(await s.deleteRules(OWNER), true);
    assert.equal(await s.deleteRules(OWNER), false);
    assert.deepEqual(await s.waiting(OWNER, "p"), [], "deleting the rules empties the queue");
  });

  test(`${name}: a replacement keeps the states of the rules named in keep, and starts the others fresh`, async () => {
    const { events: s } = await create();
    await s.putRules(OWNER, set(["a", "b", "c"]), { at, expected: null });
    await s.enqueue(OWNER, "p", [{ rule: "a", event: "1" }, { rule: "b", event: "2" }, { rule: "a", event: "3" }], queueOptions());
    const claims = await s.claimDue("2026-12-01T12:00:01.000Z", "2026-12-01T12:02:00.000Z", 10);
    for (const c of claims) await s.finish(c, "failed", { at: "2026-12-01T12:00:30.000Z", pauseAfter: 2 });
    await s.countDropped(OWNER, ["a", "b"]);
    const before = (await s.getRules(OWNER))?.states.find((t) => t.name === "a");
    assert.deepEqual([before?.failures, before?.failed, before?.pausedAt, before?.droppedCap], [2, 2, "2026-12-01T12:00:30.000Z", 1]);
    // Two saves of the same revision: only one lands, so the states never mix two keep lists.
    const [x, y] = await Promise.all([
      s.putRules(OWNER, { ...set(["a", "b", "d"]), keep: ["a"] }, { at, expected: 1 }),
      s.putRules(OWNER, { ...set(["a", "b", "d"]), keep: ["b"] }, { at, expected: 1 }),
    ]);
    assert.equal([x, y].filter((r) => r !== null).length, 1, "one lands");
    const keptA = x !== null;
    const states = new Map((await s.getRules(OWNER))?.states.map((t) => [t.name, t]));
    const fresh = { failures: 0, pausedAt: null, delivered: 0, failed: 0, droppedCap: 0, droppedFull: 0 };
    assert.deepEqual([...states.keys()], ["a", "b", "d"], "a removed rule's state goes");
    if (keptA) {
      assert.deepEqual(states.get("a"), before, "an unchanged rule keeps its counts, failures and pause");
      assert.deepEqual(states.get("b"), { name: "b", ...fresh }, "a changed rule starts fresh");
    } else {
      assert.deepEqual(states.get("a"), { name: "a", ...fresh }, "a changed rule starts fresh");
      assert.deepEqual([states.get("b")?.failures, states.get("b")?.failed, states.get("b")?.droppedCap], [1, 1, 1], "an unchanged rule keeps its counts");
    }
    assert.deepEqual(states.get("d"), { name: "d", ...fresh }, "a new rule starts fresh");
    await s.putRules(OWNER, { ...set(["a", "c"]), keep: ["a", "c", "x"] }, { at, expected: 2 });
    const last = new Map((await s.getRules(OWNER))?.states.map((t) => [t.name, t]));
    assert.deepEqual([...last.keys()], ["a", "c"], "keep never adds a name that is not in the rules");
    assert.deepEqual(last.get("c"), { name: "c", ...fresh }, "a rule removed and added back starts fresh");
    if (keptA) assert.equal(last.get("a")?.pausedAt, "2026-12-01T12:00:30.000Z", "kept across saves");
  });

  test(`${name}: resuming a paused rule clears its pause and failures in a row, keeps its counts, and touches no other`, async () => {
    const { events: s } = await create();
    await s.putRules(OWNER, set(["a", "b"]), { at, expected: null });
    await s.enqueue(OWNER, "p", [{ rule: "a", event: "1" }, { rule: "a", event: "2" }, { rule: "b", event: "3" }], queueOptions());
    for (const c of await s.claimDue("2026-12-01T12:00:01.000Z", "2026-12-01T12:02:00.000Z", 10)) {
      await s.finish(c, "failed", { at: "2026-12-01T12:00:30.000Z", pauseAfter: 2 });
    }
    const paused = (await s.getRules(OWNER))?.states.find((t) => t.name === "a");
    assert.equal(paused?.pausedAt, "2026-12-01T12:00:30.000Z");
    const resumed = await s.resumeRule(OWNER, "a");
    assert.deepEqual(resumed, { ...paused, pausedAt: null, failures: 0 }, "counts kept, pause and failures in a row cleared");
    const states = new Map((await s.getRules(OWNER))?.states.map((t) => [t.name, t]));
    assert.deepEqual(states.get("a"), resumed);
    assert.equal(states.get("b")?.failures, 1, "another rule is untouched");
    assert.equal(await s.resumeRule(OWNER, "missing"), null, "no such rule");
    assert.equal(await s.resumeRule("project:other:scope:production", "a"), null, "another owner's is never found");
  });

  test(`${name}: rule states are listed in byte order of their names, whatever the database's collation`, async () => {
    const { events: s } = await create();
    await s.putRules(OWNER, set(["ab", "a_b", "B", "a"]), { at, expected: null });
    assert.deepEqual((await s.getRules(OWNER))?.states.map((t) => t.name), ["B", "a", "a_b", "ab"]);
  });

  test(`${name}: the queue holds at most its bound per scope; past it nothing is queued and the drop is counted`, async () => {
    const { events: s } = await create();
    await s.putRules(OWNER, set(["a"]), { at, expected: null });
    await s.putRules("project:p2:scope:production", set(["a"], "p2"), { at, expected: null });
    assert.equal(await s.enqueue(OWNER, "p", [{ rule: "a", event: "1" }, { rule: "a", event: "2" }, { rule: "a", event: "3" }], queueOptions()), 3);
    assert.equal(await s.enqueue(OWNER, "q", [{ rule: "a", event: "4" }, { rule: "a", event: "5" }, { rule: "a", event: "6" }], queueOptions()), 0, "all or none");
    assert.equal(await s.enqueue(OWNER, null, [{ rule: "a", event: "7" }, { rule: "a", event: "8" }], queueOptions()), 2, "an event about nobody");
    assert.equal(await s.enqueue("project:p2:scope:production", "q", [{ rule: "a", event: "9" }], queueOptions()), 1, "another scope's bound is its own");
    await s.countDropped(OWNER, ["a"]);
    const state = (await s.getRules(OWNER))?.states[0];
    assert.deepEqual([state?.droppedFull, state?.droppedCap], [3, 1]);
  });

  test(`${name}: a delivery is claimed once until it is finished, put back or its lease runs out; paused rules wait`, async () => {
    const { events: s } = await create();
    await s.putRules(OWNER, set(["a", "b"]), { at, expected: null });
    await s.enqueue(OWNER, "p", [{ rule: "a", event: '{"n":1}' }], { ...queueOptions(), generation: "7" });
    const [claim] = await s.claimDue("2026-12-01T12:00:01.000Z", "2026-12-01T12:02:00.000Z", 10);
    assert.deepEqual(
      [claim?.ownerId, claim?.projectId, claim?.scope, claim?.playerId, claim?.rule, claim?.event, claim?.generation, claim?.attempts],
      [OWNER, "p1", "production", "p", "a", '{"n":1}', "7", 0]
    );
    assert.deepEqual(await s.claimDue("2026-12-01T12:01:00.000Z", "2026-12-01T12:03:00.000Z", 10), [], "leased");
    const [again] = await s.claimDue("2026-12-01T12:02:00.000Z", "2026-12-01T12:04:00.000Z", 10);
    assert.ok(again, "the lease ran out: another may take it");
    assert.equal(await s.retry(claim, "2026-12-01T12:10:00.000Z"), false, "the first claim was lost");
    assert.equal(await s.finish(claim, "delivered", { at, pauseAfter: 2 }), null);
    assert.equal(await s.retry(again, "2026-12-01T12:10:00.000Z"), true);
    assert.deepEqual(await s.claimDue("2026-12-01T12:05:00.000Z", "2026-12-01T12:07:00.000Z", 10), [], "not due before its retry");
    const [third] = await s.claimDue("2026-12-01T12:10:00.000Z", "2026-12-01T12:12:00.000Z", 10);
    assert.equal(third.attempts, 1);
    assert.equal(await s.finish(third, "failed", { at, pauseAfter: 2 }), 1);
    assert.deepEqual(await s.waiting(OWNER, "p"), [], "finished: gone");
    await s.enqueue(OWNER, "p", [{ rule: "a", event: "x" }, { rule: "a", event: "y" }, { rule: "b", event: "z" }], queueOptions());
    const claims = await s.claimDue("2026-12-01T12:20:00.000Z", "2026-12-01T12:22:00.000Z", 10);
    const ofA = claims.filter((c) => c.rule === "a");
    assert.equal(await s.finish(ofA[0], "failed", { at: "2026-12-01T12:20:30.000Z", pauseAfter: 2 }), 2);
    const paused = (await s.getRules(OWNER))?.states.find((t) => t.name === "a");
    assert.deepEqual([paused?.pausedAt, paused?.failed, paused?.failures], ["2026-12-01T12:20:30.000Z", 2, 2], "paused at its limit");
    assert.equal(await s.retry(ofA[1], "2026-12-01T12:20:00.000Z"), true);
    const ofB = claims.find((c) => c.rule === "b") as DeliveryClaim;
    assert.equal(await s.finish(ofB, "delivered", { at, pauseAfter: 2 }), 0);
    assert.deepEqual(await s.claimDue("2026-12-01T12:30:00.000Z", "2026-12-01T12:32:00.000Z", 10), [], "a paused rule's deliveries wait");
    await s.putRules(OWNER, set(["a"]), { at, expected: 1 });
    assert.equal((await s.claimDue("2026-12-01T12:30:00.000Z", "2026-12-01T12:32:00.000Z", 10)).length, 1, "saving the rule not kept resumes it");
  });

  // Deliveries used to be claimed oldest first across every scope, so one scope's flood of
  // events held the worker and every other scope's waited behind it.
  test(`${name}: a claim takes each scope's oldest due delivery in turn, so one scope's flood never starves another`, async () => {
    const { events: s } = await create();
    const second = "project:p2:scope:production";
    const third = "project:p3:scope:editor";
    await s.putRules(OWNER, set(["a"]), { at, expected: null });
    await s.putRules(second, set(["a"], "p2"), { at, expected: null });
    await s.putRules(third, set(["a"], "p3"), { at, expected: null });
    const flood = Array.from({ length: 10 }, (_, i) => ({ rule: "a", event: `flood${i}` }));
    await s.enqueue(OWNER, "p", flood, { ...queueOptions(), max: 100, at: "2026-12-01T11:00:00.000Z" });
    await s.enqueue(second, "q", [{ rule: "a", event: "second" }], { ...queueOptions(), max: 100, at: "2026-12-01T11:30:00.000Z" });
    await s.enqueue(third, "r", [{ rule: "a", event: "third" }], { ...queueOptions(), max: 100, at: "2026-12-01T11:45:00.000Z" });
    const lease = "2026-12-01T12:02:00.000Z";
    const claims = await s.claimDue(at, lease, 4);
    assert.deepEqual(claims.map((c) => c.ownerId).sort(), [OWNER, OWNER, second, third].sort(), "one of each scope's, then a second round");
    const rest = await s.claimDue(at, lease, 20);
    assert.deepEqual([rest.length, new Set(rest.map((c) => c.ownerId)).size], [8, 1], "the rest of the flood, once nobody else waits");
  });

  test(`${name}: a player's deliveries are listed for them, removed with them, and removed by the write that queued them`, async () => {
    const { events: s } = await create();
    await s.putRules(OWNER, set(["a"]), { at, expected: null });
    await s.enqueue(OWNER, "p", [{ rule: "a", event: "one" }], queueOptions({ writeId: "w1" }));
    await s.enqueue(OWNER, "p", [{ rule: "a", event: "two" }], queueOptions({ writeId: "w2" }));
    await s.enqueue(OWNER, "q", [{ rule: "a", event: "three" }], queueOptions({ writeId: "w1" }));
    assert.deepEqual((await s.waiting(OWNER, "p")).map((w) => w.event).sort(), ["one", "two"]);
    assert.deepEqual(await s.waiting("project:p1:scope:editor", "p"), [], "another scope's");
    await s.deleteWrittenBy(OWNER, "p", "w1");
    assert.deepEqual((await s.waiting(OWNER, "p")).map((w) => w.event), ["two"]);
    assert.deepEqual((await s.waiting(OWNER, "q")).map((w) => w.event), ["three"], "another player's write is theirs");
    assert.equal(await s.deletePlayer(OWNER, "p"), 1);
    assert.deepEqual(await s.waiting(OWNER, "p"), []);
    assert.equal((await s.waiting(OWNER, "q")).length, 1);
  });

  test(`${name}: runs are kept newest first, at most the newest ${MAX_RULE_RUNS}`, async () => {
    const { events: s } = await create();
    await s.putRules(OWNER, set(["a"]), { at, expected: null });
    for (let i = 0; i < MAX_RULE_RUNS + 3; i++) {
      const run = { name: "a", at: new Date(Date.parse(at) + i * 1000).toISOString(), trigger: "event" as const, outcome: "ok", functionError: null, durationMs: i, attempt: 1 };
      await s.addRun(OWNER, run);
    }
    const runs = await s.runs(OWNER, "a", 100);
    assert.equal(runs.length, MAX_RULE_RUNS);
    assert.equal(runs[0].durationMs, MAX_RULE_RUNS + 2);
    assert.deepEqual(await s.runs("project:p2:scope:production", "a", 10), [], "another owner's");
  });

  test(`${name}: with the privacy log beside it, a delivery queued past the player's deletion is refused and queues nothing`, async (t) => {
    const { events: s, privacy } = await create();
    if (!privacy) return t.skip("no privacy log in this store's database");
    const subject = "subject-hash";
    await s.putRules(OWNER, set(["a"]), { at, expected: null });
    const record = await privacy.append(OWNER, { action: "account_deleted", actor: "player", subject, at, retained: {} });
    await assert.rejects(s.enqueue(OWNER, "p", [{ rule: "a", event: "late" }], queueOptions({ subject })), FencedError);
    assert.deepEqual(await s.waiting(OWNER, "p"), []);
    assert.equal(await s.enqueue(OWNER, "p", [{ rule: "a", event: "next" }], queueOptions({ subject, generation: record.id })), 1);
  });

  test(`${name}: analytics settings are replaced against their revision, per owner, apart from the rules`, async () => {
    const { events: s } = await create();
    const other = "project:p2:scope:production";
    assert.equal(await s.getAnalytics(OWNER), null);
    assert.deepEqual(await s.putAnalytics(OWNER, '{"a":1}', { at, expected: null }), { settings: '{"a":1}', revision: 1, updatedAt: at });
    assert.equal(await s.putAnalytics(OWNER, '{"a":2}', { at, expected: null }), null, "settings are there");
    const [x, y] = await Promise.all([s.putAnalytics(OWNER, '{"a":3}', { at, expected: 1 }), s.putAnalytics(OWNER, '{"a":4}', { at, expected: 1 })]);
    assert.equal([x, y].filter((r) => r !== null).length, 1, "two replacements of the same revision: one lands");
    assert.equal((await s.getAnalytics(OWNER))?.revision, 2);
    assert.equal(await s.getAnalytics(other), null, "another owner's");
    await s.putRules(OWNER, set(["a"]), { at, expected: null });
    await s.deleteRules(OWNER);
    assert.equal((await s.getAnalytics(OWNER))?.revision, 2, "removing the rules leaves analytics");
    assert.equal(await s.deleteAnalytics(other), false);
    assert.equal(await s.deleteAnalytics(OWNER), true);
    assert.equal(await s.getAnalytics(OWNER), null);
    assert.equal(await s.deleteAnalytics(OWNER), false);
  });
}

/**
 * How a test function behaves when called: `echo` answers its payload, `refuse` fails (an exception, whose message
 * must never come back), `slow` answers after `ms`, `huge` answers more bytes than any test allows.
 */
export type HostedBehaviour = { kind: "echo" } | { kind: "refuse" } | { kind: "slow"; ms: number } | { kind: "huge" };

export interface HostedRuntimeUnderTest {
  runtime: HostedRuntime;
  /** Puts a function version in place for the test. */
  install(functionName: string, version: string, behaviour: HostedBehaviour): void;
  /** How many times the platform was asked to run anything. */
  calls(): number;
}

/** Every `HostedRuntime` keeps these. */
export function hostedRuntimeContract(name: string, create: () => Promise<HostedRuntimeUnderTest> | HostedRuntimeUnderTest): void {
  const call = (functionName: string, version: string, payload = '{"function":"ping"}', timeoutMs = 2_000, maxBytes = 64 * 1024) => ({
    functionName,
    version,
    payload,
    timeoutMs,
    maxBytes,
  });
  async function refusal(promise: Promise<unknown>): Promise<HostedRuntimeError> {
    try {
      await promise;
    } catch (err) {
      assert.ok(err instanceof HostedRuntimeError, `a HostedRuntimeError, not ${String(err)}`);
      return err;
    }
    assert.fail("expected a refusal");
  }

  test(`${name}: an answer comes back as the function's bytes, from the version named`, async () => {
    const h = await create();
    h.install("purr-fn-a", "3", { kind: "echo" });
    const answer = await h.runtime.invoke(call("purr-fn-a", "3", '{"x":"é"}'));
    assert.equal(answer.kind, "answer");
    assert.equal(answer.kind === "answer" && answer.body.toString("utf8"), '{"x":"é"}');
  });

  test(`${name}: a function's failure says only that it failed, never what it said`, async () => {
    const h = await create();
    h.install("purr-fn-a", "1", { kind: "refuse" });
    assert.deepEqual(await h.runtime.invoke(call("purr-fn-a", "1")), { kind: "function_error" });
  });

  test(`${name}: another version or function is not there, and was not run`, async () => {
    const h = await create();
    h.install("purr-fn-a", "1", { kind: "echo" });
    const otherVersion = await refusal(h.runtime.invoke(call("purr-fn-a", "2")));
    assert.deepEqual([otherVersion.reason, otherVersion.ran], ["not_found", "no"]);
    const otherFunction = await refusal(h.runtime.invoke(call("purr-fn-b", "1")));
    assert.deepEqual([otherFunction.reason, otherFunction.ran], ["not_found", "no"]);
  });

  test(`${name}: no answer in time is a timeout that may have run, and is never sent again`, async () => {
    const h = await create();
    h.install("purr-fn-a", "1", { kind: "slow", ms: 1_000 });
    const before = h.calls();
    const err = await refusal(h.runtime.invoke(call("purr-fn-a", "1", "{}", 100)));
    assert.deepEqual([err.reason, err.ran], ["timeout", "maybe"]);
    assert.equal(h.calls() - before, 1, "sent once");
  });

  test(`${name}: an answer over its bound is refused`, async () => {
    const h = await create();
    h.install("purr-fn-a", "1", { kind: "huge" });
    const err = await refusal(h.runtime.invoke(call("purr-fn-a", "1", "{}", 2_000, 1024)));
    assert.equal(err.reason, "too_large");
  });

  test(`${name}: a version that is not a number, $LATEST or an alias is refused before anything is sent`, async () => {
    const h = await create();
    h.install("purr-fn-a", "1", { kind: "echo" });
    const before = h.calls();
    for (const version of ["$LATEST", "live", "", "01", "1.0", "1:2"]) {
      const err = await refusal(h.runtime.invoke(call("purr-fn-a", version)));
      assert.deepEqual([err.reason, err.ran], ["failed", "no"], version);
    }
    for (const functionName of ["", "a/b", "a:1", "a.b", "x".repeat(65), "purr-fn-a?Qualifier=2"]) {
      const err = await refusal(h.runtime.invoke(call(functionName, "1")));
      assert.deepEqual([err.reason, err.ran], ["failed", "no"], functionName);
    }
    assert.equal(h.calls(), before, "nothing sent");
  });
}

/**
 * The hosted calls open now. `wait` lets real time pass for a store whose expiry is
 * Valkey's own clock; the memory store is given a clock it reads.
 */
export function openCallStoreContract(name: string, create: () => { store: OpenCallStore; wait: (ms: number) => Promise<void> }) {
  const id = () => `call_${randomBytes(16).toString("base64url")}`;

  test(`${name}: a call is open from open to close, and only that call`, async () => {
    const { store } = create();
    const [a, b] = [id(), id()];
    assert.equal(await store.isOpen(a), false, "never opened");
    await store.open(a, 30_000);
    assert.equal(await store.isOpen(a), true);
    assert.equal(await store.isOpen(b), false, "another call is not open with it");
    await store.close(a);
    assert.equal(await store.isOpen(a), false);
    await store.close(a);
    assert.equal(await store.isOpen(a), false, "closing twice changes nothing");
  });

  test(`${name}: a call never closed ends with its lifetime`, async () => {
    const { store, wait } = create();
    const a = id();
    await store.open(a, 50);
    await wait(120);
    assert.equal(await store.isOpen(a), false);
  });

  test(`${name}: what is not a call id or a lifetime is refused, never stored`, async () => {
    const { store } = create();
    for (const bad of ["", "call_", "x".repeat(10), `call_${"a".repeat(65)}`, "call_a b", "call_a\r\nDEL x"]) {
      await assert.rejects(store.open(bad, 1000), Error, JSON.stringify(bad));
      await assert.rejects(store.isOpen(bad), Error, JSON.stringify(bad));
    }
    for (const ttl of [0, -1, 1.5, Number.NaN, Infinity]) await assert.rejects(store.open(id(), ttl), Error, String(ttl));
  });

  test(`${name}: a scope admits calls up to its limit, never past it; a released place is free again`, async () => {
    const { store } = create();
    const scope = `project:p-${randomBytes(6).toString("hex")}:scope:production`;
    const calls = [id(), id(), id()];
    assert.equal(await store.admit(scope, calls[0], 30_000, 2), true);
    assert.equal(await store.admit(scope, calls[1], 30_000, 2), true);
    assert.equal(await store.admit(scope, calls[2], 30_000, 2), false, "at the limit");
    assert.equal(await store.isOpen(calls[0]), true, "an admitted call is open");
    assert.equal(await store.isOpen(calls[2]), false, "a refused one is not");
    assert.equal(await store.admit(`${scope}x`, id(), 30_000, 2), true, "another scope has places of its own");
    await store.release(scope, calls[0]);
    assert.equal(await store.isOpen(calls[0]), false, "released is closed");
    assert.equal(await store.admit(scope, calls[2], 30_000, 2), true, "its place is free again");
    await store.release(scope, calls[0]);
    assert.equal(await store.admit(scope, id(), 30_000, 2), false, "releasing twice frees nothing more");
  });

  // A call given up on while the platform may still run it ends its grant at once but
  // keeps its scope's place until it ends there.
  test(`${name}: an admitted call closed without a release is no longer open, and keeps its place until its lifetime`, async () => {
    const { store, wait } = create();
    const scope = `project:p-${randomBytes(6).toString("hex")}:scope:production`;
    const given = id();
    assert.equal(await store.admit(scope, given, 100, 1), true);
    await store.close(given);
    assert.equal(await store.isOpen(given), false, "its grant works no longer");
    assert.equal(await store.admit(scope, id(), 30_000, 1), false, "its place is still taken");
    await wait(200);
    assert.equal(await store.admit(scope, id(), 30_000, 1), true, "free once its lifetime ran out");
  });

  test(`${name}: an admitted call never released stops holding its place with its lifetime`, async () => {
    const { store, wait } = create();
    const scope = `project:p-${randomBytes(6).toString("hex")}:scope:production`;
    assert.equal(await store.admit(scope, id(), 50, 1), true);
    assert.equal(await store.admit(scope, id(), 30_000, 1), false);
    await wait(120);
    assert.equal(await store.admit(scope, id(), 30_000, 1), true);
  });

  test(`${name}: what is not an owner id, a call id or a limit is refused before anything is admitted`, async () => {
    const { store } = create();
    for (const bad of ["", "a b", "x".repeat(513), "own\r\ner"]) await assert.rejects(store.admit(bad, id(), 1000, 5), Error, JSON.stringify(bad));
    for (const limit of [0, -1, 1.5, Number.NaN]) await assert.rejects(store.admit("project:p:scope:s", id(), 1000, limit), Error, String(limit));
    await assert.rejects(store.admit("project:p:scope:s", "call_a b", 1000, 5));
    await assert.rejects(store.admit("project:p:scope:s", id(), 0, 5));
  });
}

/** Hosted functions' logs (`FunctionLogStore`): per owner and subject, bounded, swept. */
export function functionLogStoreContract(name: string, create: () => Promise<FunctionLogStore> | FunctionLogStore): void {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 3, 12, minute)).toISOString();

  test(`${name}: a call's log reads back whole, newest first, and only for its owner and subject`, async () => {
    const s = await create();
    const first = { ...logEntry("a", at(1), ["one", "two ✓"]), outcome: "error" as const };
    await s.append(OWNER, "p", first, { max: 10 });
    await s.append(OWNER, "p", { ...logEntry("b", at(2), []), outcome: "timeout" }, { max: 10 });
    assert.deepEqual(await s.list(OWNER, "p", 10), [{ ...logEntry("b", at(2), []), outcome: "timeout" }, first]);
    assert.deepEqual((await s.list(OWNER, "p", 1)).map((e) => e.callId), ["call_b"], "at most limit");
    assert.deepEqual(await s.list(OWNER, "q", 10), [], "another player");
    assert.deepEqual(await s.list("project:p1:scope:editor", "p", 10), [], "another scope");
    assert.deepEqual(await s.list("project:p2:scope:production", "p", 10), [], "another project");
  });

  test(`${name}: a subject keeps its newest entries only`, async () => {
    const s = await create();
    for (let i = 0; i < 5; i++) await s.append(OWNER, "p", logEntry(`c${i}`, at(i)), { max: 3 });
    await s.append(OWNER, "q", logEntry("other", at(0)), { max: 3 });
    assert.deepEqual((await s.list(OWNER, "p", 10)).map((e) => e.callId), ["call_c4", "call_c3", "call_c2"]);
    assert.equal((await s.list(OWNER, "q", 10)).length, 1, "another player's are not counted");
  });

  // A cap per subject alone is not enough, since any player id is one: signing in as many players would fill the database with one scope's logs. A scope keeps its newest entries only, whoever they are for.
  test(`${name}: a scope keeps its newest entries across all its subjects, the oldest dropped, and another scope's are its own`, async () => {
    const s = await create();
    const other = "project:p2:scope:production";
    await s.append(other, "p", logEntry("theirs", at(0)), { max: 10, maxPerOwner: 3 });
    for (let i = 1; i <= 5; i++) await s.append(OWNER, `player${i}`, logEntry(`c${i}`, at(i)), { max: 10, maxPerOwner: 3 });
    await s.append(OWNER, SERVER_CALLS_SUBJECT, logEntry("server", at(6)), { max: 10, maxPerOwner: 3 });
    assert.deepEqual((await s.recent(OWNER, 100)).map((e) => e.callId), ["call_server", "call_c5", "call_c4"]);
    assert.deepEqual(await s.list(OWNER, "player1", 10), [], "the oldest went, though its player had one entry");
    assert.deepEqual((await s.recent(other, 10)).map((e) => e.callId), ["call_theirs"], "another scope's are not counted or dropped");
    // Without maxPerOwner the store's own bound (MAX_LOGS_PER_OWNER) holds; a small burst stays under it.
    await s.append(OWNER, "late", logEntry("late", at(7)), { max: 10 });
    assert.equal((await s.recent(OWNER, 100)).length, 4);
    // Appends at once for different players never leave more than the scope's bound.
    const busy = "project:p3:scope:production";
    await Promise.all(Array.from({ length: 8 }, (_, i) => s.append(busy, `p${i}`, logEntry(`b${i}`, at(10 + i)), { max: 10, maxPerOwner: 3 })));
    assert.equal((await s.recent(busy, 100)).length, 3);
  });

  test(`${name}: a player's deletion removes their logs and nobody else's; a late request's by its write id`, async () => {
    const s = await create();
    await s.append(OWNER, "p", logEntry("a", at(1)), { max: 10, writeId: "w1" });
    await s.append(OWNER, "p", logEntry("b", at(2)), { max: 10, writeId: "w2" });
    await s.append(OWNER, "q", logEntry("c", at(3)), { max: 10, writeId: "w1" });
    await s.deleteWrittenBy(OWNER, "p", "w1");
    assert.deepEqual((await s.list(OWNER, "p", 10)).map((e) => e.callId), ["call_b"]);
    assert.equal((await s.list(OWNER, "q", 10)).length, 1, "another player's row of the same write id stays");
    await s.deleteAll(OWNER, "p");
    assert.deepEqual(await s.list(OWNER, "p", 10), []);
    assert.equal((await s.list(OWNER, "q", 10)).length, 1);
  });

  test(`${name}: entries older than the retention go, every owner's, and newer ones stay`, async () => {
    const s = await create();
    await s.append(OWNER, "p", logEntry("old", at(1)), { max: 10 });
    await s.append("project:p2:scope:production", SERVER_CALLS_SUBJECT, logEntry("old2", at(2)), { max: 10 });
    await s.append(OWNER, "p", logEntry("new", at(30)), { max: 10 });
    assert.equal(await s.prune(at(10)), 2);
    assert.deepEqual((await s.list(OWNER, "p", 10)).map((e) => e.callId), ["call_new"]);
    assert.deepEqual(await s.list("project:p2:scope:production", SERVER_CALLS_SUBJECT, 10), []);
    assert.equal(await s.prune(at(10)), 0);
  });

  test(`${name}: recent reads the owner's newest entries across subjects, each with its subject, and no other owner's`, async () => {
    const s = await create();
    await s.append(OWNER, "p", logEntry("a", at(1), ["one"]), { max: 10 });
    await s.append(OWNER, SERVER_CALLS_SUBJECT, logEntry("b", at(3)), { max: 10 });
    await s.append(OWNER, "q", logEntry("c", at(2)), { max: 10 });
    await s.append("project:p1:scope:editor", "p", logEntry("d", at(4)), { max: 10 });
    await s.append("project:p2:scope:production", "p", logEntry("e", at(5)), { max: 10 });
    assert.deepEqual(
      (await s.recent(OWNER, 10)).map((e) => [e.playerId, e.callId]),
      [[SERVER_CALLS_SUBJECT, "call_b"], ["q", "call_c"], ["p", "call_a"]]
    );
    assert.deepEqual((await s.recent(OWNER, 10))[2], { ...logEntry("a", at(1), ["one"]), playerId: "p" }, "whole");
    assert.deepEqual((await s.recent(OWNER, 2)).map((e) => e.callId), ["call_b", "call_c"], "at most limit");
    assert.deepEqual(await s.recent("project:p3:scope:production", 10), []);
  });
}

/** What `projectPurgeContract` is run against: the purge and a few real stores in its database, and a raw count. */
export interface PurgeStores {
  purge: ProjectPurge;
  data: PlayerDataStore;
  configLog: ConfigLog;
  bans: BanStore;
  /** Rows with exactly this owner id, in every table that has one. */
  rowsOf(ownerId: string): Promise<number>;
}

/**
 * A purged project's rows (`ProjectPurge`, the website's teardown after a purge): every row of every owner id of the
 * project goes (every scope, the unscoped id, a project-wide key such as the payments ledger's `project:<id>:scopes`),
 * in bounded calls, saying what is left; nothing of another project, even one whose id starts the same.
 */
export function projectPurgeContract(name: string, create: () => Promise<PurgeStores> | PurgeStores): void {
  const GONE = ["project:p1:scope:production", "project:p1:scope:staging", "project:p1", "project:p1:scopes"];
  const KEPT = ["project:p10:scope:production", "project:p2:scope:production", "project:p1x:scope:production", "publisher:p1:scope:production"];
  const fence = { generation: "", writeId: "w" };
  const record = (projectId: string) => ({ area: "policy" as const, action: "replaced" as const, key: null, projectId, actorKind: "admin_key" as const, actorLabel: "ak", at: "2026-12-04T00:00:00.000Z" });
  async function seed(s: PurgeStores, owner: string, players: number) {
    for (let i = 0; i < players; i++) {
      const set = await s.data.set(owner, `player-${i}`, "save", '{"level":1}', { maxKeys: 10, ...fence });
      assert.equal(set.ok, true);
    }
    await s.configLog.append(owner, record(owner.split(":")[1] ?? "p"), 100);
    await s.bans.set(owner, "subject-hash", null, new Date().toISOString());
  }

  test(`${name}: every row of every owner id of the project goes, and nothing of another project`, async () => {
    const s = await create();
    for (const owner of [...GONE, ...KEPT]) await seed(s, owner, 3);
    const before = await Promise.all(KEPT.map((o) => s.rowsOf(o)));
    assert.ok(before.every((n) => n >= 5));
    const result = await s.purge.purge("p1", 10_000);
    assert.equal(result.remaining, 0);
    assert.equal(result.removed, 4 * 5);
    for (const owner of GONE) assert.equal(await s.rowsOf(owner), 0, owner);
    assert.deepEqual(await Promise.all(KEPT.map((o) => s.rowsOf(o))), before);
    assert.ok(await s.data.get("project:p10:scope:production", "player-0", "save"));
    // Again: nothing left, nothing removed.
    assert.deepEqual(await s.purge.purge("p1", 10_000), { removed: 0, remaining: 0 });
  });

  test(`${name}: a purge does at most its budget a call and says how much is left, until nothing is`, async () => {
    const s = await create();
    await seed(s, "project:p1:scope:production", 20);
    await seed(s, "project:p10:scope:production", 2);
    // Its 2 values, history record and ban, and its data counter's rows (`project_data_bytes`, shards in PostgreSQL).
    const kept = await s.rowsOf("project:p10:scope:production");
    assert.ok(kept >= 5);
    const first = await s.purge.purge("p1", 7);
    assert.deepEqual(first, { removed: 7, remaining: 22 - 7 });
    let calls = 1;
    let last = first;
    while (last.remaining > 0 && calls < 10) {
      last = await s.purge.purge("p1", 7);
      assert.ok(last.removed <= 7);
      calls++;
    }
    assert.deepEqual([last.remaining, calls], [0, 4]);
    assert.equal(await s.rowsOf("project:p10:scope:production"), kept);
  });

  test(`${name}: a purge erases the project's legacy-import ledger too, and no other project's`, async () => {
    const s = await create();
    // Staged bundles, claims and player mappings live under `imports:<id>:scope:<scope>` (`importLedgerOwner`).
    const gone = ["imports:p1:scope:production", "imports:p1:scope:staging"];
    const kept = ["imports:p10:scope:production", "imports:p2:scope:production", "imports:p1x:scope:production"];
    for (const owner of [...gone, ...kept]) await seed(s, owner, 2);
    await seed(s, "project:p1:scope:production", 1);
    const before = await Promise.all(kept.map((o) => s.rowsOf(o)));
    const result = await s.purge.purge("p1", 10_000);
    for (const owner of gone) assert.equal(await s.rowsOf(owner), 0, owner);
    assert.equal(result.remaining, 0);
    assert.deepEqual(await Promise.all(kept.map((o) => s.rowsOf(o))), before, "a neighbouring project's import data survives");
    assert.ok(await s.data.get("imports:p10:scope:production", "player-0", "save"));
  });

  // A deleted account's publisher data: `publisher:<id>:scope:<scope>` belongs to no
  // project, so no project's purge reaches it; the website asks for it when it deletes the account.
  test(`${name}: a publisher's purge erases every scope of that publisher, in bounded calls, and nothing else`, async () => {
    const s = await create();
    const gone = ["publisher:u_1:scope:production", "publisher:u_1:scope:staging"];
    const kept = ["publisher:u_10:scope:production", "publisher:u_1x:scope:production", "publisher:u_2:scope:production", "project:u_1:scope:production"];
    await seed(s, gone[0], 6);
    await seed(s, gone[1], 1);
    for (const owner of kept) await seed(s, owner, 2);
    const before = await Promise.all(kept.map((o) => s.rowsOf(o)));
    const first = await s.purge.purgePublisher("u_1", 5);
    assert.deepEqual(first, { removed: 5, remaining: 8 + 3 - 5 });
    const last = await s.purge.purgePublisher("u_1", 10_000);
    assert.deepEqual(last, { removed: 6, remaining: 0 });
    for (const owner of gone) assert.equal(await s.rowsOf(owner), 0, owner);
    assert.deepEqual(await Promise.all(kept.map((o) => s.rowsOf(o))), before, "another publisher's and a project's rows stay");
    assert.deepEqual(await s.purge.purgePublisher("u_1", 10_000), { removed: 0, remaining: 0 }, "safe to send again");
    await assert.rejects(s.purge.purgePublisher("u:1", 10), "a publisher id is a plain id, never a range of its own");
  });
}

/**
 * The notices of the check after a hosted deploy waiting to be sent to the website (`HostingNoticeStore`): one per
 * scope and broken version, claimed by one instance at a time, tried again when due, gone when finished.
 */
export function hostingNoticeStoreContract(name: string, create: () => Promise<HostingNoticeStore> | HostingNoticeStore): void {
  const OWNER = "project:p1:scope:production";
  const notice = (brokenVersion: string, over: Partial<HostingNotice> = {}): HostingNotice => ({
    projectId: "p1",
    scope: "production",
    kind: "rolled_back_automatically",
    brokenVersion,
    rolledBackTo: String(Number(brokenVersion) - 1),
    reason: "rolled_back",
    at: "2026-12-04T12:00:00.000Z",
    ...over,
  });
  const t = (minutes: number) => new Date(Date.parse("2026-12-04T12:00:00.000Z") + minutes * 60_000).toISOString();

  test(`${name}: a notice is kept once per scope and broken version, and claimed whole when due`, async () => {
    const s = await create();
    assert.equal(await s.add(OWNER, notice("2"), t(0)), true);
    assert.equal(await s.add(OWNER, notice("2", { at: t(3) }), t(3)), false, "the same event again: kept once");
    const failed = notice("5", { kind: "check_failed", rolledBackTo: null, reason: "no_previous_version" });
    assert.equal(await s.add(OWNER, failed, t(1)), true);
    assert.equal(await s.add("project:p1:scope:staging", notice("2", { scope: "staging" }), t(2)), true);
    assert.deepEqual(await s.claimDue(t(-1), t(1), 10), [], "none due yet");
    const claims = await s.claimDue(t(5), t(7), 10);
    assert.deepEqual(
      claims.map((c) => [c.ownerId, c.notice.brokenVersion]),
      [
        [OWNER, "2"],
        [OWNER, "5"],
        ["project:p1:scope:staging", "2"],
      ],
      "oldest due first"
    );
    assert.deepEqual(claims[0].notice, notice("2"));
    assert.deepEqual(claims[1].notice, failed, "a null rolledBackTo stays null");
    assert.equal(claims[0].attempts, 0);
    assert.ok(claims.every((c) => typeof c.token === "string" && c.token.length >= 16));
    assert.deepEqual((await s.claimDue(t(5), t(7), 1)).length, 0, "claimed: no one else gets them");
  });

  test(`${name}: a claim is one instance's until it is tried again or its lease runs out`, async () => {
    const s = await create();
    await s.add(OWNER, notice("2"), t(0));
    const [first] = await s.claimDue(t(0), t(2), 10);
    assert.deepEqual(await s.claimDue(t(1), t(3), 10), []);
    // The instance stopped: when the lease runs out another claims it, and the first claim no longer holds it.
    const [second] = await s.claimDue(t(2), t(4), 10);
    assert.equal(second.notice.brokenVersion, "2");
    assert.notEqual(second.token, first.token);
    assert.equal(await s.retry(first, t(10)), false);
    assert.equal(await s.finish(first), false);
    assert.equal(await s.retry(second, t(10)), true);
    assert.deepEqual(await s.claimDue(t(9), t(11), 10), [], "due again at 10, not before");
    const [third] = await s.claimDue(t(10), t(12), 10);
    assert.equal(third.attempts, 1, "a retry counts the try");
    assert.equal(await s.finish(third), true);
    assert.deepEqual(await s.claimDue(t(10_000), t(10_002), 10), [], "finished: gone");
    // Gone, the same event may be kept again (the website's dedupe still mails once).
    assert.equal(await s.add(OWNER, notice("2"), t(20)), true);
  });

  test(`${name}: at most the limit is claimed at once`, async () => {
    const s = await create();
    for (let v = 2; v < 7; v++) await s.add(OWNER, notice(String(v)), t(v));
    assert.equal((await s.claimDue(t(100), t(102), 2)).length, 2);
    assert.equal((await s.claimDue(t(100), t(102), 10)).length, 3);
  });
}

/**
 * The live check's marks (`HostingLiveAlertStore`): one per scope, naming the live version found broken outside the
 * 10 minutes after its deploy. Marking is what decides which instance tells the studio, so a mark of the same version
 * is taken once however many instances try at once; a mark is cleared only by the version it names.
 */
export function hostingLiveAlertStoreContract(name: string, create: () => Promise<HostingLiveAlertStore> | HostingLiveAlertStore): void {
  const OWNER = "project:p1:scope:production";
  const t = (minutes: number) => new Date(Date.parse("2026-12-04T12:00:00.000Z") + minutes * 60_000).toISOString();

  test(`${name}: a broken live version is marked once, until a healthy answer of that version clears it`, async () => {
    const s = await create();
    assert.equal(await s.mark(OWNER, "7", t(0)), true, "the first mark is this caller's");
    assert.equal(await s.mark(OWNER, "7", t(1)), false, "the same version again: already marked");
    assert.equal(await s.clear(OWNER, "6"), false, "another version never clears it");
    assert.equal(await s.mark(OWNER, "7", t(2)), false, "still marked");
    assert.equal(await s.clear(OWNER, "7"), true);
    assert.equal(await s.clear(OWNER, "7"), false, "cleared once");
    assert.equal(await s.mark(OWNER, "7", t(3)), true, "seen healthy, then broken again: marked again");
    assert.equal(await s.mark(OWNER, "8", t(4)), true, "a newer live version broken: its own mark, in place of the old one");
    assert.equal(await s.clear(OWNER, "7"), false, "the old version's mark is gone");
    assert.equal(await s.mark(OWNER, "8", t(5)), false);
  });

  test(`${name}: each scope has its own mark`, async () => {
    const s = await create();
    assert.equal(await s.mark(OWNER, "7", t(0)), true);
    assert.equal(await s.mark("project:p1:scope:staging", "7", t(0)), true);
    assert.equal(await s.mark("project:p2:scope:production", "7", t(0)), true);
    assert.equal(await s.clear("project:p1:scope:staging", "7"), true);
    assert.equal(await s.mark(OWNER, "7", t(1)), false, "another scope's clear leaves this one marked");
  });

  test(`${name}: instances marking the same version at once: exactly one of them marks it`, async () => {
    const s = await create();
    const marked = await Promise.all(Array.from({ length: 6 }, (_, i) => s.mark(OWNER, "7", t(i))));
    assert.equal(marked.filter(Boolean).length, 1);
  });
}

/**
 * The egress proxy's shared monthly count: every proxy task adds to it, so an add answers
 * the total of all of them, and adds made at once are never lost.
 */
export function egressLedgerContract(name: string, create: () => Promise<EgressLedger> | EgressLedger): void {
  const writer = () => randomBytes(8).toString("hex");

  test(`${name}: a project's month starts at 0 and each add answers the new total, which a read then answers`, async () => {
    const ledger = await create();
    const project = `p_${randomBytes(6).toString("hex")}`;
    const task = writer();
    assert.equal(await ledger.read(project, "2026-12"), 0);
    assert.equal(await ledger.add(project, "2026-12", 300, { writer: task, seq: 1 }), 300);
    assert.equal(await ledger.add(project, "2026-12", 700, { writer: task, seq: 2 }), 1000);
    assert.equal(await ledger.read(project, "2026-12"), 1000);
  });

  test(`${name}: another project and another month count on their own`, async () => {
    const ledger = await create();
    const [a, b] = [`p_${randomBytes(6).toString("hex")}`, `p_${randomBytes(6).toString("hex")}`];
    const task = writer();
    await ledger.add(a, "2026-12", 500, { writer: task, seq: 1 });
    assert.equal(await ledger.read(b, "2026-12"), 0, "another project");
    assert.equal(await ledger.read(a, "2027-01"), 0, "another month");
    assert.equal(await ledger.add(a, "2027-01", 7, { writer: task, seq: 2 }), 7);
    assert.equal(await ledger.read(a, "2026-12"), 500);
  });

  test(`${name}: adds made at once by many tasks are all counted`, async () => {
    const ledger = await create();
    const project = `p_${randomBytes(6).toString("hex")}`;
    const totals = await Promise.all(Array.from({ length: 25 }, () => ledger.add(project, "2026-12", 4, { writer: writer(), seq: 1 })));
    assert.equal(await ledger.read(project, "2026-12"), 100);
    assert.equal(Math.max(...totals), 100);
    assert.equal(new Set(totals).size, 25, "each add answered its own total");
  });

  // An add whose answer was lost (a timeout, a dropped connection) may have
  // been counted. The proxy sends the same batch again, and it must count once, or the project is refused early.
  test(`${name}: a batch sent again is counted once and answers the total; an older batch after a newer one is not counted`, async () => {
    const ledger = await create();
    const project = `p_${randomBytes(6).toString("hex")}`;
    const [task, other] = [writer(), writer()];
    assert.equal(await ledger.add(project, "2026-12", 300, { writer: task, seq: 5 }), 300);
    assert.equal(await ledger.add(project, "2026-12", 300, { writer: task, seq: 5 }), 300, "the same batch again");
    assert.equal(await ledger.add(project, "2026-12", 50, { writer: other, seq: 5 }), 350, "another task's batch of the same number");
    assert.equal(await ledger.add(project, "2026-12", 20, { writer: task, seq: 6 }), 370, "the task's next batch");
    assert.equal(await ledger.add(project, "2026-12", 300, { writer: task, seq: 5 }), 370, "its first one, arriving late");
    assert.equal(await ledger.read(project, "2026-12"), 370);
    assert.equal(await ledger.add(project, "2027-01", 9, { writer: task, seq: 5 }), 9, "a batch number counts per project and month");
  });

  test(`${name}: a batch with no writer or number, or a malformed one, is refused, never counted`, async () => {
    const ledger = await create();
    const project = `p_${randomBytes(6).toString("hex")}`;
    for (const batch of [undefined, { writer: "", seq: 1 }, { writer: "ABCDEF0123456789", seq: 1 }, { writer: "x".repeat(16), seq: 1 }, { writer: writer(), seq: 0 }, { writer: writer(), seq: 1.5 }]) {
      await assert.rejects(ledger.add(project, "2026-12", 1, batch as never), Error, JSON.stringify(batch));
    }
    assert.equal(await ledger.read(project, "2026-12"), 0);
  });

  test(`${name}: what is not a project, a month or a byte count is refused, never counted`, async () => {
    const ledger = await create();
    for (const [project, month, bytes] of [
      ["", "2026-12", 1],
      ["p 1", "2026-12", 1],
      ["x".repeat(257), "2026-12", 1],
      ["p1", "2026-13", 1],
      ["p1", "2026-1", 1],
      ["p1", "2026-12", 0],
      ["p1", "2026-12", -5],
      ["p1", "2026-12", 1.5],
      ["p1", "2026-12", Number.MAX_SAFE_INTEGER + 2],
    ] as const) {
      await assert.rejects(ledger.add(project, month, bytes, { writer: writer(), seq: 1 }), Error, JSON.stringify([project, month, bytes]));
    }
    await assert.rejects(ledger.read("p1", "December"));
    assert.equal(await ledger.read("p1", "2026-12"), 0);
  });
}

export function fileDownloadStoreContract(name: string, create: () => Promise<FileDownloadStore> | FileDownloadStore): void {
  // Project ids of this run alone: a store shared with other tests holds nothing under them.
  const fresh = () => `dl${randomBytes(6).toString("hex")}`;

  test(`${name}: adds sum per project and UTC month, and a month or project with none counts 0`, async () => {
    const s = await create();
    const [p1, p2] = [fresh(), fresh()];
    assert.equal(await s.total(p1, "2026-12"), 0);
    await s.add([
      { projectId: p1, month: "2026-12", bytes: 5 },
      { projectId: p2, month: "2026-12", bytes: 7 },
      { projectId: p1, month: "2027-01", bytes: 11 },
    ]);
    await s.add([{ projectId: p1, month: "2026-12", bytes: 3 }]);
    await s.add([]);
    assert.deepEqual(
      [await s.total(p1, "2026-12"), await s.total(p2, "2026-12"), await s.total(p1, "2027-01"), await s.total(p2, "2027-01")],
      [8, 7, 11, 0]
    );
  });

  test(`${name}: adds from many instances at once all count, and totals past 2^31 stay exact`, async () => {
    const s = await create();
    const p = fresh();
    await Promise.all(Array.from({ length: 40 }, () => s.add([{ projectId: p, month: "2026-12", bytes: 3 }])));
    assert.equal(await s.total(p, "2026-12"), 120);
    const big = 600 * 1024 * 1024 * 1024;
    await s.add([{ projectId: p, month: "2027-01", bytes: big }]);
    await s.add([{ projectId: p, month: "2027-01", bytes: big }]);
    assert.equal(await s.total(p, "2027-01"), 2 * big);
  });
}

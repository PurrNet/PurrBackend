import type { DatabaseSync } from "node:sqlite";
import { claimVerdict, reservedUntilOf } from "../names.ts";
import {
  checkProjectData,
  configActorKind,
  dataRowBytes,
  DeletionFencedError,
  EntityGoneError,
  fileDownloadOwner,
  NameTakenError,
  RenameCooldownError,
  cooldownUntil,
  dataProjectOf,
  fileProjectOf,
  filePath,
  MAX_RANKED_PLAYERS,
  PLAYER_ENTITY,
  PRIVACY_PRUNE_BATCH,
  visibilityOf,
} from "../ports.ts";
import type {
  BanStore,
  FileDownloadStore,
  ProjectDataLimits,
  DeletionFence,
  EntityCreateResult,
  EntityNaming,
  EntityRecord,
  EntityStore,
  NameClaim,
  RankedEntity,
  ConfigAction,
  ConfigArea,
  ConfigLog,
  ConfigRecord,
  DataApplyResult,
  DataEntry,
  DataOperationResult,
  DataWriteResult,
  FileEntry,
  FileWriteResult,
  PendingObject,
  FriendEntry,
  FriendState,
  FriendStore,
  FriendWriteResult,
  InventoryActor,
  InventoryApplyResult,
  InventoryHistoryEntry,
  InventoryHistoryOp,
  InventoryInstance,
  InventoryPurchaseCount,
  InventoryStack,
  InventoryStore,
  OrderCreateResult,
  OrderLine,
  OrderPaymentResult,
  OwedFulfillment,
  OrderState,
  PaymentSettingsRecord,
  PaymentSettingsStore,
  FunctionSettingsRecord,
  FunctionSettingsStore,
  PlayerDataStore,
  PlayerFileIndex,
  PolicyStore,
  PrivacyAction,
  PrivacyLog,
  PrivacyRecord,
  SeasonClaimRecord,
  SeasonTierClaim,
  SeasonTrack,
  StatApplyResult,
  StatsStore,
  StatValue,
  TicketStore,
  FunctionLogEntry,
  FunctionLogStore,
  TradeEndResult,
  TradeLine,
  TradeOffer,
  TradeOfferResult,
  TradeRules,
  TradeSettleResult,
  TradeState,
  WriteFence,
} from "../ports.ts";
import {
  FencedError,
  INVENTORY_HISTORY_DAYS,
  isNewerGeneration,
  MAX_INVENTORY_HISTORY,
  MAX_RECEIVED_OFFERS,
  MAX_SETTLED_OFFERS_KEPT,
  ORDER_HELD_MS,
  ORDER_PENDING_MS,
  TRADE_KEEP_DAYS,
} from "../ports.ts";
import { approvalExpiry, offeredLines, planTrade, tradeStateAt, type TradeHolding, type TradeSidePlan } from "../trades.ts";
import { friendEntryOf, friendStateOf, planFriendWrite, type FriendRow } from "../friends.ts";
import {
  applyInventory,
  checkDistinctItems,
  historyCutoff,
  instancesNamedBy,
  itemsTouchedBy,
  removedEntry,
  runOutCutoff,
  type InventoryHistoryDraft,
  type InventoryRefusal,
} from "../items.ts";
import { claimKey, decideClaim, passHeld, type ClaimRefusal } from "../passes.ts";
import {
  changedOrder,
  countsTowardLimit,
  decideOrder,
  matchesFilter,
  newestOrderFirst,
  newStoredOrder,
  orderRecord,
  orderStateAt,
  orderStepOf,
  planPayment,
  publicOrder,
  TEST_TRANSACTION_MARKER,
  transactionLedgerOf,
  type StoredOrder,
  type TransactionMarker,
} from "../payments/orders.ts";
import { applyWrite } from "../stats.ts";
import { functionLogOf, MAX_LOGS_PER_OWNER } from "../functions/logs.ts";
import { transaction } from "./sqlite.ts";

type DataRow = { key: string; value: string; version: number; updated_at: string; visibility: string };

function toDataEntry(row: DataRow): DataEntry {
  return { key: row.key, value: row.value, version: row.version, updatedAt: row.updated_at, visibility: visibilityOf(row.visibility) };
}

/**
 * The deletion fence of a write (`WriteFence.subject`), checked inside the write's own transaction: throws
 * `FencedError` when the subject's newest deletion record is not the one the write was decided under. SQLite runs
 * one write at a time, so a deletion recorded after this check cannot come before the write commits.
 */
export function fenceChecker(db: DatabaseSync): (ownerId: string, fence: WriteFence) => void {
  const newest = db.prepare("SELECT id FROM privacy_log WHERE owner_id = ? AND subject = ? AND action = 'account_deleted' ORDER BY id DESC LIMIT 1");
  return (ownerId, fence) => {
    if (fence.subject === undefined || fence.generation === undefined) return;
    const row = newest.get(ownerId, fence.subject) as { id: number | bigint } | undefined;
    if ((row ? String(row.id) : "") !== fence.generation) throw new FencedError();
  };
}

/**
 * The ownership check of an account deletion's erasing step (`DeletionFence`), inside the step's own transaction:
 * throws `DeletionFencedError` unless the deletion's record is still the subject's newest `account_deleted` record and
 * has no finish. SQLite runs one write at a time, so no takeover or finish comes between this check and the step's
 * commit. Without a fence it checks nothing (a deletion whose log is not in this database).
 */
export function deletionChecker(db: DatabaseSync): (deletion: DeletionFence | undefined) => void {
  const held = db.prepare(
    `SELECT 1 AS held FROM privacy_log WHERE owner_id = ? AND subject = ? AND action = 'account_deleted' AND id = ? AND finished_at IS NULL
       AND id = (SELECT MAX(id) FROM privacy_log WHERE owner_id = ? AND subject = ? AND action = 'account_deleted')`
  );
  return (deletion) => {
    if (deletion === undefined) return;
    const { ownerId, subject } = deletion;
    const id = /^\d{1,18}$/.test(deletion.deletionId) ? Number(deletion.deletionId) : -1;
    if (held.get(ownerId, subject, id, ownerId, subject) === undefined) throw new DeletionFencedError();
  };
}

/**
 * The registry check of a write to an entity (`WriteFence.registered`), inside the write's own transaction: throws
 * `EntityGoneError` when the entity has no row in the registry. SQLite runs one write at a time, so an entity
 * deleted after this check is deleted after the write committed, and its deletion removes what was written.
 */
function registryChecker(db: DatabaseSync): (ownerId: string, playerId: string, entityId: string, fence: WriteFence) => void {
  const registered = db.prepare("SELECT 1 FROM player_entities WHERE owner_id = ? AND player_id = ? AND entity_id = ?");
  return (ownerId, playerId, entityId, fence) => {
    if (fence.registered && registered.get(ownerId, playerId, entityId) === undefined) throw new EntityGoneError();
  };
}

/**
 * The naming steps of the registry in SQLite (`EntityNaming`), run inside a transaction of the caller: the entity
 * store's create and rename, and an inventory's paid rename. SQLite runs one write at a time, so a name checked here is
 * still free when it is written.
 */
function sqliteNaming(db: DatabaseSync) {
  type ClaimRow = { player_id: string; entity_id: string; reserved_until: string | null };
  const selectClaim = db.prepare("SELECT player_id, entity_id, reserved_until FROM name_claims WHERE owner_id = ? AND pool = ? AND name_key = ?");
  const registered = db.prepare("SELECT 1 FROM player_entities WHERE owner_id = ? AND player_id = ? AND entity_id = ?");
  const removeClaim = db.prepare("DELETE FROM name_claims WHERE owner_id = ? AND pool = ? AND name_key = ?");
  // The entity's other names it holds now (not its reservations): released, or reserved with `reserved_until`.
  const releaseHeld = db.prepare("DELETE FROM name_claims WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND reserved_until IS NULL");
  const reserveHeld = db.prepare(
    "UPDATE name_claims SET reserved_until = ? WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND reserved_until IS NULL"
  );
  // One reservation per entity at most: renaming again and again never squats a trail of old names.
  const dropReserved = db.prepare("DELETE FROM name_claims WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND reserved_until IS NOT NULL");
  const insertClaim = db.prepare(
    "INSERT INTO name_claims (owner_id, pool, name_key, player_id, entity_id, claimed_at, reserved_until, generation, write_id) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)"
  );
  const selectRow = db.prepare("SELECT generation, renamed_at FROM player_entities WHERE owner_id = ? AND player_id = ? AND entity_id = ?");
  const updateName = db.prepare(
    "UPDATE player_entities SET name = ?, write_id = COALESCE(?, write_id), renamed_at = COALESCE(?, renamed_at) WHERE owner_id = ? AND player_id = ? AND entity_id = ?"
  );
  /** Throws `NameTakenError` when another holder's live claim is on the name; writes nothing. */
  const check = (ownerId: string, playerId: string, entityId: string, naming: EntityNaming | undefined) => {
    if (!naming || naming.pool === null) return;
    const claim = selectClaim.get(ownerId, naming.pool, naming.key) as ClaimRow | undefined;
    if (!claim) return;
    const live = registered.get(ownerId, claim.player_id, claim.entity_id) !== undefined;
    const stored = { playerId: claim.player_id, entityId: claim.entity_id, reservedUntil: claim.reserved_until };
    if (claimVerdict(stored, { playerId, entityId }, naming.at, live) === "taken") throw new NameTakenError();
  };
  /** The entity takes the name (checked by `check`); every other name it held is released or reserved. */
  const take = (ownerId: string, playerId: string, entityId: string, naming: EntityNaming | undefined, fence: WriteFence) => {
    if (!naming) return;
    if (naming.pool !== null) removeClaim.run(ownerId, naming.pool, naming.key);
    const until = reservedUntilOf(naming.at, naming.releaseAfterMs);
    if (until === null) {
      releaseHeld.run(ownerId, playerId, entityId);
    } else {
      dropReserved.run(ownerId, playerId, entityId);
      reserveHeld.run(until, ownerId, playerId, entityId);
    }
    if (naming.pool !== null) {
      insertClaim.run(ownerId, naming.pool, naming.key, playerId, entityId, naming.at, fence.generation ?? "", fence.writeId ?? "");
    }
  };
  return {
    check,
    take,
    /** A rename, its name taken in the same step; false when there is no such entity (of the fence's generation). */
    rename(ownerId: string, playerId: string, entityId: string, name: string, fence: WriteFence, naming: EntityNaming | undefined): boolean {
      const row = selectRow.get(ownerId, playerId, entityId) as { generation: string; renamed_at: string | null } | undefined;
      // A fenced rename changes only a row of its own generation: another generation's is absent to it (`WriteFence`).
      if (!row || (fence.generation !== undefined && row.generation !== fence.generation)) return false;
      const own = naming?.playerRename;
      const until = own ? cooldownUntil(row.renamed_at, naming.at, own.cooldownMs) : null;
      if (until !== null) throw new RenameCooldownError(until);
      check(ownerId, playerId, entityId, naming);
      take(ownerId, playerId, entityId, naming, fence);
      updateName.run(name, fence.writeId ?? null, own ? naming.at : null, ownerId, playerId, entityId);
      return true;
    },
  };
}

type EntityRow = { player_id: string; entity_id: string; type: string; name: string; created_at: string; renamed_at: string | null };

const toEntityRecord = (row: EntityRow): EntityRecord => ({
  entityId: row.entity_id,
  type: row.type,
  name: row.name,
  createdAt: row.created_at,
  ...(row.renamed_at !== null ? { renamedAt: row.renamed_at } : {}),
});

/** The registry of entities in SQLite. A create counts and inserts in one transaction; SQLite runs one write at a time. */
export function createSqliteEntityStore(db: DatabaseSync): EntityStore {
  const fenced = fenceChecker(db);
  const owned = deletionChecker(db);
  const columns = "player_id, entity_id, type, name, created_at, renamed_at";
  const selectOne = db.prepare(`SELECT ${columns} FROM player_entities WHERE owner_id = ? AND player_id = ? AND entity_id = ?`);
  const selectAll = db.prepare(`SELECT ${columns} FROM player_entities WHERE owner_id = ? AND player_id = ? ORDER BY created_at, entity_id`);
  const selectOfType = db.prepare(
    `SELECT ${columns} FROM player_entities WHERE owner_id = ? AND player_id = ? AND type = ? ORDER BY created_at, entity_id`
  );
  const selectById = db.prepare(`SELECT ${columns} FROM player_entities WHERE owner_id = ? AND entity_id = ?`);
  const counts = db.prepare(
    "SELECT COUNT(*) AS total, COALESCE(SUM(type = ?), 0) AS of_type FROM player_entities WHERE owner_id = ? AND player_id = ?"
  );
  const countsOfGeneration = db.prepare(
    "SELECT COUNT(*) AS total, COALESCE(SUM(type = ?), 0) AS of_type FROM player_entities WHERE owner_id = ? AND player_id = ? AND generation = ?"
  );
  const insert = db.prepare(
    "INSERT INTO player_entities (owner_id, player_id, entity_id, type, name, created_at, generation, write_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  );
  const naming = sqliteNaming(db);
  const remove = db.prepare("DELETE FROM player_entities WHERE owner_id = ? AND player_id = ? AND entity_id = ?");
  const removeIfWrittenBy = db.prepare("DELETE FROM player_entities WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND write_id = ?");
  const removeAll = db.prepare("DELETE FROM player_entities WHERE owner_id = ? AND player_id = ?");
  const removeClaimsOf = db.prepare("DELETE FROM name_claims WHERE owner_id = ? AND player_id = ? AND entity_id = ?");
  const removeAllClaims = db.prepare("DELETE FROM name_claims WHERE owner_id = ? AND player_id = ?");
  const selectClaims = db.prepare(
    `SELECT pool, name_key, entity_id, claimed_at, reserved_until FROM name_claims WHERE owner_id = ? AND player_id = ?
     ORDER BY claimed_at, pool, name_key`
  );
  const selectHolder = db.prepare(
    `SELECT c.player_id, c.entity_id, c.reserved_until,
            EXISTS (SELECT 1 FROM player_entities e WHERE e.owner_id = c.owner_id AND e.player_id = c.player_id AND e.entity_id = c.entity_id) AS registered
     FROM name_claims c WHERE c.owner_id = ? AND c.pool = ? AND c.name_key = ?`
  );
  const removeReservation = db.prepare(
    "DELETE FROM name_claims WHERE owner_id = ? AND player_id = ? AND pool = ? AND name_key = ? AND reserved_until IS NOT NULL"
  );
  return {
    async nameHolder(ownerId, pool, key, at) {
      type Row = { player_id: string; entity_id: string; reserved_until: string | null; registered: number };
      const row = selectHolder.get(ownerId, pool, key) as Row | undefined;
      if (!row) return null;
      const holds = row.reserved_until !== null ? Date.parse(row.reserved_until) > Date.parse(at) : Number(row.registered) === 1;
      return holds ? { playerId: row.player_id, entityId: row.entity_id, reservedUntil: row.reserved_until } : null;
    },
    async releaseReservation(ownerId, playerId, pool, key) {
      return Number(removeReservation.run(ownerId, playerId, pool, key).changes) > 0;
    },
    async names(ownerId, playerId) {
      type Row = { pool: string; name_key: string; entity_id: string; claimed_at: string; reserved_until: string | null };
      return (selectClaims.all(ownerId, playerId) as Row[]).map(
        (row): NameClaim => ({ pool: row.pool, key: row.name_key, entityId: row.entity_id, claimedAt: row.claimed_at, reservedUntil: row.reserved_until })
      );
    },
    async get(ownerId, playerId, entityId) {
      const row = selectOne.get(ownerId, playerId, entityId) as EntityRow | undefined;
      return row ? toEntityRecord(row) : null;
    },
    async list(ownerId, playerId, type) {
      const rows = type === undefined ? selectAll.all(ownerId, playerId) : selectOfType.all(ownerId, playerId, type);
      return (rows as EntityRow[]).map(toEntityRecord);
    },
    async find(ownerId, entityId) {
      const row = selectById.get(ownerId, entityId) as EntityRow | undefined;
      return row ? { ...toEntityRecord(row), playerId: row.player_id } : null;
    },
    async create(ownerId, playerId, entity, options): Promise<EntityCreateResult> {
      return transaction(db, (): EntityCreateResult => {
        fenced(ownerId, options);
        // A fenced create counts only its own generation's entities (`WriteFence`).
        const held = (
          options.generation === undefined
            ? counts.get(entity.type, ownerId, playerId)
            : countsOfGeneration.get(entity.type, ownerId, playerId, options.generation)
        ) as { total: number | bigint; of_type: number | bigint };
        if (Number(held.of_type) >= options.maxOfType) return { ok: false, reason: "type_limit" };
        if (Number(held.total) >= options.maxTotal) return { ok: false, reason: "total_limit" };
        naming.check(ownerId, playerId, entity.entityId, options.naming);
        insert.run(ownerId, playerId, entity.entityId, entity.type, entity.name, entity.createdAt, options.generation ?? "", options.writeId ?? "");
        naming.take(ownerId, playerId, entity.entityId, options.naming, options);
        return { ok: true, entity: { entityId: entity.entityId, type: entity.type, name: entity.name, createdAt: entity.createdAt } };
      });
    },
    async rename(ownerId, playerId, entityId, name, fence = {}, given) {
      return transaction(db, () => {
        fenced(ownerId, fence);
        // The row becomes the renaming write's (its write id; none: it keeps the one it had).
        return naming.rename(ownerId, playerId, entityId, name, fence, given);
      });
    },
    async delete(ownerId, playerId, entityId, ifWriteId) {
      return transaction(db, () => {
        const removed = ifWriteId === undefined ? remove.run(ownerId, playerId, entityId) : removeIfWrittenBy.run(ownerId, playerId, entityId, ifWriteId);
        if (Number(removed.changes) === 0) return false;
        removeClaimsOf.run(ownerId, playerId, entityId);
        return true;
      });
    },
    async deleteAll(ownerId, playerId, deletion) {
      transaction(db, () => {
        owned(deletion);
        removeAll.run(ownerId, playerId);
        removeAllClaims.run(ownerId, playerId);
      });
    },
  };
}

/** The registry in memory, with the synchronous steps a memory store's one step uses (`WriteFence.registered`). */
export interface MemoryEntityStore extends EntityStore {
  /** The entity's row, now (no await). */
  peek(ownerId: string, playerId: string, entityId: string): EntityRecord | undefined;
  /** `rename` now (no await), for a paid rename in an inventory's one step: false when there is no such entity. */
  renameNow(ownerId: string, playerId: string, entityId: string, name: string, fence: WriteFence, naming: EntityNaming): boolean;
}

/** The registry of entities in memory: for tests. Each write runs without awaiting, so it is atomic. */
export function createMemoryEntityStore(): MemoryEntityStore {
  type Row = EntityRecord & { ownerId: string; playerId: string; generation: string; writeId: string; renamedAt?: string };
  type Claim = NameClaim & { ownerId: string; playerId: string };
  let rows: Row[] = [];
  let claims: Claim[] = [];
  const record = ({ entityId, type, name, createdAt, renamedAt }: Row): EntityRecord => ({
    entityId,
    type,
    name,
    createdAt,
    ...(renamedAt !== undefined ? { renamedAt } : {}),
  });
  const one = (ownerId: string, playerId: string, entityId: string) =>
    rows.find((r) => r.ownerId === ownerId && r.playerId === playerId && r.entityId === entityId);
  /** Throws `NameTakenError` when the name cannot be the entity's; changes nothing. */
  const checkName = (ownerId: string, playerId: string, entityId: string, naming: EntityNaming | undefined) => {
    if (!naming || naming.pool === null) return;
    const claim = claims.find((c) => c.ownerId === ownerId && c.pool === naming.pool && c.key === naming.key);
    if (claim && claimVerdict(claim, { playerId, entityId }, naming.at, one(ownerId, claim.playerId, claim.entityId) !== undefined) === "taken") {
      throw new NameTakenError();
    }
  };
  /** The entity takes the name (checked by `checkName`); every other name it held is released or reserved. */
  const takeName = (ownerId: string, playerId: string, entityId: string, naming: EntityNaming | undefined) => {
    if (!naming) return;
    const until = reservedUntilOf(naming.at, naming.releaseAfterMs);
    const same = (c: Claim) => c.ownerId === ownerId && c.pool === naming.pool && c.key === naming.key;
    claims = claims.flatMap((c): Claim[] => {
      if (same(c)) return [];
      if (c.ownerId !== ownerId || c.playerId !== playerId || c.entityId !== entityId) return [c];
      // One reservation per entity at most: a new one replaces the last.
      if (c.reservedUntil !== null) return until === null ? [c] : [];
      return until === null ? [] : [{ ...c, reservedUntil: until }];
    });
    if (naming.pool !== null) {
      claims.push({ ownerId, playerId, pool: naming.pool, key: naming.key, entityId, claimedAt: naming.at, reservedUntil: null });
    }
  };
  const renameNow = (ownerId: string, playerId: string, entityId: string, name: string, fence: WriteFence, naming?: EntityNaming) => {
    const row = one(ownerId, playerId, entityId);
    // Another generation's row is absent to a fenced rename (`WriteFence`).
    if (!row || (fence.generation !== undefined && row.generation !== fence.generation)) return false;
    const own = naming?.playerRename;
    const until = own ? cooldownUntil(row.renamedAt ?? null, naming.at, own.cooldownMs) : null;
    if (until !== null) throw new RenameCooldownError(until);
    checkName(ownerId, playerId, entityId, naming);
    takeName(ownerId, playerId, entityId, naming);
    row.name = name;
    if (own) row.renamedAt = naming.at;
    if (fence.writeId !== undefined) row.writeId = fence.writeId;
    return true;
  };
  return {
    peek(ownerId, playerId, entityId) {
      const row = one(ownerId, playerId, entityId);
      return row ? record(row) : undefined;
    },
    renameNow,
    async names(ownerId, playerId) {
      return claims
        .filter((c) => c.ownerId === ownerId && c.playerId === playerId)
        .sort((a, b) => byteOrder(a.claimedAt, b.claimedAt) || byteOrder(a.pool, b.pool) || byteOrder(a.key, b.key))
        .map(({ pool, key, entityId, claimedAt, reservedUntil }) => ({ pool, key, entityId, claimedAt, reservedUntil }));
    },
    async nameHolder(ownerId, pool, key, at) {
      const claim = claims.find((c) => c.ownerId === ownerId && c.pool === pool && c.key === key);
      if (!claim) return null;
      const holds =
        claim.reservedUntil !== null ? Date.parse(claim.reservedUntil) > Date.parse(at) : one(ownerId, claim.playerId, claim.entityId) !== undefined;
      return holds ? { playerId: claim.playerId, entityId: claim.entityId, reservedUntil: claim.reservedUntil } : null;
    },
    async releaseReservation(ownerId, playerId, pool, key) {
      const before = claims.length;
      claims = claims.filter((c) => !(c.ownerId === ownerId && c.playerId === playerId && c.pool === pool && c.key === key && c.reservedUntil !== null));
      return claims.length < before;
    },
    async get(ownerId, playerId, entityId) {
      const row = one(ownerId, playerId, entityId);
      return row ? record(row) : null;
    },
    async list(ownerId, playerId, type) {
      return rows
        .filter((r) => r.ownerId === ownerId && r.playerId === playerId && (type === undefined || r.type === type))
        .sort((a, b) => byteOrder(a.createdAt, b.createdAt) || byteOrder(a.entityId, b.entityId))
        .map(record);
    },
    async find(ownerId, entityId) {
      const row = rows.find((r) => r.ownerId === ownerId && r.entityId === entityId);
      return row ? { ...record(row), playerId: row.playerId } : null;
    },
    async create(ownerId, playerId, entity, options) {
      // An id is unique within an owner, as the stores' unique index has it.
      if (rows.some((r) => r.ownerId === ownerId && r.entityId === entity.entityId)) throw new Error("this entity id is taken");
      const held = rows.filter(
        (r) => r.ownerId === ownerId && r.playerId === playerId && (options.generation === undefined || r.generation === options.generation)
      );
      if (held.filter((r) => r.type === entity.type).length >= options.maxOfType) return { ok: false, reason: "type_limit" };
      if (held.length >= options.maxTotal) return { ok: false, reason: "total_limit" };
      checkName(ownerId, playerId, entity.entityId, options.naming);
      takeName(ownerId, playerId, entity.entityId, options.naming);
      const row: Row = {
        entityId: entity.entityId,
        type: entity.type,
        name: entity.name,
        createdAt: entity.createdAt,
        ownerId,
        playerId,
        generation: options.generation ?? "",
        writeId: options.writeId ?? "",
      };
      rows.push(row);
      return { ok: true, entity: record(row) };
    },
    async rename(ownerId, playerId, entityId, name, fence = {}, naming) {
      return renameNow(ownerId, playerId, entityId, name, fence, naming);
    },
    async delete(ownerId, playerId, entityId, ifWriteId) {
      const row = one(ownerId, playerId, entityId);
      if (!row || (ifWriteId !== undefined && row.writeId !== ifWriteId)) return false;
      rows = rows.filter((r) => r !== row);
      claims = claims.filter((c) => c.ownerId !== ownerId || c.playerId !== playerId || c.entityId !== entityId);
      return true;
    },
    async deleteAll(ownerId, playerId) {
      rows = rows.filter((r) => r.ownerId !== ownerId || r.playerId !== playerId);
      claims = claims.filter((c) => c.ownerId !== ownerId || c.playerId !== playerId);
    },
  };
}

export function createSqlitePlayerDataStore(db: DatabaseSync, now: () => Date = () => new Date()): PlayerDataStore {
  const fenced = fenceChecker(db);
  const registered = registryChecker(db);
  const owned = deletionChecker(db);
  const columns = "key, value, version, updated_at, visibility";
  const selectOne = db.prepare(`SELECT ${columns} FROM player_data WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND key = ?`);
  const selectAll = db.prepare(`SELECT ${columns} FROM player_data WHERE owner_id = ? AND player_id = ? AND entity_id = ? ORDER BY key`);
  // The row as a write sees it: with its generation, which decides whether the write builds on it at all.
  const selectCurrent = db.prepare(
    `SELECT ${columns}, generation, write_id FROM player_data WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND key = ?`
  );
  const count = db.prepare("SELECT COUNT(*) AS n FROM player_data WHERE owner_id = ? AND player_id = ? AND entity_id = ?");
  const countGeneration = db.prepare(
    "SELECT COUNT(*) AS n FROM player_data WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND generation = ?"
  );
  const upsert = db.prepare(
    `INSERT INTO player_data (owner_id, player_id, entity_id, key, value, version, updated_at, visibility, generation, write_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id, entity_id, key) DO UPDATE
       SET value = excluded.value, version = excluded.version, updated_at = excluded.updated_at, visibility = excluded.visibility,
         generation = excluded.generation, write_id = excluded.write_id`
  );
  const remove = db.prepare("DELETE FROM player_data WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND key = ?");
  const removeIfWrittenBy = db.prepare("DELETE FROM player_data WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND key = ? AND write_id = ?");
  type Current = DataRow & { generation: string; write_id: string };
  /** The stored row a fenced write builds on: none when another generation left it (`WriteFence`). */
  const current = (fence: WriteFence, ownerId: string, playerId: string, entityId: string, key: string): Current | undefined => {
    const row = selectCurrent.get(ownerId, playerId, entityId, key) as Current | undefined;
    return row && (fence.generation === undefined || row.generation === fence.generation) ? row : undefined;
  };
  /** How many keys count toward the limit: a fenced write counts only its own generation's. */
  const held = (fence: WriteFence, ownerId: string, playerId: string, entityId: string): number =>
    (fence.generation === undefined
      ? (count.get(ownerId, playerId, entityId) as { n: number })
      : (countGeneration.get(ownerId, playerId, entityId, fence.generation) as { n: number })
    ).n;
  /** What a write stores as its fence: its own, or (unfenced) what the row had. */
  const stamp = (fence: WriteFence, row: Current | undefined, ownerId: string, playerId: string, entityId: string, key: string) => {
    const stored = fence.generation === undefined ? (row ?? (selectCurrent.get(ownerId, playerId, entityId, key) as Current | undefined)) : undefined;
    return { generation: fence.generation ?? stored?.generation ?? "", writeId: fence.writeId ?? stored?.write_id ?? "" };
  };
  const updateVisibility = db.prepare(
    "UPDATE player_data SET visibility = ? WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND key = ? AND (? IS NULL OR write_id = ?)"
  );
  const removeAll = db.prepare("DELETE FROM player_data WHERE owner_id = ? AND player_id = ?");
  const selectEntities = db.prepare("SELECT DISTINCT entity_id FROM player_data WHERE owner_id = ? AND player_id = ? ORDER BY entity_id");
  const selectProjectUsage = db.prepare("SELECT owner_id AS ownerId, bytes FROM project_data_bytes WHERE project = ? AND bytes > 0");
  /** What the stored row of the key counts now, whichever generation wrote it: a write replaces it either way. */
  const sizeOf = (ownerId: string, playerId: string, entityId: string, key: string): number => {
    const row = selectCurrent.get(ownerId, playerId, entityId, key) as Current | undefined;
    return row ? dataRowBytes(row.key, row.value) : 0;
  };
  /** The project's total after a write that grows it by `growth` (`ProjectDataLimits`), in the write's own step. */
  const checkProject = (limits: ProjectDataLimits | undefined, ownerId: string, growth: number): { projectBytes?: number } => {
    if (limits === undefined || growth <= 0) return {};
    const usage = selectProjectUsage.all(dataProjectOf(ownerId)) as { ownerId: string; bytes: number }[];
    return { projectBytes: checkProjectData(usage, ownerId, growth, limits) };
  };

  return {
    async get(ownerId, playerId, key, entityId = PLAYER_ENTITY) {
      const row = selectOne.get(ownerId, playerId, entityId, key) as DataRow | undefined;
      return row ? toDataEntry(row) : null;
    },

    async list(ownerId, playerId, entityId = PLAYER_ENTITY) {
      return (selectAll.all(ownerId, playerId, entityId) as DataRow[]).map(toDataEntry);
    },

    async set(ownerId, playerId, key, value, options, entityId = PLAYER_ENTITY): Promise<DataWriteResult> {
      return transaction(db, (): DataWriteResult => {
        fenced(ownerId, options);
        registered(ownerId, playerId, entityId, options);
        const row = current(options, ownerId, playerId, entityId, key);
        const stored = row?.version ?? 0;
        if (options.ifVersion !== undefined && options.ifVersion !== stored) {
          return { ok: false, reason: "version_conflict", version: stored };
        }
        if (!row && held(options, ownerId, playerId, entityId) >= options.maxKeys) return { ok: false, reason: "key_limit" };
        const project = checkProject(options.project, ownerId, dataRowBytes(key, value) - sizeOf(ownerId, playerId, entityId, key));
        const visibility = options.visibility ?? visibilityOf(row?.visibility);
        const entry: DataEntry = { key, value, version: stored + 1, updatedAt: now().toISOString(), visibility };
        const { generation, writeId } = stamp(options, row, ownerId, playerId, entityId, key);
        upsert.run(ownerId, playerId, entityId, key, value, entry.version, entry.updatedAt, visibility, generation, writeId);
        return { ok: true, entry, ...project };
      });
    },

    async apply(ownerId, playerId, operations, options, entityId = PLAYER_ENTITY): Promise<DataApplyResult> {
      if (new Set(operations.map((o) => o.key)).size !== operations.length) throw new Error("apply needs distinct keys");
      return transaction(db, (): DataApplyResult => {
        fenced(ownerId, options);
        registered(ownerId, playerId, entityId, options);
        // Every condition is checked against the state before the change, so nothing is written until all pass.
        const rows = operations.map((o) => current(options, ownerId, playerId, entityId, o.key));
        // A delete follows `delete`'s rule: a newer generation's row means this change is late (nothing of it
        // happens); an older one's is not this account's to remove (`rows` has none, so it is left).
        for (const o of operations) {
          if (o.op !== "delete" || options.generation === undefined) continue;
          const row = selectCurrent.get(ownerId, playerId, entityId, o.key) as Current | undefined;
          if (row && isNewerGeneration(row.generation, options.generation)) throw new FencedError();
        }
        const stored = rows.map((row) => row?.version ?? 0);
        const index = operations.findIndex((o, i) => o.ifVersion !== undefined && o.ifVersion !== stored[i]);
        if (index >= 0) return { ok: false, reason: "version_conflict", index, version: stored[index] };

        const created = operations.filter((o, i) => o.op === "set" && stored[i] === 0).length;
        const removed = operations.filter((o, i) => o.op === "delete" && stored[i] !== 0).length;
        if (created > 0 && held(options, ownerId, playerId, entityId) + created - removed > options.maxKeys) {
          return { ok: false, reason: "key_limit" };
        }
        // A set replaces the stored row whichever generation wrote it; a delete removes only its own generation's.
        const growth = operations.reduce(
          (sum, o, i) =>
            sum +
            (o.op === "set"
              ? dataRowBytes(o.key, o.value) - sizeOf(ownerId, playerId, entityId, o.key)
              : rows[i]
                ? -dataRowBytes(rows[i]!.key, rows[i]!.value)
                : 0),
          0
        );
        const project = checkProject(options.project, ownerId, growth);

        const updatedAt = now().toISOString();
        return {
          ...project,
          ok: true,
          results: operations.map((o, i): DataOperationResult => {
            if (o.op === "delete") {
              const deleted = rows[i] !== undefined && Number(remove.run(ownerId, playerId, entityId, o.key).changes) > 0;
              return { op: "delete", key: o.key, deleted };
            }
            const visibility = o.visibility ?? visibilityOf(rows[i]?.visibility);
            const entry: DataEntry = { key: o.key, value: o.value, version: stored[i] + 1, updatedAt, visibility };
            const { generation, writeId } = stamp(options, rows[i], ownerId, playerId, entityId, o.key);
            upsert.run(ownerId, playerId, entityId, o.key, o.value, entry.version, entry.updatedAt, visibility, generation, writeId);
            return { op: "set", entry };
          }),
        };
      });
    },

    async delete(ownerId, playerId, key, entityId = PLAYER_ENTITY, ifWriteId, fence, deletion) {
      if (fence === undefined) {
        const run = () => {
          const removed = ifWriteId === undefined ? remove.run(ownerId, playerId, entityId, key) : removeIfWrittenBy.run(ownerId, playerId, entityId, key, ifWriteId);
          return Number(removed.changes) > 0;
        };
        if (deletion === undefined) return run();
        return transaction(db, () => {
          owned(deletion);
          return run();
        });
      }
      return transaction(db, () => {
        owned(deletion);
        fenced(ownerId, fence);
        const row = selectCurrent.get(ownerId, playerId, entityId, key) as Current | undefined;
        if (!row) return false;
        if (fence.generation !== undefined && row.generation !== fence.generation) {
          // A newer generation's row means this delete is late; an older one's is not this account's to remove.
          if (isNewerGeneration(row.generation, fence.generation)) throw new FencedError();
          return false;
        }
        const removed = ifWriteId === undefined ? remove.run(ownerId, playerId, entityId, key) : removeIfWrittenBy.run(ownerId, playerId, entityId, key, ifWriteId);
        return Number(removed.changes) > 0;
      });
    },

    async setVisibility(ownerId, playerId, key, visibility, entityId = PLAYER_ENTITY, ifWriteId, deletion) {
      const only = ifWriteId ?? null;
      const run = () => Number(updateVisibility.run(visibility, ownerId, playerId, entityId, key, only, only).changes) > 0;
      if (deletion === undefined) return run();
      return transaction(db, () => {
        owned(deletion);
        return run();
      });
    },

    async deleteAll(ownerId, playerId, deletion) {
      transaction(db, () => {
        owned(deletion);
        removeAll.run(ownerId, playerId);
      });
    },

    async entities(ownerId, playerId) {
      return (selectEntities.all(ownerId, playerId) as { entity_id: string }[]).map((row) => row.entity_id);
    },
  };
}

export function createSqlitePolicyStore(db: DatabaseSync, now: () => Date = () => new Date()): PolicyStore {
  const select = db.prepare("SELECT policy FROM access_policies WHERE owner_id = ?");
  const upsert = db.prepare(
    `INSERT INTO access_policies (owner_id, policy, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (owner_id) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at`
  );
  const remove = db.prepare("DELETE FROM access_policies WHERE owner_id = ?");
  return {
    async get(ownerId) {
      return (select.get(ownerId) as { policy: string } | undefined)?.policy ?? null;
    },
    async set(ownerId, policy) {
      upsert.run(ownerId, policy, now().toISOString());
    },
    async delete(ownerId) {
      return Number(remove.run(ownerId).changes) > 0;
    },
  };
}

type PrivacyRow = {
  id: number | bigint;
  subject: string;
  action: string;
  actor: string;
  at: string;
  retained: string | null;
  finished_at: string | null;
  renewed_at: string | null;
};

function toPrivacyRecord(row: PrivacyRow): PrivacyRecord {
  return {
    id: String(row.id),
    subject: row.subject,
    action: row.action as PrivacyAction,
    actor: row.actor === "server" || row.actor === "support" || row.actor === "dashboard" ? row.actor : "player",
    at: row.at,
    retained: row.retained === null ? null : (JSON.parse(row.retained) as Record<string, number>),
    finishedAt: row.finished_at,
    renewedAt: row.renewed_at,
  };
}

/** Cursor ids are decimal integers; anything else is no cursor at all. */
function cursor(before: string | undefined): number | null {
  return before !== undefined && /^\d{1,18}$/.test(before) ? Number(before) : null;
}

export function createSqlitePrivacyLog(db: DatabaseSync): PrivacyLog {
  const insert = db.prepare(
    "INSERT INTO privacy_log (owner_id, subject, action, actor, at, retained) VALUES (?, ?, ?, ?, ?, ?) RETURNING id"
  );
  const columns = "id, subject, action, actor, at, retained, finished_at, renewed_at";
  const page = db.prepare(`SELECT ${columns} FROM privacy_log WHERE owner_id = ? AND id < ? ORDER BY id DESC LIMIT ?`);
  const pageBySubject = db.prepare(
    `SELECT ${columns} FROM privacy_log WHERE owner_id = ? AND subject = ? AND id < ? ORDER BY id DESC LIMIT ?`
  );
  const pageByAction = db.prepare(
    `SELECT ${columns} FROM privacy_log WHERE owner_id = ? AND action = ? AND id < ? ORDER BY id DESC LIMIT ?`
  );
  const pageBySubjectAndAction = db.prepare(
    `SELECT ${columns} FROM privacy_log WHERE owner_id = ? AND subject = ? AND action = ? AND id < ? ORDER BY id DESC LIMIT ?`
  );
  const removeExports = db.prepare(
    "DELETE FROM privacy_log WHERE owner_id = ? AND subject = ? AND action IN ('data_exported', 'data_viewed')"
  );
  const setFinished = db.prepare(
    "UPDATE privacy_log SET finished_at = ?, retained = COALESCE(?, retained) WHERE owner_id = ? AND id = ? AND action = 'account_deleted'"
  );
  // `at` and `renewed_at` are ISO 8601 in UTC, so text order is time order: last heard of at or after the bound.
  const setRenewed = db.prepare(
    `UPDATE privacy_log SET renewed_at = ? WHERE owner_id = ? AND id = ? AND action = 'account_deleted' AND finished_at IS NULL
       AND max(at, COALESCE(renewed_at, at)) >= ?
       AND id = (SELECT MAX(newest.id) FROM privacy_log AS newest
                  WHERE newest.owner_id = privacy_log.owner_id AND newest.subject = privacy_log.subject AND newest.action = 'account_deleted')`
  );
  // Last heard of before the bound: lapsed, as `setRenewed` refuses it.
  const setLapsedFinished = db.prepare(
    `UPDATE privacy_log SET finished_at = ? WHERE owner_id = ? AND id = ? AND action = 'account_deleted' AND finished_at IS NULL
       AND max(at, COALESCE(renewed_at, at)) < ?`
  );
  const finishOf = db.prepare(
    "SELECT finished_at FROM privacy_log WHERE owner_id = ? AND id = ? AND action = 'account_deleted'"
  );
  const runningDeletion = db.prepare(
    `SELECT 1 AS running FROM privacy_log WHERE owner_id = ? AND subject = ? AND action = 'account_deleted'
       AND id = (SELECT MAX(id) FROM privacy_log WHERE owner_id = ? AND subject = ? AND action = 'account_deleted')
       AND finished_at IS NULL AND max(at, COALESCE(renewed_at, at)) >= ?`
  );
  // `at` is ISO 8601 in UTC, so text order is time order. A subject's newest `account_deleted` record stays
  // whatever its age: its id is the generation every live row of the id's current account carries (`WriteFence`),
  // and removing it would make those rows another generation's (a sum starting over, versions read as 0).
  // In batches, as in the PostgreSQL store: one DELETE of the whole backlog would hold the database's one writer
  // (every request's write) until it is done.
  const removeOlder = db.prepare(
    `DELETE FROM privacy_log WHERE id IN (
       SELECT old.id FROM privacy_log AS old WHERE old.at < ? AND NOT (old.action = 'account_deleted' AND old.id = (
         SELECT MAX(newest.id) FROM privacy_log AS newest
         WHERE newest.owner_id = old.owner_id AND newest.subject = old.subject AND newest.action = 'account_deleted'
       ))
       LIMIT ?
     )`
  );
  return {
    async append(ownerId, record) {
      const retained = record.retained === null ? null : JSON.stringify(record.retained);
      const { id } = insert.get(ownerId, record.subject, record.action, record.actor, record.at, retained) as { id: number };
      return { ...record, id: String(id), finishedAt: null, renewedAt: null };
    },
    async finish(ownerId, id, at, retained) {
      const row = cursor(id);
      if (row !== null) setFinished.run(at, retained === undefined ? null : JSON.stringify(retained), ownerId, row);
    },
    async beginDeletion(ownerId, record, runningSince) {
      // One synchronous transaction: no other deletion of the subject is recorded between the look and the insert.
      return transaction(db, (): PrivacyRecord | null => {
        if (runningDeletion.get(ownerId, record.subject, ownerId, record.subject, runningSince)) return null;
        const retained = record.retained === null ? null : JSON.stringify(record.retained);
        const { id } = insert.get(ownerId, record.subject, "account_deleted", record.actor, record.at, retained) as { id: number };
        return { ...record, action: "account_deleted", id: String(id), finishedAt: null, renewedAt: null };
      });
    },
    async renew(ownerId, id, at, runningSince) {
      const row = cursor(id);
      return row !== null && Number(setRenewed.run(at, ownerId, row, runningSince).changes) > 0;
    },
    async closeLapsed(ownerId, id, at, runningSince) {
      const row = cursor(id);
      if (row === null) return false;
      // One synchronous transaction on the database's one writer: a renewal commits before it or finds it closed.
      return transaction(db, (): boolean => {
        if (Number(setLapsedFinished.run(at, ownerId, row, runningSince).changes) > 0) return true;
        const found = finishOf.get(ownerId, row) as { finished_at: string | null } | undefined;
        return found !== undefined && found.finished_at !== null;
      });
    },
    async list(ownerId, { subject, action, limit, before }) {
      const below = cursor(before) ?? Number.MAX_SAFE_INTEGER;
      const rows =
        subject === undefined
          ? action === undefined
            ? page.all(ownerId, below, limit)
            : pageByAction.all(ownerId, action, below, limit)
          : action === undefined
            ? pageBySubject.all(ownerId, subject, below, limit)
            : pageBySubjectAndAction.all(ownerId, subject, action, below, limit);
      return (rows as PrivacyRow[]).map(toPrivacyRecord);
    },
    async forgetExports(ownerId, subject) {
      return Number(removeExports.run(ownerId, subject).changes);
    },
    async prune(before) {
      let removed = 0;
      for (;;) {
        const count = Number(removeOlder.run(before, PRIVACY_PRUNE_BATCH).changes);
        removed += count;
        if (count < PRIVACY_PRUNE_BATCH) return removed;
        // Requests run between batches.
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
  };
}

type ConfigRow = {
  id: number | bigint;
  area: string;
  action: string;
  key: string | null;
  project_id: string;
  actor_kind: string;
  actor_label: string;
  at: string;
};

export function toConfigRecord(row: ConfigRow): ConfigRecord {
  return {
    id: String(row.id),
    area: row.area as ConfigArea,
    action: row.action as ConfigAction,
    key: row.key,
    projectId: row.project_id,
    actorKind: configActorKind(row.actor_kind),
    actorLabel: row.actor_label,
    at: row.at,
  };
}

/**
 * Adds a configuration record and keeps the owner's newest `keep`, inside whatever transaction is open: the
 * history's own `append`, or a stats write that creates stats (one step with the definitions and values).
 */
function sqliteConfigAppender(db: DatabaseSync): (ownerId: string, record: Omit<ConfigRecord, "id">, keep: number) => ConfigRecord {
  const insert = db.prepare(
    `INSERT INTO config_log (owner_id, area, action, key, project_id, actor_kind, actor_label, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  );
  // Everything at or below the record `keep` places back from the newest goes.
  const prune = db.prepare(
    `DELETE FROM config_log WHERE owner_id = ? AND id <= (
       SELECT id FROM config_log WHERE owner_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
     )`
  );
  return (ownerId, record, keep) => {
    const { id } = insert.get(
      ownerId,
      record.area,
      record.action,
      record.key,
      record.projectId,
      record.actorKind,
      record.actorLabel,
      record.at
    ) as { id: number };
    prune.run(ownerId, ownerId, keep);
    return { ...record, id: String(id) };
  };
}

export function createSqliteConfigLog(db: DatabaseSync): ConfigLog {
  const append = sqliteConfigAppender(db);
  const page = db.prepare(
    `SELECT id, area, action, key, project_id, actor_kind, actor_label, at FROM config_log
     WHERE owner_id IN (SELECT value FROM json_each(?)) AND id < ? ORDER BY id DESC LIMIT ?`
  );
  // substr, not LIKE: a prefix is text, and `_` or `%` in it must match only themselves.
  const owners = db.prepare(
    `SELECT DISTINCT owner_id FROM config_log WHERE substr(owner_id, 1, length(?1)) = ?1 ORDER BY owner_id LIMIT ?2`
  );
  return {
    async append(ownerId, record, keep) {
      return transaction(db, () => append(ownerId, record, keep));
    },
    async list(ownerIds, { limit, before }) {
      const below = cursor(before) ?? Number.MAX_SAFE_INTEGER;
      return (page.all(JSON.stringify(ownerIds), below, limit) as ConfigRow[]).map(toConfigRecord);
    },
    async ownersWithPrefix(prefix, limit) {
      return (owners.all(prefix, limit) as { owner_id: string }[]).map((row) => row.owner_id);
    },
  };
}

/** The configuration history in memory, with the synchronous append a memory stats store's one step uses. */
export interface MemoryConfigLog extends ConfigLog {
  /** Adds the records, all at once (no await): a memory stats store's write that creates stats. */
  appendNow(ownerId: string, records: Omit<ConfigRecord, "id">[], keep: number): ConfigRecord[];
}

/** The configuration history in memory: for tests, and for an app that was given no store. */
export function createMemoryConfigLog(): MemoryConfigLog {
  const rows: (ConfigRecord & { ownerId: string })[] = [];
  let next = 1;
  const log: MemoryConfigLog = {
    appendNow(ownerId, records, keep) {
      const stored = records.map((record) => ({ ...record, id: String(next++) }));
      rows.push(...stored.map((record) => ({ ...record, ownerId })));
      const mine = rows.filter((r) => r.ownerId === ownerId);
      for (const old of mine.slice(0, Math.max(0, mine.length - keep))) rows.splice(rows.indexOf(old), 1);
      return stored;
    },
    async append(ownerId, record, keep) {
      return log.appendNow(ownerId, [record], keep)[0];
    },
    async list(ownerIds, { limit, before }) {
      const below = cursor(before) ?? Number.MAX_SAFE_INTEGER;
      return rows
        .filter((r) => ownerIds.includes(r.ownerId) && Number(r.id) < below)
        .reverse()
        .slice(0, limit)
        .map(({ ownerId: _, ...record }) => record);
    },
    async ownersWithPrefix(prefix, limit) {
      const owners = new Set(rows.filter((r) => r.ownerId.startsWith(prefix)).map((r) => r.ownerId));
      // Code-unit order, as SQLite's and the Postgres query's ordering of these ASCII ids.
      return [...owners].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, limit);
    },
  };
  return log;
}

/** The privacy log in memory: for tests, and for an app that was given no store. */
export function createMemoryPrivacyLog(): PrivacyLog {
  const rows: (PrivacyRecord & { ownerId: string })[] = [];
  let next = 1;
  const newestDeletionOf = (ownerId: string, subject: string) =>
    rows.findLast((r) => r.ownerId === ownerId && r.subject === subject && r.action === "account_deleted");
  const lastHeard = (r: PrivacyRecord) => Math.max(Date.parse(r.at), r.renewedAt === null ? 0 : Date.parse(r.renewedAt));
  return {
    async append(ownerId, record) {
      const stored: PrivacyRecord = { ...record, id: String(next++), finishedAt: null, renewedAt: null };
      rows.push({ ...stored, ownerId });
      return stored;
    },
    async finish(ownerId, id, at, retained) {
      for (const r of rows) {
        if (r.ownerId !== ownerId || r.id !== id || r.action !== "account_deleted") continue;
        r.finishedAt = at;
        if (retained !== undefined) r.retained = { ...retained };
      }
    },
    async beginDeletion(ownerId, record, runningSince) {
      // No await between the look and the push: one step.
      const newest = newestDeletionOf(ownerId, record.subject);
      if (newest && newest.finishedAt === null && lastHeard(newest) >= Date.parse(runningSince)) return null;
      const stored: PrivacyRecord = { ...record, action: "account_deleted", id: String(next++), finishedAt: null, renewedAt: null };
      rows.push({ ...stored, ownerId });
      return stored;
    },
    async renew(ownerId, id, at, runningSince) {
      const r = rows.find((r) => r.ownerId === ownerId && r.id === id && r.action === "account_deleted" && r.finishedAt === null);
      if (!r || newestDeletionOf(ownerId, r.subject) !== r || lastHeard(r) < Date.parse(runningSince)) return false;
      r.renewedAt = at;
      return true;
    },
    async closeLapsed(ownerId, id, at, runningSince) {
      // No await between the look and the change: one step.
      const r = rows.find((r) => r.ownerId === ownerId && r.id === id && r.action === "account_deleted");
      if (!r) return false;
      if (r.finishedAt !== null) return true;
      if (lastHeard(r) >= Date.parse(runningSince)) return false;
      r.finishedAt = at;
      return true;
    },
    async list(ownerId, { subject, action, limit, before }) {
      const below = cursor(before) ?? Number.MAX_SAFE_INTEGER;
      return rows
        .filter(
          (r) =>
            r.ownerId === ownerId &&
            (subject === undefined || r.subject === subject) &&
            (action === undefined || r.action === action) &&
            Number(r.id) < below
        )
        .reverse()
        .slice(0, limit)
        .map(({ ownerId: _, ...record }) => record);
    },
    async forgetExports(ownerId, subject) {
      let removed = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (r.ownerId === ownerId && r.subject === subject && r.action !== "account_deleted") {
          rows.splice(i, 1);
          removed++;
        }
      }
      return removed;
    },
    async prune(before) {
      const cutoff = Date.parse(before);
      // Rows are in id order, so the last deletion seen per owner and subject is its newest: the generation.
      const generations = new Map<string, PrivacyRecord>();
      for (const r of rows) if (r.action === "account_deleted") generations.set(`${r.ownerId}\n${r.subject}`, r);
      const kept = new Set(generations.values());
      let removed = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (Date.parse(rows[i].at) < cutoff && !kept.has(rows[i])) {
          rows.splice(i, 1);
          removed++;
        }
      }
      return removed;
    },
  };
}

/** Policies in memory: for tests, and for an app that was given no store. */
export function createMemoryPolicyStore(): PolicyStore {
  const policies = new Map<string, string>();
  return {
    get: async (ownerId) => policies.get(ownerId) ?? null,
    set: async (ownerId, policy) => void policies.set(ownerId, policy),
    delete: async (ownerId) => policies.delete(ownerId),
  };
}

type FileRow = { name: string; size: number; content_type: string; etag: string; updated_at: string; visibility: string };

function toFileEntry(row: FileRow): FileEntry {
  return {
    name: row.name,
    size: row.size,
    contentType: row.content_type,
    etag: row.etag,
    updatedAt: row.updated_at,
    visibility: visibilityOf(row.visibility),
  };
}

export function createSqlitePlayerFileIndex(db: DatabaseSync): PlayerFileIndex {
  const fenced = fenceChecker(db);
  const registered = registryChecker(db);
  const owned = deletionChecker(db);
  const columns = "name, size, content_type, etag, updated_at, visibility";
  const selectOne = db.prepare(
    `SELECT ${columns} FROM player_files WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND name = ?`
  );
  const selectAll = db.prepare(
    `SELECT ${columns} FROM player_files WHERE owner_id = ? AND player_id = ? AND entity_id = ? ORDER BY name`
  );
  const selectRoot = db.prepare("SELECT entity_id, name FROM player_files WHERE owner_id = ? AND player_id = ?");
  const selectCurrent = db.prepare(
    `SELECT ${columns}, generation, write_id FROM player_files WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND name = ?`
  );
  const totals = db.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM player_files WHERE owner_id = ? AND player_id = ? AND entity_id = ?"
  );
  const totalsOfGeneration = db.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM player_files
     WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND generation = ?`
  );
  const projectBytes = db.prepare("SELECT bytes FROM project_file_bytes WHERE project = ?");
  const upsert = db.prepare(
    `INSERT INTO player_files (owner_id, player_id, entity_id, name, size, content_type, etag, updated_at, visibility, generation, write_id, object_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id, entity_id, name) DO UPDATE
       SET size = excluded.size, content_type = excluded.content_type, etag = excluded.etag, updated_at = excluded.updated_at,
         visibility = excluded.visibility, generation = excluded.generation, write_id = excluded.write_id, object_id = excluded.object_id`
  );
  const selectLocated = db.prepare(
    `SELECT ${columns}, object_id FROM player_files WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND name = ?`
  );
  // The pending row of an upload's object is its reservation: claimed (removed) by the entry that points at it, while
  // it is still one. Once taken for removal (`due_at` NULL) or held as a cancellation (`held_until`) it can no longer be
  // claimed.
  const claimObject = db.prepare(
    "DELETE FROM file_objects_pending WHERE owner_id = ? AND player_id = ? AND object_id = ? AND due_at IS NOT NULL AND held_until IS NULL"
  );
  // A held cancellation keeps its due time when its upload gives up: it is still held until then.
  const queue = db.prepare(
    `INSERT INTO file_objects_pending (owner_id, player_id, entity_id, name, object_id, due_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id, object_id) WHERE object_id <> '' DO UPDATE
       SET due_at = CASE WHEN held_until IS NULL THEN excluded.due_at ELSE file_objects_pending.due_at END`
  );
  // Listing takes what it lists: each row becomes due now, so no upload claims an object whose bytes go next. A
  // deletion's take (no `:at`) holds a reservation it cancels until the reservation's own due time (`held_until`): the
  // upload may still complete its write until then, so the row stays, and the sweep removes the bytes again once it has
  // passed. A held row keeps that time as its `due_at` too, as PostgreSQL's does (where a build from before held
  // cancellations reads `due_at` alone). The SET reads the row as it was.
  const takePending = db.prepare(
    `UPDATE file_objects_pending
        SET held_until = CASE WHEN :at IS NULL AND due_at IS NOT NULL THEN due_at ELSE NULL END,
            due_at = CASE WHEN :at IS NULL AND due_at IS NOT NULL THEN due_at ELSE NULL END
      WHERE id IN (
       SELECT id FROM file_objects_pending
       WHERE (:owner IS NULL OR (owner_id = :owner AND player_id = :player))
         AND (:at IS NULL OR ((due_at IS NULL OR due_at <= :at) AND (held_until IS NULL OR held_until <= :at)))
         AND (:at IS NOT NULL OR held_until IS NULL)
       ORDER BY id LIMIT :limit
     ) RETURNING id, owner_id, player_id, entity_id, name, object_id`
  );
  // A held cancellation stays until the sweep takes it again after `held_until` (which clears it).
  const removePending = db.prepare("DELETE FROM file_objects_pending WHERE id = ? AND held_until IS NULL");
  // A held cancellation, or a removal under way (taken or queued for now, `due_at` NULL, not yet forgotten): as now.
  const selectHeldUntil = db.prepare(
    `SELECT MAX(COALESCE(held_until, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))) AS until FROM file_objects_pending
      WHERE owner_id = ? AND player_id = ? AND (held_until IS NOT NULL OR due_at IS NULL)`
  );
  type PendingRow = { id: number | bigint; owner_id: string; player_id: string; entity_id: string; name: string; object_id: string };
  const pendingOf = (row: PendingRow): PendingObject => ({
    id: String(row.id),
    ownerId: row.owner_id,
    playerId: row.player_id,
    entityId: row.entity_id,
    name: row.name,
    objectId: row.object_id,
  });
  const remove = db.prepare("DELETE FROM player_files WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND name = ?");
  const removeIfWrittenBy = db.prepare(
    "DELETE FROM player_files WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND name = ? AND write_id = ?"
  );
  const updateVisibility = db.prepare(
    "UPDATE player_files SET visibility = ? WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND name = ? AND (? IS NULL OR write_id = ?)"
  );
  const removeAll = db.prepare("DELETE FROM player_files WHERE owner_id = ? AND player_id = ?");
  const selectEntities = db.prepare("SELECT DISTINCT entity_id FROM player_files WHERE owner_id = ? AND player_id = ? ORDER BY entity_id");

  return {
    async get(ownerId, playerId, name, entityId = PLAYER_ENTITY) {
      const row = selectOne.get(ownerId, playerId, entityId, name) as FileRow | undefined;
      return row ? toFileEntry(row) : null;
    },

    async list(ownerId, playerId, entityId = PLAYER_ENTITY) {
      return (selectAll.all(ownerId, playerId, entityId) as FileRow[]).map(toFileEntry);
    },

    async locate(ownerId, playerId, name, entityId = PLAYER_ENTITY) {
      const row = selectLocated.get(ownerId, playerId, entityId, name) as (FileRow & { object_id: string }) | undefined;
      return row ? { ...toFileEntry(row), objectId: row.object_id } : null;
    },

    async queueObject(ownerId, playerId, object, dueAt, fence) {
      transaction(db, () => {
        if (fence) fenced(ownerId, fence);
        queue.run(ownerId, playerId, object.entityId, object.name, object.objectId, dueAt);
      });
    },

    async pendingObjects(options) {
      const player = options.ownerId !== undefined && options.playerId !== undefined;
      const take = () =>
        takePending.all({
          owner: player ? options.ownerId! : null,
          player: player ? options.playerId! : null,
          at: options.at ?? null,
          limit: options.limit,
        });
      const rows =
        options.deletion === undefined || !player
          ? take()
          : transaction(db, () => {
              owned(options.deletion);
              return take();
            });
      // RETURNING gives no order: oldest first, as promised.
      return (rows as PendingRow[]).map(pendingOf).sort((a, b) => Number(a.id) - Number(b.id));
    },

    async objectsRemoved(ids) {
      transaction(db, () => {
        for (const id of ids) removePending.run(Number(id));
      });
    },

    async heldUntil(ownerId, playerId) {
      return (selectHeldUntil.get(ownerId, playerId) as { until: string | null } | undefined)?.until ?? null;
    },

    async put(ownerId, playerId, entry, limits, entityId = PLAYER_ENTITY): Promise<FileWriteResult> {
      return transaction(db, (): FileWriteResult => {
        fenced(ownerId, entry);
        registered(ownerId, playerId, entityId, entry);
        const stored = selectCurrent.get(ownerId, playerId, entityId, entry.name) as (FileRow & { generation: string; write_id: string }) | undefined;
        // Another generation's entry is no previous one (`WriteFence`): it is replaced, and counts toward no limit.
        const row = stored && (entry.generation === undefined || stored.generation === entry.generation) ? stored : undefined;
        const previous = row ? toFileEntry(row) : null;
        if (limits) {
          const { n, bytes } = (
            entry.generation === undefined
              ? totals.get(ownerId, playerId, entityId)
              : totalsOfGeneration.get(ownerId, playerId, entityId, entry.generation)
          ) as { n: number; bytes: number };
          if (!previous && n >= limits.maxFiles) return { ok: false, reason: "file_limit" };
          if (bytes - (previous?.size ?? 0) + entry.size > limits.maxTotalBytes) {
            return { ok: false, reason: "byte_limit" };
          }
          if (limits.maxProjectBytes !== undefined) {
            const project = projectBytes.get(fileProjectOf(ownerId)) as { bytes: number } | undefined;
            // The row this write replaces leaves the total, whatever generation it was: the trigger takes it out.
            if ((project?.bytes ?? 0) - (stored?.size ?? 0) + entry.size > limits.maxProjectBytes) {
              return { ok: false, reason: "project_byte_limit" };
            }
          }
        }
        const visibility = entry.visibility ?? previous?.visibility ?? "owner";
        const generation = entry.generation ?? stored?.generation ?? "";
        const writeId = entry.writeId ?? (entry.generation === undefined ? stored?.write_id : undefined) ?? "";
        // Last, so a refusal above leaves the reservation as it was. The bytes are under the reserved object: no
        // reservation left means a sweep may have removed them, and the entry would point at nothing.
        const objectId = entry.objectId ?? "";
        if (objectId !== "" && Number(claimObject.run(ownerId, playerId, objectId).changes) === 0) return { ok: false, reason: "upload_expired" };
        // The object replaced, if any, is queued by the update's trigger.
        upsert.run(ownerId, playerId, entityId, entry.name, entry.size, entry.contentType, entry.etag, entry.updatedAt, visibility, generation, writeId, objectId);
        return { ok: true, previous };
      });
    },

    async delete(ownerId, playerId, name, entityId = PLAYER_ENTITY, ifWriteId, fence, deletion) {
      const run = () =>
        Number(
          (ifWriteId === undefined ? remove.run(ownerId, playerId, entityId, name) : removeIfWrittenBy.run(ownerId, playerId, entityId, name, ifWriteId))
            .changes
        ) > 0;
      if (fence === undefined && deletion === undefined) return run();
      if (fence === undefined) {
        return transaction(db, () => {
          owned(deletion);
          return run();
        });
      }
      return transaction(db, () => {
        owned(deletion);
        fenced(ownerId, fence);
        const row = selectCurrent.get(ownerId, playerId, entityId, name) as { generation: string } | undefined;
        if (!row) return false;
        if (fence.generation !== undefined && row.generation !== fence.generation) {
          // A newer generation's entry means this delete is late; an older one's is not this account's to remove.
          if (isNewerGeneration(row.generation, fence.generation)) throw new FencedError();
          return false;
        }
        return run();
      });
    },

    async setVisibility(ownerId, playerId, name, visibility, entityId = PLAYER_ENTITY, ifWriteId, deletion) {
      const only = ifWriteId ?? null;
      const run = () => Number(updateVisibility.run(visibility, ownerId, playerId, entityId, name, only, only).changes) > 0;
      if (deletion === undefined) return run();
      return transaction(db, () => {
        owned(deletion);
        return run();
      });
    },

    async deleteAll(ownerId, playerId, deletion) {
      return transaction(db, () => {
        owned(deletion);
        const paths = (selectRoot.all(ownerId, playerId) as { entity_id: string; name: string }[]).map((row) =>
          filePath(row.entity_id, row.name)
        );
        removeAll.run(ownerId, playerId);
        return paths;
      });
    },

    async entities(ownerId, playerId) {
      return (selectEntities.all(ownerId, playerId) as { entity_id: string }[]).map((row) => row.entity_id);
    },
  };
}

export function createSqliteBanStore(db: DatabaseSync): BanStore {
  const upsert = db.prepare(
    "INSERT INTO player_bans (owner_id, subject, expires_at) VALUES (?, ?, ?) ON CONFLICT (owner_id, subject) DO UPDATE SET expires_at = excluded.expires_at"
  );
  // The later end of the two; max() with a NULL (never ends) is NULL. A ban that ran out is always the earlier one.
  const lengthen = db.prepare(
    "INSERT INTO player_bans (owner_id, subject, expires_at) VALUES (?, ?, ?) ON CONFLICT (owner_id, subject) DO UPDATE SET expires_at = max(player_bans.expires_at, excluded.expires_at)"
  );
  const select = db.prepare("SELECT expires_at FROM player_bans WHERE owner_id = ? AND subject = ?");
  // The owner's bans that ran out, a bounded number per write (WITHOUT ROWID: by key). Never on a read.
  const sweep = db.prepare(
    `DELETE FROM player_bans WHERE owner_id = ? AND subject IN (
       SELECT subject FROM player_bans WHERE owner_id = ? AND expires_at IS NOT NULL AND expires_at <= ? LIMIT 100
     )`
  );
  const remove = db.prepare("DELETE FROM player_bans WHERE owner_id = ? AND subject = ? RETURNING expires_at");
  const inForce = (expiresAt: string | null, now: string) => expiresAt === null || expiresAt > now;
  return {
    async set(ownerId, subject, expiresAt, now) {
      transaction(db, () => {
        sweep.run(ownerId, ownerId, now);
        upsert.run(ownerId, subject, expiresAt);
      });
    },
    async extend(ownerId, subject, expiresAt, now) {
      transaction(db, () => {
        sweep.run(ownerId, ownerId, now);
        lengthen.run(ownerId, subject, expiresAt);
      });
    },
    async get(ownerId, subject, now) {
      const row = select.get(ownerId, subject) as { expires_at: string | null } | undefined;
      if (!row || !inForce(row.expires_at, now)) return null;
      return { expiresAt: row.expires_at };
    },
    async lift(ownerId, subject, now) {
      return transaction(db, () => {
        const row = remove.get(ownerId, subject) as { expires_at: string | null } | undefined;
        sweep.run(ownerId, ownerId, now);
        return row !== undefined && inForce(row.expires_at, now);
      });
    },
  };
}

/** Each project's file downloads per UTC month in SQLite (`FileDownloadStore`): one upsert per project, in one step. */
export function createSqliteFileDownloadStore(db: DatabaseSync): FileDownloadStore {
  const add = db.prepare(
    `INSERT INTO file_download_bytes (owner_id, month, bytes) VALUES (?, ?, ?)
     ON CONFLICT (owner_id, month) DO UPDATE SET bytes = file_download_bytes.bytes + excluded.bytes`
  );
  const select = db.prepare("SELECT bytes FROM file_download_bytes WHERE owner_id = ? AND month = ?");
  return {
    async add(entries) {
      transaction(db, () => {
        for (const entry of entries) add.run(fileDownloadOwner(entry.projectId), entry.month, entry.bytes);
      });
    },
    async total(projectId, month) {
      const row = select.get(fileDownloadOwner(projectId), month) as { bytes: number } | undefined;
      return Number(row?.bytes ?? 0);
    },
  };
}

/** Bans in memory: for tests, and for an app that was given no store. */
export function createMemoryBanStore(): BanStore {
  const bans = new Map<string, string | null>();
  const keyOf = (ownerId: string, subject: string) => `${ownerId}\n${subject}`;
  const inForce = (expiresAt: string | null, now: string) => expiresAt === null || expiresAt > now;
  // The owner's bans that ran out, swept by a write like the stores' (never by a read).
  const sweep = (ownerId: string, now: string) => {
    for (const [key, expiresAt] of bans) {
      if (key.startsWith(`${ownerId}\n`) && !inForce(expiresAt, now)) bans.delete(key);
    }
  };
  return {
    async set(ownerId, subject, expiresAt, now) {
      sweep(ownerId, now);
      bans.set(keyOf(ownerId, subject), expiresAt);
    },
    async extend(ownerId, subject, expiresAt, now) {
      sweep(ownerId, now);
      const key = keyOf(ownerId, subject);
      const current = bans.get(key);
      if (current === null || (current !== undefined && expiresAt !== null && current >= expiresAt)) return;
      bans.set(key, expiresAt);
    },
    async get(ownerId, subject, now) {
      const key = keyOf(ownerId, subject);
      if (!bans.has(key)) return null;
      const expiresAt = bans.get(key) ?? null;
      return inForce(expiresAt, now) ? { expiresAt } : null;
    },
    async lift(ownerId, subject, now) {
      const key = keyOf(ownerId, subject);
      const expiresAt = bans.has(key) ? (bans.get(key) ?? null) : undefined;
      bans.delete(key);
      sweep(ownerId, now);
      return expiresAt !== undefined && inForce(expiresAt, now);
    },
  };
}

export function createSqliteTicketStore(db: DatabaseSync): TicketStore {
  const removeExpired = db.prepare("DELETE FROM server_tickets WHERE owner_id = ? AND player_id = ? AND expires_at <= ?");
  const count = db.prepare("SELECT COUNT(*) AS n FROM server_tickets WHERE owner_id = ? AND player_id = ?");
  const insert = db.prepare("INSERT INTO server_tickets (owner_id, player_id, hash, expires_at) VALUES (?, ?, ?, ?)");
  // Taking a ticket is one statement: of two redeems at once, exactly one deletes the row.
  const take = db.prepare("DELETE FROM server_tickets WHERE owner_id = ? AND player_id = ? AND hash = ? AND expires_at > ?");
  const removeAll = db.prepare("DELETE FROM server_tickets WHERE owner_id = ? AND player_id = ?");
  const fenced = fenceChecker(db);
  const owned = deletionChecker(db);
  return {
    async issue(ownerId, playerId, hash, options) {
      const { expiresAt, now, max } = options;
      return transaction(db, () => {
        fenced(ownerId, options);
        removeExpired.run(ownerId, playerId, now);
        if ((count.get(ownerId, playerId) as { n: number }).n >= max) return false;
        insert.run(ownerId, playerId, hash, expiresAt);
        return true;
      });
    },
    async redeem(ownerId, playerId, hash, now) {
      return Number(take.run(ownerId, playerId, hash, now).changes) === 1;
    },
    async deleteAll(ownerId, playerId, deletion) {
      transaction(db, () => {
        owned(deletion);
        removeAll.run(ownerId, playerId);
      });
    },
  };
}

/** Tickets in memory: for tests, and for an app that was given no store. */
export function createMemoryTicketStore(): TicketStore {
  const tickets = new Map<string, { ownerId: string; playerId: string; expiresAt: string }>();
  const live = (ownerId: string, playerId: string, now: string) =>
    [...tickets.entries()].filter(([, t]) => t.ownerId === ownerId && t.playerId === playerId && t.expiresAt > now);
  return {
    async issue(ownerId, playerId, hash, { expiresAt, now, max }) {
      for (const [key, t] of tickets) if (t.ownerId === ownerId && t.playerId === playerId && t.expiresAt <= now) tickets.delete(key);
      if (live(ownerId, playerId, now).length >= max) return false;
      tickets.set(`${ownerId}
${hash}`, { ownerId, playerId, expiresAt });
      return true;
    },
    async redeem(ownerId, playerId, hash, now) {
      const key = `${ownerId}
${hash}`;
      const ticket = tickets.get(key);
      if (!ticket || ticket.playerId !== playerId || ticket.expiresAt <= now) return false;
      tickets.delete(key);
      return true;
    },
    async deleteAll(ownerId, playerId) {
      for (const [key, t] of tickets) if (t.ownerId === ownerId && t.playerId === playerId) tickets.delete(key);
    },
  };
}

/** Hosted functions' logs in SQLite: an append is fenced, inserted and trimmed in one transaction. */
export function createSqliteFunctionLogStore(db: DatabaseSync): FunctionLogStore {
  const owned = deletionChecker(db);
  const insert = db.prepare(
    `INSERT INTO function_logs (owner_id, player_id, call_id, function, at, outcome, lines, generation, write_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id, call_id) DO NOTHING`
  );
  const trim = db.prepare(
    `DELETE FROM function_logs WHERE owner_id = ? AND player_id = ? AND call_id NOT IN (
       SELECT call_id FROM function_logs WHERE owner_id = ? AND player_id = ? ORDER BY at DESC, call_id DESC LIMIT ?)`
  );
  // The owner's entries past its newest `maxPerOwner`, every subject's.
  const trimOwner = db.prepare(
    `DELETE FROM function_logs WHERE rowid IN (
       SELECT rowid FROM function_logs WHERE owner_id = ? ORDER BY at DESC, call_id DESC LIMIT -1 OFFSET ?)`
  );
  const list = db.prepare(
    "SELECT call_id, function, at, outcome, lines FROM function_logs WHERE owner_id = ? AND player_id = ? ORDER BY at DESC, call_id DESC LIMIT ?"
  );
  const recent = db.prepare(
    "SELECT player_id, call_id, function, at, outcome, lines FROM function_logs WHERE owner_id = ? ORDER BY at DESC, call_id DESC LIMIT ?"
  );
  const removeAll = db.prepare("DELETE FROM function_logs WHERE owner_id = ? AND player_id = ?");
  const removeWritten = db.prepare("DELETE FROM function_logs WHERE owner_id = ? AND player_id = ? AND write_id = ?");
  const pruneBatch = db.prepare(`DELETE FROM function_logs WHERE rowid IN (SELECT rowid FROM function_logs WHERE at < ? LIMIT ${PRIVACY_PRUNE_BATCH})`);
  const fenced = fenceChecker(db);
  return {
    async append(ownerId, playerId, entry, options) {
      transaction(db, () => {
        fenced(ownerId, options);
        insert.run(ownerId, playerId, entry.callId, entry.function, entry.at, entry.outcome, JSON.stringify(entry.lines), options.generation ?? null, options.writeId ?? null);
        trim.run(ownerId, playerId, ownerId, playerId, options.max);
        trimOwner.run(ownerId, options.maxPerOwner ?? MAX_LOGS_PER_OWNER);
      });
    },
    async list(ownerId, playerId, limit) {
      return (list.all(ownerId, playerId, limit) as { call_id: string; function: string; at: string; outcome: string; lines: string }[]).map(functionLogOf);
    },
    async recent(ownerId, limit) {
      type Row = { player_id: string; call_id: string; function: string; at: string; outcome: string; lines: string };
      return (recent.all(ownerId, limit) as Row[]).map((row) => ({ ...functionLogOf(row), playerId: row.player_id }));
    },
    async deleteAll(ownerId, playerId, deletion) {
      transaction(db, () => {
        owned(deletion);
        removeAll.run(ownerId, playerId);
      });
    },
    async deleteWrittenBy(ownerId, playerId, writeId) {
      removeWritten.run(ownerId, playerId, writeId);
    },
    async prune(before) {
      let removed = 0;
      for (;;) {
        const changes = Number(pruneBatch.run(before).changes);
        removed += changes;
        if (changes < PRIVACY_PRUNE_BATCH) return removed;
      }
    },
  };
}

/** Hosted functions' logs in memory: for tests, and for an app that was given no store. */
export function createMemoryFunctionLogStore(): FunctionLogStore {
  type Row = FunctionLogEntry & { ownerId: string; playerId: string; writeId?: string };
  let rows: Row[] = [];
  const newestFirst = (a: Row, b: Row) => (a.at !== b.at ? (a.at < b.at ? 1 : -1) : a.callId < b.callId ? 1 : a.callId > b.callId ? -1 : 0);
  const entryOf = ({ callId, function: fn, at, outcome, lines }: Row): FunctionLogEntry => ({ callId, function: fn, at, outcome, lines: [...lines] });
  const mine = (ownerId: string, playerId: string) => rows.filter((r) => r.ownerId === ownerId && r.playerId === playerId).sort(newestFirst);
  return {
    async append(ownerId, playerId, entry, { max, maxPerOwner, writeId }) {
      if (!rows.some((r) => r.ownerId === ownerId && r.playerId === playerId && r.callId === entry.callId)) {
        rows.push({ ...entry, lines: [...entry.lines], ownerId, playerId, ...(writeId ? { writeId } : {}) });
      }
      const keep = new Set(mine(ownerId, playerId).slice(0, max));
      rows = rows.filter((r) => r.ownerId !== ownerId || r.playerId !== playerId || keep.has(r));
      const owners = new Set(rows.filter((r) => r.ownerId === ownerId).sort(newestFirst).slice(0, maxPerOwner ?? MAX_LOGS_PER_OWNER));
      rows = rows.filter((r) => r.ownerId !== ownerId || owners.has(r));
    },
    async list(ownerId, playerId, limit) {
      return mine(ownerId, playerId).slice(0, limit).map(entryOf);
    },
    async recent(ownerId, limit) {
      return rows
        .filter((r) => r.ownerId === ownerId)
        .sort(newestFirst)
        .slice(0, limit)
        .map((r) => ({ ...entryOf(r), playerId: r.playerId }));
    },
    async deleteAll(ownerId, playerId) {
      rows = rows.filter((r) => r.ownerId !== ownerId || r.playerId !== playerId);
    },
    async deleteWrittenBy(ownerId, playerId, writeId) {
      rows = rows.filter((r) => r.ownerId !== ownerId || r.playerId !== playerId || r.writeId !== writeId);
    },
    async prune(before) {
      const count = rows.length;
      rows = rows.filter((r) => r.at >= before);
      return count - rows.length;
    },
  };
}

type FriendDbRow = { other_id: string; state: string; since: string; following_since: string | null };

const toFriendRow = (row: FriendDbRow | undefined): FriendRow | null => {
  const state = row ? friendStateOf(row.state) : null;
  return row && state ? { state, since: row.since, followingSince: row.following_since } : null;
};

/** Who ends offers, when, and as which write (`sqliteEndOffers`). */
type EndOffers = { at: string; generation?: string; writeId?: string };

/**
 * Cancels `from`'s open or waiting, not expired, offers to `to` at `at` (of `generation` only, when given), as
 * `from`'s own cancel would: a block or an unfriend by `from` then reads to `to` exactly as a cancel
 * (`FriendStore`). Inside the caller's transaction.
 */
function sqliteEndOffers(db: DatabaseSync): (ownerId: string, from: string, to: string, options: EndOffers) => void {
  const cancel = db.prepare(
    `UPDATE player_trades SET state = 'cancelled', settled_at = $at, write_id = COALESCE($writeId, write_id)
     WHERE owner_id = $owner AND from_id = $from AND to_id = $to AND state IN ('open', 'pending_approval') AND expires_at > $at
       AND ($generation IS NULL OR generation = $generation)`
  );
  return (ownerId, from, to, { at, generation, writeId }) =>
    void cancel.run({ owner: ownerId, from, to, at, generation: generation ?? null, writeId: writeId || null });
}

/**
 * The blocker's kept block of `subject` becomes a block row of `blocked` again, and ends the rest between the two as
 * a block does (the blocker's offers to them are cancelled at `at`); no write id, so no late request removes it.
 * Inside the caller's transaction: a friend write's, or a trade's (an offer, or an accept, is the id's new account
 * dealing with the blocker too).
 */
function sqliteBringBack(db: DatabaseSync): (ownerId: string, blocker: string, blocked: string, subject: string, at: string) => void {
  const endOffers = sqliteEndOffers(db);
  const selectKept = db.prepare("SELECT since FROM player_blocks_kept WHERE owner_id = ? AND player_id = ? AND subject = ?");
  const removeKept = db.prepare("DELETE FROM player_blocks_kept WHERE owner_id = ? AND player_id = ? AND subject = ?");
  const block = db.prepare(
    `INSERT INTO player_friends (owner_id, player_id, other_id, state, since, write_id, following_since) VALUES (?, ?, ?, 'blocked', ?, '', NULL)
     ON CONFLICT (owner_id, player_id, other_id) DO UPDATE SET state = 'blocked', since = excluded.since, write_id = '', following_since = NULL`
  );
  const removeAllButBlock = db.prepare("DELETE FROM player_friends WHERE owner_id = ? AND player_id = ? AND other_id = ? AND state <> 'blocked'");
  return (ownerId, blocker, blocked, subject, at) => {
    const kept = selectKept.get(ownerId, blocker, subject) as { since: string } | undefined;
    if (!kept) return;
    removeKept.run(ownerId, blocker, subject);
    block.run(ownerId, blocker, blocked, kept.since);
    removeAllButBlock.run(ownerId, blocked, blocker);
    endOffers(ownerId, blocker, blocked, { at });
  };
}

/**
 * Friends in SQLite. A change reads both sides and the counts, decides (`planFriendWrite`) and writes in one
 * transaction; SQLite runs one write at a time, so two changes never both pass a count or race each other.
 */
export function createSqliteFriendStore(db: DatabaseSync): FriendStore {
  const fenced = fenceChecker(db);
  const owned = deletionChecker(db);
  const columns = "other_id, state, since, following_since";
  const selectAll = db.prepare(`SELECT ${columns} FROM player_friends WHERE owner_id = ? AND player_id = ? ORDER BY other_id`);
  const selectOne = db.prepare(`SELECT ${columns} FROM player_friends WHERE owner_id = ? AND player_id = ? AND other_id = ?`);
  const countFriends = db.prepare(
    "SELECT COUNT(*) AS n FROM player_friends WHERE owner_id = ? AND player_id = ? AND state IN ('friends', 'outgoing')"
  );
  const countIncoming = db.prepare("SELECT COUNT(*) AS n FROM player_friends WHERE owner_id = ? AND player_id = ? AND state = 'incoming'");
  // Follows, those kept under a waiting request included.
  const countFollowing = db.prepare(
    "SELECT COUNT(*) AS n FROM player_friends WHERE owner_id = ? AND player_id = ? AND (state = 'following' OR following_since IS NOT NULL)"
  );
  // Blocks, kept blocks included: both are the blocker's, under one limit.
  const countBlocked = db.prepare(
    `SELECT (SELECT COUNT(*) FROM player_friends WHERE owner_id = ? AND player_id = ? AND state = 'blocked')
          + (SELECT COUNT(*) FROM player_blocks_kept WHERE owner_id = ? AND player_id = ?) AS n`
  );
  const upsert = db.prepare(
    `INSERT INTO player_friends (owner_id, player_id, other_id, state, since, write_id, following_since) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id, other_id) DO UPDATE SET
       state = excluded.state, since = excluded.since, write_id = excluded.write_id, following_since = excluded.following_since`
  );
  const removeOne = db.prepare("DELETE FROM player_friends WHERE owner_id = ? AND player_id = ? AND other_id = ?");
  // Everything of one side about the other but a block (a kept block brought back ends the rest, as a block does).
  const removeAllButBlock = db.prepare("DELETE FROM player_friends WHERE owner_id = ? AND player_id = ? AND other_id = ? AND state <> 'blocked'");
  const removeRelationship = db.prepare(
    "DELETE FROM player_friends WHERE owner_id = ? AND player_id = ? AND other_id = ? AND state IN ('friends', 'outgoing', 'incoming')"
  );
  // A waiting request that took the place of a follow becomes that follow again; it is this change's row now.
  const restoreFollow = db.prepare(
    `UPDATE player_friends SET state = 'following', since = following_since, following_since = NULL, write_id = ?
     WHERE owner_id = ? AND player_id = ? AND other_id = ? AND state IN ('outgoing', 'incoming') AND following_since IS NOT NULL`
  );
  // Unfollowing under a waiting request: the request stays, without the follow.
  const dropKeptFollow = db.prepare(
    `UPDATE player_friends SET following_since = NULL
     WHERE owner_id = ? AND player_id = ? AND other_id = ? AND state IN ('outgoing', 'incoming') AND following_since IS NOT NULL`
  );
  // One row of one side in one state: the player's follow or block (player, other), or the other's follow (other, player).
  const removeState = db.prepare("DELETE FROM player_friends WHERE owner_id = ? AND player_id = ? AND other_id = ? AND state = ?");
  const removeOwn = db.prepare("DELETE FROM player_friends WHERE owner_id = ? AND player_id = ?");
  const removeAbout = db.prepare("DELETE FROM player_friends WHERE owner_id = ? AND other_id = ?");
  const removeWrittenBy = db.prepare("DELETE FROM player_friends WHERE owner_id = ? AND write_id = ? AND (player_id = ? OR other_id = ?)");
  const removeOwnWrittenBy = db.prepare("DELETE FROM player_friends WHERE owner_id = ? AND write_id = ? AND player_id = ?");
  // Followers: rows of others about the player, minus those the player blocked (a block lives on the player's side).
  const selectFollowers = db.prepare(
    `SELECT f.player_id, f.since FROM player_friends f
     WHERE f.owner_id = ? AND f.other_id = ? AND f.state = 'following' AND f.player_id > ?
       AND NOT EXISTS (SELECT 1 FROM player_friends b
                       WHERE b.owner_id = f.owner_id AND b.player_id = f.other_id AND b.other_id = f.player_id AND b.state = 'blocked')
     ORDER BY f.player_id LIMIT ?`
  );
  // Kept blocks: a blocker's block of an account deleted since, by its privacy subject only.
  const removeKept = db.prepare("DELETE FROM player_blocks_kept WHERE owner_id = ? AND player_id = ? AND subject = ?");
  const keepBlocks = db.prepare(
    `INSERT INTO player_blocks_kept (owner_id, player_id, subject, since)
     SELECT owner_id, player_id, ?, since FROM player_friends WHERE owner_id = ? AND other_id = ? AND state = 'blocked'
     ON CONFLICT (owner_id, player_id, subject) DO NOTHING`
  );
  // Every blocker of the deleted player keeps their newest `maxKept`, oldest dropped first: one statement, however
  // many blockers there are. Run before the deleted player's rows go, since it finds the blockers by them.
  const trimKept = db.prepare(
    `DELETE FROM player_blocks_kept WHERE owner_id = ? AND (player_id, subject) IN (
       SELECT player_id, subject FROM (
         SELECT player_id, subject, ROW_NUMBER() OVER (PARTITION BY player_id ORDER BY since DESC, subject) AS n
         FROM player_blocks_kept
         WHERE owner_id = ? AND player_id IN (SELECT player_id FROM player_friends WHERE owner_id = ? AND other_id = ? AND state = 'blocked')
       ) WHERE n > ?)`
  );
  const removeOwnKept = db.prepare("DELETE FROM player_blocks_kept WHERE owner_id = ? AND player_id = ?");
  const countKept = db.prepare("SELECT COUNT(*) AS n FROM player_blocks_kept WHERE owner_id = ? AND player_id = ?");
  const selectCode = db.prepare("SELECT code FROM player_friend_codes WHERE owner_id = ? AND player_id = ?");
  const selectCodeHolder = db.prepare("SELECT player_id FROM player_friend_codes WHERE owner_id = ? AND code = ?");
  const upsertCode = db.prepare(
    `INSERT INTO player_friend_codes (owner_id, player_id, code, created_at, write_id) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id) DO UPDATE SET code = excluded.code, created_at = excluded.created_at, write_id = excluded.write_id`
  );
  const removeCode = db.prepare("DELETE FROM player_friend_codes WHERE owner_id = ? AND player_id = ?");
  const removeCodeWrittenBy = db.prepare("DELETE FROM player_friend_codes WHERE owner_id = ? AND player_id = ? AND write_id = ?");
  const count = (statement: { get(...args: string[]): unknown }, ...args: string[]) => Number((statement.get(...args) as { n: number | bigint }).n);
  const bringBack = sqliteBringBack(db);
  const endOffers = sqliteEndOffers(db);
  const stateOfRow = (ownerId: string, playerId: string, otherId: string) =>
    (selectOne.get(ownerId, playerId, otherId) as FriendDbRow | undefined)?.state ?? null;
  return {
    async list(ownerId, playerId) {
      return (selectAll.all(ownerId, playerId) as FriendDbRow[]).flatMap((row) => {
        const r = toFriendRow(row);
        return r ? [friendEntryOf(row.other_id, r)] : [];
      });
    },
    async followers(ownerId, playerId, { limit, after }) {
      const rows = selectFollowers.all(ownerId, playerId, after ?? "", limit) as { player_id: string; since: string }[];
      return rows.map((row) => ({ playerId: row.player_id, since: row.since }));
    },
    async keptBlocks(ownerId, playerId) {
      return count(countKept, ownerId, playerId);
    },
    async write(ownerId, playerId, otherId, change, options) {
      const gone = options.otherGone === true;
      return transaction(db, (): FriendWriteResult => {
        fenced(ownerId, options);
        if (!gone) fenced(ownerId, options.other);
        // The other's kept block of the player, brought back by the player alone (never on a side that is closing).
        if (options.subjects && !gone) bringBack(ownerId, otherId, playerId, options.subjects.player, options.at);
        const plan = planFriendWrite(
          change,
          {
            mine: toFriendRow(selectOne.get(ownerId, playerId, otherId) as FriendDbRow | undefined),
            theirs: gone ? null : toFriendRow(selectOne.get(ownerId, otherId, playerId) as FriendDbRow | undefined),
            closed: gone,
            myFriends: count(countFriends, ownerId, playerId),
            myFollowing: count(countFollowing, ownerId, playerId),
            myBlocked: count(countBlocked, ownerId, playerId, ownerId, playerId),
            theirIncoming: gone ? 0 : count(countIncoming, ownerId, otherId),
          },
          options.limits,
          options.at
        );
        if (!plan.ok) return plan;
        const writeId = options.writeId ?? "";
        if (plan.mine) upsert.run(ownerId, playerId, otherId, plan.mine.state, plan.mine.since, writeId, plan.mine.followingSince);
        if (plan.theirs === null) removeOne.run(ownerId, otherId, playerId);
        else if (plan.theirs) upsert.run(ownerId, otherId, playerId, plan.theirs.state, plan.theirs.since, writeId, plan.theirs.followingSince);
        // A block cancels the player's offers to the other: to them it reads as the player's own cancel.
        if (change === "block") endOffers(ownerId, playerId, otherId, { at: options.at, generation: options.generation, writeId: options.writeId });
        return { ok: true, entry: friendEntryOf(otherId, plan.row) };
      });
    },
    async remove(ownerId, playerId, otherId, what, options = {}) {
      const gone = options.otherGone === true;
      return transaction(db, () => {
        fenced(ownerId, options);
        if (options.other && !gone) fenced(ownerId, options.other);
        const writeId = options.writeId ?? "";
        let changed = 0;
        if (what === "remove") {
          // Ending a friendship cancels the player's offers to the other, as a block does (with `friends`, the two
          // must read alike to the other).
          if (stateOfRow(ownerId, playerId, otherId) === "friends") {
            endOffers(ownerId, playerId, otherId, { at: options.at ?? new Date().toISOString(), generation: options.generation, writeId: options.writeId });
          }
          // Follows kept under the request come back first (never on a side that is closing), then the rest goes.
          changed += Number(restoreFollow.run(writeId, ownerId, playerId, otherId).changes);
          if (!gone) changed += Number(restoreFollow.run(writeId, ownerId, otherId, playerId).changes);
          changed += Number(removeRelationship.run(ownerId, playerId, otherId).changes);
          changed += Number(removeRelationship.run(ownerId, otherId, playerId).changes);
        } else if (what === "unfollow" || what === "follower") {
          const [follower, followed] = what === "unfollow" ? [playerId, otherId] : [otherId, playerId];
          changed += Number(removeState.run(ownerId, follower, followed, "following").changes);
          changed += Number(dropKeptFollow.run(ownerId, follower, followed).changes);
        } else {
          changed += Number(removeState.run(ownerId, playerId, otherId, "blocked").changes);
          if (options.otherSubject !== undefined) changed += Number(removeKept.run(ownerId, playerId, options.otherSubject).changes);
        }
        return changed > 0;
      });
    },
    async deleteAll(ownerId, playerId, { subject, maxKept, deletion }) {
      transaction(db, () => {
        owned(deletion);
        // Others' blocks of the player are kept by the subject alone, then every row naming the player goes.
        keepBlocks.run(subject, ownerId, playerId);
        trimKept.run(ownerId, ownerId, ownerId, playerId, maxKept);
        removeOwn.run(ownerId, playerId);
        removeAbout.run(ownerId, playerId);
        removeOwnKept.run(ownerId, playerId);
        removeCode.run(ownerId, playerId);
      });
    },
    async deleteWrittenBy(ownerId, playerId, writeId, sides) {
      // Rows written by no request carry ''; no request's id is ''.
      if (!writeId) return;
      if (sides === "own") removeOwnWrittenBy.run(ownerId, writeId, playerId);
      else removeWrittenBy.run(ownerId, writeId, playerId, playerId);
      removeCodeWrittenBy.run(ownerId, playerId, writeId);
    },
    async code(ownerId, playerId) {
      return (selectCode.get(ownerId, playerId) as { code: string } | undefined)?.code ?? null;
    },
    async setCode(ownerId, playerId, code, options) {
      return transaction(db, () => {
        fenced(ownerId, options);
        const holder = (selectCodeHolder.get(ownerId, code) as { player_id: string } | undefined)?.player_id;
        if (holder !== undefined && holder !== playerId) return false;
        upsertCode.run(ownerId, playerId, code, options.at, options.writeId ?? "");
        return true;
      });
    },
    async claimCode(ownerId, playerId, code, options) {
      return transaction(db, () => {
        fenced(ownerId, options);
        const held = (selectCode.get(ownerId, playerId) as { code: string } | undefined)?.code;
        if (held !== undefined) return held;
        const holder = (selectCodeHolder.get(ownerId, code) as { player_id: string } | undefined)?.player_id;
        if (holder !== undefined) return null;
        upsertCode.run(ownerId, playerId, code, options.at, options.writeId ?? "");
        return code;
      });
    },
    async findCode(ownerId, code) {
      return (selectCodeHolder.get(ownerId, code) as { player_id: string } | undefined)?.player_id ?? null;
    },
  };
}

/**
 * What a trade reads and writes of friends inside its own step, in memory: the rows of the memory friend store it
 * shares that step with (as SQLite and PostgreSQL trades read the friend tables in their transaction).
 */
export interface MemoryFriendView {
  /** Where `playerId` stands with `otherId`, from their own side, or null. */
  stateOf(ownerId: string, playerId: string, otherId: string): FriendState | null;
  /**
   * The blocker's kept block of `subject` becomes a block row of `blocked` again (`FriendStore.write`'s `subjects`),
   * and the blocker's offers to them are cancelled at `at`.
   */
  bringBack(ownerId: string, blocker: string, blocked: string, subject: string, at: string): void;
  /**
   * Set by the memory inventory store that shares this step: cancels `from`'s open offers to `to`, as a block or an
   * unfriend by `from` does (`FriendStore`). Unset, no offer was ever made here.
   */
  endOffers?: (ownerId: string, from: string, to: string, options: EndOffers) => void;
}

export type MemoryFriendStore = FriendStore & { view: MemoryFriendView };

/** Friends in memory: for tests, and for an app that was given no store. Each write runs without awaiting, so it is atomic. */
export function createMemoryFriendStore(): MemoryFriendStore {
  type Row = FriendRow & { ownerId: string; playerId: string; otherId: string; writeId: string };
  const rows = new Map<string, Row>();
  /** Kept blocks by owner, blocker and subject, with when each block began. */
  const kept = new Map<string, { ownerId: string; playerId: string; since: string }>();
  /** Friend codes by owner and player. */
  const codes = new Map<string, { ownerId: string; code: string; writeId: string }>();
  const holderOf = (ownerId: string, code: string): string | null => {
    for (const [key, c] of codes) if (c.ownerId === ownerId && c.code === code) return key.slice(ownerId.length + 1);
    return null;
  };
  const keyOf =(ownerId: string, playerId: string, otherId: string) => `${ownerId}\n${playerId}\n${otherId}`;
  const own = (ownerId: string, playerId: string) => [...rows.values()].filter((r) => r.ownerId === ownerId && r.playerId === playerId);
  const keptOf = (ownerId: string, playerId: string) => [...kept.values()].filter((k) => k.ownerId === ownerId && k.playerId === playerId);
  const rowOf = (row: Row | undefined): FriendRow | null => (row ? { state: row.state, since: row.since, followingSince: row.followingSince } : null);
  const waiting = (row: Row) => row.state === "outgoing" || row.state === "incoming";
  const view: MemoryFriendView = {
    stateOf: (ownerId, playerId, otherId) => rows.get(keyOf(ownerId, playerId, otherId))?.state ?? null,
    bringBack: (...args) => bringBack(...args),
  };
  const bringBack = (ownerId: string, blocker: string, blocked: string, subject: string, at: string) => {
    const block = kept.get(keyOf(ownerId, blocker, subject));
    if (!block) return;
    kept.delete(keyOf(ownerId, blocker, subject));
    rows.set(keyOf(ownerId, blocker, blocked), {
      ownerId,
      playerId: blocker,
      otherId: blocked,
      state: "blocked",
      since: block.since,
      followingSince: null,
      writeId: "",
    });
    if (rows.get(keyOf(ownerId, blocked, blocker))?.state !== "blocked") rows.delete(keyOf(ownerId, blocked, blocker));
    view.endOffers?.(ownerId, blocker, blocked, { at });
  };
  return {
    view,
    async keptBlocks(ownerId, playerId) {
      return keptOf(ownerId, playerId).length;
    },
    async list(ownerId, playerId) {
      return own(ownerId, playerId)
        .sort((a, b) => (a.otherId < b.otherId ? -1 : a.otherId > b.otherId ? 1 : 0))
        .map((r) => friendEntryOf(r.otherId, r));
    },
    async followers(ownerId, playerId, { limit, after }) {
      const blocked = (id: string) => rows.get(keyOf(ownerId, playerId, id))?.state === "blocked";
      return [...rows.values()]
        .filter((r) => r.ownerId === ownerId && r.otherId === playerId && r.state === "following" && r.playerId > (after ?? "") && !blocked(r.playerId))
        .sort((a, b) => (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0))
        .slice(0, limit)
        .map((r) => ({ playerId: r.playerId, since: r.since }));
    },
    async write(ownerId, playerId, otherId, change, options) {
      const gone = options.otherGone === true;
      if (options.subjects && !gone) bringBack(ownerId, otherId, playerId, options.subjects.player, options.at);
      const plan = planFriendWrite(
        change,
        {
          mine: rowOf(rows.get(keyOf(ownerId, playerId, otherId))),
          theirs: gone ? null : rowOf(rows.get(keyOf(ownerId, otherId, playerId))),
          closed: gone,
          myFriends: own(ownerId, playerId).filter((r) => r.state === "friends" || r.state === "outgoing").length,
          myFollowing: own(ownerId, playerId).filter((r) => r.state === "following" || r.followingSince !== null).length,
          myBlocked: own(ownerId, playerId).filter((r) => r.state === "blocked").length + keptOf(ownerId, playerId).length,
          theirIncoming: gone ? 0 : own(ownerId, otherId).filter((r) => r.state === "incoming").length,
        },
        options.limits,
        options.at
      );
      if (!plan.ok) return plan;
      const writeId = options.writeId ?? "";
      if (plan.mine) rows.set(keyOf(ownerId, playerId, otherId), { ...plan.mine, ownerId, playerId, otherId, writeId });
      if (plan.theirs === null) rows.delete(keyOf(ownerId, otherId, playerId));
      else if (plan.theirs) rows.set(keyOf(ownerId, otherId, playerId), { ...plan.theirs, ownerId, playerId: otherId, otherId: playerId, writeId });
      // A block cancels the player's offers to the other: to them it reads as the player's own cancel.
      if (change === "block") view.endOffers?.(ownerId, playerId, otherId, { at: options.at, generation: options.generation, writeId: options.writeId });
      return { ok: true, entry: friendEntryOf(otherId, plan.row) };
    },
    async remove(ownerId, playerId, otherId, what, options = {}) {
      const gone = options.otherGone === true;
      const writeId = options.writeId ?? "";
      const mineKey = keyOf(ownerId, playerId, otherId);
      const theirsKey = keyOf(ownerId, otherId, playerId);
      let changed = false;
      if (what === "remove") {
        // Ending a friendship cancels the player's offers to the other, as a block does.
        if (rows.get(mineKey)?.state === "friends") {
          view.endOffers?.(ownerId, playerId, otherId, { at: options.at ?? new Date().toISOString(), generation: options.generation, writeId: options.writeId });
        }
        for (const key of [mineKey, theirsKey]) {
          const row = rows.get(key);
          if (!row || !(row.state === "friends" || waiting(row))) continue;
          changed = true;
          // A follow kept under the request comes back (never on a side that is closing); the rest goes.
          if (waiting(row) && row.followingSince !== null && !(gone && key === theirsKey)) {
            rows.set(key, { ...row, state: "following", since: row.followingSince, followingSince: null, writeId });
          } else rows.delete(key);
        }
      } else if (what === "unfollow" || what === "follower") {
        const key = what === "unfollow" ? mineKey : theirsKey;
        const row = rows.get(key);
        if (row?.state === "following") changed = rows.delete(key);
        else if (row && waiting(row) && row.followingSince !== null) {
          rows.set(key, { ...row, followingSince: null });
          changed = true;
        }
      } else {
        if (rows.get(mineKey)?.state === "blocked") changed = rows.delete(mineKey);
        if (options.otherSubject !== undefined && kept.delete(keyOf(ownerId, playerId, options.otherSubject))) changed = true;
      }
      return changed;
    },
    async deleteAll(ownerId, playerId, { subject, maxKept }) {
      for (const r of rows.values()) {
        if (r.ownerId !== ownerId || r.otherId !== playerId || r.state !== "blocked") continue;
        const key = keyOf(ownerId, r.playerId, subject);
        if (!kept.has(key)) kept.set(key, { ownerId, playerId: r.playerId, since: r.since });
        // The blocker's newest `maxKept` stay.
        const theirs = [...kept.entries()]
          .filter(([, k]) => k.ownerId === ownerId && k.playerId === r.playerId)
          .sort(([ka, a], [kb, b]) => (a.since > b.since ? -1 : a.since < b.since ? 1 : ka < kb ? -1 : 1));
        for (const [old] of theirs.slice(maxKept)) kept.delete(old);
      }
      for (const [key, r] of rows) if (r.ownerId === ownerId && (r.playerId === playerId || r.otherId === playerId)) rows.delete(key);
      for (const [key, k] of kept) if (k.ownerId === ownerId && k.playerId === playerId) kept.delete(key);
      codes.delete(`${ownerId}\n${playerId}`);
    },
    async deleteWrittenBy(ownerId, playerId, writeId, sides) {
      if (!writeId) return;
      for (const [key, r] of rows) {
        const about = r.playerId === playerId || (sides === "both" && r.otherId === playerId);
        if (r.ownerId === ownerId && r.writeId === writeId && about) rows.delete(key);
      }
      if (codes.get(`${ownerId}\n${playerId}`)?.writeId === writeId) codes.delete(`${ownerId}\n${playerId}`);
    },
    async code(ownerId, playerId) {
      return codes.get(`${ownerId}\n${playerId}`)?.code ?? null;
    },
    async setCode(ownerId, playerId, code, options) {
      // No await before the write: atomic, so two players drawing one code never both get it.
      const holder = holderOf(ownerId, code);
      if (holder !== null && holder !== playerId) return false;
      codes.set(`${ownerId}\n${playerId}`, { ownerId, code, writeId: options.writeId ?? "" });
      return true;
    },
    async claimCode(ownerId, playerId, code, options) {
      // No await before the write: atomic, so two first claims of one player never both land.
      const held = codes.get(`${ownerId}\n${playerId}`)?.code;
      if (held !== undefined) return held;
      if (holderOf(ownerId, code) !== null) return null;
      codes.set(`${ownerId}\n${playerId}`, { ownerId, code, writeId: options.writeId ?? "" });
      return code;
    },
    async findCode(ownerId, code) {
      return holderOf(ownerId, code);
    },
  };
}

type StatRow = { name: string; period: string; value: number | bigint; updated_at: string };
type RankRow = { player_id: string; value: number | bigint; updated_at: string; display_name: string | null };

const toStatValue = (row: StatRow): StatValue => ({ name: row.name, period: row.period, value: Number(row.value), updatedAt: row.updated_at });

export function createSqliteStatsStore(db: DatabaseSync, now: () => Date = () => new Date()): StatsStore {
  const fenced = fenceChecker(db);
  const registered = registryChecker(db);
  const owned = deletionChecker(db);
  // A board of entities: values of registered entities of one type only, joined to the registry for what each is.
  const rankedEntities = (direction: "DESC" | "ASC") =>
    db.prepare(
      `SELECT s.entity_id, e.type, e.name, s.player_id, s.value, s.updated_at, n.display_name FROM player_stats s
       JOIN player_entities e ON e.owner_id = s.owner_id AND e.player_id = s.player_id AND e.entity_id = s.entity_id AND e.type = ?
       LEFT JOIN leaderboard_names n ON n.owner_id = s.owner_id AND n.player_id = s.player_id
       WHERE s.owner_id = ? AND s.entity_id <> '' AND s.name = ? AND s.period = ?
       ORDER BY s.value ${direction}, s.updated_at, s.entity_id LIMIT ? OFFSET ?`
    );
  const topOfEntities = { desc: rankedEntities("DESC"), asc: rankedEntities("ASC") };
  const removeEntity = db.prepare("DELETE FROM player_stats WHERE owner_id = ? AND player_id = ? AND entity_id = ?");
  const selectDefinitions = db.prepare("SELECT definitions FROM stat_definitions WHERE owner_id = ?");
  const upsertDefinitions = db.prepare(
    `INSERT INTO stat_definitions (owner_id, definitions, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (owner_id) DO UPDATE SET definitions = excluded.definitions, updated_at = excluded.updated_at`
  );
  const removeDefinitions = db.prepare("DELETE FROM stat_definitions WHERE owner_id = ?");
  const removeUndefined = db.prepare("DELETE FROM player_stats WHERE owner_id = ? AND name NOT IN (SELECT value FROM json_each(?))");
  const selectAll = db.prepare(
    "SELECT name, period, value, updated_at FROM player_stats WHERE owner_id = ? AND player_id = ? AND entity_id = ? ORDER BY name, period"
  );
  const selectOne = db.prepare(
    `SELECT name, period, value, updated_at FROM player_stats
     WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND name = ? AND period = ?`
  );
  const selectCurrent = db.prepare(
    `SELECT name, period, value, updated_at, generation, write_id FROM player_stats
     WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND name = ? AND period = ?`
  );
  const upsert = db.prepare(
    `INSERT INTO player_stats (owner_id, player_id, entity_id, name, period, value, updated_at, generation, write_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id, entity_id, name, period)
       DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, generation = excluded.generation, write_id = excluded.write_id`
  );
  const removeWrittenBy = db.prepare("DELETE FROM player_stats WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND write_id = ?");
  const prune = db.prepare(
    `DELETE FROM player_stats WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND name = ?
     AND period NOT IN (SELECT value FROM json_each(?))`
  );
  const selectEntities = db.prepare("SELECT DISTINCT entity_id FROM player_stats WHERE owner_id = ? AND player_id = ? ORDER BY entity_id");
  const ranked = (direction: "DESC" | "ASC") =>
    db.prepare(
      `SELECT s.player_id, s.value, s.updated_at, n.display_name FROM player_stats s
       LEFT JOIN leaderboard_names n ON n.owner_id = s.owner_id AND n.player_id = s.player_id
       WHERE s.owner_id = ? AND s.entity_id = '' AND s.name = ? AND s.period = ?
       ORDER BY s.value ${direction}, s.updated_at, s.player_id LIMIT ? OFFSET ?`
    );
  const top = { desc: ranked("DESC"), asc: ranked("ASC") };
  // Who is ahead, as two ranges of the ranking index, each counted no further than `within`: a better value,
  // then the same value reached earlier (or at the same moment by a lower player id). One condition with OR
  // would be a scan of the whole board.
  const ahead = (beats: ">" | "<") =>
    db.prepare(
      `SELECT (SELECT COUNT(*) FROM (SELECT 1 FROM player_stats WHERE owner_id = ? AND entity_id = '' AND name = ? AND period = ?
         AND value ${beats} ? LIMIT ?))
       + (SELECT COUNT(*) FROM (SELECT 1 FROM player_stats WHERE owner_id = ? AND entity_id = '' AND name = ? AND period = ?
         AND value = ? AND (updated_at, player_id) < (?, ?) LIMIT ?)) AS n`
    );
  const countAhead = { desc: ahead(">"), asc: ahead("<") };
  const selectName = db.prepare("SELECT display_name FROM leaderboard_names WHERE owner_id = ? AND player_id = ?");
  // A list of ids as one JSON parameter: one fixed statement, whatever the count.
  const selectNames = db.prepare(
    "SELECT player_id, display_name FROM leaderboard_names WHERE owner_id = ? AND player_id IN (SELECT value FROM json_each(?))"
  );
  const selectValuesOf = db.prepare(
    `SELECT s.player_id, s.value, s.updated_at, n.display_name FROM player_stats s
     LEFT JOIN leaderboard_names n ON n.owner_id = s.owner_id AND n.player_id = s.player_id
     WHERE s.owner_id = ? AND s.entity_id = '' AND s.name = ? AND s.period = ? AND s.player_id IN (SELECT value FROM json_each(?))`
  );
  const upsertName = db.prepare(
    `INSERT INTO leaderboard_names (owner_id, player_id, display_name, session_tag) VALUES (?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id) DO UPDATE SET display_name = excluded.display_name, session_tag = excluded.session_tag
     WHERE leaderboard_names.display_name IS NOT excluded.display_name OR leaderboard_names.session_tag IS NOT excluded.session_tag`
  );
  const selectNameFrom = db.prepare("SELECT 1 FROM leaderboard_names WHERE owner_id = ? AND player_id = ? AND display_name = ? AND session_tag = ?");
  const removeNameIfStill = db.prepare(
    "DELETE FROM leaderboard_names WHERE owner_id = ? AND player_id = ? AND display_name = ? AND session_tag = ?"
  );
  const removeAll = db.prepare("DELETE FROM player_stats WHERE owner_id = ? AND player_id = ?");
  const removeName = db.prepare("DELETE FROM leaderboard_names WHERE owner_id = ? AND player_id = ?");
  const appendHistory = sqliteConfigAppender(db);

  return {
    async getDefinitions(ownerId) {
      return (selectDefinitions.get(ownerId) as { definitions: string } | undefined)?.definitions ?? null;
    },
    async setDefinitions(ownerId, definitions, keep, expected) {
      return transaction(db, () => {
        const stored = (selectDefinitions.get(ownerId) as { definitions: string } | undefined)?.definitions ?? null;
        if (expected !== undefined && stored !== expected) return false;
        if (definitions === null) removeDefinitions.run(ownerId);
        else upsertDefinitions.run(ownerId, definitions, now().toISOString());
        removeUndefined.run(ownerId, JSON.stringify(keep));
        return true;
      });
    },
    async list(ownerId, playerId, entityId = PLAYER_ENTITY) {
      return (selectAll.all(ownerId, playerId, entityId) as StatRow[]).map(toStatValue);
    },
    async entities(ownerId, playerId) {
      return (selectEntities.all(ownerId, playerId) as { entity_id: string }[]).map((row) => row.entity_id);
    },
    async apply(ownerId, playerId, writes, options, entityId = PLAYER_ENTITY): Promise<StatApplyResult> {
      const { at, definitions, newDefinitions, history, generation, writeId } = options;
      if (new Set(writes.map((w) => w.name)).size !== writes.length) throw new Error("apply needs distinct names");
      return transaction(db, (): StatApplyResult => {
        fenced(ownerId, options);
        registered(ownerId, playerId, entityId, options);
        const stored = (selectDefinitions.get(ownerId) as { definitions: string } | undefined)?.definitions ?? null;
        if (stored !== definitions) return { ok: false, reason: "definitions_changed" };
        // Every result is worked out before anything is written: one out of range changes nothing.
        const planned = [];
        for (const [index, w] of writes.entries()) {
          type Current = StatRow & { generation: string; write_id: string };
          const found = selectCurrent.get(ownerId, playerId, entityId, w.name, w.period) as Current | undefined;
          // Another generation's value is no value to build on (`WriteFence`): a sum, max or min starts over.
          const row = found && (generation === undefined || found.generation === generation) ? found : undefined;
          const next = applyWrite(w, row ? Number(row.value) : null);
          if ("refused" in next) return { ok: false, reason: next.refused, index };
          planned.push({ w, next, row, stamp: { generation: generation ?? found?.generation ?? "", writeId: writeId ?? found?.write_id ?? "" } });
        }
        // A record that cannot be written throws, and the transaction takes everything back with it.
        for (const record of history?.records ?? []) appendHistory(ownerId, record, history?.keep ?? 0);
        if (newDefinitions !== undefined) upsertDefinitions.run(ownerId, newDefinitions, now().toISOString());
        const values = planned.map(({ w, next, row, stamp }): StatValue => {
          if (next.changed) upsert.run(ownerId, playerId, entityId, w.name, w.period, next.value, at, stamp.generation, stamp.writeId);
          prune.run(ownerId, playerId, entityId, w.name, JSON.stringify(w.keep));
          return { name: w.name, period: w.period, value: next.value, updatedAt: next.changed || !row ? at : row.updated_at };
        });
        return { ok: true, values };
      });
    },
    async top(ownerId, name, period, { order, limit, offset }) {
      return (top[order].all(ownerId, name, period, limit, offset) as RankRow[]).map((row) => ({
        playerId: row.player_id,
        value: Number(row.value),
        updatedAt: row.updated_at,
        displayName: row.display_name,
      }));
    },
    async topEntities(ownerId, name, period, type, { order, limit, offset }) {
      type Row = RankRow & { entity_id: string; type: string; name: string };
      return (topOfEntities[order].all(type, ownerId, name, period, limit, offset) as Row[]).map((row) => ({
        entityId: row.entity_id,
        type: row.type,
        name: row.name,
        playerId: row.player_id,
        value: Number(row.value),
        updatedAt: row.updated_at,
        displayName: row.display_name,
      }));
    },
    async deleteEntity(ownerId, playerId, entityId) {
      if (entityId !== PLAYER_ENTITY) removeEntity.run(ownerId, playerId, entityId);
    },
    async position(ownerId, playerId, name, period, order, within) {
      const row = selectOne.get(ownerId, playerId, PLAYER_ENTITY, name, period) as StatRow | undefined;
      if (!row) return null;
      const { n } = countAhead[order].get(
        ...[ownerId, name, period, row.value, within],
        ...[ownerId, name, period, row.value, row.updated_at, playerId, within]
      ) as { n: number };
      return { rank: n >= within ? null : n + 1, value: Number(row.value) };
    },
    async valuesOf(ownerId, name, period, playerIds) {
      if (playerIds.length === 0) return [];
      const rows = selectValuesOf.all(ownerId, name, period, JSON.stringify(playerIds.slice(0, MAX_RANKED_PLAYERS))) as RankRow[];
      return rows.map((row) => ({ playerId: row.player_id, value: Number(row.value), updatedAt: row.updated_at, displayName: row.display_name }));
    },
    async getDisplayName(ownerId, playerId) {
      return (selectName.get(ownerId, playerId) as { display_name: string } | undefined)?.display_name ?? null;
    },
    async getDisplayNames(ownerId, playerIds) {
      if (playerIds.length === 0) return {};
      const rows = selectNames.all(ownerId, JSON.stringify(playerIds.slice(0, MAX_RANKED_PLAYERS))) as { player_id: string; display_name: string }[];
      return Object.fromEntries(rows.map((row) => [row.player_id, row.display_name]));
    },
    async hasDisplayName(ownerId, playerId, displayName, sessionTag) {
      return selectNameFrom.get(ownerId, playerId, displayName, sessionTag) !== undefined;
    },
    async setDisplayName(ownerId, playerId, displayName, sessionTag, fence = {}) {
      return transaction(db, () => {
        fenced(ownerId, fence);
        return Number(upsertName.run(ownerId, playerId, displayName, sessionTag).changes) > 0;
      });
    },
    async deleteAll(ownerId, playerId, deletion) {
      transaction(db, () => {
        owned(deletion);
        removeAll.run(ownerId, playerId);
        removeName.run(ownerId, playerId);
      });
    },
    async deleteWrittenBy(ownerId, playerId, writeId, entityId = PLAYER_ENTITY) {
      removeWrittenBy.run(ownerId, playerId, entityId, writeId);
    },
    async deleteDisplayName(ownerId, playerId, only) {
      if (only === undefined) removeName.run(ownerId, playerId);
      else removeNameIfStill.run(ownerId, playerId, only.displayName, only.sessionTag);
    },
  };
}

/** Byte order of the UTF-8 text, as SQLite and PostgreSQL (`COLLATE "C"`) compare it. */
const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/**
 * Stats in memory: for tests, and for an app that was given no store. `registry`: the memory registry of entities
 * it shares its one step with (`WriteFence.registered`, `topEntities`); without one, no entity is registered.
 */
export function createMemoryStatsStore(history: MemoryConfigLog = createMemoryConfigLog(), registry?: MemoryEntityStore): StatsStore {
  type Row = StatValue & { ownerId: string; playerId: string; entityId: string };
  /** Which generation and write left each row (`WriteFence`), kept beside the rows so their shape stays a value's. */
  const fences = new WeakMap<Row, { generation: string; writeId: string }>();
  const definitionsOf = new Map<string, string>();
  const names = new Map<string, string>();
  /** The session that stored each name (`setDisplayName`), by the same key as `names`. */
  const tags = new Map<string, string>();
  let rows: Row[] = [];
  const nameKey = (ownerId: string, playerId: string) => `${ownerId}\n${playerId}`;
  const find = (ownerId: string, playerId: string, entityId: string, name: string, period: string) =>
    rows.find((r) => r.ownerId === ownerId && r.playerId === playerId && r.entityId === entityId && r.name === name && r.period === period);
  const ranking = (ownerId: string, name: string, period: string, order: "desc" | "asc") =>
    rows
      .filter((r) => r.ownerId === ownerId && r.entityId === PLAYER_ENTITY && r.name === name && r.period === period)
      .sort(
        (a, b) =>
          (order === "desc" ? b.value - a.value : a.value - b.value) || byteOrder(a.updatedAt, b.updatedAt) || byteOrder(a.playerId, b.playerId)
      );

  return {
    async getDefinitions(ownerId) {
      return definitionsOf.get(ownerId) ?? null;
    },
    async setDefinitions(ownerId, definitions, keep, expected) {
      if (expected !== undefined && (definitionsOf.get(ownerId) ?? null) !== expected) return false;
      if (definitions === null) definitionsOf.delete(ownerId);
      else definitionsOf.set(ownerId, definitions);
      rows = rows.filter((r) => r.ownerId !== ownerId || keep.includes(r.name));
      return true;
    },
    async list(ownerId, playerId, entityId = PLAYER_ENTITY) {
      return rows
        .filter((r) => r.ownerId === ownerId && r.playerId === playerId && r.entityId === entityId)
        .sort((a, b) => byteOrder(a.name, b.name) || byteOrder(a.period, b.period))
        .map(({ name, period, value, updatedAt }) => ({ name, period, value, updatedAt }));
    },
    async entities(ownerId, playerId) {
      return [...new Set(rows.filter((r) => r.ownerId === ownerId && r.playerId === playerId).map((r) => r.entityId))].sort(byteOrder);
    },
    async apply(ownerId, playerId, writes, options, entityId = PLAYER_ENTITY): Promise<StatApplyResult> {
      const { at, definitions, newDefinitions, history: records, generation, writeId } = options;
      if (new Set(writes.map((w) => w.name)).size !== writes.length) throw new Error("apply needs distinct names");
      // No await from here on: the whole change is one step.
      if (options.registered && !registry?.peek(ownerId, playerId, entityId)) throw new EntityGoneError();
      if ((definitionsOf.get(ownerId) ?? null) !== definitions) return { ok: false, reason: "definitions_changed" };
      const planned = [];
      for (const [index, w] of writes.entries()) {
        const found = find(ownerId, playerId, entityId, w.name, w.period);
        // Another generation's value is no value to build on (`WriteFence`): a sum, max or min starts over.
        const row = found && (generation === undefined || fences.get(found)?.generation === generation) ? found : undefined;
        const next = applyWrite(w, row ? row.value : null);
        if ("refused" in next) return { ok: false, reason: next.refused, index };
        planned.push({ w, next, row, found });
      }
      // The first of the changes: when the records cannot be added, nothing else has been changed.
      if (records && records.records.length > 0) history.appendNow(ownerId, records.records, records.keep);
      if (newDefinitions !== undefined) definitionsOf.set(ownerId, newDefinitions);
      const values = planned.map(({ w, next, row, found }): StatValue => {
        let stored = row;
        if (!stored) {
          if (found) rows = rows.filter((r) => r !== found);
          stored = { ownerId, playerId, entityId, name: w.name, period: w.period, value: next.value, updatedAt: at };
          rows.push(stored);
        } else if (next.changed) {
          stored.value = next.value;
          stored.updatedAt = at;
        }
        if (!row || next.changed) {
          const before = fences.get(stored);
          fences.set(stored, { generation: generation ?? before?.generation ?? fences.get(found as Row)?.generation ?? "", writeId: writeId ?? before?.writeId ?? "" });
        }
        rows = rows.filter(
          (r) => r.ownerId !== ownerId || r.playerId !== playerId || r.entityId !== entityId || r.name !== w.name || w.keep.includes(r.period)
        );
        return { name: w.name, period: w.period, value: stored.value, updatedAt: stored.updatedAt };
      });
      return { ok: true, values };
    },
    async top(ownerId, name, period, { order, limit, offset }) {
      return ranking(ownerId, name, period, order)
        .slice(offset, offset + limit)
        .map((r) => ({ playerId: r.playerId, value: r.value, updatedAt: r.updatedAt, displayName: names.get(nameKey(ownerId, r.playerId)) ?? null }));
    },
    async topEntities(ownerId, name, period, type, { order, limit, offset }) {
      const ranked: RankedEntity[] = [];
      for (const r of rows) {
        if (r.ownerId !== ownerId || r.entityId === PLAYER_ENTITY || r.name !== name || r.period !== period) continue;
        const entity = registry?.peek(ownerId, r.playerId, r.entityId);
        if (!entity || entity.type !== type) continue;
        const displayName = names.get(nameKey(ownerId, r.playerId)) ?? null;
        ranked.push({ entityId: r.entityId, type: entity.type, name: entity.name, playerId: r.playerId, value: r.value, updatedAt: r.updatedAt, displayName });
      }
      return ranked
        .sort((a, b) => (order === "desc" ? b.value - a.value : a.value - b.value) || byteOrder(a.updatedAt, b.updatedAt) || byteOrder(a.entityId, b.entityId))
        .slice(offset, offset + limit);
    },
    async deleteEntity(ownerId, playerId, entityId) {
      if (entityId === PLAYER_ENTITY) return;
      rows = rows.filter((r) => r.ownerId !== ownerId || r.playerId !== playerId || r.entityId !== entityId);
    },
    async position(ownerId, playerId, name, period, order, within) {
      const list = ranking(ownerId, name, period, order);
      const index = list.findIndex((r) => r.playerId === playerId);
      return index < 0 ? null : { rank: index >= within ? null : index + 1, value: list[index].value };
    },
    async valuesOf(ownerId, name, period, playerIds) {
      const wanted = new Set(playerIds.slice(0, MAX_RANKED_PLAYERS));
      return rows
        .filter((r) => r.ownerId === ownerId && r.entityId === PLAYER_ENTITY && r.name === name && r.period === period && wanted.has(r.playerId))
        .map((r) => ({ playerId: r.playerId, value: r.value, updatedAt: r.updatedAt, displayName: names.get(nameKey(ownerId, r.playerId)) ?? null }));
    },
    async getDisplayName(ownerId, playerId) {
      return names.get(nameKey(ownerId, playerId)) ?? null;
    },
    async getDisplayNames(ownerId, playerIds) {
      const found: Record<string, string> = {};
      for (const id of playerIds.slice(0, MAX_RANKED_PLAYERS)) {
        const name = names.get(nameKey(ownerId, id));
        if (name !== undefined) found[id] = name;
      }
      return found;
    },
    async hasDisplayName(ownerId, playerId, displayName, sessionTag) {
      const key = nameKey(ownerId, playerId);
      return names.get(key) === displayName && tags.get(key) === sessionTag;
    },
    async setDisplayName(ownerId, playerId, displayName, sessionTag) {
      const key = nameKey(ownerId, playerId);
      if (names.get(key) === displayName && tags.get(key) === sessionTag) return false;
      names.set(key, displayName);
      tags.set(key, sessionTag);
      return true;
    },
    async deleteAll(ownerId, playerId) {
      rows = rows.filter((r) => r.ownerId !== ownerId || r.playerId !== playerId);
      names.delete(nameKey(ownerId, playerId));
      tags.delete(nameKey(ownerId, playerId));
    },
    async deleteWrittenBy(ownerId, playerId, writeId, entityId = PLAYER_ENTITY) {
      rows = rows.filter((r) => r.ownerId !== ownerId || r.playerId !== playerId || r.entityId !== entityId || fences.get(r)?.writeId !== writeId);
    },
    async deleteDisplayName(ownerId, playerId, only) {
      const key = nameKey(ownerId, playerId);
      if (only !== undefined && (names.get(key) !== only.displayName || tags.get(key) !== only.sessionTag)) return;
      names.delete(key);
      tags.delete(key);
    },
  };
}

type PaymentSettingsRow = { provider: string; enabled: number | bigint; settings: string; secrets: string; webhook_id: string; updated_at: string };

function paymentSettingsOf(row: PaymentSettingsRow): PaymentSettingsRecord {
  return {
    provider: row.provider,
    enabled: Number(row.enabled) === 1,
    settings: JSON.parse(row.settings) as Record<string, string>,
    secrets: row.secrets,
    webhookId: row.webhook_id,
    updatedAt: row.updated_at,
  };
}

/** Payment settings in SQLite: a replacement reads and writes in one transaction. */
export function createSqlitePaymentSettingsStore(db: DatabaseSync): PaymentSettingsStore {
  const columns = "provider, enabled, settings, secrets, webhook_id, updated_at";
  const selectAll = db.prepare(`SELECT ${columns} FROM payment_settings WHERE owner_id = ? ORDER BY provider`);
  const selectOne = db.prepare(`SELECT ${columns} FROM payment_settings WHERE owner_id = ? AND provider = ?`);
  const upsert = db.prepare(
    `INSERT INTO payment_settings (owner_id, provider, enabled, settings, secrets, webhook_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, provider) DO UPDATE SET enabled = excluded.enabled, settings = excluded.settings, secrets = excluded.secrets,
       updated_at = excluded.updated_at`
  );
  const remove = db.prepare("DELETE FROM payment_settings WHERE owner_id = ? AND provider = ?");
  const byWebhook = db.prepare("SELECT owner_id, provider FROM payment_settings WHERE webhook_id = ?");
  const one = (ownerId: string, provider: string) => {
    const row = selectOne.get(ownerId, provider) as PaymentSettingsRow | undefined;
    return row ? paymentSettingsOf(row) : null;
  };
  return {
    async list(ownerId) {
      return (selectAll.all(ownerId) as PaymentSettingsRow[]).map(paymentSettingsOf);
    },
    async get(ownerId, provider) {
      return one(ownerId, provider);
    },
    async put(ownerId, record, { webhookId, at, expected }) {
      return transaction(db, () => {
        if (expected !== undefined && (one(ownerId, record.provider)?.secrets ?? null) !== expected) return null;
        upsert.run(ownerId, record.provider, record.enabled ? 1 : 0, JSON.stringify(record.settings), record.secrets, webhookId, at);
        return one(ownerId, record.provider);
      });
    },
    async delete(ownerId, provider) {
      return Number(remove.run(ownerId, provider).changes) > 0;
    },
    async findWebhook(webhookId) {
      const row = byWebhook.get(webhookId) as { owner_id: string; provider: string } | undefined;
      return row ? { ownerId: row.owner_id, provider: row.provider } : null;
    },
  };
}

/** Payment settings in memory: for tests, and for an app that was given no store. */
export function createMemoryPaymentSettingsStore(): PaymentSettingsStore {
  let rows: (PaymentSettingsRecord & { ownerId: string })[] = [];
  const copy = ({ ownerId: _, ...r }: PaymentSettingsRecord & { ownerId: string }): PaymentSettingsRecord => ({ ...r, settings: { ...r.settings } });
  const find = (ownerId: string, provider: string) => rows.find((r) => r.ownerId === ownerId && r.provider === provider);
  return {
    async list(ownerId) {
      return rows.filter((r) => r.ownerId === ownerId).sort((a, b) => byteOrder(a.provider, b.provider)).map(copy);
    },
    async get(ownerId, provider) {
      const found = find(ownerId, provider);
      return found ? copy(found) : null;
    },
    async put(ownerId, record, { webhookId, at, expected }) {
      const found = find(ownerId, record.provider);
      if (expected !== undefined && (found?.secrets ?? null) !== expected) return null;
      const row = { ...record, settings: { ...record.settings }, ownerId, webhookId: found?.webhookId ?? webhookId, updatedAt: at };
      rows = [...rows.filter((r) => r !== found), row];
      return copy(row);
    },
    async delete(ownerId, provider) {
      const found = find(ownerId, provider);
      rows = rows.filter((r) => r !== found);
      return found !== undefined;
    },
    async findWebhook(webhookId) {
      const found = rows.find((r) => r.webhookId === webhookId);
      return found ? { ownerId: found.ownerId, provider: found.provider } : null;
    },
  };
}

type FunctionSettingsRow = {
  registry: string | null;
  signing_keys: string;
  deploy_trust: string | null;
  hosted_versions: string | null;
  secrets: string | null;
  hosting: string | null;
  revision: number | bigint;
  updated_at: string;
};

function functionSettingsOf(row: FunctionSettingsRow): FunctionSettingsRecord {
  return {
    registry: row.registry,
    signingKeys: row.signing_keys,
    deployTrust: row.deploy_trust,
    hostedVersions: row.hosted_versions,
    secrets: row.secrets,
    hosting: row.hosting,
    revision: Number(row.revision),
    updatedAt: row.updated_at,
  };
}

/** Cloud code settings in SQLite: a replacement reads and writes in one transaction. */
export function createSqliteFunctionSettingsStore(db: DatabaseSync): FunctionSettingsStore {
  const selectOne = db.prepare(
    "SELECT registry, signing_keys, deploy_trust, hosted_versions, secrets, hosting, revision, updated_at FROM function_settings WHERE owner_id = ?"
  );
  const upsert = db.prepare(
    `INSERT INTO function_settings (owner_id, registry, signing_keys, deploy_trust, hosted_versions, secrets, hosting, revision, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id) DO UPDATE SET registry = excluded.registry, signing_keys = excluded.signing_keys,
       deploy_trust = excluded.deploy_trust, hosted_versions = excluded.hosted_versions, secrets = excluded.secrets,
       hosting = excluded.hosting, revision = excluded.revision, updated_at = excluded.updated_at`
  );
  const remove = db.prepare("DELETE FROM function_settings WHERE owner_id = ?");
  const selectHosted = db.prepare("SELECT owner_id FROM function_settings WHERE hosted_versions IS NOT NULL OR hosted_pending_at IS NOT NULL");
  const selectPending = db.prepare("SELECT hosted_pending_at FROM function_settings WHERE owner_id = ?");
  const updatePending = db.prepare("UPDATE function_settings SET hosted_pending_at = ? WHERE owner_id = ?");
  const clearPendingIf = db.prepare("UPDATE function_settings SET hosted_pending_at = NULL WHERE owner_id = ? AND hosted_pending_at = ?");
  // `updated_at` is the ISO text every write saves (`toISOString`), so text order is time order.
  const selectChanged = db.prepare("SELECT owner_id FROM function_settings WHERE hosted_versions IS NOT NULL AND updated_at >= ?");
  const one = (ownerId: string) => {
    const row = selectOne.get(ownerId) as FunctionSettingsRow | undefined;
    return row ? functionSettingsOf(row) : null;
  };
  return {
    async get(ownerId) {
      return one(ownerId);
    },
    async put(ownerId, record, { at, expected }) {
      return transaction(db, () => {
        const current = one(ownerId);
        if ((current?.revision ?? null) !== expected) return null;
        upsert.run(
          ownerId,
          record.registry,
          record.signingKeys,
          record.deployTrust,
          record.hostedVersions,
          record.secrets,
          record.hosting,
          (current?.revision ?? 0) + 1,
          at
        );
        return one(ownerId);
      });
    },
    async delete(ownerId) {
      return Number(remove.run(ownerId).changes) > 0;
    },
    async hostedOwners() {
      return (selectHosted.all() as { owner_id: string }[]).map((row) => row.owner_id);
    },
    async hostedOwnersChangedSince(since) {
      return (selectChanged.all(new Date(since).toISOString()) as { owner_id: string }[]).map((row) => row.owner_id);
    },
    async markHostedPending(ownerId, at) {
      return transaction(db, () => {
        const row = selectPending.get(ownerId) as { hosted_pending_at: string | null } | undefined;
        if (!row) return null;
        updatePending.run(new Date(at).toISOString(), ownerId);
        return row.hosted_pending_at;
      });
    },
    async hostedPending(ownerId) {
      return (selectPending.get(ownerId) as { hosted_pending_at: string | null } | undefined)?.hosted_pending_at ?? null;
    },
    async clearHostedPending(ownerId, only) {
      if (only === undefined) updatePending.run(null, ownerId);
      else clearPendingIf.run(ownerId, new Date(only).toISOString());
    },
  };
}

/** Cloud code settings in memory: for tests, and for an app that was given no store. */
export function createMemoryFunctionSettingsStore(): FunctionSettingsStore {
  const rows = new Map<string, FunctionSettingsRecord>();
  /** Pending hosted deploys by owner (`markHostedPending`): apart from the record, as the column is. */
  const pending = new Map<string, string>();
  return {
    async get(ownerId) {
      const found = rows.get(ownerId);
      return found ? { ...found } : null;
    },
    async put(ownerId, record, { at, expected }) {
      const current = rows.get(ownerId);
      if ((current?.revision ?? null) !== expected) return null;
      const row = {
        registry: record.registry,
        signingKeys: record.signingKeys,
        deployTrust: record.deployTrust,
        hostedVersions: record.hostedVersions,
        secrets: record.secrets,
        hosting: record.hosting,
        revision: (current?.revision ?? 0) + 1,
        updatedAt: at,
      };
      rows.set(ownerId, row);
      return { ...row };
    },
    async delete(ownerId) {
      pending.delete(ownerId);
      return rows.delete(ownerId);
    },
    async hostedOwners() {
      return [...rows].filter(([ownerId, row]) => row.hostedVersions !== null || pending.has(ownerId)).map(([ownerId]) => ownerId);
    },
    async hostedOwnersChangedSince(since) {
      const from = Date.parse(since);
      return [...rows].filter(([, row]) => row.hostedVersions !== null && Date.parse(row.updatedAt) >= from).map(([ownerId]) => ownerId);
    },
    async markHostedPending(ownerId, at) {
      if (!rows.has(ownerId)) return null;
      const before = pending.get(ownerId) ?? null;
      pending.set(ownerId, at);
      return before;
    },
    async hostedPending(ownerId) {
      return pending.get(ownerId) ?? null;
    },
    async clearHostedPending(ownerId, only) {
      if (only === undefined || pending.get(ownerId) === only) pending.delete(ownerId);
    },
  };
}

/** A stored actor; anything this code does not know reads as an admin's change, which no player made. */
function inventoryActorOf(value: string): InventoryActor {
  return value === "player" || value === "server" ? value : "admin";
}

type InventoryRow = { item: string; count: number | bigint; updated_at: string; expires_at: string | null; held: number | bigint; held_until: string | null };

/** A stack as listed: the held fields only while some of it is held from a trade (as stored). */
function stackOf(row: InventoryRow): InventoryStack {
  const stack: InventoryStack = { item: row.item, count: Number(row.count), updatedAt: row.updated_at, expiresAt: row.expires_at };
  return Number(row.held) > 0 && row.held_until !== null ? { ...stack, held: Number(row.held), heldUntil: row.held_until } : stack;
}
type HistoryRow = {
  id: number | bigint;
  at: string;
  actor: string;
  op: string;
  item: string;
  delta: number | bigint;
  count: number | bigint;
  expires_at: string | null;
  ref: string | null;
  instance: string | null;
};
type InstanceRow = { id: string; item: string; data: string; version: number | bigint; bound: number | bigint; created_at: string; held_until: string | null };

function instanceOf(row: InstanceRow): InventoryInstance {
  const instance: InventoryInstance = { id: row.id, data: row.data, version: Number(row.version), bound: Number(row.bound) === 1, createdAt: row.created_at };
  return row.held_until === null ? instance : { ...instance, heldUntil: row.held_until };
}

type TradeRow = {
  id: string;
  from_id: string;
  to_id: string;
  give: string;
  want: string;
  state: string;
  created_at: string;
  expires_at: string;
  settled_at: string | null;
  generation: string;
};

/** An offer as stored, its state as it reads at `at` when given (`expired` once its time is over). */
function tradeOf(row: TradeRow, at?: string): TradeOffer {
  const offer: TradeOffer = {
    id: row.id,
    from: row.from_id,
    to: row.to_id,
    give: JSON.parse(row.give) as TradeLine[],
    want: JSON.parse(row.want) as TradeLine[],
    state: row.state as TradeState,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    settledAt: row.settled_at,
  };
  return at === undefined ? offer : { ...offer, state: tradeStateAt(offer, at) };
}

type OrderRow = {
  id: string;
  player_id: string;
  provider: string;
  product: string;
  quantity: number | bigint;
  state: string;
  transaction_id: string | null;
  store_ref: string | null;
  sandbox: number | bigint;
  paid_amount: number | bigint | null;
  paid_currency: string | null;
  granted: string;
  owed: string;
  created_at: string;
  updated_at: string;
  generation: string;
  write_id: string;
  asked: string | null;
  problem: string | null;
};
const ORDER_COLUMNS =
  "id, player_id, provider, product, quantity, state, transaction_id, store_ref, sandbox, paid_amount, paid_currency, granted, owed, created_at, updated_at, generation, write_id, asked, problem";

function storedOrderOf(row: OrderRow): StoredOrder {
  return {
    id: row.id,
    provider: row.provider,
    product: row.product,
    quantity: Number(row.quantity),
    state: row.state as OrderState,
    transactionId: row.transaction_id,
    storeRef: row.store_ref,
    sandbox: Number(row.sandbox) === 1,
    paid: row.paid_amount === null || row.paid_currency === null ? null : { amount: Number(row.paid_amount), currency: row.paid_currency },
    granted: JSON.parse(row.granted) as OrderLine[],
    owed: JSON.parse(row.owed) as OrderLine[],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    playerId: row.player_id,
    asked: row.asked,
    problem: row.problem,
    generation: row.generation,
    writeId: row.write_id,
  };
}

/** Every item an offer's lines name by name, and every instance id they name: what a trade's step reads. */
function tradeNames(offer: Pick<TradeOffer, "give" | "want">): { items: string[]; instances: string[] } {
  const lines = [...offer.give, ...offer.want];
  return {
    items: [...new Set(lines.flatMap((l) => ("amount" in l ? [l.item] : [])))],
    instances: [...new Set(lines.flatMap((l) => ("instance" in l ? [l.instance] : [])))],
  };
}

/** Each stack with its instances, when it has any (`rows`: one holder's, ordered by item, created_at, id). */
function withInstances(stacks: InventoryStack[], rows: InstanceRow[]): InventoryStack[] {
  const byItem = new Map<string, InventoryInstance[]>();
  for (const row of rows) {
    const list = byItem.get(row.item) ?? [];
    list.push(instanceOf(row));
    byItem.set(row.item, list);
  }
  return stacks.map((stack) => (byItem.has(stack.item) ? { ...stack, instances: byItem.get(stack.item) } : stack));
}

function historyEntryOf(row: HistoryRow): InventoryHistoryEntry {
  return {
    id: String(row.id),
    at: row.at,
    actor: inventoryActorOf(row.actor),
    op: row.op as InventoryHistoryOp,
    item: row.item,
    delta: Number(row.delta),
    instance: row.instance,
    count: Number(row.count),
    expiresAt: row.expires_at,
    ref: row.ref,
  };
}

/**
 * Inventories in SQLite. A change reads, decides (`applyInventory`) and writes in one transaction, and SQLite runs
 * one write at a time: two purchases at once never both see the same gold, nor pass a purchase limit together.
 * Times are stored as ISO text, which orders as the times do.
 */
export function createSqliteInventoryStore(
  db: DatabaseSync,
  now: () => Date = () => new Date(),
  options: { transactionMark?: TransactionMarker } = {}
): InventoryStore {
  const markOf = options.transactionMark ?? TEST_TRANSACTION_MARKER;
  const fenced = fenceChecker(db);
  const registered = registryChecker(db);
  const owned = deletionChecker(db);
  const naming = sqliteNaming(db);
  const selectDefinitions = db.prepare("SELECT definitions FROM item_definitions WHERE owner_id = ?");
  const upsertDefinitions = db.prepare(
    `INSERT INTO item_definitions (owner_id, definitions, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (owner_id) DO UPDATE SET definitions = excluded.definitions, updated_at = excluded.updated_at`
  );
  const removeDefinitions = db.prepare("DELETE FROM item_definitions WHERE owner_id = ?");
  const selectSeasons = db.prepare("SELECT calendar FROM season_calendars WHERE owner_id = ?");
  const upsertSeasons = db.prepare(
    `INSERT INTO season_calendars (owner_id, calendar, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (owner_id) DO UPDATE SET calendar = excluded.calendar, updated_at = excluded.updated_at`
  );
  const removeSeasons = db.prepare("DELETE FROM season_calendars WHERE owner_id = ?");
  // A season's end moved: every pass of it held, of every holder of the owner, runs until the new end.
  const movePasses = db.prepare(
    "UPDATE player_inventory SET expires_at = $to WHERE owner_id = $owner AND item IN (SELECT value FROM json_each($items)) AND expires_at = $from"
  );
  // Seasons removed once their claims closed: every claim of them, of every holder of the owner, goes.
  const removeSeasonClaims = db.prepare("DELETE FROM player_season_claims WHERE owner_id = $owner AND season IN (SELECT value FROM json_each($seasons))");
  const storedSeasons = (ownerId: string) => (selectSeasons.get(ownerId) as { calendar: string } | undefined)?.calendar ?? null;
  // A catalog change: the held stacks it removes are recorded first (a timed one's delta is the whole seconds it
  // had left; an instanced one's instances one entry each), then the stacks, instances and purchase counts go.
  // Items named to remove go through the (owner_id, item) indexes; only items named to keep (a stored catalog
  // nobody can read) look at every row of the owner.
  const catalogRemoval = (keep: boolean) => {
    const removed = `item ${keep ? "NOT IN" : "IN"} (SELECT value FROM json_each($items))`;
    return [
      db.prepare(
        `INSERT INTO player_inventory_history (owner_id, player_id, entity_id, at, actor, op, item, delta, count, expires_at, ref, generation, write_id, instance)
         SELECT owner_id, player_id, entity_id, $at, 'admin', 'removed', item, delta, 0, NULL, NULL, generation, '', instance FROM (
           SELECT s.owner_id, s.player_id, s.entity_id, s.item, s.generation, NULL AS instance,
             CASE WHEN s.expires_at IS NULL THEN -s.count ELSE -(CAST(ROUND((julianday(s.expires_at) - julianday($at)) * 86400000) AS INTEGER) / 1000) END AS delta
           FROM player_inventory s WHERE s.owner_id = $owner AND s.${removed} AND (s.expires_at IS NULL OR s.expires_at > $at)
             AND NOT EXISTS (SELECT 1 FROM player_item_instances i
               WHERE i.owner_id = s.owner_id AND i.player_id = s.player_id AND i.entity_id = s.entity_id AND i.item = s.item)
           UNION ALL
           SELECT owner_id, player_id, entity_id, item, generation, id, -1 FROM player_item_instances WHERE owner_id = $owner AND ${removed}
         )
         ORDER BY player_id, entity_id, item, instance`
      ),
      db.prepare(`DELETE FROM player_inventory WHERE owner_id = $owner AND ${removed}`),
      db.prepare(`DELETE FROM player_item_instances WHERE owner_id = $owner AND ${removed}`),
      db.prepare(`DELETE FROM player_purchase_counts WHERE owner_id = $owner AND ${removed}`),
    ];
  };
  const removeNamed = catalogRemoval(false);
  const removeAllBut = catalogRemoval(true);
  const newestHistory = db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM player_inventory_history");
  const holdersSince = db.prepare("SELECT DISTINCT player_id, entity_id FROM player_inventory_history WHERE id > ? AND owner_id = ?");
  const selectAll = db.prepare(
    "SELECT item, count, updated_at, expires_at, held, held_until FROM player_inventory WHERE owner_id = ? AND player_id = ? AND entity_id = ? ORDER BY item"
  );
  const selectTouched = db.prepare(
    `SELECT item, count, updated_at, expires_at, held, held_until, generation, write_id FROM player_inventory
     WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND item IN (SELECT value FROM json_each(?))`
  );
  const upsert = db.prepare(
    `INSERT INTO player_inventory (owner_id, player_id, entity_id, item, count, updated_at, expires_at, generation, write_id, held, held_until)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id, entity_id, item)
       DO UPDATE SET count = excluded.count, updated_at = excluded.updated_at, expires_at = excluded.expires_at,
         generation = excluded.generation, write_id = excluded.write_id, held = excluded.held, held_until = excluded.held_until`
  );
  const removeOne = db.prepare("DELETE FROM player_inventory WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND item = ?");
  const removeRunOut = db.prepare(
    "DELETE FROM player_inventory WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND expires_at IS NOT NULL AND expires_at <= ?"
  );
  const selectBought = db.prepare(
    `SELECT item, period, count, generation FROM player_purchase_counts
     WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND item IN (SELECT value FROM json_each(?))`
  );
  const upsertBought = db.prepare(
    `INSERT INTO player_purchase_counts (owner_id, player_id, entity_id, item, period, count, updated_at, generation, write_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id, entity_id, item)
       DO UPDATE SET period = excluded.period, count = excluded.count, updated_at = excluded.updated_at,
         generation = excluded.generation, write_id = excluded.write_id`
  );
  const insertHistory = db.prepare(
    `INSERT INTO player_inventory_history (owner_id, player_id, entity_id, at, actor, op, item, delta, count, expires_at, ref, generation, write_id, instance)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  // Instances, always under their holder: an id is never looked up across holders.
  const selectNamed = db.prepare(
    `SELECT id, item, version, generation, bound, held_until, data FROM player_item_instances
     WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND id IN (SELECT value FROM json_each(?))`
  );
  const countInstances = db.prepare(
    `SELECT COUNT(*) AS n FROM player_item_instances WHERE owner_id = $owner AND player_id = $player AND entity_id = $entity
       AND ($generation IS NULL OR generation = $generation)`
  );
  const instanceColumns = "id, item, data, version, bound, created_at, held_until";
  const selectInstancesOf = db.prepare(
    `SELECT ${instanceColumns} FROM player_item_instances
     WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND item IN (SELECT value FROM json_each(?)) ORDER BY item, created_at, id`
  );
  const selectAllInstances = db.prepare(
    `SELECT ${instanceColumns} FROM player_item_instances WHERE owner_id = ? AND player_id = ? AND entity_id = ? ORDER BY item, created_at, id`
  );
  const insertInstance = db.prepare(
    `INSERT INTO player_item_instances (owner_id, player_id, entity_id, id, item, data, version, bound, created_at, generation, write_id)
     VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`
  );
  const removeInstance = db.prepare("DELETE FROM player_item_instances WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND id = ?");
  const updateInstance = db.prepare(
    `UPDATE player_item_instances SET data = COALESCE(?, data), bound = COALESCE(?, bound), version = ?,
       generation = COALESCE(?, generation), write_id = COALESCE(?, write_id)
     WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND id = ?`
  );
  // A stack's instances of an older generation are none of this one's: they go when it writes the stack. Never a
  // newer one's (`isNewerGeneration`: longer, or of one length greater): a write that finds those is refused first.
  const removeOtherGenerations = db.prepare(
    `DELETE FROM player_item_instances WHERE owner_id = $owner AND player_id = $player AND entity_id = $entity AND item = $item
       AND (length(generation) < length($generation) OR (length(generation) = length($generation) AND generation < $generation))`
  );
  // An update changes the stack, not its count: the row is stamped with the write, so it goes with that write.
  const stampStack = db.prepare(
    `UPDATE player_inventory SET generation = COALESCE(?, generation), write_id = COALESCE(?, write_id)
     WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND item = ?`
  );
  // The instances of every stack a write left go with the stack: before the stacks, which name them.
  const removeInstancesWrittenBy = db.prepare(
    `DELETE FROM player_item_instances WHERE owner_id = $owner AND player_id = $player AND entity_id = $entity AND item IN (
       SELECT item FROM player_inventory WHERE owner_id = $owner AND player_id = $player AND entity_id = $entity AND write_id = $write)`
  );
  // The holder's newest MAX_INVENTORY_HISTORY entries, within INVENTORY_HISTORY_DAYS of the write: through the
  // holder's index, so a prune reads one holder's rows only.
  const pruneHistory = db.prepare(
    `DELETE FROM player_inventory_history WHERE owner_id = $owner AND player_id = $player AND entity_id = $entity AND (at < $cutoff OR id <= COALESCE(
       (SELECT id FROM player_inventory_history WHERE owner_id = $owner AND player_id = $player AND entity_id = $entity
        ORDER BY id DESC LIMIT 1 OFFSET ${MAX_INVENTORY_HISTORY}), -1))`
  );
  const columns = "id, at, actor, op, item, delta, count, expires_at, ref, instance";
  const selectHistory = db.prepare(
    `SELECT ${columns} FROM player_inventory_history WHERE owner_id = ? AND player_id = ? AND entity_id = ? ORDER BY id DESC LIMIT ?`
  );
  const selectHistoryBefore = db.prepare(
    `SELECT ${columns} FROM player_inventory_history WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND id < ? ORDER BY id DESC LIMIT ?`
  );
  const selectCounts = db.prepare(
    "SELECT item, period, count, updated_at FROM player_purchase_counts WHERE owner_id = ? AND player_id = ? AND entity_id = ? ORDER BY item"
  );
  const selectEntities = db.prepare(
    `SELECT entity_id FROM player_inventory WHERE owner_id = $owner AND player_id = $player
     UNION SELECT entity_id FROM player_inventory_history WHERE owner_id = $owner AND player_id = $player
     UNION SELECT entity_id FROM player_purchase_counts WHERE owner_id = $owner AND player_id = $player
     UNION SELECT entity_id FROM player_season_claims WHERE owner_id = $owner AND player_id = $player
     ORDER BY entity_id`
  );
  // Season claims, always under their holder.
  const selectSeasonClaims = db.prepare(
    "SELECT tier, track, generation FROM player_season_claims WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND season = ?"
  );
  const selectAllClaims = db.prepare(
    "SELECT season, tier, track, claimed_at FROM player_season_claims WHERE owner_id = ? AND player_id = ? AND entity_id = ? ORDER BY season, tier, track"
  );
  // Only a row of another generation is ever in the way (the step decided this one's are unclaimed): it is replaced.
  const upsertClaim = db.prepare(
    `INSERT INTO player_season_claims (owner_id, player_id, entity_id, season, tier, track, claimed_at, generation, write_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id, entity_id, season, tier, track)
       DO UPDATE SET claimed_at = excluded.claimed_at, generation = excluded.generation, write_id = excluded.write_id`
  );
  const TABLES = ["player_inventory", "player_item_instances", "player_inventory_history", "player_purchase_counts", "player_season_claims"];
  const removeAll = TABLES.map((table) => db.prepare(`DELETE FROM ${table} WHERE owner_id = ? AND player_id = ?`));
  const removeEntity = TABLES.map((table) => db.prepare(`DELETE FROM ${table} WHERE owner_id = ? AND player_id = ? AND entity_id = ?`));
  // Instances go with their stacks (`removeInstancesWrittenBy`), never by their own write id: a stack's count is
  // always how many instances it has.
  const WRITTEN_TABLES = ["player_inventory", "player_inventory_history", "player_purchase_counts", "player_season_claims"];
  const removeWrittenBy = WRITTEN_TABLES.map((table) => db.prepare(`DELETE FROM ${table} WHERE owner_id = ? AND player_id = ? AND entity_id = ? AND write_id = ?`));
  const storedDefinitions = (ownerId: string) => (selectDefinitions.get(ownerId) as { definitions: string } | undefined)?.definitions ?? null;
  const prune = (owner: string, player: string, entity: string, at: string) =>
    pruneHistory.run({ owner, player, entity, cutoff: historyCutoff(at, INVENTORY_HISTORY_DAYS) });

  // Trades. Every read of an offer is under its owner; a player's are found by either side's index.
  const tradeColumns = "id, from_id, to_id, give, want, state, created_at, expires_at, settled_at, generation";
  const selectTrade = db.prepare(`SELECT ${tradeColumns} FROM player_trades WHERE owner_id = ? AND id = ?`);
  const insertTrade = db.prepare(
    `INSERT INTO player_trades (owner_id, id, from_id, to_id, give, want, state, created_at, expires_at, settled_at, generation, write_id, offer_write_id)
     VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL, ?, ?, ?)`
  );
  const setTradeState = db.prepare(
    "UPDATE player_trades SET state = ?, settled_at = ?, write_id = COALESCE(?, write_id) WHERE owner_id = ? AND id = ?"
  );
  const setPending = db.prepare(
    "UPDATE player_trades SET state = 'pending_approval', expires_at = ?, write_id = COALESCE(?, write_id) WHERE owner_id = ? AND id = ?"
  );
  // The sender's open offers: in all, and to this receiver.
  const countOpenSent = db.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(to_id = $to), 0) AS pair FROM player_trades
     WHERE owner_id = $owner AND from_id = $player AND state IN ('open', 'pending_approval')
       AND expires_at > $at AND ($generation IS NULL OR generation = $generation)`
  );
  const pruneOldTrades = db.prepare(
    "DELETE FROM player_trades WHERE owner_id = $owner AND (from_id = $player OR to_id = $player) AND COALESCE(settled_at, expires_at) < $cutoff"
  );
  const pruneSentBeyond = db.prepare(
    `DELETE FROM player_trades WHERE owner_id = $owner AND id IN (
       SELECT id FROM player_trades WHERE owner_id = $owner AND from_id = $player
         AND (state NOT IN ('open', 'pending_approval') OR expires_at <= $at)
       ORDER BY COALESCE(settled_at, expires_at) DESC, id DESC LIMIT -1 OFFSET ${MAX_SETTLED_OFFERS_KEPT})`
  );
  /**
   * Each player's offers settled or expired `TRADE_KEEP_DAYS` ago, and their sent ones beyond the newest
   * `MAX_SETTLED_OFFERS_KEPT`: run by every trade write for both its players, so spam stays bounded wherever it lands.
   */
  const pruneTrades = (ownerId: string, players: string[], at: string) => {
    const cutoff = historyCutoff(at, TRADE_KEEP_DAYS);
    for (const player of players) {
      pruneOldTrades.run({ owner: ownerId, player, cutoff });
      pruneSentBeyond.run({ owner: ownerId, player, at });
    }
  };
  // The receiver's own block of the sender: the one thing that hides an offer from its receiver. (The sender's block
  // of the receiver cancels their offers instead, `sqliteEndOffers`, so it reads as a cancel.)
  const receiverBlocks = (t: string) =>
    `EXISTS (SELECT 1 FROM player_friends b WHERE b.owner_id = ${t}.owner_id AND b.player_id = ${t}.to_id AND b.other_id = ${t}.from_id
       AND b.state = 'blocked')`;
  // How many open offers the receiver sees that are newer than this one: at MAX_RECEIVED_OFFERS, it is not seen.
  // Counted no further than that, however many there are.
  const newerSeen = db.prepare(
    `SELECT COUNT(*) AS n FROM (SELECT 1 FROM player_trades t WHERE t.owner_id = $owner AND t.to_id = $to AND t.state = 'open' AND t.expires_at > $at
       AND (t.created_at > $created OR (t.created_at = $created AND t.id > $id)) AND NOT ${receiverBlocks("t")} LIMIT ${MAX_RECEIVED_OFFERS})`
  );
  const selectOutgoing = db.prepare(
    `SELECT ${tradeColumns} FROM player_trades WHERE owner_id = ? AND from_id = ? AND state IN ('open', 'pending_approval') AND expires_at > ?
     ORDER BY created_at DESC, id DESC`
  );
  // What the receiver is shown: every one waiting for approval (they accepted it), and only the newest
  // MAX_RECEIVED_OFFERS open ones, read no further than that.
  const selectIncoming = db.prepare(
    `SELECT * FROM (
       SELECT ${tradeColumns} FROM player_trades t WHERE t.owner_id = $owner AND t.to_id = $player AND t.state = 'pending_approval'
         AND t.expires_at > $at AND NOT ${receiverBlocks("t")}
       UNION ALL
       SELECT * FROM (
         SELECT ${tradeColumns} FROM player_trades t WHERE t.owner_id = $owner AND t.to_id = $player AND t.state = 'open'
           AND t.expires_at > $at AND NOT ${receiverBlocks("t")}
         ORDER BY t.created_at DESC, t.id DESC LIMIT ${MAX_RECEIVED_OFFERS}))
     ORDER BY created_at DESC, id DESC`
  );
  // The newest settled ones: the newest `limit` of each side, each read through its own index, then merged.
  const ended = "COALESCE(t.settled_at, t.expires_at)";
  const selectSettled = db.prepare(
    `SELECT * FROM (
       SELECT * FROM (
         SELECT ${tradeColumns}, ${ended} AS ended FROM player_trades t WHERE t.owner_id = $owner AND t.from_id = $player
           AND (t.state NOT IN ('open', 'pending_approval') OR t.expires_at <= $at)
         ORDER BY ${ended} DESC, t.id DESC LIMIT $limit)
       UNION ALL
       SELECT * FROM (
         SELECT ${tradeColumns}, ${ended} AS ended FROM player_trades t WHERE t.owner_id = $owner AND t.to_id = $player
           AND (t.state NOT IN ('open', 'pending_approval') OR t.expires_at <= $at) AND (t.state = 'done' OR NOT ${receiverBlocks("t")})
         ORDER BY ${ended} DESC, t.id DESC LIMIT $limit))
     ORDER BY ended DESC, id DESC LIMIT $limit`
  );
  // The export: every offer naming the player, nothing hidden.
  const selectAllIncoming = db.prepare(
    `SELECT ${tradeColumns} FROM player_trades WHERE owner_id = ? AND to_id = ? AND state IN ('open', 'pending_approval') AND expires_at > ?
     ORDER BY created_at DESC, id DESC`
  );
  const selectAllSettled = db.prepare(
    `SELECT ${tradeColumns} FROM player_trades WHERE owner_id = $owner AND (from_id = $player OR to_id = $player)
       AND (state NOT IN ('open', 'pending_approval') OR expires_at <= $at)
     ORDER BY COALESCE(settled_at, expires_at) DESC, id DESC`
  );
  const friendState = db.prepare("SELECT state FROM player_friends WHERE owner_id = ? AND player_id = ? AND other_id = ?");
  const stateOf = (ownerId: string, playerId: string, otherId: string) =>
    (friendState.get(ownerId, playerId, otherId) as { state: string } | undefined)?.state ?? null;
  const bringBack = sqliteBringBack(db);
  const countAllInstances = db.prepare(
    `SELECT COUNT(*) AS n FROM player_item_instances WHERE owner_id = $owner AND player_id = $player AND entity_id = ''
       AND ($generation IS NULL OR generation = $generation)`
  );
  const selectAllSent = db.prepare("SELECT item, day, amount FROM player_trade_counts WHERE owner_id = ? AND player_id = ? ORDER BY item");
  const selectSent = db.prepare(
    "SELECT item, day, amount, generation FROM player_trade_counts WHERE owner_id = ? AND player_id = ? AND item IN (SELECT value FROM json_each(?))"
  );
  const upsertSent = db.prepare(
    `INSERT INTO player_trade_counts (owner_id, player_id, item, day, amount, generation, write_id) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id, item) DO UPDATE SET day = excluded.day, amount = excluded.amount,
       generation = excluded.generation, write_id = excluded.write_id`
  );
  // An instance changes hands with its id, data and version: its row moves to the other player.
  const moveInstance = db.prepare(
    `UPDATE player_item_instances SET player_id = ?, generation = ?, write_id = ?, held_until = ?
     WHERE owner_id = ? AND player_id = ? AND entity_id = '' AND id = ?`
  );
  const removeTrades = db.prepare("DELETE FROM player_trades WHERE owner_id = ? AND (from_id = ? OR to_id = ?)");
  const removeTradeCounts = db.prepare("DELETE FROM player_trade_counts WHERE owner_id = ? AND player_id = ?");
  // Offers either way the write changed last, and offers the player sent that the write made (whoever changed them since).
  const removeTradesWrittenBy = db.prepare(
    "DELETE FROM player_trades WHERE owner_id = $owner AND ((from_id = $player OR to_id = $player) AND write_id = $write OR from_id = $player AND offer_write_id = $write)"
  );
  const removeTradeCountsWrittenBy = db.prepare("DELETE FROM player_trade_counts WHERE owner_id = ? AND player_id = ? AND write_id = ?");

  // Payment orders: by id within the owner, by the player's index, and by transaction (unique per owner and provider).
  const selectOrder = db.prepare(`SELECT ${ORDER_COLUMNS} FROM player_orders WHERE owner_id = ? AND id = ?`);
  const selectOrderByTransaction = db.prepare(`SELECT ${ORDER_COLUMNS} FROM player_orders WHERE owner_id = ? AND provider = ? AND transaction_id = ?`);
  const selectPlayerOrders = db.prepare(
    `SELECT ${ORDER_COLUMNS} FROM player_orders WHERE owner_id = $owner AND player_id = $player ORDER BY created_at DESC, id DESC LIMIT $limit`
  );
  const selectNewestOrderGeneration = db.prepare(
    "SELECT generation FROM player_orders WHERE owner_id = ? AND player_id = ? ORDER BY length(generation) DESC, generation DESC LIMIT 1"
  );
  // What counts toward a product's limit (`countsTowardLimit`): paid (its grant refused so far), granted or refunded.
  const sumBought = db.prepare(
    `SELECT COALESCE(SUM(quantity), 0) AS n FROM player_orders WHERE owner_id = $owner AND player_id = $player AND product = $product
       AND state IN ('paid', 'granted', 'refunded') AND ($generation IS NULL OR generation = $generation)`
  );
  const setOrderFulfillment = db.prepare(
    `UPDATE player_orders SET fulfill_receipt = $receipt, fulfill_due_at = $due
     WHERE owner_id = $owner AND player_id = $player AND id = $id AND ($generation IS NULL OR generation = $generation)`
  );
  const takeFulfillments = db.prepare(
    `UPDATE player_orders SET fulfill_due_at = $lease
     WHERE (owner_id, id) IN (
       SELECT owner_id, id FROM (
         SELECT owner_id, id, fulfill_due_at AS due, created_at,
                ROW_NUMBER() OVER (PARTITION BY owner_id ORDER BY fulfill_due_at, created_at, id) AS place
         FROM player_orders WHERE fulfill_due_at IS NOT NULL AND fulfill_due_at <= $at
           AND ($only IS NULL OR provider IN (SELECT value FROM json_each($only)))
           AND provider NOT IN (SELECT value FROM json_each($except)))
       WHERE place <= $perOwner ORDER BY due, created_at, id LIMIT $limit)
     RETURNING owner_id, player_id, id, provider, created_at, fulfill_receipt`
  );
  // A product's orders that hold or may still hold a purchase: bought (counted toward its limit) or still waiting.
  const sumBoughtOrWaiting = db.prepare(
    `SELECT COALESCE(SUM(quantity), 0) AS n FROM player_orders WHERE owner_id = $owner AND player_id = $player AND product = $product
       AND (state IN ('paid', 'granted', 'refunded') OR state = 'pending' AND (created_at > $cutoff OR created_at > $heldCutoff AND provider IN (SELECT value FROM json_each($held))))
       AND ($generation IS NULL OR generation = $generation)`
  );
  const countPending = db.prepare(
    `SELECT COUNT(*) AS n FROM player_orders WHERE owner_id = $owner AND player_id = $player AND state = 'pending' AND created_at > $cutoff
       AND ($generation IS NULL OR generation = $generation)`
  );
  // An order's row, written whole (its player, product and creation never change).
  const upsertOrder = db.prepare(
    `INSERT INTO player_orders (owner_id, ${ORDER_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, id) DO UPDATE SET state = excluded.state, transaction_id = excluded.transaction_id, store_ref = excluded.store_ref,
       sandbox = excluded.sandbox, paid_amount = excluded.paid_amount, paid_currency = excluded.paid_currency, granted = excluded.granted,
       owed = excluded.owed, updated_at = excluded.updated_at, generation = excluded.generation, write_id = excluded.write_id,
       asked = excluded.asked, problem = excluded.problem`
  );
  const putOrder = (ownerId: string, o: StoredOrder) =>
    upsertOrder.run(
      ownerId, o.id, o.playerId, o.provider, o.product, o.quantity, o.state, o.transactionId, o.storeRef, o.sandbox ? 1 : 0,
      o.paid?.amount ?? null, o.paid?.currency ?? null, JSON.stringify(o.granted), JSON.stringify(o.owed), o.createdAt, o.updatedAt, o.generation, o.writeId,
      o.asked, o.problem
    );
  // An owner's orders (`ordersOf`), a state read at the time (`$cutoff`: `ORDER_PENDING_MS` before it). The paid ones,
  // few among many, have an index and a statement of their own.
  const orderFilter = `owner_id = $owner
       AND ($state IS NULL OR CASE WHEN state = 'pending' AND created_at <= $cutoff THEN 'failed' ELSE state END = $state)
       AND ($provider IS NULL OR provider = $provider) AND ($tx IS NULL OR transaction_id = $tx) AND ($player IS NULL OR player_id = $player)
       AND ($beforeAt IS NULL OR created_at < $beforeAt OR created_at = $beforeAt AND id < $beforeId)
     ORDER BY created_at DESC, id DESC LIMIT $limit`;
  const selectOwnerOrders = db.prepare(`SELECT ${ORDER_COLUMNS} FROM player_orders WHERE ${orderFilter}`);
  const selectOwnerPaidOrders = db.prepare(`SELECT ${ORDER_COLUMNS} FROM player_orders WHERE state = 'paid' AND ${orderFilter}`);
  const dropPendingOrder = db.prepare(
    `DELETE FROM player_orders WHERE owner_id = $owner AND player_id = $player AND id = $id AND state = 'pending'
       AND ($generation IS NULL OR generation = $generation)`
  );
  const removeOrders = db.prepare("DELETE FROM player_orders WHERE owner_id = ? AND player_id = ?");
  const removeOrdersWrittenBy = db.prepare("DELETE FROM player_orders WHERE owner_id = ? AND player_id = ? AND write_id = ?");
  const selectPaidTransactions = db.prepare("SELECT provider, transaction_id FROM player_orders WHERE owner_id = ? AND player_id = ? AND transaction_id IS NOT NULL");
  const insertMark = db.prepare("INSERT OR IGNORE INTO payment_transaction_marks (owner_id, provider, mark) VALUES (?, ?, ?)");
  const selectMark = db.prepare("SELECT 1 AS found FROM payment_transaction_marks WHERE owner_id = ? AND provider = ? AND mark = ?");
  // An order of the transaction in another scope of the project (`transactionLedgerOf`): found by the transaction's
  // index, the scope compared exactly (never LIKE, whose `_` matches any character).
  const selectOrderElsewhere = db.prepare(
    `SELECT 1 AS found FROM player_orders WHERE provider = $provider AND transaction_id = $tx AND owner_id <> $owner
       AND substr(owner_id, 1, length($prefix)) = $prefix LIMIT 1`
  );
  /** The mark of a transaction as written now: under the project's ledger (`transactionLedgerOf`). */
  const ledgerMark = (ownerId: string, provider: string, transactionId: string) => {
    const { key } = transactionLedgerOf(ownerId);
    return [key, provider, markOf(key, provider, transactionId)] as const;
  };
  const orderReads = (ownerId: string, playerId: string, generation: string | undefined) => ({
    byId: (id: string) => {
      const row = selectOrder.get(ownerId, id) as OrderRow | undefined;
      return row ? storedOrderOf(row) : null;
    },
    byTransaction: (provider: string, transactionId: string) => {
      const row = selectOrderByTransaction.get(ownerId, provider, transactionId) as OrderRow | undefined;
      return row ? storedOrderOf(row) : null;
    },
    // The owner's own mark (written before marks were per project), the ledger's, or another scope's order.
    marked: (provider: string, transactionId: string) => {
      const { prefix } = transactionLedgerOf(ownerId);
      return (
        selectMark.get(ownerId, provider, markOf(ownerId, provider, transactionId)) !== undefined ||
        selectMark.get(...ledgerMark(ownerId, provider, transactionId)) !== undefined ||
        (prefix !== null && selectOrderElsewhere.get({ provider, tx: transactionId, owner: ownerId, prefix }) !== undefined)
      );
    },
    bought: (product: string) => Number((sumBought.get({ owner: ownerId, player: playerId, product, generation: generation ?? null }) as { n: number | bigint }).n),
  });
  /** A write of `generation` that finds an order of the player of a newer one is late (`WriteFence`). */
  const ordersNotLate = (ownerId: string, playerId: string, generation: string | undefined) => {
    if (generation === undefined) return;
    const newest = selectNewestOrderGeneration.get(ownerId, playerId) as { generation: string } | undefined;
    if (newest && isNewerGeneration(newest.generation, generation)) throw new FencedError();
  };

  /** One player's side of a trade as stored, of their generation only (`TradeHolding`). */
  const holdingOf = (ownerId: string, playerId: string, generation: string | undefined, items: string[], instanceIds: string[], day: string): TradeHolding => {
    const ours = (row: { generation: string }) => generation === undefined || row.generation === generation;
    type Named = { id: string; item: string; version: number | bigint; generation: string; bound: number | bigint; held_until: string | null; data: string };
    const instances = (selectNamed.all(ownerId, playerId, PLAYER_ENTITY, JSON.stringify(instanceIds)) as Named[]).filter(ours);
    const names = [...new Set([...items, ...instances.map((i) => i.item)])];
    const rows = (selectTouched.all(ownerId, playerId, PLAYER_ENTITY, JSON.stringify(names)) as (InventoryRow & { generation: string })[]).filter(ours);
    const sent = (selectSent.all(ownerId, playerId, JSON.stringify(names)) as { item: string; day: string; amount: number | bigint; generation: string }[])
      .filter((r) => ours(r) && r.day === day);
    return {
      stacks: new Map(rows.map((r) => [r.item, { count: Number(r.count), held: Number(r.held), heldUntil: r.held_until }])),
      instances: new Map(
        instances.map((i) => [i.id, { item: i.item, version: Number(i.version), bound: Number(i.bound) === 1, heldUntil: i.held_until, data: i.data }])
      ),
      instanceCount: Number((countAllInstances.get({ owner: ownerId, player: playerId, generation: generation ?? null }) as { n: number | bigint }).n),
      sentToday: new Map(sent.map((r) => [r.item, Number(r.amount)])),
    };
  };
  /** Whether the two may trade now: mutual friends for `friends`; never with a block either way. */
  const mayTrade = (ownerId: string, a: string, b: string, rules: TradeRules) => {
    const [ab, ba] = [stateOf(ownerId, a, b), stateOf(ownerId, b, a)];
    if (ab === "blocked" || ba === "blocked") return false;
    return rules.with === "anyone" || (ab === "friends" && ba === "friends");
  };
  /** Whether the receiver sees an offer: they did not block its sender, and an open one is among their newest MAX_RECEIVED_OFFERS. */
  const seenBy = (ownerId: string, row: TradeRow, at: string, state = tradeStateAt(tradeOf(row), at)) => {
    if (stateOf(ownerId, row.to_id, row.from_id) === "blocked") return false;
    if (state !== "open") return true;
    const newer = newerSeen.get({ owner: ownerId, to: row.to_id, at, created: row.created_at, id: row.id }) as { n: number | bigint };
    return Number(newer.n) < MAX_RECEIVED_OFFERS;
  };
  /** Writes one side of a planned trade: its stacks, the instances it receives, its history and its daily counts. */
  const writeSide = (
    ownerId: string,
    playerId: string,
    side: TradeSidePlan,
    received: { id: string; heldUntil: string | null; from: string }[],
    fence: WriteFence,
    at: string,
    actor: "player" | "server",
    day: string
  ) => {
    const { generation, writeId } = fence;
    const current = new Map(
      (selectTouched.all(ownerId, playerId, PLAYER_ENTITY, JSON.stringify(side.stacks.map((s) => s.item))) as (InventoryRow & { generation: string; write_id: string })[]).map(
        (r) => [r.item, r]
      )
    );
    for (const s of side.stacks) {
      const row = current.get(s.item);
      if (s.count === 0) removeOne.run(ownerId, playerId, PLAYER_ENTITY, s.item);
      else upsert.run(ownerId, playerId, PLAYER_ENTITY, s.item, s.count, at, null, generation ?? row?.generation ?? "", writeId ?? row?.write_id ?? "", s.held, s.heldUntil);
    }
    // A stack's instances of another generation are none of this one's: they go before this side's arrive.
    if (generation !== undefined) {
      for (const s of side.stacks) removeOtherGenerations.run({ owner: ownerId, player: playerId, entity: PLAYER_ENTITY, item: s.item, generation });
    }
    for (const r of received) moveInstance.run(playerId, generation ?? "", writeId ?? "", r.heldUntil, ownerId, r.from, r.id);
    for (const entry of side.history) {
      insertHistory.run(ownerId, playerId, PLAYER_ENTITY, at, actor, entry.op, entry.item, entry.delta, entry.count, entry.expiresAt, entry.ref, generation ?? "", writeId ?? "", entry.instance);
    }
    for (const { item, amount } of side.sent) upsertSent.run(ownerId, playerId, item, day, amount, generation ?? "", writeId ?? "");
    prune(ownerId, playerId, PLAYER_ENTITY, at);
  };

  return {
    async offerTrade(ownerId, offer, options) {
      const { rules } = options;
      return transaction(db, (): TradeOfferResult => {
        fenced(ownerId, options);
        if (storedDefinitions(ownerId) !== options.definitions) return { ok: false, reason: "definitions_changed" };
        // The sender is the id's player dealing with the receiver: the receiver's kept block of them comes back.
        if (options.subject !== undefined) bringBack(ownerId, offer.to, offer.from, options.subject, offer.createdAt);
        // Only the sender's own side refuses: their block, or not being friends. The receiver's block hides it instead.
        if (stateOf(ownerId, offer.from, offer.to) === "blocked") return { ok: false, reason: "trade_refused" };
        if (rules.with === "friends" && !mayTrade(ownerId, offer.from, offer.to, rules)) return { ok: false, reason: "trade_refused" };
        const open = countOpenSent.get({ owner: ownerId, player: offer.from, to: offer.to, at: offer.createdAt, generation: options.generation ?? null }) as {
          n: number | bigint;
          pair: number | bigint;
        };
        if (Number(open.n) >= rules.maxOpenOffers) return { ok: false, reason: "open_offer_limit" };
        if (Number(open.pair) >= rules.maxOffersPerPair) return { ok: false, reason: "pair_offer_limit" };
        const names = tradeNames({ give: offer.give, want: [] });
        const side = holdingOf(ownerId, offer.from, options.generation, names.items, names.instances, rules.day);
        const give = offeredLines(offer.give, side, rules, offer.createdAt);
        if (!give) return { ok: false, reason: "trade_unavailable" };
        insertTrade.run(
          ownerId, offer.id, offer.from, offer.to, JSON.stringify(give), JSON.stringify(offer.want), offer.createdAt, offer.expiresAt,
          options.generation ?? "", options.writeId ?? "", options.writeId ?? ""
        );
        pruneTrades(ownerId, [offer.from, offer.to], offer.createdAt);
        return { ok: true, offer: { ...offer, give, state: "open", settledAt: null } };
      });
    },
    async findTrade(ownerId, id) {
      const row = selectTrade.get(ownerId, id) as TradeRow | undefined;
      return row ? tradeOf(row) : null;
    },
    async trades(ownerId, playerId, { at, settled, all }) {
      const outgoing = (selectOutgoing.all(ownerId, playerId, at) as TradeRow[]).map((r) => tradeOf(r, at));
      if (all) {
        return {
          incoming: (selectAllIncoming.all(ownerId, playerId, at) as TradeRow[]).map((r) => tradeOf(r, at)),
          outgoing,
          settled: (selectAllSettled.all({ owner: ownerId, player: playerId, at }) as TradeRow[]).map((r) => tradeOf(r, at)),
        };
      }
      // The receiver sees the newest MAX_RECEIVED_OFFERS open ones; one waiting for approval they already accepted.
      const incoming = (selectIncoming.all({ owner: ownerId, player: playerId, at }) as TradeRow[]).map((r) => tradeOf(r, at));
      const rest = (selectSettled.all({ owner: ownerId, player: playerId, at, limit: settled }) as TradeRow[]).map((r) => tradeOf(r, at));
      return { incoming, outgoing, settled: rest };
    },
    async settleTrade(ownerId, id, options) {
      const { rules, at } = options;
      return transaction(db, (): TradeSettleResult => {
        fenced(ownerId, options);
        fenced(ownerId, options.other);
        if (storedDefinitions(ownerId) !== options.definitions) return { ok: false, reason: "definitions_changed" };
        const row = selectTrade.get(ownerId, id) as TradeRow | undefined;
        if (!row) return { ok: false, reason: "not_found" };
        // An offer of an account deleted since is none to accept (its deletion removed it; this one was late).
        if (options.other.generation !== undefined && row.generation !== options.other.generation) return { ok: false, reason: "not_found" };
        let state = tradeStateAt(tradeOf(row), at);
        if (options.as !== null) {
          if (row.to_id !== options.as) return { ok: false, reason: "not_found" };
          // The receiver is the id's player dealing with the sender: the sender's kept block of them comes back, and
          // cancels the sender's offers to them (this one too) as any block of theirs does.
          if (options.subject !== undefined) {
            bringBack(ownerId, row.from_id, row.to_id, options.subject, at);
            state = tradeStateAt(tradeOf(selectTrade.get(ownerId, id) as TradeRow), at);
          }
          if (!seenBy(ownerId, row, at, state)) return { ok: false, reason: "not_found" };
          if (state !== "open") return { ok: false, reason: "trade_closed", state };
        } else if (state !== "pending_approval") {
          return { ok: false, reason: "trade_closed", state };
        }
        if (!mayTrade(ownerId, row.from_id, row.to_id, rules)) return { ok: false, reason: "trade_refused" };
        const offer = tradeOf(row);
        const names = tradeNames(offer);
        const from = holdingOf(ownerId, row.from_id, options.other.generation, names.items, names.instances, rules.day);
        const to = holdingOf(ownerId, row.to_id, options.generation, names.items, names.instances, rules.day);
        const plan = planTrade(offer, from, to, rules, at);
        if (!plan.ok) return plan;
        const writeId = options.writeId ?? null;
        if (options.approval && options.as !== null) {
          // It waits its own window from the accept, never only what was left of the offer's time.
          const expiresAt = approvalExpiry(at, rules);
          setPending.run(expiresAt, writeId, ownerId, id);
          pruneTrades(ownerId, [row.from_id, row.to_id], at);
          return { ok: true, offer: { ...offer, state: "pending_approval", expiresAt } };
        }
        const actor = options.as === null ? "server" : "player";
        const receivedBy = (side: "from" | "to") =>
          plan.moves.filter((m) => m.to === side).map((m) => ({ id: m.id, heldUntil: m.heldUntil, from: side === "to" ? row.from_id : row.to_id }));
        writeSide(ownerId, row.from_id, plan.from, receivedBy("from"), options.other, at, actor, rules.day);
        writeSide(ownerId, row.to_id, plan.to, receivedBy("to"), options, at, actor, rules.day);
        setTradeState.run("done", at, writeId, ownerId, id);
        pruneTrades(ownerId, [row.from_id, row.to_id], at);
        return { ok: true, offer: { ...offer, state: "done", settledAt: at } };
      });
    },
    async endTrade(ownerId, id, options) {
      const { at } = options;
      return transaction(db, (): TradeEndResult => {
        fenced(ownerId, options);
        const row = selectTrade.get(ownerId, id) as TradeRow | undefined;
        if (!row) return { ok: false, reason: "not_found" };
        const state = tradeStateAt(tradeOf(row), at);
        let ended: "cancelled" | "declined";
        if (options.as === null) {
          if (state !== "pending_approval") return { ok: false, reason: "trade_closed", state };
          ended = "declined";
        } else if (row.from_id === options.as) {
          if (options.generation !== undefined && row.generation !== options.generation) return { ok: false, reason: "not_found" };
          ended = "cancelled";
        } else if (row.to_id === options.as && seenBy(ownerId, row, at)) {
          ended = "declined";
        } else {
          return { ok: false, reason: "not_found" };
        }
        if (state !== "open" && state !== "pending_approval") return { ok: false, reason: "trade_closed", state };
        setTradeState.run(ended, at, options.writeId ?? null, ownerId, id);
        pruneTrades(ownerId, [row.from_id, row.to_id], at);
        return { ok: true, offer: { ...tradeOf(row), state: ended, settledAt: at } };
      });
    },
    async tradeCounts(ownerId, playerId) {
      return (selectAllSent.all(ownerId, playerId) as { item: string; day: string; amount: number | bigint }[]).map((r) => ({
        item: r.item,
        day: r.day,
        amount: Number(r.amount),
      }));
    },
    async getDefinitions(ownerId) {
      return storedDefinitions(ownerId);
    },
    async getSeasons(ownerId) {
      return storedSeasons(ownerId);
    },
    async setSeasons(ownerId, calendar, { expected, definitions, moves, pruned }) {
      return transaction(db, () => {
        if (storedSeasons(ownerId) !== expected || storedDefinitions(ownerId) !== definitions) return false;
        if (calendar === null) removeSeasons.run(ownerId);
        else upsertSeasons.run(ownerId, calendar, now().toISOString());
        for (const { items, from, to } of moves) movePasses.run({ owner: ownerId, items: JSON.stringify(items), from, to });
        if (pruned.length > 0) removeSeasonClaims.run({ owner: ownerId, seasons: JSON.stringify(pruned) });
        return true;
      });
    },
    async setDefinitions(ownerId, definitions, stacks, expected, at = now().toISOString()) {
      return transaction(db, () => {
        if (expected !== undefined && storedDefinitions(ownerId) !== expected) return false;
        if (definitions === null) removeDefinitions.run(ownerId);
        else upsertDefinitions.run(ownerId, definitions, now().toISOString());
        const keep = "keepOnly" in stacks;
        const items = keep ? stacks.keepOnly : stacks.remove;
        // Nothing named to remove: no stack is looked at.
        if (!keep && items.length === 0) return true;
        const [record, removeStacks, removeInstances, removeCounts] = keep ? removeAllBut : removeNamed;
        const removal = { owner: ownerId, items: JSON.stringify(items) };
        const since = (newestHistory.get() as { id: number | bigint }).id;
        record.run({ ...removal, at });
        removeStacks.run(removal);
        removeInstances.run(removal);
        removeCounts.run(removal);
        // Each holder that got an entry is pruned as its own write would prune it.
        for (const holder of holdersSince.all(since, ownerId) as { player_id: string; entity_id: string }[]) {
          prune(ownerId, holder.player_id, holder.entity_id, at);
        }
        return true;
      });
    },
    async list(ownerId, playerId, entityId = PLAYER_ENTITY) {
      const stacks = (selectAll.all(ownerId, playerId, entityId) as InventoryRow[]).map(stackOf);
      return withInstances(stacks, selectAllInstances.all(ownerId, playerId, entityId) as InstanceRow[]);
    },
    async entities(ownerId, playerId) {
      return (selectEntities.all({ owner: ownerId, player: playerId }) as { entity_id: string }[]).map((row) => row.entity_id);
    },
    async apply(ownerId, playerId, given, options, entityId = PLAYER_ENTITY): Promise<InventoryApplyResult> {
      const { at, definitions, generation, writeId, actor, claim } = options;
      if (claim && given.length > 0) throw new Error("a claim decides its own operations");
      return transaction(db, (): InventoryApplyResult => {
        fenced(ownerId, options);
        registered(ownerId, playerId, entityId, options);
        if (storedDefinitions(ownerId) !== definitions) return { ok: false, reason: "definitions_changed" };
        if (options.seasons !== undefined && storedSeasons(ownerId) !== options.seasons) return { ok: false, reason: "definitions_changed" };
        // Another generation's stack, purchase count, instance or claim is none to build on (`WriteFence`): it counts as nothing.
        const ours = (row: { generation: string }) => generation === undefined || row.generation === generation;
        // One of a newer generation means this write is late: the id was deleted, and its new account wrote since.
        const notLate = <T extends { generation: string }>(rows: T[]): T[] => {
          if (generation !== undefined && rows.some((r) => isNewerGeneration(r.generation, generation))) throw new FencedError();
          return rows;
        };
        type Current = InventoryRow & { generation: string; write_id: string };
        let operations = given;
        let records: SeasonTierClaim[] | undefined;
        if (claim) {
          // What is left to claim, decided against the claims and the pass in this step: never claimed twice.
          type Claimed = { tier: number | bigint; track: SeasonTrack; generation: string };
          const rows = notLate(selectSeasonClaims.all(ownerId, playerId, entityId, claim.season) as Claimed[]).filter(ours);
          const pass = notLate(selectTouched.all(ownerId, playerId, entityId, JSON.stringify([claim.pass.item])) as Current[]).find(ours);
          const decided = decideClaim(claim, new Set(rows.map((r) => claimKey(Number(r.tier), r.track))), passHeld(pass?.expires_at, at, claim.pass.endsAt));
          if (!("ok" in decided)) return inventoryRefusal(decided);
          if (decided.records.length === 0) return { ok: true, stacks: [], claimed: [] };
          operations = decided.operations;
          records = decided.records;
        }
        // An order and its grant (or a refund and what it takes back): decided in this transaction too.
        const step = orderStepOf(options);
        let orderWrite: ((history: InventoryHistoryDraft[]) => StoredOrder) | undefined;
        if (step) {
          if (entityId !== PLAYER_ENTITY || claim) throw new Error("an order is the player's own, and no claim");
          const plan = decideOrder(step, orderReads(ownerId, playerId, generation), { playerId, at, operations, limit: options.productLimit, generation, writeId });
          if ("refused" in plan) return plan.refused;
          operations = plan.operations;
          orderWrite = plan.write;
        }
        checkDistinctItems(operations);
        const named = instancesNamedBy(operations);
        const limited = JSON.stringify(operations.flatMap((o) => (o.op !== "update" && o.purchaseLimit ? [o.item] : [])));
        type Named = { id: string; item: string; version: number | bigint; generation: string; held_until: string | null };
        const instances = named.ids.length === 0 ? [] : notLate(selectNamed.all(ownerId, playerId, entityId, JSON.stringify(named.ids)) as Named[]).filter(ours);
        const touched = JSON.stringify([...new Set([...itemsTouchedBy(operations), ...instances.map((i) => i.item)])]);
        const found = notLate(selectTouched.all(ownerId, playerId, entityId, touched) as Current[]);
        const own = new Map(found.filter(ours).map((row) => [row.item, row]));
        type Bought = { item: string; period: string; count: number | bigint; generation: string };
        const bought = notLate(selectBought.all(ownerId, playerId, entityId, limited) as Bought[]).filter(ours);
        const holder = { owner: ownerId, player: playerId, entity: entityId, generation: generation ?? null };
        const count = named.creates ? Number((countInstances.get(holder) as { n: number | bigint }).n) : 0;
        const result = applyInventory(
          operations,
          new Map([...own].map(([item, row]) => [item, { count: Number(row.count), expiresAt: row.expires_at, held: Number(row.held), heldUntil: row.held_until }])),
          at,
          new Map(bought.map((row) => [row.item, { period: row.period, count: Number(row.count) }])),
          { found: new Map(instances.map((i) => [i.id, { item: i.item, version: Number(i.version), heldUntil: i.held_until }])), count },
          undefined,
          { player: actor === "player" }
        );
        if (!("ok" in result)) return inventoryRefusal(result);
        // A paid rename, in this transaction: refused, it rolls back with everything else.
        if (options.rename) {
          if (entityId !== PLAYER_ENTITY || claim || step) throw new Error("a paid rename is paid from the player's own inventory, with no claim or order");
          const { entityId: renamed, name, naming: given } = options.rename;
          if (!naming.rename(ownerId, playerId, renamed, name, { generation, writeId }, given)) throw new EntityGoneError();
        }
        // What ran out long enough ago goes with this write; a run-out item it touches is written again below.
        removeRunOut.run(ownerId, playerId, entityId, runOutCutoff(at));
        const stacks = result.counts.map(({ item, after, expiresAt, changed, held }): InventoryStack => {
          const row = own.get(item);
          if (!changed) return { item, count: after, updatedAt: row?.updated_at ?? at, expiresAt };
          // What is still held keeps its time; once nothing is, the time goes too.
          const heldUntil = held > 0 ? (row?.held_until ?? null) : null;
          if (after === 0) removeOne.run(ownerId, playerId, entityId, item);
          else upsert.run(ownerId, playerId, entityId, item, after, at, expiresAt, generation ?? row?.generation ?? "", writeId ?? row?.write_id ?? "", held, heldUntil);
          return { item, count: after, updatedAt: at, expiresAt, ...(held > 0 && heldUntil !== null ? { held, heldUntil } : {}) };
        });
        const changes = result.instances;
        if (generation !== undefined) {
          for (const item of changes.items) removeOtherGenerations.run({ owner: ownerId, player: playerId, entity: entityId, item, generation });
        }
        for (const { id, item, data } of changes.created) {
          insertInstance.run(ownerId, playerId, entityId, id, item, data, at, generation ?? own.get(item)?.generation ?? "", writeId ?? "");
        }
        for (const id of changes.consumed) removeInstance.run(ownerId, playerId, entityId, id);
        for (const u of changes.updated) {
          const bound = u.bound === undefined ? null : u.bound ? 1 : 0;
          updateInstance.run(u.data ?? null, bound, u.version, generation ?? null, writeId ?? null, ownerId, playerId, entityId, u.id);
        }
        for (const item of changes.updatedItems) stampStack.run(generation ?? null, writeId ?? null, ownerId, playerId, entityId, item);
        for (const tally of result.purchases) {
          upsertBought.run(ownerId, playerId, entityId, tally.item, tally.period, tally.count, at, generation ?? "", writeId ?? "");
        }
        for (const entry of result.history) {
          insertHistory.run(
            ownerId, playerId, entityId, at, actor, entry.op, entry.item, entry.delta, entry.count, entry.expiresAt, entry.ref,
            generation ?? "", writeId ?? "", entry.instance
          );
        }
        for (const { tier, track } of records ?? []) {
          upsertClaim.run(ownerId, playerId, entityId, claim?.season ?? "", tier, track, at, generation ?? "", writeId ?? "");
        }
        prune(ownerId, playerId, entityId, at);
        const ordered = orderWrite ? orderWrite(result.history) : undefined;
        if (ordered) putOrder(ownerId, ordered);
        // What its store is still owed, kept with the grant (`fulfillment`): never a grant without it.
        if (ordered && options.fulfillment) {
          const { receipt, dueAt } = options.fulfillment;
          setOrderFulfillment.run({ owner: ownerId, player: playerId, id: ordered.id, receipt, due: dueAt, generation: null });
        }
        const claimed = { ...(records ? { claimed: records } : {}), ...(ordered ? { order: publicOrder(ordered) } : {}) };
        if (changes.items.length === 0) return { ok: true, stacks, ...claimed };
        // Each instanced stack the change touched, with its instances after it.
        const after = selectInstancesOf.all(ownerId, playerId, entityId, JSON.stringify(changes.items)) as InstanceRow[];
        const listed = new Set(changes.items);
        return {
          ok: true,
          stacks: stacks.map((s) => (listed.has(s.item) ? { ...s, instances: after.filter((r) => r.item === s.item).map(instanceOf) } : s)),
          ...claimed,
        };
      });
    },
    async claims(ownerId, playerId, entityId = PLAYER_ENTITY) {
      type Row = { season: string; tier: number | bigint; track: SeasonTrack; claimed_at: string };
      return (selectAllClaims.all(ownerId, playerId, entityId) as Row[]).map((row) => ({
        season: row.season,
        tier: Number(row.tier),
        track: row.track,
        claimedAt: row.claimed_at,
      }));
    },
    async history(ownerId, playerId, { limit, before }, entityId = PLAYER_ENTITY) {
      const rows = before === undefined
        ? selectHistory.all(ownerId, playerId, entityId, limit)
        : selectHistoryBefore.all(ownerId, playerId, entityId, BigInt(before), limit);
      return (rows as HistoryRow[]).map(historyEntryOf);
    },
    async purchases(ownerId, playerId, entityId = PLAYER_ENTITY) {
      type Row = { item: string; period: string; count: number | bigint; updated_at: string };
      return (selectCounts.all(ownerId, playerId, entityId) as Row[]).map((row) => ({
        item: row.item,
        period: row.period,
        count: Number(row.count),
        updatedAt: row.updated_at,
      }));
    },
    async deleteAll(ownerId, playerId, deletion) {
      transaction(db, () => {
        owned(deletion);
        removeAll.forEach((statement) => statement.run(ownerId, playerId));
        // Every offer the player sent or received: the other side sees it gone.
        removeTrades.run(ownerId, playerId, playerId);
        removeTradeCounts.run(ownerId, playerId);
        // A transaction the orders were paid with stays used, in every scope of the project: only its mark is kept
        // (`TransactionMarker`, under the project's ledger).
        for (const row of selectPaidTransactions.all(ownerId, playerId) as { provider: string; transaction_id: string }[]) {
          insertMark.run(...ledgerMark(ownerId, row.provider, row.transaction_id));
        }
        removeOrders.run(ownerId, playerId);
      });
    },
    async createOrder(ownerId, playerId, order, options) {
      const { at, generation } = options;
      return transaction(db, (): OrderCreateResult => {
        fenced(ownerId, options);
        ordersNotLate(ownerId, playerId, generation);
        const cutoff = new Date(Date.parse(at) - ORDER_PENDING_MS).toISOString();
        const open = Number((countPending.get({ owner: ownerId, player: playerId, cutoff, generation: generation ?? null }) as { n: number | bigint }).n);
        if (open >= options.maxPending) return { ok: false, reason: "pending_limit", limit: options.maxPending };
        if (options.productLimit !== undefined) {
          const held = sumBoughtOrWaiting.get({
            owner: ownerId,
            player: playerId,
            product: order.product,
            cutoff,
            heldCutoff: new Date(Date.parse(at) - ORDER_HELD_MS).toISOString(),
            held: JSON.stringify(options.heldProviders ?? []),
            generation: generation ?? null,
          }) as { n: number | bigint };
          if (Number(held.n) + order.quantity > options.productLimit) return { ok: false, reason: "product_limit", limit: options.productLimit };
        }
        const row = newStoredOrder(order, playerId, options);
        putOrder(ownerId, row);
        return { ok: true, order: publicOrder(row) };
      });
    },
    async updateOrder(ownerId, playerId, id, change, options) {
      return transaction(db, () => {
        fenced(ownerId, options);
        const row = selectOrder.get(ownerId, id) as OrderRow | undefined;
        if (!row || row.player_id !== playerId) return null;
        const found = storedOrderOf(row);
        if (options.generation !== undefined && isNewerGeneration(found.generation, options.generation)) throw new FencedError();
        if (found.state !== "pending" || (options.generation !== undefined && found.generation !== options.generation)) return null;
        const updated = changedOrder(found, change, options);
        putOrder(ownerId, updated);
        return publicOrder(updated);
      });
    },
    async dropOrder(ownerId, playerId, id, fence) {
      return transaction(db, () => {
        fenced(ownerId, fence);
        return Number(dropPendingOrder.run({ owner: ownerId, player: playerId, id, generation: fence.generation ?? null }).changes) > 0;
      });
    },
    async recordPayment(ownerId, playerId, id, payment, options) {
      return transaction(db, (): OrderPaymentResult => {
        fenced(ownerId, options);
        const reads = orderReads(ownerId, playerId, options.generation);
        const byId = reads.byId(id);
        const byTransaction = byId ? reads.byTransaction(byId.provider, payment.transactionId) : null;
        const marked = byId !== null && byTransaction === null && reads.marked(byId.provider, payment.transactionId);
        const plan = planPayment({ byId, byTransaction, marked }, payment, { playerId, ...options });
        if ("refused" in plan) return plan.refused;
        if ("same" in plan) return { ok: true, order: plan.same };
        putOrder(ownerId, plan.write);
        return { ok: true, order: publicOrder(plan.write) };
      });
    },
    async orders(ownerId, playerId, { at, limit, id }) {
      if (id !== undefined) {
        const row = selectOrder.get(ownerId, id) as OrderRow | undefined;
        return row && row.player_id === playerId ? [publicOrder(storedOrderOf(row), at)] : [];
      }
      return (selectPlayerOrders.all({ owner: ownerId, player: playerId, limit: limit ?? -1 }) as OrderRow[]).map((r) => publicOrder(storedOrderOf(r), at));
    },
    async ordersOf(ownerId, filter) {
      const { id, transactionId, provider } = filter;
      if (id !== undefined || (transactionId !== undefined && provider !== undefined)) {
        const row = (id !== undefined ? selectOrder.get(ownerId, id) : selectOrderByTransaction.get(ownerId, provider as string, transactionId as string)) as OrderRow | undefined;
        const found = row ? storedOrderOf(row) : null;
        return found && matchesFilter(found, filter) ? [orderRecord(found, filter.at)] : [];
      }
      const select = filter.state === "paid" ? selectOwnerPaidOrders : selectOwnerOrders;
      const rows = select.all({
        owner: ownerId,
        state: filter.state ?? null,
        cutoff: new Date(Date.parse(filter.at) - ORDER_PENDING_MS).toISOString(),
        provider: provider ?? null,
        tx: transactionId ?? null,
        player: filter.playerId ?? null,
        beforeAt: filter.before?.createdAt ?? null,
        beforeId: filter.before?.id ?? null,
        limit: filter.limit,
      }) as OrderRow[];
      return rows.map((row) => orderRecord(storedOrderOf(row), filter.at));
    },
    async bought(ownerId, playerId, product) {
      return Number((sumBought.get({ owner: ownerId, player: playerId, product, generation: null }) as { n: number | bigint }).n);
    },
    async setFulfillment(ownerId, playerId, id, fulfillment, fence) {
      const changed = setOrderFulfillment.run({
        owner: ownerId,
        player: playerId,
        id,
        receipt: fulfillment?.receipt ?? null,
        due: fulfillment?.dueAt ?? null,
        generation: fence?.generation ?? null,
      }).changes;
      return Number(changed) > 0;
    },
    async fulfillmentsDue(at, leaseUntil, limit, options = {}) {
      const rows = takeFulfillments.all({
        at,
        lease: leaseUntil,
        limit,
        perOwner: options.perOwner ?? limit,
        only: options.only ? JSON.stringify(options.only) : null,
        except: JSON.stringify(options.except ?? []),
      }) as {
        owner_id: string;
        player_id: string;
        id: string;
        provider: string;
        created_at: string;
        fulfill_receipt: string;
      }[];
      // RETURNING gives no order.
      return rows
        .map((row) => ({ ownerId: row.owner_id, playerId: row.player_id, id: row.id, provider: row.provider, createdAt: row.created_at, receipt: row.fulfill_receipt }))
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    },
    async findOrder(ownerId, key, at) {
      const row = ("id" in key ? selectOrder.get(ownerId, key.id) : selectOrderByTransaction.get(ownerId, key.provider, key.transactionId)) as OrderRow | undefined;
      return row ? { ...publicOrder(storedOrderOf(row), at), playerId: row.player_id } : null;
    },
    // One transaction: no grant of the transaction runs between the look and the mark.
    async noteRefund(ownerId, provider, transactionId, at) {
      return transaction(db, () => {
        const row = selectOrderByTransaction.get(ownerId, provider, transactionId) as OrderRow | undefined;
        if (row) return { ...publicOrder(storedOrderOf(row), at), playerId: row.player_id };
        insertMark.run(...ledgerMark(ownerId, provider, transactionId));
        return null;
      });
    },
    async deleteEntity(ownerId, playerId, entityId) {
      if (entityId !== PLAYER_ENTITY) transaction(db, () => removeEntity.forEach((statement) => statement.run(ownerId, playerId, entityId)));
    },
    async deleteWrittenBy(ownerId, playerId, writeId, entityId = PLAYER_ENTITY) {
      transaction(db, () => {
        removeInstancesWrittenBy.run({ owner: ownerId, player: playerId, entity: entityId, write: writeId });
        removeWrittenBy.forEach((statement) => statement.run(ownerId, playerId, entityId, writeId));
        // Trades are the player's own: offers either way this write made or changed last, and its daily counts.
        if (entityId === PLAYER_ENTITY && writeId !== "") {
          removeTradesWrittenBy.run({ owner: ownerId, player: playerId, write: writeId });
          removeTradeCountsWrittenBy.run(ownerId, playerId, writeId);
          removeOrdersWrittenBy.run(ownerId, playerId, writeId);
        }
      });
    },
  };
}

/** A refusal of `applyInventory` as a store answers it. */
function inventoryRefusal(refusal: InventoryRefusal | ClaimRefusal): InventoryApplyResult {
  const { refused, ...rest } = refusal;
  return { ok: false, reason: refused, ...rest } as InventoryApplyResult;
}

/**
 * Inventories in memory: for tests, and for an app that was given no store. `registry`: the memory registry of
 * entities it shares its one step with (`WriteFence.registered`); without one, no entity is registered. `friends`:
 * the memory friend store a trade reads (and brings kept blocks back in) in the same step; without one, every trade
 * method throws: a trade that cannot see blocks is never made.
 */
export function createMemoryInventoryStore(registry?: MemoryEntityStore, friends?: MemoryFriendStore): InventoryStore {
  type Holder = { ownerId: string; playerId: string; entityId: string; generation: string; writeId: string };
  type Row = InventoryStack & Holder;
  type Entry = InventoryHistoryEntry & Holder;
  type Count = InventoryPurchaseCount & Holder;
  type Instance = InventoryInstance & Holder & { item: string };
  type Claim = SeasonClaimRecord & Holder;
  /** `writeId`: the write that changed it last; `offerWriteId`: the one that made it (the sender's). */
  type Trade = TradeOffer & { ownerId: string; generation: string; writeId: string; offerWriteId: string };
  type Sent = { ownerId: string; playerId: string; item: string; day: string; amount: number; generation: string; writeId: string };
  const definitionsOf = new Map<string, string>();
  const calendarOf = new Map<string, string>();
  let rows: Row[] = [];
  let entries: Entry[] = [];
  let counts: Count[] = [];
  let instances: Instance[] = [];
  let claims: Claim[] = [];
  let trades: Trade[] = [];
  let sentCounts: Sent[] = [];
  /** Payment orders, of every player of every owner. */
  let orders: (StoredOrder & { ownerId: string })[] = [];
  /** By `${ownerId}\n${orderId}`: what `setFulfillment` keeps on an order, read only while that order is there. */
  const owedFulfillments = new Map<string, { receipt: string; dueAt: string }>();
  /**
   * What deleted accounts' orders and early refunds left (`TransactionMarker`): owner (the ledger's key since marks are
   * per project, `transactionLedgerOf`; the owner's own before), provider and mark, one line each.
   */
  const marks = new Set<string>();
  const markKey = (ownerId: string, provider: string, transactionId: string) =>
    `${ownerId}\n${provider}\n${TEST_TRANSACTION_MARKER(ownerId, provider, transactionId)}`;
  const ledgerMarkKey = (ownerId: string, provider: string, transactionId: string) => markKey(transactionLedgerOf(ownerId).key, provider, transactionId);
  const orderReads = (ownerId: string, playerId: string, generation: string | undefined) => ({
    byId: (id: string) => orders.find((o) => o.ownerId === ownerId && o.id === id) ?? null,
    byTransaction: (provider: string, transactionId: string) =>
      orders.find((o) => o.ownerId === ownerId && o.provider === provider && o.transactionId === transactionId) ?? null,
    marked: (provider: string, transactionId: string) => {
      const { prefix } = transactionLedgerOf(ownerId);
      return (
        marks.has(markKey(ownerId, provider, transactionId)) ||
        marks.has(ledgerMarkKey(ownerId, provider, transactionId)) ||
        (prefix !== null && orders.some((o) => o.ownerId !== ownerId && o.ownerId.startsWith(prefix) && o.provider === provider && o.transactionId === transactionId))
      );
    },
    bought: (product: string) =>
      orders
        .filter((o) => o.ownerId === ownerId && o.playerId === playerId && o.product === product && (generation === undefined || o.generation === generation) && countsTowardLimit(o))
        .reduce((sum, o) => sum + o.quantity, 0),
  });
  const putOrder = (ownerId: string, row: StoredOrder) => {
    orders = orders.filter((o) => o.ownerId !== ownerId || o.id !== row.id);
    orders.push({ ...row, ownerId });
  };
  /** A holder's instances of `items` (all when left out), ordered by item, then created, then id (by bytes). */
  const instancesOf = (ownerId: string, playerId: string, entityId: string, items?: Set<string>) =>
    instances
      .filter((i) => at(ownerId, playerId, entityId)(i) && (items === undefined || items.has(i.item)))
      .sort((a, b) => byteOrder(a.item, b.item) || byteOrder(a.createdAt, b.createdAt) || byteOrder(a.id, b.id));
  const instanceOf = ({ id, data, version, bound, createdAt, heldUntil }: Instance): InventoryInstance =>
    heldUntil === undefined ? { id, data, version, bound, createdAt } : { id, data, version, bound, createdAt, heldUntil };
  /** A stack as listed: the held fields only while some of it is held (as stored). */
  const stackOf = ({ item, count, updatedAt, expiresAt, held, heldUntil }: Row): InventoryStack =>
    held && heldUntil ? { item, count, updatedAt, expiresAt, held, heldUntil } : { item, count, updatedAt, expiresAt };
  let nextId = 1;
  const at = (ownerId: string, playerId: string, entityId: string) => (r: Holder) => r.ownerId === ownerId && r.playerId === playerId && r.entityId === entityId;
  const of = (ownerId: string, playerId: string, entityId: string) => rows.filter(at(ownerId, playerId, entityId));
  /** Every row of the root (and of one entity under it): what a deletion removes. */
  const under = (ownerId: string, playerId: string, entityId?: string) => (r: Holder) =>
    r.ownerId === ownerId && r.playerId === playerId && (entityId === undefined || r.entityId === entityId);
  /** The holder's newest MAX_INVENTORY_HISTORY entries, within INVENTORY_HISTORY_DAYS of `when`. */
  const prune = (ownerId: string, playerId: string, entityId: string, when: string) => {
    const cutoff = historyCutoff(when, INVENTORY_HISTORY_DAYS);
    const mine = entries.filter(at(ownerId, playerId, entityId));
    const keep = new Set(mine.slice(-MAX_INVENTORY_HISTORY).filter((e) => e.at >= cutoff));
    entries = entries.filter((e) => !mine.includes(e) || keep.has(e));
  };
  const record = (holder: Holder, when: string, actor: InventoryActor, draft: InventoryHistoryDraft) =>
    entries.push({ ...holder, id: String(nextId++), at: when, actor, ...draft });

  // Trades: in the same step as the friend rows they read (`friends`), which are this process's too.
  const view = (): MemoryFriendView => {
    if (!friends) throw new Error("trades in memory need the memory friend store they read blocks from");
    return friends.view;
  };
  const offerOf = ({ id, from, to, give, want, state, createdAt, expiresAt, settledAt }: Trade, when?: string): TradeOffer => {
    const offer: TradeOffer = { id, from, to, give, want, state, createdAt, expiresAt, settledAt };
    return when === undefined ? offer : { ...offer, state: tradeStateAt(offer, when) };
  };
  const blockedBetween = (ownerId: string, a: string, b: string) => view().stateOf(ownerId, a, b) === "blocked" || view().stateOf(ownerId, b, a) === "blocked";
  /** The receiver's own block of the sender: the one thing that hides an offer from its receiver. */
  const receiverBlocks = (t: Trade) => view().stateOf(t.ownerId, t.to, t.from) === "blocked";
  const mayTrade = (ownerId: string, a: string, b: string, rules: TradeRules) =>
    !blockedBetween(ownerId, a, b) && (rules.with === "anyone" || (view().stateOf(ownerId, a, b) === "friends" && view().stateOf(ownerId, b, a) === "friends"));
  /** Newest first: by when made, then id (by bytes). */
  const newestFirst = (a: Trade, b: Trade) => byteOrder(b.createdAt, a.createdAt) || byteOrder(b.id, a.id);
  /** The open offers a receiver sees, newest first: not from a sender they blocked, the newest MAX_RECEIVED_OFFERS. */
  const seenOpen = (ownerId: string, to: string, when: string) =>
    trades
      .filter((t) => t.ownerId === ownerId && t.to === to && t.state === "open" && t.expiresAt > when && !receiverBlocks(t))
      .sort(newestFirst)
      .slice(0, MAX_RECEIVED_OFFERS);
  const seenBy = (t: Trade, when: string) => !receiverBlocks(t) && (tradeStateAt(t, when) !== "open" || seenOpen(t.ownerId, t.to, when).includes(t));
  const ended = (t: Trade) => t.settledAt ?? t.expiresAt;
  /** Newest settled (or expired) first: by when, then id (by bytes). */
  const newestEnded = (a: Trade, b: Trade) => byteOrder(ended(b), ended(a)) || byteOrder(b.id, a.id);
  /** Each player's offers ended `TRADE_KEEP_DAYS` ago, and their sent ones beyond the newest `MAX_SETTLED_OFFERS_KEPT`. */
  const pruneTrades = (ownerId: string, players: string[], when: string) => {
    const cutoff = historyCutoff(when, TRADE_KEEP_DAYS);
    const gone = new Set<Trade>();
    for (const player of players) {
      for (const t of trades) if (t.ownerId === ownerId && (t.from === player || t.to === player) && ended(t) < cutoff) gone.add(t);
      const sent = trades
        .filter((t) => t.ownerId === ownerId && t.from === player && !((t.state === "open" || t.state === "pending_approval") && t.expiresAt > when))
        .sort(newestEnded);
      for (const t of sent.slice(MAX_SETTLED_OFFERS_KEPT)) gone.add(t);
    }
    if (gone.size > 0) trades = trades.filter((t) => !gone.has(t));
  };
  // A block or an unfriend in the friend store cancels the player's offers in the same step (`FriendStore`).
  if (friends) {
    friends.view.endOffers = (ownerId, from, to, { at: when, generation, writeId }) => {
      trades = trades.map((t) =>
        t.ownerId === ownerId && t.from === from && t.to === to && (t.state === "open" || t.state === "pending_approval") && t.expiresAt > when &&
        (generation === undefined || t.generation === generation)
          ? { ...t, state: "cancelled", settledAt: when, writeId: writeId || t.writeId }
          : t
      );
    };
  }
  const holdingOf = (ownerId: string, playerId: string, generation: string | undefined, offer: Pick<TradeOffer, "give" | "want">, day: string): TradeHolding => {
    const ours = (r: Holder) => r.ownerId === ownerId && r.playerId === playerId && r.entityId === PLAYER_ENTITY && (generation === undefined || r.generation === generation);
    const lines = [...offer.give, ...offer.want];
    const ids = new Set(lines.flatMap((l) => ("instance" in l ? [l.instance] : [])));
    const mine = instances.filter(ours);
    const named = mine.filter((i) => ids.has(i.id));
    const items = new Set([...lines.flatMap((l) => ("amount" in l ? [l.item] : [])), ...named.map((i) => i.item)]);
    return {
      stacks: new Map(rows.filter((r) => ours(r) && items.has(r.item)).map((r) => [r.item, { count: r.count, held: r.held ?? 0, heldUntil: r.heldUntil ?? null }])),
      instances: new Map(named.map((i) => [i.id, { item: i.item, version: i.version, bound: i.bound, heldUntil: i.heldUntil ?? null, data: i.data }])),
      instanceCount: mine.length,
      sentToday: new Map(sentCounts.filter((c) => ours({ ...c, entityId: PLAYER_ENTITY }) && c.day === day).map((c) => [c.item, c.amount])),
    };
  };
  const writeSide = (ownerId: string, playerId: string, side: TradeSidePlan, received: { id: string; heldUntil: string | null }[], fence: WriteFence, when: string, actor: "player" | "server", day: string) => {
    const holder = (r: Holder) => r.ownerId === ownerId && r.playerId === playerId && r.entityId === PLAYER_ENTITY;
    const stamp = (row?: Holder) => ({ generation: fence.generation ?? row?.generation ?? "", writeId: fence.writeId ?? row?.writeId ?? "" });
    for (const s of side.stacks) {
      const row = rows.find((r) => holder(r) && r.item === s.item);
      rows = rows.filter((r) => r !== row);
      const hold = s.held > 0 && s.heldUntil !== null ? { held: s.held, heldUntil: s.heldUntil } : {};
      if (s.count > 0) rows.push({ ownerId, playerId, entityId: PLAYER_ENTITY, item: s.item, count: s.count, updatedAt: when, expiresAt: null, ...hold, ...stamp(row) });
      // A stack's instances of an older generation are none of this one's: they go before this side's arrive.
      const generation = fence.generation;
      if (generation !== undefined) instances = instances.filter((i) => !holder(i) || i.item !== s.item || !isNewerGeneration(generation, i.generation));
    }
    for (const r of received) {
      instances = instances.map((i) => {
        if (i.ownerId !== ownerId || i.entityId !== PLAYER_ENTITY || i.id !== r.id) return i;
        const { heldUntil: _, ...rest } = i;
        return { ...rest, playerId, ...stamp(), ...(r.heldUntil !== null ? { heldUntil: r.heldUntil } : {}) };
      });
    }
    const h: Holder = { ownerId, playerId, entityId: PLAYER_ENTITY, ...stamp() };
    for (const draft of side.history) record(h, when, actor, draft);
    for (const { item, amount } of side.sent) {
      sentCounts = sentCounts.filter((c) => !(c.ownerId === ownerId && c.playerId === playerId && c.item === item));
      sentCounts.push({ ownerId, playerId, item, day, amount, ...stamp() });
    }
    prune(ownerId, playerId, PLAYER_ENTITY, when);
  };
  return {
    async offerTrade(ownerId, offer, options) {
      const { rules } = options;
      const friendsOf = view();
      // No await from here on: the whole offer is one step.
      if ((definitionsOf.get(ownerId) ?? null) !== options.definitions) return { ok: false, reason: "definitions_changed" };
      if (options.subject !== undefined) friendsOf.bringBack(ownerId, offer.to, offer.from, options.subject, offer.createdAt);
      if (friendsOf.stateOf(ownerId, offer.from, offer.to) === "blocked") return { ok: false, reason: "trade_refused" };
      if (rules.with === "friends" && !mayTrade(ownerId, offer.from, offer.to, rules)) return { ok: false, reason: "trade_refused" };
      const open = trades.filter(
        (t) =>
          t.ownerId === ownerId &&
          t.from === offer.from &&
          (t.state === "open" || t.state === "pending_approval") &&
          t.expiresAt > offer.createdAt &&
          (options.generation === undefined || t.generation === options.generation)
      );
      if (open.length >= rules.maxOpenOffers) return { ok: false, reason: "open_offer_limit" };
      if (open.filter((t) => t.to === offer.to).length >= rules.maxOffersPerPair) return { ok: false, reason: "pair_offer_limit" };
      const give = offeredLines(offer.give, holdingOf(ownerId, offer.from, options.generation, { give: offer.give, want: [] }, rules.day), rules, offer.createdAt);
      if (!give) return { ok: false, reason: "trade_unavailable" };
      const made: TradeOffer = { ...offer, give, state: "open", settledAt: null };
      trades.push({ ...made, ownerId, generation: options.generation ?? "", writeId: options.writeId ?? "", offerWriteId: options.writeId ?? "" });
      pruneTrades(ownerId, [offer.from, offer.to], offer.createdAt);
      return { ok: true, offer: made };
    },
    async findTrade(ownerId, id) {
      const found = trades.find((t) => t.ownerId === ownerId && t.id === id);
      return found ? offerOf(found) : null;
    },
    async trades(ownerId, playerId, { at: when, settled, all }) {
      // Without the friend store no offer was ever made (`offerTrade` refuses): there is nothing to list.
      if (!friends) return { incoming: [], outgoing: [], settled: [] };
      const live = (t: Trade) => (t.state === "open" || t.state === "pending_approval") && t.expiresAt > when;
      const own = trades.filter((t) => t.ownerId === ownerId);
      const outgoing = own.filter((t) => t.from === playerId && live(t)).sort(newestFirst);
      const seen = seenOpen(ownerId, playerId, when);
      // With `all` (the export), every offer naming the player; otherwise only what their own block leaves.
      const incoming = own
        .filter((t) => t.to === playerId && live(t) && (all || (!receiverBlocks(t) && (t.state !== "open" || seen.includes(t)))))
        .sort(newestFirst);
      const rest = own
        .filter((t) => (t.from === playerId || (t.to === playerId && (all || t.state === "done" || !receiverBlocks(t)))) && !live(t))
        .sort(newestEnded)
        .slice(0, all ? undefined : settled);
      return { incoming: incoming.map((t) => offerOf(t, when)), outgoing: outgoing.map((t) => offerOf(t, when)), settled: rest.map((t) => offerOf(t, when)) };
    },
    async settleTrade(ownerId, id, options) {
      const { rules, at: when } = options;
      const friendsOf = view();
      // No await from here on: the whole trade, over both players, is one step.
      if ((definitionsOf.get(ownerId) ?? null) !== options.definitions) return { ok: false, reason: "definitions_changed" };
      let t = trades.find((x) => x.ownerId === ownerId && x.id === id);
      if (!t) return { ok: false, reason: "not_found" };
      if (options.other.generation !== undefined && t.generation !== options.other.generation) return { ok: false, reason: "not_found" };
      if (options.as !== null && t.to === options.as && options.subject !== undefined) {
        // The sender's kept block of the receiver's account comes back, and cancels their offers (this one too).
        friendsOf.bringBack(ownerId, t.from, t.to, options.subject, when);
        t = trades.find((x) => x.ownerId === ownerId && x.id === id) as Trade;
      }
      const state = tradeStateAt(t, when);
      if (options.as !== null) {
        if (t.to !== options.as) return { ok: false, reason: "not_found" };
        if (!seenBy(t, when)) return { ok: false, reason: "not_found" };
        if (state !== "open") return { ok: false, reason: "trade_closed", state };
      } else if (state !== "pending_approval") {
        return { ok: false, reason: "trade_closed", state };
      }
      if (!mayTrade(ownerId, t.from, t.to, rules)) return { ok: false, reason: "trade_refused" };
      const offer = offerOf(t);
      const plan = planTrade(offer, holdingOf(ownerId, t.from, options.other.generation, offer, rules.day), holdingOf(ownerId, t.to, options.generation, offer, rules.day), rules, when);
      if (!plan.ok) return plan;
      const writeId = options.writeId ?? t.writeId;
      if (options.approval && options.as !== null) {
        // It waits its own window from the accept, never only what was left of the offer's time.
        const expiresAt = approvalExpiry(when, rules);
        trades = trades.map((x) => (x === t ? { ...x, state: "pending_approval", expiresAt, writeId } : x));
        pruneTrades(ownerId, [t.from, t.to], when);
        return { ok: true, offer: { ...offer, state: "pending_approval", expiresAt } };
      }
      const actor = options.as === null ? "server" : "player";
      writeSide(ownerId, t.from, plan.from, plan.moves.filter((m) => m.to === "from"), options.other, when, actor, rules.day);
      writeSide(ownerId, t.to, plan.to, plan.moves.filter((m) => m.to === "to"), options, when, actor, rules.day);
      trades = trades.map((x) => (x === t ? { ...x, state: "done", settledAt: when, writeId } : x));
      pruneTrades(ownerId, [t.from, t.to], when);
      return { ok: true, offer: { ...offer, state: "done", settledAt: when } };
    },
    async endTrade(ownerId, id, options) {
      const { at: when } = options;
      const t = trades.find((x) => x.ownerId === ownerId && x.id === id);
      if (!t) return { ok: false, reason: "not_found" };
      const state = tradeStateAt(t, when);
      let ended: "cancelled" | "declined";
      if (options.as === null) {
        if (state !== "pending_approval") return { ok: false, reason: "trade_closed", state };
        ended = "declined";
      } else if (t.from === options.as) {
        if (options.generation !== undefined && t.generation !== options.generation) return { ok: false, reason: "not_found" };
        ended = "cancelled";
      } else if (t.to === options.as && seenBy(t, when)) {
        ended = "declined";
      } else {
        return { ok: false, reason: "not_found" };
      }
      if (state !== "open" && state !== "pending_approval") return { ok: false, reason: "trade_closed", state };
      trades = trades.map((x) => (x === t ? { ...x, state: ended, settledAt: when, writeId: options.writeId ?? x.writeId } : x));
      pruneTrades(ownerId, [t.from, t.to], when);
      return { ok: true, offer: { ...offerOf(t), state: ended, settledAt: when } };
    },
    async tradeCounts(ownerId, playerId) {
      return sentCounts
        .filter((c) => c.ownerId === ownerId && c.playerId === playerId)
        .sort((a, b) => byteOrder(a.item, b.item))
        .map(({ item, day, amount }) => ({ item, day, amount }));
    },
    async getDefinitions(ownerId) {
      return definitionsOf.get(ownerId) ?? null;
    },
    async getSeasons(ownerId) {
      return calendarOf.get(ownerId) ?? null;
    },
    async setSeasons(ownerId, calendar, { expected, definitions, moves, pruned }) {
      if ((calendarOf.get(ownerId) ?? null) !== expected || (definitionsOf.get(ownerId) ?? null) !== definitions) return false;
      if (calendar === null) calendarOf.delete(ownerId);
      else calendarOf.set(ownerId, calendar);
      for (const { items, from, to } of moves) {
        rows = rows.map((r) => (r.ownerId === ownerId && items.includes(r.item) && r.expiresAt === from ? { ...r, expiresAt: to } : r));
      }
      // Seasons removed once their claims closed: every claim of them, of every holder of the owner, goes.
      claims = claims.filter((c) => c.ownerId !== ownerId || !pruned.includes(c.season));
      return true;
    },
    async setDefinitions(ownerId, definitions, stacks, expected, when = new Date().toISOString()) {
      if (expected !== undefined && (definitionsOf.get(ownerId) ?? null) !== expected) return false;
      if (definitions === null) definitionsOf.delete(ownerId);
      else definitionsOf.set(ownerId, definitions);
      const removed = (r: { ownerId: string; item: string }) =>
        r.ownerId === ownerId && ("keepOnly" in stacks ? !stacks.keepOnly.includes(r.item) : stacks.remove.includes(r.item));
      const gone = rows.filter(removed).sort((a, b) => byteOrder(a.playerId, b.playerId) || byteOrder(a.entityId, b.entityId) || byteOrder(a.item, b.item));
      const holders = new Map<string, Holder>();
      for (const row of gone) {
        const holder = { ownerId, playerId: row.playerId, entityId: row.entityId, generation: row.generation, writeId: "" };
        // An instanced stack: one entry per instance, naming it.
        const units = instancesOf(ownerId, row.playerId, row.entityId, new Set([row.item]));
        const drafts = units.length > 0
          ? units.map((i) => ({ op: "removed" as const, item: row.item, delta: -1, instance: i.id, count: 0, expiresAt: null, ref: null }))
          : [removedEntry(row, when)].flatMap((e) => (e ? [e] : []));
        for (const draft of drafts) record(holder, when, "admin", draft);
        if (drafts.length > 0) holders.set(`${row.playerId}\n${row.entityId}`, holder);
      }
      rows = rows.filter((r) => !removed(r));
      instances = instances.filter((i) => !removed(i));
      counts = counts.filter((c) => !removed(c));
      for (const holder of holders.values()) prune(ownerId, holder.playerId, holder.entityId, when);
      return true;
    },
    async list(ownerId, playerId, entityId = PLAYER_ENTITY) {
      const units = instancesOf(ownerId, playerId, entityId);
      return of(ownerId, playerId, entityId)
        .sort((a, b) => byteOrder(a.item, b.item))
        .map((row) => {
          const mine = units.filter((i) => i.item === row.item).map(instanceOf);
          return mine.length > 0 ? { ...stackOf(row), instances: mine } : stackOf(row);
        });
    },
    async entities(ownerId, playerId) {
      const all = [...rows, ...instances, ...entries, ...counts, ...claims].filter(under(ownerId, playerId));
      return [...new Set(all.map((r) => r.entityId))].sort(byteOrder);
    },
    async apply(ownerId, playerId, given, options, entityId = PLAYER_ENTITY): Promise<InventoryApplyResult> {
      const { at: when, definitions, generation, writeId, actor, claim } = options;
      if (claim && given.length > 0) throw new Error("a claim decides its own operations");
      // No await from here on: the whole change is one step.
      if (options.registered && !registry?.peek(ownerId, playerId, entityId)) throw new EntityGoneError();
      if ((definitionsOf.get(ownerId) ?? null) !== definitions) return { ok: false, reason: "definitions_changed" };
      if (options.seasons !== undefined && (calendarOf.get(ownerId) ?? null) !== options.seasons) return { ok: false, reason: "definitions_changed" };
      // Another generation's stack, purchase count, instance or claim is none to build on (`WriteFence`): it counts as nothing.
      const ours = (r: Holder) => generation === undefined || r.generation === generation;
      // One of a newer generation means this write is late: the id was deleted, and its new account wrote since.
      const notLate = <T extends Holder>(found: T[]): T[] => {
        if (generation !== undefined && found.some((r) => isNewerGeneration(r.generation, generation))) throw new FencedError();
        return found;
      };
      let operations = given;
      let records: SeasonTierClaim[] | undefined;
      if (claim) {
        // What is left to claim, decided against the claims and the pass in this step: never claimed twice.
        const mine = notLate(claims.filter((c) => at(ownerId, playerId, entityId)(c) && c.season === claim.season)).filter(ours);
        const pass = notLate(of(ownerId, playerId, entityId).filter((r) => r.item === claim.pass.item)).find(ours);
        const decided = decideClaim(claim, new Set(mine.map((c) => claimKey(c.tier, c.track))), passHeld(pass?.expiresAt, when, claim.pass.endsAt));
        if (!("ok" in decided)) return inventoryRefusal(decided);
        if (decided.records.length === 0) return { ok: true, stacks: [], claimed: [] };
        operations = decided.operations;
        records = decided.records;
      }
      // An order and its grant (or a refund and what it takes back): decided in this step too.
      const step = orderStepOf(options);
      let orderWrite: ((history: InventoryHistoryDraft[]) => StoredOrder) | undefined;
      if (step) {
        if (entityId !== PLAYER_ENTITY || claim) throw new Error("an order is the player's own, and no claim");
        const plan = decideOrder(step, orderReads(ownerId, playerId, generation), { playerId, at: when, operations, limit: options.productLimit, generation, writeId });
        if ("refused" in plan) return plan.refused;
        operations = plan.operations;
        orderWrite = plan.write;
      }
      checkDistinctItems(operations);
      const named = instancesNamedBy(operations);
      const mine = instances.filter((i) => at(ownerId, playerId, entityId)(i) && ours(i));
      const found = notLate(instances.filter((i) => at(ownerId, playerId, entityId)(i) && named.ids.includes(i.id))).filter(ours);
      const touched = new Set([...itemsTouchedBy(operations), ...found.map((i) => i.item)]);
      const stored = notLate(of(ownerId, playerId, entityId).filter((r) => touched.has(r.item)));
      const own = new Map(stored.filter(ours).map((r) => [r.item, r]));
      const bought = notLate(counts.filter((c) => at(ownerId, playerId, entityId)(c))).filter(ours);
      const result = applyInventory(
        operations,
        own,
        when,
        new Map(bought.map((c) => [c.item, c])),
        { found: new Map(found.map((i) => [i.id, { item: i.item, version: i.version, heldUntil: i.heldUntil ?? null }])), count: mine.length },
        undefined,
        { player: actor === "player" }
      );
      if (!("ok" in result)) return inventoryRefusal(result);
      // A paid rename, before anything of the inventory is written: refused, it leaves nothing changed.
      if (options.rename) {
        if (entityId !== PLAYER_ENTITY || claim || step) throw new Error("a paid rename is paid from the player's own inventory, with no claim or order");
        const { entityId: renamed, name, naming } = options.rename;
        if (!registry?.renameNow(ownerId, playerId, renamed, name, { generation, writeId }, naming)) throw new EntityGoneError();
      }
      // What ran out long enough ago goes with this write; a run-out item it touches is written again below.
      const cutoff = runOutCutoff(when);
      rows = rows.filter((r) => !at(ownerId, playerId, entityId)(r) || r.expiresAt === null || r.expiresAt > cutoff);
      const stacks = result.counts.map(({ item, after, expiresAt, changed, held }): InventoryStack => {
        const row = own.get(item);
        if (!changed) return { item, count: after, updatedAt: row?.updatedAt ?? when, expiresAt };
        const replaced = stored.find((r) => r.item === item);
        rows = rows.filter((r) => r !== replaced);
        // What is still held keeps its time; once nothing is, the time goes too.
        const hold = held > 0 && row?.heldUntil ? { held, heldUntil: row.heldUntil } : {};
        if (after > 0) {
          const stamp = { generation: generation ?? row?.generation ?? "", writeId: writeId ?? row?.writeId ?? "" };
          rows.push({ ownerId, playerId, entityId, item, count: after, updatedAt: when, expiresAt, ...hold, ...stamp });
        }
        return { item, count: after, updatedAt: when, expiresAt, ...hold };
      });
      const changes = result.instances;
      const holderOf = at(ownerId, playerId, entityId);
      // A stack's instances of an older generation are none of this one's: they go when it writes the stack.
      if (generation !== undefined) {
        instances = instances.filter((i) => !holderOf(i) || !changes.items.includes(i.item) || !isNewerGeneration(generation, i.generation));
      }
      const consumed = new Set(changes.consumed);
      instances = instances.filter((i) => !holderOf(i) || !consumed.has(i.id));
      for (const u of changes.updated) {
        instances = instances.map((i) =>
          holderOf(i) && i.id === u.id
            ? { ...i, data: u.data ?? i.data, bound: u.bound ?? i.bound, version: u.version, generation: generation ?? i.generation, writeId: writeId ?? i.writeId }
            : i
        );
      }
      for (const { id, item, data } of changes.created) {
        const stamp = { generation: generation ?? own.get(item)?.generation ?? "", writeId: writeId ?? "" };
        instances.push({ ownerId, playerId, entityId, id, item, data, version: 1, bound: false, createdAt: when, ...stamp });
      }
      // An update changes the stack, not its count: the row is stamped with the write, so it goes with that write.
      for (const item of changes.updatedItems) {
        rows = rows.map((r) => (holderOf(r) && r.item === item ? { ...r, generation: generation ?? r.generation, writeId: writeId ?? r.writeId } : r));
      }
      const holder: Holder = { ownerId, playerId, entityId, generation: generation ?? "", writeId: writeId ?? "" };
      for (const tally of result.purchases) {
        counts = counts.filter((c) => !at(ownerId, playerId, entityId)(c) || c.item !== tally.item);
        counts.push({ ...holder, ...tally, updatedAt: when });
      }
      for (const draft of result.history) record(holder, when, actor, draft);
      for (const { tier, track } of records ?? []) {
        // Only a claim of another generation is ever in the way (this one's were decided unclaimed): it is replaced.
        const season = claim?.season ?? "";
        claims = claims.filter((c) => !at(ownerId, playerId, entityId)(c) || c.season !== season || c.tier !== tier || c.track !== track);
        claims.push({ ...holder, season, tier, track, claimedAt: when });
      }
      prune(ownerId, playerId, entityId, when);
      const ordered = orderWrite ? orderWrite(result.history) : undefined;
      if (ordered) putOrder(ownerId, ordered);
      // What its store is still owed, kept with the grant (`fulfillment`): never a grant without it.
      if (ordered && options.fulfillment) owedFulfillments.set(`${ownerId}\n${ordered.id}`, { ...options.fulfillment });
      const claimed = { ...(records ? { claimed: records } : {}), ...(ordered ? { order: publicOrder(ordered) } : {}) };
      if (changes.items.length === 0) return { ok: true, stacks, ...claimed };
      const after = instancesOf(ownerId, playerId, entityId, new Set(changes.items));
      return {
        ok: true,
        stacks: stacks.map((s) => (changes.items.includes(s.item) ? { ...s, instances: after.filter((i) => i.item === s.item).map(instanceOf) } : s)),
        ...claimed,
      };
    },
    async claims(ownerId, playerId, entityId = PLAYER_ENTITY) {
      return claims
        .filter(at(ownerId, playerId, entityId))
        .sort((a, b) => byteOrder(a.season, b.season) || a.tier - b.tier || byteOrder(a.track, b.track))
        .map(({ season, tier, track, claimedAt }) => ({ season, tier, track, claimedAt }));
    },
    async history(ownerId, playerId, { limit, before }, entityId = PLAYER_ENTITY) {
      return entries
        .filter((e) => at(ownerId, playerId, entityId)(e) && (before === undefined || BigInt(e.id) < BigInt(before)))
        .reverse()
        .slice(0, limit)
        .map(({ id, at: time, actor, op, item, delta, instance, count, expiresAt, ref }) => ({ id, at: time, actor, op, item, delta, instance, count, expiresAt, ref }));
    },
    async purchases(ownerId, playerId, entityId = PLAYER_ENTITY) {
      return counts
        .filter(at(ownerId, playerId, entityId))
        .sort((a, b) => byteOrder(a.item, b.item))
        .map(({ item, period, count, updatedAt }) => ({ item, period, count, updatedAt }));
    },
    async deleteAll(ownerId, playerId) {
      const gone = under(ownerId, playerId);
      rows = rows.filter((r) => !gone(r));
      instances = instances.filter((i) => !gone(i));
      entries = entries.filter((e) => !gone(e));
      counts = counts.filter((c) => !gone(c));
      claims = claims.filter((c) => !gone(c));
      // Every offer the player sent or received: the other side sees it gone.
      trades = trades.filter((t) => t.ownerId !== ownerId || (t.from !== playerId && t.to !== playerId));
      sentCounts = sentCounts.filter((c) => c.ownerId !== ownerId || c.playerId !== playerId);
      for (const o of orders) {
        if (o.ownerId === ownerId && o.playerId === playerId && o.transactionId !== null) marks.add(ledgerMarkKey(ownerId, o.provider, o.transactionId));
      }
      orders = orders.filter((o) => o.ownerId !== ownerId || o.playerId !== playerId);
    },
    async createOrder(ownerId, playerId, order, options) {
      const { at: when, generation } = options;
      if (generation !== undefined && orders.some((o) => o.ownerId === ownerId && o.playerId === playerId && isNewerGeneration(o.generation, generation))) {
        throw new FencedError();
      }
      const open = orders.filter(
        (o) => o.ownerId === ownerId && o.playerId === playerId && (generation === undefined || o.generation === generation) && orderStateAt(o, when) === "pending"
      );
      if (open.length >= options.maxPending) return { ok: false, reason: "pending_limit", limit: options.maxPending };
      if (options.productLimit !== undefined) {
        const held = orders
          .filter((o) => o.ownerId === ownerId && o.playerId === playerId && o.product === order.product && (generation === undefined || o.generation === generation))
          .filter(
            (o) =>
              countsTowardLimit(o) ||
              orderStateAt(o, when) === "pending" ||
              (o.state === "pending" && Date.parse(o.createdAt) + ORDER_HELD_MS > Date.parse(when) && (options.heldProviders ?? []).includes(o.provider))
          )
          .reduce((sum, o) => sum + o.quantity, 0);
        if (held + order.quantity > options.productLimit) return { ok: false, reason: "product_limit", limit: options.productLimit };
      }
      const row = newStoredOrder(order, playerId, options);
      putOrder(ownerId, row);
      return { ok: true, order: publicOrder(row) };
    },
    async updateOrder(ownerId, playerId, id, change, options) {
      const found = orders.find((o) => o.ownerId === ownerId && o.id === id && o.playerId === playerId);
      if (!found) return null;
      if (options.generation !== undefined && isNewerGeneration(found.generation, options.generation)) throw new FencedError();
      if (found.state !== "pending" || (options.generation !== undefined && found.generation !== options.generation)) return null;
      const row = changedOrder(found, change, options);
      putOrder(ownerId, row);
      return publicOrder(row);
    },
    async dropOrder(ownerId, playerId, id, { generation }) {
      const before = orders.length;
      orders = orders.filter(
        (o) => o.ownerId !== ownerId || o.playerId !== playerId || o.id !== id || o.state !== "pending" || (generation !== undefined && o.generation !== generation)
      );
      return orders.length < before;
    },
    async recordPayment(ownerId, playerId, id, payment, options) {
      const reads = orderReads(ownerId, playerId, options.generation);
      const byId = reads.byId(id);
      const byTransaction = byId ? reads.byTransaction(byId.provider, payment.transactionId) : null;
      const marked = byId !== null && byTransaction === null && reads.marked(byId.provider, payment.transactionId);
      const plan = planPayment({ byId, byTransaction, marked }, payment, { playerId, ...options });
      if ("refused" in plan) return plan.refused;
      if ("same" in plan) return { ok: true, order: plan.same };
      putOrder(ownerId, plan.write);
      return { ok: true, order: publicOrder(plan.write) };
    },
    async orders(ownerId, playerId, { at: when, limit, id }) {
      return orders
        .filter((o) => o.ownerId === ownerId && o.playerId === playerId && (id === undefined || o.id === id))
        .sort(newestOrderFirst)
        .slice(0, limit)
        .map((o) => publicOrder(o, when));
    },
    async ordersOf(ownerId, filter) {
      return orders
        .filter((o) => o.ownerId === ownerId && matchesFilter(o, filter))
        .sort(newestOrderFirst)
        .slice(0, filter.limit)
        .map((o) => orderRecord(o, filter.at));
    },
    async bought(ownerId, playerId, product) {
      return orders
        .filter((o) => o.ownerId === ownerId && o.playerId === playerId && o.product === product && countsTowardLimit(o))
        .reduce((sum, o) => sum + o.quantity, 0);
    },
    async setFulfillment(ownerId, playerId, id, fulfillment, fence) {
      const order = orders.find((o) => o.ownerId === ownerId && o.playerId === playerId && o.id === id);
      if (!order || (fence?.generation !== undefined && order.generation !== fence.generation)) return false;
      const key = `${ownerId}\n${id}`;
      if (fulfillment) owedFulfillments.set(key, { ...fulfillment });
      else owedFulfillments.delete(key);
      return true;
    },
    async fulfillmentsDue(when, leaseUntil, limit, options = {}) {
      const due: (OwedFulfillment & { dueAt: string })[] = [];
      for (const [key, owed] of owedFulfillments) {
        const [ownerId, id] = key.split("\n");
        // Part of the order: gone with it (an account's deletion), whatever removed it.
        const order = orders.find((o) => o.ownerId === ownerId && o.id === id);
        if (!order) {
          owedFulfillments.delete(key);
          continue;
        }
        if (options.only && !options.only.includes(order.provider)) continue;
        if (options.except?.includes(order.provider)) continue;
        if (owed.dueAt <= when) due.push({ ownerId, playerId: order.playerId, id, provider: order.provider, createdAt: order.createdAt, receipt: owed.receipt, dueAt: owed.dueAt });
      }
      due.sort((a, b) => byteOrder(a.dueAt, b.dueAt) || byteOrder(a.createdAt, b.createdAt) || byteOrder(a.id, b.id));
      const places = new Map<string, number>();
      const taken = due
        .filter((d) => {
          const place = (places.get(d.ownerId) ?? 0) + 1;
          places.set(d.ownerId, place);
          return place <= (options.perOwner ?? limit);
        })
        .slice(0, limit);
      for (const t of taken) owedFulfillments.set(`${t.ownerId}\n${t.id}`, { receipt: t.receipt, dueAt: leaseUntil });
      return taken.map(({ dueAt: _dueAt, ...t }) => t);
    },
    async findOrder(ownerId, key, when) {
      const found = orders.find((o) => o.ownerId === ownerId && ("id" in key ? o.id === key.id : o.provider === key.provider && o.transactionId === key.transactionId));
      return found ? { ...publicOrder(found, when), playerId: found.playerId } : null;
    },
    async noteRefund(ownerId, provider, transactionId, when) {
      const found = orders.find((o) => o.ownerId === ownerId && o.provider === provider && o.transactionId === transactionId);
      if (found) return { ...publicOrder(found, when), playerId: found.playerId };
      marks.add(ledgerMarkKey(ownerId, provider, transactionId));
      return null;
    },
    async deleteEntity(ownerId, playerId, entityId) {
      if (entityId === PLAYER_ENTITY) return;
      const gone = under(ownerId, playerId, entityId);
      rows = rows.filter((r) => !gone(r));
      instances = instances.filter((i) => !gone(i));
      entries = entries.filter((e) => !gone(e));
      counts = counts.filter((c) => !gone(c));
      claims = claims.filter((c) => !gone(c));
    },
    async deleteWrittenBy(ownerId, playerId, writeId, entityId = PLAYER_ENTITY) {
      const gone = (r: Holder) => under(ownerId, playerId, entityId)(r) && r.writeId === writeId;
      // Instances go with their stacks, never by their own write id: a stack's count is how many it has.
      const stacksGone = new Set(rows.filter(gone).map((r) => r.item));
      instances = instances.filter((i) => !under(ownerId, playerId, entityId)(i) || !stacksGone.has(i.item));
      rows = rows.filter((r) => !gone(r));
      entries = entries.filter((e) => !gone(e));
      counts = counts.filter((c) => !gone(c));
      claims = claims.filter((c) => !gone(c));
      // Trades are the player's own: offers either way this write made or changed last, and its daily counts.
      if (entityId === PLAYER_ENTITY && writeId !== "") {
        // Also every offer the player sent that this write made, whoever changed it since (an accept, a decline).
        const wrote = (t: Trade) => ((t.from === playerId || t.to === playerId) && t.writeId === writeId) || (t.from === playerId && t.offerWriteId === writeId);
        trades = trades.filter((t) => t.ownerId !== ownerId || !wrote(t));
        sentCounts = sentCounts.filter((c) => c.ownerId !== ownerId || c.playerId !== playerId || c.writeId !== writeId);
        orders = orders.filter((o) => o.ownerId !== ownerId || o.playerId !== playerId || o.writeId !== writeId);
      }
    },
  };
}

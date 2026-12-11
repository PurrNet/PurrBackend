import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { MAX_RULE_RUNS } from "../ports.ts";
import type { AnalyticsRecord, DeliveryClaim, EventStore, RuleRun, RuleSetRecord, RuleState } from "../ports.ts";
import { transaction } from "./sqlite.ts";
import { deletionChecker, fenceChecker } from "./stores.ts";

const newToken = () => randomBytes(16).toString("base64url");

/**
 * Due work in turns per owner, as the SQL stores claim it: every owner's first (oldest) item, then every owner's second,
 * and so on, each turn in the order the items came. `due` must be sorted oldest first.
 */
export function inTurns<T>(due: T[], ownerOf: (item: T) => string): T[] {
  const turns: T[][] = [];
  const seen = new Map<string, number>();
  for (const item of due) {
    const owner = ownerOf(item);
    const turn = seen.get(owner) ?? 0;
    seen.set(owner, turn + 1);
    (turns[turn] ??= []).push(item);
  }
  return turns.flat();
}
export const newDeliveryId = () => `dlv_${randomBytes(16).toString("base64url")}`;

type SetRow = { rules: string; revision: number | bigint; updated_at: string };
type StateRow = {
  name: string;
  failures: number | bigint;
  paused_at: string | null;
  delivered: number | bigint;
  failed: number | bigint;
  dropped_cap: number | bigint;
  dropped_full: number | bigint;
};
type RunRow = { name: string; at: string; trigger: string; outcome: string; function_error: string | null; duration_ms: number | bigint; attempt: number | bigint };

const setOf = (row: SetRow): RuleSetRecord => ({ rules: row.rules, revision: Number(row.revision), updatedAt: row.updated_at });
const stateOf = (row: StateRow): RuleState => ({
  name: row.name,
  failures: Number(row.failures),
  pausedAt: row.paused_at,
  delivered: Number(row.delivered),
  failed: Number(row.failed),
  droppedCap: Number(row.dropped_cap),
  droppedFull: Number(row.dropped_full),
});
const runOf = (row: RunRow): RuleRun => ({
  name: row.name,
  at: row.at,
  trigger: row.trigger === "test" ? "test" : "event",
  outcome: row.outcome,
  functionError: row.function_error,
  durationMs: Number(row.duration_ms),
  attempt: Number(row.attempt),
});

/** Events and rules in SQLite. One writer at a time: the queue bound and the fence are checked in the insert's own transaction. */
export function createSqliteEventStore(db: DatabaseSync): EventStore {
  const fenced = fenceChecker(db);
  const owned = deletionChecker(db);
  const selectSet = db.prepare("SELECT rules, revision, updated_at FROM event_rules WHERE owner_id = ?");
  const selectStates = db.prepare(
    "SELECT name, failures, paused_at, delivered, failed, dropped_cap, dropped_full FROM event_rule_states WHERE owner_id = ? ORDER BY name"
  );
  const upsertSet = db.prepare(
    `INSERT INTO event_rules (owner_id, rules, project_id, scope, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id) DO UPDATE SET rules = excluded.rules, project_id = excluded.project_id, scope = excluded.scope,
       revision = excluded.revision, updated_at = excluded.updated_at`
  );
  const deleteStates = db.prepare("DELETE FROM event_rule_states WHERE owner_id = ?");
  const resume = db.prepare(
    `UPDATE event_rule_states SET paused_at = NULL, failures = 0 WHERE owner_id = ? AND name = ?
     RETURNING name, failures, paused_at, delivered, failed, dropped_cap, dropped_full`
  );
  const deleteState = db.prepare("DELETE FROM event_rule_states WHERE owner_id = ? AND name = ?");
  const selectStateNames = db.prepare("SELECT name FROM event_rule_states WHERE owner_id = ?");
  const insertState = db.prepare("INSERT INTO event_rule_states (owner_id, name) VALUES (?, ?)");
  const deleteOtherRuns = db.prepare("DELETE FROM event_rule_runs WHERE owner_id = ? AND name NOT IN (SELECT name FROM event_rule_states WHERE owner_id = ?)");
  const deleteOtherDeliveries = db.prepare(
    "DELETE FROM event_deliveries WHERE owner_id = ? AND rule NOT IN (SELECT name FROM event_rule_states WHERE owner_id = ?)"
  );
  const waitingCount = db.prepare("SELECT count(*) AS n FROM event_deliveries WHERE owner_id = ?");
  const insertDelivery = db.prepare(
    `INSERT INTO event_deliveries (id, owner_id, player_id, rule, event, generation, write_id, created_at, due_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const countFull = db.prepare("UPDATE event_rule_states SET dropped_full = dropped_full + 1 WHERE owner_id = ? AND name = ?");
  const countCap = db.prepare("UPDATE event_rule_states SET dropped_cap = dropped_cap + 1 WHERE owner_id = ? AND name = ?");
  // Each scope's oldest due delivery in turn (`turn`), then its second, and so on: one scope's flood never fills a claim
  // while another's wait.
  const due = db.prepare(
    `SELECT d.id, d.owner_id, d.player_id, d.rule, d.event, d.generation, d.attempts, r.project_id, r.scope,
            row_number() OVER (PARTITION BY d.owner_id ORDER BY d.due_at, d.id) AS turn
       FROM event_deliveries d
       JOIN event_rules r ON r.owner_id = d.owner_id
       JOIN event_rule_states s ON s.owner_id = d.owner_id AND s.name = d.rule
      WHERE d.due_at <= ? AND (d.lease_until IS NULL OR d.lease_until <= ?) AND s.paused_at IS NULL
      ORDER BY turn, d.due_at, d.id LIMIT ?`
  );
  const lease = db.prepare("UPDATE event_deliveries SET lease_until = ?, lease_token = ? WHERE id = ?");
  const retry = db.prepare(
    "UPDATE event_deliveries SET due_at = ?, attempts = attempts + 1, lease_until = NULL, lease_token = NULL WHERE id = ? AND lease_token = ?"
  );
  const remove = db.prepare("DELETE FROM event_deliveries WHERE id = ? AND lease_token = ?");
  const selectFailures = db.prepare("SELECT failures FROM event_rule_states WHERE owner_id = ? AND name = ?");
  const delivered = db.prepare("UPDATE event_rule_states SET delivered = delivered + 1, failures = 0 WHERE owner_id = ? AND name = ?");
  const failed = db.prepare(
    `UPDATE event_rule_states SET failed = failed + 1, failures = failures + 1,
       paused_at = CASE WHEN paused_at IS NULL AND failures + 1 >= ? THEN ? ELSE paused_at END
     WHERE owner_id = ? AND name = ?`
  );
  const insertRun = db.prepare(
    "INSERT INTO event_rule_runs (owner_id, name, at, trigger, outcome, function_error, duration_ms, attempt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  );
  const trimRuns = db.prepare(
    `DELETE FROM event_rule_runs WHERE owner_id = ? AND name = ? AND id NOT IN
       (SELECT id FROM event_rule_runs WHERE owner_id = ? AND name = ? ORDER BY id DESC LIMIT ?)`
  );
  const selectRuns = db.prepare(
    "SELECT name, at, trigger, outcome, function_error, duration_ms, attempt FROM event_rule_runs WHERE owner_id = ? AND name = ? ORDER BY id DESC LIMIT ?"
  );
  const selectWaiting = db.prepare("SELECT rule, event, created_at FROM event_deliveries WHERE owner_id = ? AND player_id = ? ORDER BY created_at, id");
  const deletePlayer = db.prepare("DELETE FROM event_deliveries WHERE owner_id = ? AND player_id = ?");
  const deleteWrittenBy = db.prepare("DELETE FROM event_deliveries WHERE owner_id = ? AND player_id = ? AND write_id = ?");

  const one = (ownerId: string) => {
    const row = selectSet.get(ownerId) as SetRow | undefined;
    return row ? setOf(row) : null;
  };
  const selectAnalytics = db.prepare("SELECT settings, revision, updated_at FROM event_analytics WHERE owner_id = ?");
  const upsertAnalytics = db.prepare(
    `INSERT INTO event_analytics (owner_id, settings, revision, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (owner_id) DO UPDATE SET settings = excluded.settings, revision = excluded.revision, updated_at = excluded.updated_at`
  );
  const deleteAnalytics = db.prepare("DELETE FROM event_analytics WHERE owner_id = ?");
  const analyticsOne = (ownerId: string): AnalyticsRecord | null => {
    const row = selectAnalytics.get(ownerId) as { settings: string; revision: number | bigint; updated_at: string } | undefined;
    return row ? { settings: row.settings, revision: Number(row.revision), updatedAt: row.updated_at } : null;
  };

  return {
    async getRules(ownerId) {
      const record = one(ownerId);
      if (!record) return null;
      return { record, states: (selectStates.all(ownerId) as StateRow[]).map(stateOf) };
    },
    async putRules(ownerId, set, { at, expected }) {
      return transaction(db, () => {
        const current = one(ownerId);
        if ((current?.revision ?? null) !== expected) return null;
        upsertSet.run(ownerId, set.rules, set.projectId, set.scope, (current?.revision ?? 0) + 1, at);
        // An unchanged rule's state stays as it is; every other row goes, and every name without one starts fresh.
        const keep = new Set((set.keep ?? []).filter((name) => set.names.includes(name)));
        const held = new Set<string>();
        for (const { name } of selectStateNames.all(ownerId) as { name: string }[]) {
          if (keep.has(name)) held.add(name);
          else deleteState.run(ownerId, name);
        }
        for (const name of set.names) if (!held.has(name)) insertState.run(ownerId, name);
        deleteOtherRuns.run(ownerId, ownerId);
        deleteOtherDeliveries.run(ownerId, ownerId);
        return one(ownerId);
      });
    },
    async resumeRule(ownerId, name) {
      const row = resume.get(ownerId, name) as StateRow | undefined;
      return row ? stateOf(row) : null;
    },
    async deleteRules(ownerId) {
      return transaction(db, () => {
        db.prepare("DELETE FROM event_deliveries WHERE owner_id = ?").run(ownerId);
        db.prepare("DELETE FROM event_rule_runs WHERE owner_id = ?").run(ownerId);
        deleteStates.run(ownerId);
        return Number(db.prepare("DELETE FROM event_rules WHERE owner_id = ?").run(ownerId).changes) > 0;
      });
    },
    async enqueue(ownerId, playerId, entries, options) {
      if (entries.length === 0) return 0;
      return transaction(db, () => {
        fenced(ownerId, options);
        const waiting = Number((waitingCount.get(ownerId) as { n: number | bigint }).n);
        if (waiting + entries.length > options.max) {
          for (const e of entries) countFull.run(ownerId, e.rule);
          return 0;
        }
        for (const e of entries) {
          insertDelivery.run(newDeliveryId(), ownerId, playerId, e.rule, e.event, options.generation ?? "", options.writeId ?? null, options.at, options.at);
        }
        return entries.length;
      });
    },
    async countDropped(ownerId, rules) {
      transaction(db, () => {
        for (const rule of rules) countCap.run(ownerId, rule);
      });
    },
    async claimDue(now, leaseUntil, limit) {
      return transaction(db, () => {
        type DueRow = {
          id: string;
          owner_id: string;
          player_id: string | null;
          rule: string;
          event: string;
          generation: string;
          attempts: number | bigint;
          project_id: string;
          scope: string;
        };
        return (due.all(now, now, limit) as DueRow[]).map((row): DeliveryClaim => {
          const token = newToken();
          lease.run(leaseUntil, token, row.id);
          return {
            id: row.id,
            ownerId: row.owner_id,
            projectId: row.project_id,
            scope: row.scope,
            playerId: row.player_id,
            rule: row.rule,
            event: row.event,
            generation: row.generation,
            attempts: Number(row.attempts),
            token,
          };
        });
      });
    },
    async retry(claim, dueAt) {
      return Number(retry.run(dueAt, claim.id, claim.token).changes) > 0;
    },
    async finish(claim, outcome, { at, pauseAfter }) {
      return transaction(db, () => {
        if (Number(remove.run(claim.id, claim.token).changes) === 0) return null;
        if (outcome === "delivered") delivered.run(claim.ownerId, claim.rule);
        else if (outcome === "failed") failed.run(pauseAfter, at, claim.ownerId, claim.rule);
        const row = selectFailures.get(claim.ownerId, claim.rule) as { failures: number | bigint } | undefined;
        return row ? Number(row.failures) : 0;
      });
    },
    async addRun(ownerId, run) {
      transaction(db, () => {
        insertRun.run(ownerId, run.name, run.at, run.trigger, run.outcome, run.functionError, run.durationMs, run.attempt);
        trimRuns.run(ownerId, run.name, ownerId, run.name, MAX_RULE_RUNS);
      });
    },
    async runs(ownerId, name, limit) {
      return (selectRuns.all(ownerId, name, limit) as RunRow[]).map(runOf);
    },
    async waiting(ownerId, playerId) {
      return (selectWaiting.all(ownerId, playerId) as { rule: string; event: string; created_at: string }[]).map((r) => ({
        rule: r.rule,
        event: r.event,
        createdAt: r.created_at,
      }));
    },
    async deletePlayer(ownerId, playerId, deletion) {
      return transaction(db, () => {
        owned(deletion);
        return Number(deletePlayer.run(ownerId, playerId).changes);
      });
    },
    async deleteWrittenBy(ownerId, playerId, writeId) {
      deleteWrittenBy.run(ownerId, playerId, writeId);
    },
    async getAnalytics(ownerId) {
      return analyticsOne(ownerId);
    },
    async putAnalytics(ownerId, settings, { at, expected }) {
      return transaction(db, () => {
        const current = analyticsOne(ownerId);
        if ((current?.revision ?? null) !== expected) return null;
        upsertAnalytics.run(ownerId, settings, (current?.revision ?? 0) + 1, at);
        return analyticsOne(ownerId);
      });
    },
    async deleteAnalytics(ownerId) {
      return Number(deleteAnalytics.run(ownerId).changes) > 0;
    },
  };
}

/** Events and rules in memory: for tests, and for an app that was given no store. Ignores fences (no privacy log here). */
export function createMemoryEventStore(): EventStore {
  type Owner = { record: RuleSetRecord; projectId: string; scope: string };
  type Delivery = {
    id: string;
    ownerId: string;
    playerId: string | null;
    rule: string;
    event: string;
    generation: string;
    writeId: string | null;
    createdAt: string;
    dueAt: string;
    attempts: number;
    leaseUntil: string | null;
    token: string | null;
  };
  const owners = new Map<string, Owner>();
  const states = new Map<string, Map<string, RuleState>>();
  const history = new Map<string, RuleRun[]>();
  const analytics = new Map<string, AnalyticsRecord>();
  let deliveries: Delivery[] = [];
  const runKey = (ownerId: string, name: string) => `${ownerId}\n${name}`;
  const stateOf = (ownerId: string, name: string) => states.get(ownerId)?.get(name);

  return {
    async getRules(ownerId) {
      const owner = owners.get(ownerId);
      if (!owner) return null;
      const list = [...(states.get(ownerId)?.values() ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1)).map((s) => ({ ...s }));
      return { record: { ...owner.record }, states: list };
    },
    async putRules(ownerId, set, { at, expected }) {
      const current = owners.get(ownerId);
      if ((current?.record.revision ?? null) !== expected) return null;
      const record = { rules: set.rules, revision: (current?.record.revision ?? 0) + 1, updatedAt: at };
      owners.set(ownerId, { record, projectId: set.projectId, scope: set.scope });
      const next = new Map<string, RuleState>();
      const before = states.get(ownerId);
      const keep = new Set(set.keep ?? []);
      for (const name of set.names) {
        const kept = keep.has(name) ? before?.get(name) : undefined;
        next.set(name, kept ?? { name, failures: 0, pausedAt: null, delivered: 0, failed: 0, droppedCap: 0, droppedFull: 0 });
      }
      states.set(ownerId, next);
      for (const key of [...history.keys()]) {
        const [owner, name] = key.split("\n");
        if (owner === ownerId && !next.has(name)) history.delete(key);
      }
      deliveries = deliveries.filter((d) => d.ownerId !== ownerId || next.has(d.rule));
      return { ...record };
    },
    async resumeRule(ownerId, name) {
      const state = stateOf(ownerId, name);
      if (!state) return null;
      state.pausedAt = null;
      state.failures = 0;
      return { ...state };
    },
    async deleteRules(ownerId) {
      states.delete(ownerId);
      for (const key of [...history.keys()]) if (key.startsWith(`${ownerId}\n`)) history.delete(key);
      deliveries = deliveries.filter((d) => d.ownerId !== ownerId);
      return owners.delete(ownerId);
    },
    async enqueue(ownerId, playerId, entries, options) {
      if (entries.length === 0) return 0;
      const waiting = deliveries.filter((d) => d.ownerId === ownerId).length;
      if (waiting + entries.length > options.max) {
        for (const e of entries) {
          const state = stateOf(ownerId, e.rule);
          if (state) state.droppedFull++;
        }
        return 0;
      }
      for (const e of entries) {
        deliveries.push({
          id: newDeliveryId(),
          ownerId,
          playerId,
          rule: e.rule,
          event: e.event,
          generation: options.generation ?? "",
          writeId: options.writeId ?? null,
          createdAt: options.at,
          dueAt: options.at,
          attempts: 0,
          leaseUntil: null,
          token: null,
        });
      }
      return entries.length;
    },
    async countDropped(ownerId, rules) {
      for (const rule of rules) {
        const state = stateOf(ownerId, rule);
        if (state) state.droppedCap++;
      }
    },
    async claimDue(now, leaseUntil, limit) {
      const due = deliveries
        .filter((d) => {
          const state = stateOf(d.ownerId, d.rule);
          return owners.has(d.ownerId) && state && state.pausedAt === null && d.dueAt <= now && (d.leaseUntil === null || d.leaseUntil <= now);
        })
        .sort((a, b) => (a.dueAt < b.dueAt ? -1 : a.dueAt > b.dueAt ? 1 : 0));
      const found = inTurns(due, (d) => d.ownerId).slice(0, limit);
      return found.map((d) => {
        const owner = owners.get(d.ownerId) as Owner;
        d.leaseUntil = leaseUntil;
        d.token = newToken();
        return {
          id: d.id,
          ownerId: d.ownerId,
          projectId: owner.projectId,
          scope: owner.scope,
          playerId: d.playerId,
          rule: d.rule,
          event: d.event,
          generation: d.generation,
          attempts: d.attempts,
          token: d.token,
        };
      });
    },
    async retry(claim, dueAt) {
      const d = deliveries.find((x) => x.id === claim.id);
      if (!d || d.token !== claim.token) return false;
      d.dueAt = dueAt;
      d.attempts++;
      d.leaseUntil = null;
      d.token = null;
      return true;
    },
    async finish(claim, outcome, { at, pauseAfter }) {
      const index = deliveries.findIndex((x) => x.id === claim.id);
      if (index < 0 || deliveries[index].token !== claim.token) return null;
      deliveries.splice(index, 1);
      const state = stateOf(claim.ownerId, claim.rule);
      if (!state) return 0;
      if (outcome === "delivered") {
        state.delivered++;
        state.failures = 0;
      } else if (outcome === "failed") {
        state.failed++;
        state.failures++;
        if (state.pausedAt === null && state.failures >= pauseAfter) state.pausedAt = at;
      }
      return state.failures;
    },
    async addRun(ownerId, run) {
      const key = runKey(ownerId, run.name);
      const list = history.get(key) ?? [];
      list.unshift({ ...run });
      history.set(key, list.slice(0, MAX_RULE_RUNS));
    },
    async runs(ownerId, name, limit) {
      return (history.get(runKey(ownerId, name)) ?? []).slice(0, limit).map((r) => ({ ...r }));
    },
    async waiting(ownerId, playerId) {
      return deliveries
        .filter((d) => d.ownerId === ownerId && d.playerId === playerId)
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
        .map((d) => ({ rule: d.rule, event: d.event, createdAt: d.createdAt }));
    },
    async deletePlayer(ownerId, playerId) {
      const before = deliveries.length;
      deliveries = deliveries.filter((d) => d.ownerId !== ownerId || d.playerId !== playerId);
      return before - deliveries.length;
    },
    async deleteWrittenBy(ownerId, playerId, writeId) {
      deliveries = deliveries.filter((d) => d.ownerId !== ownerId || d.playerId !== playerId || d.writeId !== writeId);
    },
    async getAnalytics(ownerId) {
      const record = analytics.get(ownerId);
      return record ? { ...record } : null;
    },
    async putAnalytics(ownerId, settings, { at, expected }) {
      const current = analytics.get(ownerId);
      if ((current?.revision ?? null) !== expected) return null;
      const record = { settings, revision: (current?.revision ?? 0) + 1, updatedAt: at };
      analytics.set(ownerId, record);
      return { ...record };
    },
    async deleteAnalytics(ownerId) {
      return analytics.delete(ownerId);
    },
  };
}

import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { MAX_SCHEDULE_RUNS } from "../ports.ts";
import type { ScheduleClaim, ScheduleRun, ScheduleSetRecord, ScheduleState, ScheduleStore } from "../ports.ts";
import { transaction } from "./sqlite.ts";
import { inTurns } from "./events.ts";

const newToken = () => randomBytes(16).toString("base64url");

type SetRow = { schedules: string; revision: number | bigint; updated_at: string };
type StateRow = { name: string; next_run_at: string | null; failures: number | bigint; paused_at: string | null };
type RunRow = { name: string; at: string; trigger: string; outcome: string; function_error: string | null; duration_ms: number | bigint };

const setOf = (row: SetRow): ScheduleSetRecord => ({ schedules: row.schedules, revision: Number(row.revision), updatedAt: row.updated_at });
const stateOf = (row: StateRow): ScheduleState => ({ name: row.name, nextRunAt: row.next_run_at, failures: Number(row.failures), pausedAt: row.paused_at });
const runOf = (row: RunRow): ScheduleRun => ({
  name: row.name,
  at: row.at,
  trigger: row.trigger === "manual" ? "manual" : "schedule",
  outcome: row.outcome,
  functionError: row.function_error,
  durationMs: Number(row.duration_ms),
});

/** Scheduled functions in SQLite (one process: the lease still keeps a slow run from being claimed twice). */
export function createSqliteScheduleStore(db: DatabaseSync): ScheduleStore {
  const selectSet = db.prepare("SELECT schedules, revision, updated_at FROM function_schedules WHERE owner_id = ?");
  const selectStates = db.prepare("SELECT name, next_run_at, failures, paused_at FROM function_schedule_states WHERE owner_id = ? ORDER BY name");
  const upsertSet = db.prepare(
    `INSERT INTO function_schedules (owner_id, schedules, project_id, scope, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id) DO UPDATE SET schedules = excluded.schedules, project_id = excluded.project_id, scope = excluded.scope,
       revision = excluded.revision, updated_at = excluded.updated_at`
  );
  const deleteStates = db.prepare("DELETE FROM function_schedule_states WHERE owner_id = ?");
  const insertState = db.prepare("INSERT INTO function_schedule_states (owner_id, name, next_run_at) VALUES (?, ?, ?)");
  const deleteOtherRuns = db.prepare(
    "DELETE FROM function_schedule_runs WHERE owner_id = ? AND name NOT IN (SELECT name FROM function_schedule_states WHERE owner_id = ?)"
  );
  // Each scope's oldest due schedule in turn (`turn`), then its second, and so on: one scope's many never fill a claim
  // while another's wait.
  const due = db.prepare(
    `SELECT s.owner_id, s.name, s.next_run_at, s.failures, f.project_id, f.scope,
            row_number() OVER (PARTITION BY s.owner_id ORDER BY s.next_run_at, s.name) AS turn
       FROM function_schedule_states s JOIN function_schedules f ON f.owner_id = s.owner_id
      WHERE s.next_run_at IS NOT NULL AND s.next_run_at <= ? AND (s.lease_until IS NULL OR s.lease_until <= ?)
      ORDER BY turn, s.next_run_at, s.owner_id, s.name LIMIT ?`
  );
  const lease = db.prepare("UPDATE function_schedule_states SET lease_until = ?, lease_token = ? WHERE owner_id = ? AND name = ?");
  const finish = db.prepare(
    `UPDATE function_schedule_states SET next_run_at = ?, failures = ?, paused_at = ?, lease_until = NULL, lease_token = NULL
      WHERE owner_id = ? AND name = ? AND lease_token = ?`
  );
  const insertRun = db.prepare(
    "INSERT INTO function_schedule_runs (owner_id, name, at, trigger, outcome, function_error, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  const trimRuns = db.prepare(
    `DELETE FROM function_schedule_runs WHERE owner_id = ? AND name = ? AND id NOT IN
       (SELECT id FROM function_schedule_runs WHERE owner_id = ? AND name = ? ORDER BY id DESC LIMIT ?)`
  );
  const selectRuns = db.prepare(
    "SELECT name, at, trigger, outcome, function_error, duration_ms FROM function_schedule_runs WHERE owner_id = ? AND name = ? ORDER BY id DESC LIMIT ?"
  );

  const one = (ownerId: string) => {
    const row = selectSet.get(ownerId) as SetRow | undefined;
    return row ? setOf(row) : null;
  };

  return {
    async get(ownerId) {
      const record = one(ownerId);
      if (!record) return null;
      return { record, states: (selectStates.all(ownerId) as StateRow[]).map(stateOf) };
    },
    async put(ownerId, set, { at, expected }) {
      return transaction(db, () => {
        const current = one(ownerId);
        if ((current?.revision ?? null) !== expected) return null;
        upsertSet.run(ownerId, set.schedules, set.projectId, set.scope, (current?.revision ?? 0) + 1, at);
        deleteStates.run(ownerId);
        for (const state of set.states) insertState.run(ownerId, state.name, state.nextRunAt);
        deleteOtherRuns.run(ownerId, ownerId);
        return one(ownerId);
      });
    },
    async delete(ownerId) {
      return transaction(db, () => {
        db.prepare("DELETE FROM function_schedule_runs WHERE owner_id = ?").run(ownerId);
        deleteStates.run(ownerId);
        return Number(db.prepare("DELETE FROM function_schedules WHERE owner_id = ?").run(ownerId).changes) > 0;
      });
    },
    async claimDue(now, leaseUntil, limit) {
      return transaction(db, () => {
        type DueRow = { owner_id: string; name: string; next_run_at: string; failures: number | bigint; project_id: string; scope: string };
        const rows = due.all(now, now, limit) as DueRow[];
        return rows.map((row): ScheduleClaim => {
          const token = newToken();
          lease.run(leaseUntil, token, row.owner_id, row.name);
          return { ownerId: row.owner_id, projectId: row.project_id, scope: row.scope, name: row.name, dueAt: row.next_run_at, failures: Number(row.failures), token };
        });
      });
    },
    async finish(claim, next) {
      const nextRunAt = next.pausedAt ? null : next.nextRunAt;
      return Number(finish.run(nextRunAt, next.failures, next.pausedAt, claim.ownerId, claim.name, claim.token).changes) > 0;
    },
    async addRun(ownerId, run) {
      transaction(db, () => {
        insertRun.run(ownerId, run.name, run.at, run.trigger, run.outcome, run.functionError, run.durationMs);
        trimRuns.run(ownerId, run.name, ownerId, run.name, MAX_SCHEDULE_RUNS);
      });
    },
    async runs(ownerId, name, limit) {
      return (selectRuns.all(ownerId, name, limit) as RunRow[]).map(runOf);
    },
  };
}

/** Scheduled functions in memory: for tests, and for an app that was given no store. */
export function createMemoryScheduleStore(): ScheduleStore {
  type Owner = { record: ScheduleSetRecord; projectId: string; scope: string };
  type State = ScheduleState & { leaseUntil: string | null; token: string | null };
  const owners = new Map<string, Owner>();
  const states = new Map<string, Map<string, State>>();
  const history = new Map<string, ScheduleRun[]>();
  const runKey = (ownerId: string, name: string) => `${ownerId}\n${name}`;

  return {
    async get(ownerId) {
      const owner = owners.get(ownerId);
      if (!owner) return null;
      const list = [...(states.get(ownerId)?.values() ?? [])]
        .sort((a, b) => (a.name < b.name ? -1 : 1))
        .map(({ name, nextRunAt, failures, pausedAt }) => ({ name, nextRunAt, failures, pausedAt }));
      return { record: { ...owner.record }, states: list };
    },
    async put(ownerId, set, { at, expected }) {
      const current = owners.get(ownerId);
      if ((current?.record.revision ?? null) !== expected) return null;
      const record = { schedules: set.schedules, revision: (current?.record.revision ?? 0) + 1, updatedAt: at };
      owners.set(ownerId, { record, projectId: set.projectId, scope: set.scope });
      const next = new Map<string, State>();
      for (const s of set.states) next.set(s.name, { name: s.name, nextRunAt: s.nextRunAt, failures: 0, pausedAt: null, leaseUntil: null, token: null });
      states.set(ownerId, next);
      for (const key of [...history.keys()]) {
        const [owner, name] = key.split("\n");
        if (owner === ownerId && !next.has(name)) history.delete(key);
      }
      return { ...record };
    },
    async delete(ownerId) {
      states.delete(ownerId);
      for (const key of [...history.keys()]) if (key.startsWith(`${ownerId}\n`)) history.delete(key);
      return owners.delete(ownerId);
    },
    async claimDue(now, leaseUntil, limit) {
      const found: { ownerId: string; state: State }[] = [];
      for (const [ownerId, list] of states) {
        for (const state of list.values()) {
          if (state.nextRunAt !== null && state.nextRunAt <= now && (state.leaseUntil === null || state.leaseUntil <= now)) found.push({ ownerId, state });
        }
      }
      found.sort((a, b) => ((a.state.nextRunAt as string) < (b.state.nextRunAt as string) ? -1 : 1));
      return inTurns(found, (f) => f.ownerId).slice(0, limit).map(({ ownerId, state }) => {
        const owner = owners.get(ownerId) as Owner;
        state.leaseUntil = leaseUntil;
        state.token = newToken();
        return { ownerId, projectId: owner.projectId, scope: owner.scope, name: state.name, dueAt: state.nextRunAt as string, failures: state.failures, token: state.token };
      });
    },
    async finish(claim, next) {
      const state = states.get(claim.ownerId)?.get(claim.name);
      if (!state || state.token !== claim.token) return false;
      state.nextRunAt = next.pausedAt ? null : next.nextRunAt;
      state.failures = next.failures;
      state.pausedAt = next.pausedAt;
      state.leaseUntil = null;
      state.token = null;
      return true;
    },
    async addRun(ownerId, run) {
      const key = runKey(ownerId, run.name);
      const list = history.get(key) ?? [];
      list.unshift({ ...run });
      history.set(key, list.slice(0, MAX_SCHEDULE_RUNS));
    },
    async runs(ownerId, name, limit) {
      return (history.get(runKey(ownerId, name)) ?? []).slice(0, limit).map((r) => ({ ...r }));
    },
  };
}

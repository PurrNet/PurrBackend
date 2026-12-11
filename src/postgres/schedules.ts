import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { MAX_SCHEDULE_RUNS } from "../ports.ts";
import type { ScheduleClaim, ScheduleRun, ScheduleSetRecord, ScheduleState, ScheduleStore } from "../ports.ts";
import { transaction } from "./pool.ts";

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,48}$/;
const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();
const isoOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : iso(value));

/**
 * Scheduled functions in PostgreSQL. Several backend instances claim due schedules at once: `FOR UPDATE SKIP LOCKED`
 * gives each due row to one of them, and the lease keeps it theirs until the run is finished or the lease runs out.
 */
export function createPostgresScheduleStore(pool: Pool, schema: string): ScheduleStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const sets = `${schema}.function_schedules`;
  const states = `${schema}.function_schedule_states`;
  const runsTable = `${schema}.function_schedule_runs`;

  type SetRow = { schedules: string; revision: string | number; updated_at: Date };
  const setOf = (row: SetRow): ScheduleSetRecord => ({ schedules: row.schedules, revision: Number(row.revision), updatedAt: iso(row.updated_at) });
  const one = async (db: Pool | PoolClient, ownerId: string) => {
    const row = (await db.query(`SELECT schedules, revision, updated_at FROM ${sets} WHERE owner_id = $1`, [ownerId])).rows[0] as SetRow | undefined;
    return row ? setOf(row) : null;
  };

  return {
    async get(ownerId) {
      const record = await one(pool, ownerId);
      if (!record) return null;
      const rows = (await pool.query(`SELECT name, next_run_at, failures, paused_at FROM ${states} WHERE owner_id = $1 ORDER BY name COLLATE "C"`, [ownerId])).rows;
      const list: ScheduleState[] = rows.map((r) => ({ name: r.name, nextRunAt: isoOrNull(r.next_run_at), failures: Number(r.failures), pausedAt: isoOrNull(r.paused_at) }));
      return { record, states: list };
    },
    async put(ownerId, set, { at, expected }) {
      return transaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`function-schedules\n${ownerId}`]);
        const current = await one(client, ownerId);
        if ((current?.revision ?? null) !== expected) return null;
        await client.query(
          `INSERT INTO ${sets} (owner_id, schedules, project_id, scope, revision, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (owner_id) DO UPDATE SET schedules = EXCLUDED.schedules, project_id = EXCLUDED.project_id, scope = EXCLUDED.scope,
             revision = EXCLUDED.revision, updated_at = EXCLUDED.updated_at`,
          [ownerId, set.schedules, set.projectId, set.scope, (current?.revision ?? 0) + 1, at]
        );
        await client.query(`DELETE FROM ${states} WHERE owner_id = $1`, [ownerId]);
        for (const state of set.states) {
          await client.query(`INSERT INTO ${states} (owner_id, name, next_run_at) VALUES ($1, $2, $3)`, [ownerId, state.name, state.nextRunAt]);
        }
        await client.query(`DELETE FROM ${runsTable} WHERE owner_id = $1 AND name <> ALL($2::text[])`, [ownerId, set.states.map((s) => s.name)]);
        return one(client, ownerId);
      });
    },
    async delete(ownerId) {
      return transaction(pool, async (client) => {
        // The lock `put` takes: a put that read the revision before this delete never inserts after it.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`function-schedules\n${ownerId}`]);
        await client.query(`DELETE FROM ${runsTable} WHERE owner_id = $1`, [ownerId]);
        await client.query(`DELETE FROM ${states} WHERE owner_id = $1`, [ownerId]);
        return ((await client.query(`DELETE FROM ${sets} WHERE owner_id = $1`, [ownerId])).rowCount ?? 0) > 0;
      });
    },
    async claimDue(now, leaseUntil, limit) {
      return transaction(pool, async (client) => {
        const rows = (
          // Each scope's oldest due schedule in turn (`turn`), then its second, and so on: one scope's many never fill a
          // claim while another's wait. The turns are counted without locks (a window
          // cannot be locked), then the rows are locked as before, the due test checked again on the locked row.
          await client.query(
            `WITH ranked AS (
               SELECT s.owner_id, s.name, s.next_run_at,
                      row_number() OVER (PARTITION BY s.owner_id ORDER BY s.next_run_at, s.name COLLATE "C") AS turn
                 FROM ${states} s
                WHERE s.next_run_at IS NOT NULL AND s.next_run_at <= $1 AND (s.lease_until IS NULL OR s.lease_until <= $1)
             )
             SELECT s.owner_id, s.name, s.next_run_at, s.failures, f.project_id, f.scope
               FROM ranked k
               JOIN ${states} s ON s.owner_id = k.owner_id AND s.name = k.name
               JOIN ${sets} f ON f.owner_id = s.owner_id
              WHERE k.turn <= $2 AND s.next_run_at IS NOT NULL AND s.next_run_at <= $1 AND (s.lease_until IS NULL OR s.lease_until <= $1)
              ORDER BY k.turn, k.next_run_at, k.owner_id COLLATE "C", k.name COLLATE "C"
              LIMIT $2
              FOR UPDATE OF s SKIP LOCKED`,
            [now, limit]
          )
        ).rows;
        const claims: ScheduleClaim[] = [];
        for (const row of rows) {
          const token = randomBytes(16).toString("base64url");
          await client.query(`UPDATE ${states} SET lease_until = $1, lease_token = $2 WHERE owner_id = $3 AND name = $4`, [leaseUntil, token, row.owner_id, row.name]);
          claims.push({ ownerId: row.owner_id, projectId: row.project_id, scope: row.scope, name: row.name, dueAt: iso(row.next_run_at), failures: Number(row.failures), token });
        }
        return claims;
      });
    },
    async finish(claim, next) {
      const nextRunAt = next.pausedAt ? null : next.nextRunAt;
      const result = await pool.query(
        `UPDATE ${states} SET next_run_at = $1, failures = $2, paused_at = $3, lease_until = NULL, lease_token = NULL
          WHERE owner_id = $4 AND name = $5 AND lease_token = $6`,
        [nextRunAt, next.failures, next.pausedAt, claim.ownerId, claim.name, claim.token]
      );
      return (result.rowCount ?? 0) > 0;
    },
    async addRun(ownerId, run) {
      await transaction(pool, async (client) => {
        await client.query(
          `INSERT INTO ${runsTable} (owner_id, name, at, trigger, outcome, function_error, duration_ms) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [ownerId, run.name, run.at, run.trigger, run.outcome, run.functionError, run.durationMs]
        );
        await client.query(
          `DELETE FROM ${runsTable} WHERE owner_id = $1 AND name = $2 AND id NOT IN
             (SELECT id FROM ${runsTable} WHERE owner_id = $1 AND name = $2 ORDER BY id DESC LIMIT $3)`,
          [ownerId, run.name, MAX_SCHEDULE_RUNS]
        );
      });
    },
    async runs(ownerId, name, limit) {
      const rows = (
        await pool.query(
          `SELECT name, at, trigger, outcome, function_error, duration_ms FROM ${runsTable} WHERE owner_id = $1 AND name = $2 ORDER BY id DESC LIMIT $3`,
          [ownerId, name, limit]
        )
      ).rows;
      return rows.map(
        (r): ScheduleRun => ({
          name: r.name,
          at: iso(r.at),
          trigger: r.trigger === "manual" ? "manual" : "schedule",
          outcome: r.outcome,
          functionError: r.function_error,
          durationMs: Number(r.duration_ms),
        })
      );
    },
  };
}

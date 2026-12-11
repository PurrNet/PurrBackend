import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { MAX_RULE_RUNS } from "../ports.ts";
import type { AnalyticsRecord, DeliveryClaim, EventStore, RuleRun, RuleSetRecord, RuleState } from "../ports.ts";
import { transaction } from "./pool.ts";
import { checkDeletion, checkFence } from "./stores.ts";

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,48}$/;
const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();
const isoOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : iso(value));
const newDeliveryId = () => `dlv_${randomBytes(16).toString("base64url")}`;

/**
 * Events and rules in PostgreSQL. Several backend instances deliver at once: `FOR UPDATE SKIP LOCKED` gives each due
 * delivery to one of them, and the lease keeps it theirs until it is finished, put back, or the lease runs out. A scope's
 * queue bound is counted and kept under one advisory lock per owner, in the insert's own transaction.
 */
export function createPostgresEventStore(pool: Pool, schema: string): EventStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const sets = `${schema}.event_rules`;
  const states = `${schema}.event_rule_states`;
  const runsTable = `${schema}.event_rule_runs`;
  const queue = `${schema}.event_deliveries`;

  type SetRow = { rules: string; revision: string | number; updated_at: Date };
  const setOf = (row: SetRow): RuleSetRecord => ({ rules: row.rules, revision: Number(row.revision), updatedAt: iso(row.updated_at) });
  const stateOf = (r: Record<string, unknown>): RuleState => ({
    name: String(r.name),
    failures: Number(r.failures),
    pausedAt: isoOrNull(r.paused_at as Date | null),
    delivered: Number(r.delivered),
    failed: Number(r.failed),
    droppedCap: Number(r.dropped_cap),
    droppedFull: Number(r.dropped_full),
  });
  const one = async (db: Pool | PoolClient, ownerId: string) => {
    const row = (await db.query(`SELECT rules, revision, updated_at FROM ${sets} WHERE owner_id = $1`, [ownerId])).rows[0] as SetRow | undefined;
    return row ? setOf(row) : null;
  };
  const analyticsTable = `${schema}.event_analytics`;
  const analyticsOne = async (db: Pool | PoolClient, ownerId: string): Promise<AnalyticsRecord | null> => {
    const row = (await db.query(`SELECT settings, revision, updated_at FROM ${analyticsTable} WHERE owner_id = $1`, [ownerId])).rows[0] as
      | { settings: string; revision: string | number; updated_at: Date }
      | undefined;
    return row ? { settings: row.settings, revision: Number(row.revision), updatedAt: iso(row.updated_at) } : null;
  };
  const lockRules = (client: PoolClient, ownerId: string) => client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`event-rules\n${ownerId}`]);
  const lockQueue = (client: PoolClient, ownerId: string) => client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`event-queue\n${ownerId}`]);

  return {
    async getRules(ownerId) {
      const record = await one(pool, ownerId);
      if (!record) return null;
      const rows = (
        await pool.query(
          `SELECT name, failures, paused_at, delivered, failed, dropped_cap, dropped_full FROM ${states} WHERE owner_id = $1 ORDER BY name COLLATE "C"`,
          [ownerId]
        )
      ).rows;
      return { record, states: rows.map(stateOf) };
    },
    async resumeRule(ownerId, name) {
      const rows = (
        await pool.query(
          `UPDATE ${states} SET paused_at = NULL, failures = 0 WHERE owner_id = $1 AND name = $2
           RETURNING name, failures, paused_at, delivered, failed, dropped_cap, dropped_full`,
          [ownerId, name]
        )
      ).rows;
      return rows.length > 0 ? stateOf(rows[0]) : null;
    },
    async putRules(ownerId, set, { at, expected }) {
      return transaction(pool, async (client) => {
        await lockRules(client, ownerId);
        await lockQueue(client, ownerId);
        const current = await one(client, ownerId);
        if ((current?.revision ?? null) !== expected) return null;
        await client.query(
          `INSERT INTO ${sets} (owner_id, rules, project_id, scope, revision, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (owner_id) DO UPDATE SET rules = EXCLUDED.rules, project_id = EXCLUDED.project_id, scope = EXCLUDED.scope,
             revision = EXCLUDED.revision, updated_at = EXCLUDED.updated_at`,
          [ownerId, set.rules, set.projectId, set.scope, (current?.revision ?? 0) + 1, at]
        );
        // An unchanged rule's state stays as it is; every other row goes, and every name without one starts fresh.
        const keep = (set.keep ?? []).filter((name) => set.names.includes(name));
        await client.query(`DELETE FROM ${states} WHERE owner_id = $1 AND name <> ALL($2::text[])`, [ownerId, keep]);
        for (const name of set.names) {
          await client.query(`INSERT INTO ${states} (owner_id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [ownerId, name]);
        }
        await client.query(`DELETE FROM ${runsTable} WHERE owner_id = $1 AND name <> ALL($2::text[])`, [ownerId, set.names]);
        await client.query(`DELETE FROM ${queue} WHERE owner_id = $1 AND rule <> ALL($2::text[])`, [ownerId, set.names]);
        return one(client, ownerId);
      });
    },
    async deleteRules(ownerId) {
      return transaction(pool, async (client) => {
        await lockRules(client, ownerId);
        await lockQueue(client, ownerId);
        await client.query(`DELETE FROM ${queue} WHERE owner_id = $1`, [ownerId]);
        await client.query(`DELETE FROM ${runsTable} WHERE owner_id = $1`, [ownerId]);
        await client.query(`DELETE FROM ${states} WHERE owner_id = $1`, [ownerId]);
        return ((await client.query(`DELETE FROM ${sets} WHERE owner_id = $1`, [ownerId])).rowCount ?? 0) > 0;
      });
    },
    async enqueue(ownerId, playerId, entries, options) {
      if (entries.length === 0) return 0;
      return transaction(pool, async (client) => {
        await checkFence(client, schema, ownerId, options);
        await lockQueue(client, ownerId);
        const waiting = Number((await client.query(`SELECT count(*) AS n FROM ${queue} WHERE owner_id = $1`, [ownerId])).rows[0].n);
        if (waiting + entries.length > options.max) {
          for (const e of entries) {
            await client.query(`UPDATE ${states} SET dropped_full = dropped_full + 1 WHERE owner_id = $1 AND name = $2`, [ownerId, e.rule]);
          }
          return 0;
        }
        for (const e of entries) {
          await client.query(
            `INSERT INTO ${queue} (id, owner_id, player_id, rule, event, generation, write_id, created_at, due_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
            [newDeliveryId(), ownerId, playerId, e.rule, e.event, options.generation ?? "", options.writeId ?? null, options.at]
          );
        }
        return entries.length;
      });
    },
    async countDropped(ownerId, rules) {
      if (rules.length === 0) return;
      await pool.query(`UPDATE ${states} SET dropped_cap = dropped_cap + 1 WHERE owner_id = $1 AND name = ANY($2::text[])`, [ownerId, rules]);
    },
    async claimDue(now, leaseUntil, limit) {
      return transaction(pool, async (client) => {
        const rows = (
          // Each scope's oldest due delivery in turn (`turn`), then its second, and so on: one scope's flood never fills
          // a claim while another's wait. The turns are counted without locks (a window
          // cannot be locked), then the rows are locked as before, the due test checked again on the locked row.
          await client.query(
            `WITH ranked AS (
               SELECT d.id, d.due_at, row_number() OVER (PARTITION BY d.owner_id ORDER BY d.due_at, d.id) AS turn
                 FROM ${queue} d
                 JOIN ${states} s ON s.owner_id = d.owner_id AND s.name = d.rule
                WHERE d.due_at <= $1 AND (d.lease_until IS NULL OR d.lease_until <= $1) AND s.paused_at IS NULL
             )
             SELECT d.id, d.owner_id, d.player_id, d.rule, d.event, d.generation, d.attempts, r.project_id, r.scope
               FROM ranked k
               JOIN ${queue} d ON d.id = k.id
               JOIN ${sets} r ON r.owner_id = d.owner_id
              WHERE k.turn <= $2 AND d.due_at <= $1 AND (d.lease_until IS NULL OR d.lease_until <= $1)
              ORDER BY k.turn, k.due_at, k.id
              LIMIT $2
              FOR UPDATE OF d SKIP LOCKED`,
            [now, limit]
          )
        ).rows;
        const claims: DeliveryClaim[] = [];
        for (const row of rows) {
          const token = randomBytes(16).toString("base64url");
          await client.query(`UPDATE ${queue} SET lease_until = $1, lease_token = $2 WHERE id = $3`, [leaseUntil, token, row.id]);
          claims.push({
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
          });
        }
        return claims;
      });
    },
    async retry(claim, dueAt) {
      const result = await pool.query(
        `UPDATE ${queue} SET due_at = $1, attempts = attempts + 1, lease_until = NULL, lease_token = NULL WHERE id = $2 AND lease_token = $3`,
        [dueAt, claim.id, claim.token]
      );
      return (result.rowCount ?? 0) > 0;
    },
    async finish(claim, outcome, { at, pauseAfter }) {
      return transaction(pool, async (client) => {
        const removed = await client.query(`DELETE FROM ${queue} WHERE id = $1 AND lease_token = $2`, [claim.id, claim.token]);
        if ((removed.rowCount ?? 0) === 0) return null;
        if (outcome === "delivered") {
          await client.query(`UPDATE ${states} SET delivered = delivered + 1, failures = 0 WHERE owner_id = $1 AND name = $2`, [claim.ownerId, claim.rule]);
        } else if (outcome === "failed") {
          await client.query(
            `UPDATE ${states} SET failed = failed + 1, failures = failures + 1,
               paused_at = CASE WHEN paused_at IS NULL AND failures + 1 >= $1 THEN $2::timestamptz ELSE paused_at END
             WHERE owner_id = $3 AND name = $4`,
            [pauseAfter, at, claim.ownerId, claim.rule]
          );
        }
        const row = (await client.query(`SELECT failures FROM ${states} WHERE owner_id = $1 AND name = $2`, [claim.ownerId, claim.rule])).rows[0];
        return row ? Number(row.failures) : 0;
      });
    },
    async addRun(ownerId, run) {
      await transaction(pool, async (client) => {
        await client.query(
          `INSERT INTO ${runsTable} (owner_id, name, at, trigger, outcome, function_error, duration_ms, attempt) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [ownerId, run.name, run.at, run.trigger, run.outcome, run.functionError, run.durationMs, run.attempt]
        );
        await client.query(
          `DELETE FROM ${runsTable} WHERE owner_id = $1 AND name = $2 AND id NOT IN
             (SELECT id FROM ${runsTable} WHERE owner_id = $1 AND name = $2 ORDER BY id DESC LIMIT $3)`,
          [ownerId, run.name, MAX_RULE_RUNS]
        );
      });
    },
    async runs(ownerId, name, limit) {
      const rows = (
        await pool.query(
          `SELECT name, at, trigger, outcome, function_error, duration_ms, attempt FROM ${runsTable} WHERE owner_id = $1 AND name = $2 ORDER BY id DESC LIMIT $3`,
          [ownerId, name, limit]
        )
      ).rows;
      return rows.map(
        (r): RuleRun => ({
          name: r.name,
          at: iso(r.at),
          trigger: r.trigger === "test" ? "test" : "event",
          outcome: r.outcome,
          functionError: r.function_error,
          durationMs: Number(r.duration_ms),
          attempt: Number(r.attempt),
        })
      );
    },
    async waiting(ownerId, playerId) {
      const rows = (
        await pool.query(`SELECT rule, event, created_at FROM ${queue} WHERE owner_id = $1 AND player_id = $2 ORDER BY created_at, id`, [ownerId, playerId])
      ).rows;
      return rows.map((r) => ({ rule: r.rule, event: r.event, createdAt: iso(r.created_at) }));
    },
    async deletePlayer(ownerId, playerId, deletion) {
      if (deletion === undefined) return (await pool.query(`DELETE FROM ${queue} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId])).rowCount ?? 0;
      // The ownership check first, as an enqueue takes its fence first (`DeletionFence`).
      return transaction(pool, async (client) => {
        await checkDeletion(client, schema, deletion);
        return (await client.query(`DELETE FROM ${queue} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId])).rowCount ?? 0;
      });
    },
    async deleteWrittenBy(ownerId, playerId, writeId) {
      await pool.query(`DELETE FROM ${queue} WHERE owner_id = $1 AND player_id = $2 AND write_id = $3`, [ownerId, playerId, writeId]);
    },
    async getAnalytics(ownerId) {
      return analyticsOne(pool, ownerId);
    },
    async putAnalytics(ownerId, settings, { at, expected }) {
      return transaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`event-analytics\n${ownerId}`]);
        const current = await analyticsOne(client, ownerId);
        if ((current?.revision ?? null) !== expected) return null;
        await client.query(
          `INSERT INTO ${analyticsTable} (owner_id, settings, revision, updated_at) VALUES ($1, $2, $3, $4)
           ON CONFLICT (owner_id) DO UPDATE SET settings = EXCLUDED.settings, revision = EXCLUDED.revision, updated_at = EXCLUDED.updated_at`,
          [ownerId, settings, (current?.revision ?? 0) + 1, at]
        );
        return analyticsOne(client, ownerId);
      });
    },
    async deleteAnalytics(ownerId) {
      return transaction(pool, async (client) => {
        // The lock `putAnalytics` takes: a put that read the revision before this delete never inserts after it.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`event-analytics\n${ownerId}`]);
        return ((await client.query(`DELETE FROM ${analyticsTable} WHERE owner_id = $1`, [ownerId])).rowCount ?? 0) > 0;
      });
    },
  };
}

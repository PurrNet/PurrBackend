import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { hostingNoticeKind, type HostingLiveAlertStore, type HostingNoticeClaim, type HostingNoticeStore } from "../ports.ts";
import { transaction } from "./pool.ts";

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,48}$/;
const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();

/**
 * The notices waiting to be sent, in PostgreSQL. Several backend instances claim at once: `FOR UPDATE SKIP LOCKED`
 * gives each due row to one of them, and moving its due time to the lease's end keeps it theirs until they try it again,
 * finish it or stop (then the next claim after the lease takes it).
 */
export function createPostgresHostingNoticeStore(pool: Pool, schema: string): HostingNoticeStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.hosting_notices`;

  return {
    async add(ownerId, notice, dueAt) {
      const { projectId, scope, kind, brokenVersion, rolledBackTo, reason, at } = notice;
      const result = await pool.query(
        `INSERT INTO ${table} (owner_id, broken_version, project_id, scope, kind, rolled_back_to, reason, at, due_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (owner_id, broken_version) DO NOTHING`,
        [ownerId, brokenVersion, projectId, scope, kind, rolledBackTo, reason, at, dueAt]
      );
      return (result.rowCount ?? 0) > 0;
    },
    async claimDue(now, leaseUntil, limit) {
      return transaction(pool, async (client) => {
        const rows = (
          await client.query(
            `SELECT owner_id, broken_version, project_id, scope, kind, rolled_back_to, reason, at, attempts
               FROM ${table} WHERE due_at <= $1
              ORDER BY due_at, owner_id COLLATE "C", broken_version COLLATE "C" LIMIT $2
              FOR UPDATE SKIP LOCKED`,
            [now, limit]
          )
        ).rows;
        const claims: HostingNoticeClaim[] = [];
        for (const row of rows) {
          const token = randomBytes(16).toString("base64url");
          await client.query(`UPDATE ${table} SET due_at = $1, lease_token = $2 WHERE owner_id = $3 AND broken_version = $4`, [
            leaseUntil,
            token,
            row.owner_id,
            row.broken_version,
          ]);
          claims.push({
            ownerId: row.owner_id,
            notice: {
              projectId: row.project_id,
              scope: row.scope,
              kind: hostingNoticeKind(row.kind),
              brokenVersion: row.broken_version,
              rolledBackTo: row.rolled_back_to,
              reason: row.reason,
              at: iso(row.at),
            },
            attempts: Number(row.attempts),
            token,
          });
        }
        return claims;
      });
    },
    async retry(claim, dueAt) {
      const result = await pool.query(
        `UPDATE ${table} SET due_at = $1, attempts = attempts + 1, lease_token = NULL
          WHERE owner_id = $2 AND broken_version = $3 AND lease_token = $4`,
        [dueAt, claim.ownerId, claim.notice.brokenVersion, claim.token]
      );
      return (result.rowCount ?? 0) > 0;
    },
    async finish(claim) {
      const result = await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND broken_version = $2 AND lease_token = $3`, [
        claim.ownerId,
        claim.notice.brokenVersion,
        claim.token,
      ]);
      return (result.rowCount ?? 0) > 0;
    },
  };
}

/**
 * The live check's marks in PostgreSQL (`HostingLiveAlertStore`). One upsert per mark: of instances marking the same
 * version at once, the row's conflict lets one insert it and leaves the others' update with nothing to change.
 */
export function createPostgresHostingLiveAlertStore(pool: Pool, schema: string): HostingLiveAlertStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.hosting_live_alerts`;
  return {
    async mark(ownerId, version, since) {
      const result = await pool.query(
        `INSERT INTO ${table} AS a (owner_id, version, since) VALUES ($1, $2, $3)
         ON CONFLICT (owner_id) DO UPDATE SET version = EXCLUDED.version, since = EXCLUDED.since
          WHERE a.version <> EXCLUDED.version`,
        [ownerId, version, since]
      );
      return (result.rowCount ?? 0) > 0;
    },
    async clear(ownerId, version) {
      const result = await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND version = $2`, [ownerId, version]);
      return (result.rowCount ?? 0) > 0;
    },
  };
}

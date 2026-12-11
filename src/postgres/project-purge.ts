import type { Pool } from "pg";
import type { ProjectPurge } from "../ports.ts";
import { PURGE_COUNTERS, PURGE_LEFT_BY_SWEEP, projectOwnerRange, publisherOwnerRange } from "../purge.ts";

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,48}$/;
const TABLE_RE = /^[a-z_][a-z0-9_]{0,62}$/;
/** Rows one statement deletes: short statements, so a purge never holds many locks for long. */
const BATCH = 500;

/**
 * A purged project's rows in PostgreSQL (`ProjectPurge`): every row of every table of the schema with an `owner_id`
 * that is one of the project's owner ids, the tables found from the catalog, so a table added later is covered. Batches
 * by `ctid`, each its own statement. Owner ids are matched in byte order (`COLLATE "C"`), whatever the database's
 * collation, so `project:p1` never reaches `project:p10`. The queued file objects are left to the sweep, and count as
 * remaining until it removed them; deleting a file's row queues its object (the trigger), as for any removal.
 */
export function createPostgresProjectPurge(pool: Pool, schema: string): ProjectPurge {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  let tables: string[] | null = null;
  const tablesOf = async (): Promise<string[]> => {
    if (tables) return tables;
    const { rows } = await pool.query(
      `SELECT c.table_name FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = $1 AND c.column_name = 'owner_id' AND t.table_type = 'BASE TABLE'
        ORDER BY c.table_name`,
      [schema]
    );
    const found = rows.map((r: { table_name: string }) => r.table_name).filter((name: string) => TABLE_RE.test(name));
    // Files first: their rows queue the objects the sweep removes, which takes a while.
    found.sort((a: string, b: string) => Number(b === "player_files") - Number(a === "player_files"));
    tables = found;
    return found;
  };
  const WHERE =
    `(owner_id = $1 OR (owner_id COLLATE "C" >= $2 AND owner_id COLLATE "C" < $3)` +
    ` OR (owner_id COLLATE "C" >= $4 AND owner_id COLLATE "C" < $5))`;

  /** Deletes at most `budget` rows matching `WHERE` with `args`, then counts what is left. */
  async function purgeWhere(args: string[], budget: number, until = Infinity): Promise<{ removed: number; remaining: number }> {
    let removed = 0;
    // Past `until` no batch starts once one removed anything: every call makes progress, and stops near its deadline.
    const going = () => removed === 0 || Date.now() < until;
    for (const table of await tablesOf()) {
      if (PURGE_LEFT_BY_SWEEP.includes(table) || PURGE_COUNTERS.includes(table)) continue;
      while (removed < budget && going()) {
        const batch = Math.min(BATCH, budget - removed);
        const result = await pool.query(
          `DELETE FROM ${schema}.${table} WHERE ctid = ANY(ARRAY(SELECT ctid FROM ${schema}.${table} WHERE ${WHERE} LIMIT $6))`,
          [...args, batch]
        );
        const done = result.rowCount ?? 0;
        removed += done;
        if (done < batch) break;
      }
      if (removed >= budget || !going()) break;
    }
    let remaining = 0;
    for (const table of await tablesOf()) {
      if (PURGE_COUNTERS.includes(table)) continue;
      remaining += Number((await pool.query(`SELECT count(*) AS n FROM ${schema}.${table} WHERE ${WHERE}`, args)).rows[0].n);
    }
    if (remaining === 0) {
      for (const table of await tablesOf()) {
        if (PURGE_COUNTERS.includes(table)) await pool.query(`DELETE FROM ${schema}.${table} WHERE ${WHERE}`, args);
      }
    }
    return { removed, remaining };
  }

  return {
    async purge(projectId, budget, until) {
      const range = projectOwnerRange(projectId);
      const args = [range.exact, range.from, range.to, range.importsFrom, range.importsTo];
      const result = await purgeWhere(args, budget, until);
      // The files' byte counter is the project's, not an owner's: it goes once no file row of the project is left.
      const files = Number((await pool.query(`SELECT count(*) AS n FROM ${schema}.player_files WHERE ${WHERE}`, args)).rows[0].n);
      if (files === 0) await pool.query(`DELETE FROM ${schema}.project_file_bytes WHERE project = $1`, [projectId]);
      return result;
    },
    async purgePublisher(publisherId, budget, until) {
      // One range, given twice; the exact id is the range's own start, which no owner id is.
      const range = publisherOwnerRange(publisherId);
      return purgeWhere([range.from, range.from, range.to, range.from, range.to], budget, until);
    },
  };
}

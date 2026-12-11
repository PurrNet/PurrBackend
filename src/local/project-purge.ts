import type { DatabaseSync } from "node:sqlite";
import type { ProjectPurge } from "../ports.ts";
import { PURGE_COUNTERS, PURGE_LEFT_BY_SWEEP, projectOwnerRange, publisherOwnerRange } from "../purge.ts";

/**
 * A purged project's rows in SQLite (`ProjectPurge`): every row of every table with an `owner_id` that is one of the
 * project's owner ids, found from the schema itself, so a table added later is covered without anyone remembering it.
 * The queued file objects (`file_objects_pending`) are left to the sweep, which removes their bytes first; they count
 * as remaining until it has. Deleting a file's row queues its object (the triggers), as for any removal.
 */
export function createSqliteProjectPurge(db: DatabaseSync): ProjectPurge {
  /** `key`: the row value a batch is chosen by; `columns`: the same as a select list. */
  type Table = { name: string; key: string; columns: string };
  let tables: Table[] | null = null;
  const tablesOf = (): Table[] => {
    if (tables) return tables;
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(
      (r) => r.name
    );
    const found: Table[] = [];
    for (const name of names) {
      const columns = db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string; pk: number | bigint }[];
      if (!columns.some((c) => c.name === "owner_id")) continue;
      // A batch is chosen by the table's own key (a WITHOUT ROWID table has no rowid); the rowid where it has none.
      const pk = columns.filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((c) => `"${c.name}"`);
      found.push(pk.length > 0 ? { name, key: `(${pk.join(", ")})`, columns: pk.join(", ") } : { name, key: "rowid", columns: "rowid" });
    }
    // Files first: their rows queue the objects the sweep removes, which takes a while.
    found.sort((a, b) => Number(b.name === "player_files") - Number(a.name === "player_files"));
    tables = found;
    return found;
  };
  const WHERE = "(owner_id = ? OR (owner_id >= ? AND owner_id < ?) OR (owner_id >= ? AND owner_id < ?))";

  /** Deletes at most `budget` rows matching `WHERE` with `args`, then counts what is left. */
  function purgeWhere(args: string[], budget: number, until = Infinity): { removed: number; remaining: number } {
    let removed = 0;
    // Past `until` no batch starts once one removed anything: every call makes progress, and stops near its deadline.
    const going = () => removed === 0 || Date.now() < until;
    for (const table of tablesOf()) {
      if (PURGE_LEFT_BY_SWEEP.includes(table.name) || PURGE_COUNTERS.includes(table.name)) continue;
      while (removed < budget && going()) {
        const batch = Math.min(500, budget - removed);
        const done = Number(
          db
            .prepare(`DELETE FROM "${table.name}" WHERE ${table.key} IN (SELECT ${table.columns} FROM "${table.name}" WHERE ${WHERE} LIMIT ?)`)
            .run(...args, batch).changes
        );
        removed += done;
        if (done < batch) break;
      }
      if (removed >= budget || !going()) break;
    }
    let remaining = 0;
    for (const table of tablesOf()) {
      if (PURGE_COUNTERS.includes(table.name)) continue;
      const row = db.prepare(`SELECT count(*) AS n FROM "${table.name}" WHERE ${WHERE}`).get(...args) as { n: number | bigint };
      remaining += Number(row.n);
    }
    if (remaining === 0) {
      for (const table of tablesOf()) if (PURGE_COUNTERS.includes(table.name)) db.prepare(`DELETE FROM "${table.name}" WHERE ${WHERE}`).run(...args);
    }
    return { removed, remaining };
  }

  return {
    async purge(projectId, budget, until) {
      const range = projectOwnerRange(projectId);
      const args = [range.exact, range.from, range.to, range.importsFrom, range.importsTo];
      const result = purgeWhere(args, budget, until);
      // The files' byte counter is the project's, not an owner's: it goes once no file row of the project is left.
      const files = db.prepare(`SELECT count(*) AS n FROM player_files WHERE ${WHERE}`).get(...args) as { n: number | bigint };
      if (Number(files.n) === 0) db.prepare("DELETE FROM project_file_bytes WHERE project = ?").run(projectId);
      return result;
    },
    async purgePublisher(publisherId, budget, until) {
      // One range, given twice; the exact id is the range's own start, which no owner id is.
      const range = publisherOwnerRange(publisherId);
      return purgeWhere([range.from, range.from, range.to, range.from, range.to], budget, until);
    },
  };
}

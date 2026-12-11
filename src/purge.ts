// A purged project's rows (`ProjectPurge` in ports.ts): which owner ids are the project's, and what a purge leaves to
// the sweep. Shared by the SQLite and PostgreSQL purges so both reach exactly the same rows.

/**
 * Every owner id of the project: `project:<id>` itself (rows from before scopes) and every id that starts with
 * `project:<id>:` (each scope's `project:<id>:scope:<scope>`, and project-wide keys such as the payments ledger's
 * `project:<id>:scopes`). A project id never holds `:` (the teardown route checks it), so no other project's id starts
 * with that; `to` is the first string after every such id in byte order (`;` follows `:`). The legacy-import ledger
 * (`importLedgerOwner` in app.ts) lives under `imports:<id>:scope:<scope>`, an owner id no project has, so it is a second
 * range of its own (`importsFrom` to `importsTo`), bounded the same way.
 */
export function projectOwnerRange(projectId: string): {
  exact: string;
  from: string;
  to: string;
  importsFrom: string;
  importsTo: string;
} {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(projectId)) throw new Error("a project id of letters, digits and - only");
  return {
    exact: `project:${projectId}`,
    from: `project:${projectId}:`,
    to: `project:${projectId};`,
    importsFrom: `imports:${projectId}:`,
    importsTo: `imports:${projectId};`,
  };
}

/**
 * Every owner id of a publisher's data: `publisher:<id>:scope:<scope>` (`publisherOwner` in app.ts) for every scope,
 * from `publisher:<id>:` to `publisher:<id>;` in byte order. A publisher id holds no `:` (the same pattern as app.ts's
 * `PUBLISHER_ID_RE`), so no other publisher's ids fall in it. A publisher is a website account; its data goes when the
 * account is deleted.
 */
export function publisherOwnerRange(publisherId: string): { from: string; to: string } {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(publisherId)) throw new Error("a publisher id of letters, digits, _ and - only");
  return { from: `publisher:${publisherId}:`, to: `publisher:${publisherId};` };
}

/**
 * Tables a purge does not delete from: the queued file objects, which the sweep (`removeDueObjects`) removes once their
 * bytes are gone from storage. They still count as left, so a teardown is not done before the bytes are.
 */
export const PURGE_LEFT_BY_SWEEP: readonly string[] = ["file_objects_pending"];

/**
 * Counters kept by triggers on other tables' rows (`project_data_bytes`): no data of their own, so not counted as
 * left. Deleting the rows they count brings them to zero; their own rows go in the call that finds nothing else left.
 */
export const PURGE_COUNTERS: readonly string[] = ["project_data_bytes"];

// `npm run prune-versions [-- --delete] [-- --older-than-days N]`: the one-off pass over the bucket's old versions
// (`src/prune-versions.ts`; README, "Pruning old versions"). A fourth entry point beside `main.ts`: it reads the same
// configuration and opens the same PostgreSQL and S3 clients, never the app. Without `--delete` it is a dry run that
// lists, reads and reports, and deletes nothing. Run it on a deployed machine (`fly ssh console`), so the bucket's and
// the database's credentials never leave it; it prints no secret, no player and no object key.

import { loadConfig } from "./config.ts";
import { formatPruneReport, parsePruneArguments, pruneOrphanVersions, readIndexedObjects } from "./prune-versions.ts";
import { createS3ObjectStorage } from "./s3/storage.ts";

async function run(): Promise<number> {
  let options;
  try {
    options = parsePruneArguments(process.argv.slice(2));
  } catch (err) {
    console.error(`[prune] ${(err as Error).message}`);
    return 2;
  }
  const config = loadConfig(process.env);
  if (!config.s3 || !config.database) {
    // A folder on this machine keeps no versions; an index in SQLite is not what a deployment with a bucket reads.
    console.error("[prune] needs both PostgreSQL (PURR_BACKEND_DATABASE_URL) and S3 (PURR_BACKEND_S3_*) configured; nothing was done");
    return 2;
  }
  const bucket = createS3ObjectStorage(config.s3);
  const { openPostgresPool } = await import("./postgres/pool.ts");
  const pool = await openPostgresPool({ ...config.database, poolMax: 1 }, "purrnet-backend-prune");
  try {
    console.log(`[prune] ${bucket.describe()}, schema ${config.database.schema}`);
    const report = await pruneOrphanVersions(
      {
        listVersions: (prefix) => bucket.listVersions(prefix),
        readIndex: () => readIndexedObjects(pool, config.database!.schema),
        deleteVersion: (key, versionId) => bucket.deleteVersion(key, versionId),
        now: () => new Date(),
      },
      options
    );
    console.log(formatPruneReport(report));
    return report.refusal && report.remove ? 1 : 0;
  } catch (err) {
    // The storage's messages are the status only; a database error says what failed, never a credential. A listing or
    // database failure comes before any delete, so nothing was deleted; a delete's failure says how many went first.
    console.error(`[prune] stopped: ${err instanceof Error ? err.message : "unknown error"}`);
    return 1;
  } finally {
    await pool.end().catch(() => {});
  }
}

// Not process.exit: fetch's keep-alive sockets are still closing, and exiting under them aborts Node on Windows.
process.exitCode = await run();

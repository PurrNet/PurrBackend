import type { Pool, PoolClient } from "pg";
import { statementTimeoutMs, type DatabaseConfig } from "../config.ts";
import { DatabaseBusyError } from "../ports.ts";

/**
 * Runs `fn` in one transaction on a client of its own. Every checkout of a client goes through here: pg emits
 * "error" on a checked-out client whose server connection ends (a restart, a failover, pg_terminate_backend),
 * and with no listener Node throws it as uncaught and the process goes down. The listener holds the error for
 * the checkout; the call rejects (our failure, a 5xx), and a client that broke is released with the error so the
 * pool discards it instead of handing a dead connection to the next caller.
 */
export async function transaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const onError = (err: Error) => {
    broken ??= err;
  };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    // A rollback that fails means the connection is gone: never give that client back for reuse.
    await client.query("ROLLBACK").catch((rollbackErr: Error) => {
      broken ??= rollbackErr;
    });
    throw err;
  } finally {
    // The pool puts its own listener back on release; ours goes first so nothing is attached twice.
    client.removeListener("error", onError);
    client.release(broken);
  }
}

/**
 * pg-pool's own words when no connection came free within `connectionTimeoutMillis`. It has no error code; the
 * message is all there is, and a test (`production.test.ts`, "one player's burst never starves the pool") breaks
 * if a new pg-pool words it differently.
 */
const POOL_TIMEOUT_MESSAGE = "timeout exceeded when trying to connect";

/**
 * Turns a wait for a connection that ran out into `DatabaseBusyError` (503 `database_busy`, retry-safe: nothing
 * was asked of the database), for every checkout: `transaction` and `pool.query` both go through `pool.connect`.
 */
export function guardPool<P extends Pool>(pool: P): P {
  const busy = (err: unknown) => (err instanceof Error && err.message === POOL_TIMEOUT_MESSAGE ? new DatabaseBusyError() : err);
  const connect = pool.connect.bind(pool) as (callback?: (err: unknown, client?: PoolClient, done?: unknown) => void) => unknown;
  (pool as { connect: unknown }).connect = (callback?: (err: unknown, client?: PoolClient, done?: unknown) => void) => {
    if (callback) return connect((err, client, done) => callback(busy(err), client, done));
    return (connect() as Promise<PoolClient>).catch((err: unknown) => {
      throw busy(err);
    });
  };
  return pool;
}

/**
 * The PostgreSQL pool as the service opens it: TLS as configured, a statement timeout set here or (behind a
 * transaction pooler) checked on the role. Shared by the service (`main.ts`) and the latency probe
 * (`probe-main.ts`), so the probe measures the connection the service really uses.
 */
export async function openPostgresPool(database: DatabaseConfig, applicationName = "purrnet-backend"): Promise<Pool> {
  // Loaded only when used: a local run needs no Postgres driver at all.
  const { default: pg } = await import("pg");
  const pool = guardPool(new pg.Pool({
    connectionString: database.url,
    max: database.poolMax,
    ssl:
      database.tls === "off"
        ? false
        : {
          rejectUnauthorized: database.tls === "verify",
          ...(database.ca ? { ca: database.ca } : {}),
        },
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    // A transaction pooler refuses this as a startup parameter; the role carries it there, checked below.
    ...(database.pooler === "none" ? { statement_timeout: 10_000 } : {}),
    application_name: applicationName,
  }));
  // An idle connection the server drops must not take the process down.
  pool.on("error", (err) => console.error("[backend] database connection error:", err.message));
  if (database.pooler === "transaction") {
    const shown = await pool.query("SHOW statement_timeout");
    statementTimeoutMs(String(shown.rows[0]?.statement_timeout ?? ""));
  }
  return pool;
}

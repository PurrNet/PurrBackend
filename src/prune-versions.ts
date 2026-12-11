// The one-off pass over a versioned bucket's old versions. Every delete now removes every version of its object;
// objects deleted by older builds, whose queue
// records (`file_objects_pending`) are long gone, may still have versions in a B2 bucket that nothing points at. This
// finds every key under `players/` that neither `player_files` nor `file_objects_pending` names (the only two tables
// that address an object: nothing else of the backend's is stored in the bucket) and, with `--delete` only, deletes
// every version of each one whose newest version is older than the safety age.
//
// Fail closed: the whole bucket is listed and the index read before anything is deleted, and any failure of either
// stops it. A key outside the players' layout is never touched. A file the index points at, written well before the
// listing began, that the bucket does not hold refuses `--delete`: it means the keys computed here are not the app's,
// and every key would look orphaned. The report names projects and scopes, never a player or an object key.
//
// Run by `src/prune-versions-main.ts` (`npm run prune-versions`); tests in `test/prune-versions.test.ts` and, against
// the local containers, `test/production.test.ts`.

import type { Pool } from "pg";
import { objectKey } from "./app.ts";
import { transaction } from "./postgres/pool.ts";
import { filePath } from "./ports.ts";
import type { ObjectVersion } from "./s3/storage.ts";

/** Every key the app writes starts here (`objectKey`). */
const PLAYERS_PREFIX = "players/";
/** `players/<project>/<scope>/<player hash>/<path>`: what `objectKey` makes. Anything else is not the app's. */
const LAYOUT_RE = /^(players\/[^/]+\/[^/]+\/)[0-9a-f]{32}\/(.+)$/;
/** Any project scope's owner id, as loosely as it could be written: a row it fails to read stops the pass. */
const OWNER_RE = /^project:([^:]+):scope:([^:]+)$/;
/** How long before the listing began a file must have been written for its absence from the bucket to mean something. */
const MISSING_MARGIN_MS = 10 * 60_000;
/** Keys deleted at once. */
const DELETE_CONCURRENCY = 8;
const DAY_MS = 86_400_000;
const MAX_OLDER_THAN_DAYS = 3650;
const DEFAULT_OLDER_THAN_DAYS = 7;

/** An object a row of the index names: a file (`updatedAt` set) or a queued object (`updatedAt` null). */
export interface IndexedObject {
  ownerId: string;
  playerId: string;
  entityId: string;
  name: string;
  objectId: string;
  updatedAt: string | null;
}

export interface PruneDeps {
  listVersions(prefix: string): AsyncIterable<ObjectVersion[]>;
  readIndex(): Promise<IndexedObject[]>;
  deleteVersion(key: string, versionId: string): Promise<void>;
  now(): Date;
}

export interface PruneOptions {
  /** False: a dry run, which deletes nothing. */
  remove: boolean;
  olderThanDays: number;
}

export interface Tally {
  keys: number;
  versions: number;
  bytes: number;
}

export interface PrefixReport {
  /** `players/<project>/<scope>/`. */
  prefix: string;
  /** Keys the index points at (never touched). */
  inUse: Tally;
  /** Keys it does not. */
  orphaned: Tally;
  /** Orphans whose newest version is older than the safety age: what `--delete` deletes. */
  due: Tally;
}

export interface PruneReport {
  remove: boolean;
  olderThanDays: number;
  listedAt: string;
  cutoff: string;
  prefixes: PrefixReport[];
  /** Keys under `players/` outside the layout (never touched). */
  outside: Tally;
  /** Files the index points at, written before the listing began, that the bucket does not hold. */
  missing: number;
  /** Why `--delete` deletes nothing, or null. */
  refusal: string | null;
  /** What was deleted; null on a dry run or a refusal. */
  deleted: Tally | null;
}

interface KeyVersions {
  ids: string[];
  bytes: number;
  newest: number;
  live: boolean;
}

const emptyTally = (): Tally => ({ keys: 0, versions: 0, bytes: 0 });
function add(tally: Tally, key: KeyVersions): void {
  tally.keys++;
  tally.versions += key.ids.length;
  tally.bytes += key.bytes;
}

/** `--delete` and `--older-than-days <n>`; anything else is refused, so a typo never runs a pass nobody asked for. */
export function parsePruneArguments(argv: string[]): PruneOptions {
  const options: PruneOptions = { remove: false, olderThanDays: DEFAULT_OLDER_THAN_DAYS };
  for (let i = 0; i < argv.length; i++) {
    const argument = argv[i];
    if (argument === "--delete") {
      options.remove = true;
    } else if (argument === "--older-than-days") {
      const value = argv[++i] ?? "";
      if (!/^\d{1,4}$/.test(value) || Number(value) < 1 || Number(value) > MAX_OLDER_THAN_DAYS) {
        throw new Error(`--older-than-days takes whole days from 1 to ${MAX_OLDER_THAN_DAYS}`);
      }
      options.olderThanDays = Number(value);
    } else {
      throw new Error(`unknown argument ${JSON.stringify(argument)}: the options are --delete and --older-than-days <days>`);
    }
  }
  return options;
}

/** The object key every row names, computed by the app's own `objectKey`. A row whose owner is no project scope stops it. */
function keysOf(rows: IndexedObject[]): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) keys.add(keyOf(row));
  return keys;
}

function keyOf(row: IndexedObject): string {
  const owner = OWNER_RE.exec(row.ownerId);
  if (!owner) throw new Error("an index row's owner id is not a project scope, so its object's key cannot be known; nothing was deleted");
  return objectKey({ projectId: owner[1], scope: owner[2] }, row.playerId, filePath(row.entityId, row.name), row.objectId);
}

/**
 * The pass: lists every version under `players/`, then reads the index (so any object listed was already reserved in
 * it when it was written: an upload reserves its object before it stores the bytes), then, with `remove`, deletes.
 */
export async function pruneOrphanVersions(deps: PruneDeps, options: PruneOptions): Promise<PruneReport> {
  const listedAt = deps.now();
  const cutoff = listedAt.getTime() - options.olderThanDays * DAY_MS;

  const listed = new Map<string, KeyVersions>();
  for await (const page of deps.listVersions(PLAYERS_PREFIX)) {
    for (const version of page) {
      const key = listed.get(version.key) ?? { ids: [], bytes: 0, newest: 0, live: false };
      key.ids.push(version.versionId);
      key.bytes += version.size;
      key.newest = Math.max(key.newest, Date.parse(version.lastModified));
      key.live ||= !version.deleteMarker;
      listed.set(version.key, key);
    }
  }

  const rows = await deps.readIndex();
  const referenced = keysOf(rows);
  let missing = 0;
  for (const row of rows) {
    if (row.updatedAt === null || Date.parse(row.updatedAt) > listedAt.getTime() - MISSING_MARGIN_MS) continue;
    if (!listed.get(keyOf(row))?.live) missing++;
  }

  const prefixes = new Map<string, PrefixReport>();
  const outside = emptyTally();
  const due: Array<[string, KeyVersions]> = [];
  for (const [key, versions] of listed) {
    const layout = LAYOUT_RE.exec(key);
    // Every segment must be one a request can address as it is (no empty, "." or ".."): otherwise it is not ours.
    if (!layout || layout[2].split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
      add(outside, versions);
      continue;
    }
    let report = prefixes.get(layout[1]);
    if (!report) {
      report = { prefix: layout[1], inUse: emptyTally(), orphaned: emptyTally(), due: emptyTally() };
      prefixes.set(layout[1], report);
    }
    if (referenced.has(key)) {
      add(report.inUse, versions);
      continue;
    }
    add(report.orphaned, versions);
    if (versions.newest < cutoff) {
      add(report.due, versions);
      due.push([key, versions]);
    }
  }

  const refusal =
    missing > 0
      ? `${missing} file${missing === 1 ? "" : "s"} the index points at, written before the listing began, ` +
        "not in the bucket: the keys computed here may not be the app's, so --delete deletes nothing"
      : null;
  const result: PruneReport = {
    remove: options.remove,
    olderThanDays: options.olderThanDays,
    listedAt: listedAt.toISOString(),
    cutoff: new Date(cutoff).toISOString(),
    prefixes: [...prefixes.values()].sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0)),
    outside,
    missing,
    refusal,
    deleted: null,
  };
  if (!options.remove || refusal) return result;

  const deleted = emptyTally();
  let failure: unknown = null;
  let next = 0;
  const worker = async () => {
    while (failure === null && next < due.length) {
      const [key, versions] = due[next++];
      try {
        for (const id of versions.ids) {
          await deps.deleteVersion(key, id);
          deleted.versions++;
        }
        deleted.keys++;
        deleted.bytes += versions.bytes;
      } catch (err) {
        // The storage's own messages are the status only; anything else might name the key.
        failure ??= err instanceof Error && err.message.startsWith("storage delete failed") ? err : new Error("storage delete failed");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, due.length) }, worker));
  if (failure !== null) {
    throw new Error(`stopped after deleting ${deleted.versions} version(s): ${(failure as Error).message}`);
  }
  result.deleted = deleted;
  return result;
}

/**
 * Every object the index names, from one snapshot of both tables (REPEATABLE READ, READ ONLY), so a file that moves
 * from `player_files` to `file_objects_pending` while it is read is seen in one of them.
 */
export async function readIndexedObjects(pool: Pool, schema: string): Promise<IndexedObject[]> {
  if (!/^[a-z_][a-z0-9_]{0,48}$/.test(schema)) throw new Error("Invalid schema name");
  return transaction(pool, async (client) => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    // Two whole-table reads, once: longer than the service's 10 seconds may be needed on a large index.
    await client.query("SET LOCAL statement_timeout = '120s'");
    const files = await client.query<{ owner_id: string; player_id: string; entity_id: string; name: string; object_id: string; updated_at: Date }>(
      `SELECT owner_id, player_id, entity_id, name, object_id, updated_at FROM ${schema}.player_files`
    );
    const queued = await client.query<{ owner_id: string; player_id: string; entity_id: string; name: string; object_id: string }>(
      `SELECT owner_id, player_id, entity_id, name, object_id FROM ${schema}.file_objects_pending`
    );
    return [
      ...files.rows.map((r) => ({
        ownerId: r.owner_id,
        playerId: r.player_id,
        entityId: r.entity_id,
        name: r.name,
        objectId: r.object_id,
        updatedAt: new Date(r.updated_at).toISOString(),
      })),
      ...queued.rows.map((r) => ({ ownerId: r.owner_id, playerId: r.player_id, entityId: r.entity_id, name: r.name, objectId: r.object_id, updatedAt: null })),
    ];
  });
}

function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

const tallyText = (t: Tally) => `${t.keys} keys, ${t.versions} versions, ${bytes(t.bytes)}`;

/** The report as printed: projects and scopes only, never a player hash or an object key. */
export function formatPruneReport(report: PruneReport): string {
  const total = { inUse: emptyTally(), orphaned: emptyTally(), due: emptyTally() };
  for (const p of report.prefixes) {
    for (const part of ["inUse", "orphaned", "due"] as const) {
      total[part].keys += p[part].keys;
      total[part].versions += p[part].versions;
      total[part].bytes += p[part].bytes;
    }
  }
  const lines = [
    report.remove ? "[prune] --delete: deleting every version of each orphan that is due" : "[prune] dry run: nothing is deleted (add --delete to delete what is due)",
    `[prune] listed ${PLAYERS_PREFIX} at ${report.listedAt}; due = not in the index and newest version before ${report.cutoff} (${report.olderThanDays} days)`,
  ];
  for (const p of report.prefixes) {
    lines.push(`  ${p.prefix}`, `    in use:   ${tallyText(p.inUse)}`, `    orphaned: ${tallyText(p.orphaned)}`, `    due:      ${tallyText(p.due)}`);
  }
  lines.push(
    `[prune] total in use:   ${tallyText(total.inUse)}`,
    `[prune] total orphaned: ${tallyText(total.orphaned)}`,
    `[prune] total due:      ${tallyText(total.due)}`,
    `[prune] outside the players' layout (never touched): ${tallyText(report.outside)}`,
    `[prune] files in the index missing from the bucket: ${report.missing}`
  );
  if (report.refusal) lines.push(`[prune] refused: ${report.refusal}`);
  if (report.deleted) lines.push(`[prune] deleted: ${tallyText(report.deleted)}`);
  return lines.join("\n");
}

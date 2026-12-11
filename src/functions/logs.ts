// What a hosted function logged. The wrapper collects the
// function's `ctx.Log` lines for one call and returns them with its answer, as `logs`; nothing reaches the hosting
// platform's own logs. The backend cuts them at a bound and keeps them in its own store (`FunctionLogStore`).

import type { FunctionLogEntry } from "../ports.ts";

/** The most a call's log keeps, in UTF-8 bytes of its lines. */
export const MAX_LOG_BYTES = 16 * 1024;
/** The most lines a call's log keeps. */
export const MAX_LOG_LINES = 200;
/** The most entries kept per player (or for a scope's calls for no player): the newest. */
export const MAX_LOGS_PER_SUBJECT = 200;
/**
 * The most entries one scope keeps across all its subjects, the newest: any player id
 * is a subject, so the per-subject bound alone let one scope fill the database. At 16 KB of lines each, at most about
 * 80 MB a scope.
 */
export const MAX_LOGS_PER_OWNER = 5_000;
/** How long every entry is kept: one player's call can log another player's id, which no deletion of theirs finds. */
export const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * The most a call's `logs` take in its answer, written as JSON: every byte escaped at worst (`\u0000`, six), and each
 * line's quotes and comma. A hosted answer is read up to its result's bound, the envelope and this.
 */
export const MAX_LOG_JSON_BYTES = 6 * MAX_LOG_BYTES + 3 * MAX_LOG_LINES + 16;
/** The line that ends a log that was cut. */
export const LOG_CUT_LINE = "[the rest of this call's log was cut: 16 KB and 200 lines at most]";

const OUTCOMES: readonly FunctionLogEntry["outcome"][] = ["ok", "error", "failed", "timeout"];

/**
 * The lines of a hosted answer's `logs`, within the bounds: strings only (anything else is dropped), each line whole or
 * not at all, and a last line saying so when something was cut. Not an array: no lines.
 */
export function boundedLogLines(logs: unknown): string[] {
  if (!Array.isArray(logs)) return [];
  const lines: string[] = [];
  let bytes = 0;
  let cut = false;
  for (const line of logs) {
    if (typeof line !== "string") continue;
    const size = Buffer.byteLength(line, "utf8");
    if (lines.length >= MAX_LOG_LINES || bytes + size > MAX_LOG_BYTES) {
      cut = true;
      break;
    }
    lines.push(line);
    bytes += size;
  }
  if (cut) lines.push(LOG_CUT_LINE);
  return lines;
}

/** A stored log row as an entry; a row that does not read is a broken store, never shown as something else. */
export function functionLogOf(row: { call_id: string; function: string; at: string; outcome: string; lines: string }): FunctionLogEntry {
  const outcome = OUTCOMES.find((o) => o === row.outcome);
  const lines: unknown = JSON.parse(row.lines);
  if (!outcome || !Array.isArray(lines) || !lines.every((l) => typeof l === "string")) throw new Error("a stored function log in an unknown form");
  return { callId: row.call_id, function: row.function, at: row.at, outcome, lines };
}

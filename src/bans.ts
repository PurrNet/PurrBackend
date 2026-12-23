/** What a player ban is made of, shared by the ban route (app.ts) and legacy imports (imports.ts). */

/** When a ban ends, as sent: ISO 8601 with seconds, at most milliseconds, and `Z` or an offset. */
const BAN_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-](\d{2}):(\d{2}))$/;

/**
 * A ban's end as `toISOString` writes it (so stored times compare as text), or undefined when the value is not a
 * time: not a string of the form above, a day or hour that does not exist (February 30 is not read as March 2), or
 * a moment past year 9999.
 */
export function banExpiry(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = BAN_TIME_RE.exec(value);
  if (!match) return undefined;
  const [year, month, day, hour, minute, second, offsetHours = 0, offsetMinutes = 0] = match.slice(1).map((part) => Number(part ?? 0));
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  if (hour > 23 || minute > 59 || second > 59 || offsetHours > 23 || offsetMinutes > 59) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return undefined;
  const iso = new Date(ms).toISOString();
  return /^\d{4}-/.test(iso) ? iso : undefined;
}

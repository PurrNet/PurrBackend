// The season calendar: a project's seasons, one after another, each with a name, a start and an end. One calendar
// serves everything seasonal: stats kept per season (`reset: "season"`, so a ranked leaderboard starts over each
// season and `?period=previous` is last season's board), and battle passes (`passes` in the item catalog), whose
// tiers are unlocked by such a stat and whose pass runs out when the season ends.
//
// Defined here once, as data, like the stat definitions (`stats.ts`): the JSON Schema below is what the service
// publishes (`GET /api/schema/seasons`), what an editor builds its form from, and what `validateSeasons` enforces.
// Add a field to the schema with a description first, then to the validator.
//
// A season that has started is history other things are counted in (stat periods, claims): its name and start never
// change; its end only moves to a moment still ahead (`startedChanges`); it is removed only once its claims have
// closed, `SEASON_CLAIM_DAYS` after its end, and then its claims go with it.

import { SEASON_CLAIM_DAYS } from "./ports.ts";

export interface Season {
  name: string;
  /** ISO 8601 in UTC, as `toISOString` writes it. */
  startsAt: string;
  endsAt: string;
  description?: string;
}

export interface SeasonCalendar {
  version: 1;
  /** Ordered by `startsAt`; never overlapping (one may start when the one before ends). */
  seasons: Season[];
}

export const MAX_SEASONS = 50;
/** The longest season, from `startsAt` to `endsAt`: a year (a leap year's). */
export const MAX_SEASON_DAYS = 366;
const MAX_DESCRIPTION = 200;
const DAY_MS = 86_400_000;
/** The service's name rule, as for data keys, stats and items. */
const SEASON_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A season's time: ISO 8601 in UTC, to the second or the millisecond. */
const SEASON_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/** What a project has without configuring anything: no seasons. */
export const DEFAULT_SEASONS: SeasonCalendar = { version: 1, seasons: [] };

/** JSON Schema (draft 2020-12) of a project's season calendar. Published as it is. */
export const SEASONS_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Seasons",
  description:
    `The project's seasons, one after another: what stats kept per season (reset \"season\") start over on, and what battle passes (passes in the item catalog) run for. Applies to one project and one scope (production, editor, ...). Every player reads it. A season that has started keeps its name and start; its end only moves to a moment still ahead, and once it has ended it does not change. It is removed only once its battle pass claims have closed (${SEASON_CLAIM_DAYS} days after its end), and then every claim of it goes too, which makes room for new seasons. Its name may be used again later: a new season of that name starts with no values and no claims.`,
  type: "object",
  additionalProperties: false,
  required: ["version", "seasons"],
  properties: {
    version: { const: 1, title: "Version", description: "The version of this format. Always 1." },
    seasons: {
      type: "array",
      title: "Seasons",
      description: `At most ${MAX_SEASONS}, each once by name, never overlapping (one may start the moment the one before ends). Kept in order of their start. A new season, or a change of one's start, must be ahead of now.`,
      maxItems: MAX_SEASONS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "startsAt", "endsAt"],
        properties: {
          name: {
            type: "string",
            title: "Name",
            description: "How games and battle passes refer to the season (a seasonal stat's period is season:<name>@<startsAt>): 1-64 letters, digits, . _ -, starting with a letter or digit. Fixed once the season has started.",
            pattern: SEASON_NAME_RE.source,
            examples: ["s1", "2027-spring"],
          },
          startsAt: {
            type: "string",
            title: "Starts at",
            description: "When the season starts, ISO 8601 in UTC (ending in Z). Fixed once it has started.",
            examples: ["2026-12-01T00:00:00Z"],
          },
          endsAt: {
            type: "string",
            title: "Ends at",
            description: `When the season ends, ISO 8601 in UTC (ending in Z): after startsAt, at most ${MAX_SEASON_DAYS} days after it. While the season runs it may move to another moment still ahead (every pass of it held moves with it); once it has ended it is fixed.`,
            examples: ["2027-03-01T00:00:00Z"],
          },
          description: {
            type: "string",
            title: "Description",
            description: "A note on the season, such as its theme. Every player reads it.",
            maxLength: MAX_DESCRIPTION,
          },
        },
      },
    },
  },
  examples: [
    {
      version: 1,
      seasons: [
        { name: "s1", startsAt: "2026-12-01T00:00:00Z", endsAt: "2027-03-01T00:00:00Z", description: "Winter" },
        { name: "s2", startsAt: "2027-03-01T00:00:00Z", endsAt: "2027-06-01T00:00:00Z" },
      ],
    },
  ],
} as const;

export interface SeasonsProblem {
  /** Where: a JSON pointer such as `/seasons/2/endsAt`. */
  path: string;
  message: string;
}

export type SeasonsValidation = { ok: true; calendar: SeasonCalendar } | { ok: false; problems: SeasonsProblem[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A time as given, rebuilt as `toISOString` writes it; null when it is not one, or names a day that does not exist. */
function seasonTime(value: unknown): string | null {
  if (typeof value !== "string" || !SEASON_TIME_RE.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  // February 30 would be read as a day in March: only a time that reads back as written is one.
  return iso.slice(0, 19) === value.slice(0, 19) ? iso : null;
}

/**
 * Checks a season calendar and returns it rebuilt from known fields only, ordered by start, times as `toISOString`
 * writes them. Every problem says where it is (as given) and what is allowed there. What may change of seasons that
 * started is not judged here: that depends on the time and the stored calendar (`startedChanges`).
 */
export function validateSeasons(input: unknown): SeasonsValidation {
  const problems: SeasonsProblem[] = [];
  const problem = (path: string, message: string) => void problems.push({ path, message });
  if (!isObject(input)) return { ok: false, problems: [{ path: "", message: `Must be an object with "version" and "seasons".` }] };
  for (const field of Object.keys(input)) {
    if (field !== "version" && field !== "seasons") problem(`/${field}`, "Unknown field. Allowed here: version, seasons.");
  }
  if (input.version !== 1) problem("/version", "Must be 1.");
  if (!Array.isArray(input.seasons)) {
    problem("/seasons", "Must be a list of seasons (it may be empty).");
    return { ok: false, problems };
  }
  if (input.seasons.length > MAX_SEASONS) problem("/seasons", `At most ${MAX_SEASONS} seasons.`);
  const names = new Set<string>();
  const built: { season: Season; index: number }[] = [];
  input.seasons.slice(0, MAX_SEASONS).forEach((raw: unknown, i: number) => {
    const at = `/seasons/${i}`;
    if (!isObject(raw)) return problem(at, `Must be an object with "name", "startsAt" and "endsAt".`);
    for (const field of Object.keys(raw)) {
      if (!["name", "startsAt", "endsAt", "description"].includes(field)) problem(`${at}/${field}`, "Unknown field. Allowed here: name, startsAt, endsAt, description.");
    }
    let valid = true;
    const fail = (path: string, message: string) => {
      valid = false;
      problem(path, message);
    };
    if (typeof raw.name !== "string" || !SEASON_NAME_RE.test(raw.name)) fail(`${at}/name`, "Must be 1-64 letters, digits, . _ -, starting with a letter or digit.");
    else if (names.has(raw.name)) fail(`${at}/name`, `"${raw.name}" is defined twice.`);
    else names.add(raw.name);
    const startsAt = seasonTime(raw.startsAt);
    const endsAt = seasonTime(raw.endsAt);
    const timeRule = "Must be a time in ISO 8601, in UTC, such as 2026-12-01T00:00:00Z.";
    if (startsAt === null) fail(`${at}/startsAt`, timeRule);
    if (endsAt === null) fail(`${at}/endsAt`, timeRule);
    if (startsAt !== null && endsAt !== null) {
      const length = Date.parse(endsAt) - Date.parse(startsAt);
      if (length <= 0) fail(`${at}/endsAt`, "Must be after startsAt.");
      else if (length > MAX_SEASON_DAYS * DAY_MS) fail(`${at}/endsAt`, `A season lasts at most ${MAX_SEASON_DAYS} days.`);
    }
    if (raw.description !== undefined && (typeof raw.description !== "string" || raw.description.length > MAX_DESCRIPTION)) {
      fail(`${at}/description`, `Must be text of at most ${MAX_DESCRIPTION} characters.`);
    }
    if (!valid) return;
    const season: Season = { name: raw.name as string, startsAt: startsAt as string, endsAt: endsAt as string };
    if (raw.description !== undefined) season.description = raw.description as string;
    built.push({ season, index: i });
  });
  built.sort((a, b) => Date.parse(a.season.startsAt) - Date.parse(b.season.startsAt));
  for (let i = 1; i < built.length; i++) {
    const before = built[i - 1].season;
    const { season, index } = built[i];
    if (Date.parse(season.startsAt) < Date.parse(before.endsAt)) {
      problem(`/seasons/${index}/startsAt`, `Overlaps "${before.name}", which ends at ${before.endsAt}: seasons never overlap.`);
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, calendar: { version: 1, seasons: built.map((b) => b.season) } };
}

/** A stored calendar as read: valid, or not (unreadable, or one this validator refuses: then it defines no season). */
export function readSeasons(text: string | null): { calendar: SeasonCalendar; readable: boolean } {
  if (text === null) return { calendar: DEFAULT_SEASONS, readable: true };
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Unreadable is invalid.
  }
  const checked = validateSeasons(parsed);
  return checked.ok ? { calendar: checked.calendar, readable: true } : { calendar: { version: 1, seasons: [] }, readable: false };
}

/** The season running at `at` (started, not ended), or null between seasons. */
export function seasonAt(calendar: SeasonCalendar, at: Date): Season | null {
  const ms = at.getTime();
  return calendar.seasons.find((s) => Date.parse(s.startsAt) <= ms && ms < Date.parse(s.endsAt)) ?? null;
}

/** The last season that ended at or before `at`, or null when none has. */
export function previousSeasonAt(calendar: SeasonCalendar, at: Date): Season | null {
  const ended = calendar.seasons.filter((s) => Date.parse(s.endsAt) <= at.getTime());
  return ended[ended.length - 1] ?? null;
}

/** The first season that starts after `at`, or null when none is planned. */
export function nextSeasonAt(calendar: SeasonCalendar, at: Date): Season | null {
  return calendar.seasons.find((s) => Date.parse(s.startsAt) > at.getTime()) ?? null;
}

/** A season by name, or null. */
export function seasonNamed(calendar: SeasonCalendar, name: string): Season | null {
  return calendar.seasons.find((s) => s.name === name) ?? null;
}

/** Until when a season's tiers may be claimed (and its passes are listed): `SEASON_CLAIM_DAYS` after its end. */
export function claimsCloseAt(endsAt: string): string {
  return new Date(Date.parse(endsAt) + SEASON_CLAIM_DAYS * DAY_MS).toISOString();
}

/**
 * The period a seasonal stat's values of one season are stored under: `season:` and its name and start, such as
 * `season:s1@2026-12-01T00:00:00.000Z`. The prefix keeps it apart from every calendar period (`all`, `2026-11`,
 * `2026-W47`, ...), whatever a season is named. The start keeps it apart from any later season of the same name: a
 * season that started never changes its start, a new one starts ahead of now, and a season is removed only after it
 * ended, so no two seasons ever have one key, and a name used again never finds an older season's values.
 */
export function seasonPeriod(season: Season): string {
  return `season:${season.name}@${season.startsAt}`;
}

/**
 * The seasonal periods a holder's values are kept for at `at`: every season that started whose claims are still open
 * (its battle passes read their progress until then, however short the seasons after it), and the last season that
 * ended (the previous leaderboard). Older ones are removed by the holder's next write of the stat.
 */
export function seasonPeriodsKept(calendar: SeasonCalendar, at: Date): string[] {
  const ms = at.getTime();
  const open = calendar.seasons.filter((s) => Date.parse(s.startsAt) <= ms && ms < Date.parse(claimsCloseAt(s.endsAt)));
  const previous = previousSeasonAt(calendar, at);
  return [...new Set([...open, ...(previous ? [previous] : [])].map(seasonPeriod))];
}

/**
 * What replacing `before` with `after` at `at` would do to seasons that started (`startsAt` at or before `at`):
 * `refused`, each change that is not allowed (a started season removed or renamed before its claims closed, its start
 * moved, an ended one's end moved, a running one's end moved to a moment not ahead, or a new or moved start not
 * ahead); `changed`, the started seasons whose definition changes (an end moved, a description); `moves`, each
 * running season whose end moves, from and to (passes held of it move with it); `pruned`, the started seasons it
 * removes, each one whose claims have closed (`claimsCloseAt`): their claims go with them, and their stat values
 * are kept under a period no later season has (`seasonPeriod`). So a calendar of `MAX_SEASONS` never stays full.
 */
export function startedChanges(
  before: SeasonCalendar,
  after: SeasonCalendar,
  at: Date
): { refused: { season: string; message: string }[]; changed: string[]; moves: { season: string; from: string; to: string }[]; pruned: string[] } {
  const now = at.getTime();
  const refused: { season: string; message: string }[] = [];
  const changed: string[] = [];
  const moves: { season: string; from: string; to: string }[] = [];
  const pruned: string[] = [];
  const byName = new Map(after.seasons.map((s) => [s.name, s]));
  const started = (s: Season) => Date.parse(s.startsAt) <= now;
  for (const old of before.seasons.filter(started)) {
    const next = byName.get(old.name);
    if (!next) {
      const closesAt = claimsCloseAt(old.endsAt);
      if (Date.parse(closesAt) <= now) pruned.push(old.name);
      else refused.push({ season: old.name, message: `"${old.name}" has started: it is removed (or renamed) only once its claims have closed, at ${closesAt}` });
      continue;
    }
    if (next.startsAt !== old.startsAt) refused.push({ season: old.name, message: `"${old.name}" has started: its start never moves` });
    if (next.endsAt !== old.endsAt) {
      if (Date.parse(old.endsAt) <= now) refused.push({ season: old.name, message: `"${old.name}" has ended: its end never moves` });
      else if (Date.parse(next.endsAt) <= now) refused.push({ season: old.name, message: `"${old.name}" is running: its end moves only to a moment still ahead` });
      else moves.push({ season: old.name, from: old.endsAt, to: next.endsAt });
    }
    if (next.endsAt !== old.endsAt || next.description !== old.description) changed.push(old.name);
  }
  const startedBefore = new Set(before.seasons.filter(started).map((s) => s.name));
  for (const season of after.seasons) {
    if (startedBefore.has(season.name)) continue;
    if (started(season)) refused.push({ season: season.name, message: `"${season.name}" would start at or before now: a new season, or a new start, is ahead of now` });
  }
  return { refused, changed, moves, pruned };
}

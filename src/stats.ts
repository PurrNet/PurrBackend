// Stat definitions: which numbers a project keeps per player, how a write
// changes each one, when it starts over, and who may write it. Leaderboards
// are these numbers ranked across a project's players.
//
// Defined here once, as data, like the access policy (`policy.ts`): the JSON
// Schema below is what the service publishes (`GET /api/schema/stats`), what
// an editor builds its form from, and what `validateStats` enforces. A field
// that is not in the schema does not exist. Add a field to the schema with a
// description first, then to the validator; `test/stats.test.ts` fails if the
// two disagree about which fields exist.

import { ENTITY_TYPE_RE } from "./policy.ts";
import { previousSeasonAt, seasonAt, seasonPeriod, seasonPeriodsKept, type SeasonCalendar } from "./seasons.ts";

export type StatAggregation = "set" | "max" | "min" | "sum";
export type StatOrder = "desc" | "asc";
export type StatReset = "never" | "daily" | "weekly" | "monthly" | "season";
/** A reset on the UTC calendar alone; "season" follows the project's season calendar (`statPeriods`). */
export type CalendarReset = Exclude<StatReset, "season">;
export type StatWriter = "server" | "player";

export interface StatDefinition {
  name: string;
  aggregation: StatAggregation;
  order: StatOrder;
  reset: StatReset;
  writes: StatWriter;
  /** The lowest value the stat may hold; none: -(2^53 - 1). */
  min?: number;
  /** The highest value the stat may hold; none: 2^53 - 1. */
  max?: number;
  /** The most one write may move the stored value, up or down; none: no limit but the bounds. */
  maxChange?: number;
  /**
   * The entity type the stat is kept per (a name the access policy declares under `entities`); none: per player.
   * A stat is one or the other, never both: its values, writes and leaderboard are that level's alone.
   */
  entity?: string;
  description?: string;
}

/** Whether a stat is kept at this level: per player (`undefined`) or per entity of one type. */
export function statIsOf(definition: StatDefinition, entityType: string | undefined): boolean {
  return (definition.entity ?? undefined) === entityType;
}

/**
 * Whether a stat's stored values survive its definition being replaced by `after`: only when it keeps its name,
 * its reset and what it is kept per. Kept per something else (a player, another entity type), or reset on
 * another calendar, the old values rank nowhere, so they go. The one rule for a replacement and for its check.
 */
export function statValuesCarryOver(before: StatDefinition, after: StatDefinition): boolean {
  return before.name === after.name && before.reset === after.reset && before.entity === after.entity;
}

export interface StatDefinitions {
  version: 1;
  stats: StatDefinition[];
}

export const MAX_STATS = 50;
/** Values are integers that JSON (a double) carries exactly: within ±(2^53 - 1). */
export const MAX_STAT_VALUE = Number.MAX_SAFE_INTEGER;
const MAX_DESCRIPTION = 200;
/** The service's name rule, as for data keys and file names. */
const STAT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const AGGREGATIONS: readonly StatAggregation[] = ["set", "max", "min", "sum"];
const ORDERS: readonly StatOrder[] = ["desc", "asc"];
const RESETS: readonly StatReset[] = ["never", "daily", "weekly", "monthly", "season"];
const WRITERS: readonly StatWriter[] = ["server", "player"];

/** What a project has without configuring anything: no stats, so no leaderboards. */
export const DEFAULT_STATS: StatDefinitions = { version: 1, stats: [] };

/** JSON Schema (draft 2020-12) of a project's stat definitions. Published as it is. */
export const STATS_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Player statistics",
  description:
    "The numbers kept per player (a high score, kills this week, games played) and ranked into leaderboards. Applies to one project and one scope (production, editor, ...). Removing a stat deletes every value held for it.",
  type: "object",
  additionalProperties: false,
  required: ["version", "stats"],
  properties: {
    version: { const: 1, title: "Version", description: "The version of this format. Always 1." },
    stats: {
      type: "array",
      title: "Stats",
      description: `Each stat once, by name. At most ${MAX_STATS}.`,
      maxItems: MAX_STATS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "aggregation"],
        properties: {
          name: {
            type: "string",
            title: "Name",
            description: "How games and leaderboards refer to the stat: 1-64 letters, digits, . _ -, starting with a letter or digit.",
            pattern: STAT_NAME_RE.source,
            examples: ["highscore", "kills.weekly"],
          },
          aggregation: {
            enum: ["set", "max", "min", "sum"],
            title: "How a write changes it",
            description:
              "\"set\": the value written replaces the stored one. \"max\": kept only when higher than the stored one (a best score). \"min\": kept only when lower (a best time). \"sum\": added to the stored one (kills, games played); a sum that would leave ±(2^53 - 1) is refused.",
          },
          order: {
            enum: ["desc", "asc"],
            title: "Leaderboard order",
            description: "\"desc\" (the default): the highest value ranks first. \"asc\": the lowest ranks first (a fastest time). Equal values rank by who reached them first.",
            default: "desc",
          },
          reset: {
            enum: ["never", "daily", "weekly", "monthly", "season"],
            title: "Starts over",
            description:
              "When every player's value starts over, in UTC: \"never\" (the default), \"daily\" at 00:00, \"weekly\" on Monday 00:00 (ISO weeks), \"monthly\" on the 1st at 00:00, \"season\" with each season of the project's season calendar (its period is \"season:\" with the season's name and start, such as season:s1@2026-12-01T00:00:00.000Z; between seasons it takes no writes, which are refused with no_season, and has no current value). The period that just ended stays readable as the previous one (for \"season\", the last season that ended); older periods are removed, except that a seasonal stat keeps every season whose battle pass claims are still open (7 days after its end).",
            default: "never",
          },
          writes: {
            enum: ["server", "player"],
            title: "Who writes it",
            description:
              "\"server\" (the default): only the game's server (secret key) changes it; a player's own write is refused. \"player\": the player's own game client may write it too. Anything a game client sends can be made up by a player with a modified client, so a stat players write can be cheated: use it only where that does not matter, and never for a leaderboard with prizes.",
            default: "server",
          },
          min: {
            type: "integer",
            title: "Lowest value",
            description:
              "The lowest value the stat may hold. A write is refused, with nothing of its request changed, when the value it would store is lower: for \"sum\" the new total, for \"set\", \"max\" and \"min\" the value sent (even one that would not replace the stored value). Left out: no bound but the range of a value. Changing it does not change stored values; it holds from the next write. A stat a server creates by writing it has none.",
            minimum: -MAX_STAT_VALUE,
            maximum: MAX_STAT_VALUE,
          },
          max: {
            type: "integer",
            title: "Highest value",
            description:
              "The highest value the stat may hold, at least \"min\". A write is refused, with nothing of its request changed, when the value it would store is higher: for \"sum\" the new total, for \"set\", \"max\" and \"min\" the value sent. Left out: no bound but the range of a value. Changing it does not change stored values; it holds from the next write.",
            minimum: -MAX_STAT_VALUE,
            maximum: MAX_STAT_VALUE,
          },
          maxChange: {
            type: "integer",
            title: "Most one write may change it",
            description:
              "The most one write may move the stored value, up or down: a write that would move it further is refused, with nothing of its request changed. Measured on the value the write would store against the one stored this period, and nothing stored counts as 0: for \"sum\" the value sent, for \"set\" the difference, for \"max\" and \"min\" how far a new best moves it (one that does not beat the stored value moves nothing). Holds for every writer, the game's server too. It limits one write, not a minute: a client may still send as many writes as its rate limit allows, so it slows a cheat down, it does not stop one. Left out: no limit but the bounds. A stat a server creates by writing it has none.",
            minimum: 1,
            maximum: MAX_STAT_VALUE,
          },
          entity: {
            type: "string",
            title: "Kept per",
            description:
              "Left out (the default): one value per player, written through /api/player/stats, and the leaderboard ranks players. Set to an entity type the access policy declares (for example \"characters\"): one value per entity of that type, written through that entity's stats route, and the leaderboard ranks those entities, naming each one's player. A stat is one or the other. Every player of the project reads the leaderboard, so it lists the entities even when their type is not visible to other players (then without their names). Changing it removes every value held for the stat. A stat a server creates by writing it is kept per whatever it was written through.",
            pattern: ENTITY_TYPE_RE.source,
            examples: ["characters"],
          },
          description: {
            type: "string",
            title: "Description",
            description: "A note for whoever reads these definitions next. It has no effect. Every player sees it: it is in every player's stats listing.",
            maxLength: MAX_DESCRIPTION,
          },
        },
      },
    },
  },
  examples: [
    {
      version: 1,
      stats: [
        { name: "highscore", aggregation: "max", order: "desc", reset: "never", writes: "server", min: 0 },
        { name: "coins", aggregation: "sum", order: "desc", reset: "never", writes: "player", min: 0, maxChange: 100 },
        { name: "kills.weekly", aggregation: "sum", order: "desc", reset: "weekly", writes: "server" },
        { name: "besttime", aggregation: "min", order: "asc", reset: "never", writes: "player", description: "Single-player only: may be cheated." },
      ],
    },
  ],
} as const;

export interface StatsProblem {
  /** Where: a JSON pointer such as `/stats/2/aggregation`. */
  path: string;
  message: string;
}

export type StatsValidation = { ok: true; definitions: StatDefinitions } | { ok: false; problems: StatsProblem[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Checks stat definitions and returns them rebuilt from known fields only,
 * with every default filled in. Every problem says where it is and what is
 * allowed there.
 */
export function validateStats(input: unknown): StatsValidation {
  const problems: StatsProblem[] = [];
  const problem = (path: string, message: string) => void problems.push({ path, message });
  const unknownFields = (value: Record<string, unknown>, known: string[], path: string) => {
    for (const field of Object.keys(value)) {
      if (!known.includes(field)) problem(`${path}/${field}`, `Unknown field. Allowed here: ${known.join(", ")}.`);
    }
  };
  function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T | undefined, path: string): T {
    if (value === undefined && fallback !== undefined) return fallback;
    if (allowed.includes(value as T)) return value as T;
    problem(path, `Must be one of ${allowed.map((a) => `"${a}"`).join(", ")}${fallback !== undefined ? `, or left out for "${fallback}"` : ""}.`);
    return allowed[0];
  }

  if (!isObject(input)) return { ok: false, problems: [{ path: "", message: `Must be an object with "version" and "stats".` }] };
  unknownFields(input, ["version", "stats"], "");
  if (input.version !== 1) problem("/version", "Must be 1.");
  const definitions: StatDefinitions = { version: 1, stats: [] };
  if (!Array.isArray(input.stats)) {
    problem("/stats", "Must be a list of stats (it may be empty).");
    return { ok: false, problems };
  }
  if (input.stats.length > MAX_STATS) problem("/stats", `At most ${MAX_STATS} stats.`);
  const seen = new Set<string>();
  input.stats.slice(0, MAX_STATS).forEach((stat, i) => {
    const at = `/stats/${i}`;
    if (!isObject(stat)) return problem(at, `Must be an object with "name" and "aggregation".`);
    unknownFields(stat, ["name", "aggregation", "order", "reset", "writes", "min", "max", "maxChange", "entity", "description"], at);
    const name = stat.name;
    if (typeof name !== "string" || !STAT_NAME_RE.test(name)) {
      problem(`${at}/name`, "Must be 1-64 letters, digits, . _ -, starting with a letter or digit.");
    } else if (seen.has(name)) {
      problem(`${at}/name`, `"${name}" is defined twice.`);
    } else {
      seen.add(name);
    }
    const built: StatDefinition = {
      name: typeof name === "string" ? name : "",
      aggregation: oneOf(stat.aggregation, AGGREGATIONS, undefined, `${at}/aggregation`),
      order: oneOf(stat.order, ORDERS, "desc", `${at}/order`),
      reset: oneOf(stat.reset, RESETS, "never", `${at}/reset`),
      writes: oneOf(stat.writes, WRITERS, "server", `${at}/writes`),
    };
    for (const bound of ["min", "max"] as const) {
      const value = stat[bound];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        problem(`${at}/${bound}`, `Must be a whole number from -${MAX_STAT_VALUE} to ${MAX_STAT_VALUE}, or left out for no bound.`);
      } else {
        built[bound] = value;
      }
    }
    if (built.min !== undefined && built.max !== undefined && built.min > built.max) {
      problem(`${at}/min`, `Must be at most "max" (${built.max}).`);
    }
    if (stat.maxChange !== undefined) {
      const value = stat.maxChange;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        problem(`${at}/maxChange`, `Must be a whole number from 1 to ${MAX_STAT_VALUE}, or left out for no limit.`);
      } else {
        built.maxChange = value;
      }
    }
    if (stat.entity !== undefined) {
      if (typeof stat.entity !== "string" || !ENTITY_TYPE_RE.test(stat.entity)) {
        problem(`${at}/entity`, "Must be the name of an entity type (1-32 lowercase letters, digits or -, starting with a letter), or left out for a stat per player.");
      } else {
        built.entity = stat.entity;
      }
    }
    if (stat.description !== undefined) {
      if (typeof stat.description !== "string" || stat.description.length > MAX_DESCRIPTION) {
        problem(`${at}/description`, `Must be text of at most ${MAX_DESCRIPTION} characters.`);
      } else {
        built.description = stat.description;
      }
    }
    definitions.stats.push(built);
  });
  return problems.length > 0 ? { ok: false, problems } : { ok: true, definitions };
}

const DAY_MS = 24 * 60 * 60_000;
const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** The ISO 8601 week of a moment in UTC: `2026-W47`. The year is the week's own (the year of its Thursday). */
function isoWeek(at: Date): string {
  const sinceMonday = (at.getUTCDay() + 6) % 7;
  const thursday = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() - sinceMonday + 3));
  const year = thursday.getUTCFullYear();
  const week = 1 + Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * DAY_MS));
  return `${year}-W${pad(week)}`;
}

/**
 * The period a moment falls in, as values are stored: `all` (never resets),
 * `2026-11-17` (daily), `2026-W47` (weekly), `2026-11` (monthly). All UTC.
 */
export function periodOf(reset: CalendarReset, at: Date): string {
  switch (reset) {
    case "never":
      return "all";
    case "daily":
      return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
    case "weekly":
      return isoWeek(at);
    case "monthly":
      return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}`;
  }
}

/** When the period `at` falls in ends and the next starts (UTC), or null for a stat that never resets. */
export function nextResetOf(reset: CalendarReset, at: Date): Date | null {
  const year = at.getUTCFullYear();
  const month = at.getUTCMonth();
  const day = at.getUTCDate();
  switch (reset) {
    case "never":
      return null;
    case "daily":
      return new Date(Date.UTC(year, month, day + 1));
    case "weekly":
      // Days until the next Monday: 7 on a Monday itself (that week's reset has happened).
      return new Date(Date.UTC(year, month, day + 7 - ((at.getUTCDay() + 6) % 7)));
    case "monthly":
      return new Date(Date.UTC(year, month + 1, 1));
  }
}

/** The period before the one `at` falls in, or null for a stat that never resets. */
export function previousPeriodOf(reset: CalendarReset, at: Date): string | null {
  switch (reset) {
    case "never":
      return null;
    case "daily":
      return periodOf(reset, new Date(at.getTime() - DAY_MS));
    case "weekly":
      return periodOf(reset, new Date(at.getTime() - 7 * DAY_MS));
    case "monthly":
      return periodOf(reset, new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 0)));
  }
}

/**
 * A stat's periods at `at`: the current one (null between seasons, for a seasonal stat), the one before it (null
 * when there is none), when the current one ends (null when it never does, or between seasons), and the periods a
 * write keeps of the holder's values (`keep`; the others are removed). A seasonal stat's period is the running
 * season's (`seasonPeriod`: `season:<name>@<start>`); its previous one the last season that ended; it ends with the
 * season; and it keeps every season whose claims are still open too (`seasonPeriodsKept`), so a battle pass reads its
 * progress for the claim days however short the seasons after it. Any other stat keeps the current and previous.
 */
export function statPeriods(
  reset: StatReset,
  at: Date,
  calendar: SeasonCalendar
): { current: string | null; previous: string | null; nextResetAt: Date | null; keep: string[] } {
  if (reset !== "season") {
    const [current, previous] = [periodOf(reset, at), previousPeriodOf(reset, at)];
    return { current, previous, nextResetAt: nextResetOf(reset, at), keep: previous === null ? [current] : [current, previous] };
  }
  const running = seasonAt(calendar, at);
  const previous = previousSeasonAt(calendar, at);
  return {
    current: running ? seasonPeriod(running) : null,
    previous: previous ? seasonPeriod(previous) : null,
    nextResetAt: running ? new Date(running.endsAt) : null,
    keep: seasonPeriodsKept(calendar, at),
  };
}

/**
 * What a write of `value` makes of `stored` (null: nothing stored yet), or
 * null when the result would leave the range a value may have.
 * `changed` is false when the stored value stands (a "max" that was not beaten):
 * then it keeps the moment it was reached, which is what breaks ties.
 */
export function aggregate(aggregation: StatAggregation, stored: number | null, value: number): { value: number; changed: boolean } | null {
  if (stored === null) return { value, changed: true };
  switch (aggregation) {
    case "set":
      return { value, changed: true };
    case "max":
      return value > stored ? { value, changed: true } : { value: stored, changed: false };
    case "min":
      return value < stored ? { value, changed: true } : { value: stored, changed: false };
    case "sum": {
      const sum = stored + value;
      // Both are within ±(2^53 - 1), so a sum past the range never rounds back into it.
      return Number.isSafeInteger(sum) ? { value: sum, changed: true } : null;
    }
  }
}

/** A write as a store applies it: the stat's aggregation, bounds (none: the range of a value) and change limit. */
export interface BoundedWrite {
  aggregation: StatAggregation;
  value: number;
  min?: number;
  max?: number;
  maxChange?: number;
}

export type WriteRefusal = "out_of_range" | "out_of_bounds" | "change_too_large";

/**
 * What a write makes of `stored`, or why it is refused: `out_of_range` when a sum would leave ±(2^53 - 1),
 * `out_of_bounds` when the stat's bounds refuse it, `change_too_large` when it would move the stored value
 * (nothing stored: 0) further than `maxChange`. A sum is held to the bounds by the total it would store;
 * set, max and min by the value sent, so a value the stat can never hold is refused even where the stored
 * value would stand. The change is always what would be stored against what is. Stores call this inside their
 * atomic step, so concurrent sums never pass a bound together.
 */
export function applyWrite(write: BoundedWrite, stored: number | null): { value: number; changed: boolean } | { refused: WriteRefusal } {
  const next = aggregate(write.aggregation, stored, write.value);
  if (!next) return { refused: "out_of_range" };
  const held = write.aggregation === "sum" ? next.value : write.value;
  if ((write.min !== undefined && held < write.min) || (write.max !== undefined && held > write.max)) return { refused: "out_of_bounds" };
  // Both are within ±(2^53 - 1); their difference may not be exact past 2^53, but it is then far past any limit.
  if (write.maxChange !== undefined && Math.abs(next.value - (stored ?? 0)) > write.maxChange) return { refused: "change_too_large" };
  return next;
}

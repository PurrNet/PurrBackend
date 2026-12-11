// Scheduled functions: a project scope's list of when the backend itself calls
// one of its functions, as the project's server (no player). Like the registry, defined here once as data: the JSON
// Schema below is published (`GET /api/schema/functions/schedules`), an editor builds its form from it, and
// `validateSchedules` enforces it. `test/schedules.test.ts` fails if the two disagree about which fields exist.
//
// When: a cron expression (five fields, UTC), every N minutes, or once at a time. Nothing runs more often than every
// MIN_INTERVAL_MINUTES minutes. A run the backend missed (it was down) runs once when it is back, never a burst.

import { FUNCTION_NAME_RE } from "./registry.ts";

export const MAX_SCHEDULES = 25;
/** The shortest time between two runs of one schedule, in minutes. */
export const MIN_INTERVAL_MINUTES = 5;
/** The longest "every", in minutes: 30 days. */
export const MAX_EVERY_MINUTES = 30 * 24 * 60;
/** How far ahead a one-time run may be. */
export const MAX_AT_AHEAD_MS = 366 * 24 * 60 * 60_000;
/** The most a schedule's arguments may take, as JSON (the function's own bound applies too, when it runs). */
export const MAX_SCHEDULE_ARGS_BYTES = 16 * 1024;
export const MAX_SCHEDULE_DESCRIPTION = 200;
/** A schedule's name: like a function's. */
export const SCHEDULE_NAME_RE = FUNCTION_NAME_RE;
/** Runs in a row that failed before the backend pauses a schedule (saving the schedules again resumes it). */
export const PAUSE_AFTER_FAILURES = 10;

export interface ScheduleDefinition {
  name: string;
  /** The function it calls: one of the scope's functions whose callers are servers or any. */
  function: string;
  /** Sent as the call's arguments (null: none). */
  args: unknown;
  /** Exactly one of cron, everyMinutes, at. */
  cron?: string;
  everyMinutes?: number;
  at?: string;
  enabled: boolean;
  description?: string;
}

export interface ScheduleSet {
  version: 1;
  /** Ordered by name. */
  schedules: ScheduleDefinition[];
}

export const SCHEDULES_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://backend.purrnet.dev/api/schema/functions/schedules",
  title: "Scheduled functions",
  description:
    "When the backend calls one of the scope's functions by itself, as the project's server (no player): a cron expression (UTC), every N minutes, or once. " +
    `At most ${MAX_SCHEDULES} schedules, none more often than every ${MIN_INTERVAL_MINUTES} minutes. Each run counts as a function call. ` +
    `A schedule whose runs fail ${PAUSE_AFTER_FAILURES} times in a row is paused; saving the schedules again resumes it.`,
  type: "object",
  additionalProperties: false,
  required: ["version", "schedules"],
  properties: {
    version: { const: 1, title: "Format version", description: "Always 1." },
    schedules: {
      type: "array",
      title: "Schedules",
      description: `At most ${MAX_SCHEDULES}, each once by name.`,
      maxItems: MAX_SCHEDULES,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "function"],
        properties: {
          name: {
            type: "string",
            title: "Name",
            description: "This schedule's name: 1-64 letters, digits and _, starting with a letter.",
            pattern: SCHEDULE_NAME_RE.source,
            examples: ["weeklyRewards"],
          },
          function: {
            type: "string",
            title: "Function",
            description: "The function it calls. Its callers must be servers or any: a scheduled run is the project's server calling, for no player.",
            pattern: FUNCTION_NAME_RE.source,
          },
          args: { title: "Arguments", description: `Sent to the function as its arguments, as JSON (at most ${MAX_SCHEDULE_ARGS_BYTES} bytes). Left out: null.` },
          cron: {
            type: "string",
            title: "Cron (UTC)",
            description:
              `Five fields, minute hour day-of-month month day-of-week, in UTC: numbers, *, lists (1,15), ranges (1-5) and steps (*/10). ` +
              `Two minutes it names must be at least ${MIN_INTERVAL_MINUTES} apart. "10 0 * * 1" is Mondays at 00:10 UTC.`,
            examples: ["10 0 * * 1", "0 */6 * * *"],
          },
          everyMinutes: {
            type: "integer",
            title: "Every N minutes",
            description: `${MIN_INTERVAL_MINUTES} to ${MAX_EVERY_MINUTES} (30 days). The first run is that long after the schedule is saved.`,
            minimum: MIN_INTERVAL_MINUTES,
            maximum: MAX_EVERY_MINUTES,
          },
          at: {
            type: "string",
            format: "date-time",
            title: "Once at",
            description: "One run at this time (with its time zone, e.g. 2026-12-24T18:00:00Z), at most a year ahead. Once it ran, or when it is past, it does not run again.",
          },
          enabled: { type: "boolean", default: true, title: "On", description: "Off: kept, but never runs (Run now still works)." },
          description: { type: "string", maxLength: MAX_SCHEDULE_DESCRIPTION, title: "Description", description: "A note for whoever reads these next. No effect." },
        },
      },
    },
  },
  examples: [
    {
      version: 1,
      schedules: [
        { name: "weeklyRewards", function: "weeklyRewards", cron: "10 0 * * 1", description: "Rewards last week's top players." },
        { name: "cleanup", function: "cleanup", everyMinutes: 360, args: { olderThanDays: 30 } },
      ],
    },
  ],
};

export interface SchedulesProblem {
  path: string;
  message: string;
}

export type SchedulesValidation = { ok: true; schedules: ScheduleSet } | { ok: false; problems: SchedulesProblem[] };

const FIELDS = ["name", "function", "args", "cron", "everyMinutes", "at", "enabled", "description"] as const;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The schedules as sent, checked against the schema; `now` decides how far ahead a one-time run may be. */
export function validateSchedules(input: unknown, now: Date): SchedulesValidation {
  const problems: SchedulesProblem[] = [];
  if (!isObject(input)) return { ok: false, problems: [{ path: "", message: "must be an object" }] };
  for (const field of Object.keys(input)) if (field !== "version" && field !== "schedules") problems.push({ path: `/${field}`, message: "is not a field of this format" });
  if (input.version !== 1) problems.push({ path: "/version", message: "must be 1" });

  const schedules: ScheduleDefinition[] = [];
  if (!Array.isArray(input.schedules)) {
    problems.push({ path: "/schedules", message: "must be an array" });
  } else if (input.schedules.length > MAX_SCHEDULES) {
    problems.push({ path: "/schedules", message: `must hold at most ${MAX_SCHEDULES} schedules` });
  } else {
    const seen = new Set<string>();
    input.schedules.forEach((entry: unknown, index: number) => {
      const path = `/schedules/${index}`;
      if (!isObject(entry)) {
        problems.push({ path, message: "must be an object with a name and a function" });
        return;
      }
      for (const field of Object.keys(entry)) {
        if (!(FIELDS as readonly string[]).includes(field)) problems.push({ path: `${path}/${field}`, message: "is not a field of this format" });
      }
      const { name, function: fn } = entry;
      if (typeof name !== "string" || !SCHEDULE_NAME_RE.test(name)) {
        problems.push({ path: `${path}/name`, message: "must be 1-64 letters, digits and _, starting with a letter" });
        return;
      }
      if (seen.has(name)) problems.push({ path: `${path}/name`, message: `"${name}" is named twice` });
      seen.add(name);
      if (typeof fn !== "string" || !FUNCTION_NAME_RE.test(fn)) problems.push({ path: `${path}/function`, message: "must be a function's name" });

      const args = entry.args === undefined ? null : entry.args;
      if (Buffer.byteLength(JSON.stringify(args)) > MAX_SCHEDULE_ARGS_BYTES) {
        problems.push({ path: `${path}/args`, message: `must be at most ${MAX_SCHEDULE_ARGS_BYTES} bytes as JSON` });
      }

      const whens = (["cron", "everyMinutes", "at"] as const).filter((w) => entry[w] !== undefined);
      if (whens.length !== 1) problems.push({ path, message: "needs exactly one of cron, everyMinutes and at" });
      const definition: ScheduleDefinition = { name, function: typeof fn === "string" ? fn : "", args, enabled: true };
      if (entry.cron !== undefined) {
        const parsed = typeof entry.cron === "string" ? parseCron(entry.cron) : { problem: "must be a string" };
        if ("problem" in parsed) problems.push({ path: `${path}/cron`, message: parsed.problem });
        else definition.cron = entry.cron as string;
      }
      if (entry.everyMinutes !== undefined) {
        const every = entry.everyMinutes;
        if (typeof every !== "number" || !Number.isInteger(every) || every < MIN_INTERVAL_MINUTES || every > MAX_EVERY_MINUTES) {
          problems.push({ path: `${path}/everyMinutes`, message: `must be a whole number from ${MIN_INTERVAL_MINUTES} to ${MAX_EVERY_MINUTES}` });
        } else definition.everyMinutes = every;
      }
      if (entry.at !== undefined) {
        const at = entry.at;
        const ms = typeof at === "string" && ISO_RE.test(at) ? Date.parse(at) : NaN;
        if (!Number.isFinite(ms)) problems.push({ path: `${path}/at`, message: "must be a date and time with its time zone, like 2026-12-24T18:00:00Z" });
        else if (ms > now.getTime() + MAX_AT_AHEAD_MS) problems.push({ path: `${path}/at`, message: "must be at most a year ahead" });
        else definition.at = new Date(ms).toISOString();
      }
      if (entry.enabled !== undefined) {
        if (typeof entry.enabled !== "boolean") problems.push({ path: `${path}/enabled`, message: "must be true or false" });
        else definition.enabled = entry.enabled;
      }
      if (entry.description !== undefined) {
        if (typeof entry.description !== "string" || entry.description.length > MAX_SCHEDULE_DESCRIPTION) {
          problems.push({ path: `${path}/description`, message: `must be text of at most ${MAX_SCHEDULE_DESCRIPTION} characters` });
        } else definition.description = entry.description;
      }
      schedules.push(definition);
    });
  }

  if (problems.length > 0) return { ok: false, problems };
  schedules.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { ok: true, schedules: { version: 1, schedules } };
}

/** What decides when a schedule runs: a run time is kept across saves while this stays the same. */
export function timingOf(schedule: ScheduleDefinition): string {
  return JSON.stringify([schedule.enabled, schedule.cron ?? null, schedule.everyMinutes ?? null, schedule.at ?? null]);
}

/** When `schedule` runs next after `after` (exclusive), or null: off, a one-time run that is past, or never. */
export function nextRunAfter(schedule: ScheduleDefinition, after: Date): Date | null {
  if (!schedule.enabled) return null;
  if (schedule.at !== undefined) {
    const at = Date.parse(schedule.at);
    return at > after.getTime() ? new Date(at) : null;
  }
  if (schedule.everyMinutes !== undefined) return new Date(after.getTime() + schedule.everyMinutes * 60_000);
  if (schedule.cron !== undefined) {
    const cron = parseCron(schedule.cron);
    return "problem" in cron ? null : cronNext(cron, after);
  }
  return null;
}

// ---- Cron: five fields, UTC ----

export interface Cron {
  minutes: boolean[];
  hours: boolean[];
  days: boolean[];
  months: boolean[];
  weekdays: boolean[];
  /** Day of month and day of week both restricted: either one matching is enough (classic cron). */
  eitherDay: boolean;
  anyDay: boolean;
  anyWeekday: boolean;
}

const FIELD_RANGES: [string, number, number][] = [
  ["minute", 0, 59],
  ["hour", 0, 23],
  ["day of month", 1, 31],
  ["month", 1, 12],
  ["day of week", 0, 7],
];

function parseField(text: string, label: string, min: number, max: number): boolean[] | string {
  const set = new Array<boolean>(max + 1).fill(false);
  for (const part of text.split(",")) {
    const match = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!match) return `${label}: "${part}" is not a number, *, a range or a step`;
    let from = min;
    let to = max;
    if (match[1] !== "*") {
      from = Number(match[2]);
      to = match[3] !== undefined ? Number(match[3]) : match[4] !== undefined ? max : from;
    }
    const step = match[4] !== undefined ? Number(match[4]) : 1;
    if (from < min || to > max || from > to) return `${label}: ${part} is outside ${min}-${max}`;
    if (step < 1) return `${label}: a step must be at least 1`;
    for (let v = from; v <= to; v += step) set[v] = true;
  }
  return set;
}

/** A cron expression parsed, or why it cannot be one (including two minutes closer than MIN_INTERVAL_MINUTES). */
export function parseCron(expression: string): Cron | { problem: string } {
  const fields = expression.trim().split(/\s+/);
  if (expression.length > 100 || fields.length !== 5) return { problem: "must be five fields: minute hour day-of-month month day-of-week" };
  const sets: boolean[][] = [];
  for (let i = 0; i < 5; i++) {
    const [label, min, max] = FIELD_RANGES[i];
    const set = parseField(fields[i], label, min, max);
    if (typeof set === "string") return { problem: set };
    sets.push(set);
  }
  const [minutes, hours, days, months, weekdays] = sets;
  if (weekdays[7]) weekdays[0] = true; // 7 is Sunday too
  // Any two runs are at least as far apart as the closest two minutes it names (going round the hour).
  const named = minutes.flatMap((on, m) => (on ? [m] : []));
  for (let i = 0; i < named.length; i++) {
    const gap = i + 1 < named.length ? named[i + 1] - named[i] : 60 - named[i] + named[0];
    if (gap < MIN_INTERVAL_MINUTES && named.length > 1) {
      return { problem: `runs too often: two of its minutes are ${gap} apart (at least ${MIN_INTERVAL_MINUTES})` };
    }
  }
  const anyDay = fields[2] === "*";
  const anyWeekday = fields[4] === "*";
  // A day that never comes (31 February) would never run: refused rather than silently idle.
  const cron: Cron = { minutes, hours, days, months, weekdays: weekdays.slice(0, 7), eitherDay: !anyDay && !anyWeekday, anyDay, anyWeekday };
  if (cronNext(cron, new Date(Date.UTC(2000, 0, 1))) === null) return { problem: "never runs (no such day)" };
  return cron;
}

function dayMatches(cron: Cron, date: Date): boolean {
  const day = cron.days[date.getUTCDate()];
  const weekday = cron.weekdays[date.getUTCDay()];
  if (cron.eitherDay) return day || weekday;
  return (cron.anyDay || day) && (cron.anyWeekday || weekday);
}

/** The first minute after `after` that `cron` names, within the next eight years; null if none. */
export function cronNext(cron: Cron, after: Date): Date | null {
  const start = new Date(Math.floor(after.getTime() / 60_000) * 60_000 + 60_000);
  const day = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  for (let d = 0; d < 8 * 366; d++, day.setUTCDate(day.getUTCDate() + 1)) {
    if (!cron.months[day.getUTCMonth() + 1] || !dayMatches(cron, day)) continue;
    for (let h = 0; h < 24; h++) {
      if (!cron.hours[h]) continue;
      for (let m = 0; m < 60; m++) {
        if (!cron.minutes[m]) continue;
        const at = new Date(day.getTime() + (h * 60 + m) * 60_000);
        if (at >= start) return at;
      }
    }
  }
  return null;
}

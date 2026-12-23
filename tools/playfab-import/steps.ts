/**
 * The three steps of a migration, each one safe to stop and run again:
 *
 *   export  PlayFab → <out>/players/<PlayFabId>.json   (resumes from the segment page it reached)
 *   plan    those files + the mapping → <out>/plan/<PlayFabId>.json and <out>/plan-report.json   (a dry run:
 *           nothing leaves this machine, unless --check asks the backend to check each bundle, storing nothing)
 *   import  each planned bundle → the backend, staged; with --apply-matched, applied to the player it maps to
 *           (Steam). <out>/import-state.json records what is done, <out>/mappings.json every old id → player.
 *
 * Old accounts nobody could match wait in the backend until their player claims them in the game (the game's
 * server verifies the old login, then applies the import to the player who is signed in).
 */
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LEGACY_ID_RE, parseImportBundle, type ImportProblem } from "../../src/imports.ts";
import { DEFAULT_RETRY, fetchOrRetry, RetryableError, withRetry, type Fetch, type RetryOptions } from "./http.ts";
import type { PlayFabBan, PlayFabClient, PlayFabPlayer, PlayFabValue } from "./playfab.ts";

// --- the mapping --------------------------------------------------------------------------------------------

/** Where a value comes from in PlayFab: client-writable data, read-only data (server-written), or internal data. */
type DataSource = "data" | "readOnly" | "internal";

/** One data rule: a PlayFab key (or "*", every key not taken by an earlier rule) → a Purr key ("*": the same name). */
export interface DataRule {
  from: DataSource;
  key: string;
  to: string;
}

interface HolderMapping {
  data: DataRule[];
  /** Which keys are written public: "playfab" (those PlayFab marks `Public`), or a list of Purr keys. */
  public: "playfab" | string[];
  /** PlayFab statistic → Purr stat. Statistics not named are left out (listed in the report). */
  stats: Record<string, string>;
}

export interface Mapping {
  source: string;
  playfab: { titleId: string; segmentId: string; baseUrl?: string };
  backend: { url: string; scope: string };
  /** Which old accounts map straight to a Purr player id: `steam` → `steam:<SteamId64>`. */
  match: { steam: boolean };
  player: HolderMapping & {
    /** PlayFab virtual currency code → Purr currency item. */
    currencies: Record<string, string>;
    /** PlayFab ItemId → Purr item ("*": every item under its own name). Items not named are left out. */
    items: Record<string, string>;
    /** Whether a ban in force comes along (it does unless the mapping says false). */
    bans: boolean;
  };
  /** PlayFab characters → entities of one type; null: characters are left out. */
  /**
   * `characterTypes`: the PlayFab types taken (null: all). `entityTypes`: the Purr type of each, when the mapping gave
   * an object (`{ "release": "characters", "alpha1": "alphaCharacters" }`); otherwise every one becomes `type`.
   */
  characters: (HolderMapping & { type: string; characterTypes: string[] | null; entityTypes: Record<string, string> | null }) | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads and checks a mapping file; every problem is named. */
export function parseMapping(raw: unknown): Mapping {
  const problems: string[] = [];
  const need = (ok: boolean, message: string) => {
    if (!ok) problems.push(message);
  };
  if (!isObject(raw)) throw new Error("The mapping must be a JSON object");
  need(typeof raw.source === "string" && /^[a-z0-9][a-z0-9-]{0,31}$/.test(raw.source), 'source: lower-case letters, digits or -, e.g. "playfab"');
  const playfab = isObject(raw.playfab) ? raw.playfab : {};
  need(typeof playfab.titleId === "string", "playfab.titleId is required");
  need(typeof playfab.segmentId === "string", "playfab.segmentId is required (the id of a segment holding every player, e.g. All Players)");
  const backend = isObject(raw.backend) ? raw.backend : {};
  need(typeof backend.url === "string" && /^https?:\/\//.test(backend.url), "backend.url is required (https://...)");
  const holder = (value: unknown, at: string): HolderMapping => {
    const h = isObject(value) ? value : {};
    const data = Array.isArray(h.data) ? h.data : [];
    data.forEach((rule: unknown, i) => {
      const r = isObject(rule) ? rule : {};
      need(r.from === "data" || r.from === "readOnly" || r.from === "internal", `${at}.data[${i}].from must be "data", "readOnly" or "internal"`);
      need(typeof r.key === "string" && r.key !== "", `${at}.data[${i}].key is a PlayFab key or "*"`);
      need(typeof r.to === "string" && r.to !== "", `${at}.data[${i}].to is a Purr key or "*"`);
      need(r.key !== "*" || r.to === "*", `${at}.data[${i}]: a "*" rule keeps the names ("to": "*")`);
      need(typeof r.key !== "string" || !r.key.slice(0, -1).includes("*"), `${at}.data[${i}].key: "*" only at the end ("kc_*")`);
    });
    const pub = h.public ?? [];
    need(pub === "playfab" || (Array.isArray(pub) && pub.every((k) => typeof k === "string")), `${at}.public is "playfab" or a list of keys`);
    const stats = h.stats ?? {};
    need(isObject(stats) && Object.values(stats).every((v) => typeof v === "string"), `${at}.stats maps PlayFab statistic names to Purr stat names`);
    return { data: data as DataRule[], public: pub as HolderMapping["public"], stats: stats as Record<string, string> };
  };
  const player = isObject(raw.player) ? raw.player : {};
  const currencies = player.currencies ?? {};
  const items = player.items ?? {};
  need(isObject(currencies), "player.currencies maps currency codes to Purr items");
  need(isObject(items), "player.items maps PlayFab ItemIds to Purr items");
  need(player.bans === undefined || typeof player.bans === "boolean", "player.bans is true or false (true when left out)");
  let characters: Mapping["characters"] = null;
  if (raw.characters !== undefined && raw.characters !== null) {
    const c = isObject(raw.characters) ? raw.characters : {};
    const types = c.characterTypes ?? null;
    const byType = isObject(types) ? types : null;
    if (byType) {
      // Each PlayFab CharacterType to its own entity type: a game's alpha or beta characters can stay apart.
      need(Object.keys(byType).length > 0 && Object.values(byType).every((t) => typeof t === "string" && t !== ""),
        "characters.characterTypes maps PlayFab CharacterTypes to Purr entity types ({ \"release\": \"characters\" })");
    } else {
      need(typeof c.type === "string", "characters.type is the Purr entity type characters become (or give characterTypes as an object)");
      need(types === null || (Array.isArray(types) && types.every((t) => typeof t === "string")), "characters.characterTypes is a list of PlayFab CharacterTypes, an object of them to Purr types, or left out for all");
    }
    characters = {
      ...holder(c, "characters"),
      type: typeof c.type === "string" ? c.type : "",
      characterTypes: byType ? Object.keys(byType) : (types as string[] | null),
      entityTypes: byType ? (byType as Record<string, string>) : null,
    };
  }
  const match = isObject(raw.match) ? raw.match : {};
  const parsed: Mapping = {
    source: String(raw.source),
    playfab: { titleId: String(playfab.titleId), segmentId: String(playfab.segmentId), ...(typeof playfab.baseUrl === "string" ? { baseUrl: playfab.baseUrl } : {}) },
    backend: { url: String(backend.url).replace(/\/$/, ""), scope: typeof backend.scope === "string" ? backend.scope : "production" },
    match: { steam: match.steam === true },
    player: { ...holder(player, "player"), currencies: currencies as Record<string, string>, items: items as Record<string, string>, bans: player.bans !== false },
    characters,
  };
  if (problems.length > 0) throw new Error(`The mapping has problems:\n- ${problems.join("\n- ")}`);
  return parsed;
}

// --- files ----------------------------------------------------------------------------------------------------

/** Written whole or not at all: a stop halfway leaves the old file (or none), never half of one. */
async function writeJson(path: string, value: unknown): Promise<void> {
  const temp = `${path}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temp, path);
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** A PlayFab id as a file name: PlayFab ids are hex, so anything else is refused rather than written. */
function fileOf(dir: string, playFabId: string): string {
  if (!LEGACY_ID_RE.test(playFabId)) throw new Error(`Refusing an unexpected PlayFab id ${JSON.stringify(playFabId)}`);
  return join(dir, `${playFabId}.json`);
}

export type Log = (line: string) => void;

// --- export ---------------------------------------------------------------------------------------------------

interface ExportState {
  segmentId: string;
  finished: boolean;
  exported: number;
  /** Ids the segment listed whose account PlayFab no longer has: nothing to carry, not asked again. */
  gone: string[];
}

/**
 * Reads every player of the segment into `<out>/players`. The segment's ids are read once (PlayFab's segment
 * export) and kept in `<out>/segment-players.json`, and a player already written is not read again, so a stopped
 * export goes on where it was without asking PlayFab for another segment export. `concurrency` players are read at
 * once (1 unless given); PlayFab's throttling answers are waited out and sent again.
 */
export async function exportPlayers(client: PlayFabClient, mapping: Mapping, out: string, log: Log, options: { limit?: number; concurrency?: number } = {}): Promise<ExportState> {
  const concurrency = options.concurrency ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) throw new Error("--concurrency takes a whole number from 1 to 32");
  const dir = join(out, "players");
  await mkdir(dir, { recursive: true });
  const statePath = join(out, "export-state.json");
  const idsPath = join(out, "segment-players.json");
  const read = await readJson<ExportState>(statePath);
  const state: ExportState = read
    ? { segmentId: read.segmentId, finished: read.finished, exported: read.exported, gone: read.gone ?? [] }
    : { segmentId: mapping.playfab.segmentId, finished: false, exported: 0, gone: [] };
  if (state.segmentId !== mapping.playfab.segmentId) throw new Error(`${statePath} is an export of another segment: use another --out`);
  if (state.finished) {
    log(`export: done already (${state.exported} players); delete ${statePath} and ${idsPath} to read the segment again`);
    return state;
  }
  let ids = await readJson<string[]>(idsPath);
  if (!ids) {
    ids = await client.segmentPlayerIds(mapping.playfab.segmentId, { log });
    await writeJson(idsPath, ids);
    log(`export: the segment holds ${ids.length} players`);
  }
  const have = new Set((await readdir(dir)).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)));
  const characterTypes = mapping.characters?.characterTypes ?? null;
  const gone = new Set(state.gone);
  const todo = ids.filter((id) => !have.has(id) && !gone.has(id));
  let next = 0;
  let started = state.exported;
  let failed = false;
  const limited = () => options.limit !== undefined && started >= options.limit;
  const worker = async () => {
    while (!failed && next < todo.length && !limited()) {
      const id = todo[next++];
      started++;
      let player;
      try {
        player = await client.player(id, characterTypes);
        if (player) await writeJson(fileOf(dir, id), player);
      } catch (err) {
        failed = true;
        // Keep what is known so far: the ids found gone are not asked again.
        await writeJson(statePath, state).catch(() => {});
        throw err;
      }
      if (!player) {
        started--;
        state.gone.push(id);
        log(`export: ${id} is in the segment but PlayFab has no account for it any more; left out`);
        continue;
      }
      state.exported++;
      if (state.exported % 100 === 0) log(`export: ${state.exported} of ${ids.length} players`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (next < todo.length) {
    await writeJson(statePath, state);
    log(`export: stopped at --limit ${options.limit}; run it again to go on`);
    return state;
  }
  state.finished = true;
  await writeJson(statePath, state);
  log(`export: done, ${state.exported} players${state.gone.length > 0 ? `, ${state.gone.length} accounts gone` : ""}`);
  return state;
}

// --- plan -----------------------------------------------------------------------------------------------------

/** One planned old account: the bundle the backend will hold, and the Purr player it maps to, when one does. */
export interface Planned {
  legacyId: string;
  /** `steam:<SteamId64>` when `match.steam` and the account has Steam linked; null: it waits for a claim. */
  match: string | null;
  bundle: Record<string, unknown>;
  /** What was left out: keys, statistics and items the mapping does not name. */
  skipped: string[];
}

export interface PlanReport {
  players: number;
  matched: number;
  waitingForClaim: number;
  withProblems: number;
  /** Players under a ban that comes with them. */
  banned: number;
  /** Problem code → how many players have it, and a few examples. */
  problems: Record<string, { count: number; examples: string[] }>;
  /** What the mapping leaves out, by name → how many players have it: check nothing important is in here. */
  skipped: Record<string, number>;
}

/** A PlayFab value as JSON: PlayFab stores text, and most games store JSON in it; anything else stays text. */
function valueOf(value: PlayFabValue): unknown {
  const text = value.Value ?? "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** One holder's data, stats and public keys, by the mapping's rules. */
function holderBundle(
  sources: Record<DataSource, Record<string, PlayFabValue>>,
  statistics: Record<string, number>,
  mapping: HolderMapping,
  label: string,
  skipped: string[]
) {
  const data: Record<string, unknown> = {};
  const publicKeys: string[] = [];
  const taken = new Set<string>();
  for (const rule of mapping.data) {
    const source = sources[rule.from];
    const prefix = rule.key.endsWith("*") ? rule.key.slice(0, -1) : null;
    const keys = prefix !== null ? Object.keys(source).filter((k) => k.startsWith(prefix)) : rule.key in source ? [rule.key] : [];
    if (prefix !== null && rule.to !== "*") {
      // A prefix rule with a name packs every matching key into one object under that name, keeping their PlayFab
      // names inside: many small flags (quests, doors, tutorials) fit a holder's key limit as one value.
      const fresh = keys.filter((key) => !taken.has(`${rule.from}:${key}`));
      if (fresh.length === 0) continue;
      if (rule.to in data) {
        for (const key of fresh) skipped.push(`${label}${rule.from}:${key} (name taken: ${rule.to})`);
        for (const key of fresh) taken.add(`${rule.from}:${key}`);
        continue;
      }
      const packed: Record<string, unknown> = {};
      for (const key of fresh) {
        taken.add(`${rule.from}:${key}`);
        packed[key] = valueOf(source[key]);
      }
      data[rule.to] = packed;
      // Public only when every key in it was: packing must never show what PlayFab kept private.
      const isPublic = mapping.public === "playfab" ? fresh.every((key) => source[key].Permission === "Public") : mapping.public.includes(rule.to);
      if (isPublic) publicKeys.push(rule.to);
      continue;
    }
    for (const key of keys) {
      const id = `${rule.from}:${key}`;
      if (taken.has(id)) continue;
      taken.add(id);
      const to = rule.to === "*" ? key : rule.to;
      if (to in data) {
        // Two PlayFab keys (say read-only and internal data of the same name) would land on one Purr key: the first
        // rule keeps it, and the other is listed, never overwritten in silence.
        skipped.push(`${label}${rule.from}:${key} (name taken: ${to})`);
        continue;
      }
      data[to] = valueOf(source[key]);
      const isPublic = mapping.public === "playfab" ? source[key].Permission === "Public" : mapping.public.includes(to);
      if (isPublic) publicKeys.push(to);
    }
  }
  for (const from of ["data", "readOnly", "internal"] as const) {
    for (const key of Object.keys(sources[from])) if (!taken.has(`${from}:${key}`)) skipped.push(`${label}${from}:${key}`);
  }
  const stats: Record<string, number> = {};
  for (const [name, value] of Object.entries(statistics)) {
    const to = mapping.stats[name];
    if (to === undefined) skipped.push(`${label}statistic:${name}`);
    else stats[to] = value;
  }
  return {
    ...(Object.keys(data).length > 0 ? { data } : {}),
    ...(publicKeys.length > 0 ? { public: publicKeys } : {}),
    ...(Object.keys(stats).length > 0 ? { stats } : {}),
  };
}

/**
 * The ban in force at `now` that ends last, as a bundle holds it, or null. `Active` alone does not say it is in force:
 * PlayFab leaves it true on bans that ran out. An end that is no time is passed on as it is, for the plan to list as a
 * problem rather than let the player in.
 */
function banInForce(bans: PlayFabBan[], now: Date): { expiresAt: string | null; reason?: string } | null {
  let longest: { end: number; expiresAt: string | null; reason?: string } | null = null;
  for (const ban of bans) {
    if (ban.Active !== true) continue;
    const parsed = ban.Expires ? Date.parse(ban.Expires) : Infinity;
    if (parsed <= now.getTime()) continue;
    const end = Number.isNaN(parsed) ? Infinity : parsed;
    if (longest && longest.end >= end) continue;
    const expiresAt = !ban.Expires ? null : Number.isNaN(parsed) ? ban.Expires : new Date(parsed).toISOString();
    const reason = ban.Reason?.trim();
    longest = { end, expiresAt, ...(reason ? { reason } : {}) };
  }
  if (!longest) return null;
  const { expiresAt, reason } = longest;
  return { expiresAt, ...(reason ? { reason } : {}) };
}

/** What the mapping makes of one exported player. */
export function planPlayer(player: PlayFabPlayer, mapping: Mapping, now: Date = new Date()): Planned {
  const skipped: string[] = [];
  const inForce = banInForce(player.bans ?? [], now);
  if (inForce && !mapping.player.bans) skipped.push("ban");
  if (player.bans === undefined && mapping.player.bans) skipped.push("bans (exported by an older version: export this player again)");
  const ban = mapping.player.bans ? inForce : null;
  const own = holderBundle({ data: player.data, readOnly: player.readOnly, internal: player.internal }, player.statistics, mapping.player, "", skipped);
  const items: Record<string, number> = {};
  const add = (item: string, count: number) => {
    items[item] = (items[item] ?? 0) + count;
  };
  for (const [code, amount] of Object.entries(player.virtualCurrency)) {
    if (amount <= 0) continue;
    const to = mapping.player.currencies[code];
    if (to === undefined) skipped.push(`currency:${code}`);
    else add(to, amount);
  }
  for (const instance of player.inventory) {
    const to = mapping.player.items[instance.ItemId] ?? (mapping.player.items["*"] === "*" ? instance.ItemId : undefined);
    if (to === undefined) skipped.push(`item:${instance.ItemId}`);
    else add(to, instance.RemainingUses !== undefined && instance.RemainingUses !== null ? Math.max(1, instance.RemainingUses) : 1);
  }
  const entities = [];
  if (mapping.characters) {
    const types = mapping.characters.characterTypes;
    for (const c of player.characters) {
      // An export read with a wider mapping (or none) may hold other types: they are left out and listed.
      if (types && !types.includes(c.type)) {
        skipped.push(`characterType:${c.type}`);
        continue;
      }
      const mapped = holderBundle({ data: c.data, readOnly: c.readOnly, internal: c.internal }, c.statistics, mapping.characters, `character ${c.characterId} `, skipped);
      entities.push({ id: c.characterId, type: mapping.characters.entityTypes?.[c.type] ?? mapping.characters.type, name: c.name.trim() || c.characterId, ...mapped });
    }
  }
  const bundle = {
    ...own,
    ...(Object.keys(items).length > 0 ? { items } : {}),
    ...(ban ? { ban } : {}),
    ...(entities.length > 0 ? { entities } : {}),
  };
  const match = mapping.match.steam && player.account.steamId && /^\d{17}$/.test(player.account.steamId) ? `steam:${player.account.steamId}` : null;
  return { legacyId: player.playFabId, match, bundle, skipped };
}

/** The backend's routes the tool uses, with the secret key. */
export function backendClient(mapping: Mapping, secretKey: string, options: { fetch?: Fetch; retry?: RetryOptions } = {}) {
  if (!secretKey.startsWith("sk_")) throw new Error("PURR_SECRET_KEY must be the project's secret key (sk_...)");
  const fetcher: Fetch = options.fetch ?? fetch;
  const base = `${mapping.backend.url}/api/server`;
  async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    return withRetry(async () => {
      const response = await fetchOrRetry(fetcher, `${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${secretKey}`, "x-purr-scope": mapping.backend.scope, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const answer = await response.json().catch(() => null);
      if (response.status === 429 || response.status >= 500) {
        const after = Number(response.headers.get("retry-after"));
        throw new RetryableError(`backend ${method} ${path} answered ${response.status}`, Number.isFinite(after) && after > 0 ? after * 1000 : undefined);
      }
      return { status: response.status, body: answer };
    }, options.retry ?? DEFAULT_RETRY);
  }
  const legacy = (id: string) => `/imports/${mapping.source}/${encodeURIComponent(id)}`;
  return {
    check: (id: string, bundle: unknown) => call("PUT", `${legacy(id)}?dryRun=true`, bundle),
    stage: (id: string, bundle: unknown) => call("PUT", legacy(id), bundle),
    get: (id: string) => call("GET", legacy(id)),
    apply: (playerId: string, id: string) => call("POST", `/players/${encodeURIComponent(playerId)}${legacy(id)}`, {}),
  };
}
export type BackendClient = ReturnType<typeof backendClient>;

/**
 * Makes a bundle of every exported player and writes the report. Nothing is sent anywhere unless `backend` is
 * given (--check), and then only dry runs: the backend checks each bundle against the project and stores nothing.
 */
export async function planBundles(mapping: Mapping, out: string, log: Log, options: { backend?: BackendClient; bounds?: { maxDataKeys: number; maxValueBytes: number; maxEntities: number } } = {}): Promise<PlanReport> {
  const bounds = options.bounds ?? { maxDataKeys: 100, maxValueBytes: 64 * 1024, maxEntities: 16 };
  const planDir = join(out, "plan");
  await mkdir(planDir, { recursive: true });
  const files = (await readdir(join(out, "players"))).filter((f) => f.endsWith(".json")).sort();
  const report: PlanReport = { players: 0, matched: 0, waitingForClaim: 0, withProblems: 0, banned: 0, problems: {}, skipped: {} };
  for (const file of files) {
    const player = (await readJson<PlayFabPlayer>(join(out, "players", file))) as PlayFabPlayer;
    const planned = planPlayer(player, mapping);
    let problems: ImportProblem[] = [];
    const parsed = parseImportBundle(planned.bundle, bounds);
    if (!parsed.ok) problems = parsed.problems;
    else if (options.backend) {
      const checked = await options.backend.check(planned.legacyId, planned.bundle);
      if (checked.status !== 200) throw new Error(`backend check of ${planned.legacyId} answered ${checked.status}: ${checked.body?.code ?? ""}`);
      problems = checked.body.problems;
    }
    await writeJson(fileOf(planDir, planned.legacyId), { ...planned, problems });
    report.players++;
    if (planned.match) report.matched++;
    else report.waitingForClaim++;
    if (planned.bundle.ban !== undefined) report.banned++;
    if (problems.length > 0) report.withProblems++;
    for (const p of problems) {
      const entry = (report.problems[p.code] ??= { count: 0, examples: [] });
      entry.count++;
      if (entry.examples.length < 5) entry.examples.push(`${planned.legacyId} ${p.at}: ${p.message}`);
    }
    for (const name of planned.skipped) {
      const generic = name.replace(/^character \S+ /, "character ");
      report.skipped[generic] = (report.skipped[generic] ?? 0) + 1;
    }
  }
  await writeJson(join(out, "plan-report.json"), report);
  log(`plan: ${report.players} players, ${report.matched} matched by Steam, ${report.waitingForClaim} wait for a claim, ${report.banned} banned, ${report.withProblems} with problems (plan-report.json)`);
  return report;
}

// --- import ---------------------------------------------------------------------------------------------------

/** What the import has done for each old account: staged, and (when it maps to a player) applied. */
type ImportState = Record<string, { staged: boolean; applied: string | null }>;

export interface ImportSummary {
  staged: number;
  applied: number;
  skippedWithProblems: number;
  alreadyTaken: number;
}

/**
 * Stages every planned bundle without problems in the backend, and with `applyMatched`, applies each matched one
 * to its player. Each step is recorded once the backend answered, and both are safe to send again, so a stopped
 * import is run again as it is. `mappings.json` lists every old id → player (and characters → entities) applied.
 */
export async function importBundles(mapping: Mapping, out: string, backend: BackendClient, log: Log, options: { applyMatched: boolean; limit?: number }): Promise<ImportSummary> {
  const statePath = join(out, "import-state.json");
  const state = (await readJson<ImportState>(statePath)) ?? {};
  const mappingsPath = join(out, "mappings.json");
  const mappings = (await readJson<Record<string, { playerId: string; entities: Record<string, string> }>>(mappingsPath)) ?? {};
  const summary: ImportSummary = { staged: 0, applied: 0, skippedWithProblems: 0, alreadyTaken: 0 };
  const files = (await readdir(join(out, "plan"))).filter((f) => f.endsWith(".json")).sort();
  let done = 0;
  for (const file of files) {
    const planned = (await readJson<Planned & { problems: ImportProblem[] }>(join(out, "plan", file))) as Planned & { problems: ImportProblem[] };
    const id = planned.legacyId;
    const entry = (state[id] ??= { staged: false, applied: null });
    if (planned.problems.length > 0) {
      summary.skippedWithProblems++;
      continue;
    }
    if (!entry.staged) {
      const staged = await backend.stage(id, planned.bundle);
      if (staged.status === 409 && staged.body?.code === "import_claimed") {
        summary.alreadyTaken++;
      } else if (staged.status !== 200) {
        throw new Error(`staging ${id} answered ${staged.status} ${staged.body?.code ?? ""}: fix it (plan --check lists why) and run import again`);
      } else summary.staged++;
      entry.staged = true;
      await writeJson(statePath, state);
    }
    if (options.applyMatched && planned.match && entry.applied === null) {
      const applied = await backend.apply(planned.match, id);
      if (applied.status === 200) {
        entry.applied = planned.match;
        mappings[id] = { playerId: applied.body.playerId, entities: applied.body.entities };
        summary.applied++;
      } else if (applied.status === 409 && (applied.body?.code === "import_claimed" || applied.body?.code === "player_already_imported")) {
        // Taken by a claim in the game already, or the Steam player took another old account: not this tool's to change.
        log(`import: ${id} not applied to ${planned.match}: ${applied.body.code}`);
        entry.applied = "";
        summary.alreadyTaken++;
      } else {
        throw new Error(`applying ${id} answered ${applied.status} ${applied.body?.code ?? ""}`);
      }
      await writeJson(statePath, state);
      await writeJson(mappingsPath, mappings);
    }
    done++;
    if (done % 100 === 0) log(`import: ${done} of ${files.length}`);
    if (options.limit !== undefined && done >= options.limit) {
      log(`import: stopped at --limit ${options.limit}; run it again to go on`);
      break;
    }
  }
  log(`import: ${summary.staged} staged, ${summary.applied} applied, ${summary.alreadyTaken} taken already, ${summary.skippedWithProblems} left out for problems`);
  return summary;
}

/**
 * Reads the backend's mapping of every old account the import staged into `mappings.json`: claims made in the game
 * included. Only staged ones (`import-state.json`): an account never staged has nothing to read, and asking about
 * every planned one would spend the server's request budget on thousands of empty answers after a small import.
 */
export async function refreshMappings(out: string, backend: BackendClient, log: Log) {
  const mappingsPath = join(out, "mappings.json");
  const mappings: Record<string, { playerId: string; entities: Record<string, string> }> = {};
  const state = (await readJson<ImportState>(join(out, "import-state.json"))) ?? {};
  let waiting = 0;
  for (const id of Object.keys(state).filter((key) => state[key].staged).sort()) {
    const answer = await backend.get(id);
    if (answer.status === 200 && answer.body.playerId) mappings[id] = { playerId: answer.body.playerId, entities: answer.body.entities };
    else waiting++;
  }
  await writeJson(mappingsPath, mappings);
  log(`mappings: ${Object.keys(mappings).length} old accounts taken, ${waiting} waiting (mappings.json)`);
  return mappings;
}

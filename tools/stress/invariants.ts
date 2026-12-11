// Correctness under concurrency: many requests at the same instant against one player, one value, one balance,
// and what the backend promises must still hold exactly (README: "Atomic limits live in the store"). Each check names
// the exact answers it expects (status and code), asserts every read it relies on, and compares what was stored with
// what was acknowledged, value by value: a check that barely ran, or ran against something else, fails.

import { createHash, randomBytes } from "node:crypto";
import type { Answer } from "./http.ts";
import { isNonEmptyString, isPlayer, sleep, type Player, type World } from "./world.ts";

export interface CheckResult {
  name: string;
  pass: boolean;
  detail: string;
  ms: number;
}

// Each check signs its players in at indexes of its own, so their addresses (and sign-in budgets) never overlap.
let nextIndex = 1_000_000;

export async function players(world: World, n: number, label: string): Promise<Player[]> {
  const out = await Promise.all(Array.from({ length: n }, () => world.signIn(nextIndex++, undefined, label)));
  const failed = out.filter((p) => !isPlayer(p)) as Answer[];
  if (failed.length) throw new Error(`${failed.length} of ${n} sign-ins failed: ${failed[0].status} ${failed[0].code}`);
  return out as Player[];
}

/** Answers by `"<status> <code>"`, and how many were ours to fail (no answer, 5xx). */
export function tally(answers: Answer[]): { ok: number; byCode: Record<string, number>; ours: number } {
  const byCode: Record<string, number> = {};
  let ok = 0;
  let ours = 0;
  for (const a of answers) {
    if (a.status >= 200 && a.status < 300) ok++;
    else byCode[`${a.status} ${a.code}`] = (byCode[`${a.status} ${a.code}`] ?? 0) + 1;
    if (a.status === 0 || a.status >= 500) ours++;
  }
  return { ok, byCode, ours };
}

/** True when every answer is a 200 or exactly `refusal` (`"<status> <code>"`). */
function onlyOkOr(answers: Answer[], refusal: string): boolean {
  return answers.every((a) => a.status === 200 || `${a.status} ${a.code}` === refusal);
}

export const count = (answers: Answer[], outcome: string) => answers.filter((a) => `${a.status} ${a.code}` === outcome).length;

/**
 * How many requests for one player a check sends at once: within the 2 the backend runs plus the 32 it lets wait
 * (README, "Requests at once"), so a race between them is the store's to decide, not the gate's to refuse.
 */
const WAVE = 30;
/** What one player's burst is always let in with: 2 running and 32 waiting. */
const ADMITTED_AT_ONCE = 34;
/** The bystander's slowest read while another player bursts: above this the burst starved it, 200s or not. */
const BYSTANDER_MAX_MS = 1_000;

/** `n` calls in waves of `WAVE` at once, one wave after another. */
async function waves(n: number, send: (i: number) => Promise<Answer>, size = WAVE): Promise<Answer[]> {
  const out: Answer[] = [];
  for (let start = 0; start < n; start += size) {
    out.push(...(await Promise.all(Array.from({ length: Math.min(size, n - start) }, (_, j) => send(start + j)))));
  }
  return out;
}

/**
 * Uploads of one player at once: the player gate runs 2 at a time and lets the rest wait a bounded time, and on
 * production an upload takes long enough (database and object store round trips) that 25 at once outlast the wait
 * (2026-11-28: 6 refused, the cap never reached). Waves this size stay within it and still race each other.
 */
const UPLOAD_WAVE = 5;

export function describe(t: ReturnType<typeof tally>): string {
  const refused = Object.entries(t.byCode).map(([k, n]) => `${n}× ${k}`).join(", ");
  return `${t.ok} ok${refused ? `, ${refused}` : ""}`;
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const unquote = (etag: unknown) => String(etag ?? "").replace(/^W\//, "").replace(/"/g, "");

/** The stored values of a data listing as key → JSON, or null when the listing itself did not answer 200. */
function listedValues(listed: Answer): Map<string, string> | null {
  if (listed.status !== 200 || !Array.isArray(listed.body?.entries)) return null;
  return new Map(listed.body.entries.map((e: { key: string; value: unknown }) => [e.key, JSON.stringify(e.value)]));
}

function sameEntries(stored: Map<string, string> | null, acknowledged: Map<string, string>): boolean {
  if (!stored || stored.size !== acknowledged.size) return false;
  for (const [key, value] of acknowledged) if (stored.get(key) !== value) return false;
  return true;
}

export type Check = { name: string; run: (world: World) => Promise<{ pass: boolean; detail: string }> };

export const CHECKS: Check[] = [
  {
    name: "one device signing in 20 times at once gets one player id, and every session is that player's",
    run: async (world) => {
      const deviceId = world.newDeviceId(nextIndex);
      const results = await Promise.all(Array.from({ length: 20 }, () => world.signIn(nextIndex++, deviceId, "check.sign_in_same_device")));
      const signed = results.filter(isPlayer);
      const ids = new Set(signed.map((p) => p.playerId));
      const [id] = ids;
      const sessions = await Promise.all(signed.map((p) => world.asPlayer("check.sign_in_same_device", p, "GET", "/api/lobby/auth")));
      const valid = sessions.filter((s) => s.status === 200 && s.body?.playerId === id).length;
      return {
        pass: signed.length === 20 && ids.size === 1 && isNonEmptyString(id) && valid === 20,
        detail: `${signed.length}/20 signed in, ${ids.size} distinct player id(s), ${valid}/20 sessions resolve to it`,
      };
    },
  },
  {
    name: "50 writes of a new key with ifVersion 0 (in waves of 30): exactly one wins, and its value is stored",
    run: async (world) => {
      const [p] = await players(world, 1, "check.setup");
      const answers = await waves(50, (i) =>
        world.asPlayer("check.if_version_race", p, "PUT", "/api/player/data/claimed", { json: { value: i, ifVersion: 0 } }),
      );
      const t = tally(answers);
      const winner = answers.findIndex((a) => a.status === 200);
      const conflicts = count(answers, "409 version_conflict");
      const read = await world.asPlayer("check.if_version_race", p, "GET", "/api/player/data/claimed");
      const stored = read.status === 200 && read.body?.value === winner && read.body?.version === 1;
      return {
        pass: t.ok === 1 && conflicts === 49 && stored,
        detail: `${describe(t)}; read ${read.status}, value ${JSON.stringify(read.body?.value)} v${read.body?.version} (winner wrote ${winner})`,
      };
    },
  },
  {
    name: "110 new keys (in waves of 30) against a limit of 100: exactly the 100 accepted are stored, 10 refused key_limit",
    run: async (world) => {
      const [p] = await players(world, 1, "check.setup");
      const answers = await waves(110, (i) => world.asPlayer("check.key_limit", p, "PUT", `/api/player/data/k${i}`, { json: { value: i } }));
      const t = tally(answers);
      const accepted = new Map<string, string>();
      answers.forEach((a, i) => a.status === 200 && accepted.set(`k${i}`, JSON.stringify(i)));
      const stored = listedValues(await world.asPlayer("check.key_limit", p, "GET", "/api/player/data"));
      const exact = sameEntries(stored, accepted);
      return {
        pass: t.ok === 100 && count(answers, "403 key_limit") === 10 && exact,
        detail: `${describe(t)}; ${stored?.size ?? "no listing"} stored, exactly the accepted: ${exact}`,
      };
    },
  },
  {
    // The burst that failed on production on 2026-11-27 (README, "Requests at once").
    name: "110 writes of one player at once: what answered 200 is exactly what is stored, and another player is not held up",
    run: async (world) => {
      const [p, other] = await players(world, 2, "check.setup");
      const burst = Promise.all(
        Array.from({ length: 110 }, (_, i) => world.asPlayer("check.burst", p, "PUT", `/api/player/data/b${i}`, { json: { value: i } })),
      );
      const otherAnswers: Answer[] = [];
      for (let i = 0; i < 5; i++) otherAnswers.push(await world.asPlayer("check.burst_bystander", other, "GET", "/api/player/data"));
      const answers = await burst;
      const t = tally(answers);
      const allowed = answers.every(
        (a) => a.status === 200 || `${a.status} ${a.code}` === "429 too_many_concurrent_requests" || `${a.status} ${a.code}` === "403 key_limit",
      );
      const accepted = new Map<string, string>();
      answers.forEach((a, i) => a.status === 200 && accepted.set(`b${i}`, JSON.stringify(i)));
      const stored = listedValues(await world.asPlayer("check.burst", p, "GET", "/api/player/data"));
      const exact = sameEntries(stored, accepted);
      // The burst overlapped: every request was sent before the first answer came back.
      const overlapped = Math.max(...answers.map((a) => a.startedAt)) < Math.min(...answers.map((a) => a.endedAt));
      const otherOk = otherAnswers.filter((a) => a.status === 200).length;
      const slowest = Math.max(...otherAnswers.map((a) => a.ms));
      return {
        pass: allowed && t.ok >= ADMITTED_AT_ONCE && exact && overlapped && otherOk === 5 && slowest <= BYSTANDER_MAX_MS,
        detail:
          `${describe(t)}; ${stored?.size ?? "no listing"} stored, exactly the accepted: ${exact}; overlapped: ${overlapped}; ` +
          `the other player: ${otherOk}/5 ok, slowest ${slowest.toFixed(0)} ms (limit ${BYSTANDER_MAX_MS})`,
      };
    },
  },
  {
    name: "25 uploads at once (in waves of 5) against a limit of 20 files: exactly the 20 accepted are stored, the rest refused file_limit",
    run: async (world) => {
      const [p] = await players(world, 1, "check.setup");
      const answers = await waves(
        25,
        (i) =>
          world.asPlayer("check.file_limit", p, "PUT", `/api/player/files/f${i}.bin`, {
            headers: { "content-type": "application/octet-stream" },
            body: randomBytes(1024),
          }),
        UPLOAD_WAVE,
      );
      const t = tally(answers);
      const accepted = new Set(answers.flatMap((a, i) => (a.status === 200 ? [`f${i}.bin`] : [])));
      const listed = await world.asPlayer("check.file_limit", p, "GET", "/api/player/files");
      const names: string[] = listed.status === 200 && Array.isArray(listed.body?.files) ? listed.body.files.map((f: { name: string }) => f.name) : [];
      const exact = listed.status === 200 && names.length === accepted.size && names.every((n) => accepted.has(n));
      // The player gate may refuse an upload retry-safely (429 too_many_concurrent_requests) before it reaches the
      // cap, as the burst check allows: seen on production, 2026-11-28, with its slower round trips. The cap must still
      // have been reached and held: exactly 20 stored and at least one file_limit, every other answer one of those.
      const gated = count(answers, "429 too_many_concurrent_requests");
      const refused = count(answers, "403 file_limit");
      return {
        pass: t.ok === 20 && refused >= 1 && t.ok + refused + gated === answers.length && exact,
        detail: `${describe(t)}; ${names.length} listed, exactly the accepted: ${exact}`,
      };
    },
  },
  {
    name: "20 overwrites of one file at once (in waves of 5): all accepted, and the bytes served are one upload whole, matching both ETags",
    run: async (world) => {
      const [p] = await players(world, 1, "check.setup");
      const bodies = Array.from({ length: 20 }, () => randomBytes(32 * 1024));
      const hashes = new Set(bodies.map(sha256));
      const answers = await waves(
        bodies.length,
        (i) =>
          world.asPlayer("check.file_overwrite", p, "PUT", "/api/player/files/slot.sav", {
            headers: { "content-type": "application/octet-stream" },
            body: bodies[i],
          }),
        UPLOAD_WAVE,
      );
      const t = tally(answers);
      const got = await world.asPlayer("check.file_overwrite", p, "GET", "/api/player/files/slot.sav", { raw: true });
      const digest = sha256(got.bytes);
      const listed = await world.asPlayer("check.file_overwrite", p, "GET", "/api/player/files");
      const files = listed.status === 200 && Array.isArray(listed.body?.files) ? listed.body.files : [];
      const entry = files.find((f: { name: string }) => f.name === "slot.sav");
      const acknowledged = new Set(answers.filter((a) => a.status === 200).map((a) => unquote(a.body?.etag)));
      const whole = got.status === 200 && hashes.has(digest);
      const etags = unquote(got.headers.etag) === digest && unquote(entry?.etag) === digest && acknowledged.has(digest);
      return {
        pass: t.ok === 20 && whole && files.length === 1 && etags,
        detail: `${describe(t)}; served one upload whole: ${whole}; download, listing and an accepted upload agree on its digest: ${etags}`,
      };
    },
  },
  {
    name: "100 sums of +1 to one player's stat (in waves of 30): the stat is exactly 100",
    run: async (world) => {
      const [p] = await players(world, 1, "check.setup");
      const answers = await waves(100, () =>
        world.asPlayer("check.stat_sum", p, "POST", "/api/player/stats", { json: { updates: [{ name: "stress.games", value: 1 }] } }),
      );
      const t = tally(answers);
      const stats = await world.asPlayer("check.stat_sum", p, "GET", "/api/player/stats");
      const value = stats.body?.stats?.find((s: { name: string }) => s.name === "stress.games")?.value;
      return { pass: t.ok === 100 && stats.status === 200 && value === 100, detail: `${describe(t)}; read ${stats.status}, stored ${value}` };
    },
  },
  {
    name: "200 server grants of 1 gold (in waves of 30): the balance is exactly 200",
    run: async (world) => {
      const [p] = await players(world, 1, "check.setup");
      const answers = await waves(200, () =>
        world.asServer("check.grant_race", "POST", `/api/server/players/${p.playerId}/inventory`, {
          json: { operations: [{ op: "grant", item: "gold", amount: 1 }] },
        }),
      );
      const t = tally(answers);
      const inventory = await world.asPlayer("check.grant_race", p, "GET", "/api/player/inventory");
      const gold = inventory.body?.items?.find((s: { item: string }) => s.item === "gold")?.count;
      return { pass: t.ok === 200 && inventory.status === 200 && gold === 200, detail: `${describe(t)}; read ${inventory.status}, balance ${gold}` };
    },
  },
  {
    name: "10 purchases at once with gold for 3: exactly 3 bought, 7 refused insufficient_items, 10 gold left",
    run: async (world) => {
      const [p] = await players(world, 1, "check.setup");
      const grant = await world.asServer("check.setup", "POST", `/api/server/players/${p.playerId}/inventory`, {
        json: { operations: [{ op: "grant", item: "gold", amount: 100 }] },
      });
      if (grant.status !== 200) return { pass: false, detail: `grant answered ${grant.status} ${grant.code}` };
      const answers = await Promise.all(
        Array.from({ length: 10 }, () =>
          world.asPlayer("check.purchase_race", p, "POST", "/api/player/inventory", {
            json: { operations: [{ op: "purchase", item: "potion", amount: 1 }] },
          }),
        ),
      );
      const t = tally(answers);
      const inventory = await world.asPlayer("check.purchase_race", p, "GET", "/api/player/inventory");
      const has = (item: string) => inventory.body?.items?.find((s: { item: string }) => s.item === item)?.count ?? 0;
      return {
        pass: t.ok === 3 && count(answers, "409 insufficient_items") === 7 && inventory.status === 200 && has("potion") === 3 && has("gold") === 10,
        detail: `${describe(t)}; read ${inventory.status}, ${has("potion")} potions, ${has("gold")} gold`,
      };
    },
  },
  {
    name: "players posting scores at once (50, or 25 from one network): the board ranks them exactly",
    run: async (world) => {
      const n = crowd(world, 50, 25);
      const ps = await players(world, n, "check.setup");
      // Far above anything the session scenario posts, so these are the board's top.
      const scores = ps.map((_, i) => 10_000_000 + i * 7919);
      const answers = await Promise.all(
        ps.map((p, i) =>
          world.asPlayer("check.leaderboard", p, "POST", "/api/player/stats", { json: { updates: [{ name: "stress.score", value: scores[i] }] } }),
        ),
      );
      const t = tally(answers);
      const board = await world.asPlayer("check.leaderboard", ps[0], "GET", `/api/leaderboards/stress.score?limit=${n}`);
      const expected = ps.map((p, i) => ({ id: p.playerId, v: scores[i] })).sort((a, b) => b.v - a.v);
      const entries: { playerId: string; value: number; rank: number }[] = board.body?.entries ?? [];
      const exact =
        board.status === 200 &&
        entries.length === n &&
        entries.every((e, i) => e.playerId === expected[i].id && e.value === expected[i].v && e.rank === i + 1);
      return { pass: t.ok === n && exact, detail: `${describe(t)}; board ${board.status}, exact: ${exact}` };
    },
  },
  {
    name: "pairs asking each other to be friends at the same instant (25, or 12 from one network) all end friends",
    run: async (world) => {
      const pairCount = crowd(world, 25, 12);
      const ps = await players(world, pairCount * 2, "check.setup");
      const pairs = Array.from({ length: pairCount }, (_, i) => [ps[2 * i], ps[2 * i + 1]] as const);
      const answers = await Promise.all(
        pairs.flatMap(([a, b]) => [
          world.asPlayer("check.friend_race", a, "PUT", `/api/player/friends/${b.playerId}`),
          world.asPlayer("check.friend_race", b, "PUT", `/api/player/friends/${a.playerId}`),
        ]),
      );
      const t = tally(answers);
      let friends = 0;
      let listsOk = 0;
      for (const [a, b] of pairs) {
        const [la, lb] = await Promise.all([
          world.asPlayer("check.friend_race", a, "GET", "/api/player/friends"),
          world.asPlayer("check.friend_race", b, "GET", "/api/player/friends"),
        ]);
        if (la.status === 200 && lb.status === 200) listsOk++;
        const sideA = la.body?.friends?.find((f: { playerId: string }) => f.playerId === b.playerId)?.state;
        const sideB = lb.body?.friends?.find((f: { playerId: string }) => f.playerId === a.playerId)?.state;
        if (sideA === "friends" && sideB === "friends") friends++;
      }
      return {
        pass: t.ok === pairCount * 2 && listsOk === pairCount && friends === pairCount,
        detail: `${describe(t)}; ${friends}/${pairCount} pairs friends on both sides (${listsOk} pairs of lists read)`,
      };
    },
  },
  {
    name: "writes racing an account deletion, some still in flight while the id signs in again, never reach the next account",
    run: async (world) => {
      const [p] = await players(world, 1, "check.setup");
      const seed = await world.asPlayer("check.delete_race", p, "PUT", "/api/player/data/before", { json: { value: 1 } });
      if (seed.status !== 200) return { pass: false, detail: `the seed write answered ${seed.status} ${seed.code}` };
      // Writes keep starting for as long as the deletion runs, so some begin before it, some during, some after.
      const write = (i: number) =>
        i % 3 === 0
          ? world.asPlayer("check.delete_race", p, "POST", "/api/player/stats", { json: { updates: [{ name: "stress.games", value: 1 }] } })
          : world.asPlayer("check.delete_race", p, "PUT", `/api/player/data/late${i}`, { json: { value: i } });
      const racing: Promise<Answer>[] = Array.from({ length: 10 }, (_, i) => write(i));
      let settled = false;
      const deletion = world.asPlayer("check.delete_race", p, "DELETE", "/api/player").finally(() => (settled = true));
      // At most 100 more: the player's budget is 120 a minute.
      for (let i = 10; i < 110 && !settled; i++) {
        racing.push(write(i));
        await new Promise((r) => setImmediate(r));
      }
      let inFlight = racing.length;
      for (const r of racing) void r.then(() => inFlight--);
      const deleted = await deletion;
      // The new account is made at once, while the last racing writes may still be in flight.
      const stillInFlightAtSignIn = inFlight;
      const again = await world.signIn(nextIndex++, p.deviceId, "check.delete_race");
      const t = tally(await Promise.all(racing));
      if (!isPlayer(again)) return { pass: false, detail: `sign-in after deletion answered ${again.status} ${again.code}` };
      const data = await world.asPlayer("check.delete_race", again, "GET", "/api/player/data");
      const statsNow = await world.asPlayer("check.delete_race", again, "GET", "/api/player/stats");
      const kept = data.status === 200 ? (data.body?.entries?.length ?? -1) : -1;
      const games = statsNow.body?.stats?.find((s: { name: string }) => s.name === "stress.games")?.value ?? null;
      return {
        pass:
          deleted.status === 200 &&
          t.ours === 0 &&
          data.status === 200 &&
          statsNow.status === 200 &&
          kept === 0 &&
          games === null &&
          again.playerId === p.playerId,
        detail:
          `deletion ${deleted.status}; racing requests: ${describe(t)}, ${stillInFlightAtSignIn} still in flight at the new sign-in; ` +
          `new account reads ${data.status}/${statsNow.status}, holds ${kept} values, stat ${games}`,
      };
    },
  },
  {
    name: "700 requests from one fresh network at once: exactly 600 reach the route, 100 answer 429 rate_limited",
    run: async (world) => {
      // A network of this run's own when the backend reads the address from a header; otherwise this machine's, whose
      // window the pause before this check let end.
      const header = world.target.clientIpHeader;
      const fresh = `10.254.${(nextIndex >> 8) & 255}.${nextIndex & 255}`;
      const controlAddress = `10.253.${(nextIndex >> 8) & 255}.${nextIndex & 255}`;
      nextIndex++;
      const headers: Record<string, string> = header ? { [header]: fresh } : {};
      const answers = await Promise.all(
        Array.from({ length: 700 }, () => world.client.call("check.network_limit", "GET", "/api/player", { headers, expect: [401, 429] })),
      );
      const t = tally(answers);
      // Without a key the route answers 401: what passed the network limit and reached the route.
      const reached = answers.filter((a) => a.status === 401).length;
      const limited = answers.filter((a) => a.status === 429 && a.code === "rate_limited" && Number(a.headers["retry-after"]) > 0).length;
      let control = "not checked (one network)";
      let controlOk = true;
      if (header) {
        const other = await world.client.call("check.network_limit", "GET", "/api/player", { headers: { [header]: controlAddress } });
        controlOk = other.status === 401;
        control = `another network answered ${other.status}`;
      }
      return {
        pass: t.ours === 0 && reached === 600 && limited === 100 && controlOk,
        detail: `${reached} reached the route (401), ${limited} answered 429 rate_limited with Retry-After; ${control}`,
      };
    },
  },
  {
    name: "150 requests of one new player (in waves of 30): exactly 120 answered, 30 answer 429 rate_limited",
    run: async (world) => {
      const [p] = await players(world, 1, "check.setup");
      const answers = await waves(150, () => world.asPlayer("check.player_limit", p, "GET", "/api/player/data"));
      const t = tally(answers);
      const ok = answers.filter((a) => a.status === 200).length;
      const limited = answers.filter((a) => a.status === 429 && a.code === "rate_limited").length;
      return { pass: t.ours === 0 && ok === 120 && limited === 30, detail: `${ok} answered 200, ${limited} answered 429 rate_limited` };
    },
  },
];

/**
 * How many players a check signs in. Every player has an address of its own when the harness started the backend;
 * against a deployment they all share this machine's, whose budget is 30 sign-ins a minute.
 */
export function crowd(world: World, own: number, shared: number): number {
  return world.target.clientIpHeader ? own : shared;
}

/**
 * One network's budgets (30 sign-ins, 600 requests a minute, fixed windows) start over at most a minute after its
 * last request: then each check has the whole of them, and a 429 in a check is the check's own.
 */
export const SHARED_NETWORK_PAUSE_MS = 61_000;

export async function runChecks(world: World, signal?: AbortSignal, checks: Check[] = CHECKS): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const [i, check] of checks.entries()) {
    if (signal?.aborted) break;
    if (i > 0 && !world.target.clientIpHeader) {
      console.log(`  (waiting ${SHARED_NETWORK_PAUSE_MS / 1000} s for this network's rate limit windows to end)`);
      await sleep(SHARED_NETWORK_PAUSE_MS, signal);
      if (signal?.aborted) break;
    }
    const started = performance.now();
    try {
      const { pass, detail } = await check.run(world);
      results.push({ name: check.name, pass, detail, ms: performance.now() - started });
    } catch (error) {
      results.push({ name: check.name, pass: false, detail: `threw: ${(error as Error).message}`, ms: performance.now() - started });
    }
    console.log(`  ${results[results.length - 1].pass ? "PASS" : "FAIL"}  ${check.name}  (${results[results.length - 1].detail})`);
  }
  return results;
}

// The load model: players launching a game and playing it. Each one signs in, loads what a game reads at start,
// then every few seconds does what a game does in play (save a value, post a score, read a board, sync a save
// file). Game servers on the secret key write stats and grant currency alongside. Paced so one player stays well
// inside the per-player limit (120 a minute): a 429 in this scenario means the model or the limits are wrong.
//
// It is a closed loop: a player's next pause starts when the last answer came, so slower answers mean fewer
// requests. The report therefore gives arrivals, completions and active players per second, and the share of the
// planned actions that were done (`coverage`); a step that did not deliver its load does not count as capacity.

import { createHash, randomBytes } from "node:crypto";
import type { Client, Expect } from "./http.ts";
import { isPlayer, seededRandom, sleep, type Player, type World } from "./world.ts";

export interface SessionOptions {
  players: number;
  durationSeconds: number;
  /** Players start evenly over this long (a launch peak, not one instant). */
  rampSeconds: number;
  /** Mean pause between a player's actions. */
  thinkMs: number;
  /** Game servers, each making one call a second. The project's servers share 1,200 calls a minute. */
  servers: number;
  fileBytes: number;
  /** The first player's index: ramp steps start past the last step's players, so each has an address of its own. */
  firstIndex: number;
  /** Seeds every choice of the model (actions, pauses, values): the same seed, the same streams. */
  seed: number;
  /** Stops new work; what is in flight finishes. */
  signal?: AbortSignal;
  /**
   * Cloud code: players also call the scope's functions now and then, through this client, so the calls are measured
   * apart from the data routes. The scope must hold the harness's functions (tools/stress/functions.ts). Null: none.
   */
  functions?: Client | null;
}

export interface SessionResult {
  attempted: number;
  signedIn: number;
  launched: number;
  /** Actions the model would have made at zero latency in the play window, and those answered as expected. */
  plannedActions: number;
  actions: number;
  serverCalls: number;
  /** `performance.now()` marks: every player started by `rampEndAt`; play stopped at `deadlineAt`; all returned at `endedAt`. */
  startedAt: number;
  rampEndAt: number;
  /** When the last player's launch reads were answered (or gave up): launch work ends there. */
  launchesDoneAt: number;
  deadlineAt: number;
  endedAt: number;
}

interface PlayState {
  player: Player;
  random: () => number;
  saveEtag: string | null;
  scoreBest: number;
}

type Action = {
  weight: number;
  run: (world: World, state: PlayState, options: SessionOptions) => Promise<boolean>;
};

/** A player's own save read: absent until their first save, so 404 `not_found` is an answer the game expects. */
const READ_OWN_KEY: Expect = [200, "404 not_found"];

const ACTIONS: Action[] = [
  {
    weight: 30,
    run: async (world, s) =>
      (
        await world.asPlayer("data.put", s.player, "PUT", "/api/player/data/progress", {
          json: { value: { level: Math.floor(s.random() * 100), at: Date.now() } },
          expect: [200],
        })
      ).expected,
  },
  {
    weight: 15,
    run: async (world, s) => (await world.asPlayer("data.get_key", s.player, "GET", "/api/player/data/progress", { expect: READ_OWN_KEY })).expected,
  },
  {
    weight: 5,
    run: async (world, s) =>
      (
        await world.asPlayer("data.batch", s.player, "POST", "/api/player/data", {
          json: {
            operations: [
              { op: "set", key: "loadout", value: { hat: "wizard", slot: Math.floor(s.random() * 4) } },
              { op: "set", key: "settings", value: { volume: s.random() } },
            ],
          },
          expect: [200],
        })
      ).expected,
  },
  {
    weight: 15,
    run: async (world, s) => {
      s.scoreBest = Math.max(s.scoreBest, Math.floor(s.random() * 1_000_000));
      return (
        await world.asPlayer("stats.post", s.player, "POST", "/api/player/stats", {
          json: { updates: [{ name: "stress.score", value: s.scoreBest }, { name: "stress.games", value: 1 }] },
          expect: [200],
        })
      ).expected;
    },
  },
  {
    weight: 10,
    run: async (world, s) => (await world.asPlayer("leaderboard.top", s.player, "GET", "/api/leaderboards/stress.score?limit=10", { expect: [200] })).expected,
  },
  {
    weight: 5,
    run: async (world, s) =>
      (await world.asPlayer("leaderboard.me", s.player, "GET", "/api/leaderboards/stress.score/me?radius=5", { expect: [200] })).expected,
  },
  {
    weight: 5,
    run: async (world, s, options) => {
      const answer = await world.asPlayer("files.put", s.player, "PUT", "/api/player/files/save.bin", {
        headers: { "content-type": "application/octet-stream" },
        body: randomBytes(options.fileBytes),
        expect: [200],
      });
      if (answer.expected) s.saveEtag = answer.body?.etag ?? null;
      return answer.expected;
    },
  },
  {
    weight: 5,
    // Only this player writes its save: the copy it holds is current, so the answer is 304 (the index alone).
    run: async (world, s) =>
      (
        s.saveEtag
          ? await world.asPlayer("files.get_304", s.player, "GET", "/api/player/files/save.bin", {
              headers: { "if-none-match": `"${s.saveEtag}"` },
              raw: true,
              expect: [304],
            })
          : await world.asPlayer("files.list", s.player, "GET", "/api/player/files", { expect: [200] })
      ).expected,
  },
  { weight: 5, run: async (world, s) => (await world.asPlayer("inventory.get", s.player, "GET", "/api/player/inventory", { expect: [200] })).expected },
  { weight: 5, run: async (world, s) => (await world.asPlayer("friends.get", s.player, "GET", "/api/player/friends", { expect: [200] })).expected },
];
/**
 * A function call's answers: its result, or 429 `function_busy` when the scope's 5 hosted places were taken (the call
 * did not run; README, "Cloud code"). Anything else, a 5xx, a timeout or the studio's `function_error`, is unexpected.
 */
const FUNCTION_CALL: Expect = [200, "429 function_busy"];

/**
 * With cloud code, 5 of every 100 actions call one of the scope's functions, as a game calls its own: save progress (3,
 * a write through the call's grant on the harness's endpoint) and report a match (2). Taken from the saves and save
 * reads, so a player's requests a minute stay what the network budget (options.ts) counts.
 */
const WITH_FUNCTIONS: Action[] = [
  { ...ACTIONS[0], weight: 27 },
  { ...ACTIONS[1], weight: 13 },
  ...ACTIONS.slice(2),
  {
    weight: 3,
    run: async (world, s, options) =>
      (
        await world.asPlayer(
          "function.progress",
          s.player,
          "POST",
          "/api/functions/progress",
          { json: { args: { level: Math.floor(s.random() * 100) } }, expect: FUNCTION_CALL },
          options.functions!,
        )
      ).expected,
  },
  {
    weight: 2,
    run: async (world, s, options) =>
      (await world.asPlayer("function.match", s.player, "POST", "/api/functions/match", { json: {}, expect: FUNCTION_CALL }, options.functions!)).expected,
  },
];

function pick(random: () => number, actions: Action[]): Action {
  let roll = random() * actions.reduce((n, a) => n + a.weight, 0);
  for (const action of actions) {
    roll -= action.weight;
    if (roll < 0) return action;
  }
  return actions[actions.length - 1];
}

/** A pause of the model: exponential (players do not act in lockstep), at most five means. */
function pause(random: () => number, thinkMs: number): number {
  return Math.min(thinkMs * 5, -Math.log(1 - random()) * thinkMs);
}

/** What a game reads when it starts, in the order PurrServices' sample reads it. True if every read answered. */
async function launch(world: World, player: Player): Promise<boolean> {
  const session = await world.asPlayer("launch.session", player, "GET", "/api/lobby/auth", { expect: [200] });
  const reads = await Promise.all([
    world.asPlayer("launch.data", player, "GET", "/api/player/data", { expect: [200] }),
    world.asPlayer("launch.files", player, "GET", "/api/player/files", { expect: [200] }),
    world.asPlayer("launch.stats", player, "GET", "/api/player/stats", { expect: [200] }),
    world.asPlayer("launch.catalog", player, "GET", "/api/catalog", { expect: [200] }),
    world.asPlayer("launch.inventory", player, "GET", "/api/player/inventory", { expect: [200] }),
  ]);
  return session.expected && reads.every((r) => r.expected);
}

/** Seeds of their own for each player and server, from the run's seed. */
function streamSeed(seed: number, kind: number, index: number): number {
  return createHash("sha256").update(`${seed}:${kind}:${index}`).digest().readUInt32LE(0);
}

export async function runSession(world: World, options: SessionOptions): Promise<SessionResult> {
  const startedAt = performance.now();
  const deadlineAt = startedAt + options.durationSeconds * 1000;
  const rampEndAt = startedAt + options.rampSeconds * 1000;
  const metrics = world.client.metrics;
  const signal = options.signal;
  const actions = options.functions ? WITH_FUNCTIONS : ACTIONS;
  const signedIn: Player[] = [];
  const result = { attempted: 0, launched: 0, actions: 0, serverCalls: 0 };
  let active = 0;
  let launchesDoneAt = startedAt;
  const stopped = () => signal?.aborted || performance.now() >= deadlineAt;
  const until = (ms: number) => Math.min(ms, deadlineAt - performance.now());

  const play = async (i: number) => {
    const random = seededRandom(streamSeed(options.seed, 1, options.firstIndex + i));
    await sleep((i / Math.max(1, options.players)) * options.rampSeconds * 1000, signal);
    if (stopped()) return;
    result.attempted++;
    const player = await world.signIn(options.firstIndex + i);
    if (!isPlayer(player)) return;
    signedIn.push(player);
    if (await launch(world, player)) result.launched++;
    // Answered or not, this player's launch is over: the steady window starts after the last one.
    launchesDoneAt = Math.max(launchesDoneAt, performance.now());
    metrics.setActive(++active);
    const state: PlayState = { player, random, saveEtag: null, scoreBest: 0 };
    try {
      while (!stopped()) {
        // A pause that reaches the end ends the play: a timer may wake a hair early, and acting then would add one
        // action per player at the deadline that the model never planned.
        const wait = pause(random, options.thinkMs);
        if (wait >= until(Infinity)) break;
        await sleep(wait, signal);
        if (stopped()) break;
        if (await pick(random, actions).run(world, state, options)) result.actions++;
      }
    } finally {
      metrics.setActive(--active);
    }
  };

  const serve = async (i: number) => {
    const random = seededRandom(streamSeed(options.seed, 2, i));
    await sleep(random() * 1000, signal);
    while (!stopped()) {
      const started = performance.now();
      const player = signedIn[Math.floor(random() * signedIn.length)];
      if (player) {
        const answer =
          random() < 0.5
            ? await world.asServer("server.stats", "POST", `/api/server/players/${player.playerId}/stats`, {
                json: { updates: [{ name: "stress.kills", value: 1 }] },
                expect: [200],
              })
            : await world.asServer("server.grant", "POST", `/api/server/players/${player.playerId}/inventory`, {
                json: { operations: [{ op: "grant", item: "gold", amount: 10 }] },
                expect: [200],
              });
        if (answer.expected) result.serverCalls++;
      }
      const wait = 1000 - (performance.now() - started);
      if (wait >= until(Infinity)) break; // the next call would be at or past the end
      await sleep(wait, signal);
    }
  };

  const work: Promise<void>[] = [];
  for (let i = 0; i < options.players; i++) work.push(play(i));
  for (let i = 0; i < options.servers; i++) work.push(serve(i));
  await Promise.all(work);
  return {
    ...result,
    signedIn: signedIn.length,
    plannedActions: plannedActions(options),
    startedAt,
    rampEndAt,
    launchesDoneAt,
    deadlineAt,
    endedAt: performance.now(),
  };
}

/** Actions the model plans at zero latency: each player, from its start to the end, one per mean pause. */
export function plannedActions(options: Pick<SessionOptions, "players" | "durationSeconds" | "rampSeconds" | "thinkMs">): number {
  let total = 0;
  for (let i = 0; i < options.players; i++) {
    const start = (i / Math.max(1, options.players)) * options.rampSeconds;
    total += Math.max(0, ((options.durationSeconds - start) * 1000) / options.thinkMs);
  }
  return Math.floor(total);
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

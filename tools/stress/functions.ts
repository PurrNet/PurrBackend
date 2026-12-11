// Cloud code under concurrency (README, "Cloud code" and "Stress tests"): the harness's own functions, set up in scopes
// of the run's own, and the checks that hold them to what the backend promises.
//
// Two kinds of function, because each check needs what only one of them can do:
// - **Hosted** (`HOSTED_SOURCE`, C#): deployed with a standalone hosting key, run by the backend's hosting runtime (the
//   dev host `npm run demo` uses, on this machine; Lambda on a deployment). Only a hosted scope has the 5 places a scope
//   may run at once (429 `function_busy`) and the queue rule deliveries wait in. What a call ran is read back from what
//   it logged (`GET /api/hosting/logs`). On this machine hosted code reaches nothing (no egress proxy runs), so these
//   functions write nothing through their grant.
// - **The harness's endpoint** (`startFunctionEndpoint`): a studio endpoint served by this process on 127.0.0.1, which
//   a backend on this machine calls (`PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS`). It checks each call's signature and
//   writes through the call's grant, so the grant checks see real writes. A deployment cannot reach it.

import { randomBytes, randomInt } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { verifySignature } from "../../src/functions/signing.ts";
import { Client, type Answer } from "./http.ts";
import { crowd, describe, players, tally, type Check } from "./invariants.ts";
import { Metrics } from "./metrics.ts";
import type { Target } from "./target.ts";
import { isNonEmptyString, sleep, type World } from "./world.ts";

/** A hosted scope's calls at once (README, "Hosted functions"): past them a player's call is refused `function_busy`. */
export const HOSTED_PLACES = 5;
const BUSY_CALLERS = 12;
/** How long each `hold` runs: the burst's 12 calls all arrive while the first 5 still hold their places. */
const HOLD_MS = 1_000;
const RULE_EVENTS = 15;
const ADD_CALLS = 8;
/** How long a check waits for deliveries to finish and for what the calls logged to be kept. */
const DEFAULT_WAIT_MS = 60_000;

const FUNCTIONS_PATH = "/api/admin/functions";
const HOSTING_PATH = "/api/admin/functions/hosting";
const RULES_PATH = "/api/admin/events/rules";
const RULE_NAME = "stressBurst";
const EVENT_NAME = "stress_burst";
/** The network the endpoint's own requests come from, when the backend reads addresses from a header. */
const ENDPOINT_ADDRESS = "10.255.255.250";

export const FUNCTION_CHECK = {
  busy:
    `functions: ${BUSY_CALLERS} players calling one hosted function at once, past the scope's ${HOSTED_PLACES} places: exactly ` +
    `${HOSTED_PLACES} run, once each, the other ${BUSY_CALLERS - HOSTED_PLACES} are refused 429 function_busy with Retry-After and never run`,
  rules:
    `functions: ${RULE_EVENTS} rule deliveries for one hosted scope at once: every one runs exactly once, at most ${HOSTED_PLACES} ` +
    "at a time, none refused, retried or lost",
  grant:
    "functions: players calling a function at once (10, or 6 from one network): its writes through each call's grant land in that " +
    "player's data only, and another player's path is refused function_grant_other_player",
  versioned: `functions: ${ADD_CALLS} calls at once of a function adding 1 with a versioned write through the grant: the value is exactly ${ADD_CALLS}`,
} as const;

/**
 * The harness's hosted functions. `hold` keeps a place for a while and logs the nonce it was given; `tally` is what a rule
 * calls, and logs the event it was called for between its start and end times; `progress` and `match` are the session's.
 */
export const HOSTED_SOURCE = `using System;
using System.Threading.Tasks;
using PurrNet.Functions;

namespace Stress
{
    public class HoldArgs { public string nonce; public int ms; }
    public class ProgressArgs { public int level; }

    public static class StressFunctions
    {
        [PurrFunction("hold", timeoutMs = 15000, callsPerPlayerPerMinute = 600)]
        public static async Task<string> Hold(FunctionContext ctx, HoldArgs args)
        {
            ctx.Log("ran " + args.nonce);
            await Task.Delay(Math.Max(0, Math.Min(args.ms, 3000)));
            return args.nonce;
        }

        [PurrFunction("tally", callers = FunctionCallers.Servers, timeoutMs = 15000)]
        public static async Task<int> Tally(FunctionContext ctx)
        {
            ctx.Log("start " + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            await Task.Delay(300);
            ctx.Log("event " + (ctx.@event == null ? "none" : ctx.@event.id));
            ctx.Log("end " + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            return 1;
        }

        [PurrFunction("progress")]
        public static int Progress(FunctionContext ctx, ProgressArgs args) => args == null ? 0 : args.level;

        [PurrFunction("match")]
        public static string Match(FunctionContext ctx) => "ok";
    }
}
`;

/** The registry the harness's endpoint serves (README, "Cloud code": a scope's registry). */
const ENDPOINT_FUNCTIONS = [
  { name: "progress" },
  { name: "match" },
  { name: "mark" },
  // Retries on a lost race: a call may make several reads and writes, so it gets time and a player many of them.
  { name: "addOne", timeoutMs: 15_000, callsPerPlayerPerMinute: 600 },
];

export interface FunctionWorlds {
  /** A scope whose registry is the harness's endpoint; null when the target cannot reach it. */
  endpoint: World | null;
  /** A scope with the harness's hosted functions deployed; null without hosting. */
  hosted: World | null;
}

/** The most intervals that hold a moment in common (one ending as another starts is not two at once). */
export function maxOverlap(intervals: { start: number; end: number }[]): number {
  const edges = intervals.flatMap((i) => [
    { at: i.start, d: 1 },
    { at: i.end, d: -1 },
  ]);
  // Ends before starts at the same moment.
  edges.sort((a, b) => a.at - b.at || a.d - b.d);
  let now = 0;
  let most = 0;
  for (const e of edges) {
    now += e.d;
    most = Math.max(most, now);
  }
  return most;
}

interface LogEntry {
  playerId: string | null;
  function: string;
  outcome: string;
  lines: string[];
}

/** What the scope's hosted calls of `fn` logged, read again until `enough` holds or `waitMs` passes (logs are kept after the answer). */
async function hostedLogs(world: World, fn: string, enough: (entries: LogEntry[]) => boolean, waitMs: number): Promise<LogEntry[] | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const read = await world.asHosting("check.logs", "GET", "/api/hosting/logs?limit=200", { expect: [200] });
    const entries = read.status === 200 && Array.isArray(read.body?.logs) ? (read.body.logs as LogEntry[]).filter((e) => e.function === fn) : null;
    if ((entries && enough(entries)) || Date.now() >= deadline) return entries;
    await sleep(500);
  }
}

/** How many log entries name each value after `prefix` (`"ran "`: a nonce; `"event "`: an event id). */
function countsOf(entries: LogEntry[], prefix: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const e of entries) {
    const named = new Set((e.lines ?? []).filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length)));
    for (const v of named) counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return counts;
}

function lineNumber(entry: LogEntry, prefix: string): number | null {
  const line = (entry.lines ?? []).find((l) => l.startsWith(prefix));
  const n = line === undefined ? NaN : Number(line.slice(prefix.length));
  return Number.isFinite(n) ? n : null;
}

const isBusy = (a: Answer) => a.status === 429 && a.code === "function_busy";

/** Every request sent before the first answer came: the burst really was at once. */
const overlapped = (answers: Answer[]) => Math.max(...answers.map((a) => a.startedAt)) < Math.min(...answers.map((a) => a.endedAt));

/** The checks the target's cloud code allows: hosted ones need `worlds.hosted`, grant ones `worlds.endpoint`. */
export function functionChecks(worlds: FunctionWorlds, options: { waitMs?: number } = {}): Check[] {
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const checks: Check[] = [];
  const hosted = worlds.hosted;
  const endpoint = worlds.endpoint;

  if (hosted) {
    checks.push({
      name: FUNCTION_CHECK.busy,
      run: async () => {
        // A player each: one player's calls are not gated together, but a check of the scope's places should not lean on that.
        const ps = await players(hosted, BUSY_CALLERS, "check.setup");
        const nonces = ps.map(() => randomBytes(6).toString("hex"));
        const answers = await Promise.all(
          ps.map((p, i) =>
            hosted.asPlayer("check.function_busy", p, "POST", "/api/functions/hold", { json: { args: { nonce: nonces[i], ms: HOLD_MS } }, timeoutMs: 60_000 }),
          ),
        );
        const t = tally(answers);
        const ran = nonces.filter((_, i) => answers[i].status === 200);
        const refused = nonces.filter((_, i) => isBusy(answers[i]));
        const retry = answers.filter(isBusy).every((a) => Number(a.headers["retry-after"]) > 0 && Number(a.body?.retry_after_seconds) > 0);
        const echoed = answers.every((a, i) => a.status !== 200 || a.body?.result === nonces[i]);
        const entries = await hostedLogs(hosted, "hold", (es) => ran.every((n) => countsOf(es, "ran ").has(n)), waitMs);
        const logged = countsOf(entries ?? [], "ran ");
        const once = ran.filter((n) => logged.get(n) === 1).length;
        const ranRefused = refused.filter((n) => logged.has(n)).length;
        const at = overlapped(answers);
        return {
          pass:
            t.ours === 0 &&
            ran.length === HOSTED_PLACES &&
            refused.length === BUSY_CALLERS - HOSTED_PLACES &&
            retry &&
            echoed &&
            entries !== null &&
            once === ran.length &&
            ranRefused === 0 &&
            at,
          detail:
            `${describe(t)}; refusals with Retry-After: ${retry}; ${entries === null ? "logs unreadable" : `${once}/${ran.length} that ran logged exactly once`}, ` +
            `${ranRefused} refused that ran anyway; overlapped: ${at}`,
        };
      },
    });
    checks.push({
      name: FUNCTION_CHECK.rules,
      run: async () => {
        hosted.configured.add(RULES_PATH);
        const rule = { name: RULE_NAME, event: `custom.${EVENT_NAME}`, function: "tally", perPlayerPerMinute: 60, description: "stress harness: a burst of deliveries" };
        const put = await hosted.asAdmin("check.setup", "PUT", RULES_PATH, { json: { version: 1, rules: [rule] }, expect: [200] });
        if (!put.expected) return { pass: false, detail: `PUT ${RULES_PATH} answered ${put.status} ${put.code}` };
        // Events about nobody: each delivery is the scope's server calling `tally`, no grant.
        const sent = await Promise.all(
          Array.from({ length: RULE_EVENTS }, (_, n) =>
            hosted.asServer("check.rule_burst", "POST", "/api/server/events", { json: { name: EVENT_NAME, data: { n } }, expect: [202] }),
          ),
        );
        const ids = sent.filter((a) => a.status === 202 && isNonEmptyString(a.body?.id)).map((a) => a.body.id as string);
        const path = `${RULES_PATH}/${RULE_NAME}/runs`;
        const deadline = Date.now() + waitMs;
        let view: Answer;
        for (;;) {
          view = await hosted.asAdmin("check.rule_burst", "GET", path, { expect: [200] });
          const c = view.body?.counts;
          const settled = c ? c.delivered + c.failed + c.droppedCap + c.droppedFull : 0;
          if ((view.status === 200 && settled >= ids.length) || Date.now() >= deadline) break;
          await sleep(1_000);
        }
        const counts = view.body?.counts ?? {};
        const runs: { outcome: string }[] = Array.isArray(view.body?.runs) ? view.body.runs : [];
        const notOk = runs.filter((r) => r.outcome !== "ok").map((r) => r.outcome);
        const entries = await hostedLogs(hosted, "tally", (es) => ids.every((id) => countsOf(es, "event ").has(id)), waitMs);
        const logged = countsOf(entries ?? [], "event ");
        const once = ids.filter((id) => logged.get(id) === 1).length;
        const strangers = [...logged.keys()].filter((id) => !ids.includes(id)).length;
        const intervals = (entries ?? []).flatMap((e) => {
          const start = lineNumber(e, "start ");
          const end = lineNumber(e, "end ");
          return start !== null && end !== null ? [{ start, end }] : [];
        });
        const most = maxOverlap(intervals);
        return {
          pass:
            ids.length === RULE_EVENTS &&
            counts.delivered === RULE_EVENTS &&
            counts.failed === 0 &&
            counts.droppedCap === 0 &&
            counts.droppedFull === 0 &&
            runs.length === RULE_EVENTS &&
            notOk.length === 0 &&
            once === RULE_EVENTS &&
            strangers === 0 &&
            intervals.length === RULE_EVENTS &&
            most <= HOSTED_PLACES,
          detail:
            `${ids.length}/${RULE_EVENTS} events accepted; delivered ${counts.delivered}, failed ${counts.failed}, dropped ${counts.droppedCap}+${counts.droppedFull}; ` +
            `${runs.length} runs${notOk.length ? ` (not ok: ${notOk.join(", ")})` : ", all ok"}; ${once}/${ids.length} logged exactly once` +
            `${strangers ? `, ${strangers} unknown` : ""}; at most ${most} at once`,
        };
      },
    });
  }

  if (endpoint) {
    checks.push({
      name: FUNCTION_CHECK.grant,
      run: async () => {
        const n = crowd(endpoint, 10, 6);
        const ps = await players(endpoint, n, "check.setup");
        const nonces = ps.map(() => randomBytes(6).toString("hex"));
        // Each call names the next player as the one its function also tries to write for.
        const answers = await Promise.all(
          ps.map((p, i) =>
            endpoint.asPlayer("check.function_grant", p, "POST", "/api/functions/mark", { json: { args: { nonce: nonces[i], victim: ps[(i + 1) % n].playerId } } }),
          ),
        );
        const t = tally(answers);
        const refusedOther = answers.filter(
          (a) => a.status === 200 && a.body?.result?.own === 200 && a.body?.result?.other === 403 && a.body?.result?.otherCode === "function_grant_other_player",
        ).length;
        let own = 0;
        let untouched = 0;
        for (const [i, p] of ps.entries()) {
          const [mark, stolen] = await Promise.all([
            endpoint.asPlayer("check.function_grant", p, "GET", "/api/player/data/fnmark"),
            endpoint.asPlayer("check.function_grant", p, "GET", "/api/player/data/fnstolen"),
          ]);
          if (mark.status === 200 && mark.body?.value?.nonce === nonces[i]) own++;
          if (stolen.status === 404 && stolen.code === "not_found") untouched++;
        }
        return {
          pass: t.ok === n && refusedOther === n && own === n && untouched === n,
          detail: `${describe(t)}; another player's path refused function_grant_other_player in ${refusedOther}/${n}; ${own}/${n} hold their own write, ${untouched}/${n} nothing written by another's function`,
        };
      },
    });
    checks.push({
      name: FUNCTION_CHECK.versioned,
      run: async () => {
        const [p] = await players(endpoint, 1, "check.setup");
        const answers = await Promise.all(
          Array.from({ length: ADD_CALLS }, () => endpoint.asPlayer("check.function_versioned", p, "POST", "/api/functions/addOne", { json: {}, timeoutMs: 60_000 })),
        );
        const t = tally(answers);
        const values = answers.filter((a) => a.status === 200).map((a) => a.body?.result?.value as number).sort((a, b) => a - b);
        // Each call committed its own step: the values its writes made are 1 to 8, each once.
        const steps = values.length === ADD_CALLS && values.every((v, i) => v === i + 1);
        const attempts = answers.reduce((s, a) => s + (Number(a.body?.result?.attempts) || 0), 0);
        const read = await endpoint.asPlayer("check.function_versioned", p, "GET", "/api/player/data/fncounter");
        return {
          pass: t.ok === ADD_CALLS && steps && read.status === 200 && read.body?.value === ADD_CALLS && read.body?.version === ADD_CALLS,
          detail: `${describe(t)}; values written ${values.join(",")} in ${attempts} attempts; read ${read.status}, ${read.body?.value} v${read.body?.version}`,
        };
      },
    });
  }
  return checks;
}

async function freshFunctions(world: World): Promise<void> {
  // As configure(): a scope that already holds functions is not the run's own, so nothing is written there.
  const seen = await world.asAdmin("setup", "GET", FUNCTIONS_PATH, { expect: [200] });
  if (!seen.expected || seen.body?.registry != null) {
    throw new Error(`setup: ${FUNCTIONS_PATH} in scope ${world.scope} is not a fresh scope (answered ${seen.status}): writing nothing`);
  }
}

/** The harness's endpoint as the scope's registry: a signing key of the scope's own, trusted by the endpoint. */
export async function setUpEndpointFunctions(world: World, endpoint: FunctionEndpoint): Promise<void> {
  await freshFunctions(world);
  const key = await world.asAdmin("setup", "POST", "/api/admin/functions/signing-keys", { expect: [201] });
  if (!key.expected || !isNonEmptyString(key.body?.id) || !isNonEmptyString(key.body?.secret)) {
    throw new Error(`setup: POST /api/admin/functions/signing-keys answered ${key.status} ${key.code}`);
  }
  world.configured.add(`/api/admin/functions/signing-keys/${key.body.id}`);
  endpoint.trust(key.body.id, key.body.secret);
  world.configured.add(FUNCTIONS_PATH);
  const saved = await world.asAdmin("setup", "PUT", FUNCTIONS_PATH, {
    json: { version: 1, endpoint: { url: endpoint.url, signingKeyId: key.body.id }, functions: ENDPOINT_FUNCTIONS },
    expect: [200],
  });
  if (!saved.expected) throw new Error(`setup: PUT ${FUNCTIONS_PATH} answered ${saved.status} ${saved.code}`);
}

/** Hosting turned on with the admin key, then `HOSTED_SOURCE` deployed with the hosting key: built, pinged, live. */
export async function setUpHostedFunctions(world: World): Promise<void> {
  await freshFunctions(world);
  world.configured.add(HOSTING_PATH);
  const on = await world.asAdmin("setup", "PUT", HOSTING_PATH, { json: { deployFrom: "editor" }, expect: [200] });
  if (!on.expected) throw new Error(`setup: PUT ${HOSTING_PATH} answered ${on.status} ${on.code}`);
  world.configured.add(FUNCTIONS_PATH);
  // The first build of a machine compiles for a while.
  const deployed = await world.asHosting("setup", "POST", "/api/hosting/deploy", {
    json: { files: [{ path: "StressFunctions.cs", text: HOSTED_SOURCE }], replaces: null },
    expect: [200],
    timeoutMs: 300_000,
  });
  if (!deployed.expected) {
    const problems = Array.isArray(deployed.body?.problems) ? `: ${JSON.stringify(deployed.body.problems.slice(0, 3))}` : "";
    throw new Error(`setup: the hosted deploy answered ${deployed.status} ${deployed.code}${problems}`);
  }
}

export interface FunctionEndpoint {
  /** What the scope's registry names: `http://127.0.0.1:<port>/purr`. */
  url: string;
  /** Takes calls signed with this key (one per scope). */
  trust(id: string, secret: string): void;
  close(): Promise<void>;
}

/** A call as the backend signs it (README, "Cloud code"). */
interface Call {
  function: string;
  callId: string;
  scope: string;
  playerId: string | null;
  args: any;
  grant: string | null;
}

const MAX_CALL_BYTES = 1024 * 1024;
const ADD_ONE_ATTEMPTS = 40;

/**
 * A studio's endpoint, served by the harness on 127.0.0.1 (never another address: nothing but this machine may call it,
 * and a loopback listener asks no firewall). It answers only calls signed with a key it was given, and writes only
 * through the call's grant, as a studio's code must.
 */
export async function startFunctionEndpoint(target: Pick<Target, "url" | "clientIpHeader">): Promise<FunctionEndpoint> {
  const secrets: Record<string, string> = {};
  const client = new Client(target.url, new Metrics());
  const asGrant = (call: Call, method: string, path: string, json?: unknown) =>
    client.call(`endpoint.${call.function}`, method, path, {
      json,
      headers: {
        authorization: `Bearer ${call.grant}`,
        "x-purr-scope": call.scope,
        ...(target.clientIpHeader ? { [target.clientIpHeader]: ENDPOINT_ADDRESS } : {}),
      },
    });
  const dataPath = (playerId: string, key: string) => `/api/server/players/${playerId}/data/${key}`;

  async function run(call: Call): Promise<object> {
    if (call.function === "_ping") return { pong: call.callId };
    if (call.function === "match") return { result: { rating: 1000 + randomInt(0, 500) } };
    if (!call.grant || !call.playerId) return { error: "no_grant" };
    const playerId = call.playerId;
    if (call.function === "progress") {
      const saved = await asGrant(call, "PUT", dataPath(playerId, "fnprogress"), { value: { level: Number(call.args?.level) || 0, callId: call.callId } });
      return saved.status === 200 ? { result: { saved: true } } : { error: `write_${saved.status}` };
    }
    if (call.function === "mark") {
      const own = await asGrant(call, "PUT", dataPath(playerId, "fnmark"), { value: { nonce: String(call.args?.nonce), callId: call.callId } });
      // The grant names the calling player: a write for anyone else must be refused.
      const victim = String(call.args?.victim ?? "");
      const other = await asGrant(call, "PUT", dataPath(victim, "fnstolen"), { value: { nonce: String(call.args?.nonce) } });
      return { result: { own: own.status, other: other.status, otherCode: other.code } };
    }
    if (call.function === "addOne") {
      for (let attempt = 1; attempt <= ADD_ONE_ATTEMPTS; attempt++) {
        const read = await asGrant(call, "GET", dataPath(playerId, "fncounter"));
        if (read.status !== 200 && !(read.status === 404 && read.code === "not_found")) return { error: `read_${read.status}` };
        const value = read.status === 200 ? Number(read.body?.value) : 0;
        const version = read.status === 200 ? Number(read.body?.version) : 0;
        const write = await asGrant(call, "PUT", dataPath(playerId, "fncounter"), { value: value + 1, ifVersion: version });
        if (write.status === 200) return { result: { value: value + 1, attempts: attempt } };
        if (!(write.status === 409 && write.code === "version_conflict")) return { error: `write_${write.status}` };
        // Lost the race: read again after a moment, so the racers do not collide in lockstep.
        await sleep(randomInt(5, 40));
      }
      return { error: "too_many_conflicts" };
    }
    return { error: "unknown_function" };
  }

  const answer = (res: ServerResponse, status: number, body: object) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_CALL_BYTES) req.destroy();
      else chunks.push(chunk);
    });
    req.on("end", () => {
      void (async () => {
        if (req.method !== "POST" || req.url !== "/purr") return answer(res, 404, { error: "not_found" });
        const body = Buffer.concat(chunks).toString("utf8");
        const header = req.headers["purrnet-signature"];
        if (!verifySignature(typeof header === "string" ? header : null, body, secrets, Math.floor(Date.now() / 1000))) {
          return answer(res, 401, { error: "bad_signature" });
        }
        let call: Call;
        try {
          call = JSON.parse(body);
        } catch {
          return answer(res, 400, { error: "bad_body" });
        }
        try {
          answer(res, 200, await run(call));
        } catch {
          answer(res, 500, { error: "endpoint_failed" });
        }
      })();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/purr`,
    trust(id, secret) {
      secrets[id] = secret;
    },
    async close() {
      client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

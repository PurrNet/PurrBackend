import type { FunctionAllowance, FunctionAllowanceVerdict, FunctionMonth, HostedComputeMonth, ProjectStanding } from "../ports.ts";

// The month's cloud code allowance, asked of the website, which owns plans and the counts (`project_usage_daily`,
// service `functions`). The website's side of the contract:
//
//   POST {websiteUrl}/api/internal/backend/functions-allowance
//   Authorization: Bearer <shared secret>
//   { "projectId": "<uuid>" }
//
//   200 { month, resetsAt, plan, project: { used, allowed }, account: { used, allowed, projects } | null,
//         allowed: boolean, refusedBy: "project" | "account" | null, hostedCompute?: { usedMs, allowedMs } }
//
// `deleted: true` says the project is deleted (the 30 days before its purge) or gone: then no call of it runs, its
// schedules' and rules' included (403 `project_deleted`). A website of before it leaves it out, as it does for a live one.
//
// `backendServes: false` says the website's gate does not let the backend serve the project (never enabled, or
// switched off): none of its code runs and no grant of it acts (403 `backend_not_enabled`), kept through an
// outage like a deletion, and lifted only by `backendServes: true`. Left out (a website of before it): the month is
// read and marked `unverified`, which is no word on the gate: a call grant does not act on it.
//
// `backendLapsed: true` says the project's `backend` service lapsed (paused, canceled or expired): the project is
// read-only, and its code writes, so no call of it runs (403 `backend_service_lapsed`) until the studio renews it.
//
// `hostedCompute` is the project's PurrNet-hosted compute this month and its ceiling (milliseconds of hosted attempts,
// at 256 MB). A website of before it leaves it out: then no ceiling is known, and hosted calls are held to the
// per-process fallback (`unverified` in effect), never allowed without one. With it the website may answer
// `accountHostedCompute: { usedMs, allowedMs } | null` (the account's projects on the plan together, and their shared
// ceiling; `hostedCompute.allowedMs` is then at most what the account has left) and `hostingSuspended: true` (a site
// admin suspended hosting for the project or its account; `allowedMs` is 0 then). Either malformed: no answer.
//
// Kept 30 s per project (the website keeps it 30 s too, and the counts arrive every 15 s: a project may run a little
// past its allowance, never far). A website that cannot answer, or answers something else, leaves the last answer in
// place, or allows when there is none (`unverified`): this is billing, and an outage of ours must not stop a studio's
// game. A schedule's or rule's run, which no `resolve` checked for a lapse or deletion, does not run on `unverified`
// (app.ts, `function_allowance_unavailable`). Bounded:
// past MAX_PROJECTS the oldest answers go.
//
// The same answer read for a GitHub deploy (`standing`: deleted, lapsed, hosting suspended) is the one exception: a deploy
// holds no key the website resolves, so this answer is its only gate. Asked fresh, never kept, and no answer is null:
// the deploy is refused (503), never let through.

const TTL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5_000;
const MAX_PROJECTS = 10_000;
const WARN_EVERY_MS = 60_000;

export interface WebsiteFunctionAllowanceOptions {
  websiteUrl: string;
  sharedSecret: string;
  fetch?: typeof fetch;
  now?: () => number;
  warn?: (message: string) => void;
}

type Answer = { verdict: FunctionAllowanceVerdict; until: number };

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPair(value: unknown): value is { used: number; allowed: number } {
  return typeof value === "object" && value !== null && isCount((value as { used?: unknown }).used) && isCount((value as { allowed?: unknown }).allowed);
}

/** The website's answer as the month in full, or null when it is not one. */
export function readMonth(body: unknown): FunctionMonth | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  const p = b.project as Record<string, unknown> | undefined;
  if (typeof b.month !== "string" || !/^\d{4}-\d{2}$/.test(b.month)) return null;
  if (typeof b.resetsAt !== "string" || Number.isNaN(Date.parse(b.resetsAt)) || typeof b.plan !== "string" || typeof b.allowed !== "boolean") return null;
  if (!p || !isCount(p.used) || !isCount(p.allowed) || !isCount(p.included) || !isCount(p.extra)) return null;
  if (b.refusedBy !== null && b.refusedBy !== "project" && b.refusedBy !== "account") return null;
  let account: FunctionMonth["account"] = null;
  if (b.account !== null) {
    const a = b.account as Record<string, unknown> | undefined;
    if (!a || !isCount(a.used) || !isCount(a.allowed) || !isCount(a.projects)) return null;
    account = { used: a.used, allowed: a.allowed, projects: a.projects };
  }
  return {
    month: b.month,
    resetsAt: b.resetsAt,
    plan: b.plan,
    project: { used: p.used, allowed: p.allowed, included: p.included, extra: p.extra },
    account,
    allowed: b.allowed,
    refusedBy: b.refusedBy as FunctionMonth["refusedBy"],
  };
}

/**
 * The answer's `hostedCompute` (`{ usedMs, allowedMs }`): the compute as the verdict carries it, `undefined` when the
 * field is absent (a website of before the ceiling), null when it is there and malformed (the answer is not one).
 */
function readCompute(value: unknown, resetsAt: string, account: unknown, suspended: unknown): HostedComputeMonth | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) return null;
  const c = value as Record<string, unknown>;
  if (!isCount(c.usedMs) || !isCount(c.allowedMs)) return null;
  const compute: HostedComputeMonth = { used: c.usedMs, limit: c.allowedMs, resetsAt };
  // The account's ceiling across its projects: absent or null when the plan has none (or a website of before it).
  if (account !== undefined && account !== null) {
    if (typeof account !== "object") return null;
    const a = account as Record<string, unknown>;
    if (!isCount(a.usedMs) || !isCount(a.allowedMs)) return null;
    compute.account = { used: a.usedMs, limit: a.allowedMs };
  }
  // A suspension: only `true`; left out when there is none.
  if (suspended === true) compute.suspended = true;
  else if (suspended !== undefined) return null;
  return compute;
}

/** The website's answer as a verdict, or null when it is not one. */
export function readAllowance(body: unknown): FunctionAllowanceVerdict | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  // A deleted project, whatever its month says. The website leaves the field out for a live one: anything else is no answer.
  if (b.deleted === true) return { allowed: false, deleted: true };
  if (b.deleted !== undefined) return null;
  // Off the website's gate: access, not billing, so whatever the
  // month and a lapse say. Anything but a boolean is no answer.
  if (b.backendServes === false) return { allowed: false, notServed: true };
  if (b.backendServes !== undefined && b.backendServes !== true) return null;
  // A lapsed backend service (read-only), whatever its month says. Left out for a live one: anything else is no answer.
  if (b.backendLapsed === true) return { allowed: false, lapsed: true };
  if (b.backendLapsed !== undefined) return null;
  if (b.allowed === true) {
    // No `backendServes` (a website of before it): the month is read, but nothing is known of the gate, so the verdict
    // is `unverified` (a worker's run waits, as when the website does not answer), never "served".
    const gate = b.backendServes === true ? {} : { unverified: true as const };
    if (b.hostedCompute === undefined) return { allowed: true, ...gate };
    if (typeof b.resetsAt !== "string" || Number.isNaN(Date.parse(b.resetsAt))) return null;
    const compute = readCompute(b.hostedCompute, b.resetsAt, b.accountHostedCompute, b.hostingSuspended);
    return compute ? { allowed: true, ...gate, compute } : null;
  }
  if (b.allowed !== false || typeof b.resetsAt !== "string" || Number.isNaN(Date.parse(b.resetsAt))) return null;
  const pair = b.refusedBy === "account" ? b.account : b.refusedBy === "project" ? b.project : null;
  if (!isPair(pair)) return null;
  const refused = { allowed: false as const, scope: b.refusedBy as "project" | "account", used: pair.used, limit: pair.allowed, resetsAt: b.resetsAt };
  // Billing read; without `backendServes` nothing is known of the gate (a grant waits on it).
  return b.backendServes === true ? refused : { ...refused, unverified: true };
}

/**
 * The answer's word on the project (deleted, lapsed, hosting suspended), for a GitHub deploy, or null when it is not an
 * answer. Read as strictly as the verdict: each field `true` or left out, and the rest must be a verdict too. A
 * suspension counts whatever the month says (the verdict drops it from a month that refused).
 */
export function readStanding(body: unknown): ProjectStanding | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (b.deleted === true) return { deleted: true, lapsed: false, suspended: false, serves: false };
  if (readAllowance(body) === null) return null;
  if (b.hostingSuspended !== undefined && b.hostingSuspended !== true) return null;
  // Always sent for a live project by a current website: a website that
  // leaves it out cannot say whether the backend may serve the project, so that is no answer, never "serves".
  if (typeof b.backendServes !== "boolean") return null;
  return { deleted: false, lapsed: b.backendLapsed === true, suspended: b.hostingSuspended === true, serves: b.backendServes };
}

export function createWebsiteFunctionAllowance(options: WebsiteFunctionAllowanceOptions): FunctionAllowance {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const endpoint = new URL("/api/internal/backend/functions-allowance", options.websiteUrl).toString();
  const answers = new Map<string, Answer>();
  let lastWarning = -Infinity;

  function warnOften(message: string): void {
    const at = now();
    if (at - lastWarning < WARN_EVERY_MS) return;
    lastWarning = at;
    warn(`[backend] functions allowance: ${message}`);
  }

  /** The website's answer, read by `read`; null on any failure (warned, rate limited). */
  async function askAs<T>(projectId: string, read: (body: unknown) => T | null): Promise<T | null> {
    try {
      const response = await doFetch(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${options.sharedSecret}`, "content-type": "application/json" },
        body: JSON.stringify({ projectId }),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        warnOften(`the website answered HTTP ${response.status}; the last answer stands (or calls are allowed)`);
        return null;
      }
      const answer = read(await response.json().catch(() => null));
      if (answer === null) warnOften("the website's answer is not an allowance; the last answer stands (or calls are allowed)");
      return answer;
    } catch (err) {
      warnOften(`the website could not be reached (${err instanceof Error ? err.name : "error"}); the last answer stands (or calls are allowed)`);
      return null;
    }
  }

  const ask = (projectId: string) => askAs(projectId, readAllowance);

  /**
   * The verdict while the website does not answer: the last one kept, with only its explicit restrictions as they were
   * (deleted, lapsed, not served). A month, allowed or refused, is billing, and says nothing of the gate now, so it is
   * `unverified` (a kept refusal without it would let a grant act through an outage although the website might have
   * taken the project off the gate meanwhile).
   */
  function unanswered(kept: FunctionAllowanceVerdict): FunctionAllowanceVerdict {
    if (kept.allowed) return { allowed: true, unverified: true, ...(kept.compute ? { compute: kept.compute } : {}) };
    if ("scope" in kept) return { ...kept, unverified: true };
    return kept;
  }

  return {
    async check(projectId) {
      const at = now();
      const held = answers.get(projectId);
      if (held && held.until > at) return held.verdict;
      // A lookup that failed is kept as long as an answer: an outage must not cost every call a timeout. An allowed
      // verdict the website did not give now says so (`unverified`): hosted calls are held to the fallback then.
      const answered = await ask(projectId);
      // The last compute known is kept too: a project past its ceiling stays stopped through an outage, until the month
      // it was counted in turns (`invokeFunction` reads `resetsAt`).
      const kept = held?.verdict ?? { allowed: true };
      // A known "not served" stands until the website says it serves the project: an answer without `backendServes`
      // (`unverified`: a website of before it, or a rollback to one) is no word on the gate.
      const keepsDenial = !kept.allowed && "notServed" in kept && answered !== null && "unverified" in answered && answered.unverified === true;
      const verdict: FunctionAllowanceVerdict = keepsDenial ? kept : (answered ?? unanswered(kept));
      answers.delete(projectId);
      answers.set(projectId, { verdict, until: at + TTL_MS });
      while (answers.size > MAX_PROJECTS) answers.delete(answers.keys().next().value as string);
      return verdict;
    },
    // Fresh every time: an admin reading usage wants the website's latest count, and the Admin API is rate limited.
    month: (projectId) => askAs(projectId, readMonth),
    // Fresh every time too, and never "live" without the website's answer: a deploy that cannot be checked is refused.
    standing: (projectId) => askAs(projectId, readStanding),
  };
}

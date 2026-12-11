import assert from "node:assert/strict";
import { test } from "node:test";
import { createWebsiteFunctionAllowance } from "../src/website/function-allowance.ts";

// The month's cloud code allowance asked of the website (src/website/function-allowance.ts): its answer read
// strictly, kept 30 s per project, and a website that cannot answer never stops a game (the last answer, or allowed).

const SECRET = "s".repeat(40);
// `backendServes`: the website's gate (open and enabled, or lapsed). Sent for every live project by the website of
// 2026-12-10 on; an answer without it is read as the month only (`unverified`, see the not-served test).
const OK = { month: "2026-11", resetsAt: "2026-12-01T00:00:00.000Z", plan: "free", project: { used: 10, allowed: 1_000_000 }, account: null, allowed: true, refusedBy: null, backendServes: true };
const { backendServes: _served, ...BEFORE_SERVES } = OK;
const SPENT = { ...OK, project: { used: 1_000_000, allowed: 1_000_000 }, allowed: false, refusedBy: "project" };
const POOLED = { ...OK, account: { used: 2_000_000, allowed: 2_000_000, projects: 3 }, allowed: false, refusedBy: "account" };

function fakeWebsite(answers: (() => Response | Promise<Response>)[]) {
  const calls: { url: string; auth: string | null; body: unknown }[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
    const next = answers.shift();
    if (!next) throw new Error("no answer");
    return next();
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

function client(website: ReturnType<typeof fakeWebsite>, clock = { now: 0 }, warnings: string[] = []) {
  return createWebsiteFunctionAllowance({
    websiteUrl: "https://purrnet.test",
    sharedSecret: SECRET,
    fetch: website.fetch,
    now: () => clock.now,
    warn: (m) => warnings.push(m),
  });
}

test("it asks the website with the shared secret and only the project id, and reads which allowance refused", async () => {
  const website = fakeWebsite([() => Response.json(SPENT), () => Response.json(POOLED), () => Response.json(OK)]);
  const allowance = client(website);
  assert.deepEqual(await allowance.check("p1"), { allowed: false, scope: "project", used: 1_000_000, limit: 1_000_000, resetsAt: "2026-12-01T00:00:00.000Z" });
  assert.deepEqual(website.calls[0], { url: "https://purrnet.test/api/internal/backend/functions-allowance", auth: `Bearer ${SECRET}`, body: { projectId: "p1" } });
  assert.deepEqual(await allowance.check("p2"), { allowed: false, scope: "account", used: 2_000_000, limit: 2_000_000, resetsAt: "2026-12-01T00:00:00.000Z" });
  assert.deepEqual(await allowance.check("p3"), { allowed: true });
});

test("the month in full, for the Admin API: read strictly, asked fresh, and null when the website cannot answer", async () => {
  const website = fakeWebsite([
    () => Response.json({ ...OK, project: { used: 10, allowed: 1_000_000, included: 1_000_000, extra: 0 } }),
    () => new Response("down", { status: 503 }),
    () => Response.json({ ...OK, project: { used: -1, allowed: 5 } }),
  ]);
  const allowance = client(website);
  assert.deepEqual(await allowance.month("p1"), {
    month: "2026-11",
    resetsAt: "2026-12-01T00:00:00.000Z",
    plan: "free",
    project: { used: 10, allowed: 1_000_000, included: 1_000_000, extra: 0 },
    account: null,
    allowed: true,
    refusedBy: null,
  });
  assert.equal(await allowance.month("p1"), null, "a failure is not an answer");
  assert.equal(await allowance.month("p1"), null, "nor is a malformed one");
  assert.equal(website.calls.length, 3, "never from the cache: the Admin API reads it fresh");
});

test("an answer is kept 30 seconds per project, then asked again", async () => {
  const website = fakeWebsite([() => Response.json(OK), () => Response.json(SPENT)]);
  const clock = { now: 1_000 };
  const allowance = client(website, clock);
  assert.equal((await allowance.check("p1")).allowed, true);
  clock.now += 29_999;
  assert.equal((await allowance.check("p1")).allowed, true);
  assert.equal(website.calls.length, 1);
  clock.now += 2;
  assert.equal((await allowance.check("p1")).allowed, false);
  assert.equal(website.calls.length, 2);
});

test("a website that cannot answer keeps the last answer, or allows with a warning: an outage of ours never stops a game", async () => {
  const warnings: string[] = [];
  const clock = { now: 0 };
  const website = fakeWebsite([
    () => Response.json(SPENT),
    () => new Response("down", { status: 503 }),
    () => Response.json({ allowed: "yes" }),
    () => {
      throw new Error("unreachable");
    },
  ]);
  const allowance = client(website, clock, warnings);
  assert.equal((await allowance.check("p1")).allowed, false);
  clock.now += 31_000;
  assert.equal((await allowance.check("p1")).allowed, false, "the last answer stands while the website is down");
  clock.now += 31_000;
  assert.equal((await allowance.check("p1")).allowed, false, "a malformed answer is not one");
  assert.deepEqual(await allowance.check("never-seen"), { allowed: true, unverified: true }, "nothing known: allowed, unverified");
  assert.ok(warnings.length >= 1 && warnings.every((w) => !w.includes(SECRET)));
});

test("the month's hosted compute is read with the verdict; an answer without it (an older website) says nothing about it", async () => {
  const compute = { usedMs: 5_000, allowedMs: 720_000_000 };
  const website = fakeWebsite([
    () => Response.json({ ...OK, hostedCompute: compute }),
    () => Response.json(OK),
    () => Response.json({ ...OK, hostedCompute: { usedMs: -1, allowedMs: 5 } }),
    () => Response.json({ ...OK, hostedCompute: { usedMs: 1.5, allowedMs: 5 } }),
  ]);
  const allowance = client(website);
  assert.deepEqual(await allowance.check("p1"), { allowed: true, compute: { used: 5_000, limit: 720_000_000, resetsAt: OK.resetsAt } });
  assert.deepEqual(await allowance.check("p2"), { allowed: true }, "no field: no compute known, never an unlimited one");
  assert.deepEqual(await allowance.check("p3"), { allowed: true, unverified: true }, "a malformed compute is not an answer");
  assert.deepEqual(await allowance.check("p4"), { allowed: true, unverified: true }, "nor a fraction of a millisecond");
});

// The website may answer the account's compute ceiling across its projects (`accountHostedCompute`,
// branch abuse/account-hosted-compute-ceiling) and a suspension (`hostingSuspended: true`, with allowedMs 0).
test("the account's hosted compute and a suspension are read with the compute; malformed ones are no answer", async () => {
  const compute = { usedMs: 5_000, allowedMs: 6_000 };
  const website = fakeWebsite([
    () => Response.json({ ...OK, hostedCompute: compute, accountHostedCompute: { usedMs: 72_000_000, allowedMs: 72_000_000 } }),
    () => Response.json({ ...OK, hostedCompute: compute, accountHostedCompute: null }),
    () => Response.json({ ...OK, hostedCompute: { usedMs: 5_000, allowedMs: 0 }, hostingSuspended: true }),
    () => Response.json({ ...OK, hostedCompute: compute, accountHostedCompute: { usedMs: "x", allowedMs: 1 } }),
    () => Response.json({ ...OK, hostedCompute: compute, hostingSuspended: "yes" }),
  ]);
  const allowance = client(website);
  assert.deepEqual(await allowance.check("p1"), {
    allowed: true,
    compute: { used: 5_000, limit: 6_000, resetsAt: OK.resetsAt, account: { used: 72_000_000, limit: 72_000_000 } },
  });
  assert.deepEqual(await allowance.check("p2"), { allowed: true, compute: { used: 5_000, limit: 6_000, resetsAt: OK.resetsAt } }, "null: no account ceiling");
  assert.deepEqual(await allowance.check("p3"), { allowed: true, compute: { used: 5_000, limit: 0, resetsAt: OK.resetsAt, suspended: true } });
  assert.deepEqual(await allowance.check("p4"), { allowed: true, unverified: true }, "a malformed account compute is not an answer");
  assert.deepEqual(await allowance.check("p5"), { allowed: true, unverified: true }, "nor a suspension that is not true");
});

test("through an outage the last known compute is kept with the verdict, so a project past its ceiling stays stopped", async () => {
  const clock = { now: 0 };
  const spent = { usedMs: 720_000_000, allowedMs: 720_000_000 };
  const website = fakeWebsite([() => Response.json({ ...OK, hostedCompute: spent }), () => new Response("down", { status: 503 })]);
  const allowance = client(website, clock);
  await allowance.check("p1");
  clock.now += 31_000;
  assert.deepEqual(await allowance.check("p1"), {
    allowed: true,
    unverified: true,
    compute: { used: 720_000_000, limit: 720_000_000, resetsAt: OK.resetsAt },
  });
});

test("a deleted project's answer is read as deleted, whatever its month says, and stays so through an outage", async () => {
  const clock = { now: 0 };
  const website = fakeWebsite([
    () => Response.json({ ...OK, deleted: true }),
    () => new Response("down", { status: 503 }),
    () => Response.json({ ...SPENT, deleted: true }),
    () => Response.json({ ...OK, deleted: "yes" }),
    () => Response.json({ ...OK, deleted: false }),
  ]);
  const allowance = client(website, clock);
  assert.deepEqual(await allowance.check("p1"), { allowed: false, deleted: true });
  clock.now += 31_000;
  assert.deepEqual(await allowance.check("p1"), { allowed: false, deleted: true }, "kept through an outage: its code never runs again by one");
  assert.deepEqual(await allowance.check("p2"), { allowed: false, deleted: true });
  assert.deepEqual(await allowance.check("p3"), { allowed: true, unverified: true }, "a field that is not true is no answer");
  assert.deepEqual(await allowance.check("p4"), { allowed: true, unverified: true }, "false is not the website's word either: it leaves the field out");
});

test("a lapsed backend service's answer is read as lapsed, whatever its month says, stays so through an outage, and deleted wins", async () => {
  const clock = { now: 0 };
  const website = fakeWebsite([
    () => Response.json({ ...OK, backendLapsed: true }),
    () => new Response("down", { status: 503 }),
    () => Response.json({ ...SPENT, backendLapsed: true }),
    () => Response.json({ ...OK, backendLapsed: "yes" }),
    () => Response.json({ ...OK, backendLapsed: false }),
    () => Response.json({ ...OK, deleted: true, backendLapsed: true }),
  ]);
  const allowance = client(website, clock);
  assert.deepEqual(await allowance.check("p1"), { allowed: false, lapsed: true });
  clock.now += 31_000;
  assert.deepEqual(await allowance.check("p1"), { allowed: false, lapsed: true }, "kept through an outage: an outage never runs a lapsed project's code");
  assert.deepEqual(await allowance.check("p2"), { allowed: false, lapsed: true });
  assert.deepEqual(await allowance.check("p3"), { allowed: true, unverified: true }, "a field that is not true is no answer");
  assert.deepEqual(await allowance.check("p4"), { allowed: true, unverified: true }, "false is not the website's word either: it leaves the field out");
  assert.deepEqual(await allowance.check("p5"), { allowed: false, deleted: true }, "a deleted project is deleted first");
});

test("an allowed verdict the website did not give now says so: unverified, so hosted calls can be held to the fallback", async () => {
  const clock = { now: 0 };
  const website = fakeWebsite([
    () => Response.json(OK),
    () => new Response("down", { status: 503 }),
    () => Response.json(OK),
  ]);
  const allowance = client(website, clock);
  assert.deepEqual(await allowance.check("p1"), { allowed: true }, "the website's own answer");
  clock.now += 31_000;
  assert.deepEqual(await allowance.check("p1"), { allowed: true, unverified: true }, "the last answer, kept through an outage");
  clock.now += 1_000;
  assert.deepEqual(await allowance.check("p1"), { allowed: true, unverified: true }, "kept as long as an answer");
  clock.now += 31_000;
  assert.deepEqual(await allowance.check("p1"), { allowed: true }, "answered again");
});

// A refused month kept through an outage is billing only; the gate's
// positive word is the website's now or nothing, so it is `unverified` like a kept allowed month. Explicit restrictions
// (deleted, lapsed, not served) are kept as they are.
test("a refused month the website did not give now says so too: unverified; deleted, lapsed and not served are kept", async () => {
  const clock = { now: 0 };
  const website = fakeWebsite([
    () => Response.json(SPENT),
    () => new Response("down", { status: 503 }),
    () => Response.json({ ...OK, deleted: true }),
    () => Response.json({ ...OK, backendLapsed: true }),
    () => Response.json({ ...OK, backendServes: false }),
  ]);
  const allowance = client(website, clock);
  const spent = { allowed: false, scope: "project", used: 1_000_000, limit: 1_000_000, resetsAt: "2026-12-01T00:00:00.000Z" };
  assert.deepEqual(await allowance.check("p1"), spent, "the website's own answer");
  clock.now += 31_000;
  assert.deepEqual(await allowance.check("p1"), { ...spent, unverified: true }, "kept through an outage, but no word on the gate");
  clock.now += 1_000;
  assert.deepEqual(await allowance.check("p1"), { ...spent, unverified: true }, "kept as long as an answer");
  for (const [project, verdict] of [
    ["p2", { allowed: false, deleted: true }],
    ["p3", { allowed: false, lapsed: true }],
    ["p4", { allowed: false, notServed: true }],
  ] as const) {
    assert.deepEqual(await allowance.check(project), verdict);
  }
  clock.now += 31_000;
  for (const [project, verdict] of [
    ["p2", { allowed: false, deleted: true }],
    ["p3", { allowed: false, lapsed: true }],
    ["p4", { allowed: false, notServed: true }],
  ] as const) {
    assert.deepEqual(await allowance.check(project), verdict, `${project}: kept as it was through an outage`);
  }
});

// A GitHub deploy holds no key the website resolves, so the website's word on the project is asked apart from the
// month (`standing`): fresh every time, read strictly, null when there is no answer (the deploy is then refused).
test("a project's standing for a deploy is asked fresh and read strictly: deleted, lapsed, suspended, or no answer", async () => {
  const compute = { usedMs: 5_000, allowedMs: 0 };
  // `backendServes`: whether the website's gate lets the backend serve the project (open and enabled, or lapsed).
  const SERVED = { ...OK, backendServes: true };
  const website = fakeWebsite([
    () => Response.json(SERVED),
    () => Response.json({ ...OK, deleted: true }),
    () => Response.json({ ...SERVED, backendLapsed: true }),
    () => Response.json({ ...SPENT, backendServes: true, hostedCompute: compute, hostingSuspended: true }),
    () => Response.json({ ...OK, backendServes: false }),
    () => Response.json(SERVED),
    () => new Response("down", { status: 503 }),
    () => Response.json({ ...SERVED, backendLapsed: "yes" }),
    () => Response.json({ ...SERVED, deleted: false }),
    () => Response.json({ ...SERVED, hostedCompute: compute, hostingSuspended: "yes" }),
    () => Response.json({ allowed: "yes" }),
    () => Response.json(BEFORE_SERVES),
    () => Response.json({ ...OK, backendServes: "yes" }),
    () => {
      throw new Error("unreachable");
    },
  ]);
  const allowance = client(website);
  const live = { deleted: false, lapsed: false, suspended: false, serves: true };
  assert.deepEqual(await allowance.standing!("p1"), live);
  assert.deepEqual(website.calls[0], { url: "https://purrnet.test/api/internal/backend/functions-allowance", auth: `Bearer ${SECRET}`, body: { projectId: "p1" } });
  assert.deepEqual(await allowance.standing!("p1"), { ...live, deleted: true, serves: false });
  assert.deepEqual(await allowance.standing!("p1"), { ...live, lapsed: true });
  assert.deepEqual(await allowance.standing!("p1"), { ...live, suspended: true }, "a suspension counts whatever the month says");
  assert.deepEqual(await allowance.standing!("p1"), { ...live, serves: false }, "off the allowlist, never enabled or switched off");
  assert.deepEqual(await allowance.standing!("p1"), live);
  assert.equal(website.calls.length, 6, "never from the cache: a deploy reads it fresh");
  for (const why of [
    "a failure",
    "an unknown lapse value",
    "deleted false",
    "an unknown suspension value",
    "a malformed month",
    "no backendServes (a website of before it)",
    "an unknown backendServes value",
    "no website",
  ]) {
    assert.equal(await allowance.standing!("p1"), null, `${why} is no answer`);
  }
});

// The website's gate (`backendServes`) reaches the verdict too, apart from
// billing. A project taken off the gate is not served (its queued runs and running grants stop), kept through an
// outage like a deletion; an answer without the field (a website of before it) is the month only, `unverified`, so a
// worker run waits rather than run unasked.
// An explicit "not served" stands until the website positively says it serves the
// project. An answer that leaves `backendServes` out (a website of before it, or a rollback to one) is no word on the
// gate, so it never lifts the denial; a refused month without the field is no word on the gate either (`unverified`).
test("a known 'not served' is lifted only by an answer that says the backend serves the project", async () => {
  const clock = { now: 0 };
  const website = fakeWebsite([
    () => Response.json({ ...OK, backendServes: false }),
    () => Response.json(BEFORE_SERVES),
    () => Response.json({ ...OK, allowed: false, refusedBy: "project", project: { used: 10, allowed: 10 }, backendServes: undefined }),
    () => Response.json(OK),
  ]);
  const allowance = client(website, clock);
  assert.deepEqual(await allowance.check("p1"), { allowed: false, notServed: true });
  clock.now += 31_000;
  assert.deepEqual(await allowance.check("p1"), { allowed: false, notServed: true }, "an answer without the field keeps the denial");
  clock.now += 31_000;
  assert.deepEqual(await allowance.check("p1"), { allowed: false, notServed: true }, "a refused month without the field keeps it too");
  clock.now += 31_000;
  assert.deepEqual(await allowance.check("p1"), { allowed: true }, "the website saying it serves lifts it");
  // A refused month without the field, on a project with no denial known: billing read, the gate unknown.
  const other = client(fakeWebsite([() => Response.json({ ...SPENT, backendServes: undefined })]));
  assert.deepEqual(await other.check("p2"), { allowed: false, scope: "project", used: 1_000_000, limit: 1_000_000, resetsAt: "2026-12-01T00:00:00.000Z", unverified: true });
});

test("a project the backend does not serve is read as not served, apart from billing; no backendServes is unverified", async () => {
  const clock = { now: 0 };
  const website = fakeWebsite([
    () => Response.json({ ...OK, backendServes: false }),
    () => new Response("down", { status: 503 }),
    () => Response.json({ ...SPENT, backendServes: false }),
    () => Response.json(BEFORE_SERVES),
    () => Response.json({ ...OK, backendServes: "yes" }),
    () => Response.json({ ...OK, backendServes: false, deleted: true }),
    () => Response.json({ ...OK, backendServes: false, backendLapsed: true }),
  ]);
  const allowance = client(website, clock);
  assert.deepEqual(await allowance.check("p1"), { allowed: false, notServed: true });
  clock.now += 31_000;
  assert.deepEqual(await allowance.check("p1"), { allowed: false, notServed: true }, "kept through an outage");
  assert.deepEqual(await allowance.check("p2"), { allowed: false, notServed: true }, "whatever its month says");
  assert.deepEqual(await allowance.check("p3"), { allowed: true, unverified: true }, "no field: no word on the gate");
  assert.deepEqual(await allowance.check("p4"), { allowed: true, unverified: true }, "a value that is not a boolean is no answer");
  assert.deepEqual(await allowance.check("p5"), { allowed: false, deleted: true }, "a deleted project is deleted first");
  assert.deepEqual(await allowance.check("p6"), { allowed: false, notServed: true }, "not served wins over a lapse");
});

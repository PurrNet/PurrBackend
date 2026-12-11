import assert from "node:assert/strict";
import { test } from "node:test";
import { createWebsiteHostingAdmission } from "../src/website/hosting-admission.ts";

// The website's hosting limits asked by the backend (src/website/hosting-admission.ts): read strictly, never cached,
// and failing closed: a website that cannot answer, or answers anything but a verdict, admits nothing.

const SECRET = "s".repeat(40);
const ENDPOINT = "https://purrnet.test/api/internal/backend/hosting-admission";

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

function client(website: ReturnType<typeof fakeWebsite>, warnings: string[] = []) {
  return createWebsiteHostingAdmission({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: (m) => warnings.push(m) });
}

test("it asks the website with the shared secret, the project and the scope, and reads which limit refused", async () => {
  const website = fakeWebsite([
    () => Response.json({ admitted: true }),
    () => Response.json({ admitted: false, limit: "projects_per_account", allowed: 5 }),
  ]);
  const admission = client(website);
  const r = "hr_BBBBBBBBBBBBBBBBBBBBBB";
  // A website of before answers no reservation: the place holds none.
  assert.deepEqual(await admission.admit("p1", "production", r), { admitted: true, reservation: null });
  assert.deepEqual(website.calls[0], { url: ENDPOINT, auth: `Bearer ${SECRET}`, body: { action: "admit", projectId: "p1", scope: "production", reservation: r } });
  assert.deepEqual(await admission.admit("p2", "staging", r), { admitted: false, limit: "projects_per_account", allowed: 5 });
});

// The website also refuses a suspended project or account (`hosting_suspended`,
// allowed 0) and a free project whose owner's account is younger than a day (`account_too_new`, allowed = the hours).
test("a suspension and an account too new are read as their own refusals, with the hours the website names", async () => {
  const website = fakeWebsite([
    () => Response.json({ admitted: false, limit: "hosting_suspended", allowed: 0 }),
    () => Response.json({ admitted: false, limit: "account_too_new", allowed: 24 }),
  ]);
  const admission = client(website);
  const r = "hr_BBBBBBBBBBBBBBBBBBBBBB";
  assert.deepEqual(await admission.admit("p1", "production", r), { admitted: false, limit: "hosting_suspended", allowed: 0 });
  assert.deepEqual(await admission.admit("p1", "production", r), { admitted: false, limit: "account_too_new", allowed: 24 });
});

test("a reservation names the request's own place: sent on admit and on release, and a busy scope is read as busy", async () => {
  const RESERVATION = "hr_AAAAAAAAAAAAAAAAAAAAAA";
  const website = fakeWebsite([
    () => Response.json({ admitted: true, reservation: RESERVATION }),
    () => Response.json({ admitted: false, busy: true }),
    () => Response.json({ released: true }),
    () => Response.json({ admitted: true, reservation: 7 }),
  ]);
  const admission = client(website);
  assert.deepEqual(await admission.admit("p1", "production", RESERVATION), { admitted: true, reservation: RESERVATION });
  assert.deepEqual(website.calls[0].body, { action: "admit", projectId: "p1", scope: "production", reservation: RESERVATION });
  assert.deepEqual(await admission.admit("p1", "production", RESERVATION), { admitted: false, busy: true });
  await admission.release("p1", "production", RESERVATION);
  assert.deepEqual(website.calls[2].body, { action: "release", projectId: "p1", scope: "production", reservation: RESERVATION });
  await assert.rejects(admission.admit("p1", "production", RESERVATION), "a reservation that is not one");
});

test("a website that cannot answer, or answers something that is not a verdict, admits nothing", async () => {
  const bad = [
    () => new Response("down", { status: 503 }),
    () => Response.json({ admitted: "yes" }),
    () => Response.json({ admitted: false, limit: "everything", allowed: 3 }),
    () => Response.json({ admitted: false, limit: "scopes_per_project", allowed: -1 }),
    () => new Response("not json", { status: 200 }),
    () => {
      throw new TypeError("fetch failed");
    },
  ];
  const website = fakeWebsite(bad);
  const admission = client(website);
  for (let i = 0; i < 6; i++) await assert.rejects(admission.admit("p1", "production", "hr_BBBBBBBBBBBBBBBBBBBBBB"), `answer ${i}`);
});

test("giving a place back never throws, and says so when the website did not take it", async () => {
  const warnings: string[] = [];
  const website = fakeWebsite([() => Response.json({ released: true }), () => new Response("down", { status: 503 })]);
  const admission = client(website, warnings);
  // A place taken before reservations holds none: its release names none.
  await admission.release("p1", "production", null);
  assert.deepEqual(website.calls[0].body, { action: "release", projectId: "p1", scope: "production" });
  await admission.release("p1", "production", null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /p1\/production/);
});

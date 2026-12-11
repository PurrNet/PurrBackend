import assert from "node:assert/strict";
import { test } from "node:test";
import { createWebsiteHostingNotices } from "../src/website/hosting-notice.ts";

// Telling the studio about the check after a deploy (the studio is told about every
// automatic rollback): the backend sends the website what happened, with its shared secret, and the website mails the
// project's owner. Best effort: a website that cannot take it is warned about and never fails the rollback.

const SECRET = "s".repeat(40);
const ENDPOINT = "https://purrnet.test/api/internal/backend/hosting-notice";
const NOTICE = {
  projectId: "p1",
  scope: "production",
  kind: "rolled_back_automatically" as const,
  brokenVersion: "7",
  rolledBackTo: "6",
  reason: "rolled_back" as const,
  at: "2026-12-04T12:01:00.000Z",
};

function fakeWebsite(answers: (() => Response | Promise<Response>)[]) {
  const calls: { url: string; method: string | undefined; auth: string | null; redirect: string | undefined; body: unknown }[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method,
      auth: new Headers(init?.headers).get("authorization"),
      redirect: init?.redirect,
      body: JSON.parse(String(init?.body)),
    });
    const next = answers.shift();
    if (!next) throw new Error("no answer");
    return next();
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

test("it sends the website exactly what happened, with the shared secret, and nothing else", async () => {
  const website = fakeWebsite([() => Response.json({ noticed: true, sent: true })]);
  const warnings: string[] = [];
  const notices = createWebsiteHostingNotices({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: (m) => warnings.push(m) });
  await notices.send(NOTICE);
  assert.deepEqual(website.calls, [{ url: ENDPOINT, method: "POST", auth: `Bearer ${SECRET}`, redirect: "error", body: NOTICE }]);
  assert.deepEqual(warnings, []);
});

test("a website that cannot take it is warned about, never thrown: the rollback is done either way", async () => {
  const website = fakeWebsite([
    () => new Response("down", { status: 503 }),
    () => new Response("nope", { status: 401 }),
    () => {
      throw new TypeError("fetch failed");
    },
  ]);
  const warnings: string[] = [];
  const notices = createWebsiteHostingNotices({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: (m) => warnings.push(m) });
  for (let i = 0; i < 3; i++) await notices.send(NOTICE);
  assert.equal(website.calls.length, 3);
  assert.equal(warnings.length, 3);
  for (const warning of warnings) {
    assert.match(warning, /p1\/production/);
    assert.doesNotMatch(warning, new RegExp(SECRET));
  }
});

test("it says whether the website took the notice, so the backend knows to send it again or not", async () => {
  const website = fakeWebsite([
    () => Response.json({ noticed: true, sent: true }),
    // Already told, or past the day's bound: taken all the same, never sent again.
    () => Response.json({ noticed: true, sent: false }),
    () => new Response("down", { status: 503 }),
    () => new Response("nope", { status: 401 }),
    () => new Response("no such route yet", { status: 404 }),
    () => new Response("slow down", { status: 429 }),
    () => {
      throw new TypeError("fetch failed");
    },
    () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
    // A body the website refuses is refused again however often it is sent.
    () => new Response("bad body", { status: 400 }),
  ]);
  const notices = createWebsiteHostingNotices({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: () => {} });
  const outcomes: unknown[] = [];
  for (let i = 0; i < 9; i++) outcomes.push(await notices.send(NOTICE));
  assert.deepEqual(outcomes, ["delivered", "delivered", "retry", "retry", "retry", "retry", "retry", "retry", "refused"]);
});

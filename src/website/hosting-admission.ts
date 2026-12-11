import type { HostingAdmission, HostingAdmissionVerdict } from "../ports.ts";

// The website's limits on PurrNet hosting, asked when a scope is first turned on and told when nothing hosted serves in
// it any more (hosting off and no hosted registry live). The
// website's side of the contract:
//
//   POST {websiteUrl}/api/internal/backend/hosting-admission
//   Authorization: Bearer <shared secret>
//   { "action": "admit" | "release", "projectId": "<uuid>", "scope": "<scope>", "reservation"?: "hr_..." }
//
//   200 { "admitted": true, "reservation": "hr_..." }
//     | { "admitted": false, "limit": "scopes_per_project" | "projects_per_account", "allowed": n }
//     | { "admitted": false, "limit": "hosting_suspended", "allowed": 0 }      (a site admin suspended hosting)
//     | { "admitted": false, "limit": "account_too_new", "allowed": <hours> } (a free project's owner account is newer)
//     | { "admitted": false, "busy": true }
//   200 { "released": true }
//
// The reservation is ours (`hostingReservation` in app.ts): the place is held by it, and a release gives back only the
// place it holds. A release of a place from before reservations sends none.
//
// Never cached: a place is taken by the answer itself. Unlike the functions allowance this fails closed: `admit` throws
// on anything but a verdict (the app answers 503 and turns nothing on), since these limits are what keeps one free
// account from running a fleet of functions. `release` never throws: a place the website did not take back is warned
// about and stays counted, the safe side of the same rule.

const REQUEST_TIMEOUT_MS = 5_000;
/** A reservation id: `hr_` and 16 random bytes in base64url (the website checks the same shape). */
export const HOSTING_RESERVATION_RE = /^hr_[A-Za-z0-9_-]{22}$/;

export interface WebsiteHostingAdmissionOptions {
  websiteUrl: string;
  sharedSecret: string;
  fetch?: typeof fetch;
  warn?: (message: string) => void;
}

/** The refusals the website answers by name (`limit`); any other is no answer. */
const LIMITS = ["scopes_per_project", "projects_per_account", "hosting_suspended", "account_too_new"] as const;

/** The website's verdict, or null when the answer is not one. */
export function readAdmission(body: unknown): HostingAdmissionVerdict | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (b.admitted === true) {
    // A website of before reservations answers none: its place holds none.
    if (b.reservation === undefined || b.reservation === null) return { admitted: true, reservation: null };
    return typeof b.reservation === "string" && HOSTING_RESERVATION_RE.test(b.reservation) ? { admitted: true, reservation: b.reservation } : null;
  }
  if (b.admitted !== false) return null;
  if (b.busy === true) return { admitted: false, busy: true };
  if (!LIMITS.includes(b.limit as (typeof LIMITS)[number])) return null;
  if (typeof b.allowed !== "number" || !Number.isSafeInteger(b.allowed) || b.allowed < 0) return null;
  return { admitted: false, limit: b.limit as (typeof LIMITS)[number], allowed: b.allowed };
}

export function createWebsiteHostingAdmission(options: WebsiteHostingAdmissionOptions): HostingAdmission {
  const doFetch = options.fetch ?? fetch;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const endpoint = new URL("/api/internal/backend/hosting-admission", options.websiteUrl).toString();

  async function ask(action: "admit" | "release", projectId: string, scope: string, reservation: string | null): Promise<unknown> {
    const response = await doFetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${options.sharedSecret}`, "content-type": "application/json" },
      body: JSON.stringify(reservation === null ? { action, projectId, scope } : { action, projectId, scope, reservation }),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`the website answered HTTP ${response.status}`);
    }
    return response.json();
  }

  return {
    async admit(projectId, scope, reservation) {
      const verdict = readAdmission(await ask("admit", projectId, scope, reservation));
      if (!verdict) throw new Error("the website's answer is not a hosting verdict");
      return verdict;
    },
    async release(projectId, scope, reservation) {
      try {
        const body = (await ask("release", projectId, scope, reservation)) as { released?: unknown } | null;
        if (body?.released !== true) throw new Error("the website's answer is not a release");
      } catch (err) {
        warn(`[backend] hosting limits: the place of ${projectId}/${scope} was not given back (${err instanceof Error ? err.message : "error"}); it stays counted`);
      }
    },
  };
}

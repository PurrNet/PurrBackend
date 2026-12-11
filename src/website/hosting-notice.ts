import type { HostingNotice, HostingNoticeOutcome, HostingNotices } from "../ports.ts";

// Telling the studio what the check after a hosted deploy did. The PurrNet website mails the project's owner. Its
// side of the contract:
//
//   POST {websiteUrl}/api/internal/backend/hosting-notice
//   Authorization: Bearer <shared secret>
//   { "projectId", "scope", "kind": "rolled_back_automatically" | "check_failed", "brokenVersion", "rolledBackTo",
//     "reason", "at" }
//
//   200 { "noticed": true, "sent": boolean }
//
// One try per `send`, never thrown, warned when the website does not take it, and answered with what it came to: the
// app keeps the notice (`HostingNoticeStore`) and sends it again on `retry`. A resend is harmless: the website keeps one
// mail per scope and broken version (its `hosting_notices` key, and a lease while it mails) and answers a repeat 200 with
// `sent: false`; a mail of its that failed, or that another try is sending, is a 503, so the next send mails it. The rollback is done by then, and the versions answer and the history keep it either way.

const REQUEST_TIMEOUT_MS = 5_000;

export interface WebsiteHostingNoticesOptions {
  websiteUrl: string;
  sharedSecret: string;
  fetch?: typeof fetch;
  warn?: (message: string) => void;
}

export function createWebsiteHostingNotices(options: WebsiteHostingNoticesOptions): HostingNotices {
  const doFetch = options.fetch ?? fetch;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const endpoint = new URL("/api/internal/backend/hosting-notice", options.websiteUrl).toString();
  const warned = (notice: HostingNotice, why: string, outcome: HostingNoticeOutcome) =>
    warn(
      `[backend] hosting: the studio of ${notice.projectId}/${notice.scope} was not told about version ${notice.brokenVersion} ` +
        `(${notice.kind}): ${why}; ${outcome === "retry" ? "it is sent again later" : "it is not sent again"}, and the versions answer and the history still show it`
    );
  return {
    async send(notice: HostingNotice): Promise<HostingNoticeOutcome> {
      const body: HostingNotice = {
        projectId: notice.projectId,
        scope: notice.scope,
        kind: notice.kind,
        brokenVersion: notice.brokenVersion,
        rolledBackTo: notice.rolledBackTo,
        reason: notice.reason,
        at: notice.at,
      };
      try {
        const response = await doFetch(endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${options.sharedSecret}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        await response.body?.cancel().catch(() => {});
        if (response.ok) return "delivered";
        // 400: the website refuses this body, and would refuse it again. Anything else may pass later (a 401 while the
        // shared secret rotates, a 404 before the website's route is deployed, a 429, a 5xx).
        const outcome = response.status === 400 ? "refused" : "retry";
        warned(notice, `the website answered HTTP ${response.status}`, outcome);
        return outcome;
      } catch (err) {
        // Never the request or its headers: only the error's own message (a network failure, a timeout).
        warned(notice, err instanceof Error ? err.message : "error", "retry");
        return "retry";
      }
    },
  };
}

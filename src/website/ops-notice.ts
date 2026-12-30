import type { OpsNotice, OpsNotices } from "../ports.ts";

// Telling the operators. The PurrNet website posts its ops alert. Its side of the contract:
//
//   POST {websiteUrl}/api/internal/backend/ops-notice
//   Authorization: Bearer <shared secret>
//   { "kind": "project_data", "projectId", "bytes", "maxBytes", "level": 80 | 100 }
//   { "kind": "database_size", "bytes", "capacityBytes", "level": 80 | 100 }
//   { "kind": "payments", "projectId", "provider", "problem": PaymentsProblem }
//
//   200 { "noticed": true }
//
// One try per `send`, never thrown, warned when the website does not take it. The website posts one alert per notice
// and month (a payments one: per day), so the same notice sent again (another instance, a restart, a retry) is harmless.

const REQUEST_TIMEOUT_MS = 5_000;

export interface WebsiteOpsNoticesOptions {
  websiteUrl: string;
  sharedSecret: string;
  fetch?: typeof fetch;
  warn?: (message: string) => void;
}

export function createWebsiteOpsNotices(options: WebsiteOpsNoticesOptions): OpsNotices {
  const doFetch = options.fetch ?? fetch;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const endpoint = new URL("/api/internal/backend/ops-notice", options.websiteUrl).toString();
  return {
    async send(notice: OpsNotice): Promise<boolean> {
      const named = notice.kind === "payments" ? `${notice.kind} ${notice.provider} ${notice.problem}` : `${notice.kind} ${notice.level}%`;
      try {
        const response = await doFetch(endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${options.sharedSecret}`, "content-type": "application/json" },
          body: JSON.stringify(notice),
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        await response.body?.cancel().catch(() => {});
        if (response.ok) return true;
        warn(`[backend] ops notice (${named}) not taken: the website answered HTTP ${response.status}`);
        return false;
      } catch (err) {
        // Never the request or its headers: only the error's own message (a network failure, a timeout).
        warn(`[backend] ops notice (${named}) not sent: ${err instanceof Error ? err.message : "error"}`);
        return false;
      }
    },
  };
}

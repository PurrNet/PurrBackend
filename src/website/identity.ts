import { createHash } from "node:crypto";
import type { AdminActor, Failure, HostingOperation, IdentityService, KeyType, Resolved, TelemetryExport } from "../ports.ts";

// Production identity: the website owns projects, keys and player sessions,
// and this asks it who a request belongs to. Players sign in at the website
// (`POST /api/lobby/auth`, what PurrServices already does) and the same
// session token works here, so there is one sign-in.
//
// The website's side of the contract (its shared secret is this service's
// PURR_WEBSITE_SECRET):
//
//   POST {websiteUrl}/api/internal/backend/resolve
//   Authorization: Bearer <shared secret>
//   { "apiKey": "pk_pub_...", "scope": "production", "sessionToken": "<48 hex>" | null }
//
//   200 { "projectId": "<uuid>", "scope": "production", "ownerId": "project:<uuid>:scope:production",
//         "keyType": "public" | "secret" | "admin" | "support" | "erasure" | "hosting",
//         "grantOperation"?: "deploy" | "rollback" | "versions" | "logs"   (a hosting grant: required)
//         "player": { "playerId", "displayName", "provider", "expiresAt" } | null,
//         "backendLapsed"?: true   (the project's backend service lapsed: read-only; left out for a live one) }
//   200 { "refused": { "status": 400 | 401 | 403, "error": "...", "code"?: "..." } }
//                                  the game's key, project or scope is refused: handed to the caller
//   401 / 400                      OUR secret or body is wrong: 503 to the caller, never their fault
//   503 { "error": "..." }         the website could not answer: retry, the key is not wrong
//
// The website runs its project gate (`resolveLobbyOwner`) and
// `getPlayerSession`, and spends none of its per-network budgets: every
// request comes from this service's address, which keeps its own.

const CACHE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 20_000;
const REQUEST_TIMEOUT_MS = 5_000;
/**
 * A grant the website mints for a request or a minute (`backend-dashboard-grant.ts`: `akd_` dashboard, `akm_` MCP,
 * `aks_` support, `ake_` erasure, `akh_` hosting), never a key a studio holds (`ak_`). Its answer does not say when it
 * ends, so a cached one could outlive it: it is asked about every time.
 */
const WEBSITE_GRANT_RE = /^ak[a-z]_/;

export interface WebsiteIdentityOptions {
  websiteUrl: string;
  sharedSecret: string;
  fetch?: typeof fetch;
  now?: () => number;
}

function isResolved(body: unknown): body is { projectId: string; scope: string; ownerId: string; player: unknown } {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Record<string, unknown>;
  return typeof b.projectId === "string" && typeof b.scope === "string" && typeof b.ownerId === "string";
}

let lastWarningAt = 0;
/** 503 for the caller; the reason (never a key, token or body) goes to the log, at most once a minute. */
function unavailable(reason: string): Failure {
  if (Date.now() - lastWarningAt > 60_000) {
    lastWarningAt = Date.now();
    console.warn(`[backend] website identity lookup failed: ${reason}`);
  }
  return { error: "Identity service unavailable", status: 503 };
}

function publisherIdOf(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Only the kinds there are for this kind of key, with a string label; the app cleans and bounds the label before
 * storing it. An admin key's actor is a dashboard, an admin key or the MCP server; a hosting grant's is a member in the
 * editor, and nothing else.
 */
function actorOf(value: unknown, keyType: "admin" | "hosting"): AdminActor | null {
  if (typeof value !== "object" || value === null) return null;
  const { kind, label } = value as Record<string, unknown>;
  if (typeof label !== "string") return null;
  const known = keyType === "hosting" ? kind === "editor" : kind === "dashboard" || kind === "admin_key" || kind === "mcp";
  return known ? { kind: kind as AdminActor["kind"], label: label.slice(0, 200) } : null;
}

/** The one operation a hosting grant was minted for, or null: such an answer is unusable (503), never "any". */
function grantOperationOf(value: unknown): HostingOperation | null {
  return value === "deploy" || value === "rollback" || value === "versions" || value === "logs" ? value : null;
}

/**
 * The kind of key the website named, or null for a kind this code does not know (the answer is then unusable: 503).
 * Only an absent value means "public", as the website's oldest answers did; any other unknown word is never read as
 * a player's key, which it may not be.
 */
function keyTypeOf(value: unknown): KeyType | null {
  if (value === undefined) return "public";
  return value === "public" || value === "secret" || value === "admin" || value === "support" || value === "erasure" || value === "hosting"
    ? value
    : null;
}

/** A SHA-256 in base64url, as the website binds a grant to a player (`backend-dashboard-grant.ts`). */
const GRANT_PLAYER_RE = /^[A-Za-z0-9_-]{43}$/;

/**
 * The player a support or erasure grant was minted for (a hash of the id), null for a support grant that names none
 * (the leaderboard view), or false when the answer does not say in that shape: then it is unusable (503), never read
 * as "any player". An erasure grant always names one.
 */
function grantPlayerOf(value: unknown, keyType: "support" | "erasure"): string | null | false {
  if (value === null) return keyType === "support" ? null : false;
  return typeof value === "string" && GRANT_PLAYER_RE.test(value) ? value : false;
}

export function createWebsiteIdentity(options: WebsiteIdentityOptions): IdentityService {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const endpoint = new URL("/api/internal/backend/resolve", options.websiteUrl).toString();
  const deleteEndpoint = new URL("/api/internal/backend/delete-player", options.websiteUrl).toString();
  const telemetryExportEndpoint = new URL("/api/internal/backend/telemetry-export", options.websiteUrl).toString();
  // Only successful answers are cached, and never past the session's own expiry.
  const cache = new Map<string, { until: number; value: Resolved }>();

  return {
    describe: () => `website (${new URL(options.websiteUrl).host})`,

    async resolve(request, asked): Promise<Resolved | Failure> {
      const cacheKey = createHash("sha256")
        .update(`${request.apiKey}\n${request.scope}\n${request.sessionToken ?? ""}`)
        .digest("hex");
      const hit = asked?.fresh ? undefined : cache.get(cacheKey);
      if (hit && hit.until > now()) return hit.value;
      cache.delete(cacheKey);

      let response: Response;
      try {
        response = await doFetch(endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${options.sharedSecret}`, "content-type": "application/json" },
          body: JSON.stringify(request),
          // The body holds a project key and a session, the header the
          // shared secret: they go to the configured origin and nowhere else.
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        return unavailable(err instanceof Error ? err.name : "network error");
      }

      // The status is about OUR call (401 our secret, 400 our body, 5xx the
      // website): anything but 200 is ours to fix, so the caller hears
      // "retry", never "your key is wrong".
      if (response.status !== 200) {
        // Undici does not reliably release a connection whose body was never read: during a website outage every
        // request would hold one.
        await response.body?.cancel().catch(() => {});
        return unavailable(`status ${response.status}`);
      }
      const body: unknown = await response.json().catch(() => null);

      // A refusal of the game's own request arrives as data.
      const refusal = (body as { refused?: unknown } | null)?.refused;
      if (typeof refusal === "object" && refusal !== null) {
        const r = refusal as Record<string, unknown>;
        return {
          status: r.status === 400 || r.status === 401 ? r.status : 403,
          error: typeof r.error === "string" ? r.error.slice(0, 200) : "Request refused",
          code: typeof r.code === "string" && /^[a-z_]{1,40}$/.test(r.code) ? r.code : undefined,
        };
      }
      if (!isResolved(body)) return unavailable("malformed answer");
      const keyType = keyTypeOf((body as { keyType?: unknown }).keyType);
      if (keyType === null) return unavailable("unknown kind of key");
      // A support or erasure grant names the player it was minted for: an answer that does not say whom is unusable.
      const grantPlayer = keyType === "support" || keyType === "erasure" ? grantPlayerOf((body as { grantPlayer?: unknown }).grantPlayer, keyType) : undefined;
      if (grantPlayer === false) return unavailable("grant without its player");
      // A hosting grant names the one operation it was minted for: an answer that does not say which is unusable.
      const grantOperation = keyType === "hosting" ? grantOperationOf((body as { grantOperation?: unknown }).grantOperation) : undefined;
      if (grantOperation === null) return unavailable("hosting grant without its operation");
      // A lapsed backend service makes the project read-only. The website leaves the field out for a live one: any other
      // value is an answer this code cannot read, never "not lapsed".
      const lapsed = (body as { backendLapsed?: unknown }).backendLapsed;
      if (lapsed !== undefined && lapsed !== true) return unavailable("unknown backend service state");

      const p = body.player as Record<string, unknown> | null;
      const player =
        p && typeof p.playerId === "string" && typeof p.displayName === "string" && typeof p.provider === "string"
          ? {
              playerId: p.playerId,
              displayName: p.displayName,
              provider: p.provider,
              expiresAt: typeof p.expiresAt === "string" ? p.expiresAt : undefined,
            }
          : null;
      const value: Resolved = {
        project: {
          projectId: body.projectId,
          scope: body.scope,
          ownerId: body.ownerId,
          // The account that owns the project. A website that does not say leaves the project without publisher data.
          publisherId: publisherIdOf((body as { publisherId?: unknown }).publisherId),
        },
        // Only the exact word grants a server's or an admin's powers; a website that does not say is "public".
        keyType,
        // Only a public key speaks for a player, whatever came with any other.
        player: keyType === "public" || keyType === "secret" ? player : null,
        // Who is behind an admin call or a hosting grant, for the configuration history; nothing for any other key.
        ...(keyType === "admin" || keyType === "hosting" ? { actor: actorOf((body as { actor?: unknown }).actor, keyType) } : {}),
        // Whom a support or erasure grant was minted for; nothing for any other key.
        ...(grantPlayer !== undefined ? { grantPlayer } : {}),
        // What a hosting grant was minted for; nothing for any other key.
        ...(grantOperation !== undefined ? { grantOperation } : {}),
        // The project is read-only until the studio renews its backend service.
        ...(lapsed === true ? { backendLapsed: true as const } : {}),
      };

      let until = now() + CACHE_TTL_MS;
      const expires = player?.expiresAt ? Date.parse(player.expiresAt) : NaN;
      if (!Number.isNaN(expires)) until = Math.min(until, expires);
      // A support, erasure or hosting grant is minted for one request: a cached answer would let it be used again.
      if (value.keyType === "support" || value.keyType === "erasure" || value.keyType === "hosting") return value;
      // A dashboard or MCP grant, answered "admin", lives 60 s: cached, one checked near its end would outlive it.
      if (WEBSITE_GRANT_RE.test(request.apiKey)) return value;
      if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
      if (until > now()) cache.set(cacheKey, { until, value });
      return value;
    },

    // POST {websiteUrl}/api/internal/backend/delete-player, same secret and same
    // status contract as resolve. The website decides whose account may go:
    // the session's own player, or the one a secret key names.
    async deleteAccount(request): Promise<boolean | Failure> {
      let response: Response;
      try {
        response = await doFetch(deleteEndpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${options.sharedSecret}`, "content-type": "application/json" },
          body: JSON.stringify(request),
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        return unavailable(err instanceof Error ? err.name : "network error");
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        return unavailable(`status ${response.status}`);
      }
      const body: unknown = await response.json().catch(() => null);
      const refusal = (body as { refused?: unknown } | null)?.refused;
      if (typeof refusal === "object" && refusal !== null) {
        const r = refusal as Record<string, unknown>;
        return {
          status: r.status === 400 || r.status === 401 ? r.status : 403,
          error: typeof r.error === "string" ? r.error.slice(0, 200) : "Request refused",
          code: typeof r.code === "string" && /^[a-z_]{1,40}$/.test(r.code) ? r.code : undefined,
        };
      }
      const deleted = (body as { deleted?: unknown } | null)?.deleted;
      if (typeof deleted !== "boolean") return unavailable("malformed answer");
      // Whatever was remembered about this player's sessions is no longer true.
      cache.clear();
      return deleted;
    },

    // POST {websiteUrl}/api/internal/backend/telemetry-export, same secret, same credentials and same rule as
    // delete-player: the website decides whose export it is. The answer's download path becomes a link on the
    // website's own address; anything not in the expected shape is "unavailable", never passed on.
    async exportTelemetry(request): Promise<TelemetryExport | Failure> {
      let response: Response;
      try {
        response = await doFetch(telemetryExportEndpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${options.sharedSecret}`, "content-type": "application/json" },
          body: JSON.stringify(request),
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        return unavailable(err instanceof Error ? err.name : "network error");
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        return unavailable(`status ${response.status}`);
      }
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      const refusal = body?.refused;
      if (typeof refusal === "object" && refusal !== null) {
        const r = refusal as Record<string, unknown>;
        return {
          status: r.status === 400 || r.status === 401 ? r.status : 403,
          error: typeof r.error === "string" ? r.error.slice(0, 200) : "Request refused",
          code: typeof r.code === "string" && /^[a-z_]{1,40}$/.test(r.code) ? r.code : undefined,
        };
      }
      const exported = telemetryExportOf(body?.export, options.websiteUrl);
      return exported ?? unavailable("malformed answer");
    },
  };
}

const ISO = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));
const COUNT = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
/** The download path the website gives: its own route, an export id and a signature, nothing else. */
const DOWNLOAD_PATH_RE = /^\/api\/player-exports\/telemetry\/[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/;

/** The website's answer about a player's Telemetry export, checked field by field; null when it is not one. */
export function telemetryExportOf(value: unknown, websiteUrl: string): TelemetryExport | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v.status === "busy") return { status: "busy" };
  if (v.status === "unavailable") return { status: "unavailable" };
  if (v.status === "preparing" && ISO(v.requestedAt)) return { status: "preparing", requestedAt: v.requestedAt };
  if (
    v.status === "ready" &&
    ISO(v.requestedAt) &&
    ISO(v.readyAt) &&
    ISO(v.expiresAt) &&
    COUNT(v.events) &&
    COUNT(v.bytes) &&
    typeof v.download === "string" &&
    DOWNLOAD_PATH_RE.test(v.download)
  ) {
    return {
      status: "ready",
      requestedAt: v.requestedAt,
      readyAt: v.readyAt,
      expiresAt: v.expiresAt,
      events: v.events,
      bytes: v.bytes,
      download: new URL(v.download, websiteUrl).toString(),
    };
  }
  return null;
}

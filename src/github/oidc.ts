// GitHub Actions' OIDC tokens (https://docs.github.com/actions/security-for-github-actions/security-hardening-your-deployments/about-security-hardening-with-openid-connect):
// a JWT GitHub signs for one job, naming its repository, ref and environment. Checked here against GitHub's published
// keys: RS256 only, the key by `kid`, the issuer, our audience, and the times. Which repositories may deploy is not
// this file's business (`src/functions/deploy.ts`); this only says whether GitHub said it.
//
// GitHub's keys are fetched from a fixed address over https, kept for an hour, and fetched again for a key id not seen
// yet (GitHub rotates them), at most once a minute so a stream of made-up key ids cannot make us hammer GitHub.

import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type { DeployClaims, DeployTokenVerifier } from "../ports.ts";

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_JWKS_URL = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;
/**
 * The audience of a backend with no public address (one on this machine). A deployment takes only its own address
 * (`deployAudience`): the workflow asks GitHub for `core.getIDToken("<the backend's address>")`.
 */
export const DEPLOY_AUDIENCE = "purrnet-backend";
/**
 * The audience a deploy token must carry here: this deployment's public address (its origin), so a token a workflow
 * sent to another deployment (staging, a self-hosted or tunnelled one) is never taken by this one. A backend with no
 * public address (one on this machine) keeps the shared `DEPLOY_AUDIENCE`, which a deployment with one refuses.
 */
export function deployAudience(publicUrl: string | null): string {
  return publicUrl ? new URL(publicUrl).origin : DEPLOY_AUDIENCE;
}
const KEYS_TTL_MS = 60 * 60_000;
const REFETCH_MIN_MS = 60_000;
/** Room for clocks that disagree a little. */
const SKEW_SECONDS = 60;
/** GitHub's tokens live minutes; one that claims to live longer than this is not one of theirs as we know them. */
const MAX_LIFETIME_SECONDS = 60 * 60;
const MAX_TOKEN_LENGTH = 8192;
const MAX_JWKS_BYTES = 256 * 1024;

/** GitHub's key set, fetched with a deadline and a size cap; the real one for `main.ts`. */
export async function fetchGithubJwks(): Promise<unknown> {
  const response = await fetch(GITHUB_JWKS_URL, { redirect: "error", signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`GitHub's keys answered ${response.status}`);
  const text = await response.text();
  if (text.length > MAX_JWKS_BYTES) throw new Error("GitHub's keys are larger than expected");
  return JSON.parse(text);
}

export function createGithubOidcVerifier(options: { fetchJwks?: () => Promise<unknown>; now?: () => Date; audience?: string } = {}): DeployTokenVerifier {
  const fetchJwks = options.fetchJwks ?? fetchGithubJwks;
  const now = options.now ?? (() => new Date());
  const audience = options.audience ?? DEPLOY_AUDIENCE;
  let keys = new Map<string, KeyObject>();
  let fetchedAt = -Infinity;
  let lastAttempt = -Infinity;
  let pending: Promise<void> | null = null;

  async function refresh(at: number): Promise<void> {
    if (pending) return pending;
    if (at - lastAttempt < REFETCH_MIN_MS) return;
    lastAttempt = at;
    pending = (async () => {
      try {
        const set = (await fetchJwks()) as { keys?: unknown };
        const next = new Map<string, KeyObject>();
        for (const jwk of Array.isArray(set?.keys) ? set.keys : []) {
          const { kid, kty } = (jwk ?? {}) as { kid?: unknown; kty?: unknown };
          if (typeof kid !== "string" || kty !== "RSA") continue;
          try {
            next.set(kid, createPublicKey({ key: jwk as never, format: "jwk" }));
          } catch {
            // A key we cannot read is not one we use.
          }
        }
        if (next.size > 0) {
          keys = next;
          fetchedAt = at;
        }
      } catch (err) {
        // The old keys stay; a token signed with a key we never saw is refused until GitHub answers.
        console.warn("[backend] GitHub's OIDC keys could not be fetched:", err instanceof Error ? err.message : "unknown error");
      } finally {
        pending = null;
      }
    })();
    return pending;
  }

  function part(text: string): Record<string, unknown> | null {
    try {
      const value: unknown = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
      return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  return {
    async verify(token) {
      if (token.length > MAX_TOKEN_LENGTH) return null;
      const segments = token.split(".");
      if (segments.length !== 3 || segments.some((s) => !/^[A-Za-z0-9_-]+$/.test(s))) return null;
      const [h, p, s] = segments;
      const header = part(h);
      // RS256 only: never "none", never an HMAC (which would take the public key as a shared secret).
      if (!header || header.alg !== "RS256" || typeof header.kid !== "string") return null;
      const at = now().getTime();
      if (at - fetchedAt > KEYS_TTL_MS || !keys.has(header.kid)) await refresh(at);
      const key = keys.get(header.kid);
      if (!key) return null;
      if (!verify("RSA-SHA256", Buffer.from(`${h}.${p}`), key, Buffer.from(s, "base64url"))) return null;
      const claims = part(p);
      if (!claims) return null;
      const seconds = Math.floor(at / 1000);
      const { iss, aud, exp, iat, nbf, repository, repository_id, ref, environment, sha, event_name } = claims;
      const audiences = Array.isArray(aud) ? aud : [aud];
      if (iss !== GITHUB_OIDC_ISSUER || !audiences.includes(audience)) return null;
      if (typeof exp !== "number" || typeof iat !== "number" || exp <= seconds || iat > seconds + SKEW_SECONDS) return null;
      if (nbf !== undefined && (typeof nbf !== "number" || nbf > seconds + SKEW_SECONDS)) return null;
      if (exp - iat > MAX_LIFETIME_SECONDS) return null;
      if (typeof repository !== "string" || typeof repository_id !== "string" || typeof ref !== "string") return null;
      const claimsOut: DeployClaims = {
        repository,
        repositoryId: repository_id,
        ref,
        environment: typeof environment === "string" ? environment : null,
        sha: typeof sha === "string" ? sha : null,
        eventName: typeof event_name === "string" ? event_name : null,
      };
      return claimsOut;
    },
  };
}

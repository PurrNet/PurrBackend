import { createHash } from "node:crypto";

/**
 * The name of a project scope's hosted function: `purr-fn-` and 40 hex characters of the SHA-256 of its owner id.
 * Never built by replacing or cutting characters: scopes may hold periods and be 64 characters long, Lambda names may
 * not and are at most 64, and a lossy conversion could give two scopes one function. The owner id (`project:<id>:scope:<scope>`) names one scope.
 */
export function hostedFunctionName(ownerId: string): string {
  return `purr-fn-${createHash("sha256").update(ownerId).digest("hex").slice(0, 40)}`;
}

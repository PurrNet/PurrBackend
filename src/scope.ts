// Same rules as the website's `lobby-scope.ts`, so one project key and scope
// name the same namespace on both sides.

export const DEFAULT_SCOPE = "production";

const MAX_SCOPE_LENGTH = 64;
const SCOPE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** The normalized scope, or null when the header value is not a valid one. */
export function normalizeScope(value: string | null | undefined): string | null {
  const normalized = value?.trim() || DEFAULT_SCOPE;
  if (normalized.length > MAX_SCOPE_LENGTH || !SCOPE_PATTERN.test(normalized)) return null;
  return normalized.toLowerCase();
}

export function scopedOwnerId(projectId: string, scope: string): string {
  return `${scopedOwnerPrefix(projectId)}${scope}`;
}

/** What every owner id of one project starts with, whatever the scope. */
export function scopedOwnerPrefix(projectId: string): string {
  return `project:${projectId}:scope:`;
}

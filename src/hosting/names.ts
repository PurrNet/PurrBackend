// What a hosted function's name and version may be, for every runtime. A Lambda function name is at most 64 of
// `[A-Za-z0-9_-]` (no periods); a version is a published version's number, never `$LATEST` or an alias, which can
// point at code the registry row does not describe.

export const HOSTED_FUNCTION_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const HOSTED_VERSION_RE = /^[1-9][0-9]{0,9}$/;

/**
 * The longest the platform lets one call of a hosted version run, in seconds: the registry's longest `timeoutMs` (15 s)
 * and a second (infra/deployer/deployer.ts, `HOSTED_TIMEOUT_SECONDS`). Each version's own timeout is at most this; one
 * whose timeout is not known (published before the deployer said it) is taken to run this long.
 */
export const HOSTED_PLATFORM_TIMEOUT_SECONDS = 16;

/** A version's platform timeout as the deployer says it: whole seconds, 1 to `HOSTED_PLATFORM_TIMEOUT_SECONDS`. */
export function validPlatformTimeout(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= HOSTED_PLATFORM_TIMEOUT_SECONDS;
}

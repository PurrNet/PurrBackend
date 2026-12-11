import { createHash } from "node:crypto";
import type { RateLimiter } from "../ports.ts";
import { checkedCost } from "../local/rate-limiter.ts";
import { RespError, ValkeyUnavailableError, type ValkeyClient } from "./client.ts";

// Rate limits shared by every instance of the service, kept in Valkey: the
// same fixed window per subject as the memory limiter, so a player or a
// network gets one budget however many machines answer it.
//
// When Valkey cannot answer (down, slow, refusing), each request is counted
// by this process's own limiter instead, and Valkey is left alone for
// BREAKER_MS so a slow server does not cost every request a timeout. That is
// still a limit, never none: what is lost during an outage is only that the
// budget is per machine. The same trade the website makes for its limiters.

/** One round trip: add the cost, start the window on the first request, answer the count and the time left. */
const SCRIPT = `
local count = redis.call('INCRBY', KEYS[1], ARGV[2])
if count == tonumber(ARGV[2]) then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;
const SCRIPT_SHA = createHash("sha1").update(SCRIPT).digest("hex");

const BREAKER_MS = 30_000;
/** The longest window the process's own limiter also counts while Valkey answers (see `check`). */
const SHADOW_MAX_WINDOW_MS = 60_000;
const WARN_EVERY_MS = 60_000;

export interface ValkeyRateLimiterOptions {
  /** Prepended to every key, so several services can share one Valkey. */
  prefix: string;
  /** Who counts while Valkey cannot. */
  fallback: RateLimiter;
  now?: () => number;
  warn?: (message: string) => void;
  info?: (message: string) => void;
  /**
   * Connect at start and PING every `retryMs` until Valkey answers or `giveUpMs` has passed; until then every request
   * is counted by `fallback` at once. A new Fly machine cannot always reach the private network at once (timeouts 1-2
   * minutes after boot have been seen): without this the first request waited for the connect timeout and the breaker then kept
   * Valkey out for 30 s more. Once it answers (or the wait is given up), requests use Valkey as usual.
   */
  warmUp?: { retryMs: number; giveUpMs: number };
}

/**
 * The key for a subject. Subjects name players and networks; they are hashed
 * so none is readable in Valkey, and so a subject of any length or content is
 * a short key of fixed shape.
 */
export function rateLimitKey(prefix: string, subject: string, windowMs: number): string {
  const hash = createHash("sha256").update(subject).digest("hex").slice(0, 40);
  return `${prefix}rl:${windowMs}:${hash}`;
}

export function createValkeyRateLimiter(client: ValkeyClient, options: ValkeyRateLimiterOptions): RateLimiter {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const info = options.info ?? ((message: string) => console.log(message));
  let skipUntil = 0;
  let lastWarning = 0;
  let warming = false;

  if (options.warmUp) {
    const { retryMs, giveUpMs } = options.warmUp;
    const started = now();
    warming = true;
    void (async () => {
      for (let tries = 1; ; tries++) {
        try {
          if ((await client.command(["PING"])) === "PONG") {
            info(`[backend] valkey reachable after ${((now() - started) / 1000).toFixed(1)}s (${tries} tries)`);
            break;
          }
        } catch (err) {
          // Shutting down: nothing to wait for.
          if (err instanceof ValkeyUnavailableError && err.code === "client_closed") break;
        }
        if (now() - started >= giveUpMs) {
          warn(`[backend] valkey unreachable ${giveUpMs / 1000}s after start: asking it per request from now on`);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, retryMs).unref());
      }
      warming = false;
    })();
  }

  function trip(reason: string) {
    const at = now();
    skipUntil = at + BREAKER_MS;
    if (at - lastWarning >= WARN_EVERY_MS) {
      lastWarning = at;
      warn(`[backend] rate limits are per instance for ${BREAKER_MS / 1000}s: valkey ${reason}`);
    }
  }

  async function run(key: string, windowMs: number, cost: number): Promise<[number, number]> {
    let reply = await client.command(["EVALSHA", SCRIPT_SHA, "1", key, String(windowMs), String(cost)]);
    if (reply instanceof RespError && reply.message.startsWith("NOSCRIPT")) {
      reply = await client.command(["EVAL", SCRIPT, "1", key, String(windowMs), String(cost)]);
    }
    if (
      !Array.isArray(reply) ||
      reply.length !== 2 ||
      typeof reply[0] !== "number" ||
      typeof reply[1] !== "number"
    ) {
      throw new Error(reply instanceof RespError ? "refused the script" : "answered something unexpected");
    }
    return [reply[0], reply[1]];
  }

  return {
    async check(subject, limit, windowMs, cost = 1) {
      checkedCost(cost);
      if (warming || now() < skipUntil) return options.fallback.check(subject, limit, windowMs, cost);
      let count: number;
      let ttlMs: number;
      try {
        [count, ttlMs] = await run(rateLimitKey(options.prefix, subject, windowMs), windowMs, cost);
      } catch (err) {
        trip(err instanceof Error && err.message ? err.message : "failed");
        return options.fallback.check(subject, limit, windowMs, cost);
      }
      // Valkey decides; for request budgets (a minute or less) the process's own limiter counts the request too, so a
      // breaker that trips mid-window goes on from what this instance already let through instead of a fresh budget
      // (a burst slow enough to trip it would otherwise double its own limit). Counted here
      // once, never also in the catch above. Its answer is not used: this instance's count is part of Valkey's.
      // Longer windows (hourly asks, once-a-day activity) stay Valkey's alone: kept in the process's bounded
      // limiter for hours, they could fill it, and a full one refuses every new subject during a Valkey blip.
      if (windowMs <= SHADOW_MAX_WINDOW_MS) await options.fallback.check(subject, limit, windowMs, cost);
      if (count <= limit) return { limited: false, retryAfterSeconds: 0 };
      return { limited: true, retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)) };
    },
  };
}

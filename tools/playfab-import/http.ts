/** What the tool's two HTTP clients share: retries with backoff, and a fetch tests can replace. */

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A failure worth sending again (a throttle, a 5xx, the network): `retryAfterMs` when the server said when. */
export class RetryableError extends Error {
  readonly retryAfterMs: number | undefined;
  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

export interface RetryOptions {
  attempts: number;
  /** The first wait; each next one doubles, up to `maxDelayMs`. */
  baseDelayMs: number;
  maxDelayMs: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, error: Error, delayMs: number) => void;
}

export const DEFAULT_RETRY: RetryOptions = { attempts: 8, baseDelayMs: 500, maxDelayMs: 30_000 };

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `work` until it succeeds or fails with something that is not a `RetryableError`, or the attempts run out. */
export async function withRetry<T>(work: () => Promise<T>, options: RetryOptions = DEFAULT_RETRY): Promise<T> {
  const sleep = options.sleep ?? realSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (err) {
      if (!(err instanceof RetryableError) || attempt >= options.attempts) throw err;
      const backoff = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** (attempt - 1));
      const delay = Math.max(backoff, err.retryAfterMs ?? 0);
      options.onRetry?.(attempt, err, delay);
      await sleep(delay);
    }
  }
}

/** A fetch that turns the network failing into a `RetryableError`. */
export async function fetchOrRetry(fetcher: Fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetcher(url, init);
  } catch (err) {
    throw new RetryableError(`network: ${err instanceof Error ? err.message : String(err)}`);
  }
}

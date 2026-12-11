import { createHash } from "node:crypto";
import type { ObjectStorage } from "./ports.ts";

// Object storage is the slow hop: a download from a bucket is tens to
// hundreds of milliseconds, a database lookup about one. This keeps the
// objects read or written most recently in memory, so a file a player just
// saved, or loads on every launch, is answered without the bucket.
//
// It can never serve the wrong bytes. An entry is the content together with
// its SHA-256, and it is only returned to a caller that names that hash
// (`get(key, { etag })`): the hash the index holds for the file right now.
// Another instance overwriting the object does not make this one stale; it
// makes this one miss. A read that names no hash goes to storage.
//
// Bounded by bytes: an object larger than `maxObjectBytes` is never held, and
// the least recently used entries go when the total passes `maxBytes`. Each
// entry is charged its key and bookkeeping too (`entryCost`), so many small or
// empty objects cannot hold more memory than the budget says.

export interface ObjectCacheOptions {
  /** Total bytes held. 0 disables the cache. */
  maxBytes: number;
  /** Largest single object held. */
  maxObjectBytes: number;
}

export interface ObjectCacheStats {
  hits: number;
  misses: number;
  entries: number;
  /** What the entries count against `maxBytes` (`entryCost`): their bytes, keys and bookkeeping. */
  bytes: number;
}

export interface CachedObjectStorage extends ObjectStorage {
  stats(): ObjectCacheStats;
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** About what one entry costs besides its key and bytes: the map's slot, the entry object, the Buffer, the hex hash. */
const ENTRY_OVERHEAD_BYTES = 256;

/** What an entry counts against `maxBytes`: its bytes, its key, and its bookkeeping. */
export function entryCost(key: string, data: Buffer): number {
  return data.byteLength + Buffer.byteLength(key) + ENTRY_OVERHEAD_BYTES;
}

export function createCachedObjectStorage(inner: ObjectStorage, options: ObjectCacheOptions): CachedObjectStorage {
  // Insertion order is recency order: a hit re-inserts its entry at the end.
  const entries = new Map<string, { etag: string; data: Buffer }>();
  let bytes = 0;
  let hits = 0;
  let misses = 0;

  function evict(key: string): void {
    const entry = entries.get(key);
    if (!entry) return;
    bytes -= entryCost(key, entry.data);
    entries.delete(key);
  }

  function remember(key: string, data: Buffer, etag: string): void {
    evict(key);
    if (options.maxBytes <= 0 || data.byteLength > options.maxObjectBytes || entryCost(key, data) > options.maxBytes) return;
    entries.set(key, { etag, data });
    bytes += entryCost(key, data);
    while (bytes > options.maxBytes) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      evict(oldest);
    }
  }

  return {
    describe: () => `${inner.describe()} (+ ${Math.round(options.maxBytes / (1024 * 1024))} MiB cache)`,
    stats: () => ({ hits, misses, entries: entries.size, bytes }),

    async put(key, data, contentType, putOptions) {
      // Dropped first: if the write fails halfway, the old bytes must not be served as current.
      evict(key);
      await inner.put(key, data, contentType, putOptions);
      remember(key, data, sha256(data));
    },

    async get(key, getOptions) {
      const expected = getOptions?.etag;
      if (expected) {
        const entry = entries.get(key);
        if (entry && entry.etag === expected) {
          entries.delete(key);
          entries.set(key, entry);
          hits++;
          return entry.data;
        }
        misses++;
      }
      const data = await inner.get(key, getOptions);
      if (data) remember(key, data, sha256(data));
      else evict(key);
      return data;
    },

    async del(keys) {
      for (const key of keys) evict(key);
      await inner.del(keys);
    },

    delStrict: inner.delStrict
      ? async (keys) => {
          for (const key of keys) evict(key);
          await inner.delStrict!(keys);
        }
      : undefined,

    head: inner.head ? (key, headOptions) => inner.head!(key, headOptions) : undefined,
  };
}

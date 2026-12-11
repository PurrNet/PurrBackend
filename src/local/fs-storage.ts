import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ObjectStorage } from "../ports.ts";

function isMissing(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "ENOENT";
}

/**
 * Object storage in a folder. Each key segment is percent-encoded into one
 * file or directory name, so any key S3 accepts is a legal path on every
 * platform (a player id's `:` is not, on Windows) and no key can leave the
 * root. Writes go through a temporary file so a reader never sees half of one.
 */
export function createFsObjectStorage(root: string): ObjectStorage {
  const base = resolve(root);

  function pathOf(key: string): string {
    const segments = key.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      throw new Error(`Invalid object storage key ${JSON.stringify(key)}`);
    }
    const encoded = segments.map((segment) => {
      // Only lower-case letters, digits, `_` and `-` are kept; every other
      // byte becomes %XX. Upper case is encoded too: a case-insensitive file
      // system must not merge "Save" and "save".
      let name = "";
      for (const byte of Buffer.from(segment, "utf8")) {
        const c = String.fromCharCode(byte);
        name += /[a-z0-9_-]/.test(c) ? c : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      }
      // Windows device names are not usable as file names. `%_` cannot come out of the encoding above.
      return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name) ? `%_${name}` : name;
    });
    return join(base, ...encoded);
  }

  return {
    describe: () => `fs:${base}`,

    async put(key, data, _contentType, options) {
      options?.signal?.throwIfAborted();
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(temporary, data);
        await rename(temporary, path);
      } catch (err) {
        await rm(temporary, { force: true });
        throw err;
      }
    },

    async get(key, options) {
      options?.signal?.throwIfAborted();
      try {
        return await readFile(pathOf(key));
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    },

    async head(key) {
      try {
        const info = await stat(pathOf(key));
        return info.isFile() ? { size: info.size, etag: null } : null;
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    },

    async del(keys) {
      await Promise.all(
        keys.map(async (key) => {
          try {
            await rm(pathOf(key), { force: true });
          } catch (err) {
            console.warn(`[storage] delete ${key} failed:`, err instanceof Error ? err.message : err);
          }
        })
      );
    },

    async delStrict(keys) {
      // Every delete is waited for, then any failure is thrown: the caller keeps the batch queued and tries again.
      const results = await Promise.allSettled([...new Set(keys)].map((key) => rm(pathOf(key), { force: true })));
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map((failure) => failure.reason), `${failures.length} storage delete(s) failed`);
    },
  };
}

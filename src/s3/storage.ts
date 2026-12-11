import { createHash, createHmac } from "node:crypto";
import type { ObjectStorage } from "../ports.ts";

// S3-compatible object storage: a port of the PurrNet website's driver,
// which is deliberately
// zero-dependency: a compact SigV4 signer over global fetch, path-style
// addressing. The same code speaks to Backblaze B2, Cloudflare R2, Tigris,
// AWS S3 or any server that implements the protocol, so the provider is
// configuration. Keep the two files in step: a fix to signing or retrying
// belongs in both.

export interface S3Config {
  /** https://s3.eu-central-003.backblazeb2.com */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 300;

// B2 occasionally answers a valid request 403 with a body unrelated to the
// caller (seen in production). Every verb here is idempotent,
// so these get another attempt; a plain 403 is a verdict and does not.
const TRANSIENT_403_PATTERNS = [/storage class not supported/i];

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function toAmzDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function signingKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), "s3"), "aws4_request");
}

// RFC 3986 per path segment, "/" kept literal. An empty, "." or ".." segment
// is refused rather than encoded: fetch would normalise it away, so the
// request would address a different key than the one that was named and
// signed (at worst one under another project's prefix).
function encodeS3Key(key: string): string {
  const segments = key.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Invalid object storage key ${JSON.stringify(key)}`);
  }
  return segments
    .map((segment) =>
      encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    )
    .join("/");
}

const encodeQueryPart = (part: string) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// SigV4's canonical query string, which is also the one sent: every name and value encoded, sorted by name.
function canonicalQuery(query: [string, string][]): string {
  return query
    .map(([name, value]) => [encodeQueryPart(name), encodeQueryPart(value)])
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

// The text of the first <tag> in `xml`, entities decoded: S3's listings are flat enough for this.
function xmlText(xml: string, tag: string): string | undefined {
  const raw = xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1];
  return raw?.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, entity: string) => {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    if (entity[0] !== "#") return named[entity.toLowerCase()];
    return String.fromCodePoint(entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)));
  });
}

/** Pages of a key's versions read before erasure gives up (1000 per page). */
const MAX_VERSION_PAGES = 100;

// Undici does not reliably release a connection whose body was never read.
async function discard(response: Response): Promise<void> {
  if (!response.body || response.bodyUsed) return;
  try {
    await response.arrayBuffer();
  } catch {
    // A body error after the status is known changes nothing.
  }
}

// S3 errors are a wall of XML; Code and Message are the parts worth a log line.
async function errorSummary(response: Response): Promise<string> {
  try {
    const raw = await response.text();
    const code = raw.match(/<Code>([^<]*)<\/Code>/)?.[1];
    const message = raw.match(/<Message>([^<]*)<\/Message>/)?.[1];
    return ([code, message].filter(Boolean).join(": ") || raw.replace(/\s+/g, " ").trim()).slice(0, 300);
  } catch {
    return "<unreadable body>";
  }
}

async function isTransient(response: Response): Promise<boolean> {
  if (response.ok || response.status === 404) return false;
  if (response.status >= 500 || response.status === 429 || response.status === 408) return true;
  if (response.status !== 403) return false;
  const body = await response.clone().text().catch(() => "");
  return TRANSIENT_403_PATTERNS.some((pattern) => pattern.test(body));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** One version or delete marker of a key, as ListObjectVersions answers it. */
export interface ObjectVersion {
  key: string;
  versionId: string;
  /** ISO time. */
  lastModified: string;
  /** Bytes; 0 for a delete marker. */
  size: number;
  deleteMarker: boolean;
}

export interface S3Storage extends ObjectStorage {
  /** Creates the bucket if it does not exist. For local development and tests; production buckets are provisioned. */
  ensureBucket(): Promise<void>;
  /** Turns versioning on for the bucket. Tests only: it is how they get a bucket that keeps old versions, as B2's do. */
  ensureVersioning(): Promise<void>;
  /** The version ids of every version and delete marker of exactly `key`, as erasure lists them. */
  versionsOf(key: string): Promise<string[]>;
  /** As `ObjectStorage.delStrict`, always present here. */
  delStrict(keys: string[]): Promise<void>;
  /**
   * Every version and delete marker of every key under `prefix`, one page at a time, in the bucket's order. For the
   * one-off pass over old versions (`src/prune-versions.ts`) only. A page that fails throws (status only, never a key).
   */
  listVersions(prefix: string): AsyncGenerator<ObjectVersion[]>;
  /** Deletes exactly one version (or delete marker) of `key`. Missing is done; a failure throws (status only). */
  deleteVersion(key: string, versionId: string): Promise<void>;
}

export function createS3ObjectStorage(config: S3Config, doFetch: typeof fetch = fetch): S3Storage {
  const url = new URL(config.endpoint);

  /** One signed request (SigV4), retried on 5xx, throttling, network failure and the transient 403s above. */
  async function request(
    method: string,
    path: string,
    body: Buffer | undefined,
    extraHeaders: Record<string, string>,
    signal: AbortSignal | undefined,
    query: [string, string][] = [],
    attempt = 0
  ): Promise<Response> {
    signal?.throwIfAborted();
    const queryString = canonicalQuery(query);
    const payloadHash = sha256Hex(body ?? Buffer.alloc(0));
    const amzDate = toAmzDate(new Date());
    const dateStamp = amzDate.slice(0, 8);

    const headers: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      ...extraHeaders,
    };
    const signedNames = Object.keys(headers).sort();
    const canonicalHeaders = signedNames.map((h) => `${h}:${headers[h].trim()}\n`).join("");
    const signedHeaders = signedNames.join(";");
    const canonicalRequest = [method, path, queryString, canonicalHeaders, signedHeaders, payloadHash].join("\n");
    const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");
    const signature = hmac(signingKey(config.secretAccessKey, dateStamp, config.region), stringToSign).toString("hex");

    const requestHeaders: Record<string, string> = {
      ...headers,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    delete requestHeaders.host; // fetch sets it; it stays in the signature

    const retry = async () => {
      await sleep(RETRY_BASE_DELAY_MS * (attempt + 1), signal);
      return request(method, path, body, extraHeaders, signal, query, attempt + 1);
    };
    try {
      const response = await doFetch(`${url.origin}${path}${queryString ? `?${queryString}` : ""}`, {
        method,
        headers: requestHeaders,
        body: body ? new Uint8Array(body) : undefined,
        // Credentials are signed for this origin and go nowhere else.
        redirect: "error",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
          : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (attempt + 1 < MAX_ATTEMPTS && (await isTransient(response))) {
        await discard(response);
        return retry();
      }
      return response;
    } catch (err) {
      signal?.throwIfAborted();
      if (attempt + 1 < MAX_ATTEMPTS) return retry();
      throw err;
    }
  }

  const objectPath = (key: string) => `/${config.bucket}/${encodeS3Key(key)}`;
  // Thrown by erasure: the status only, never the key (a project and a player hash) or what S3 said about it.
  const deleteFailed = (status: number | string) => new Error(`storage delete failed (${status})`);

  /**
   * The version ids of every version and delete marker of exactly `key` (ListObjectVersions, prefix = key, every
   * page while the listing is still on that key). A provider that does not implement the listing (Cloudflare R2,
   * 501) keeps no versions: none.
   */
  async function versionsOf(key: string): Promise<string[]> {
    encodeS3Key(key);
    const ids: string[] = [];
    let marker: [string, string] | null = null;
    for (let page = 0; page < MAX_VERSION_PAGES; page++) {
      const query: [string, string][] = [["versions", ""], ["prefix", key]];
      if (marker) query.push(["key-marker", marker[0]], ["version-id-marker", marker[1]]);
      const response = await request("GET", `/${config.bucket}`, undefined, {}, undefined, query);
      if (!response.ok) {
        await discard(response);
        if (response.status === 501) return [];
        throw deleteFailed(response.status);
      }
      const xml = await response.text();
      for (const entry of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g)) {
        // The prefix also lists longer keys (`save2`, `save/x`): only the exact key's are its versions.
        const id = xmlText(entry[2], "VersionId");
        if (xmlText(entry[2], "Key") === key && id !== undefined) ids.push(id);
      }
      if (xmlText(xml, "IsTruncated") !== "true") return ids;
      const nextKey = xmlText(xml, "NextKeyMarker");
      // Keys are listed in order, the exact key first: once the next page starts at another key, none are left.
      if (nextKey !== key) return ids;
      marker = [nextKey, xmlText(xml, "NextVersionIdMarker") ?? ""];
    }
    throw deleteFailed("too many versions");
  }

  /**
   * Removes `key` for good. The plain DELETE is all a bucket without versioning needs; with versioning (Backblaze B2
   * keeps every old version after one) it only hides the content behind a delete marker, so every version and
   * marker of the key is then deleted by its id. Missing is done; anything else throws.
   */
  async function erase(key: string): Promise<void> {
    const plain = await request("DELETE", objectPath(key), undefined, {}, undefined);
    await discard(plain);
    if (!plain.ok && plain.status !== 404) throw deleteFailed(plain.status);
    for (const versionId of await versionsOf(key)) {
      const response = await request("DELETE", objectPath(key), undefined, {}, undefined, [["versionId", versionId]]);
      await discard(response);
      if (!response.ok && response.status !== 404) throw deleteFailed(response.status);
    }
  }

  return {
    describe: () => `s3:${url.hostname}/${config.bucket}`,

    async put(key, data, contentType = "application/octet-stream", options) {
      const response = await request("PUT", objectPath(key), data, { "content-type": contentType }, options?.signal);
      if (!response.ok) throw new Error(`storage put failed (${response.status}): ${await errorSummary(response)}`);
      await discard(response);
    },

    async get(key, options) {
      const response = await request("GET", objectPath(key), undefined, {}, options?.signal);
      if (response.status === 404) {
        await discard(response);
        return null;
      }
      if (!response.ok) throw new Error(`storage get failed (${response.status}): ${await errorSummary(response)}`);
      return Buffer.from(await response.arrayBuffer());
    },

    async head(key, options) {
      const response = await request("HEAD", objectPath(key), undefined, {}, options?.signal);
      await discard(response);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`storage head failed (${response.status})`);
      return { size: Number(response.headers.get("content-length") ?? 0), etag: response.headers.get("etag") };
    },

    async del(keys) {
      await Promise.all(
        keys.map(async (key) => {
          try {
            await erase(key);
          } catch (err) {
            // The key holds a project and a player hash; the log gets neither (erase's messages are status only).
            console.warn("[storage]", err instanceof Error && err.message.startsWith("storage delete failed") ? err.message : "delete failed");
          }
        })
      );
    },

    async delStrict(keys) {
      // Every delete is waited for even when one fails; the caller keeps the whole batch queued and tries again
      // (DELETE is idempotent). The thrown message names neither the key nor what S3 said about it.
      const results = await Promise.allSettled(
        [...new Set(keys)].map(async (key) => {
          try {
            await erase(key);
          } catch (err) {
            // A network failure's message may carry the URL, and with it the key: only erase's own pass through.
            throw err instanceof Error && err.message.startsWith("storage delete failed") ? err : deleteFailed("request failed");
          }
        })
      );
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map((failure) => failure.reason), `${failures.length} storage delete(s) failed`);
    },

    versionsOf,

    async *listVersions(prefix) {
      // Thrown as the status only: a body or a URL would carry keys (a project and a player hash).
      const listingFailed = (status: number | string) => new Error(`storage listing failed (${status})`);
      let marker: [string, string] | null = null;
      for (;;) {
        const query: [string, string][] = [["versions", ""], ["prefix", prefix]];
        if (marker) query.push(["key-marker", marker[0]], ["version-id-marker", marker[1]]);
        let response: Response;
        try {
          response = await request("GET", `/${config.bucket}`, undefined, {}, undefined, query);
        } catch {
          throw listingFailed("request failed");
        }
        if (!response.ok) {
          await discard(response);
          throw listingFailed(response.status);
        }
        const xml = await response.text();
        const page: ObjectVersion[] = [];
        for (const entry of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g)) {
          const key = xmlText(entry[2], "Key");
          const versionId = xmlText(entry[2], "VersionId");
          const lastModified = Date.parse(xmlText(entry[2], "LastModified") ?? "");
          const deleteMarker = entry[1] === "DeleteMarker";
          const size = deleteMarker ? 0 : Number(xmlText(entry[2], "Size") ?? "");
          // An entry read wrong could be deleted wrong: anything unreadable stops the listing.
          if (!key || !versionId || Number.isNaN(lastModified) || !Number.isSafeInteger(size) || size < 0) {
            throw listingFailed("unreadable entry");
          }
          page.push({ key, versionId, lastModified: new Date(lastModified).toISOString(), size, deleteMarker });
        }
        yield page;
        if (xmlText(xml, "IsTruncated") !== "true") return;
        const next: [string, string] = [xmlText(xml, "NextKeyMarker") ?? "", xmlText(xml, "NextVersionIdMarker") ?? ""];
        if (!next[0] || (marker && next[0] === marker[0] && next[1] === marker[1])) throw listingFailed("no next page");
        marker = next;
      }
    },

    async deleteVersion(key, versionId) {
      let response: Response;
      try {
        response = await request("DELETE", objectPath(key), undefined, {}, undefined, [["versionId", versionId]]);
      } catch {
        // A network failure's message (or an invalid key's) may carry the key.
        throw deleteFailed("request failed");
      }
      await discard(response);
      if (!response.ok && response.status !== 404) throw deleteFailed(response.status);
    },

    async ensureVersioning() {
      const body = Buffer.from(
        '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>'
      );
      const headers = { "content-md5": createHash("md5").update(body).digest("base64"), "content-type": "application/xml" };
      const response = await request("PUT", `/${config.bucket}`, body, headers, undefined, [["versioning", ""]]);
      if (!response.ok) throw new Error(`storage versioning failed (${response.status}): ${await errorSummary(response)}`);
      await discard(response);
    },

    async ensureBucket() {
      const response = await request("PUT", `/${config.bucket}`, undefined, {}, undefined);
      // 409: it exists already (and is ours).
      if (!response.ok && response.status !== 409) {
        throw new Error(`storage bucket create failed (${response.status}): ${await errorSummary(response)}`);
      }
      await discard(response);
    },
  };
}

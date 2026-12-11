// Calls to URLs a studio typed (cloud code endpoints, later webhooks): the one way this service reaches a host it
// does not know in advance. A URL from a studio is a server-side request forgery risk, so every rule fails closed:
//
// - https only, no credentials in the URL, port 443 or above 1024;
// - the name is resolved once and EVERY address it gives must be public (one private address refuses the call);
//   the connection then goes to that checked address and nowhere else (the socket's lookup is pinned to it), so a
//   name that answers differently a moment later (DNS rebinding) cannot point the call at this machine or the
//   private network. An address written in the URL is checked the same way;
// - the certificate is checked against the name, as for any https call;
// - redirects are never followed (the caller gets the 3xx as it came);
// - one deadline for the whole call, and the answer read no further than its cap.
//
// Errors carry a reason and a fixed message: never the URL, its query, a header or the body, since a studio's URL
// may hold a token. Only Node's standard library.

import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";

export const OUTBOUND_TIMEOUT_MS = 5_000;
export const OUTBOUND_MAX_BYTES = 256 * 1024;

export type OutboundRefusal =
  | "invalid_url"
  | "scheme"
  | "credentials"
  | "port"
  | "unresolvable"
  | "blocked_address"
  | "connect_failed"
  | "timeout"
  | "too_large";

const MESSAGES: Record<OutboundRefusal, string> = {
  invalid_url: "outbound: not a URL",
  scheme: "outbound: https only",
  credentials: "outbound: no credentials in the URL",
  port: "outbound: port 443 or above 1024 only",
  unresolvable: "outbound: the name did not resolve",
  blocked_address: "outbound: the name resolves to an address that is not public",
  connect_failed: "outbound: could not connect, or the certificate did not check out",
  timeout: "outbound: no answer in time",
  too_large: "outbound: the answer is too large",
};

export class OutboundError extends Error {
  readonly reason: OutboundRefusal;

  constructor(reason: OutboundRefusal) {
    super(MESSAGES[reason]);
    this.name = "OutboundError";
    this.reason = reason;
  }
}

export interface OutboundRequest {
  method: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** This call's deadline, when shorter than the helper's (which is the most any call gets). */
  timeoutMs?: number;
  /** This call's cap on the answer, when smaller than the helper's (which is the most any call gets). */
  maxBytes?: number;
}

export interface OutboundResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export type OutboundHttp = (request: OutboundRequest) => Promise<OutboundResponse>;

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Every address a name resolves to. */
export type Resolve = (host: string) => Promise<ResolvedAddress[]>;

export interface OutboundOptions {
  timeoutMs?: number;
  maxBytes?: number;
  /** Tests only: a fixed answer instead of the system resolver. */
  resolve?: Resolve;
  /** Tests only: lets the loopback test server through. Production always uses `isPublicAddress`. */
  isAllowed?: (address: string) => boolean;
  /** Tests only: the test certificate. Production trusts the system's roots. */
  ca?: string;
  /**
   * Local development (`PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS`, only on a backend that listens on this machine): this
   * machine may be reached too, over http or https. Every other rule stays.
   */
  localDevelopment?: boolean;
}

const systemResolve: Resolve = async (host) => {
  const answers = await dnsLookup(host, { all: true, verbatim: true });
  return answers.map((answer) => ({ address: answer.address, family: answer.family === 6 ? 6 : 4 }));
};

export function createOutboundHttp(options: OutboundOptions = {}): OutboundHttp {
  const timeoutMs = options.timeoutMs ?? OUTBOUND_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? OUTBOUND_MAX_BYTES;
  const resolve = options.resolve ?? systemResolve;
  const localDevelopment = options.localDevelopment === true;
  const isAllowed = options.isAllowed ?? (localDevelopment ? (a: string) => isPublicAddress(a) || isLoopbackAddress(a) : isPublicAddress);

  return async (request) => {
    const url = checkedUrl(request.url, localDevelopment);
    const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
    const port = url.port === "" ? (url.protocol === "http:" ? 80 : 443) : Number(url.port);

    // A call may ask for less than the helper allows, never more.
    const deadline = AbortSignal.timeout(Math.min(timeoutMs, request.timeoutMs ?? timeoutMs));
    const pinned = await withDeadline(pinAddress(host, resolve, isAllowed), deadline);
    return await send(url, port, pinned, request, { deadline, maxBytes: Math.min(maxBytes, request.maxBytes ?? maxBytes), ca: options.ca });
  };
}

/** What is wrong with a URL before anything is looked up (what a studio's settings are checked with on save), or null. */
export function outboundUrlProblem(
  raw: string,
  options: { localDevelopment?: boolean } = {}
): "invalid_url" | "scheme" | "credentials" | "port" | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "invalid_url";
  }
  // Plain http only to this machine, and only on a backend set up for local development (it listens on this machine
  // alone: config.ts refuses the setting anywhere else).
  const localHttp = options.localDevelopment === true && url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !localHttp) return "scheme";
  if (url.username !== "" || url.password !== "") return "credentials";
  if (url.port !== "") {
    const port = Number(url.port);
    if (!Number.isInteger(port) || port <= 1024 || port > 65535) return "port";
  }
  return null;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function checkedUrl(raw: string, localDevelopment: boolean): URL {
  const problem = outboundUrlProblem(raw, { localDevelopment });
  if (problem) throw new OutboundError(problem);
  return new URL(raw);
}

function isLoopbackAddress(address: string): boolean {
  return address === "::1" || (isIP(address) === 4 && address.startsWith("127."));
}

/**
 * The one address the call will use: every address of the name must be allowed, then the first is taken. Also the
 * egress proxy's (`src/proxy/egress-proxy.ts`): one set of rules for every connection this code makes for a studio.
 */
export async function pinAddress(host: string, resolve: Resolve, isAllowed: (address: string) => boolean): Promise<ResolvedAddress> {
  const literal = isIP(host);
  if (literal !== 0) {
    if (!isAllowed(host)) throw new OutboundError("blocked_address");
    return { address: host, family: literal === 6 ? 6 : 4 };
  }
  let answers: ResolvedAddress[];
  try {
    answers = await resolve(host);
  } catch {
    throw new OutboundError("unresolvable");
  }
  if (answers.length === 0) throw new OutboundError("unresolvable");
  for (const answer of answers) {
    if (!isAllowed(answer.address)) throw new OutboundError("blocked_address");
  }
  // Every address passed; IPv4 first when there is one (as Node's own lookup used to order them).
  return answers.find((a) => a.family === 4) ?? answers[0];
}

function withDeadline<T>(work: Promise<T>, deadline: AbortSignal): Promise<T> {
  if (deadline.aborted) return Promise.reject(new OutboundError("timeout"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new OutboundError("timeout"));
    deadline.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        deadline.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        deadline.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function send(
  url: URL,
  port: number,
  pinned: ResolvedAddress,
  request: OutboundRequest,
  options: { deadline: AbortSignal; maxBytes: number; ca: string | undefined },
): Promise<OutboundResponse> {
  // The socket asks this, and only this, for the name's address: it can only ever get the checked one.
  const lookup: LookupFunction = (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all) {
      (callback as unknown as (error: null, addresses: ResolvedAddress[]) => void)(null, [pinned]);
    } else {
      callback(null, pinned.address, pinned.family);
    }
  };

  return new Promise<OutboundResponse>((resolve, reject) => {
    let settled = false;
    const fail = (error: OutboundError) => {
      if (settled) return;
      settled = true;
      outgoing.destroy();
      reject(error);
    };
    const onAbort = () => fail(new OutboundError("timeout"));
    if (options.deadline.aborted) {
      reject(new OutboundError("timeout"));
      return;
    }

    const body = request.body === undefined ? undefined : typeof request.body === "string" ? Buffer.from(request.body) : Buffer.from(request.body);
    // http only ever reaches here for this machine in local development (checkedUrl).
    const outgoing = (url.protocol === "http:" ? httpRequest : httpsRequest)({
      host: url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname,
      servername: isIP(url.hostname) === 0 ? url.hostname : undefined,
      port,
      path: `${url.pathname}${url.search}`,
      method: request.method,
      headers: { ...request.headers, ...(body === undefined ? {} : { "content-length": String(body.byteLength) }) },
      lookup,
      agent: false,
      ca: options.ca,
      rejectUnauthorized: true,
    });
    options.deadline.addEventListener("abort", onAbort, { once: true });

    outgoing.on("error", () => fail(new OutboundError("connect_failed")));
    outgoing.on("response", (response: IncomingMessage) => {
      const declared = response.headers["content-length"];
      if (declared !== undefined && Number(declared) > options.maxBytes) {
        response.destroy();
        fail(new OutboundError("too_large"));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > options.maxBytes) {
          response.destroy();
          fail(new OutboundError("too_large"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("error", () => fail(new OutboundError("connect_failed")));
      response.on("end", () => {
        if (settled) return;
        settled = true;
        options.deadline.removeEventListener("abort", onAbort);
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) {
          if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(", ") : value;
        }
        resolve({ status: response.statusCode ?? 0, headers, body: Buffer.concat(chunks) });
      });
    });
    outgoing.end(body);
  });
}

// ---- Which addresses are public ----
//
// Fail closed: IPv4 is public unless it is in a special-purpose range; IPv6 is public only inside global unicast
// (2000::/3) and outside the special ranges there. Everything else, IPv4-mapped and NAT64 forms included (they can
// name a private IPv4 address), is not public.

const IPV4_BLOCKED: [number[], number][] = [
  [[0, 0, 0, 0], 8], // "this network"
  [[10, 0, 0, 0], 8], // private
  [[100, 64, 0, 0], 10], // carrier-grade NAT
  [[127, 0, 0, 0], 8], // loopback
  [[169, 254, 0, 0], 16], // link-local, cloud metadata
  [[172, 16, 0, 0], 12], // private
  [[192, 0, 0, 0], 24], // IETF protocol assignments
  [[192, 0, 2, 0], 24], // documentation
  [[192, 88, 99, 0], 24], // 6to4 relay anycast
  [[192, 168, 0, 0], 16], // private
  [[198, 18, 0, 0], 15], // benchmarking
  [[198, 51, 100, 0], 24], // documentation
  [[203, 0, 113, 0], 24], // documentation
  [[224, 0, 0, 0], 4], // multicast
  [[240, 0, 0, 0], 4], // reserved, broadcast
];

const IPV6_BLOCKED_IN_GLOBAL: [number[], number][] = [
  [[0x20, 0x01, 0x00, 0x00], 23], // IETF protocol assignments (Teredo among them)
  [[0x20, 0x01, 0x0d, 0xb8], 32], // documentation
  [[0x20, 0x02], 16], // 6to4: names an IPv4 address
  [[0x3f, 0xff], 20], // documentation
];

export function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) {
    const bytes = address.split(".").map(Number);
    return !IPV4_BLOCKED.some(([prefix, bits]) => inPrefix(bytes, prefix, bits));
  }
  if (kind === 6) {
    const bytes = ipv6Bytes(address);
    if (bytes === null) return false;
    if ((bytes[0] & 0xe0) !== 0x20) return false; // outside 2000::/3
    return !IPV6_BLOCKED_IN_GLOBAL.some(([prefix, bits]) => inPrefix(bytes, prefix, bits));
  }
  return false;
}

/** An address range (`10.0.0.0/16`, `2600:1f18::/36`, or one address), parsed once. */
export interface AddressRange {
  family: 4 | 6;
  bytes: number[];
  bits: number;
}

/** A range in CIDR form, or a single address (all its bits); null for anything else. */
export function parseAddressRange(text: string): AddressRange | null {
  const [address, bitsText, ...rest] = text.trim().split("/");
  if (rest.length > 0) return null;
  const family = isIP(address);
  if (family === 0) return null;
  const bytes = family === 4 ? address.split(".").map(Number) : ipv6Bytes(address);
  if (bytes === null) return null;
  const max = family === 4 ? 32 : 128;
  if (bitsText !== undefined && !/^\d{1,3}$/.test(bitsText)) return null;
  const bits = bitsText === undefined ? max : Number(bitsText);
  if (bits > max) return null;
  return { family: family === 4 ? 4 : 6, bytes, bits };
}

/** Whether an address is inside a range of its own family. */
export function inAddressRange(address: string, range: AddressRange): boolean {
  const family = isIP(address);
  if ((family === 4 ? 4 : family === 6 ? 6 : 0) !== range.family) return false;
  const bytes = family === 4 ? address.split(".").map(Number) : ipv6Bytes(address);
  return bytes !== null && inPrefix(bytes, range.bytes, range.bits);
}

function inPrefix(bytes: number[], prefix: number[], bits: number): boolean {
  for (let bit = 0; bit < bits; bit++) {
    const index = bit >> 3;
    const mask = 0x80 >> (bit & 7);
    if ((bytes[index] & mask) !== ((prefix[index] ?? 0) & mask)) return false;
  }
  return true;
}

/** The 16 bytes of an IPv6 address `isIP` accepted, or null for a form this does not read (a zone id). */
function ipv6Bytes(address: string): number[] | null {
  if (address.includes("%")) return null;
  let text = address;
  const tail: number[] = [];
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    tail.push(...v4[1].split(".").map(Number));
    text = text.slice(0, -v4[1].length) + "0:0";
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((group) => parseInt(group, 16)));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - rest.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...head, ...new Array<number>(halves.length === 2 ? missing : 0).fill(0), ...rest];
  const bytes = groups.flatMap((group) => [group >> 8, group & 0xff]);
  if (tail.length === 4) bytes.splice(12, 4, ...tail);
  return bytes.length === 16 ? bytes : null;
}

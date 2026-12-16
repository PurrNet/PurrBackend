// The egress proxy: the one way PurrNet-hosted code
// reaches anything. Hosted functions have a network route to this proxy and nowhere else, and they all share the same
// addresses, so the proxy cannot tell studios apart by address: each CONNECT carries its call's egress token
// (`src/hosting/egress.ts`), signed by the backend, and the token alone says what the tunnel may reach.
//
// - CONNECT only (anything else 405), with `Proxy-Authorization: Bearer et_...` (none or bad: 407);
// - to port 443 of a host name the token names, exactly (never an address, another port or a pattern: 403);
// - the proxy resolves the name itself, once, and EVERY address must be public and outside the refused ranges (the
//   VPC's, the proxy's own): the same rules and code as the backend's own calls to studios (`pinAddress`,
//   `isPublicAddress` in `src/outbound/http.ts`); the tunnel goes to that checked address and nowhere else;
// - caps per project (tunnels at once, new tunnels a minute, bytes both ways in a UTC month) and per call (bytes both
//   ways across its tunnels), so one studio cannot take the proxy's capacity, use it as a flood or run up our NAT bill;
//   a tunnel ends with its token; and caps on connections at once per source address and in all, before anything is
//   read, so connections that never become a tunnel cannot take the task either;
// - counts the month in a ledger every task shares (`EgressLedger`; DynamoDB in the hosting account), so a restart or a second task never starts a project's month again; a ledger that cannot be read
//   refuses new tunnels (503), never lets them through uncounted;
// - logs the project, host names, byte counts and refusals: never a token, never a byte of a tunnel (TLS is end to
//   end: it never sees a grant either).
//
// It holds the token's public key and nothing else of the backend's: no database of the backend's, no way to mint a
// token. Its one AWS permission is GetItem and UpdateItem on its own ledger table. Node's standard library only.

import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { randomBytes, type KeyObject } from "node:crypto";
import { egressPublicKeyFromHex, isEgressHost, readEgressToken, type EgressToken } from "../hosting/egress.ts";
import { createMemoryEgressLedger } from "../local/egress-ledger.ts";
import { inAddressRange, isPublicAddress, OutboundError, parseAddressRange, pinAddress, type AddressRange, type Resolve, type ResolvedAddress } from "../outbound/http.ts";
import type { EgressLedger } from "../ports.ts";
import { Resolver } from "node:dns/promises";

export const DEFAULT_PROXY_PORT = 47614;

export interface EgressLimits {
  /** Tunnels one project may hold open at once. */
  connectionsAtOnce: number;
  /** New tunnels one project may open a minute. */
  connectionsPerMinute: number;
  /** Bytes one call may move, both ways, across all its tunnels. */
  bytesPerCall: number;
  /**
   * Bytes one project's calls may move, both ways, across all its tunnels in a UTC month:
   * what every byte through the NAT costs us is bounded per project, not only per call. Counted in the shared ledger, so
   * it is the project's across every task and restart; tasks may pass it together by what they move between two
   * batches (`ledgerFlushMs`), each tunnel by at most its call's bytes.
   */
  bytesPerProjectPerMonth: number;
  /**
   * Connections one source address may hold to this task at once, tunnel or not yet.
   * Behind PrivateLink the source is the load balancer's address in each zone, so this keeps one zone's traffic from
   * taking the task; it is the task's own capacity, never split across tasks.
   */
  connectionsPerSource: number;
  /** Connections this task holds at once in all, tunnel or not yet: the task's own capacity, never split. */
  connectionsTotal: number;
  /** How long resolving and connecting may take. */
  connectTimeoutMs: number;
  /** A tunnel with nothing moving this long is closed. */
  idleTimeoutMs: number;
}

export const DEFAULT_EGRESS_LIMITS: EgressLimits = {
  connectionsAtOnce: 20,
  connectionsPerMinute: 300,
  // A call to the backend moves kilobytes. Split across tasks like the rest,
  // so with two tasks one tunnel moves at most 2 MiB: less than a player's largest file (5 MiB).
  bytesPerCall: 4 * 1024 * 1024,
  // About a million calls' worth of TLS to the backend (a handshake and a small request each): the free calls' month.
  bytesPerProjectPerMonth: 10 * 1024 * 1024 * 1024,
  // Far above what the projects' own caps let through (20 tunnels at once each, split across tasks), so these bind only
  // on connections that never become a tunnel, or on more projects than one task should carry.
  connectionsPerSource: 1_000,
  connectionsTotal: 2_000,
  connectTimeoutMs: 5_000,
  idleTimeoutMs: 30_000,
};

export interface EgressProxyOptions {
  /** The backend's egress public key: the only thing the proxy trusts. */
  publicKey: KeyObject;
  /** Addresses never connected to though public: the VPC's range, the proxy's own addresses. */
  refused?: AddressRange[];
  limits?: Partial<EgressLimits>;
  /**
   * Where each project's month is counted, shared by every task: required beyond this machine (`loadProxyConfig`). A
   * proxy without one counts in its own memory, right for one proxy on one machine.
   */
  ledger?: EgressLedger;
  /** How often what the tunnels moved is added to the ledger, in one batch per project. Also at close. */
  ledgerFlushMs?: number;
  /** How old a project's month total may be when a tunnel of the project opens; older is read again first. */
  ledgerRefreshMs?: number;
  now?: () => number;
  log?: (line: string) => void;
  /** Tests only: a fixed resolver instead of the system's. */
  resolve?: Resolve;
  /** Tests only: lets the loopback test server through. Production always uses `isPublicAddress`. */
  isAllowed?: (address: string) => boolean;
  /** Tests only: opens the upstream connection to the checked address. */
  dial?: (address: ResolvedAddress, port: number) => Socket;
}

const STATUS_TEXT: Record<number, string> = {
  403: "Forbidden",
  405: "Method Not Allowed",
  407: "Proxy Authentication Required",
  429: "Too Many Requests",
  502: "Bad Gateway",
  503: "Service Unavailable",
};

/** A batch every 5 s: what tasks may pass a month's budget by together is what they move in that time. */
export const DEFAULT_LEDGER_FLUSH_MS = 5_000;
/** A project's month total is read again when a tunnel opens and the one held is older than this. */
export const DEFAULT_LEDGER_REFRESH_MS = 15_000;

/** How long a stopping task's flush may keep trying when not told (`flushLedger`). */
export const DEFAULT_LEDGER_DRAIN_MS = 20_000;
/** Between two tries of a stopping task's flush while the ledger does not answer. */
const DRAIN_RETRY_MS = 250;
/** At most this many lines name what a stopping task could not add; the rest are counted in one more. */
const DRAIN_LOG_LINES = 50;

export type EgressProxy = Server & {
  /**
   * Adds what the tunnels moved to the ledger now and keeps at it, a failed batch sent again as it was, until nothing is
   * left to add or `timeoutMs` (wall clock; `DEFAULT_LEDGER_DRAIN_MS` when not told) has passed; what is left then is
   * logged by project, month and bytes. Answers whether everything was added. 0 sends once and waits for the answers.
   */
  flushLedger(timeoutMs?: number): Promise<boolean>;
};

/** One project's UTC month as this task knows it. */
interface MonthCount {
  projectId: string;
  month: string;
  /** The ledger's total when it last answered (every task's bytes, ours included up to our last batch). */
  shared: number;
  /** In a batch on its way to the ledger (`batch`'s bytes), or one that failed and is sent again as it was. */
  sending: number;
  /** That batch's number (`EgressBatch.seq`), kept with it until the ledger answers; 0 when there is none. */
  seq: number;
  /** The batch is on its way now (not only held after a failure). */
  inFlight: boolean;
  /** Counted here and not yet sent. */
  pending: number;
  /** When the ledger last answered for it (-Infinity: never, or its last batch failed). */
  answeredAt: number;
  reading: Promise<void> | null;
  told: boolean;
}

const usedOf = (count: MonthCount) => count.shared + count.sending + count.pending;

const TARGET_RE = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/;

/**
 * Asks the nameservers itself (the system's, or `servers`). Never `dns.lookup`: its few threads are shared by every
 * project and the ledger, and a studio's host whose nameserver does not answer would hold them all. Given up within
 * `connectTimeoutMs`.
 */
export function createResolve(servers?: string[]): Resolve {
  const resolver = new Resolver({ timeout: 1_000, tries: 2 });
  if (servers) resolver.setServers(servers);
  return async (host) => {
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    if (v4.status === "rejected" && v6.status === "rejected") throw v4.reason;
    return [
      ...(v4.status === "fulfilled" ? v4.value.map((address): ResolvedAddress => ({ address, family: 4 })) : []),
      ...(v6.status === "fulfilled" ? v6.value.map((address): ResolvedAddress => ({ address, family: 6 })) : []),
    ];
  };
}

export function createEgressProxy(options: EgressProxyOptions): EgressProxy {
  const limits: EgressLimits = { ...DEFAULT_EGRESS_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.log(line));
  const resolve = options.resolve ?? createResolve();
  const refused = options.refused ?? [];
  const publicOrTest = options.isAllowed ?? isPublicAddress;
  const isAllowed = (address: string) => publicOrTest(address) && !refused.some((range) => inAddressRange(address, range));
  const dial = options.dial ?? ((address: ResolvedAddress, port: number) => connect({ host: address.address, port, family: address.family }));
  const ledger = options.ledger ?? createMemoryEgressLedger();
  const flushMs = options.ledgerFlushMs ?? DEFAULT_LEDGER_FLUSH_MS;
  const refreshMs = options.ledgerRefreshMs ?? DEFAULT_LEDGER_REFRESH_MS;

  const open = new Map<string, number>();
  const minutes = new Map<string, { start: number; count: number }>();
  const bytes = new Map<string, { used: number; until: number }>();
  // Each project's UTC month, keyed by project and month: the ledger's total plus what this task counted since its last
  // batch. Counting here is the guard for tunnels in flight; the ledger is what every task and restart shares.
  const months = new Map<string, MonthCount>();
  // What a call moved is remembered until its token ends, then forgotten; a month's count once the month is over and
  // all of it reached the ledger.
  const sweep = setInterval(() => {
    const at = now();
    for (const [callId, entry] of bytes) if (entry.until <= at) bytes.delete(callId);
    for (const [project, window] of minutes) if (at - window.start >= 60_000) minutes.delete(project);
    const month = utcMonthOf(at);
    for (const [key, count] of months) if (count.month !== month && count.pending === 0 && count.sending === 0) months.delete(key);
  }, 30_000);
  sweep.unref();
  const batches = setInterval(() => void sendBatches(), flushMs);
  batches.unref();

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, (_req, res) => {
    res.writeHead(405, { connection: "close", "content-length": "0" }).end();
  });
  server.on("close", () => {
    clearInterval(sweep);
    clearInterval(batches);
    // The last tunnel has ended: what it moved goes to the ledger before the task does (proxy-main waits for its own
    // flush, with the stop's deadline; this one only starts it at once).
    void flushLedger();
  });
  server.on("clientError", (_err, socket) => socket.destroy());

  // The ledger's failures are logged at most once every 10 s, with how many more since: never one line each.
  let ledgerQuiet = { loggedAt: -Infinity, more: 0 };
  function ledgerFailed(what: string, err: unknown): void {
    const at = now();
    if (at - ledgerQuiet.loggedAt < 10_000) {
      ledgerQuiet.more++;
      return;
    }
    const message = err instanceof Error ? err.message : "unknown error";
    log(`[proxy] egress ledger ${what} failed: ${message}${ledgerQuiet.more > 0 ? ` (${ledgerQuiet.more} more failures since the last line)` : ""}`);
    ledgerQuiet = { loggedAt: at, more: 0 };
  }

  // This task's batches: its own random writer id, and one growing number for
  // every batch it makes, so the ledger counts a batch sent again after a lost answer once (`EgressBatch`).
  const writer = randomBytes(8).toString("hex");
  let lastSeq = 0;

  /**
   * Sends each project's month's batch: the one that failed, again as it was, or else the bytes counted since the last
   * one, as a new batch. One batch per project and month on its way at a time, so a later batch never overtakes an
   * earlier one. Settles once every batch on its way has answered (those another call sent included).
   */
  const sending = new Set<Promise<void>>();
  async function sendBatches(): Promise<void> {
    for (const count of months.values()) {
      if (count.inFlight) continue;
      if (count.sending === 0) {
        if (count.pending === 0) continue;
        count.sending = count.pending;
        count.pending = 0;
        count.seq = ++lastSeq;
      }
      const batch = { writer, seq: count.seq };
      count.inFlight = true;
      const send = ledger.add(count.projectId, count.month, count.sending, batch).then(
        (total) => {
          count.inFlight = false;
          count.sending = 0;
          count.seq = 0;
          // A month's total only grows: an answer older than one already held never lowers it.
          count.shared = Math.max(count.shared, total);
          count.answeredAt = now();
        },
        (err) => {
          // Kept as it was (its bytes, its number) and sent again: it may have been counted with its answer lost, and the
          // ledger counts it once. Until the ledger answers, new tunnels read it first and so are refused while it cannot
          // be reached.
          count.inFlight = false;
          count.answeredAt = -Infinity;
          ledgerFailed("add", err);
        }
      );
      sending.add(send);
      void send.finally(() => sending.delete(send));
    }
    await Promise.all([...sending]);
  }

  const unsent = () => [...months.values()].filter((count) => count.pending > 0 || count.sending > 0);

  /**
   * A stopping task's flush: batches until nothing is left to add or `timeoutMs` (wall clock, not `now`: a deadline, never
   * a month) has passed, then what could not be added is logged by project, month and bytes, so it can be put right by
   * hand. A task killed before (ECS stops it 30 s after SIGTERM) loses what it counted since its last batch.
   */
  async function flushLedger(timeoutMs: number = DEFAULT_LEDGER_DRAIN_MS): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      await sendBatches();
      const left = unsent();
      if (left.length === 0) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        for (const count of left.slice(0, DRAIN_LOG_LINES)) {
          log(`[proxy] egress ledger: not added before the deadline: project=${count.projectId} month=${count.month} bytes=${count.pending + count.sending}`);
        }
        if (left.length > DRAIN_LOG_LINES) log(`[proxy] egress ledger: and ${left.length - DRAIN_LOG_LINES} more project months not added`);
        return false;
      }
      // A batch that failed waits a moment before it is sent again; bytes counted while one was on its way go at once.
      // Unref'd: the wait never keeps a process alive by itself.
      if (left.every((count) => count.sending > 0)) await new Promise((resolve) => setTimeout(resolve, Math.min(DRAIN_RETRY_MS, remaining)).unref());
    }
  }

  /** The project's month as the ledger has it, read again when what this task holds is older than `refreshMs`. */
  async function freshMonth(project: string, at: number): Promise<MonthCount> {
    const count = monthOf(project, at);
    if (at - count.answeredAt < refreshMs && refreshMs > 0) return count;
    count.reading ??= ledger
      .read(count.projectId, count.month)
      .then((total) => {
        count.shared = Math.max(count.shared, total);
        count.answeredAt = now();
      })
      .finally(() => (count.reading = null));
    await count.reading;
    return count;
  }

  // Connections at once, per source address and in all, counted from the first byte of TCP, before any request is read:
  // a caller who never sends a token, or opens many, holds a bounded share of the task.
  const bySource = new Map<string, number>();
  let total = 0;
  // A flood of refusals is logged once per reason every 10 s, with how many were refused since: never one line each.
  const quiet = new Map<string, { loggedAt: number; refused: number }>();
  function refuseConnection(socket: Socket, why: "per_source" | "total", source: string, limit: number): void {
    const at = now();
    const seen = quiet.get(why);
    if (!seen || at - seen.loggedAt >= 10_000) {
      const since = seen ? seen.refused : 0;
      log(`[proxy] refused connection ${why} source=${source} limit=${limit}${since > 0 ? ` (${since} more refused since the last line)` : ""}`);
      quiet.set(why, { loggedAt: at, refused: 0 });
    } else {
      seen.refused++;
    }
    socket.on("error", () => {});
    socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    socket.destroySoon();
  }
  server.on("connection", (socket: Socket) => {
    const source = socket.remoteAddress ?? "unknown";
    if (total >= limits.connectionsTotal) return refuseConnection(socket, "total", source, limits.connectionsTotal);
    if ((bySource.get(source) ?? 0) >= limits.connectionsPerSource) {
      return refuseConnection(socket, "per_source", source, limits.connectionsPerSource);
    }
    total++;
    bySource.set(source, (bySource.get(source) ?? 0) + 1);
    socket.once("close", () => {
      total--;
      const left = (bySource.get(source) ?? 1) - 1;
      if (left > 0) bySource.set(source, left);
      else bySource.delete(source);
    });
  });

  /** The project's count for the UTC month `at` is in, as this task holds it. */
  function monthOf(project: string, at: number): MonthCount {
    const month = utcMonthOf(at);
    const key = `${project}\n${month}`;
    let entry = months.get(key);
    if (!entry) {
      entry = { projectId: project, month, shared: 0, sending: 0, seq: 0, inFlight: false, pending: 0, answeredAt: -Infinity, reading: null, told: false };
      months.set(key, entry);
    }
    return entry;
  }

  /** Said once per project and month on each task, when its budget runs out: the limit, and when it comes back. */
  function monthUsedUp(project: string, entry: { told: boolean }, at: number): void {
    if (entry.told) return;
    entry.told = true;
    log(
      `[proxy] project=${project} used its monthly egress budget of ${limits.bytesPerProjectPerMonth} bytes; ` +
        `its tunnels are refused until ${nextUtcMonth(at)}`
    );
  }

  function refuse(socket: Duplex, status: number, why: string, host: string | null, project?: string): void {
    log(`[proxy] refused ${status} ${why}${project ? ` project=${project}` : ""}${host ? ` host=${host}` : ""}`);
    const challenge = status === 407 ? "Proxy-Authenticate: Bearer\r\n" : "";
    socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\n${challenge}Connection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  server.on("connect", (req: IncomingMessage, client: Duplex, head: Buffer) => {
    client.on("error", () => {});
    void handle(req, client, head).catch(() => {
      if (!client.destroyed) refuse(client, 502, "error", null);
    });
  });

  async function handle(req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    // Who first: nothing about the target is looked at for a caller without a token.
    const auth = req.headers["proxy-authorization"];
    const bearer = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : null;
    const token = bearer === null ? null : readEgressToken(options.publicKey, bearer, now());
    if (!token) return refuse(client, 407, "token", null);

    const target = TARGET_RE.exec(req.url ?? "");
    const host = target ? target[1].toLowerCase() : null;
    if (!target || !host || !isEgressHost(host) || isIP(host) !== 0) return refuse(client, 403, "target", null);
    if (Number(target[2]) !== 443) return refuse(client, 403, "port", host);
    if (!token.hosts.includes(host)) return refuse(client, 403, "host_not_in_token", host);

    const project = token.projectId;
    const at = now();
    const call = bytes.get(token.callId);
    if (call && call.used >= limits.bytesPerCall) return refuse(client, 429, "call_bytes", host);
    // Fail closed: with no total from the shared ledger the project's month is unknown, so no new tunnel opens. Tunnels
    // already open go on, counted here (and held to the budget) until the ledger takes their bytes.
    let month: MonthCount;
    try {
      month = await freshMonth(project, at);
    } catch (err) {
      ledgerFailed("read", err);
      return refuse(client, 503, "egress_ledger_unavailable", host, project);
    }
    if (client.destroyed) return;
    if (usedOf(month) >= limits.bytesPerProjectPerMonth) {
      monthUsedUp(project, month, at);
      return refuse(client, 429, "project_month_bytes", host, project);
    }
    if ((open.get(project) ?? 0) >= limits.connectionsAtOnce) return refuse(client, 429, "at_once", host, project);
    const window = minutes.get(project);
    if (window && at - window.start < 60_000) {
      if (window.count >= limits.connectionsPerMinute) return refuse(client, 429, "per_minute", host, project);
      window.count++;
    } else {
      minutes.set(project, { start: at, count: 1 });
    }

    open.set(project, (open.get(project) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = (open.get(project) ?? 1) - 1;
      if (left > 0) open.set(project, left);
      else open.delete(project);
    };
    client.once("close", release);

    let address: ResolvedAddress;
    try {
      address = await withTimeout(pinAddress(host, resolve, isAllowed), limits.connectTimeoutMs);
    } catch (err) {
      release();
      if (err instanceof OutboundError && err.reason === "blocked_address") return refuse(client, 403, "blocked_address", host);
      return refuse(client, 502, "unresolvable", host);
    }
    if (client.destroyed) return release();

    const upstream = dial(address, 443);
    upstream.setTimeout(limits.connectTimeoutMs, () => upstream.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        upstream.once("connect", resolve);
        upstream.once("error", reject);
        upstream.once("close", () => reject(new Error("closed")));
      });
    } catch {
      upstream.destroy();
      release();
      if (!client.destroyed) refuse(client, 502, "connect_failed", host);
      return;
    }
    upstream.on("error", () => {});
    upstream.setTimeout(limits.idleTimeoutMs, () => upstream.destroy());
    // A CONNECT's socket is always a net.Socket (`Duplex` only in the event's type).
    (client as Socket).setTimeout(limits.idleTimeoutMs, () => client.destroy());

    tunnelOpen(client, upstream, head, token, host, address.address, release);
  }

  function tunnelOpen(client: Duplex, upstream: Socket, head: Buffer, token: EgressToken, host: string, address: string, release: () => void): void {
    const entry = bytes.get(token.callId) ?? { used: 0, until: token.expiresAt };
    bytes.set(token.callId, entry);
    let up = 0;
    let down = 0;
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      clearTimeout(expiry);
      client.destroy();
      upstream.destroy();
      release();
      log(`[proxy] tunnel project=${token.projectId} host=${host} address=${address} up=${up} down=${down}`);
    };
    // The tunnel lives no longer than its token.
    const expiry = setTimeout(end, Math.max(0, token.expiresAt - now()));
    expiry.unref();
    const count = (n: number) => {
      const at = now();
      const month = monthOf(token.projectId, at);
      entry.used += n;
      month.pending += n;
      if (usedOf(month) > limits.bytesPerProjectPerMonth) {
        monthUsedUp(token.projectId, month, at);
        end();
      } else if (entry.used > limits.bytesPerCall) {
        end();
      }
    };

    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) {
      up += head.length;
      count(head.length);
      // Paused before its "data" handler is added, the caller stays paused until the far end drains.
      if (!done && !upstream.write(head)) client.pause();
    }
    // Each side is read only as fast as the other takes it: a write that answers false is
    // buffered past the socket's mark, so the side it came from pauses until the other drains. Without it a side that
    // reads slowly made the task hold all the other sent, up to the call's byte budget for every tunnel at once.
    client.on("data", (chunk: Buffer) => {
      up += chunk.length;
      count(chunk.length);
      if (!done && !upstream.write(chunk)) client.pause();
    });
    upstream.on("data", (chunk: Buffer) => {
      down += chunk.length;
      count(chunk.length);
      if (!done && !client.write(chunk)) upstream.pause();
    });
    upstream.on("drain", () => client.resume());
    client.on("drain", () => upstream.resume());
    client.on("close", end);
    upstream.on("close", end);
    client.on("end", end);
    upstream.on("end", end);
  }

  return Object.assign(server, { flushLedger });
}

/** The UTC month a time is in, `YYYY-MM`. */
function utcMonthOf(at: number): string {
  return new Date(at).toISOString().slice(0, 7);
}

/** When the UTC month after the one `at` is in starts. */
function nextUtcMonth(at: number): string {
  const date = new Date(at);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString();
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new OutboundError("timeout")), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export interface ProxyConfig {
  host: string;
  port: number;
  publicKey: KeyObject;
  refused: AddressRange[];
  /** This task's share of each project's and call's budget (`partitionLimits`). */
  limits: EgressLimits;
  /** The shared ledger's DynamoDB table (`src/aws/egress-ledger.ts`); null counts the month in this task's memory. */
  ledger: { table: string; region: string } | null;
}

/** The most proxy tasks one budget is split across: far above the two that run. */
const MAX_PROXY_TASKS = 64;

/**
 * One task's share of the budget when `tasks` proxies run behind one load balancer: each counts
 * only what passes through it, so each enforces the budget divided by the task count, rounded down (never below one
 * tunnel), and all of them together never pass the budget. Uneven spreading only makes it stricter. A month's bytes
 * counted in the shared ledger (`sharedMonth`) are every task's already: never split.
 */
export function partitionLimits(limits: EgressLimits, tasks: number, sharedMonth = false): EgressLimits {
  const share = (n: number) => Math.max(1, Math.floor(n / tasks));
  return {
    ...limits,
    connectionsAtOnce: share(limits.connectionsAtOnce),
    connectionsPerMinute: share(limits.connectionsPerMinute),
    bytesPerCall: share(limits.bytesPerCall),
    bytesPerProjectPerMonth: sharedMonth ? limits.bytesPerProjectPerMonth : share(limits.bytesPerProjectPerMonth),
  };
}

const TABLE_RE = /^[A-Za-z0-9_.-]{3,255}$/;
const REGION_RE = /^[a-z]{2}(-[a-z]+)+-[0-9]{1,2}$/;

/**
 * The proxy's settings, refused at start when anything is wrong:
 *   PURR_PROXY_EGRESS_PUBLIC_KEY  required: the backend's egress public key, 32 bytes in hex (npm run egress-key)
 *   PURR_PROXY_HOST               default 127.0.0.1; PURR_PROXY_PORT default 47614
 *   PURR_PROXY_REFUSED_RANGES     ranges never connected to though public (the VPC's, the proxy's own), comma separated
 *   PURR_PROXY_TASKS              how many proxy tasks run behind the load balancer (1-64): each enforces its share of
 *                                 the budget; required when the host is not loopback, default 1 on loopback
 *   PURR_PROXY_LEDGER_TABLE       the DynamoDB table every task counts each project's month in (with
 *   PURR_PROXY_LEDGER_REGION      its region), through the ECS task role; required when the host is not loopback
 * The backend's seed (PURR_BACKEND_EGRESS_KEY) in the proxy's environment stops the start: the proxy never mints.
 */
export function loadProxyConfig(env: Record<string, string | undefined>): ProxyConfig {
  if (env.PURR_BACKEND_EGRESS_KEY?.trim()) {
    throw new Error("PURR_BACKEND_EGRESS_KEY is set: the proxy must hold only the public key (PURR_PROXY_EGRESS_PUBLIC_KEY), never the seed");
  }
  const hex = env.PURR_PROXY_EGRESS_PUBLIC_KEY?.trim();
  if (!hex) throw new Error("PURR_PROXY_EGRESS_PUBLIC_KEY is required: the backend's egress public key (npm run egress-key)");
  let publicKey: KeyObject;
  try {
    publicKey = egressPublicKeyFromHex(hex);
  } catch {
    throw new Error("PURR_PROXY_EGRESS_PUBLIC_KEY must be 32 bytes in hex");
  }
  const refused: AddressRange[] = [];
  const ranges = env.PURR_PROXY_REFUSED_RANGES?.trim();
  if (ranges) {
    for (const text of ranges.split(",")) {
      const range = parseAddressRange(text);
      if (!range) throw new Error("PURR_PROXY_REFUSED_RANGES must be addresses or ranges (10.0.0.0/16), comma separated");
      refused.push(range);
    }
  }
  const port = Number(env.PURR_PROXY_PORT?.trim() || DEFAULT_PROXY_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PURR_PROXY_PORT must be a port number");
  const host = env.PURR_PROXY_HOST?.trim() || "127.0.0.1";
  const loopback = host === "127.0.0.1" || host === "::1";
  const tasksText = env.PURR_PROXY_TASKS?.trim();
  // Beyond this machine more than one task may run: how many share the budget is said, never guessed as one.
  if (!tasksText && !loopback) {
    throw new Error("PURR_PROXY_TASKS is required when the proxy listens beyond this machine: how many proxy tasks share each project's budget");
  }
  const tasks = tasksText ? Number(tasksText) : 1;
  if (!/^[0-9]{1,2}$/.test(tasksText ?? "1") || !Number.isInteger(tasks) || tasks < 1 || tasks > MAX_PROXY_TASKS) {
    throw new Error(`PURR_PROXY_TASKS must be a whole number from 1 to ${MAX_PROXY_TASKS}`);
  }
  // Beyond this machine the month is counted where every task and every restart sees it:
  // in memory a restart would start each project's month again.
  const table = env.PURR_PROXY_LEDGER_TABLE?.trim();
  if (!table && !loopback) {
    throw new Error("PURR_PROXY_LEDGER_TABLE is required when the proxy listens beyond this machine: the table every task counts each project's month in");
  }
  let ledger: ProxyConfig["ledger"] = null;
  if (table) {
    if (!TABLE_RE.test(table)) throw new Error("PURR_PROXY_LEDGER_TABLE must be a DynamoDB table name (3-255 of A-Z a-z 0-9 _ . -)");
    const region = env.PURR_PROXY_LEDGER_REGION?.trim();
    if (!region || !REGION_RE.test(region)) throw new Error("PURR_PROXY_LEDGER_REGION is required with PURR_PROXY_LEDGER_TABLE: the table's region (us-east-1)");
    ledger = { table, region };
  }
  return { host, port, publicKey, refused, limits: partitionLimits(DEFAULT_EGRESS_LIMITS, tasks, ledger !== null), ledger };
}

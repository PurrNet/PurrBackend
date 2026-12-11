import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";

// The smallest Valkey (Redis protocol, RESP2) client this service needs: one
// connection, commands answered in order, nothing else. Written here rather
// than taken from npm because a client library is a large dependency for a
// handful of commands, and every dependency is one more thing that could be
// compromised. It is used for rate limits, which fall back to
// the per-process limiter whenever this fails, and for the hosted calls open
// now, which refuse instead. It never retries: a command that cannot be
// answered quickly is an error.

export type RespValue = string | number | null | RespValue[] | RespError;

export class RespError extends Error {}

export class ValkeyUnavailableError extends Error {
  override name = "ValkeyUnavailableError";
  /** The message as a code (connect_timed_out): every message here is a fixed text, never a value or a reply. */
  readonly code: string;

  constructor(message: string) {
    super(message);
    this.code = message.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  }
}

export interface ValkeyOptions {
  /** redis:// or rediss:// URL: user, password and database number are read from it. */
  url: string;
  /** verify: TLS with a checked certificate. no-verify: encrypted, unchecked. off: plain. */
  tls: "verify" | "no-verify" | "off";
  commandTimeoutMs?: number;
  connectTimeoutMs?: number;
}

export interface ValkeyClient {
  command(args: string[]): Promise<RespValue>;
  close(): void;
  describe(): string;
}

/** A command waiting longer than this is answered with an error, and the connection is dropped. */
const DEFAULT_COMMAND_TIMEOUT_MS = 500;
const DEFAULT_CONNECT_TIMEOUT_MS = 2_000;
/** Commands in flight on one connection. Past this a caller is refused at once rather than queued. */
const MAX_PENDING = 2_000;
/** No answer to anything we send is near this; a bigger one is a broken or hostile server. */
const MAX_REPLY_BYTES = 1024 * 1024;

function encode(args: string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
  for (const arg of args) {
    const bytes = Buffer.from(arg, "utf8");
    parts.push(Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from("\r\n"));
  }
  return Buffer.concat(parts);
}

/**
 * Reads one RESP2 value at `offset`. Returns the value and where the next one
 * starts, or null when the buffer does not hold all of it yet.
 */
export function parseReply(buffer: Buffer, offset = 0): { value: RespValue; next: number } | null {
  if (offset >= buffer.length) return null;
  const lineEnd = buffer.indexOf("\r\n", offset);
  if (lineEnd === -1) {
    if (buffer.length - offset > MAX_REPLY_BYTES) throw new ValkeyUnavailableError("reply line too long");
    return null;
  }
  const type = String.fromCharCode(buffer[offset]);
  const line = buffer.toString("utf8", offset + 1, lineEnd);
  const after = lineEnd + 2;
  switch (type) {
    case "+":
      return { value: line, next: after };
    case "-":
      return { value: new RespError(line), next: after };
    case ":": {
      const n = Number(line);
      if (!Number.isSafeInteger(n)) throw new ValkeyUnavailableError("bad integer reply");
      return { value: n, next: after };
    }
    case "$": {
      const length = Number(line);
      if (length === -1) return { value: null, next: after };
      if (!Number.isInteger(length) || length < 0 || length > MAX_REPLY_BYTES) {
        throw new ValkeyUnavailableError("bad bulk reply");
      }
      if (buffer.length < after + length + 2) return null;
      return { value: buffer.toString("utf8", after, after + length), next: after + length + 2 };
    }
    case "*": {
      const count = Number(line);
      if (count === -1) return { value: null, next: after };
      if (!Number.isInteger(count) || count < 0 || count > 1024) throw new ValkeyUnavailableError("bad array reply");
      const items: RespValue[] = [];
      let at = after;
      for (let i = 0; i < count; i++) {
        const item = parseReply(buffer, at);
        if (!item) return null;
        items.push(item.value);
        at = item.next;
      }
      return { value: items, next: at };
    }
    default:
      throw new ValkeyUnavailableError("unknown reply type");
  }
}

type Pending = { resolve: (value: RespValue) => void; reject: (err: Error) => void; timer: NodeJS.Timeout };

export function createValkeyClient(options: ValkeyOptions): ValkeyClient {
  const url = new URL(options.url);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port || 6379);
  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const database = url.pathname.replace(/^\//, "");
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  let socket: Socket | null = null;
  let ready: Promise<Socket> | null = null;
  let buffer: Buffer = Buffer.alloc(0);
  const pending: Pending[] = [];
  let closed = false;

  function failAll(err: Error) {
    for (const p of pending.splice(0)) {
      clearTimeout(p.timer);
      p.reject(err);
    }
  }

  function drop(err: Error) {
    // The reply stream can no longer be matched to requests: start over on the next command.
    socket?.destroy();
    socket = null;
    ready = null;
    buffer = Buffer.alloc(0);
    failAll(err);
  }

  function onData(chunk: Buffer) {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    try {
      for (;;) {
        const reply = parseReply(buffer);
        if (!reply) break;
        buffer = buffer.subarray(reply.next);
        const p = pending.shift();
        if (!p) return drop(new ValkeyUnavailableError("unexpected reply"));
        clearTimeout(p.timer);
        p.resolve(reply.value);
      }
    } catch (err) {
      drop(err instanceof Error ? err : new ValkeyUnavailableError("bad reply"));
    }
  }

  function send(target: Socket, args: string[]): Promise<RespValue> {
    if (pending.length >= MAX_PENDING) return Promise.reject(new ValkeyUnavailableError("too many commands in flight"));
    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(() => drop(new ValkeyUnavailableError("command timed out")), commandTimeoutMs);
      pending.push({ resolve, reject, timer });
      target.write(encode(args));
    });
  }

  function open(): Promise<Socket> {
    ready ??= new Promise<Socket>((resolve, reject) => {
      const s =
        options.tls === "off"
          ? connectTcp({ host, port })
          : connectTls({ host, port, servername: host, rejectUnauthorized: options.tls === "verify" });
      const connectTimer = setTimeout(() => {
        s.destroy();
        reject(new ValkeyUnavailableError("connect timed out"));
      }, connectTimeoutMs);
      s.setNoDelay(true);
      s.on("data", onData);
      // Never echo the error's text: it can carry the address, and logs are read by people.
      s.on("error", () => {
        clearTimeout(connectTimer);
        reject(new ValkeyUnavailableError("connection error"));
        if (socket === s) drop(new ValkeyUnavailableError("connection error"));
      });
      s.on("close", () => {
        clearTimeout(connectTimer);
        reject(new ValkeyUnavailableError("connection closed"));
        if (socket === s) drop(new ValkeyUnavailableError("connection closed"));
      });
      s.once(options.tls === "off" ? "connect" : "secureConnect", async () => {
        clearTimeout(connectTimer);
        socket = s;
        try {
          if (password) {
            const auth = await send(s, username ? ["AUTH", username, password] : ["AUTH", password]);
            if (auth instanceof RespError) throw new ValkeyUnavailableError("authentication refused");
          }
          if (database && database !== "0") {
            const selected = await send(s, ["SELECT", database]);
            if (selected instanceof RespError) throw new ValkeyUnavailableError("database refused");
          }
          resolve(s);
        } catch (err) {
          drop(err instanceof Error ? err : new ValkeyUnavailableError("handshake failed"));
          reject(err);
        }
      });
    });
    // A failed connect is forgotten so the next command tries again.
    ready.catch(() => {
      ready = null;
    });
    return ready;
  }

  return {
    async command(args) {
      if (closed) throw new ValkeyUnavailableError("client closed");
      const s = await open();
      return send(s, args);
    },
    close() {
      closed = true;
      drop(new ValkeyUnavailableError("client closed"));
    },
    describe() {
      // Host and port only: never the user or password.
      return `valkey ${host}:${port}${database && database !== "0" ? `/${database}` : ""} (tls ${options.tls})`;
    },
  };
}

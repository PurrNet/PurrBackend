import { createServer, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { internalErrorMessage, type App, type SupportContact } from "./app.ts";

/** How long a request's headers, and the whole request, may take to arrive (see `startServer`). */
export const SERVER_HEADERS_TIMEOUT_MS = 20_000;
export const SERVER_REQUEST_TIMEOUT_MS = 180_000;
/**
 * How long an answer's body may take to leave, from its headers: past it the connection is cut and the body cancelled
 * (so a client that stops reading never holds its download's memory for good). 150 s
 * sends the largest file (5 MiB) at 35 KB/s, the slow mobile link the upload deadline allows (`Limits.fileBodyReadMs`).
 */
export const SERVER_SEND_TIMEOUT_MS = 150_000;

export interface RunningServer {
  server: Server;
  /**
   * Stops taking connections and lets the requests already running finish, for at most `drainMs`; then closes
   * every connection left. Resolves once none is open. An idle keep-alive connection is closed at once, and one
   * whose request finishes during the drain is closed as soon as it is idle, so no new request starts on it.
   */
  stop(drainMs: number): Promise<void>;
}

/**
 * The client address the proxy's header gives, or null when it gives none that is an address. A list (X-Forwarded-For)
 * is read from its last entry, the one the proxy appended: every entry before it is the client's own text, and taken as
 * the address it would give each request a rate-limit key of its choosing. A header sent twice is read the same way.
 */
export function forwardedAddress(value: string | string[] | undefined): string | null {
  const joined = Array.isArray(value) ? value.join(",") : value;
  const last = joined?.split(",").at(-1)?.trim();
  return last && isIP(last) !== 0 ? last : null;
}

/**
 * Writes a response body chunk by chunk, waiting for `drain` when the socket is full. A client that goes away cancels
 * the body (a download stops being read from storage); a body that fails part way destroys the connection, so the
 * client sees it cut off and never a complete answer. What `stream.pipeline` did, without the AbortController it
 * creates and aborts for every response: each abort builds a DOMException with a stack trace, about 3% of the
 * backend's CPU in a stress run (test/server.test.ts, "answering a request aborts nothing").
 */
export async function writeBody(body: ReadableStream<Uint8Array>, res: ServerResponse, sendTimeoutMs = SERVER_SEND_TIMEOUT_MS): Promise<void> {
  const reader = body.getReader();
  let gone = false;
  let wake: (() => void) | null = null;
  const onClose = () => {
    if (res.writableFinished) return;
    gone = true;
    wake?.();
    reader.cancel().catch(() => {});
  };
  res.once("close", onClose);
  // Not taken in time: cut off. The close that follows cancels the body (`onClose`), which lets go of what it holds.
  const deadline = setTimeout(() => {
    if (!res.writableFinished) res.destroy();
  }, sendTimeoutMs);
  deadline.unref();
  // Kept past `end()`: what is still queued for the socket counts too, until the response is closed.
  res.once("close", () => clearTimeout(deadline));
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || gone) break;
      if (!res.write(value)) {
        let onDrain!: () => void;
        await new Promise<void>((resolve) => {
          wake = resolve;
          onDrain = resolve;
          res.once("drain", onDrain);
        });
        // Woken by the client going away instead: the drain listener is still there.
        res.off("drain", onDrain);
        wake = null;
        if (gone) break;
      }
    }
    if (!gone) res.end();
  } catch (err) {
    // Part of the body is out: an error answer now would be appended to it. Cut the connection instead.
    res.destroy(err instanceof Error ? err : new Error("response body failed"));
    reader.cancel().catch(() => {});
  } finally {
    res.off("close", onClose);
  }
}

/** Serves `app` over HTTP. Resolves once the port is bound. `support` as in `AppDeps.support` (not said: "operator"). */
export function startServer(
  app: App,
  options: { port: number; host: string; clientIpHeader?: string | null; support?: SupportContact; sendTimeoutMs?: number },
): Promise<RunningServer> {
  const failureMessage = internalErrorMessage(options.support === "purrnet" ? "purrnet" : "operator");
  let running = 0;
  let stopping = false;
  let drained: (() => void) | null = null;
  const server = createServer(async (req, res) => {
    running++;
    // Heard from the request's arrival: a client that goes away while the app still works on its
    // answer closes the response before `writeBody` listens, and the place a download holds would never be given back.
    let closed = false;
    res.once("close", () => {
      closed = true;
      running--;
      if (!stopping) return;
      // A connection whose request just finished must not carry another one.
      server.closeIdleConnections();
      if (running === 0) drained?.();
    });
    // While stopping, a request that still arrives on an open connection is answered, and its connection closed.
    if (stopping) res.shouldKeepAlive = false;
    // Until the request is built, a failure is the request's (a malformed header or URL); after, it is ours.
    let built = false;
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) for (const v of value) headers.append(name, v);
        else if (value !== undefined) headers.set(name, value);
      }
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      // A fixed origin: the Host header is the client's, and taken into the URL it could change the path the app runs
      // (`Host: x/api/admin/policy?`). Nothing in the app reads the host.
      const target = req.url ?? "/";
      if (!target.startsWith("/")) throw new Error("not an origin-form request target");
      const request = new Request(`http://backend${target}`, {
        method: req.method,
        headers,
        body: hasBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined,
        // Required by fetch for a streamed request body.
        duplex: "half",
      } as RequestInit);
      built = true;

      // A forwarded address is believed only when the operator named the
      // proxy's header: anyone can send one, so by default it is ignored.
      const forwarded = options.clientIpHeader ? req.headers[options.clientIpHeader] : undefined;
      const address = forwardedAddress(forwarded) ?? req.socket.remoteAddress ?? "";
      const response = await app.fetch(request, { address });
      if (closed) {
        // No one to send it to: cancelling the body gives back what it holds (`releasingBody`).
        await response.body?.cancel().catch(() => {});
        return;
      }
      // A refused body may be only partly read; do not reuse the connection for it.
      if (response.status === 413) response.headers.set("connection", "close");
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) {
        res.end();
      } else {
        // Streamed, never copied whole into a second buffer: an export or a file download is large.
        await writeBody(response.body as ReadableStream<Uint8Array>, res, options.sendTimeoutMs);
      }
    } catch (err) {
      console.error(`[backend] request failed ${built ? "outside the app" : "before it reached the app"}:`, err instanceof Error ? err.message : err);
      if (!res.headersSent) res.writeHead(built ? 500 : 400, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          built
            ? { error: failureMessage, code: "internal_error" }
            : { error: "The request could not be read: check its URL, method and headers", code: "invalid_request" },
        ),
      );
    }
  });

  async function stop(drainMs: number): Promise<void> {
    stopping = true;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    if (running > 0) {
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        drained = resolve;
        timer = setTimeout(resolve, drainMs);
      });
      clearTimeout(timer);
    }
    // Past the drain: what is still running is cut off, so the process can end before the platform kills it.
    server.closeAllConnections();
    await closed;
  }

  // A request that trickles in is cut off: its headers within 20 s, the whole
  // request within 180 s, above the app's own body deadlines (`Limits.fileBodyReadMs`, 150 s for a 5 MiB file) and
  // below Fly's idle timeout (600 s, fly.toml), so the app answers first and this only catches what it does not read.
  server.headersTimeout = SERVER_HEADERS_TIMEOUT_MS;
  server.requestTimeout = SERVER_REQUEST_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve({ server, stop });
    });
  });
}

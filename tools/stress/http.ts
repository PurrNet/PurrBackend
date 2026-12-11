// The load generator's HTTP client: node:http(s) with keep-alive, one latency sample per request. Not fetch: its
// pool hides queueing, and here the time a request waits for a socket must be part of what is measured.

import { Agent as HttpAgent, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { Metrics } from "./metrics.ts";

/** Which answers an operation expects: anything else is counted unexpected. A status, or `"<status> <code>"`. */
export type Expect = readonly (number | string)[];

export interface CallOptions {
  headers?: Record<string, string>;
  json?: unknown;
  body?: Buffer;
  /** Keep the raw bytes of the answer (file downloads). */
  raw?: boolean;
  /** The whole request, connect to last byte, must finish within this long (status 0, `client_timeout`). */
  timeoutMs?: number;
  /** Expected answers (default: 2xx and 304). */
  expect?: Expect;
  /** An expected status whose body fails this is unexpected after all (`malformed_answer`). */
  check?: (body: any) => boolean;
}

export interface Answer {
  status: number;
  code: string;
  body: any;
  bytes: Buffer;
  headers: IncomingHttpHeaders;
  ms: number;
  /** `performance.now()` when the request was sent and when its answer was whole. */
  startedAt: number;
  endedAt: number;
  expected: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export function isExpected(status: number, code: string, expect: Expect | undefined): boolean {
  if (!expect) return (status >= 200 && status < 300) || status === 304;
  return expect.some((e) => (typeof e === "number" ? e === status : e === `${status} ${code}`));
}

export class Client {
  readonly base: URL;
  private readonly agent: HttpAgent | HttpsAgent;
  /** What every connection is opened with (the agent's options). */
  readonly connectOptions: { keepAlive: true; maxSockets: number; family: 4; autoSelectFamily: false };
  private readonly send: typeof httpRequest;
  readonly metrics: Metrics;

  constructor(baseUrl: string, metrics: Metrics, maxSockets = Infinity) {
    this.base = new URL(baseUrl);
    // Requests go to the origin's root: a base path would be dropped, so it is refused rather than ignored.
    if (this.base.pathname !== "/" || this.base.search || this.base.hash || this.base.username || this.base.password) {
      throw new Error(`${this.base.origin}: the target must be an origin (scheme, host, port), without a path, query or credentials`);
    }
    if (this.base.protocol !== "http:" && this.base.protocol !== "https:") throw new Error(`${this.base.protocol} is not http: or https:`);
    const https = this.base.protocol === "https:";
    // One address family for every connection: a dual-stack host otherwise gets some connections over IPv4 and some
    // over IPv6 (Node races the two per socket), i.e. one run's requests from two networks, which the backend budgets
    // apart (2026-11-28, production: 678 of 700 passed the 600-a-minute network limit). IPv4: the harness's own
    // backend binds 127.0.0.1, and deployments answer on it.
    this.connectOptions = { keepAlive: true, maxSockets, family: 4, autoSelectFamily: false };
    this.agent = https ? new HttpsAgent(this.connectOptions) : new HttpAgent(this.connectOptions);
    this.send = https ? (httpsRequest as unknown as typeof httpRequest) : httpRequest;
    this.metrics = metrics;
  }

  close(): void {
    this.agent.destroy();
  }

  call(label: string, method: string, path: string, options: CallOptions = {}): Promise<Answer> {
    const headers: Record<string, string> = { ...options.headers };
    let payload: Buffer | undefined = options.body;
    if (options.json !== undefined) {
      payload = Buffer.from(JSON.stringify(options.json));
      headers["content-type"] ??= "application/json";
    }
    if (payload) headers["content-length"] = String(payload.length);
    const startedAt = performance.now();
    this.metrics.arrive(startedAt);
    return new Promise((resolve) => {
      let settled = false;
      /** What the backend sent for this answer: status line, headers and body as received (its egress, before TLS). */
      let answerBytes = 0;
      const done = (answer: Pick<Answer, "status" | "code" | "body" | "bytes" | "headers">) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        const endedAt = performance.now();
        let expected = isExpected(answer.status, answer.code, options.expect);
        let code = answer.code;
        if (expected && options.check && !options.check(answer.body)) {
          expected = false;
          code = "malformed_answer";
        }
        this.metrics.record(label, endedAt - startedAt, { status: answer.status, code }, expected, endedAt, answerBytes);
        resolve({ ...answer, code, ms: endedAt - startedAt, startedAt, endedAt, expected });
      };
      const failed = (code: string) => done({ status: 0, code, body: null, bytes: Buffer.alloc(0), headers: {} });
      const req = this.send(
        {
          protocol: this.base.protocol,
          hostname: this.base.hostname,
          port: this.base.port,
          path,
          method,
          headers,
          agent: this.agent,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", (error: NodeJS.ErrnoException) => failed(error.code ?? "response_error"));
          // Closed before the end: an answer cut short is no answer.
          res.on("close", () => {
            if (!res.complete) failed("response_incomplete");
          });
          res.on("end", () => {
            if (!res.complete) return failed("response_incomplete");
            const bytes = Buffer.concat(chunks);
            // "HTTP/1.1 200 OK\r\n", each "name: value\r\n", the blank line, the body (chunked framing not counted).
            answerBytes =
              `HTTP/${res.httpVersion} ${res.statusCode} ${res.statusMessage ?? ""}\r\n`.length +
              // rawHeaders alternates name, value: each name is followed by ": ", each value by "\r\n", 2 bytes either way.
              res.rawHeaders.reduce((n, part) => n + Buffer.byteLength(part) + 2, 0) +
              2 +
              bytes.length;
            let body: any = null;
            const type = String(res.headers["content-type"] ?? "");
            if (!options.raw && type.includes("json") && bytes.length) {
              try {
                body = JSON.parse(bytes.toString("utf8"));
              } catch {
                body = null;
              }
            }
            const status = res.statusCode ?? 0;
            const code = status >= 400 ? String(body?.code ?? `http_${status}`) : "";
            done({ status, code, body, bytes, headers: res.headers });
          });
        },
      );
      // An absolute deadline, not an idle one: an answer trickling in byte by byte still runs out of time.
      const deadline = setTimeout(() => {
        failed("client_timeout");
        req.destroy();
      }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      req.on("error", (error: NodeJS.ErrnoException) => failed(error.code ?? "request_error"));
      req.end(payload);
    });
  }
}

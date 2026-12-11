// The MCP server's way to the backend: the Admin API, with the studio's admin key. The key goes into the
// Authorization header of requests to the configured backend and nowhere else: not into a result, an error,
// a log line or a request to any other host.

export type FetchLike = (request: Request) => Promise<Response>;

export interface BackendConfig {
  /** The backend's origin, no trailing slash. */
  baseUrl: string;
  adminKey: string;
}

export interface BackendAnswer {
  status: number;
  /** The parsed JSON body, or null when there was none or it was not JSON. */
  body: unknown;
}

export interface BackendClient {
  baseUrl: string;
  /** What a tool says when the backend cannot be reached. A hosted server says it without its internal URL. */
  unreachableMessage?: string;
  /** `scope` is sent as X-Purr-Scope. `withKey: false` sends no key (the public schema routes need none). */
  call(method: string, path: string, options?: { scope?: string; body?: unknown; withKey?: boolean }): Promise<BackendAnswer>;
}

export const DEFAULT_BACKEND_URL = "https://backend.purrnet.dev";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Reads PURR_ADMIN_KEY and PURR_BACKEND_URL. Anything unsafe stops the start: another kind of key, a key with
 * whitespace, plain http to another machine, a URL with more than an origin. No message repeats the key.
 */
export function loadMcpConfig(env: Record<string, string | undefined>): BackendConfig {
  const adminKey = env.PURR_ADMIN_KEY ?? "";
  if (adminKey.trim() === "") {
    throw new Error("PURR_ADMIN_KEY is not set. Put the project's admin key (ak_...) in this MCP server's env.");
  }
  if (adminKey.startsWith("sk_")) {
    throw new Error(
      "PURR_ADMIN_KEY holds a secret key (sk_...). This server takes only the admin key (ak_...): " +
        "a secret key reaches every player's data and has no business in an editor's config.",
    );
  }
  if (adminKey.startsWith("pk_")) {
    throw new Error("PURR_ADMIN_KEY holds a public key (pk_...). This server takes only the admin key (ak_...).");
  }
  if (!adminKey.startsWith("ak_") || /[\s\x00-\x1f\x7f]/.test(adminKey)) {
    throw new Error("PURR_ADMIN_KEY is not an admin key: it must start with ak_ and hold no spaces. Copy it again from the project's API keys page.");
  }

  const raw = env.PURR_BACKEND_URL?.trim() || DEFAULT_BACKEND_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("PURR_BACKEND_URL is not a URL.");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" || raw.includes("?") || raw.includes("#")) {
    throw new Error("PURR_BACKEND_URL must be the backend's origin only, like https://backend.purrnet.dev.");
  }
  const local = LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error(
      "PURR_BACKEND_URL must use https (plain http only for 127.0.0.1 or localhost): otherwise the admin key crosses the network in the clear.",
    );
  }
  return { baseUrl: url.origin, adminKey };
}

const REQUEST_TIMEOUT_MS = 30_000;

export function createBackendClient(config: BackendConfig, fetchImpl: FetchLike = (request) => fetch(request)): BackendClient {
  return {
    baseUrl: config.baseUrl,
    async call(method, path, options = {}) {
      const headers: Record<string, string> = { accept: "application/json" };
      if (options.withKey !== false) headers.authorization = `Bearer ${config.adminKey}`;
      if (options.scope !== undefined) headers["x-purr-scope"] = options.scope;
      if (options.body !== undefined) headers["content-type"] = "application/json";
      const request = new Request(config.baseUrl + path, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        // A redirect would carry the request somewhere this server was not pointed at: refuse it.
        redirect: "error",
        // Messages are answered one at a time: a backend that never answers must not hold every later one.
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      let response: Response;
      let text: string;
      try {
        response = await fetchImpl(request);
        text = await response.text();
      } catch (err) {
        if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
          throw new Error(`The backend did not answer within ${REQUEST_TIMEOUT_MS / 1000} s.`);
        }
        throw err;
      }
      let body: unknown = null;
      if (text !== "") {
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
      }
      return { status: response.status, body };
    },
  };
}

// Cloud code: the functions a project scope offers its game, and where they run. A studio
// writes them in C# in its own repository; its deploy sets this registry with the Admin API. The backend calls the
// endpoint with a signed request when a player calls a function.
//
// Defined here once, as data, like the policy and the stat definitions: the JSON Schema below is what the service
// publishes (`GET /api/schema/functions`), what an editor builds its form from, and what `validateFunctions` enforces.
// Add a field to the schema with a description first, then to the validator; `test/functions.test.ts` fails if the
// two disagree about which fields exist.

import { outboundUrlProblem } from "../outbound/http.ts";
import { HOSTED_PLATFORM_TIMEOUT_SECONDS, HOSTED_VERSION_RE, validPlatformTimeout } from "../hosting/names.ts";
import { hostedFunctionName } from "../hosting/owner-name.ts";

/**
 * Who may call a function: signed-in players (`POST /api/functions/<name>`), the project's game servers with the secret
 * key (`POST /api/server/functions/<name>`), or both. To everyone else it is not there (`function_not_found`).
 */
export type FunctionCallers = "players" | "servers" | "any";
export const FUNCTION_CALLERS: readonly FunctionCallers[] = ["players", "servers", "any"];

export interface FunctionDefinition {
  name: string;
  callers: FunctionCallers;
  timeoutMs: number;
  argsMaxBytes: number;
  resultMaxBytes: number;
  callsPerPlayerPerMinute: number;
}

/** A studio's own HTTPS endpoint. Saved without `kind`, as before hosting existed. */
export interface UrlEndpoint {
  url: string;
  signingKeyId: string;
}

/**
 * A published version of the scope's hosted function. Never sent by anyone: only the backend's own hosted
 * deploy and rollback make one (`src/hosting/versions.ts`), so where calls go stays out of a request's reach.
 */
export interface HostedEndpoint {
  kind: "hosted";
  /** `hostedFunctionName(ownerId)`: checked against the owner each time the row is read. */
  functionName: string;
  /** A published version's number, never `$LATEST` or an alias. */
  version: string;
  signingKeyId: string;
  /**
   * How long the platform lets one call of this version run, in whole seconds (its Lambda timeout, as the deployer set
   * it). Absent on versions published before it was said: `HOSTED_PLATFORM_TIMEOUT_SECONDS`, the longest.
   */
  timeoutSeconds?: number;
}

export type FunctionEndpoint = UrlEndpoint | HostedEndpoint;

/** The endpoint's URL, or null for a hosted one. */
export function endpointUrl(endpoint: FunctionEndpoint): string | null {
  return "kind" in endpoint ? null : endpoint.url;
}

export interface FunctionRegistry {
  version: 1;
  endpoint: FunctionEndpoint;
  /** Ordered by name. */
  functions: FunctionDefinition[];
}

export const MAX_FUNCTIONS = 100;
export const MAX_ENDPOINT_URL = 2048;
/** A function's name as games call it: a letter, then letters, digits and _. A leading _ is the service's own. */
export const FUNCTION_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** A signing key's id as the Admin API mints it. */
export const SIGNING_KEY_ID_RE = /^fk_[A-Za-z0-9_-]{16}$/;

/** Each bound: the default a function gets when it does not say, the least and the most it may say. */
export const FUNCTION_BOUNDS = {
  timeoutMs: { default: 5_000, min: 100, max: 15_000 },
  argsMaxBytes: { default: 16 * 1024, min: 2, max: 64 * 1024 },
  resultMaxBytes: { default: 64 * 1024, min: 2, max: 256 * 1024 },
  callsPerPlayerPerMinute: { default: 60, min: 1, max: 600 },
} as const;

type BoundName = keyof typeof FUNCTION_BOUNDS;
const BOUND_NAMES = Object.keys(FUNCTION_BOUNDS) as BoundName[];

const BOUND_TEXT: Record<BoundName, { title: string; description: string }> = {
  timeoutMs: {
    title: "Timeout (ms)",
    description: "How long the backend waits for the endpoint's answer before telling the game function_timeout. The function may still have run: make changes safe to repeat by keying them on the call id.",
  },
  argsMaxBytes: {
    title: "Largest arguments (bytes)",
    description: "The largest arguments a game may send, as JSON. A call with more is refused before the endpoint is called.",
  },
  resultMaxBytes: {
    title: "Largest result (bytes)",
    description: "The largest result the endpoint may answer, as JSON. A larger one is not passed on: the game gets function_failed.",
  },
  callsPerPlayerPerMinute: {
    title: "Calls per player per minute",
    description: "How often one player may call this function, on top of the player's own budget for every route.",
  },
};

/** JSON Schema (draft 2020-12) of a project scope's functions. Published as it is. */
export const FUNCTIONS_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Functions",
  description:
    "The cloud code functions of one project and scope, and the endpoint that runs them. Set by the studio's deploy (the GitHub Action) with the Admin API, not by hand. Before it is saved the backend sends the endpoint a signed ping, so a wrong URL or signing key fails the deploy instead of the players.",
  type: "object",
  additionalProperties: false,
  required: ["version", "endpoint", "functions"],
  properties: {
    version: { const: 1, title: "Version", description: "The version of this format. Always 1." },
    endpoint: {
      type: "object",
      title: "Endpoint",
      description:
        "Where the functions run: one HTTPS endpoint for all of them (url), or a version PurrNet hosts (kind hosted). The function's name is in each request. A hosted endpoint is set only by a hosted deploy or rollback, never sent.",
      additionalProperties: false,
      required: ["signingKeyId"],
      properties: {
        kind: {
          type: "string",
          enum: ["url", "hosted"],
          default: "url",
          title: "Kind",
          description: "url: the studio's own endpoint (url). hosted: the version of the scope's function that PurrNet hosts (functionName, version); set by the backend only.",
        },
        url: {
          type: "string",
          title: "URL",
          description: `The endpoint the backend calls: https, port 443 or above 1024, no user or password, no #fragment, at most ${MAX_ENDPOINT_URL} characters. It must resolve only to public addresses.`,
          maxLength: MAX_ENDPOINT_URL,
          examples: ["https://my-game-functions.fly.dev/purr"],
        },
        functionName: {
          type: "string",
          title: "Hosted function",
          description: "Hosted only: the scope's function, named by the backend from the project and scope.",
          pattern: "^purr-fn-[0-9a-f]{40}$",
        },
        version: {
          type: "string",
          title: "Hosted version",
          description: "Hosted only: the published version calls run, a number.",
          pattern: HOSTED_VERSION_RE.source,
        },
        signingKeyId: {
          type: "string",
          title: "Signing key",
          description: "The id of the signing key the backend signs requests with (made with POST /api/admin/functions/signing-keys). The endpoint must hold its secret.",
          pattern: SIGNING_KEY_ID_RE.source,
        },
      },
    },
    functions: {
      type: "array",
      title: "Functions",
      description: `At most ${MAX_FUNCTIONS}, each once by name.`,
      maxItems: MAX_FUNCTIONS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name"],
        properties: {
          name: {
            type: "string",
            title: "Name",
            description: "How the game calls it: 1-64 letters, digits and _, starting with a letter.",
            pattern: FUNCTION_NAME_RE.source,
            examples: ["claimDailyReward"],
          },
          callers: {
            type: "string",
            enum: [...FUNCTION_CALLERS],
            default: "players",
            title: "Who may call it",
            description:
              "players: signed-in players, from the game. servers: only the project's game servers, with the secret key (what a player must never trigger, such as granting items for a match result). any: both. To anyone else the function is not there.",
          },
          ...Object.fromEntries(
            BOUND_NAMES.map((name) => [
              name,
              {
                type: "integer",
                ...BOUND_TEXT[name],
                minimum: FUNCTION_BOUNDS[name].min,
                maximum: FUNCTION_BOUNDS[name].max,
                default: FUNCTION_BOUNDS[name].default,
              },
            ])
          ),
        },
      },
    },
  },
  examples: [
    {
      version: 1,
      endpoint: { url: "https://my-game-functions.fly.dev/purr", signingKeyId: "fk_AAAAAAAAAAAAAAAA" },
      functions: [{ name: "claimDailyReward" }, { name: "openChest", timeoutMs: 3000 }, { name: "rewardMatch", callers: "servers" }],
    },
  ],
};

export interface FunctionsProblem {
  /** Where: a JSON pointer such as `/functions/2/timeoutMs`. */
  path: string;
  message: string;
}

export type FunctionsValidation = { ok: true; registry: FunctionRegistry } | { ok: false; problems: FunctionsProblem[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownFields(value: Record<string, unknown>, known: readonly string[], path: string, problems: FunctionsProblem[]): void {
  for (const field of Object.keys(value)) {
    if (!known.includes(field)) problems.push({ path: `${path}/${field}`, message: "is not a field of this format" });
  }
}

const URL_PROBLEMS: Record<string, string> = {
  invalid_url: "is not a URL",
  scheme: "must be https",
  credentials: "must not hold a user or password",
  port: "must use port 443 or a port above 1024",
};

/** A hosted endpoint as the backend's own hosting state holds it, for `ownerId` only. */
function validateHostedEndpoint(input: Record<string, unknown>, ownerId: string, problems: FunctionsProblem[]): HostedEndpoint | null {
  unknownFields(input, ["kind", "functionName", "version", "signingKeyId", "timeoutSeconds"], "/endpoint", problems);
  const { functionName, version, signingKeyId, timeoutSeconds } = input;
  const before = problems.length;
  // The owner's own function and no other: a row of one scope never sends its calls to another's code.
  if (functionName !== hostedFunctionName(ownerId)) problems.push({ path: "/endpoint/functionName", message: "is not this scope's hosted function" });
  if (typeof version !== "string" || !HOSTED_VERSION_RE.test(version)) problems.push({ path: "/endpoint/version", message: "must be a published version's number" });
  if (typeof signingKeyId !== "string" || !SIGNING_KEY_ID_RE.test(signingKeyId)) {
    problems.push({ path: "/endpoint/signingKeyId", message: "must be a signing key id (fk_ and 16 characters)" });
  }
  if (timeoutSeconds !== undefined && !validPlatformTimeout(timeoutSeconds)) {
    problems.push({ path: "/endpoint/timeoutSeconds", message: `must be whole seconds from 1 to ${HOSTED_PLATFORM_TIMEOUT_SECONDS}` });
  }
  if (problems.length > before) return null;
  return {
    kind: "hosted",
    functionName: functionName as string,
    version: version as string,
    signingKeyId: signingKeyId as string,
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds: timeoutSeconds as number }),
  };
}

/**
 * The registry as sent, checked against the schema, with every bound a function left out set to its default.
 * `localEndpoints` (local development only, see config.ts) also accepts an http endpoint on this machine. A hosted
 * endpoint is accepted only with `hosted`: the backend reading its own row or making one in a hosted deploy, for that
 * owner. A request never carries one.
 */
export function validateFunctions(input: unknown, options: { localEndpoints?: boolean; hosted?: { ownerId: string } } = {}): FunctionsValidation {
  const problems: FunctionsProblem[] = [];
  if (!isObject(input)) return { ok: false, problems: [{ path: "", message: "must be an object" }] };
  unknownFields(input, ["version", "endpoint", "functions"], "", problems);
  if (input.version !== 1) problems.push({ path: "/version", message: "must be 1" });

  let endpoint: FunctionEndpoint | null = null;
  if (!isObject(input.endpoint)) {
    problems.push({ path: "/endpoint", message: "must be an object with url and signingKeyId" });
  } else if (input.endpoint.kind === "hosted") {
    if (options.hosted) endpoint = validateHostedEndpoint(input.endpoint, options.hosted.ownerId, problems);
    else problems.push({ path: "/endpoint/kind", message: "hosted is set by a hosted deploy or rollback, never sent" });
  } else if (input.endpoint.kind !== undefined && input.endpoint.kind !== "url") {
    problems.push({ path: "/endpoint/kind", message: "must be url" });
  } else {
    unknownFields(input.endpoint, ["kind", "url", "signingKeyId"], "/endpoint", problems);
    const { url, signingKeyId } = input.endpoint;
    let urlOk = false;
    if (typeof url !== "string" || url.length === 0) {
      problems.push({ path: "/endpoint/url", message: "must be a URL" });
    } else if (url.length > MAX_ENDPOINT_URL) {
      problems.push({ path: "/endpoint/url", message: `must be at most ${MAX_ENDPOINT_URL} characters` });
    } else {
      const problem = outboundUrlProblem(url, { localDevelopment: options.localEndpoints === true });
      if (problem) problems.push({ path: "/endpoint/url", message: URL_PROBLEMS[problem] ?? "is not a URL the backend calls" });
      else if (url.includes("#")) problems.push({ path: "/endpoint/url", message: "must not hold a #fragment" });
      else urlOk = true;
    }
    const keyOk = typeof signingKeyId === "string" && SIGNING_KEY_ID_RE.test(signingKeyId);
    if (!keyOk) problems.push({ path: "/endpoint/signingKeyId", message: "must be a signing key id (fk_ and 16 characters)" });
    if (urlOk && keyOk) endpoint = { url: url as string, signingKeyId: signingKeyId as string };
  }

  const functions: FunctionDefinition[] = [];
  if (!Array.isArray(input.functions)) {
    problems.push({ path: "/functions", message: "must be an array" });
  } else if (input.functions.length > MAX_FUNCTIONS) {
    problems.push({ path: "/functions", message: `must hold at most ${MAX_FUNCTIONS} functions` });
  } else {
    const seen = new Set<string>();
    input.functions.forEach((entry: unknown, index: number) => {
      const path = `/functions/${index}`;
      if (!isObject(entry)) {
        problems.push({ path, message: "must be an object with a name" });
        return;
      }
      unknownFields(entry, ["name", "callers", ...BOUND_NAMES], path, problems);
      const name = entry.name;
      if (typeof name !== "string" || !FUNCTION_NAME_RE.test(name)) {
        problems.push({ path: `${path}/name`, message: "must be 1-64 letters, digits and _, starting with a letter" });
        return;
      }
      if (seen.has(name)) problems.push({ path: `${path}/name`, message: `"${name}" is named twice` });
      seen.add(name);
      const definition: FunctionDefinition = { name, callers: "players", ...defaultBounds() };
      if (entry.callers !== undefined) {
        if (FUNCTION_CALLERS.includes(entry.callers as FunctionCallers)) definition.callers = entry.callers as FunctionCallers;
        else problems.push({ path: `${path}/callers`, message: `must be one of ${FUNCTION_CALLERS.join(", ")}` });
      }
      for (const bound of BOUND_NAMES) {
        const value = entry[bound];
        if (value === undefined) continue;
        const { min, max } = FUNCTION_BOUNDS[bound];
        if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
          problems.push({ path: `${path}/${bound}`, message: `must be a whole number from ${min} to ${max}` });
        } else {
          definition[bound] = value;
        }
      }
      functions.push(definition);
    });
  }

  if (problems.length > 0 || !endpoint) return { ok: false, problems };
  functions.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { ok: true, registry: { version: 1, endpoint, functions } };
}

/**
 * Who may call `fn`. A registry saved before `callers` existed has none: its functions were for players only, and stay
 * so. Anything not exactly one of the three is nobody's (fail closed), though a saved registry was validated.
 */
export function callersOf(fn: { callers?: unknown }): FunctionCallers | null {
  if (fn.callers === undefined) return "players";
  return FUNCTION_CALLERS.includes(fn.callers as FunctionCallers) ? (fn.callers as FunctionCallers) : null;
}

function defaultBounds(): Omit<FunctionDefinition, "name" | "callers"> {
  return {
    timeoutMs: FUNCTION_BOUNDS.timeoutMs.default,
    argsMaxBytes: FUNCTION_BOUNDS.argsMaxBytes.default,
    resultMaxBytes: FUNCTION_BOUNDS.resultMaxBytes.default,
    callsPerPlayerPerMinute: FUNCTION_BOUNDS.callsPerPlayerPerMinute.default,
  };
}

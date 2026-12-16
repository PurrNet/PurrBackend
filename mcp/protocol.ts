// The Model Context Protocol, the part this server needs: JSON-RPC 2.0 messages for `initialize`, `ping`,
// `tools/list` and `tools/call`. Written here rather than taken from the SDK package: the process holds a
// studio's admin key, and the protocol is small enough that a dependency would carry more risk than code.
// Transport-free: `main.ts` feeds it lines from stdin; tests call it directly.

/** Newest first. A client asking for one of these gets it; any other gets the newest. */
export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

/** The subset of JSON Schema the tools' arguments use, and that `checkArguments` enforces. */
export interface ArgumentSchema {
  type: "object";
  properties: Record<string, PropertySchema>;
  required?: string[];
  additionalProperties: false;
}

export interface PropertySchema {
  type?: "string" | "integer" | "boolean" | "object" | "array";
  description: string;
  /** An array's entries: text only. */
  items?: { type: "string" };
  minimum?: number;
  maximum?: number;
  maxLength?: number;
}

export interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: ArgumentSchema;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: boolean };
  run(args: Record<string, unknown>): Promise<ToolResult>;
}

export interface ServerInfo {
  name: string;
  version: string;
  instructions: string;
}

type JsonRpcAnswer = { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } };

/** A tool's answer: the object as JSON text, and as structured content for clients that read it. */
export function toolAnswer(body: Record<string, unknown>, isError = false): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(body, null, 2) }],
    structuredContent: body,
    ...(isError ? { isError: true } : {}),
  };
}

/** The first thing wrong with a tool's arguments, or null. Unknown arguments are refused, never ignored. */
export function checkArguments(schema: ArgumentSchema, args: Record<string, unknown>): string | null {
  for (const name of Object.keys(args)) {
    if (!Object.hasOwn(schema.properties, name)) return `Unknown argument "${name}".`;
  }
  for (const name of schema.required ?? []) {
    if (args[name] === undefined) return `Missing argument "${name}".`;
  }
  for (const [name, property] of Object.entries(schema.properties)) {
    const value = args[name];
    if (value === undefined || property.type === undefined) continue;
    switch (property.type) {
      case "string":
        if (typeof value !== "string") return `"${name}" must be a string.`;
        if (property.maxLength !== undefined && value.length > property.maxLength) {
          return `"${name}" must be at most ${property.maxLength} characters.`;
        }
        break;
      case "boolean":
        if (typeof value !== "boolean") return `"${name}" must be true or false.`;
        break;
      case "integer":
        if (typeof value !== "number" || !Number.isSafeInteger(value)) return `"${name}" must be a whole number.`;
        if (property.minimum !== undefined && value < property.minimum) return `"${name}" must be at least ${property.minimum}.`;
        if (property.maximum !== undefined && value > property.maximum) return `"${name}" must be at most ${property.maximum}.`;
        break;
      case "object":
        if (typeof value !== "object" || value === null || Array.isArray(value)) return `"${name}" must be a JSON object.`;
        break;
      case "array":
        if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return `"${name}" must be a list of strings.`;
        break;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Answers one parsed JSON-RPC message. Null for a notification (nothing is sent back). Never throws: a tool
 * that fails answers an error result the model can read, and anything else an internal error with no details.
 */
export function createMcpHandler(info: ServerInfo, tools: Tool[]): (message: unknown) => Promise<JsonRpcAnswer | null> {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const listed = tools.map(({ name, title, description, inputSchema, annotations }) => ({
    name,
    title,
    description,
    inputSchema,
    annotations,
  }));

  return async function handle(message: unknown): Promise<JsonRpcAnswer | null> {
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      const id = isRecord(message) && (typeof message.id === "string" || typeof message.id === "number") ? message.id : null;
      return { jsonrpc: "2.0", id, error: { code: INVALID_REQUEST, message: "Not a JSON-RPC 2.0 request" } };
    }
    const isNotification = !Object.hasOwn(message, "id");
    const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
    const params = isRecord(message.params) ? message.params : {};

    // Notifications (initialized, cancelled, ...) need nothing from this server.
    if (isNotification) return null;

    const ok = (result: unknown): JsonRpcAnswer => ({ jsonrpc: "2.0", id, result });
    const fail = (code: number, text: string): JsonRpcAnswer => ({ jsonrpc: "2.0", id, error: { code, message: text } });

    try {
      switch (message.method) {
        case "initialize": {
          const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
          return ok({
            protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: info.name, version: info.version },
            instructions: info.instructions,
          });
        }
        case "ping":
          return ok({});
        case "tools/list":
          return ok({ tools: listed });
        case "tools/call": {
          const tool = typeof params.name === "string" ? byName.get(params.name) : undefined;
          if (!tool) return fail(INVALID_PARAMS, `Unknown tool: ${String(params.name)}`);
          const args = params.arguments === undefined ? {} : params.arguments;
          if (!isRecord(args)) return ok(toolAnswer({ message: "The arguments must be a JSON object." }, true));
          const problem = checkArguments(tool.inputSchema, args);
          if (problem) return ok(toolAnswer({ message: problem }, true));
          return ok(await tool.run(args));
        }
        default:
          return fail(METHOD_NOT_FOUND, `Method not found: ${message.method}`);
      }
    } catch {
      // A bug of ours: say so, and nothing more (a message could carry what the tool was holding).
      return fail(INTERNAL_ERROR, "Internal error");
    }
  };
}

/** The answer to a line that is not JSON. */
export function parseErrorAnswer(): JsonRpcAnswer {
  return { jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: "Parse error" } };
}

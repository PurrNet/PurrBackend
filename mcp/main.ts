#!/usr/bin/env node
// `npm run mcp`: the PurrNet Backend MCP server over stdio, for an AI assistant in a studio's editor (Claude Code,
// Claude Desktop, Cursor, ...). It changes the project's configuration through the Admin API and nothing else.
//
//   PURR_ADMIN_KEY    the project's admin key (ak_...), required. Never a secret or public key: the start refuses.
//   PURR_BACKEND_URL  the backend's origin, default https://backend.purrnet.dev (http only for 127.0.0.1/localhost).
//
// stdout carries protocol messages only; everything else goes to stderr.

import { createInterface } from "node:readline";
import { createBackendClient, loadMcpConfig } from "./backend-client.ts";
import { createMcpHandler, parseErrorAnswer } from "./protocol.ts";
import { createAdminTools, MCP_INSTRUCTIONS, MCP_VERSION as VERSION } from "./tools.ts";

let config;
try {
  config = loadMcpConfig(process.env);
} catch (error) {
  process.stderr.write(`[purrnet-backend-mcp] ${(error as Error).message}\n`);
  process.exit(1);
}

const handle = createMcpHandler(
  { name: "purrnet-backend", version: VERSION, instructions: MCP_INSTRUCTIONS },
  createAdminTools(createBackendClient(config)),
);

function send(message: unknown) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

// One message at a time, in the order they came: a set followed by a reset must reach the backend in that order.
let queue: Promise<void> = Promise.resolve();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (line.trim() === "") return;
  queue = queue.then(async () => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      send(parseErrorAnswer());
      return;
    }
    const answer = await handle(message);
    if (answer !== null) send(answer);
  });
});
// When stdin closes, the queue drains and the process ends by itself. No process.exit(): on Windows it can abort
// Node while fetch's sockets are still closing.

process.stderr.write(`[purrnet-backend-mcp] ${VERSION} talking to ${config.baseUrl}\n`);

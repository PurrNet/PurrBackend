// What every scenario shares: the client, the keys, a scope of the run's own, and virtual players that sign in the
// way PurrServices does.

import { randomBytes } from "node:crypto";
import type { Answer, CallOptions, Client, Expect } from "./http.ts";
import type { Target } from "./target.ts";

export interface Player {
  index: number;
  deviceId: string;
  playerId: string;
  session: string;
  address: string;
}

/** The project's configuration every scenario relies on: player-written stats, and a small catalog. */
const STATS = {
  version: 1,
  stats: [
    { name: "stress.score", aggregation: "max", writes: "player" },
    { name: "stress.games", aggregation: "sum", writes: "player" },
    { name: "stress.kills", aggregation: "sum" },
  ],
};
const ITEMS = {
  version: 1,
  items: [
    { name: "gold", kind: "currency" },
    { name: "potion", maxStack: 99, price: { gold: 30 }, consume: "player" },
  ],
};
export const CONFIG_PATHS = ["/api/admin/stats", "/api/admin/items"] as const;

/**
 * The order a world's configuration is removed in: rules first (they call the functions), then the function registry,
 * then the hosting setting (turned off while a hosted registry still serves, it keeps the scope's hosting place under
 * the project's limits), then signing keys (one the registry names cannot be removed), then the rest as written.
 */
const CLEANUP_FIRST = ["/api/admin/events/rules", "/api/admin/functions", "/api/admin/functions/hosting", "/api/admin/functions/signing-keys/"];

export function cleanupOrder(paths: Iterable<string>): string[] {
  const rank = (path: string) => {
    const i = CLEANUP_FIRST.findIndex((p) => (p.endsWith("/") ? path.startsWith(p) : path === p));
    return i < 0 ? CLEANUP_FIRST.length : i;
  };
  // Array.prototype.sort is stable: paths of one rank keep the order they were written in.
  return [...paths].sort((a, b) => rank(a) - rank(b));
}

/** One device the world tried to sign in: recorded before the request, so an account whose answer was lost is known. */
interface Device {
  index: number;
  deviceId: string;
  player: Player | null;
}

export interface CleanupReport {
  /** Devices the run tried to sign in. */
  devices: number;
  deleted: number;
  /** Device ids whose account may still exist: deletion was not confirmed. */
  unresolved: string[];
  configRemoved: string[];
  configFailed: string[];
}

/** Waits the cleanup accepts from `Retry-After`, and its whole budget. */
const MAX_RETRY_WAIT_MS = 65_000;
const CLEANUP_BUDGET_MS = 15 * 60_000;
const CLEANUP_ATTEMPTS = 8;

export class World {
  readonly client: Client;
  readonly target: Target;
  /** A scope per run (and per ramp step): separate worlds, so runs against one database never see each other. */
  readonly scope: string;
  readonly runId: string;
  private readonly devices = new Map<string, Device>();
  /** Configuration paths a PUT was sent to (answered or not), for `cleanUp`. */
  readonly configured = new Set<string>();

  constructor(client: Client, target: Target, scope: string, runId: string) {
    this.client = client;
    this.target = target;
    this.scope = scope;
    this.runId = runId;
  }

  /** A distinct network per virtual player (10.0.0.0/8), used only when the backend reads the address from a header. */
  addressOf(index: number): string {
    const n = index + 1;
    return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
  }

  headers(key: string, address: string, session?: string): Record<string, string> {
    const headers: Record<string, string> = { authorization: `Bearer ${key}`, "x-purr-scope": this.scope };
    if (session) headers["x-player-session"] = session;
    if (this.target.clientIpHeader) headers[this.target.clientIpHeader] = address;
    return headers;
  }

  /** A player's request; `client` measures it apart (the session's function calls). */
  asPlayer(label: string, player: Player, method: string, path: string, options: CallOptions = {}, client: Client = this.client): Promise<Answer> {
    return client.call(label, method, path, {
      ...options,
      headers: { ...this.headers(this.target.publicKey, player.address, player.session), ...options.headers },
    });
  }

  asServer(label: string, method: string, path: string, options: CallOptions = {}): Promise<Answer> {
    if (!this.target.secretKey) throw new Error("this scenario needs the project's secret key (SECRET_KEY)");
    return this.client.call(label, method, path, {
      ...options,
      headers: { ...this.headers(this.target.secretKey, "10.255.255.253"), ...options.headers },
    });
  }

  asAdmin(label: string, method: string, path: string, options: CallOptions = {}): Promise<Answer> {
    if (!this.target.adminKey) throw new Error("this scenario needs the project's admin key (ADMIN_KEY)");
    return this.client.call(label, method, path, {
      ...options,
      headers: { ...this.headers(this.target.adminKey, "10.255.255.254"), ...options.headers },
    });
  }

  /** With the standalone hosting key (`akh_`): the harness's hosted deploys and reading what its calls logged. */
  asHosting(label: string, method: string, path: string, options: CallOptions = {}): Promise<Answer> {
    if (!this.target.hostingKey) throw new Error("this check needs a standalone hosting key (HOSTING_KEY)");
    return this.client.call(label, method, path, {
      ...options,
      headers: { ...this.headers(this.target.hostingKey, "10.255.255.251"), ...options.headers },
    });
  }

  /**
   * Before anything is written: the target signs players in itself (not at the website), and each key is the kind
   * it is given as. Sends no account into being: the sign-in probe has no body, so it is refused before one.
   */
  async preflight(needs: { secret: boolean; hosting?: boolean }): Promise<void> {
    const auth = await this.client.call("preflight", "POST", "/api/lobby/auth", {
      headers: this.headers(this.target.publicKey, "10.255.255.252"),
      json: {},
      expect: ["400 invalid_body"],
    });
    if (auth.code === "managed_by_website") {
      throw new Error("the target's players sign in at the PurrNet website (managed_by_website): this harness signs in with system-uuid only");
    }
    if (!auth.expected) throw new Error(`the public key was refused or the target is not a backend: sign-in probe answered ${auth.status} ${auth.code}`);
    const admin = await this.asAdmin("preflight", "GET", "/api/admin/stats", { expect: [200] });
    if (!admin.expected) throw new Error(`the admin key was refused: GET /api/admin/stats answered ${admin.status} ${admin.code}`);
    if (needs.secret) {
      const server = await this.asServer("preflight", "GET", "/api/server/project/data", { expect: [200] });
      if (!server.expected) throw new Error(`the secret key was refused: GET /api/server/project/data answered ${server.status} ${server.code}`);
    }
    if (needs.hosting) {
      // A read in this preflight scope, which holds nothing: the key is a hosting key and the target has hosting.
      const hosting = await this.asHosting("preflight", "GET", "/api/hosting/versions", { expect: [200] });
      if (!hosting.expected) throw new Error(`the hosting key was refused: GET /api/hosting/versions answered ${hosting.status} ${hosting.code}`);
    }
  }

  /** Defines the stats and catalog the scenarios use, in this world's scope. Each path is recorded before its PUT. */
  async configure(): Promise<void> {
    // The scope is new to this run, so it must hold nothing yet. If it does (the scope header did not reach the
    // backend, or a scope collided), nothing is written: the run's setup and its cleanup's deletes would land on
    // configuration that is not the run's.
    for (const path of CONFIG_PATHS) {
      const seen = await this.asAdmin("setup", "GET", path, { expect: [200] });
      if (!seen.expected || seen.body?.isDefault !== true) {
        throw new Error(`setup: ${path} in scope ${this.scope} is not a fresh scope (answered ${seen.status}, isDefault ${seen.body?.isDefault}): writing nothing`);
      }
    }
    for (const [path, body] of [[CONFIG_PATHS[0], STATS], [CONFIG_PATHS[1], ITEMS]] as const) {
      this.configured.add(path);
      const answer = await this.asAdmin("setup", "PUT", path, { json: body, expect: [200] });
      if (!answer.expected) throw new Error(`setup: PUT ${path} answered ${answer.status} ${answer.code}`);
    }
  }

  newDeviceId(index: number): string {
    return `stress-${this.runId}-${index}-${randomBytes(4).toString("hex")}`;
  }

  /** Signs a virtual player in with `system-uuid`, as PurrServices does on a game's first launch. */
  async signIn(index: number, deviceId = this.newDeviceId(index), label = "auth.sign_in"): Promise<Player | Answer> {
    const device = this.devices.get(deviceId) ?? { index, deviceId, player: null };
    this.devices.set(deviceId, device);
    const address = this.addressOf(index);
    const answer = await this.client.call(label, "POST", "/api/lobby/auth", {
      headers: this.headers(this.target.publicKey, address),
      json: { provider: "system-uuid", credentials: { deviceId, displayName: `Stress ${index}` } },
      expect: [200],
      // A 200 without a player id and a session is no sign-in: counted unexpected, never a player.
      check: (body) => isNonEmptyString(body?.playerId) && isNonEmptyString(body?.sessionToken),
    });
    if (!answer.expected) return answer;
    const player = { index, deviceId, playerId: answer.body.playerId as string, session: answer.body.sessionToken as string, address };
    device.player = player;
    return player;
  }

  /** The devices this world tried to sign in (for reports and tests). */
  deviceIds(): string[] {
    return [...this.devices.keys()];
  }

  /**
   * Deletes every account this world may have made, through the player's own deletion (`DELETE /api/player`, what
   * the backend promises is complete), then the scope's stats and catalog. A device whose sign-in answer was lost,
   * or whose session no longer resolves, is signed in again with its device id and then deleted. 429s wait what
   * `Retry-After` asks; the whole cleanup has a budget, and what it could not confirm is listed by device id.
   *
   * What the API keeps by design stays: the privacy log's `account_deleted` records and the configuration history.
   */
  async cleanUp(budgetMs = CLEANUP_BUDGET_MS): Promise<CleanupReport> {
    const deadline = Date.now() + budgetMs;
    const devices = [...this.devices.values()];
    const unresolved: string[] = [];
    let deleted = 0;
    for (let i = 0; i < devices.length; i += 10) {
      const results = await Promise.all(devices.slice(i, i + 10).map((d) => this.deleteDevice(d, deadline)));
      results.forEach((ok, j) => (ok ? deleted++ : unresolved.push(devices[i + j].deviceId)));
    }
    const configRemoved: string[] = [];
    const configFailed: string[] = [];
    for (const path of cleanupOrder(this.configured)) {
      const ok = await retrying(deadline, () => this.asAdmin("cleanup.config", "DELETE", path, { expect: [200] }));
      (ok ? configRemoved : configFailed).push(path);
    }
    return { devices: devices.length, deleted, unresolved, configRemoved, configFailed };
  }

  private async deleteDevice(device: Device, deadline: number): Promise<boolean> {
    for (let attempt = 0; attempt < CLEANUP_ATTEMPTS && Date.now() < deadline; attempt++) {
      if (!device.player) {
        const again = await this.signIn(device.index, device.deviceId, "cleanup.sign_in");
        if (!isPlayer(again)) {
          if (!(await waitToRetry(again, attempt, deadline))) return false;
          continue;
        }
      }
      const answer = await this.asPlayer("cleanup.delete_player", device.player!, "DELETE", "/api/player", { expect: [200] });
      if (answer.status === 200) return true;
      // A session that no longer resolves may still be an account (local identity loses sessions on a restart).
      if (answer.status === 401 || answer.status === 410) {
        device.player = null;
        continue;
      }
      if (!(await waitToRetry(answer, attempt, deadline))) return false;
    }
    return false;
  }
}

/** Retries a call on 429 (after `Retry-After`), a 5xx or no answer, within the deadline. True once it is expected. */
async function retrying(deadline: number, send: () => Promise<Answer>): Promise<boolean> {
  for (let attempt = 0; attempt < CLEANUP_ATTEMPTS && Date.now() < deadline; attempt++) {
    const answer = await send();
    if (answer.expected) return true;
    if (!(await waitToRetry(answer, attempt, deadline))) return false;
  }
  return false;
}

/** Waits before another try when the answer says one may help; false when it will not or time is up. */
export async function waitToRetry(answer: Answer, attempt: number, deadline: number): Promise<boolean> {
  let waitMs: number;
  if (answer.status === 429) {
    const seconds = Number(answer.headers["retry-after"] ?? answer.body?.retry_after_seconds ?? 1);
    waitMs = Math.min(MAX_RETRY_WAIT_MS, Math.max(1, Number.isFinite(seconds) ? seconds : 1) * 1000);
  } else if (answer.status === 0 || answer.status >= 500) {
    waitMs = Math.min(30_000, 500 * 2 ** attempt);
  } else {
    return false;
  }
  if (Date.now() + waitMs > deadline) return false;
  await sleep(waitMs);
  return true;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isPlayer(value: Player | Answer): value is Player {
  return (value as Player).session !== undefined;
}

/** Sleeps `ms`, or less when `signal` aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** A small seeded generator (mulberry32): the same seed gives the same action stream. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

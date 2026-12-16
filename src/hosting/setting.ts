import { SIGNING_KEY_ID_RE } from "../functions/registry.ts";
import { isAllowableHost, MAX_ALLOWED_HOSTS } from "./egress.ts";

// Whether PurrNet hosts a scope's functions, and who may deploy them. Set by the
// admin key alone: turning hosting on is what moves a scope from a studio's endpoint to hosted code, so it decides who
// receives every calling player's grant, as `endpoint.url` does.

export type DeploySource = "editor" | "github" | "both";

export interface HostingSetting {
  /** Who may deploy: a member from the Unity editor (a hosting grant), a trusted GitHub workflow, or either. */
  deployFrom: DeploySource;
  /** The scope's hosted signing key: made by the backend when hosting is first turned on, never shown. */
  signingKeyId: string;
  /**
   * The reservation that holds the scope's place under the website's hosting limits (`HostingAdmission`), or null: no
   * limits (local identity), or a place taken before reservations.
   */
  reservation: string | null;
  /**
   * The hosts the scope's servers-only functions may reach besides the backend (`PUT /api/admin/functions/hosts`); absent
   * when none. Part of hosting's own setting: turned off, they go with it.
   */
  allowedHosts?: string[];
}

/**
 * What the row's `hosting` holds: the setting while hosting is on; while it is off, the place a hosted version that
 * still serves keeps (`kept`, null when there is none: then the row holds nothing).
 */
export interface HostingRecord {
  setting: HostingSetting | null;
  kept: { reservation: string | null } | null;
}

/** The reservation id's shape (`src/website/hosting-admission.ts`, and the website's route). */
const RESERVATION_RE = /^hr_[A-Za-z0-9_-]{22}$/;

function isReservation(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && RESERVATION_RE.test(value));
}

export function isDeploySource(value: unknown): value is DeploySource {
  return value === "editor" || value === "github" || value === "both";
}

/** Whether a deploy of this kind may land: `editor` for a hosting grant, `github` for a GitHub deploy token. */
export function mayDeploy(setting: HostingSetting, from: "editor" | "github"): boolean {
  return setting.deployFrom === "both" || setting.deployFrom === from;
}

/** The stored `hosting`, checked whole; throws on anything else. A setting of before reservations holds none. */
export function readHostingRecord(text: string): HostingRecord {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("a hosting setting in an unknown form");
  const { off, deployFrom, signingKeyId, reservation = null, allowedHosts, ...rest } = parsed as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || !isReservation(reservation)) throw new Error("a hosting setting in an unknown form");
  if (off === true) {
    if (deployFrom !== undefined || signingKeyId !== undefined || allowedHosts !== undefined) throw new Error("a hosting setting in an unknown form");
    return { setting: null, kept: { reservation } };
  }
  if (off !== undefined || !isDeploySource(deployFrom) || typeof signingKeyId !== "string" || !SIGNING_KEY_ID_RE.test(signingKeyId)) {
    throw new Error("a hosting setting in an unknown form");
  }
  if (allowedHosts === undefined) return { setting: { deployFrom, signingKeyId, reservation }, kept: null };
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0 || allowedHosts.length > MAX_ALLOWED_HOSTS || !allowedHosts.every((host) => typeof host === "string" && isAllowableHost(host))) {
    throw new Error("a hosting setting with hosts that are none");
  }
  return { setting: { deployFrom, signingKeyId, reservation, allowedHosts }, kept: null };
}

/** What the row's `hosting` stores for hosting turned off while a hosted version still serves: the place it keeps. */
export function keptHosting(reservation: string | null): string {
  return JSON.stringify({ off: true, reservation });
}

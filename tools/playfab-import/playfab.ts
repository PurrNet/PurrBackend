/**
 * The PlayFab Server API, the few calls the export needs. It reads, never writes: nothing in the title changes.
 * Every call takes the title's secret key (`X-SecretKey`), which this file never logs or puts in an error.
 */
import { DEFAULT_RETRY, fetchOrRetry, RetryableError, withRetry, type Fetch, type RetryOptions } from "./http.ts";

export interface PlayFabOptions {
  titleId: string;
  secretKey: string;
  /** `https://<titleId>.playfabapi.com` unless given (tests point it at a stand-in). */
  baseUrl?: string;
  fetch?: Fetch;
  retry?: RetryOptions;
}

/** A PlayFab user data value: its text, and whether the client could read it (`Public`) or only its owner. */
export interface PlayFabValue {
  Value?: string;
  Permission?: "Public" | "Private";
  LastUpdated?: string;
}

/** Everything the export keeps of one player: PlayFab's own shapes, unchanged, so a plan can be made again from it. */
export interface PlayFabPlayer {
  playFabId: string;
  account: {
    username: string | null;
    displayName: string | null;
    steamId: string | null;
    googlePlayId: string | null;
    created: string | null;
  };
  data: Record<string, PlayFabValue>;
  readOnly: Record<string, PlayFabValue>;
  internal: Record<string, PlayFabValue>;
  statistics: Record<string, number>;
  /** Item instances as PlayFab lists them. */
  inventory: { ItemId: string; ItemInstanceId?: string; RemainingUses?: number; CatalogVersion?: string; CustomData?: Record<string, string> }[];
  virtualCurrency: Record<string, number>;
  characters: PlayFabCharacter[];
  /** Every ban, the revoked and expired ones too. Missing in a file written before the tool read bans. */
  bans?: PlayFabBan[];
}

/** A PlayFab ban. An expired one may still say `Active`; a permanent one has no `Expires`. */
export interface PlayFabBan {
  Active?: boolean;
  Expires?: string | null;
  Reason?: string | null;
}

export interface PlayFabCharacter {
  characterId: string;
  name: string;
  type: string;
  data: Record<string, PlayFabValue>;
  readOnly: Record<string, PlayFabValue>;
  internal: Record<string, PlayFabValue>;
  statistics: Record<string, number>;
}

/** A refusal from PlayFab, with its error code (`AccountNotFound` is 1001). */
export class PlayFabError extends Error {
  readonly errorCode: number;
  constructor(message: string, errorCode: number) {
    super(message);
    this.errorCode = errorCode;
  }
}

const ACCOUNT_NOT_FOUND = 1001;

/** Error codes PlayFab answers when a title is calling too fast: worth waiting and asking again. */
const THROTTLED = new Set([429, 1199, 1214, 1342]);

/** How a segment export is waited for: PlayFab builds it in the background, usually within a minute. */
export interface SegmentExportOptions {
  pollMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

/** Hex, up to 16 digits: an id whose number has leading zeros is shorter, and PlayFab's APIs write it that way too. */
const PLAYFAB_ID_RE = /^[0-9A-F]{1,16}$/i;

/** The PlayerId column of one export file (tab-separated, a header row first). Anything that is not a PlayFab id is left out. */
export function playerIdsOfExportFile(text: string): { ids: string[]; refused: number } {
  const lines = text.split(/\r?\n/).filter((line) => line !== "");
  const column = (lines[0] ?? "").split("\t").indexOf("PlayerId");
  if (column < 0) throw new Error("a segment export file has no PlayerId column");
  const ids: string[] = [];
  let refused = 0;
  for (const line of lines.slice(1)) {
    const id = line.split("\t")[column] ?? "";
    if (PLAYFAB_ID_RE.test(id)) ids.push(id.toUpperCase());
    else refused++;
  }
  return { ids, refused };
}

/** Export files live on signed blob URLs: https only, and never sent the title's key. */
function exportUrl(line: string): string {
  let url: URL;
  try {
    url = new URL(line.trim());
  } catch {
    throw new Error("a segment export index holds a line that is not a URL");
  }
  if (url.protocol !== "https:") throw new Error("a segment export URL is not https");
  return url.toString();
}

export function createPlayFabClient(options: PlayFabOptions) {
  if (!/^[A-Za-z0-9]{1,16}$/.test(options.titleId)) throw new Error("playfab.titleId must be the title's id (letters and digits)");
  if (!options.secretKey) throw new Error("PLAYFAB_SECRET_KEY is not set");
  const baseUrl = (options.baseUrl ?? `https://${options.titleId}.playfabapi.com`).replace(/\/$/, "");
  const fetcher: Fetch = options.fetch ?? fetch;

  async function call<T>(api: string, body: Record<string, unknown>, group: "Server" | "Admin" = "Server"): Promise<T> {
    return withRetry(async () => {
      const response = await fetchOrRetry(fetcher, `${baseUrl}/${group}/${api}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-secretkey": options.secretKey },
        body: JSON.stringify(body),
      });
      const answer = (await response.json().catch(() => null)) as { code?: number; data?: T; errorCode?: number; errorMessage?: string; retryAfterSeconds?: number } | null;
      if (response.ok && answer?.data !== undefined) return answer.data;
      const errorCode = answer?.errorCode ?? response.status;
      const message = `PlayFab ${api} answered ${response.status}${answer?.errorMessage ? `: ${answer.errorMessage}` : ""}`;
      if (response.status >= 500 || THROTTLED.has(response.status) || THROTTLED.has(errorCode)) {
        throw new RetryableError(message, answer?.retryAfterSeconds !== undefined ? answer.retryAfterSeconds * 1000 : undefined);
      }
      throw new PlayFabError(message, errorCode);
    }, options.retry ?? DEFAULT_RETRY);
  }

  /** A signed export file: fetched without the title's key, sent again on a 5xx or a dropped connection. */
  async function download(url: string): Promise<string> {
    return withRetry(async () => {
      const response = await fetchOrRetry(fetcher, exportUrl(url), { method: "GET" });
      if (response.ok) return response.text();
      const message = `a segment export file answered ${response.status}`;
      if (response.status >= 500 || response.status === 429) throw new RetryableError(message);
      throw new Error(message);
    }, options.retry ?? DEFAULT_RETRY);
  }

  return {
    /**
     * Every player id of a segment. PlayFab no longer serves `GetPlayersInSegment`: this starts a segment export
     * (Admin API), waits for it, and reads the PlayerId column of its files. Nothing in the title changes.
     */
    async segmentPlayerIds(segmentId: string, wait: SegmentExportOptions = {}): Promise<string[]> {
      const sleep = wait.sleep ?? options.retry?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      const pollMs = wait.pollMs ?? 5_000;
      const maxWaitMs = wait.maxWaitMs ?? 60 * 60_000;
      const started = await call<{ ExportId?: string }>("ExportPlayersInSegment", { SegmentId: segmentId }, "Admin");
      if (!started.ExportId) throw new Error("PlayFab started no segment export");
      let waited = 0;
      for (;;) {
        const job = await call<{ State?: string; IndexUrl?: string }>("GetSegmentExport", { ExportId: started.ExportId }, "Admin");
        if (job.State === "Complete" && job.IndexUrl) {
          const index = await download(job.IndexUrl);
          const ids = new Set<string>();
          let refused = 0;
          for (const line of index.split(/\r?\n/).filter((l) => l.trim() !== "")) {
            const file = playerIdsOfExportFile(await download(line));
            for (const id of file.ids) ids.add(id);
            refused += file.refused;
          }
          if (refused > 0) wait.log?.(`export: ${refused} rows of the segment export had no PlayFab id and were left out`);
          return [...ids];
        }
        if (job.State === "Failed" || job.State === "Error") throw new Error(`PlayFab's segment export ended ${job.State}`);
        if (waited >= maxWaitMs) throw new Error(`PlayFab's segment export was not ready after ${Math.round(maxWaitMs / 60_000)} minutes`);
        wait.log?.(`export: PlayFab is building the segment export (${job.State ?? "pending"})`);
        await sleep(pollMs);
        waited += pollMs;
      }
    },

    /**
     * Everything kept of one player: account, the three data sets, statistics, inventory and currencies, characters.
     * Null when the account is gone (deleted after the segment was built).
     */
    async player(playFabId: string, characterTypes: string[] | null): Promise<PlayFabPlayer | null> {
      const one = { PlayFabId: playFabId };
      let info: { UserInfo?: any };
      try {
        info = await call<{ UserInfo?: any }>("GetUserAccountInfo", one);
      } catch (err) {
        if (err instanceof PlayFabError && err.errorCode === ACCOUNT_NOT_FOUND) return null;
        throw err;
      }
      const user = info.UserInfo ?? {};
      const data = await call<{ Data?: Record<string, PlayFabValue> }>("GetUserData", one);
      const readOnly = await call<{ Data?: Record<string, PlayFabValue> }>("GetUserReadOnlyData", one);
      const internal = await call<{ Data?: Record<string, PlayFabValue> }>("GetUserInternalData", one);
      const stats = await call<{ Statistics?: { StatisticName: string; Value: number }[] }>("GetPlayerStatistics", one);
      const inventory = await call<{ Inventory?: PlayFabPlayer["inventory"]; VirtualCurrency?: Record<string, number> }>("GetUserInventory", one);
      const banned = await call<{ BanData?: PlayFabBan[] }>("GetUserBans", one);
      const listed = await call<{ Characters?: { CharacterId: string; CharacterName?: string; CharacterType?: string }[] }>("GetAllUsersCharacters", one);
      const characters: PlayFabCharacter[] = [];
      for (const c of listed.Characters ?? []) {
        const type = c.CharacterType ?? "";
        if (characterTypes && !characterTypes.includes(type)) continue;
        const ofCharacter = { PlayFabId: playFabId, CharacterId: c.CharacterId };
        const cData = await call<{ Data?: Record<string, PlayFabValue> }>("GetCharacterData", ofCharacter);
        const cReadOnly = await call<{ Data?: Record<string, PlayFabValue> }>("GetCharacterReadOnlyData", ofCharacter);
        const cInternal = await call<{ Data?: Record<string, PlayFabValue> }>("GetCharacterInternalData", ofCharacter);
        const cStats = await call<{ CharacterStatistics?: Record<string, number> }>("GetCharacterStatistics", ofCharacter);
        characters.push({
          characterId: c.CharacterId,
          name: c.CharacterName ?? "",
          type,
          data: cData.Data ?? {},
          readOnly: cReadOnly.Data ?? {},
          internal: cInternal.Data ?? {},
          statistics: cStats.CharacterStatistics ?? {},
        });
      }
      return {
        playFabId,
        account: {
          username: user.Username ?? null,
          displayName: user.TitleInfo?.DisplayName ?? null,
          steamId: user.SteamInfo?.SteamId ?? null,
          googlePlayId: user.GooglePlayGamesInfo?.GooglePlayGamesPlayerId ?? null,
          created: user.Created ?? null,
        },
        data: data.Data ?? {},
        readOnly: readOnly.Data ?? {},
        internal: internal.Data ?? {},
        statistics: Object.fromEntries((stats.Statistics ?? []).map((s) => [s.StatisticName, s.Value])),
        inventory: inventory.Inventory ?? [],
        virtualCurrency: inventory.VirtualCurrency ?? {},
        characters,
        // Only what a plan reads: a ban's address fields are personal data nothing here needs.
        bans: (banned.BanData ?? []).map(({ Active, Expires, Reason }) => ({ Active, Expires, Reason })),
      };
    },
  };
}

export type PlayFabClient = ReturnType<typeof createPlayFabClient>;

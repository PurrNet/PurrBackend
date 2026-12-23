import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqliteConfigLog,
  createSqliteEntityStore,
  createSqliteInventoryStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
  createSqliteStatsStore,
} from "../src/local/stores.ts";
import type { ObjectStorage } from "../src/ports.ts";
import type { Fetch } from "../tools/playfab-import/http.ts";
import { createPlayFabClient, playerIdsOfExportFile } from "../tools/playfab-import/playfab.ts";
import { backendClient, exportPlayers, importBundles, parseMapping, planBundles, planPlayer, refreshMappings } from "../tools/playfab-import/steps.ts";

// The PlayFab migration tool end to end: a stand-in for PlayFab's Server API (three players: one
// with Steam linked, two with a username and password), the real backend app behind the tool's fetch, and the
// three steps stopped and run again. Nothing here talks to the network.

const SECRET = "sk_test";
const PUBLIC = "pk_pub_test";
const ADMIN = "ak_test";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };
const quick = { attempts: 4, baseDelayMs: 0, maxDelayMs: 0, sleep: async () => {} };

const value = (v: unknown, permission: "Public" | "Private" = "Private") => ({ Value: typeof v === "string" ? v : JSON.stringify(v), Permission: permission });

/** Three PlayFab players of a character-based title. */
function playFabTitle() {
  const players: Record<string, any> = {
    AAAA000000000001: {
      UserInfo: { Username: "ada", SteamInfo: { SteamId: "76561198000000001" }, TitleInfo: { DisplayName: "Ada" } },
      ReadOnly: { Admin: value(2), Mute: value("false"), MuteList: value(["x"]) },
      Data: {},
      Internal: { Notes: value("internal note") },
      Statistics: [{ StatisticName: "Play Time", Value: 7200 }],
      Inventory: [{ ItemId: "pet_cat", ItemInstanceId: "i1" }, { ItemId: "skin_ticket", ItemInstanceId: "i2", RemainingUses: 3 }, { ItemId: "old_thing", ItemInstanceId: "i3" }],
      VirtualCurrency: { GC: 1500 },
      Characters: [
        { CharacterId: "CHAR0001", CharacterName: "Adamant", CharacterType: "main", ReadOnly: { stats: value({ hp: 99 }, "Public"), bank: value([1, 2]), CharacterName: value("Adamant", "Public") }, Data: { hotbar_data: value([3]) }, Stats: { "Level": 1200, Deaths: 7 } },
        { CharacterId: "CHAR0002", CharacterName: "Test", CharacterType: "test", ReadOnly: {}, Data: {}, Stats: {} },
      ],
    },
    BBBB000000000002: {
      UserInfo: { Username: "bob" },
      ReadOnly: { Admin: value(0) },
      Data: {},
      Internal: {},
      Statistics: [],
      Inventory: [],
      VirtualCurrency: { GC: 0 },
      Characters: [{ CharacterId: "CHAR0003", CharacterName: "Bobby", CharacterType: "main", ReadOnly: { stats: value({ hp: 5 }, "Public") }, Data: {}, Stats: { "Level": 40 } }],
    },
    CCCC000000000003: {
      UserInfo: { Username: "cyd" },
      ReadOnly: {},
      Data: {},
      Internal: {},
      Statistics: [{ StatisticName: "Play Time", Value: 60 }],
      Inventory: [],
      VirtualCurrency: { GC: 25 },
      Characters: [],
    },
  };
  const calls: string[] = [];
  let failAt: { api: string; times: number; status: number } | null = null;
  let reading = 0;
  let mostAtOnce = 0;
  let exportsStarted = 0;
  let pollsUntilDone = 0;
  // PlayFab's segment export: a job, polled until Complete, whose index lists TSV files on blob storage. The files are
  // signed URLs: the secret key must never be sent there.
  const ids = Object.keys(players);
  const tsv = (rows: string[]) => ["TitleId\tPlayerId\tDisplayName", ...rows.map((id) => `ABC12\t${id}\t`)].join("\n");
  const blobs: Record<string, string> = {
    "https://blob.test/export/index.txt?sig=1": "https://blob.test/export/p1.tsv?sig=1\nhttps://blob.test/export/p2.tsv?sig=1\n",
    // The real export writes ids in lower case; PlayFab's APIs and session tickets use upper case.
    "https://blob.test/export/p1.tsv?sig=1": tsv(ids.slice(0, 2).map((id) => id.toLowerCase())),
    // DDDD...4 is in the segment but its account is gone (deleted after the segment was built).
    "https://blob.test/export/p2.tsv?sig=1": tsv([...ids.slice(2), "DDDD000000000004", "not-a-playfab-id"]),
  };
  const fetcher: Fetch = async (url, init) => {
    if (url.startsWith("https://blob.test/")) {
      calls.push("blob");
      assert.equal((init?.headers as Record<string, string> | undefined)?.["x-secretkey"], undefined, "the key never goes to blob storage");
      return blobs[url] === undefined ? new Response("missing", { status: 404 }) : new Response(blobs[url]);
    }
    assert.equal((init?.headers as Record<string, string>)["x-secretkey"], "playfab-secret");
    const api = url.split(/\/(?:Server|Admin)\//)[1];
    calls.push(api);
    if (failAt && failAt.api === api && failAt.times > 0) {
      failAt.times--;
      if (failAt.status === 0) throw new Error("socket hang up");
      return Response.json({ code: failAt.status, errorCode: failAt.status === 429 ? 1199 : 1000, errorMessage: "nope", retryAfterSeconds: 0 }, { status: failAt.status });
    }
    const body = JSON.parse(String(init?.body));
    const p = players[body.PlayFabId];
    const ok = (data: unknown) => Response.json({ code: 200, status: "OK", data });
    const character = () => p.Characters.find((c: any) => c.CharacterId === body.CharacterId);
    switch (api) {
      // GetPlayersInSegment is gone from PlayFab (it answers 404 like any unknown API): only the export is served.
      case "ExportPlayersInSegment":
        assert.equal(url, "http://playfab.test/Admin/ExportPlayersInSegment");
        assert.equal(body.SegmentId, "ALLPLAYERS");
        exportsStarted++;
        pollsUntilDone = 1;
        return ok({ SegmentId: body.SegmentId, ExportId: "EXPORT1" });
      case "GetSegmentExport":
        assert.equal(body.ExportId, "EXPORT1");
        if (pollsUntilDone-- > 0) return ok({ State: "InProgress" });
        return ok({ State: "Complete", IndexUrl: "https://blob.test/export/index.txt?sig=1" });
      case "GetUserAccountInfo": {
        if (!p) return Response.json({ code: 400, status: "BadRequest", error: "AccountNotFound", errorCode: 1001, errorMessage: "User not found" }, { status: 400 });
        // How many players are read at once.
        reading++;
        mostAtOnce = Math.max(mostAtOnce, reading);
        await new Promise((resolve) => setTimeout(resolve, 5));
        reading--;
        return ok({ UserInfo: p.UserInfo });
      }
      case "GetUserData": return ok({ Data: p.Data });
      case "GetUserReadOnlyData": return ok({ Data: p.ReadOnly });
      case "GetUserInternalData": return ok({ Data: p.Internal });
      case "GetPlayerStatistics": return ok({ Statistics: p.Statistics });
      case "GetUserInventory": return ok({ Inventory: p.Inventory, VirtualCurrency: p.VirtualCurrency });
      case "GetAllUsersCharacters": return ok({ Characters: p.Characters.map(({ CharacterId, CharacterName, CharacterType }: any) => ({ CharacterId, CharacterName, CharacterType })) });
      case "GetUserBans": return ok({ BanData: p.Bans ?? [] });
      case "GetCharacterData": return ok({ Data: character().Data });
      case "GetCharacterReadOnlyData": return ok({ Data: character().ReadOnly });
      case "GetCharacterInternalData": return ok({ Data: {} });
      case "GetCharacterStatistics": return ok({ CharacterStatistics: character().Stats });
    }
    return Response.json({ code: 404, errorCode: 1123, errorMessage: "unknown api" }, { status: 404 });
  };
  return { players, fetcher, calls, exportsStarted: () => exportsStarted, mostAtOnce: () => mostAtOnce, fail: (api: string, times: number, status: number) => void (failAt = { api, times, status }) };
}

const MAPPING = {
  source: "playfab",
  playfab: { titleId: "ABC12", segmentId: "ALLPLAYERS" },
  backend: { url: "http://backend.test", scope: "production" },
  match: { steam: true },
  player: {
    data: [
      { from: "readOnly", key: "Admin", to: "adminLevel" },
      { from: "readOnly", key: "Mute", to: "muted" },
      { from: "readOnly", key: "MuteList", to: "muteList" },
    ],
    stats: { "Play Time": "playTime" },
    currencies: { GC: "gold" },
    items: { pet_cat: "pet.cat", skin_ticket: "ticket.skin" },
  },
  characters: {
    type: "characters",
    characterTypes: ["main"],
    data: [
      { from: "data", key: "hotbar_data", to: "hotbar" },
      { from: "readOnly", key: "CharacterName", to: "displayName" },
      { from: "readOnly", key: "*", to: "*" },
    ],
    public: "playfab",
    stats: { "Level": "totalLevel", Deaths: "deaths" },
  },
};

function backendApp(): { app: App; fetcher: Fetch } {
  const db = openDatabase(":memory:");
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[SECRET, "game"], [PUBLIC, "game"], [ADMIN, "game"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    stats: createSqliteStatsStore(db),
    configLog: createSqliteConfigLog(db),
    entities: createSqliteEntityStore(db),
    inventory: createSqliteInventoryStore(db),
    privacy: createSqlitePrivacyLog(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
  });
  return { app, fetcher: (url, init) => app.fetch(new Request(url, init), { address: "203.0.113.20" }) };
}

async function admin(app: App, path: string, body: unknown) {
  const res = await app.fetch(new Request(`http://backend.test${path}`, { method: "PUT", headers: { authorization: `Bearer ${ADMIN}` }, body: JSON.stringify(body) }), { address: "203.0.113.20" });
  assert.equal(res.status, 200, await res.text());
}

async function configure(app: App) {
  await admin(app, "/api/admin/policy", { version: 1, data: { default: "write", rules: [] }, files: { default: "write", rules: [] }, entities: [{ name: "characters", player: "read", maxPerPlayer: 5, public: true }] });
  await admin(app, "/api/admin/items", { version: 1, items: [{ name: "gold", kind: "currency" }, { name: "pet.cat", maxStack: 1 }, { name: "ticket.skin", maxStack: 99 }] });
  await admin(app, "/api/admin/stats", { version: 1, stats: [{ name: "playTime", aggregation: "sum" }, { name: "totalLevel", aggregation: "max", entity: "characters" }, { name: "deaths", aggregation: "sum", entity: "characters" }] });
}

async function get(app: App, path: string, key = SECRET, session?: string) {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (session) headers["x-player-session"] = session;
  const res = await app.fetch(new Request(`http://backend.test${path}`, { headers }), { address: "203.0.113.20" });
  return { status: res.status, body: (await res.json()) as any };
}

test("the mapping refuses what it cannot use, naming every problem", () => {
  assert.throws(() => parseMapping({ source: "Play Fab", playfab: {}, backend: { url: "ftp://x" }, player: { data: [{ from: "title", key: "*", to: "x" }] } }), (err: Error) => {
    for (const part of ["source", "playfab.titleId", "playfab.segmentId", "backend.url", 'player.data[0].from', 'player.data[0]: a "*" rule']) assert.ok(err.message.includes(part), part);
    return true;
  });
});

test("a plan maps keys, statistics, currencies, items and characters, and lists what it leaves out", () => {
  const mapping = parseMapping(MAPPING);
  const planned = planPlayer({
    playFabId: "AAAA000000000001",
    account: { username: "ada", displayName: "Ada", steamId: "76561198000000001", googlePlayId: null, created: null },
    data: {},
    readOnly: { Admin: value(2), Mute: value("false"), Weird: value("x") },
    internal: {},
    statistics: { "Play Time": 10, Halloween: 3 },
    inventory: [{ ItemId: "pet_cat" }, { ItemId: "skin_ticket", RemainingUses: 2 }, { ItemId: "skin_ticket", RemainingUses: 1 }, { ItemId: "gone" }],
    virtualCurrency: { GC: 40, ZZ: 5 }, bans: [],
    characters: [{ characterId: "C1", name: "Adamant", type: "main", data: { hotbar_data: value([1]) }, readOnly: { stats: value({ hp: 1 }, "Public") }, internal: {}, statistics: { "Level": 5 } }],
  }, mapping);
  assert.equal(planned.match, "steam:76561198000000001");
  assert.deepEqual(planned.bundle.data, { adminLevel: 2, muted: false });
  assert.deepEqual(planned.bundle.stats, { playTime: 10 });
  assert.deepEqual(planned.bundle.items, { gold: 40, "pet.cat": 1, "ticket.skin": 3 });
  assert.deepEqual(planned.bundle.entities, [{ id: "C1", type: "characters", name: "Adamant", data: { hotbar: [1], stats: { hp: 1 } }, public: ["stats"], stats: { totalLevel: 5 } }]);
  assert.deepEqual(planned.skipped.sort(), ["currency:ZZ", "item:gone", "readOnly:Weird", "statistic:Halloween"]);
});

test("a plan takes only the character types the mapping names, even from an export that read them all", () => {
  const mapping = parseMapping(MAPPING);
  const character = (characterId: string, type: string) => ({ characterId, name: characterId, type, data: {}, readOnly: {}, internal: {}, statistics: {} });
  const planned = planPlayer({
    playFabId: "AAAA000000000008",
    account: { username: null, displayName: null, steamId: null, googlePlayId: null, created: null },
    data: {}, readOnly: {}, internal: {}, statistics: {}, inventory: [], virtualCurrency: {},
    bans: [],
    characters: [character("C1", "main"), character("C2", "test")],
  }, mapping);
  assert.deepEqual((planned.bundle.entities as { id: string }[]).map((e) => e.id), ["C1"]);
  assert.deepEqual(planned.skipped, ["characterType:test"]);
});

test("each PlayFab character type can become its own entity type, so a game's alpha characters stay apart", () => {
  const mapping = parseMapping({
    ...MAPPING,
    characters: { ...MAPPING.characters, type: undefined, characterTypes: { main: "characters", alpha1: "alphaCharacters" } },
  });
  const character = (characterId: string, type: string) => ({ characterId, name: characterId, type, data: {}, readOnly: {}, internal: {}, statistics: {} });
  const planned = planPlayer({
    playFabId: "AAAA000000000006",
    account: { username: null, displayName: null, steamId: null, googlePlayId: null, created: null },
    data: {}, readOnly: {}, internal: {}, statistics: {}, inventory: [], virtualCurrency: {},
    bans: [],
    characters: [character("C1", "main"), character("C2", "alpha1"), character("C3", "dev")],
  }, mapping);
  assert.deepEqual((planned.bundle.entities as { id: string; type: string }[]).map((e) => [e.id, e.type]), [["C1", "characters"], ["C2", "alphaCharacters"]]);
  assert.deepEqual(planned.skipped, ["characterType:dev"]);
  assert.deepEqual(mapping.characters?.characterTypes, ["main", "alpha1"], "the export reads only the mapped types");

  assert.throws(() => parseMapping({ ...MAPPING, characters: { ...MAPPING.characters, type: undefined } }), /characters.type/);
  assert.throws(() => parseMapping({ ...MAPPING, characters: { ...MAPPING.characters, characterTypes: { main: 5 } } }), /characterTypes/);
});

test("a prefix rule packs many small keys into one value, so a holder stays under its key limit", () => {
  const mapping = parseMapping({
    ...MAPPING,
    player: {
      ...MAPPING.player,
      data: [
        { from: "readOnly", key: "kc_*", to: "keycards" },
        { from: "readOnly", key: "tut_*", to: "*" },
        { from: "readOnly", key: "flag_*", to: "flags" },
      ],
      public: "playfab",
    },
  });
  const planned = planPlayer({
    playFabId: "AAAA000000000007",
    account: { username: null, displayName: null, steamId: null, googlePlayId: null, created: null },
    data: {},
    readOnly: {
      kc_a1: value(1, "Private"), kc_b2: value("open", "Private"),
      tut_boat: value(true, "Private"),
      flag_x: value(1, "Public"), flag_y: value(2, "Public"),
      other: value(3),
    },
    internal: {}, statistics: {}, inventory: [], virtualCurrency: {}, characters: [], bans: [],
  }, mapping);
  assert.deepEqual(planned.bundle.data, { keycards: { kc_a1: 1, kc_b2: "open" }, tut_boat: true, flags: { flag_x: 1, flag_y: 2 } });
  assert.deepEqual(planned.bundle.public, ["flags"], "a packed value is public only when every key in it was");
  assert.deepEqual(planned.skipped, ["readOnly:other"]);
});

test("two PlayFab keys mapped onto one Purr key: the first rule keeps it, the other is listed, never overwritten", () => {
  const mapping = parseMapping({
    ...MAPPING,
    player: { ...MAPPING.player, data: [{ from: "readOnly", key: "*", to: "*" }, { from: "internal", key: "*", to: "*" }] },
  });
  const planned = planPlayer({
    playFabId: "AAAA000000000009",
    account: { username: null, displayName: null, steamId: null, googlePlayId: null, created: null },
    data: {}, readOnly: { save: value({ from: "readOnly" }) }, internal: { save: value({ from: "internal" }) },
    statistics: {}, inventory: [], virtualCurrency: {}, characters: [], bans: [],
  }, mapping);
  assert.deepEqual(planned.bundle.data, { save: { from: "readOnly" } });
  assert.deepEqual(planned.skipped, ["internal:save (name taken: save)"]);
  assert.equal(planned.match, null, "no Steam: it waits for a claim");
});

test("export, plan, import: stopped and run again at every step, each player arrives once; claims finish the rest", async () => {
  const out = await mkdtemp(join(tmpdir(), "playfab-import-"));
  try {
    const mapping = parseMapping(MAPPING);
    const log = () => {};
    const title = playFabTitle();
    const playfab = createPlayFabClient({ titleId: "ABC12", secretKey: "playfab-secret", baseUrl: "http://playfab.test", fetch: title.fetcher, retry: quick });

    // Export: stopped after one player, then a PlayFab throttle (sent again) and a dropped connection (the run fails).
    await exportPlayers(playfab, mapping, out, log, { limit: 1 });
    assert.equal((await readdir(join(out, "players"))).length, 1);
    title.fail("GetUserInventory", 1, 429);
    title.fail("GetPlayerStatistics", 99, 0);
    await assert.rejects(exportPlayers(playfab, mapping, out, log));
    title.fail("GetPlayerStatistics", 0, 0);
    const exported = await exportPlayers(playfab, mapping, out, log);
    assert.deepEqual([exported.finished, (await readdir(join(out, "players"))).filter((f) => f.endsWith(".json")).length], [true, 3]);
    assert.deepEqual(exported.gone, ["DDDD000000000004"], "a player whose account is gone is listed, and the export goes on");
    const accountReads = title.calls.filter((c) => c === "GetUserAccountInfo").length;
    await exportPlayers(playfab, mapping, out, log);
    assert.equal(title.calls.filter((c) => c === "GetUserAccountInfo").length, accountReads, "a finished export reads nobody again");
    assert.equal(title.exportsStarted(), 1, "the segment's ids are kept: a stopped export never starts another PlayFab export");
    const ada = JSON.parse(await readFile(join(out, "players", "AAAA000000000001.json"), "utf8"));
    assert.deepEqual(ada.characters.map((c: any) => c.characterId), ["CHAR0001"], "only the character types asked for");

    // Plan, checked by the backend (dry runs: it stores nothing).
    const { app, fetcher } = backendApp();
    await configure(app);
    const backend = backendClient(mapping, SECRET, { fetch: fetcher, retry: quick });
    const report = await planBundles(mapping, out, log, { backend });
    assert.deepEqual([report.players, report.matched, report.waitingForClaim, report.withProblems], [3, 1, 2, 0]);
    assert.equal(report.skipped["item:old_thing"], 1);
    assert.equal(report.skipped["internal:Notes"], 1);
    assert.equal((await get(app, "/api/server/imports/playfab/AAAA000000000001")).status, 404, "a plan stores nothing");

    // Import, stopped after one bundle, then run again: staged once each, the Steam player applied.
    await importBundles(mapping, out, backend, log, { applyMatched: true, limit: 1 });
    const summary = await importBundles(mapping, out, backend, log, { applyMatched: true });
    assert.deepEqual([summary.staged, summary.applied], [2, 0], "the first run did the first bundle; the second, the other two");
    const again = await importBundles(mapping, out, backend, log, { applyMatched: true });
    assert.deepEqual([again.staged, again.applied], [0, 0], "a third run does nothing");

    const ada1 = `/api/server/players/${encodeURIComponent("steam:76561198000000001")}`;
    const inventory = (await get(app, `${ada1}/inventory`)).body.items.map((i: any) => [i.item, i.count]).sort();
    assert.deepEqual(inventory, [["gold", 1500], ["pet.cat", 1], ["ticket.skin", 3]]);
    const mappings = JSON.parse(await readFile(join(out, "mappings.json"), "utf8"));
    const entityId = mappings.AAAA000000000001.entities.CHAR0001;
    assert.equal(mappings.AAAA000000000001.playerId, "steam:76561198000000001");
    const character = `${ada1}/entities/characters/${entityId}`;
    assert.deepEqual((await get(app, `${character}/data/bank`)).body.value, [1, 2]);
    assert.equal((await get(app, `${character}/data/stats`)).body.visibility, "public");
    assert.equal((await get(app, `${character}/data/displayName`)).body.value, "Adamant");
    assert.equal((await get(app, `${character}/stats`)).body.stats.find((s: any) => s.name === "totalLevel").value, 1200);

    // Bob had no Steam: his old account waits until he claims it in the game. The game's server checks his old
    // login (PlayFab's AuthenticateSessionTicket) and his Purr session (a server ticket), then applies it to him.
    const signIn = await app.fetch(
      new Request("http://backend.test/api/lobby/auth", { method: "POST", headers: { authorization: `Bearer ${PUBLIC}` }, body: JSON.stringify({ provider: "system-uuid", credentials: { deviceId: "bob-pc" } }) }),
      { address: "203.0.113.20" }
    );
    const bob = (await signIn.json()) as any;
    const claimed = await backend.apply(bob.playerId, "BBBB000000000002");
    assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
    const bobsCharacters = (await get(app, "/api/player/entities/characters", PUBLIC, bob.sessionToken)).body.entities;
    assert.deepEqual(bobsCharacters.map((c: any) => c.name), ["Bobby"]);

    // The tool reads every mapping back, the claims made in the game included.
    const all = await refreshMappings(out, backend, log);
    assert.deepEqual(Object.keys(all).sort(), ["AAAA000000000001", "BBBB000000000002"]);
    assert.equal(all.BBBB000000000002.playerId, bob.playerId);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

const exportedPlayer = (bans: unknown) => ({
  playFabId: "AAAA000000000001",
  account: { username: null, displayName: null, steamId: null, googlePlayId: null, created: null },
  data: {}, readOnly: {}, internal: {}, statistics: {}, inventory: [], virtualCurrency: {}, characters: [],
  ...(bans === undefined ? {} : { bans }),
}) as any;

test("a plan takes the longest ban still in force, with its reason, whatever PlayFab still calls active", () => {
  const at = new Date("2026-12-23T12:00:00Z");
  const plan = (bans: unknown, mapping: unknown = MAPPING) => planPlayer(exportedPlayer(bans), parseMapping(mapping), at);
  const ended = { Active: true, Expires: "2026-12-01T00:00:00Z", Reason: "old" };
  const revoked = { Active: false, Reason: "a mistake" };
  const week = { Active: true, Expires: "2026-12-30T00:00:00Z", Reason: "Spam" };
  const month = { Active: true, Expires: "2027-01-23T00:00:00.1234567Z", Reason: "Cheating" };
  const forever = { Active: true, Reason: "Aimbot" };
  assert.equal(plan([]).bundle.ban, undefined);
  assert.equal(plan([ended, revoked]).bundle.ban, undefined, "expired bans may still read Active; a revoked one has no end");
  assert.deepEqual(plan([week, ended, month]).bundle.ban, { expiresAt: "2027-01-23T00:00:00.123Z", reason: "Cheating" });
  assert.deepEqual(plan([month, forever, revoked]).bundle.ban, { expiresAt: null, reason: "Aimbot" });
  assert.deepEqual(plan([{ Active: true }]).bundle.ban, { expiresAt: null }, "no reason given");
  // An end that cannot be read is a problem to look at, never a ban dropped in silence.
  assert.deepEqual(plan([{ Active: true, Expires: "whenever" }]).bundle.ban, { expiresAt: "whenever" });

  const off = plan([forever], { ...MAPPING, player: { ...MAPPING.player, bans: false } });
  assert.deepEqual([off.bundle.ban, off.skipped], [undefined, ["ban"]]);
  assert.throws(() => parseMapping({ ...MAPPING, player: { ...MAPPING.player, bans: "yes" } }), /player\.bans/);
  // A player exported before the tool read bans: said, not taken for a player without one.
  assert.deepEqual(plan(undefined).skipped, ["bans (exported by an older version: export this player again)"]);
});

test("a PlayFab ban is exported, planned and applied: the Steam player is banned, the reason kept for the server", async () => {
  const out = await mkdtemp(join(tmpdir(), "playfab-import-"));
  try {
    const mapping = parseMapping(MAPPING);
    const title = playFabTitle();
    title.players.AAAA000000000001.Bans = [{ BanId: "B1", PlayFabId: "AAAA000000000001", Active: true, Expires: "2099-01-01T00:00:00Z", Reason: "Aimbot" }];
    const playfab = createPlayFabClient({ titleId: "ABC12", secretKey: "playfab-secret", baseUrl: "http://playfab.test", fetch: title.fetcher, retry: quick });
    await exportPlayers(playfab, mapping, out, () => {});
    const { app, fetcher } = backendApp();
    await configure(app);
    const backend = backendClient(mapping, SECRET, { fetch: fetcher, retry: quick });
    // The project's policy shows every name to its player: the reason would be theirs to read, so the plan says so.
    const visible = await planBundles(mapping, out, () => {}, { backend });
    assert.deepEqual([visible.banned, Object.keys(visible.problems)], [1, ["ban_reason_visible"]]);
    await admin(app, "/api/admin/policy", { version: 1, data: { default: "write", rules: [{ match: "private.*", player: "none" }] }, files: { default: "write", rules: [] }, entities: [{ name: "characters", player: "read", maxPerPlayer: 5, public: true }] });
    assert.equal((await planBundles(mapping, out, () => {}, { backend })).withProblems, 0);
    await importBundles(mapping, out, backend, () => {}, { applyMatched: true });
    const ada = `/api/server/players/${encodeURIComponent("steam:76561198000000001")}`;
    assert.deepEqual((await get(app, `${ada}/ban`)).body, { banned: true, expiresAt: "2099-01-01T00:00:00.000Z" });
    assert.equal((await get(app, `${ada}/data/private.ban`)).body.value.reason, "Aimbot");
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test("a bundle with problems is listed in the plan and never staged", async () => {
  const out = await mkdtemp(join(tmpdir(), "playfab-import-"));
  try {
    const mapping = parseMapping({ ...MAPPING, player: { ...MAPPING.player, currencies: { GC: "gems" } } });
    const title = playFabTitle();
    const playfab = createPlayFabClient({ titleId: "ABC12", secretKey: "playfab-secret", baseUrl: "http://playfab.test", fetch: title.fetcher, retry: quick });
    await exportPlayers(playfab, mapping, out, () => {});
    const { app, fetcher } = backendApp();
    await configure(app);
    const backend = backendClient(mapping, SECRET, { fetch: fetcher, retry: quick });
    const report = await planBundles(mapping, out, () => {}, { backend });
    assert.equal(report.problems.unknown_item.count, 2, "ada and cyd hold GC; bob has none");
    const summary = await importBundles(mapping, out, backend, () => {}, { applyMatched: true });
    assert.deepEqual([summary.staged, summary.skippedWithProblems], [1, 2]);
    assert.equal((await get(app, "/api/server/imports/playfab/CCCC000000000003")).status, 404);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test("an export reads several players at once when asked, and still stops at --limit", async () => {
  const out = await mkdtemp(join(tmpdir(), "playfab-import-"));
  try {
    const mapping = parseMapping(MAPPING);
    const title = playFabTitle();
    const playfab = createPlayFabClient({ titleId: "ABC12", secretKey: "playfab-secret", baseUrl: "http://playfab.test", fetch: title.fetcher, retry: quick });
    await exportPlayers(playfab, mapping, out, () => {}, { limit: 2, concurrency: 3 });
    assert.equal((await readdir(join(out, "players"))).filter((f) => f.endsWith(".json")).length, 2);
    const done = await exportPlayers(playfab, mapping, out, () => {}, { concurrency: 3 });
    assert.deepEqual([done.finished, done.exported], [true, 3]);
    assert.ok(title.mostAtOnce() > 1, "players were read side by side");
    assert.equal(title.calls.filter((c) => c === "GetUserAccountInfo").length, 4, "each player read once, the gone account asked once");
    await assert.rejects(exportPlayers(playfab, mapping, out, () => {}, { concurrency: 0 }), /concurrency/);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test("a segment export file gives its PlayFab ids as PlayFab's APIs write them, short ones included", () => {
  // PlayFab ids are hex up to 16 digits; one with a leading zero is shorter (GetUserAccountInfo answers it that way).
  const file = "TitleId\tPlayerId\tPlayerIdLong\nABC12\t368082e5bb470112\t1\nABC12\tb6db6c9dd2794d0\t2\nABC12\t\t3\nABC12\tnot-an-id\t4\n";
  assert.deepEqual(playerIdsOfExportFile(file), { ids: ["368082E5BB470112", "B6DB6C9DD2794D0"], refused: 2 });
  assert.throws(() => playerIdsOfExportFile("TitleId\tName\nABC12\tx\n"), /PlayerId column/);
});

test("reading the mappings back asks only about the old accounts the import staged", async () => {
  const out = await mkdtemp(join(tmpdir(), "playfab-import-"));
  try {
    const mapping = parseMapping(MAPPING);
    const title = playFabTitle();
    const playfab = createPlayFabClient({ titleId: "ABC12", secretKey: "playfab-secret", baseUrl: "http://playfab.test", fetch: title.fetcher, retry: quick });
    await exportPlayers(playfab, mapping, out, () => {});
    const { app, fetcher } = backendApp();
    await configure(app);
    const backend = backendClient(mapping, SECRET, { fetch: fetcher, retry: quick });
    await planBundles(mapping, out, () => {}, { backend });

    const asked: string[] = [];
    const counting = { ...backend, get: (id: string) => (asked.push(id), backend.get(id)) };
    assert.deepEqual(await refreshMappings(out, counting, () => {}), {}, "nothing imported: nothing to read");
    assert.deepEqual(asked, [], "and nobody asked about");

    await importBundles(mapping, out, backend, () => {}, { applyMatched: true, limit: 1 });
    const all = await refreshMappings(out, counting, () => {});
    assert.deepEqual(asked, ["AAAA000000000001"], "only the one staged");
    assert.equal(all.AAAA000000000001.playerId, "steam:76561198000000001");
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test("the tool takes only a secret key for the backend", () => {
  assert.throws(() => backendClient(parseMapping(MAPPING), "ak_test"), /secret key/);
  assert.throws(() => createPlayFabClient({ titleId: "ABC12", secretKey: "" }), /PLAYFAB_SECRET_KEY/);
});

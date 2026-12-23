# PlayFab → PurrNet Backend migration

Moves a PlayFab title's players into a PurrNet Backend project: account data, characters and their saves, statistics,
virtual currency balances, inventory items and bans.

Node 24, no dependencies. Every step can be stopped (Ctrl+C, a crash, PlayFab throttling) and run again as it is.

## What you need

- The PlayFab title id and its **secret key** (Title settings → Secret Keys), and the id of a segment holding every
  player (PlayFab's built-in "All Players" segment; its id is in the segment's URL in Game Manager).
- The Purr project's **secret key** (`sk_...`) for the scope you import into. Try `editor` or `staging` first.
- The project configured for what you import: the entity type for characters in the access policy, the stats, and
  the currencies and items in the item catalog. `plan --check` tells you what is missing.

Keys come from the environment only: `PLAYFAB_SECRET_KEY`, `PURR_SECRET_KEY`. Never put them in the mapping file.

## Steps

```bash
# 1. Read PlayFab. Lists the segment through PlayFab's segment export (Admin API: GetPlayersInSegment is gone), keeps
#    the ids in migration/segment-players.json, then writes migration/players/<PlayFabId>.json; no player changes.
PLAYFAB_SECRET_KEY=... npm run playfab-import -- export --mapping mapping.json --out migration

# 2. Dry run. Writes migration/plan/<PlayFabId>.json and migration/plan-report.json. --check asks the backend to check
#    every bundle against the project (stores nothing). Read the report: "problems" must be empty, and "skipped"
#    lists every key, statistic, currency and item the mapping leaves out.
PURR_SECRET_KEY=sk_... npm run playfab-import -- plan --mapping mapping.json --out migration --check

# 3. Stage every bundle; --apply-matched also applies those with Steam linked to the player `steam:<SteamId64>`.
PURR_SECRET_KEY=sk_... npm run playfab-import -- import --mapping mapping.json --out migration --apply-matched

# 4. Later, any time: read every old id → player mapping back, claims made in the game included.
PURR_SECRET_KEY=sk_... npm run playfab-import -- mappings --mapping mapping.json --out migration
```

`--limit <n>` stops `export` or `import` after n players (to try a few first). `--concurrency <n>` (1 to 32, default 1)
reads n players at once in `export`: each player is about ten PlayFab calls, so one at a time takes hours for a few
thousand players. PlayFab's throttling answers are waited out. `migration/` holds player data: keep it
private and delete it when the migration is over.

## The mapping file

Start from `example.mapping.json` (a character-based game: account values, one currency, cosmetic items, characters
with saves and stats). Fields:

| Field | |
| --- | --- |
| `source` | the name the backend files these under (`playfab`) |
| `playfab.titleId`, `playfab.segmentId` | which title and which players |
| `backend.url`, `backend.scope` | where to import (`production` unless set) |
| `match.steam` | players with Steam linked map to `steam:<SteamId64>`, the id a Steam sign-in gets |
| `player.data`, `characters.data` | rules, first match wins: `{ from: "data" \| "readOnly" \| "internal", key, to }`; `key: "*"` takes every key no earlier rule took, under its own name. A prefix (`key: "kc_*"`) takes the keys that start with it: with `to: "*"` each under its own name, with a name (`to: "keycards"`) all of them packed into one object under that name, keyed by their PlayFab names, so a holder with many small flags stays under its 100 keys (public only when every packed key was). A key no rule takes is left out (and listed) |
| `player.public`, `characters.public` | which keys are written public: `"playfab"` (those PlayFab marks Public) or a list of Purr keys |
| `player.stats`, `characters.stats` | PlayFab statistic → Purr stat. Purr names have no spaces |
| `player.currencies` | PlayFab currency code → Purr currency item |
| `player.items` | PlayFab ItemId → Purr item; `"*": "*"` keeps every other item's name. Consumables count their remaining uses |
| `characters.type`, `characters.characterTypes` | the Purr entity type characters become, and which PlayFab CharacterTypes to take (all when left out). `characterTypes` can instead map each PlayFab type to its own entity type, `{ "release": "characters", "alpha1": "alphaCharacters" }` (then `type` is not needed): a game's alpha or beta characters stay apart, and the project can hide a type later by taking it out of its access policy (its entities are kept). A type not listed is left out and counted as `characterType:<name>` |

Values: PlayFab stores text; text that is JSON is imported as that JSON, anything else as a string.

## Bans

A player's PlayFab ban comes with them: of the bans still in force, the one that ends last. Applying the import bans the
player (README, "Player bans") until the same time, or for good, and never shortens a ban your game set.

- The reason is kept in the player's data as `private.ban` (`{ reason, expiresAt }`), for your servers. The access policy
  must hide that name from players (the default one does); `plan --check` lists `ban_reason_visible` when it does not.
- `"player": { "bans": false }` leaves bans out. The plan then counts them under `skipped` as `ban`.
- A ban is found through the old account. Someone who never claims theirs and starts over under a new id is not banned.
- Players exported before the tool read bans show up under `skipped`: delete their files in `migration/players/` and
  `migration/export-state.json`, then run `export` again.

## Players without Steam: the claim

Their bundles wait in the backend. The game's server applies one when the player proves both accounts: their PlayFab
session ticket (check it with PlayFab `Server/AuthenticateSessionTicket`) and their Purr server ticket (check it with
`POST /api/server/tickets/verify`). Then:

```
POST /api/server/players/<purr player id>/imports/playfab/<PlayFab id>     (secret key, body {})
→ { state: "applied", playerId, entities: { "<old character id>": "ent_..." }, kept: [...], alreadyApplied }
```

Safe to send again. One old account per player and one player per old account (`import_claimed`,
`player_already_imported`). In Unity: `PlayerServerClient.ApplyImportAsync` (PurrServices).

## What is not carried

Item instance custom data, timed items, bundles and per-character inventories; PlayFab friends, groups and title data;
display names. Title data goes into project data.

PlayFab ids in the segment export are written without leading zeros (and in lower case); the tool keeps them as PlayFab's
APIs write them (upper case, no padding), which is also what `AuthenticateSessionTicket` answers for the claim.

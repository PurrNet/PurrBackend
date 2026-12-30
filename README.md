# PurrBackend

Backend services a game adds with a few lines: a player's data and files, entities (characters, pets, save slots),
stats and leaderboards, friends, items and inventory with seasons, battle passes and trades, real-money payments,
and cloud code. It shares one sign-in with the rest of PurrNet: the player session a game already gets from
PurrServices (`POST /api/lobby/auth`) is the only credential, so lobbies, matchmaking, relay and everything here see
the same player.

It runs locally with no accounts, no cloud and nothing to install at runtime (SQLite and a folder), and in
production on PostgreSQL, S3-compatible storage and Valkey behind the same interfaces.

**Contents.** [Run it](#run-it) · [API](#api) · [Keys and credentials](#keys-and-credentials) ·
[Features](#features) · [Admin API and MCP server](#the-admin-api) · [Limits](#limits) ·
[Error codes](#error-codes) · [Configuration](#configuration) · [How it is put together](#how-it-is-put-together) ·
[Production stores](#production-stores) · [Security model](#security-model) · [License](#license)

## Run it

Needs Node 24.

```bash
npm install        # one runtime dependency (pg, loaded only when PostgreSQL is configured)
npm run dev        # http://127.0.0.1:47613, restarts on change
npm start          # the same, without watching
npm test           # no services needed
npm run check      # type-check
```

Node runs the TypeScript sources directly (type stripping), so there is no build step. That is also why the code
uses only erasable syntax (no enums, no parameter properties) and imports carry `.ts`.

Local data lives in the data directory (`PURR_BACKEND_DATA_DIR`, default `.data`, git-ignored): `backend.sqlite` and
an `objects` folder. Delete it to start over. The local keys are `pk_pub_local` (public), `sk_local` (secret) and
`ak_local` (admin).

```bash
B=http://127.0.0.1:47613
A="authorization: Bearer pk_pub_local"

# sign in (the same request PurrServices sends)
curl -s -X POST $B/api/lobby/auth -H "$A" \
  -d '{"provider":"system-uuid","credentials":{"deviceId":"my-device","displayName":"Mittens"}}'
S="x-player-session: <sessionToken from the answer>"

curl -s -X PUT $B/api/player/data/loadout -H "$A" -H "$S" -d '{"value":{"hat":"wizard"}}'
curl -s $B/api/player/data -H "$A" -H "$S"
curl -s -X PUT $B/api/player/files/slot1.sav -H "$A" -H "$S" --data-binary @save.bin
```

Other scripts:

| Script | |
| --- | --- |
| `npm run mcp` | the MCP server over stdio (see "MCP server") |
| `npm run test:integration` | the PostgreSQL, S3 and Valkey stores against local containers (`test/integration.env`) |
| `npm run stress` | a load and concurrency harness (`tools/stress/`); `-- --help` lists its options |
| `npm run probe` | times one small call to each configured dependency (database, bucket, Valkey, website) |
| `npm run proxy`, `npm run egress-key` | the egress proxy for hosted cloud code, and a key pair for it |
| `npm run prune-versions` | a one-off pass over a versioned bucket's orphaned object versions (a dry run unless `-- --delete`) |
| `npm run playfab-import` | stages players' state from PlayFab for a legacy import (`tools/playfab-import/`) |

## API

Every request carries the headers PurrServices already sends:

| Header | |
| --- | --- |
| `Authorization: Bearer <key>` | required; names the project |
| `X-Purr-Scope` | optional, default `production`; `editor`, `staging`, ... are separate worlds |
| `X-Player-Session` | the session token from sign-in; required for everything under `/api/player` |

Errors are `{ "error": "...", "code": "...", ... }` with a status. Switch on `code`, never on the message.

A write body with a field the route does not take is refused (400 `unknown_field`), never half-understood. Keys and
file names are 1-64 letters, digits, `.`, `_`, `-`, starting with a letter or digit. The published JSON Schemas
(`GET /api/schema/...`: policy, stats, items, seasons, payments, functions, events, ...) answer only a caller with a
credential; anyone else gets the same 404 as a path that does not exist.

### Player routes (public key + session)

| Route | |
| --- | --- |
| `GET /health` | `{ status: "ok" }`; 503 while the database does not answer or the instance is stopping |
| `POST`, `GET /api/lobby/auth` | sign in (`{ provider, credentials }` → `{ sessionToken, playerId, displayName, provider, expiresAt }`), validate a session. Local identity only; with website identity players sign in at the website |
| `GET`, `POST`, `DELETE /api/lobby/auth/links` | the player's sign-in methods (local identity) |
| `GET`, `PATCH /api/player` | `{ playerId, displayName, provider }`; rename |
| `GET /api/player/name-check?name=&type=&entityId=` | whether a display name (or, with `type`, an entity name) is free for this player: `{ name, unique, available }` |
| `GET /api/players/by-name/:name` | the player holding exactly this display name, `{ playerId, displayName }`, when the policy has `players.findByName` |
| `DELETE /api/player` | **deletes the account**: every value and file, then the account → `{ deleted, account, kept, retained }` |
| `GET /api/player/export` | one JSON document with everything saved for the player |
| `GET /api/player/data`, `GET`, `PUT`, `DELETE /api/player/data/:key` | values: `{ value, ifVersion?, visibility? }`. With `ifVersion` the write happens only at that stored version (`0` = only if new), else 409 `version_conflict` |
| `POST /api/player/data` | several changes as one: `{ operations: [{ op: "set" \| "delete", key, value?, ifVersion?, visibility? }] }`, 1-25, all or none |
| `GET /api/player/files`, `GET`, `PUT`, `DELETE /api/player/files/:name` | files: raw body, `Content-Type` kept, downloads with `ETag` (`If-None-Match` → 304) |
| `POST /api/player/ticket` | a one-time server ticket (see "Server tickets") |
| `GET`, `POST /api/player/stats` | the player's stats; `{ updates: [{ name, value }] }` for stats defined `writes: "player"` |
| `GET /api/leaderboards/:name[/me\|/friends]` | a board page (`limit`, `offset`, `period=current\|previous`), the player's place, or their friends |
| `GET /api/catalog`, `GET`, `POST /api/player/inventory`, `GET .../inventory/history` | the item catalog, the player's stacks, inventory changes, history |
| `GET /api/seasons`, `GET .../passes`, `POST .../passes/:season/claim` | the season calendar, battle passes, claims |
| `GET`, `POST /api/player/trades`, `POST .../:id/accept`, `DELETE .../:id` | trade offers |
| `GET /api/players/:playerId/data[/:key]`, `.../files[/:name]` | another player's **public** values and files (read only) |
| `GET /api/player/entities[/:type[/:entityId]]`, `POST`, `PATCH`, `DELETE` | the player's entities; `.../:entityId/data`, `/files`, `/stats`, `/inventory` as the player's own |
| `GET /api/entities/:id` | what an id is (a player, or an entity the caller may see) |
| `/api/player/friends`, `/following`, `/followers`, `/blocked`, `/friend-code`, `/friend-codes/:code` | friends, follows, blocks and friend codes |
| `GET /api/publisher/data[/:key]`, `GET /api/project/data[/:key]` | the studio's and the game's shared values (read only; conditional with `ETag`) |
| `GET /api/payments/options`, `/api/player/purchases/...` | real-money purchases |
| `POST /api/functions/:name` | call a cloud code function: `{ args }` → `{ result }` |

### Server routes (secret key)

A dedicated server or a studio's own backend acts on any player of its project with the secret key. The answers are
the same JSON as the player routes: one shape per concept, whoever asks.

| Route | |
| --- | --- |
| `/api/server/players/:playerId/data[/:key]`, `.../files[/:name]` | as the player routes, for that player, every name |
| `DELETE /api/server/players/:playerId` | erases the player, whatever the policy keeps (a ban stays) |
| `GET /api/server/players/:playerId/export` | everything held for the player, hidden data included |
| `/api/server/players/:playerId/stats`, `.../inventory[/history]`, `.../passes`, `.../entities/...`, `.../friends...`, `.../purchases...` | as the player routes, without the player-side restrictions |
| `POST /api/server/tickets/verify` | redeem a server ticket |
| `PUT`, `GET`, `DELETE /api/server/players/:playerId/ban` | ban, read, lift |
| `GET /api/server/leaderboards/:name`, `GET /api/server/entities/:id` | as the player's |
| `GET /api/server/purchases` | the project's purchases, newest first, across players: `state`, `provider`, `transactionId`, `id`, `playerId`, `before` (a page's `next`), `limit` (1-100) |
| `POST /api/server/players/:playerId/purchases/:id/grant`, `.../refund` | grant a `paid` purchase again (`{ "acceptAmount": true }` takes an amount or item that is not what was asked for), or take one back |
| `GET`, `POST /api/server/trades/:id[/approve\|/reject]` | trades waiting for server approval |
| `/api/server/project/data[/:key]`, `GET /api/server/publisher/data[/:key]` | shared values: project data read and written, publisher data read |
| `POST /api/server/functions/:name`, `POST /api/server/events` | call a function (`{ args, playerId? }`), raise a custom event |
| `/api/server/imports/:source/:legacyId`, `POST /api/server/players/:playerId/imports/:source/:legacyId` | legacy imports |

`:playerId` is the id sign-in returns (`steam:76561198000000000`), URL-encoded. The player does not need to have
signed in: a server may write to an id before its owner first plays.

## Keys and credentials

| Credential | Lives in | May | May not |
| --- | --- | --- | --- |
| public `pk_pub_...` | the game, in every build | act for the signed-in player, within the access policy | anything else |
| secret `sk_...` | the game's server | read and change any player of its project and scope | change configuration (one exception: writing an undefined stat creates it) |
| admin `ak_...` | the studio's tooling: CI, a deploy script, an editor script | change configuration (`/api/admin/...`) | read or change any player's data, sign a player in |

- A secret key on a player route is refused (403 `public_key_required`): a secret key that reaches a player route is
  sitting in a game client, and this is how that is noticed on the first request. The same goes for an admin key.
- Why the secret key cannot configure: a game server is the most exposed machine a studio runs. If it is broken
  into, the attacker must not also be able to rewrite the rules it enforces.
- Why the admin key cannot touch players: it sits in CI systems and on developers' machines. One that leaks
  changes configuration, which is visible and reversible; it does not hand over every player's data.
- Every key acts only inside its own project and the scope in `X-Purr-Scope`.
- With the PurrNet website as identity service, the website also mints short-lived, single-purpose **grants** for
  its dashboard: a read-only **support grant** (look at one player's data, recorded in the privacy log), an
  **erasure grant** (delete one player), a **hosting grant** (one deploy, rollback, version list or log read of
  hosted cloud code). Each is accepted only on its own routes.
- A cloud code call carries a **call grant** (`fg_...`), minted here per call: it acts on the calling player's own
  server routes only, for at most 30 s.

## Features

### Who can read what

Every value and file has a **visibility**: `owner` (the default: only the owner's client and the game's servers
read it) or `public` (every signed-in player of the same project and scope reads it too, through
`/api/players/:playerId/...`). To another player, anything not public and readable is answered exactly like a value
that does not exist (404 `not_found`).

### Server authority: the access policy

In a server-authoritative game the server writes the things that matter and the client reads them at most. That
works with nothing configured, by naming:

| Key or file name | The player's own client can | Use it for |
| --- | --- | --- |
| `server.*` | read | currency, rank, unlocks, an authoritative save |
| `private.*` | nothing: answered exactly like a name that does not exist | bans, anti-cheat notes, hidden rating |
| anything else | read, write, delete | settings, a loadout, a local save slot |

A server (secret key) is never restricted; a player who writes a name they may only read gets 403 `server_only`.
The project can replace this default per scope with the admin key (`/api/admin/policy`, schema at
`/api/schema/policy`):

```json
{
  "version": 1,
  "data": {
    "default": "write",
    "rules": [
      { "match": "private.ban", "player": "none", "retain": "fraud_prevention" },
      { "match": "server.*", "player": "read", "description": "Written by the game server." },
      { "match": "private.*", "player": "none" }
    ]
  },
  "files": { "default": "write", "rules": [] }
}
```

`player` is `"write"`, `"read"` or `"none"`; `match` is an exact name or a prefix followed by `*`; the first match
decides. The policy also declares the project's entity types (`entities`) and how friends work (`friends`). A
stored policy that cannot be read locks players out rather than opening anything.

**Deleting an account deletes all of it**, server-written and hidden data included. A project keeps something past a
player's deletion only with `retain` on a rule and one of the reasons the app stores accept: `legal`, `security` or
`fraud_prevention`. The deletion's answer counts what was kept per reason and names nothing.

### Entities: characters, pets, save slots

An entity is something a player has under their account, with data, files, stats and inventory of its own. The
project declares the types in the access policy:

```json
"entities": [
  { "name": "characters", "player": "read", "maxPerPlayer": 3, "public": false },
  { "name": "pets", "player": "write", "maxPerPlayer": 2, "public": true }
]
```

- Left out, a project has one type, `characters`: three per player, managed by the game's server only. At most 8
  types, 1-16 per type, 16 per player in all.
- `player`: `write` (the client creates, renames, deletes), `read` (only a server manages them), `none` (the type
  does not exist for the client).
- What an entity holds follows the same access rules and limits as the player's own. Deleting an entity deletes
  everything it holds; deleting the player deletes every entity.
- Ids are opaque (`ent_` and 22 characters). `public: true` lets other players read an entity's public values.

#### Unique names and rename costs

```json
{ "name": "heroes", "player": "write", "maxPerPlayer": 3,
  "uniqueNames": true, "nameGroup": "living", "renameCost": { "item": "name-change", "amount": 1 }, "releaseAfter": 86400 }
```

- `uniqueNames: true`: no two entities of the type hold the same name in a project scope. Names are compared ignoring
  case, look-alike forms (full-width letters) and invisible characters; each keeps the spelling its player typed. A
  taken name is `409 name_taken` (`field`, `pool`). Off by default. Turning it on keeps the duplicates there are;
  only names given from then on are checked. Imported entities are not checked.
- `nameGroup`: types naming the same group share one pool, so a pet cannot take a hero's name.
- A rename frees the old name at once, and so does deleting the entity or the account. A change of case keeps the
  claim. `releaseAfter` (seconds, up to 90 days) keeps an old name for its player that long first.
- `renameCost`: a rename takes `amount` of `item` from the player's own inventory, in the same step as the rename.
  Without it the rename is `402 rename_item_required` (`item`, `amount`) and nothing changes. Naming an entity when
  it is created is free, and so is a server's rename unless its body says `"charge": true`. The item must be in the
  catalog, kept per player, and not a bundle, a timed, instanced or pass item, nor one that grants on consume:
  publishing a policy that names another is refused. It shows in the inventory history as a `consume` with `ref`
  `rename:<entityId>`.
- Each entity keeps at most one old name reserved: renaming again replaces the reservation, so nobody squats a
  trail of names.
- `renameCooldown` (seconds, 1 to 365 days, works without `uniqueNames`): the least time between a player's own
  renames of one entity; sooner is `409 rename_cooldown` with `until`, and takes no `renameCost`. A server's rename
  neither waits nor restarts it unless it sends `"charge": true`.

#### Unique player names (standalone sign-in only)

```json
{ "version": 1, "data": { "...": "..." }, "files": { "...": "..." },
  "players": { "uniqueNames": true, "releaseAfter": 86400, "rename": "server", "renameCooldown": 2592000, "findByName": true } }
```

- `players.uniqueNames: true`: no two players of a project scope hold the same display name, compared like entity
  names. `PATCH /api/player` with a taken name is `409 name_taken` (`field: "displayName"`, `pool: "players"`).
- A sign-in never fails over a name: a new account whose name is taken gets it with a short suffix (`Ash #1f3a`); an
  existing account signing in with someone else's name keeps its own.
- A rename frees the old name at once (or keeps it for its player `releaseAfter` seconds, one at a time), and
  deleting the account frees it. Turning it on keeps existing duplicates.
- `players.rename: "server"`: only the game's server or functions rename a player, `PATCH /api/server/players/:id`
  `{ displayName, charge? }` (a hosted function may, for the player who called it), so the studio's code decides what
  a rename takes. The player's own `PATCH /api/player` is `403 server_only`, and a sign-in under another name keeps the
  old one. Left out (`"player"`): players rename themselves.
- `renameCooldown` (seconds, on `players` and on entity types): the least time between a player's own renames;
  sooner is `409 rename_cooldown` with `until`. A sign-in under another name keeps the old one meanwhile. A server's
  rename neither waits nor restarts it unless it sends `charge: true`, which counts as the player's own (and, on an
  entity type, takes its `renameCost`). Naming at creation starts no cooldown.
- `players.findByName: true` (with `uniqueNames`): `GET /api/players/by-name/:name` finds a player by their exact
  name. Off, players find each other only by friend code. `GET /api/player/name-check` tells a player whether a name
  is free before they use it. Both share one budget (30 a minute per player).
- Player names and entity names never share a pool: a player and their characters are different things. Player names
  have no `renameCost` because on a PostgreSQL deployment the sign-in and the inventory live in different databases;
  with `rename: "server"` a studio's function charges what it likes. With PurrNet sign-in the website owns names
  (`PATCH /api/player` is 501).
- Moderation, with the secret key: `GET /api/server/names?name=&type=` says who holds a name
  (`{ pool, holder: { playerId, entityId, reservedUntil } }`, `entityId` null for a player's own), `DELETE` frees a
  name kept after a rename (a name in use is `409 name_in_use`: rename its holder), and the server rename routes
  force a rename.

### Server tickets: how a game server knows who connected

1. The client asks for a ticket: `POST /api/player/ticket` → `{ ticket: "pt_...", expiresAt }`.
2. It sends the ticket and its player id to the game server over the game's own connection.
3. The server redeems it: `POST /api/server/tickets/verify` `{ playerId, ticket }` with the secret key →
   `{ valid: true, playerId }`, or 403 `ticket_rejected` (always the same answer), or 403 `player_banned`.

A ticket is used once, lives two minutes, proves only its own player, project and scope, and is stored only as a
hash. The game server never needs the player's session, which would open the whole account.

### Player bans

`PUT /api/server/players/:playerId/ban { "expiresAt": "<ISO time>" | null }` (secret key) bans the id until then or
for good. A banned player meets 403 `player_banned` on every player route and at local sign-in, except deleting their
account and exporting their data. A ban outlives the account (it binds whoever signs in under that id next) and
stores only a keyed hash of the player id and when it ends.

### Friends

Two-way by default (request and accept), one-way follows, or both, set in the policy's `friends` section
(`{ "mode": "mutual" | "follow" | "both", "player": "write" | "read" | "none" }`). Each player sees only their own side
of every relationship (`outgoing`, `incoming`, `friends`, `following`, `blocked`). Nothing of the other's side is ever
revealed: a request to someone who blocked you answers exactly like any other. Lists answer with an `ETag` for cheap
polling. Limits: 200 friends plus requests sent, 500 blocks, 500 follows, friend changes 30 a minute.

**Friend codes.** Nothing lists players, and nothing finds one by name unless the studio turns on
`players.findByName` (see "Unique player names"). A player hands out a code instead
(`GET /api/player/friend-code` → `7K3QM-X9PDA`, 10 symbols of Crockford's base32); another looks it up with
`GET /api/player/friend-codes/:code`. Lookups have their own budget (20 a minute); a reset makes the old code find
nobody.

### Stats and leaderboards

A stat is a number kept per player (or per entity of one type); every stat is a leaderboard. Definitions are
configuration (`/api/admin/stats`, schema at `/api/schema/stats`):

```json
{ "version": 1, "stats": [
  { "name": "highscore", "aggregation": "max" },
  { "name": "kills.weekly", "aggregation": "sum", "reset": "weekly" },
  { "name": "besttime", "aggregation": "min", "order": "asc", "writes": "player" }
] }
```

| Field | | Default |
| --- | --- | --- |
| `aggregation` | `set`, `max`, `min`, `sum` | required |
| `order` | `desc` or `asc` | `desc` |
| `reset` | `never`, `daily`, `weekly`, `monthly` (UTC), `season` (the season calendar) | `never` |
| `writes` | `server` (secret key only) or `player` (the client too) | `server` |
| `min`, `max`, `maxChange` | bounds and the most one write may move the value | none |
| `entity` | an entity type: kept per entity, not per player | per player |
| `description` | a note, at most 200 characters, visible to players | |

Values are integers within ±(2^53 - 1). Updates (1-25 per request) are atomic. A server writing an undefined stat
creates it with the server-only defaults; a player never creates one. Boards keep the current and the previous
period and page 10,000 deep. At most 50 stats. `writes: "player"` stats can be cheated by a modified client: never
use them for a leaderboard with prizes.

### Items and inventory

A project declares a **catalog** with the admin key (`/api/admin/items`, schema at `/api/schema/items`). Every
player, and every entity of a type an item is kept per, holds stacks. A **currency** is an item kind with a balance,
so a purchase (less gold, one more potion) is one atomic step.

```json
{ "version": 1, "items": [
  { "name": "gold", "kind": "currency" },
  { "name": "potion", "maxStack": 20, "price": { "gold": 50 }, "consume": "player" },
  { "name": "membership", "duration": 2592000, "price": { "gems": 500 } },
  { "name": "starter.pack", "price": { "gems": 100 }, "contents": { "gold": 1000, "potion": 5 }, "purchaseLimit": { "count": 1, "per": "ever" } },
  { "name": "chest", "maxStack": 10, "consumeGrants": { "gold": 250 }, "consume": "player" },
  { "name": "sword.rune", "instanced": true, "maxStack": 10, "data": { "level": 1 } }
] }
```

- Operations: `grant` (server only), `consume` (the client only for `consume: "player"`), `purchase` (pays `price`
  from the same holder), `revoke` (ends a timed item, server only), `update` (an instance's data, server only).
  1-25 per request, all or none, serialized per player, so two purchases at once never spend the same gold.
- Timed items (`duration`), bundles (`contents`), items that grant on consume (`consumeGrants`), purchase limits per
  UTC period, and **instanced items** with their own id and JSON data (at most 500 instances per holder).
- A purchase may carry the `price` the shop showed; if the catalog's price differs, 409 `price_changed`.
- Every change writes a history entry (`GET .../inventory/history`), kept for the newest 1,000 entries and 365 days.
- The catalog is public; inventories are not. At most 200 items.

### Seasons and battle passes

A **season calendar** per project and scope (`/api/admin/seasons`): at most 50 seasons, never overlapping, each at
most 366 days. A season that has started is history and cannot be rewritten. Stats with `reset: "season"` start over
each season.

A **battle pass** is defined in the item catalog for one season: a progress stat (`reset: "season"`,
`writes: "server"`, `sum` or `max`), a pass item that unlocks premium rewards, and 1-100 tiers with `free` and
`premium` rewards. `POST .../passes/:season/claim` grants unlocked tiers atomically; claims stay open 7 days after the
season ends, and premium rewards claimed without the pass are not lost.

### Trading

Players trade items directly: one offers some of their items for some of the other's (or nothing: a gift), the
other accepts or declines. The studio decides how in the catalog's `trading` object; without it nobody trades.

```json
"trading": { "with": "friends", "hold": 86400, "dailyLimit": { "gold": 100000 } }
```

| Setting | | Default |
| --- | --- | --- |
| `with` | `none`, `friends`, `anyone` | `none` |
| `approval` | `none`, or `server`: an accepted trade waits until the game's server approves it | `none` |
| `hold` | seconds what is received cannot be traded on, consumed or spent | `0` |
| `maxOpenOffers`, `maxOffersPerPair`, `maxLines` | bounds on offers | `10`, `3`, `10` |
| `offerTtl`, `approvalWindow` | how long offers and approvals stay open, in seconds | `86400`, `3600` |
| `dailyLimit`, `currencies` | per-item daily send caps; whether currencies trade at all | none, `true` |

Only items with `tradable: true` trade; an instance a server marked `bound` never does. Nothing is held in escrow:
everything is checked again when the offer is accepted, and both sides move in one atomic step.

### Payments

Products bought with real money through a provider (a test store, Steam, Apple, Google Play, Stripe, Xsolla); the
backend checks the payment with the store and grants what the product grants, once. Off unless
`PURR_BACKEND_PAYMENTS=on` with a sealing key. Products sit in the item catalog (`products`); provider settings are
set with the admin key (`/api/admin/payments/:provider`), sealed with AES-256-GCM and never answered back.

- A store transaction grants once per project and provider (409 `receipt_used` otherwise), even after the account is
  deleted. Receipts can be bound to their buyer with a per-player buyer token (`GET /api/payments/options`).
- A sandbox payment never grants in `production`.
- A paid checkout is never lost: if the grant is refused (a full stack, a limit), the order stays `paid`, the
  `payment.stuck` event is raised once, and the grant is tried again. `GET /api/server/purchases?state=paid` lists them,
  each with why (`problem`).
- What was paid must be what the checkout asked for. Otherwise the order stays `paid` (`payment_mismatch`) until the
  game's server grants it with `acceptAmount` or refunds it.
- A second payment on one checkout becomes an order of its own.
- Refunds take back what the player still holds; the rest is recorded as `owed`.
- Store notifications arrive at `POST /api/webhooks/payments/:webhookId` (`PURR_BACKEND_PUBLIC_URL` + that path),
  checked by signature.
- An operator can stop new checkouts everywhere (`PURR_BACKEND_PAYMENTS=closing`), for a project or for a store, while
  purchases already begun still finish. Apple and Google Play are refused until named in
  `PURR_BACKEND_PAYMENTS_PROVIDERS`: they have not been tried against the real stores.

### Cloud code

A studio writes server functions and the game or its servers call them by name. Off without the sealing key.

- **Who may call** is each function's `callers`: `players` (default; `POST /api/functions/:name`), `servers`
  (`POST /api/server/functions/:name`, secret key, optionally for a `playerId`) or `any`. A function not for you is
  the same 404 `function_not_found` as one that does not exist.
- **A studio's own endpoint.** A scope's registry (`/api/admin/functions`, schema at `/api/schema/functions`) names
  one HTTPS endpoint and its functions with `timeoutMs`, `argsMaxBytes`, `resultMaxBytes` and
  `callsPerPlayerPerMinute`. Each call is a signed POST (`PurrNet-Signature: t=...,k=<keyId>,v1=<HMAC-SHA256>`) with
  the function name, call id, caller, player id, args and a call grant. The endpoint answers `{ "result": ... }` or
  `{ "error": "<code>" }` (passed on as 422 `function_error`). Saving the registry pings the endpoint first.
  Endpoints are reached only over https to public addresses, with no redirects.
- **Hosted by PurrNet.** Alternatively a scope can deploy C# source that the hosting platform builds and runs
  (`/api/hosting/deploy`, `rollback`, `versions`, `logs`; `/api/admin/functions/hosting` turns it on and sets who may
  deploy). Hosted code reaches the network only through the egress proxy, with a per-call token; it gets the studio's
  write-only secrets (`/api/admin/functions/secrets`) in each call. Functions only servers may call can also reach up to
  5 outside hosts the admin key names (`PUT /api/admin/functions/hosts`, `{ "hosts": ["api.example.com"] }`: exact names,
  https on port 443), for example a game server provider's API. Functions players may call reach the backend alone.
  Locally, `PURR_BACKEND_DEV_HOSTING=on` runs deploys on this machine.
- **Deploying from GitHub** needs no stored key: the admin key sets a deploy trust (repository id, name, exact ref,
  optional environment), and a workflow sends GitHub's OIDC token with `X-Purr-Deploy: github`.
- **Scheduled functions** (`/api/admin/functions/schedules`): `cron`, `everyMinutes` or once `at`, run once across
  instances, at most 25 per scope.

### Events and rules

The backend raises an event after a change it stored (`stat.changed`, `inventory.changed`, `payment.paid`,
`payment.stuck`, `payment.refunded`, `trade.done`, `friend.added`, `player.active`, `player.deleted`, and a server's
`custom.<name>` via `POST /api/server/events`). A scope's **rules** (`/api/admin/events/rules`) call one of its
functions when an event of a type, matching up to 8 conditions, happens. Delivery is queued, retried after 1, 5, 30
and 120 minutes, and capped per player. A scope can also send chosen events to the project's PurrNet Telemetry
(`/api/admin/events/analytics`).

### Shared data

- **Publisher data** (`/api/publisher/data`, `/api/server/publisher/data`, `/api/admin/publisher/data`): values the
  studio's account shares with all its games (news, a minimum version). Games read; only an admin key writes.
- **Project data** (`/api/project/data`, `/api/server/project/data`, `/api/admin/project/data`): one game's shared
  state (a global XP boost, a kill switch). Players read; servers and the admin key write, with `ifVersion`.

In both, names under `private.` are invisible to players. Neither is player data: do not put anything about a player
in them. Values up to 64 KiB, 200 keys per scope.

### Legacy imports

A studio moving a live game from PlayFab (or elsewhere) stages each old account's state as a bundle
(`PUT /api/server/imports/:source/:legacyId`, `?dryRun=true` to check), and the game's server applies it once to the
player it belongs to. Applying is safe to repeat and never overwrites what the player already has. A bundle may carry a
ban, `"ban": { "expiresAt": "<ISO time>" | null, "reason"?: "..." }`: applying it bans the player, never shortens a ban in
force, and keeps the reason as the player's `private.ban` value, which the access policy must hide from players.
`tools/playfab-import/` reads PlayFab and does the staging.

### Privacy: deletion, export and the logs

- **Deletion** (`DELETE /api/player`, a server's `DELETE /api/server/players/:id`, or the dashboard's erasure grant)
  removes everything held for the player, including files' bytes in object storage, then the account. A write that
  races a deletion is refused or removed, and never mixes into a new account under the same player id.
- **Export** (`GET /api/player/export`) is one JSON document of everything the player's client can see.
- **The privacy log** (`GET /api/admin/privacy-log`) records every deletion and export without data or player ids:
  the player is a keyed hash (HMAC-SHA256 under `PURR_BACKEND_PRIVACY_KEY`), so a studio can answer "did you delete
  my account?" but the log cannot be read back into players. Records are kept three years.
- **The configuration history** (`GET /api/admin/config-log`) records who changed the policy, stats, catalog,
  shared data, payment and function settings, and when; never a value.

## The Admin API

Everything a project configures is under `/api/admin/...` with the admin key: `policy`, `stats`, `items`
(plus `items/player-view`), `seasons`, `payments`, `functions` (registry, signing keys, secrets, schedules, deploy
trust, hosting, usage), `events/rules`, `events/analytics`, `publisher/data`, `project/data`, `scopes`, `config-log`,
`privacy-log`. Most have a `POST .../check` that validates without storing and names what a change would delete. An
invalid configuration changes nothing and answers 400 with `problems: [{ path, message }]`. Every configuration
format is a published JSON Schema with a title and description per field.

```bash
curl -X PUT http://127.0.0.1:47613/api/admin/policy \
  -H "Authorization: Bearer ak_local" -H "X-Purr-Scope: production" \
  -H "Content-Type: application/json" --data @policy.json
```

Budget: 60 requests per minute per project and scope.

### MCP server

`mcp/` is a Model Context Protocol server over stdio, so an AI assistant or any MCP client can change a project's
configuration in plain words ("hide `private.*` from players in production", "add a weekly kills leaderboard"). It
holds the admin key and calls only `/api/admin/...` and the schemas, so it can do exactly what the admin key can. It
has no dependencies.

```json
{
  "mcpServers": {
    "purrnet-backend": {
      "command": "node",
      "args": ["<path to this repo>/mcp/main.ts"],
      "env": { "PURR_ADMIN_KEY": "ak_...", "PURR_BACKEND_URL": "https://<your backend>" }
    }
  }
}
```

Locally: `PURR_ADMIN_KEY=ak_local PURR_BACKEND_URL=http://127.0.0.1:47613 npm run mcp`.

- Every tool takes a `scope`; none falls back to production.
- A write to `production`, and any change that deletes leaderboard values or inventory stacks, first answers a
  preview and needs `confirm: true`. This guards against an assistant's mistake; the security boundary is still the
  key.
- It refuses secret and public keys, and plain http to anything but this machine. No tool makes a signing key or sets
  a function secret: those values never pass through an AI client.

## Limits

Default limits (`DEFAULT_LIMITS` in `src/app.ts`):

| | |
| --- | --- |
| Data | 100 keys per player (and per entity), 64 KiB per value |
| Files | 20 per player, 5 MiB per file, 50 MiB per player, 10 GiB per project |
| Project data | 2 GiB of stored values per project, data in at most 10 scopes |
| Downloads | 500 GiB of file downloads per project per UTC month |
| Rate limits | 30 sign-ins per network per minute, 120 requests per player per minute, 600 per network per minute; servers 1,200 per minute per project and scope (3,600 across scopes); admin 60 per minute per scope |
| Concurrency | 2 requests at once per player per instance (32 more may wait up to 10 s); per-project caps on requests and file bytes in flight |
| Bodies | JSON must arrive within 20 s, files within 150 s |

Over a limit: 429 with `Retry-After` (rate), 403 `key_limit` / `file_limit` / `byte_limit` (a full holder), 403
`project_data_full`, 429 `file_download_budget_exceeded`, 429 `too_many_concurrent_requests`.

## Error codes

Every error answer is `{ "error": <message for a person>, "code": <token for code>, ... }`. Codes are stable;
messages may change. A code says which rule refused the request, and never more than the caller may know: a
hidden value is `not_found` exactly like a missing one, a refusal by name (`server_only`) is the same whether
the value exists, and a failure of ours says only that it was ours. A failure of ours that the caller cannot fix
(`internal_error`, `function_settings_unreadable`, `payment_settings_unreadable`, `hosting_unavailable`,
`functions_paused`) says whom to tell: "PurrNet support" on PurrNet's deployment (website identity), "the operator of
this backend" on any other.

The message is written for the developer reading it: what was refused, the field, limit or rule it is about (with
the number, when there is one, and the caller's own count where it helps, such as "this one has 30"), and what to do
next (send it again, sign in again, delete one first, which admin route changes the rule). A failure of ours says
so ("our side") and never blames the request. Switch on `code`, never on the message.

| Status | `code` | Means | Extra fields |
| --- | --- | --- | --- |
| 400 | `invalid_json`, `invalid_body` | the body is not JSON, not an object, or misses a required field | `field` (when one field is missing or of the wrong kind) |
| 401 | `credentials_changed` | a deletion's session or key, asked about again uncached before anything is erased, is no longer the player's (or the project's secret key); nothing was deleted | |
| 503 | `export_busy` | another player export is being built on this instance (one at a time: each may hold about 100 MB); ask again after `retry-after` | |
| 400 | `json_too_deep` | the body nests objects and arrays deeper than 100 levels | `limit` |
| 400 | `unknown_field` | the body has a field this request does not take | `allowed`, `field` (when it is a plain name), `index` (in a batch) |
| 400 | `invalid_key`, `invalid_file_name` | the name breaks the naming rule | `index` (in a batch) |
| 400 | `invalid_visibility` | `visibility` (a body field, or `?visibility=` of an upload) is not `"owner"` or `"public"` | `field`, `index`, `key` (in a batch) |
| 400 | `invalid_if_version` | `ifVersion` is not an integer from 0 (writes) or 1 (deletes) | `index`, `key` (in a batch) |
| 400 | `invalid_operation`, `duplicate_key`, `too_many_operations` | a batch is malformed | `index`, `key`, `limit` |
| 400 | `invalid_scope`, `invalid_player_id`, `invalid_url`, `invalid_limit`, `invalid_cursor`, `invalid_display_name` | `X-Purr-Scope` is not 1-64 letters, digits, `.`, `_` or `-`; a player id (path, query or body) is not `<provider>:<id>`; the path has a broken `%`-escape; `?limit=` is out of its range; `?before=`/`?after=` is not a cursor the route answered; `displayName` is not 1-64 characters | `field` (a body field or `limit`) |
| 400 | `invalid_policy` | an access policy that does not validate | `problems`, `schema` |
| 400 | `invalid_stats` | stat definitions that do not validate | `problems`, `schema` |
| 400 | `invalid_stat_name` | a stat name that breaks the naming rule | `index` (in an update) |
| 400 | `invalid_stat_value` | a stat value that is not an integer within ±(2^53 - 1) | `index`, `name`, `min`, `max` |
| 400 | `invalid_update`, `duplicate_stat`, `too_many_updates` | a stats update is malformed, names a stat twice, or has more than 25 updates | `index`, `name`, `limit` |
| 400 | `stat_out_of_range` | a `sum` would leave ±(2^53 - 1); nothing was changed | `index`, `name`, `min`, `max` |
| 400 | `stat_out_of_bounds` | a write would leave the stat's own `min` or `max` (a `sum` by its total, `set`, `max`, `min` by the value sent); nothing was changed | `index`, `name`, `min`, `max` (a bound not set: ±(2^53 - 1)) |
| 400 | `stat_only_grows` | a negative write to a `sum` stat with `reset: "season"` that a battle pass of the item catalog reads as its progress: progress only grows; nothing was changed | `index`, `name` |
| 400 | `stat_change_too_large` | a write would move the stat's stored value (nothing stored: 0) further than its `maxChange`; nothing was changed | `index`, `name`, `maxChange` |
| 400 | `invalid_items` | an item catalog that does not validate | `problems`, `schema` |
| 400 | `invalid_item_name`, `duplicate_item`, `invalid_amount` | an inventory operation's item breaks the naming rule, an item appears twice in one change, or an amount is not an integer from 1 to 2^53 - 1 (malformed operations and too many are `invalid_operation`, `too_many_operations`) | `index`, `item`, `min`, `max` |
| 400 | `item_wrong_entity` | an item kept per player changed through an entity's inventory, or one kept per an entity type changed through the player's or another type's; nothing was changed | `index`, `item`, `entity` (the type it is kept per, or `null`) |
| 400 | `not_for_sale` | a purchase of an item with no price: it is only ever granted; nothing was changed | `index`, `item` |
| 400 | `not_listed` | a purchase of an item the catalog marks `listed: false`, by a player or the game's server: it is not for sale now (it is still granted, held, consumed and traded); nothing was changed | `index`, `item` |
| 400 | `invalid_price` | a purchase's expected `price` is not an object of 1-4 currencies by the naming rule, each an integer from 1 to 2^53 - 1 | `index`, `item` |
| 409 | `price_changed` | a purchase's expected `price` is not the catalog's price for the item (an amount, a currency missing or extra); nothing was changed | `index`, `item`, `price` (the catalog's current price) |
| 400 | `item_out_of_range` | a price times an amount, or a stack's count, would pass 2^53 - 1; nothing was changed | `index`, `item`, `max` |
| 404 | `unknown_item` | no item of that name is in the project's catalog, or it is kept per an entity type closed to players (the same answer); a server never adds one | `index`, `item` |
| 409 | `insufficient_items` | a change would leave a count below 0: the item consumed, or the currency a purchase pays with; nothing was changed | `index`, `item` |
| 409 | `stack_limit` | a change would leave a stack above its `maxStack` (and above what it held); nothing was changed | `index`, `item`, `maxStack` |
| 409 | `duration_limit` | a grant or purchase would leave a timed item running more than ten years from now; nothing was changed | `index`, `item`, `max` (seconds) |
| 409 | `purchase_limit` | a purchase would take the holder past the item's `purchaseLimit` in the current UTC period; nothing was changed | `index`, `item`, `limit`, `per` |
| 400 | `not_consumable` | a consume of a timed item (it runs out, or a server revokes it) or of a bundle (never held), by anyone; nothing was changed | `index`, `item` |
| 400 | `not_timed` | a revoke of an item that is not timed; nothing was changed | `index`, `item` |
| 400 | `invalid_instance`, `duplicate_instance`, `too_many_instances` | an instance id that is not `ins_` and 22 letters, digits, `_` or `-` (or `instances` that is not a list of 1-25 of them), an id named twice in one change, or more than 25 ids named, or instances created, by one change (bundles and `consumeGrants` included); nothing was changed | `index`, `instance` (`duplicate_instance`), `limit` (`too_many_instances`) |
| 400 | `invalid_instance_data` | a grant's or update's `data` that is not a JSON object of at most 4096 bytes as JSON (UTF-8) | `index`, `maxBytes` |
| 400 | `instances_required` | a consume of an instanced item by `amount`: it is consumed by id (`instances`) only; nothing was changed | `index`, `item` |
| 400 | `not_instanced` | `instances` (a consume) or `data` (a grant) for an item that is not instanced; nothing was changed | `index`, `item` |
| 409 | `instance_limit` | a change would leave the holder with more than 500 instances in all (and more than it had); nothing was changed | `index`, `limit` |
| 409 | `item_held` | a player's consume, or a price paid, would take units of an item (or an instance) received in a trade that are still held (`trading.hold`); a server's takes them; nothing was changed | `index`, `item`, `instance` (an instance) |
| 403 | `trading_disabled` | the catalog's `trading.with` is `"none"` (or there is no `trading`): no offer is made, accepted or approved | |
| 403 | `trade_refused` | this offer cannot be made, or accepted, between these two: the sender blocked the receiver, or `with` is `"friends"` and they are not friends. An id with no account, someone who blocked the sender and a non-friend get exactly this answer: it never says which. (The sender's block, or unfriend, cancels their open offers to the other, which then answer `trade_closed` as after a cancel) | |
| 400 | `invalid_trade` | an offer to oneself, or `give` (1 to `maxLines` lines) or `want` (0 to `maxLines`) that is not a list | `side` |
| 400 | `too_many_lines` | `give` or `want` has more lines than the catalog's `trading.maxLines` | `side`, `limit` |
| 400 | `invalid_trade_line` | a line that is not an object (`{ item, amount }` or `{ instance }`, a wanted one `{ instance, version? }`), or a wanted instance's `version` that is not a whole number from 1; a line with any other field is `unknown_field` | `side`, `index`, `field` (`version`) |
| 400 | `invalid_expires_in` | `expiresIn` is not a whole number of seconds from 300 to the catalog's `trading.offerTtl` | `min`, `max` |
| 400 | `not_tradable` | a line names an item that is not `tradable`, not in the catalog, kept per entity, or a currency while `trading.currencies` is false (the same answer); nothing was offered | `side`, `index`, `item` |
| 409 | `open_offer_limit` | the sender has `trading.maxOpenOffers` open offers; nothing was offered | `limit` |
| 409 | `pair_offer_limit` | the sender has `trading.maxOffersPerPair` open offers to this player (their own offers, whatever the receiver's side); nothing was offered | `limit` |
| 409 | `trade_unavailable` | what a trade moves is no longer held as offered: not enough unheld units, an instance gone, changed since it was offered (or, wanted with a `version`, not at it), bound or held, an item no longer tradable, the receiving side's `maxStack` or instance limit, or the other side's daily limit (never said which, nor on which side); nothing was changed and the offer stays open. When an offer is made: the sender does not hold what it gives | |
| 409 | `trade_closed` | the offer is not open (an accept, cancel or decline) or not waiting for approval (an approve or reject; one past its `approvalWindow` is `expired`) | `state` (`done`, `cancelled`, `declined`, `expired`, `open`, `pending_approval`) |
| 409 | `daily_limit` | a line above the item's `trading.dailyLimit`, or the caller's own trades today plus this one would pass it; nothing was changed | `item`, `limit`, `side`, `index` (an offer's line); `side` (a server's approve) |
| 503 | `trades_unavailable` | this deployment's inventory store does not share its database with its friend store, so no trade can see blocks: none is made or read | |
| 503 | `payments_unavailable` | payments are off on this deployment (`PURR_BACKEND_PAYMENTS` is not `on`): every payment route (purchases, options, webhooks, admin settings) is off; or the store has no valid settings or price for this | |
| 503 | `payments_closed` | the operator closed new purchases (`PURR_BACKEND_PAYMENTS=closing`); nothing was charged, and purchases already started still finish | |
| 503 | `project_payments_closed` | the operator closed new purchases of this project; nothing was charged, and purchases already started still finish | |
| 409 | `provider_closed` | this store may not sell on this deployment: no checkout starts and it cannot be switched on; its settings can be saved | `provider` |
| 503 | `payment_settings_unreadable` | the project's settings for this provider do not open under this deployment's sealing key (another key, a damaged row); nothing was sent to a store | |
| 503 | `functions_unavailable` | this deployment has no sealing key: every functions route is off | |
| 503 | `function_settings_unreadable` | the scope's functions or signing keys do not open or read under this deployment's sealing key (another key, a damaged row), or a hosted registry names a function or version the scope does not keep | |
| 503 | `hosting_unavailable` | the scope's functions are hosted by PurrNet and this deployment has no hosting runtime or no egress key, or the store of open hosted calls cannot answer (the call is not made; a hosted grant is refused); on a deploy or rollback, no hosting platform or one that failed or did not run the new version (nothing was changed) | |
| 429 | `hosting_deploy_limit` | a deploy past the scope's 50 deploys in a UTC day or 500 in a UTC month (every deploy is a build: the 10 an hour are `rate_limited`); nothing was built or changed. The message names the limit and when it resets | `limit`, `period` (`day` or `month`), `resetsAt`, `retry_after_seconds` (and `Retry-After`) |
| 503 | `hosting_preparing` | a deploy: the scope's hosted function is still being made (its network takes a few minutes the first time, or after 14 idle days). Nothing was changed; deploy again after `retry-after` | |
| 403 | `hosting_grant_required` | a hosting route (`/api/hosting/...`) with anything but a member's hosting grant (a deploy may also come from a trusted GitHub workflow) | |
| 403 | `hosting_grant_other_operation` | a hosting grant minted for another operation than this route's (`deploy`, `rollback`, `versions`, `logs`) | |
| 409 | `hosting_not_enabled` | a deploy or rollback while PurrNet hosting is off for the scope: the admin key turns it on | |
| 400 | `invalid_hosting` | the hosting setting's `deployFrom` is not `editor`, `github` or `both`, its `rollbackFloor` is not a version number or null, or neither was sent | `field` |
| 403 | `hosting_limit_reached` | turning hosting on for a scope past the website's hosting limits (`scopes_per_project`: 3 hosted scopes in one project; `projects_per_account`: 5 hosted projects among an account's free projects); nothing was turned on | `limit`, `allowed` |
| 403 | `hosting_suspended` | a site admin on the website suspended PurrNet hosting for the project or its owner's account: turning hosting on is refused (nothing turned on), and every hosted call, a server's, a schedule's and a rule's included, is refused before it runs (never counted toward a schedule's or rule's pause), and a GitHub deploy token's PUT `/api/admin/functions` and `POST /api/hosting/deploy` deploy nothing. Contact PurrNet support | |
| 403 | `hosting_account_too_new` | turning hosting on for a free project whose owner's account is younger than the website's minimum age (24 hours today); nothing was turned on. Turn it on again once the account is that old, or put the project on a plan | `hours` |
| 409 | `hosting_turning_on` | another request is turning hosting on for the same scope right now; nothing was changed: look again in a moment | |
| 400 | `invalid_host` | an entry of `PUT /api/admin/functions/hosts` is not one exact lower-case host name of at most 100 characters (no `https://`, port, path, `*` or address), is one of PurrNet's own, or is named twice; nothing was changed | `field` (`hosts[1]`) |
| 400 | `too_many_hosts` | more hosts than a scope may allow | `field`, `limit` |
| 403 | `deploy_source_not_allowed` | a deploy from the editor or GitHub when the scope's `deployFrom` does not allow it | |
| 400 | `invalid_source` | a deploy's source is not 1 to 200 files of relative `.cs` paths and text, no path twice, 1 MB of text together | `field` |
| 400 | `invalid_replaces` | a deploy's or rollback's `replaces` is not a version number or null | `field` |
| 409 | `deploy_replaced` | `replaces` is not the live version: someone deployed or rolled back since; nothing was changed | `live` |
| 400 | `build_failed` | the source did not compile or broke a hosted function's rules; nothing was changed | `problems` (at most 50: `file`, `line`, `code`, `message`) |
| 400 | `hosted_check_failed` | the new version did not answer the backend's signed ping (it did not load or start); nothing was changed | |
| 400 | `invalid_version` | a rollback's `version` is not a version number | `field` |
| 404 | `version_not_kept` | a rollback to a version the scope does not keep, or a rollback floor that names one | `field` (`rollbackFloor`) for the floor |
| 409 | `below_rollback_floor` | a rollback to a version older than the scope's rollback floor (the studio's "never roll back past this", set with the admin key); nothing was changed: roll back to the floor or newer, or deploy a fix | `rollbackFloor` |
| 409 | `below_baseline` | a rollback to a version built on a runtime since replaced for its safety | |
| 409 | `rollback_check_failed` | the kept version did not answer the backend's signed ping with the key it was built with (or that key is gone); nothing was changed and the live version stays: deploy instead | |
| 400 | `invalid_limit` | a log read's `limit` is not 1 to 200 | `field` |
| 400 | `invalid_functions` | a function registry that does not validate, or names a signing key this scope does not have | `problems`, `schema` |
| 400 | `invalid_schedules` | schedules that do not validate, or name a function that is not the scope's or is for players only | `problems`, `schema` |
| 400 | `invalid_analytics` | analytics settings that do not validate (an event type that is not in the catalog, a condition on a field the type does not have, more than 30 entries, ...) | `problems`, `schema` |
| 400 | `invalid_rules` | rules that do not validate (a condition on a field the event type does not have, a number operator on text, ...), or name a function that is not the scope's, is for players only, or takes smaller arguments | `problems`, `schema` |
| 400 | `invalid_event` | a custom event's `name` that breaks the naming rule, or `data` that is not a JSON object | `field` |
| 413 | `event_too_large` | a custom event's (or a rule test's) `data` is over 4 KB as JSON | `maxBytes` |
| 400 | `endpoint_check_failed` | the endpoint did not answer the signed test call (function `_ping`) with `200 {"pong": "<callId>"}`; nothing was changed. Never repeats what the endpoint answered | `reason` (`invalid_url`, `scheme`, `credentials`, `port`, `unresolvable`, `blocked_address`, `connect_failed`, `timeout`, `too_large`, `status`, `answer`), `status` (with `status`) |
| 409 | `too_many_signing_keys` | the scope has 5 signing keys: remove one the registry does not name first | `limit` |
| 400 | `invalid_secret` | a function secret's name (1-64 letters, digits and `_`, starting with a letter) or value (a string of 1-4096 bytes) is not one; the value is never echoed | `field` |
| 400 | `secret_is_a_key` | a function secret holds a key of this backend (`sk_`, `ak_`, a signing key's secret): hosted code acts only with its call's grant | |
| 409 | `too_many_secrets` | the scope has 20 function secrets: remove one first | `limit` |
| 409 | `signing_key_in_use` | the registry, the hosting setting or a kept hosted version names this signing key: save the registry with another key first (a kept version's key goes with the version) | |
| 403 | `deploy_not_allowed` | a request with `X-Purr-Deploy` anywhere but GET or PUT `/api/admin/functions`; it is never sent on to the identity service | |
| 401 | `website_secret_invalid` | an internal route (`/api/internal/...`, the website's own calls) without the website's shared secret as `Authorization: Bearer`; no key or grant is taken there | |
| 503 | `internal_unavailable` | an internal route on a deployment without website identity: it takes no call from the website | |
| 400 | `invalid_cleanup` | `POST /api/internal/functions/call`: `cleanup` is not true or false | |
| 400 | `invalid_project_id` | `POST /api/internal/projects/teardown` or `/functions/call`: `projectId` is not a project id (1-64 letters, digits or -) | |
| 503 | `purge_unavailable` | `POST /api/internal/projects/teardown` or `/publishers/teardown` on a deployment with no purge for its stores: nothing was done, and the website asks again | |
| 400 | `invalid_publisher_id` | `POST /api/internal/publishers/teardown`: `publisherId` is not a publisher id (1-64 letters, digits, _ or -) | |
| 401 | `deploy_token_invalid` | the deploy token is not GitHub's, not for this backend's audience (its public address), not current, or not a JWT (the same answer for each) | |
| 403 | `deploy_endpoint_changed` | a deploy naming another endpoint than the admin key set (or setting the first): the endpoint is set with the admin key | |
| 403 | `deploy_not_trusted` | the token's repository id, repository, ref (and environment) are not exactly an entry of this project and scope's deploy trust; also when the project trusts nothing or does not exist (the same answer) | |
| 400 | `invalid_deploy` | `X-Purr-Deploy` is not `github` | |
| 400 | `invalid_project` | a deploy without a plain project id in `X-Purr-Project` | |
| 503 | `deploy_unavailable` | this deployment checks no GitHub tokens | |
| 503 | `deploy_check_unavailable` | a trusted deploy token's request (GET or PUT `/api/admin/functions`, `POST /api/hosting/deploy`), but the PurrNet website could not be asked whether the project is deleted, served, lapsed or its hosting suspended (or answered something malformed, or without `backendServes`): nothing was deployed or read. Send it again | (also `Retry-After`) |
| 400 | `invalid_deploy_trust` | a deploy trust that does not validate | `problems`, `schema` |
| 404 | `function_not_found` | no function of that name in this project and scope, no functions set at all, or a name no function can have (the same answer) | |
| 413 | `function_args_too_large` | the arguments, as JSON, are larger than the function's `argsMaxBytes`; the endpoint was not called | `limit` |
| 429 | `function_busy` | the scope already runs 5 PurrNet-hosted calls at once (counted across instances), the most it may; the function was not called. Try again after `retry-after` | `limit`, `retry_after_seconds` (and `Retry-After`) |
| 429 | `function_project_busy` | the project already holds 32 PurrNet-hosted calls in flight on the backend instance that took the call, its share of that instance's 256, so other games keep theirs; the function was not called. Try again after `retry-after` | `limit`, `retry_after_seconds` (and `Retry-After`) |
| 429 | `function_player_busy` | this player already runs 2 PurrNet-hosted calls at once in the scope (on the backend instance that took the call; a call given up on counts until its version's Lambda timeout), the most one player may, so one player never holds every place of the scope; the function was not called. Wait for the calls to answer, then try again | `limit`, `retry_after_seconds` (and `Retry-After`) |
| 429 | `function_quota_exceeded` | the project reached this month's fair-use safety limit for cloud code calls (10 times its plan's fair-use line), or `scope` `account`: the free projects of its account reached the limit they share; refused until the UTC month turns, the endpoint not called. Cloud code is free: the message names hi@purrnet.dev for a game that needs more. Players and servers alike | `scope`, `used`, `limit`, `resetsAt`, `retry_after_seconds` (and `Retry-After`) |
| 422 | `function_error` | the function refused the call with the studio's own code; nothing else it said is passed on | `functionError` |
| 502 | `function_failed` | the endpoint failed, could not be reached, or answered something that is not `{ result }` or `{ error }` within its bounds | |
| 503 | `function_backing_off` | the endpoint (a hosted version: that version) failed 5 calls in a row, so this instance leaves it alone for 30 s; the function was not called. The message names the function and when calls resume | `failures`, `retry_after_seconds` (also `Retry-After`: seconds until calls resume) |
| 504 | `function_timeout` | the endpoint did not answer within the function's `timeoutMs`; it may still have run | |
| 503 | `functions_paused` | PurrNet has paused the game's hosted functions (the operator's kill switch): every call is refused until they are resumed. The function did not run. After one such answer the backend instance answers the scope's calls this way for 5 minutes without asking the platform (a deploy or a change of the scope's hosting asks again at once), so a resumed game may wait up to 5 minutes | `Retry-After` |
| 503 | `hosting_busy` | PurrNet's hosted functions are at capacity; the function did not run. Try again after `retry-after` (30 s) | |
| 503 | `function_allowance_unavailable` | a schedule's run or a rule's delivery (the workers' own, not a run by hand or an admin's Test) when the PurrNet website cannot answer now whether the project may run code (deleted, its backend service lapsed): with no request `resolve` checked, that answer is the only word on it, so the run does not run. Recorded as the run's outcome; never counts toward a pause, and tried again. Players' and servers' calls are not held to it. Also a function's call grant (`fg_`, every route, reads included, `Retry-After: 5`) when the website has not said now that the backend serves the project: no answer (a fresh instance, or one that dropped the project from its 10,000-answer cache, in a website outage), or an answer without `backendServes`; the billing fallback is no word on the gate. Nothing was done; send it again | |
| 503 | `hosting_allowance_unavailable` | the month's cloud code allowance cannot be checked right now (the website does not answer, or answers without the month's hosted compute), and this server's fallback for the project's PurrNet-hosted calls (1,000 an hour) is used; the function did not run. Ours: try again after `retry-after` | `limit`, `retry_after_seconds` (and `Retry-After`) |
| 403 | `project_deleted` | the project was deleted on the PurrNet website (the 30 days before its purge) or is gone, as the month's allowance says: none of its cloud code runs, hosted or its endpoint, the function not called. Players, servers, schedules and rules alike; a schedule's or rule's run refused for it never counts toward its pause, so a project restored within the 30 days goes on as it was. A GitHub deploy token is refused on every route it takes, reads included, and so is a call grant (`fg_`). To keep the project, ask PurrNet support to restore it before the purge | |
| 403 | `backend_service_lapsed` | the project's PurrNet Backend service lapsed on the PurrNet website (its `backend` service paused, canceled or past its expiry), as the website's identity or allowance answer says: the project is read-only. Every write is refused, whoever sends it (players, the secret key, the admin key, a hosting grant, a GitHub deploy token, a function's call grant, which asks the allowance answer; the one exception is a store's payment notification, which still completes and refunds orders begun before the lapse, see "Payments") and every cloud code call (hosted or the studio's endpoint, schedules and rules included; a schedule's or rule's run refused for it never counts toward its pause). Reads and exports work with every credential, and a player's account is still deleted (the player's `DELETE /api/player`, a server's `DELETE /api/server/players/<id>`, the dashboard's erasure grant). The studio renews the backend service on the PurrNet website to write again; 90 days into the lapse the website has the project's backend data erased (the project stays) | |
| 429 | `hosting_compute_exceeded` | the project's PurrNet-hosted functions have used this month's compute ceiling (10 times its plan's fair-use line, in compute seconds at 256 MB; on a deployment without the website, its `PURR_BACKEND_STANDALONE_HOSTED_HOURS`, which the message names); hosted calls are refused until the UTC month turns, the function not run. A studio's own endpoint is never held to it. Players, servers, schedules and rules alike. When the website answers the account's ceiling across its projects on the plan (`accountHostedCompute`) and that is what is used up, the message says it is the account's, with its figures | `used` (the website's ceiling only), `limit` (whole compute seconds), `accountUsed` and `accountLimit` (whole compute seconds, the account's ceiling only), `resetsAt`, `retry_after_seconds` (and `Retry-After`) |
| 503 | `function_waking` | the game's hosted functions are being woken after a quiet spell, or a deploy is finishing; the function did not run. Try again after `retry-after` (5 s) | |
| 503 | `functions_usage_unavailable` | `GET /api/admin/functions/usage`: the website could not say what the month's calls are right now; try again | |
| 403 | `function_grant_not_accepted` | a function's call grant (`fg_`) anywhere but `/api/server/players/<its player>/...`, or there on the account's deletion or export; it is never sent on to the identity service | |
| 401 | `function_grant_invalid` | the call grant is not this service's, was changed, or expired with its call (the same answer for each); a hosted function's grant also once its call has answered, failed or timed out | |
| 403 | `hosted_grant_not_accepted` | a hosted function's call grant on a player route not on its list (it reaches the player's own data, files, stats and inventory only) | |
| 403 | `hosting_egress_refused` | a request from the hosting network (the egress proxy's addresses) that is not a server route with a call grant: hosted code never configures, signs in or reads as support | |
| 403 | `function_grant_invalid_scope` | an `X-Purr-Scope` sent with a call grant names another scope than the grant's | |
| 403 | `function_grant_other_player` | the path names another player than the one whose call the grant was minted for | |
| 404 | `unknown_provider` | no payment provider of that id in this service | `provider` (when it is a plain id), `providers` |
| 400 | `provider_flow` | a receipt provider asked to check out, or a checkout provider asked to redeem | `provider`, `flow` |
| 409 | `provider_unavailable` | the provider is not switched on in this project and scope (or it is the test store, in production). The website's sign-in uses the same code for a sign-in provider (Steam, an OpenID issuer) it could not reach: start the sign-in again | `provider` |
| 404 | `unknown_product` | no product of that id is sold through this provider here, or a receipt's store product maps to none (the same answer); nothing was granted | `product` (when it is a plain id) |
| 409 | `product_unavailable` | a paid order's product is no longer in the catalog; nothing was granted, the order stays `paid` and is granted once the product is back | `product` |
| 409 | `payment_mismatch` | what was paid is not what the checkout asked for (another amount, currency or item); the order stays `paid`: the game's server grants it with `{ "acceptAmount": true }` or refunds it | |
| 400 | `invalid_state` | `?state=` is not `pending`, `paid`, `granted`, `failed` or `refunded` | |
| 400 | `invalid_order_id`, `invalid_transaction_id` | `?id=` or `?transactionId=` of the purchase list is not one | |
| 400 | `invalid_before` | `?before=` is not the `next` of a page of the purchase list | |
| 409 | `purchases_open` | removing a store's settings while a purchase there is open (under 24 hours old): its payment could never be granted; nothing was removed. `?force=true` removes them anyway | `provider` |
| 400 | `settings_refused` | the store refused the credentials being saved, or they may not do what is needed (a Stripe restricted key); nothing was saved | |
| 400 | `receipt_invalid` | the receipt is missing or not what the store returns | |
| 400 | `receipt_not_ours` | the receipt is for another app (bundle id, package name, app id) than the one the project set | |
| 409 | `receipt_revoked` | the store says the purchase was refunded or revoked; nothing was granted | |
| 503 | `webhook_retry` | a store's notification could not be acted on for now (the catalog changing under it, the account being deleted, too many at once): the store sends it again | |
| 400 | `receipt_family_shared` | an App Store purchase shared by Family Sharing: only the buyer's own transaction is redeemed; nothing was granted | |
| 409 | `receipt_used` | this store transaction already granted, to another player or in another scope of the project (the same player in the same scope gets their order back, 200); never says whose or where | |
| 400 | `receipt_other_buyer` | the purchase carries another player's buyer token (Apple `appAccountToken`, Google `obfuscatedExternalAccountId`): it was bought for another account; nothing was granted, the purchase stays open | |
| 400 | `receipt_buyer_missing` | the purchase carries no buyer token and the provider's `requireBuyerToken` setting is `true`; nothing was granted | |
| 409 | `sandbox_payment` | a sandbox (test) payment in the `production` scope: it never grants there; nothing was granted | |
| 409 | `product_limit` | the player bought this product its `limit` times (paid, granted and refunded orders count; a paid order's own grant tried again is not counted against itself); nothing was granted | `product`, `limit` |
| 409 | `too_many_pending_orders` | the player has 10 checkouts waiting (younger than 24 hours): finish or let one end first | `limit` |
| 404 | `order_not_found` | no such order of this player (another player's is the same answer) | |
| 409 | `order_closed` | the order is not in the state this needs: pending (or paid) to finish, granted or paid to refund or grant | `state` |
| 400 | `not_finishable` | this provider's notification finishes its orders; the client has nothing to finish | |
| 400 | `invalid_finish` | the test store's `finish` takes `{ "approve": true }` or `{ "approve": false }` | |
| 402 | `payment_pending` | the store has not confirmed the payment yet: finish again in a moment | |
| 400 | `steam_id_required` | a Steam checkout for a player whose id is not `steam:<id>` needs a `steamTicket` | |
| 400 | `steam_approve_in_invalid` | a Steam checkout's `approveIn` is `"overlay"` (the default) or `"web"` | |
| 400 | `steam_web_address` | `approveIn: "web"` needs the player's own IPv4 address, which Steam requires: only a player's own request over IPv4 carries it (a game server's checkout never does); nothing was started | |
| 400 | `invalid_currency` | a currency that is not an ISO 4217 code the store takes | |
| 409 | `currency_unavailable` | the product has no price in the player's store currency | |
| 502 | `store_unavailable` | the store could not be reached, or answered something unexpected; nothing was granted (a webhook: answered 5xx so the store sends it again) | |
| 502 | `store_auth_failed` | the store refused the project's credentials: check them with the provider's test | |
| 400, 401 | `webhook_invalid` | a notification whose signature (or project) does not check out: nothing was done | |
| 400 | `invalid_platform` | `?platform=` is not one of `steam`, `ios`, `android`, `web`, `desktop`, `editor` | `platforms` |
| 400 | `unknown_setting` | a payment setting the provider does not declare | `setting` (when it is a plain name), `allowed` |
| 400 | `invalid_setting` | a payment setting that is not text within its rules (length, pattern, one line), or `enabled` not a boolean; the value is never echoed | `setting`, `maxLength` |
| 400 | `settings_incomplete` | switching a provider on without its required settings | `missing` |
| 409 | `settings_changed` | the provider's settings (or the scope's function settings) changed while this saved them; nothing was changed: send it again | |
| 400 | `invalid_seasons` | a season calendar that does not validate | `problems`, `schema` |
| 409 | `season_started` | a calendar change would remove or rename a season that started before its claims closed (7 days after its end), move its start, move a running season's end to a moment not ahead, change an ended one, or add a season (or a start) not ahead of now; nothing was changed | `season`, `problems` |
| 409 | `seasons_unreadable` | a `PUT` or `DELETE /api/admin/seasons` while the stored calendar cannot be read: which of its seasons started is unknown, so none is protected; send it again with `?confirm=true` to replace it anyway; nothing was changed | |
| 400 | `invalid_confirm` | `?confirm=` with any value but `true` | |
| 409 | `no_season` | a write to a stat with `reset: "season"` (or its current leaderboard) while no season runs; nothing was changed | `index`, `name` (a write); `name` (a board) |
| 409 | `season_closed` | a battle pass's pass item granted or bought while its season is not running; or a claim before its season starts or 7 days after it ends; nothing was changed | `index`, `item`, `season` (a change); `season` (a claim) |
| 404 | `unknown_season` | a claim of a season with no battle pass at the holder's level (none in the catalog, of another level, or of a type closed to players: the same answer) | `season` |
| 409 | `season_misconfigured` | a claim of a battle pass whose season is not in the calendar, or whose stat is missing, of another level, not `reset: "season"`, not `writes: "server"` (a stat players write is whatever a modified client sends), or not `sum` or `max`; nothing was changed | `season`, `stat` |
| 400 | `invalid_tiers` | a claim's `tiers` is not 1-100 distinct tier numbers of the battle pass | `tier`, `tiers` (when known) |
| 409 | `tier_locked` | a claim names a tier the holder's progress has not unlocked; nothing was changed | `tier`, `at`, `progress` |
| 409 | `tier_claimed` | a claim names a tier with nothing left to claim; nothing was changed | `tier` |
| 409 | `pass_required` | a claim names a tier whose only rewards left are premium, and the pass is not held; nothing was changed | `tier`, `pass` |
| 409 | `claim_too_large` | a claim would create more than 25 instances: claim fewer tiers at a time; nothing was changed | `limit` |
| 400 | `invalid_offset`, `invalid_radius`, `invalid_period` | that leaderboard parameter (`period` also when the stat never resets) | `min`, `max` |
| 400 | `unknown_parameter`, `duplicate_parameter` | a query parameter the route does not take, or one given twice | `parameter` (when it is a plain name), `allowed` |
| 400 | `invalid_request` | a sign-in the identity service refused as malformed, or an HTTP request too malformed to read | |
| 401 | `missing_api_key`, `invalid_api_key` | no `Authorization: Bearer <key>`, or a key no project has | |
| 401 | `session_required`, `session_invalid` | no `X-Player-Session`, or one that is unknown or expired: sign in again | |
| 401 | `unauthorized` | a sign-in whose credentials were refused | |
| 403 | `public_key_required`, `secret_key_required`, `admin_key_required`, `support_grant_required`, `erasure_grant_required`, `hosting_grant_required` | the wrong kind of key for this route | |
| 403 | `grant_other_player` | a support or erasure grant on a route for another player than the one the website minted it for; or a support grant minted for one player's view on a leaderboard, or the leaderboard's (which names no player) on a player's view | |
| 403 | `erasure_grant_used` | an erasure grant sent again: the website answers each once (its deletion's one resolve, then the account's deletion), never again | |
| 403 | `server_only` | a player writing or deleting a name only the game's server may change, writing a stat defined `writes: "server"`, granting an item (with or without instance `data`), changing an instance (`update`) or consuming an item defined `consume: "server"`, or using friends the project's `friends.player` keeps to its server, or renaming themselves when `players.rename` is `"server"` | `index`, `key` (in a batch); `index`, `name` (stats) |
| 403 | `key_limit`, `file_limit`, `byte_limit` | the holder is full: `key_limit` its number of data keys (a player's or one entity's, the project's shared data, or the publisher's), `file_limit` its number of files, `byte_limit` its files' bytes together; nothing was written. Delete something first | `limit` |
| 400 | `invalid_import_source` | a legacy import's source is not 1-32 lower-case letters, digits or `-` | |
| 400 | `invalid_legacy_id` | a legacy import's old id is not 1-128 letters, digits, `.`, `_` or `-` | |
| 400 | `invalid_parameter` | a query parameter has a value the route does not take (`dryRun` other than `true`) | `parameter` |
| 400, 409 | `import_invalid` | a legacy import does not fit its bounds or the project's configuration (400 when staged; 409 when applied, because the configuration changed since); nothing was changed | `problems` (`[{ at, code, message }]`, every one found) |
| 404 | `import_not_found` | no import of that old account in this project and scope (never staged, removed, or the mapping went with a deleted account) | |
| 409 | `import_claimed` | the old account was taken by another player (or staged again after it was taken); nothing was changed | |
| 409 | `player_already_imported` | the player took another old account of the same source already | `legacyId` (the one they took) |
| 403 | `project_storage_full` | the project's player files together are at its cap (`maxFileBytesPerProject`) | `limit` |
| 429 | `file_download_budget_exceeded` | the project's file downloads this UTC month, every route, scope and key together, with this file would go past the fair-use safety limit (`maxFileDownloadBytesPerProjectMonth`, 500 GiB); no file was sent. Downloads work again when the month turns (`Retry-After`); write to hi@purrnet.dev for more. A 304 is still answered | `limit`, `resetsAt`, `retry_after_seconds` |
| 429 | `too_many_file_transfers` | the player (the one acted for, or the reader) already has `maxFileTransfersPerPlayer` file downloads or uploads in flight on this instance; nothing was sent or read. Retry after `Retry-After` | `limit` |
| 429 | `too_many_large_answers` | a GET whose JSON answer is over 256 KiB, while the player (or, with no player, the project on that network) already has `maxFileTransfersPerPlayer` (4) large answers and file transfers in flight; nothing was sent. Read or stop one, then retry | `limit` (also `Retry-After`) |
| 429 | `project_large_answers_busy` | a GET whose JSON answer is over 256 KiB, while the project's large answers and file transfers in flight on this instance are at `maxFileTransferBytesPerProject` bytes; nothing was sent. Retry after `Retry-After` | `limit` |
| 503 | `large_answers_busy` | a GET whose JSON answer is over 256 KiB, while the instance's large answers and file transfers in flight are at `maxFileTransferBytesPerInstance` bytes; nothing was sent. Retry after `Retry-After` | |
| 429 | `project_requests_busy` | the project's requests with a secret or admin key or a grant (every scope and player together) running at once on this instance are at `concurrentRequestsPerProject` (64), or those of them waiting in their players' gates or for a cloud code function on this instance are at `queuedRequestsPerProject` (64; `limit` says which); nothing was done and the body was not read. Retry after `Retry-After` | `limit`, `retry_after_seconds` |
| 429 | `project_file_transfers_busy` | the project's file downloads and uploads in flight on this instance are at `maxFileTransferBytesPerProject` bytes together; nothing was sent or read. Retry after `Retry-After` | `limit` |
| 503 | `file_transfers_busy` | this instance's file bytes in flight, every project together, are at `maxFileTransferBytesPerInstance`; ours, nothing was sent or read. Retry after `Retry-After` | |
| 403 | `project_data_full` | a write would take the project's stored data (every value of every player, entity and the project data, all scopes together) past its cap (`maxDataBytesPerProject`, bytes); nothing was written. Delete values to make room. A write that does not grow the total is never refused | `limit` |
| 403 | `project_scope_limit` | a write would store data in a new scope while the project already holds data in its most scopes (`maxDataScopesPerProject`); nothing was written. A scope holding data still writes; one emptied no longer counts | `limit` |
| 403 | `stat_limit` | a server's write would create a stat, and the project and scope already have 50; nothing was changed | `limit`, `index`, `name` |
| 403 | `backend_not_enabled`, `forbidden` | the identity service refused this project: `backend_not_enabled` when the project may not use the backend: its owner has not clicked "Enable backend" on the project's Services page, which the message says, `forbidden` for any other refusal it gave. A GitHub deploy token (which no resolve answers) gets `backend_not_enabled` too, on every route it takes, reads included, when the website's allowance answer says the backend does not serve the project (`backendServes: false`); nothing was deployed or read. So does a function's call grant (`fg_`, every route, reads included) and a schedule's or rule's run of a project taken off the gate while it was queued or running: such a run is recorded with this outcome, never counts toward a pause, and runs on as before once the project is served again. An allowance answer without `backendServes` (a website of before it) counts as no word on the gate (`unverified`): worker runs and call grants wait (`function_allowance_unavailable`), and it never lifts a `backendServes: false` already known; only `backendServes: true` does | |
| 404 | `not_found` | no such value or file (or one hidden from this caller); in an inventory change, an instance this holder does not hold (another player's, entity's, scope's or project's, one of another item, or one nobody has: the same answer); nothing was changed | `index`, `instance` (an inventory change) |
| 404 | `no_such_route` | no such route; also every `GET /api/schema/...` (any method) asked without a credential, word for word the same answer (see "API") | |
| 404 | `unknown_stat` | no stat of that name is defined in this project and scope (or it was removed); a player's write, or a leaderboard read (a server's write creates it) | `name`, `index` (in an update) |
| 404, 501 | `managed_by_website` | with website identity, this is done at the website | |
| 403 | `provider_not_enabled` | the sign-in method is switched off for this project (local identity: `PURR_BACKEND_LOCAL_PROVIDERS`), on sign-in and on linking, as the website answers it | |
| 400 | `unknown_provider` | a sign-in or link names no sign-in provider the identity service knows (also a 404 of the payments routes: no payment provider of that id) | |
| 409 | `username_taken` | registering a username another account of this project already has: pick another, or sign in with mode `login` if it is yours | |
| 409 | `sign_in_changed` | local identity: the sign-in's credential or link was removed (its account deleted, or it was unlinked) between checking it and issuing the session; no session was issued. Signing in again answers from what is there now | |
| 403 | `grant_other_scope` | a dashboard or hosting grant the website minted for another scope of the project: ask for one for this scope (`X-Purr-Scope`) | |
| 405 | `method_not_allowed` | the route exists, the method does not; the message names the methods it takes ("This route takes GET and PUT, not PATCH"), for this caller (a support grant on a player's data: GET) | (also `Allow`, the same methods) |
| 409 | `version_conflict` | the stored version is not `ifVersion` (of a value, or of an instance an inventory `update` names) | `version` (0 = nothing stored), `index`, `key` (in a batch), `instance` (an inventory change) |
| 409 | `conflict` | a conflict that named no code of its own (fallback) | |
| 409 | `definitions_changed` | the stat definitions (or the item catalog, or the season calendar) kept changing while a stats update (or an inventory change or a claim) was written, or while an admin's `PUT /api/admin/stats` (`PUT /api/admin/items`, `PUT /api/admin/seasons`) replaced them; nothing was changed: send it again | |
| 400 | `invalid_entity_id` | an entity id in the path that is not `ent_` and 22 letters, digits, `_` or `-`; refused before anything is read | |
| 400 | `invalid_id` | `GET /api/entities/:id` with something that is neither a player id nor an entity id | |
| 400 | `invalid_entity_name` | an entity's `name` that is not 1-64 characters of plain text | `field` |
| 404 | `unknown_entity_type` | the type in the path is not one the project's access policy declares, or it is closed to players' clients (`player: "none"`): the same answer | |
| 403 | `entity_limit`, `entity_total_limit` | the player has the most entities of this type (`maxPerPlayer`), or of all types together (16) | `limit`, `type` |
| 409 | `rename_cooldown` | a player's own rename (or a server's with `charge: true`) sooner than the type's or `players`' `renameCooldown` after the last one; nothing was changed | `until` |
| 409 | `name_in_use` | `DELETE /api/server/names` on a name its holder goes by now: only a name kept after a rename is freed there; rename the holder instead | |
| 403 | `find_by_name_off` | `GET /api/players/by-name/:name` in a project without `players.findByName` (and `uniqueNames`) | |
| 409 | `name_taken` | the type keeps names unique (`uniqueNames`) and another entity of its pool holds this name, or the project keeps players' names unique (`players.uniqueNames`) and another player holds this display name; compared ignoring case, look-alike forms and invisible characters; nothing was changed. Names nothing of the holder | `field` (`name` or `displayName`), `pool` |
| 402 | `rename_item_required` | the type's `renameCost` takes `amount` of `item` from the player's own inventory, and the player has fewer; nothing was changed | `item`, `amount` |
| 409 | `rename_cost_unavailable` | the type's `renameCost` names an item the catalog cannot take now (removed, or changed into one a rename cannot consume): the studio fixes the catalog or the policy; nothing was changed | `item` |
| 400 | `invalid_charge` | a server's rename with a `charge` that is not `true` or `false` | `field` |
| 409 | `entity_retained` | a player deleting an entity that holds something the policy keeps past account deletion; only the game's server deletes it. Names nothing that is kept | |
| 400 | `stat_wrong_entity` | a stat kept per player written through an entity's stats, or one kept per entity type written through the player's or another type's; nothing was changed | `index`, `name`, `entity` (the type it is kept per, or `null`) |
| 400 | `entity_leaderboard` | `/me` or `/friends` of a leaderboard that ranks entities, not players | `name`, `entity` |
| 503 | `entities_unavailable` | this deployment was started without a registry of entities | |
| 400 | `invalid_ticket` | a server ticket that is not shaped like one (`pt_` and 43 characters) | `field` |
| 403 | `ticket_rejected` | the ticket does not prove this player: unknown, expired, already used, another player's, another project's or scope's. Always the same answer | |
| 403 | `ticket_limit` | the player already holds the most unused tickets | `limit` |
| 403 | `player_banned` | the signed-in player (a player route, the local sign-in) or the player a valid ticket proves (`POST /api/server/tickets/verify`, which used the ticket up) is banned by the game's server. Not on the account's deletion or export | `expiresAt` (ISO 8601, or `null`: for good) |
| 400 | `invalid_ban_expiry` | a ban's `expiresAt` is missing, not `null` or an ISO 8601 time with seconds and `Z` or an offset, names a day that does not exist, or is not in the future | `field` |
| 400 | `cannot_friend_self` | a player asking, accepting, following or blocking themselves | |
| 403 | `friends_mode` | the project's friends are the other kind: one-way (`follow`) refuses requests, two-way (`mutual`) refuses follows | `mode` |
| 403 | `following_limit` | the player follows the most players | `limit` |
| 409 | `request_waiting` | a follow of a player who asked the caller to be friends: accept or decline first | |
| 400 | `invalid_friend_code` | a friend code that is not 10 symbols of Crockford's base32 once dashes and spaces are dropped | |
| 409 | `blocked` | the caller blocked this player: unblock before asking or accepting. Never said to the one blocked | |
| 403 | `friend_limit`, `blocked_limit` | the caller has the most friends plus requests sent, or the most blocks | `limit` |
| 501 | `not_implemented` | this service does not do that here (fallback) | |
| 403, 409 | `too_many_links`, `identity_in_use`, `primary_identity` | account links: the account has the most linked sign-in methods (403); the sign-in being linked already has an account of its own, and accounts never merge (409); the sign-in the account was created with cannot be unlinked (409) | |
| 408 | `request_body_timeout` | the request body did not arrive within its deadline (20 s for JSON, 150 s for a file): nothing was done, send it again | `limit_ms` |
| 413 | `body_too_large`, `value_too_large` | the request body, or one value, is over its limit | `max_bytes` |
| 429 | `rate_limited` | over a rate limit; the message names the budget (this player's requests, sign-ins from this network, friend changes, ...) and its limit per minute or hour | `retry_after_seconds` (also the `Retry-After` header) |
| 429 | `too_many_concurrent_requests` | more requests for one player at once than this instance runs (2) plus those it lets wait (32), or one waited 10 s: nothing was done, send it again once the others are answered. A player's own requests, servers' for that player and a function call's grant requests for them (4 at once) are three lanes, each counted apart. See "Requests at once" | `limit` (also `Retry-After: 1`) |
| 500 | `internal_error` | a failure of ours; nothing else is said | |
| 503 | `database_busy` | no database connection came free in time on this instance: nothing was done, send it again. Only ever answered by a request that wrote nothing: the check a write makes after it commits waits a busy pool out (up to 4 tries), and a request that had written and still found the pool busy answers `internal_error` (it is not known to be safe to send again) | (also `Retry-After: 1`) |
| 503 | `identity_unavailable`, `unavailable`, `file_changing`, `publisher_unknown` | ours, temporary: send it again. `identity_unavailable`: the sign-in service could not be asked about the key or session; `unavailable`: an upload took too long to record (nothing saved), or a fallback; `file_changing`: a download met the file while it was replaced; `publisher_unknown`: the sign-in service named no publisher for the project | |
| 503 | `not_recorded` | a record the request depends on could not be written. An account deletion: the data is gone, the account not yet; send it again, it is safe. An admin's configuration change (policy, stats, shared data): the change was made and stands; only its history record is missing. A server's stats write that would create a stat: nothing was done (no stat, no value, no record); send it again, it is safe. A data export or a support look: nothing was handed out or shown; send it again. A write for a player id whose last deletion lapsed without its finish recorded: that finish could not be recorded, so nothing was written; send it again | |
| 503 | `storage_unavailable` | an account deletion: the player's values and file entries are gone, but object storage did not confirm that every one of their files' bytes is; the account is not deleted yet. Send it again, it is safe: what is left stays queued and is removed first | |
| 503 | `file_removal_pending` | an account deletion: everything is gone but an upload that was still on its way when the deletion began, whose bytes may still land until its reservation runs out (at most 15 minutes), or a removal of the player's bytes another instance's sweep took and has not confirmed yet (a second or two); the account is not deleted yet. Send it again after `Retry-After`: it then removes those bytes and finishes | |
| 502, 503 | `account_not_deleted` | the data is deleted, the account at the identity service is not yet: send it again. When the identity service refused it (400, 401, 403), its own code is passed on, or this one, and sending it again does not help | |
| 503 | `deletion_interrupted` | an account deletion could not keep its record in the privacy log current (the log refused its renewals for 15 s, or a step found in its own transaction that the deletion no longer holds the id) and stopped before the account was deleted: some data may be gone, the account and its session still work. Send it again, it is safe | |
| 500 | `deletion_incomplete` | the account is deleted, but something a request wrote while it was being deleted could not be removed (by the deletion's second pass, which also stops when it can no longer keep its record current, or by the late request itself). The game's server can finish it with `DELETE /api/server/players/:id` | |
| 409 | `account_being_deleted` | this player's account is being deleted right now: nothing was written. Send it again in a moment (`Retry-After`): the old account's session will then be refused, a new account under the same id will be let through | |
| 410 | `account_deleted` | the player's account was deleted: the session (or a function's call grant) belongs to the deleted account, so sign the player in again for a new one; or it was deleted while this request ran, and what the request wrote was removed again, unless written again since (see "Writes that land after a deletion") | |

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `PORT` / `HOST` | `47613` / `127.0.0.1` | |
| `PURR_BACKEND_DATA_DIR` | `.data` | SQLite file and object folder |
| `PURR_BACKEND_IDENTITY` | `local` | or `website` (the PurrNet website answers keys and sessions) |
| `PURR_BACKEND_LOCAL_PROJECTS` | `pk_pub_local=00000000-0000-4000-8000-000000000001` | `key=projectId,...`; keys starting `sk_` are secret keys, `ak_` admin keys |
| `PURR_BACKEND_LOCAL_PROVIDERS` | `system-uuid,username-password` (only `system-uuid` with PostgreSQL) | the sign-ins local identity accepts |
| `PURR_BACKEND_LOCAL_PUBLISHERS` | every project belongs to `local` | `projectId=publisherId,...` |
| `PURR_WEBSITE_URL`, `PURR_WEBSITE_SECRET` | | for `website` identity: https URL, shared secret of at least 32 characters |
| `PURR_BACKEND_DATABASE_URL` | unset (SQLite) | `postgres://...`; schema created and migrated at start |
| `PURR_BACKEND_DATABASE_SCHEMA` | `purr_backend` | |
| `PURR_BACKEND_DATABASE_POOL_MAX` | `8` | connections per instance |
| `PURR_BACKEND_DATABASE_TLS` | `verify` (`off` for this machine) | `verify`, `no-verify` or `off` |
| `PURR_BACKEND_DATABASE_POOLER` | `none` | `transaction` behind a transaction pooler (the role must carry a `statement_timeout`) |
| `PURR_BACKEND_DATABASE_CA` | unset | a PEM certificate to verify the database against |
| `PURR_BACKEND_DATABASE_CAPACITY_BYTES` | unset (no alert) | the database's capacity in bytes: with `website` identity, the website alerts the operators at 80% and 100% (checked hourly) |
| `PURR_BACKEND_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` | unset (a folder) | all five or none |
| `PURR_BACKEND_OBJECT_CACHE_MB` | `64` | memory cache in front of the bucket; `0` off |
| `PURR_BACKEND_VALKEY_URL`, `_TLS`, `_PREFIX` | unset (limits per process) | shared rate limits across instances |
| `PURR_BACKEND_PRIVACY_KEY` | required with website identity; else a random key in the data dir | at least 32 characters, the same on every instance, never changed |
| `PURR_BACKEND_SEALING_KEY` | unset: payments and functions off | 32 bytes (64 hex or base64); seals provider and function secrets. `PURR_BACKEND_PAYMENTS_KEY` is its older name |
| `PURR_BACKEND_PAYMENTS` | unset (off) | `on` turns payments on (needs the sealing key); `closing` starts no new checkout while those begun still finish |
| `PURR_BACKEND_PAYMENTS_PROVIDERS` | unset: every store but Apple and Google Play | the stores that may sell, by id, comma-separated (`steam,stripe`) |
| `PURR_BACKEND_PAYMENTS_CLOSED_PROJECTS` | unset | project ids that may sell nothing, comma-separated |
| `PURR_BACKEND_PUBLIC_URL` | unset | where stores reach this service (webhooks, checkout return page) |
| `PURR_BACKEND_EGRESS_KEY` | unset | Ed25519 key signing hosted calls' egress tokens (`npm run egress-key`); never the sealing key |
| `PURR_BACKEND_HOSTING` | unset | `aws`: hosted cloud code on AWS (`infra/`); needs the `PURR_BACKEND_HOSTING_*` settings |
| `PURR_BACKEND_DEV_HOSTING` | unset | `on`: build and run hosted code on this machine (local `HOST` only) |
| `PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS` | unset | `on`: function endpoints may be plain http on this machine (local `HOST` only) |
| `PURR_BACKEND_STANDALONE_HOSTED_HOURS` | unset | hosted compute per project per month without the website |
| `PURR_BACKEND_CLIENT_IP_HEADER` | unset (socket address) | the proxy's client-address header; only when every request comes through that proxy |

`src/config.ts` validates all of it: an unsafe or malformed setting stops the start rather than warning. With local
identity the service refuses to listen beyond this machine unless every project key is at least 24 characters and not
the default.

## How it is put together

```
src/ports.ts            every external dependency, as an interface
src/app.ts              the routes: Request -> Response, knows only ports
src/server.ts           node:http around the app
src/main.ts             the one place that picks implementations
src/config.ts           the environment, validated
src/local/              implementations that need nothing but this machine (SQLite, a folder, memory)
src/postgres/           PostgreSQL stores
src/s3/storage.ts       S3-compatible object storage
src/valkey/             shared rate limits and open hosted calls
src/website/            identity, usage and notices answered by the PurrNet website
src/functions/          cloud code: signing, grants, schedules
src/hosting/            hosted cloud code: the runtime client and its guards
src/proxy/              the egress proxy for hosted code
src/payments/           payment providers and orders
src/events/             events, rules and analytics
mcp/                    the MCP server
infra/                  the AWS hosting stack (CDK)
tools/                  stress harness, PlayFab import, key tool
test/contracts.ts       what any implementation of a port must pass
```

| Port | Local | Production |
| --- | --- | --- |
| `IdentityService` | SQLite, own accounts | the PurrNet website (`PURR_BACKEND_IDENTITY=website`) |
| `PlayerDataStore`, `PlayerFileIndex`, `StatsStore`, ... | SQLite | PostgreSQL |
| `ObjectStorage` | a folder | an S3-compatible bucket, behind a memory cache |
| `RateLimiter` | memory | Valkey, falling back to memory while Valkey cannot answer |
| `HostedRuntime` | trusted handlers in process (tests), or the dev host | AWS Lambda |
| `OpenCallStore` | memory | Valkey (no fallback: hosted calls are refused while it cannot answer) |

Rules for adding to it:

- A route never imports an implementation. A new dependency is a new port in `ports.ts`, a local implementation, and
  a contract in `test/contracts.ts`.
- Everything a player owns is keyed by `ownerId` (`project:<id>:scope:<scope>`) and `playerId`. A query without both
  is a bug.
- Local identity mirrors the website's: same providers and credential fields, same player ids, same token format and
  7-day sessions.
- One runtime dependency, `pg`. S3 signing and the Valkey protocol are written on Node's standard library.

## Production stores

Set `PURR_BACKEND_DATABASE_URL` and the five `PURR_BACKEND_S3_*` variables and the same routes run on PostgreSQL and a
bucket. Both pass the same contracts as the local stores.

```bash
docker run -d --name purrnet-s3 -p 127.0.0.1:9000:8000 -e S3BACKEND=mem -e REMOTE_MANAGEMENT_DISABLE=1 zenko/cloudserver
npm run test:integration     # reads test/integration.env
```

- **Metadata never touches the bucket.** Listing files, sizes, hashes and every limit check are answered by the
  index in the database; `If-None-Match` answers 304 from the index alone.
- **A memory cache in front of the bucket** serves only a read that names the content's SHA-256 from the index, so it
  never serves stale bytes and needs no invalidation.
- **Downloads are verified** against the index's hash; a corrupted or half-replaced object is never handed out.
- **Each upload writes an object of its own**, then points the index at it, so concurrent uploads never mix.
  Removed objects are queued in the database and swept until storage confirms them gone, every version included on a
  versioned bucket.
- **Rate limits across instances** are one budget in Valkey (a fixed window per subject, counted by one Lua script;
  keys are hashes, so no player id or address is readable). When Valkey is down, each instance falls back to its own
  memory limiter: still a limit, never none.
- **A deploy lets running requests finish**: on SIGTERM an instance stops taking connections, answers `/health` 503,
  and drains for up to 6 s.

## Security model

Security is the first requirement of this service; `test/security.test.ts` pins the rules.

- **Fail closed.** Missing, malformed or unverifiable input is refused; an unsafe setting stops the start; a failure
  of ours answers 5xx, never a success.
- **Nothing is trusted from the client** but the identity the key and session resolve to. Project, scope and player
  come from there, never from a body or query string (on server routes the player id comes from the path, and only
  for a secret key).
- **One credential, one job.** Each route takes exactly one kind of key or grant (see "Keys and credentials").
- **Every row and object is scoped** by owner id and player id. Another player, scope or project cannot read or
  change it, and hidden is answered exactly like absent.
- **Secrets never leave.** Sessions and passwords are stored only as hashes; keys, tokens and bodies are never logged
  or echoed in an error; secrets are compared in constant time; payment and function secrets are sealed with
  AES-256-GCM.
- **Every input is bounded** (body, value, name, count) before the work it guards, and every route is rate-limited.
  Atomic limits live in the store.
- **Authentication is explicit headers only**, never cookies; CORS is `*` because a browser attaches nothing.
- **Player-supplied bytes are never rendered**: files are served as downloads with `nosniff` and a sandbox CSP.
- **Deletion is complete.** Only an explicit `retain` rule keeps data past a deletion; what outlives an account by
  design (a deletion record, other players' blocks, a ban, a payment transaction mark) names the player only by a
  keyed hash.
- **Outbound calls** (function endpoints, hosted code through the egress proxy) reach only public addresses, pinned
  after resolution, with no redirects, deadlines and size caps.
- TLS is expected from the proxy in front; the service itself speaks plain HTTP.

## Versions

Each change merged into `main` that adds a feature or fixes a bug is released on its own: a version tag, a
[GitHub release](https://github.com/PurrNet/PurrBackend/releases) and an entry in [CHANGELOG.md](CHANGELOG.md).
Commit messages decide the version: `feat:` is a minor version, `fix:` and `perf:` a patch, a `BREAKING CHANGE:`
footer a major one. Other commits (`docs:`, `test:`, `ci:`, `chore:`) release nothing.

## License

MIT. See [LICENSE](LICENSE).

import type { Pool, PoolClient } from "pg";
import { transaction } from "./pool.ts";
import { claimVerdict, reservedUntilOf } from "../names.ts";
import {
  checkProjectData,
  configActorKind,
  dataRowBytes,
  DeletionFencedError,
  EntityGoneError,
  FencedError,
  fileDownloadOwner,
  dataProjectOf,
  dataScopeOf,
  fileProjectOf,
  filePath,
  INVENTORY_HISTORY_DAYS,
  isNewerGeneration,
  MAX_INVENTORY_HISTORY,
  MAX_RANKED_PLAYERS,
  MAX_RECEIVED_OFFERS,
  MAX_SETTLED_OFFERS_KEPT,
  NameTakenError,
  RenameCooldownError,
  cooldownUntil,
  ORDER_HELD_MS,
  ORDER_PENDING_MS,
  PLAYER_ENTITY,
  PRIVACY_PRUNE_BATCH,
  TRADE_KEEP_DAYS,
  visibilityOf,
} from "../ports.ts";
import type {
  BanStore,
  FileDownloadStore,
  ProjectDataLimits,
  DeletionFence,
  EntityCreateResult,
  EntityNaming,
  EntityRecord,
  EntityStore,
  NameClaim,
  ConfigAction,
  ConfigArea,
  ConfigLog,
  ConfigRecord,
  DataApplyResult,
  DataEntry,
  DataOperationResult,
  DataWriteResult,
  FileEntry,
  FileWriteResult,
  PendingObject,
  FriendFences,
  FriendStore,
  FriendWriteResult,
  InventoryApplyResult,
  InventoryHistoryOp,
  InventoryInstance,
  InventoryStack,
  InventoryStore,
  OrderCreateResult,
  OrderLine,
  OrderPaymentResult,
  OrderState,
  PaymentSettingsRecord,
  PaymentSettingsStore,
  FunctionSettingsRecord,
  FunctionSettingsStore,
  PlayerDataStore,
  PlayerFileIndex,
  PolicyStore,
  PrivacyAction,
  PrivacyLog,
  PrivacyRecord,
  SeasonTierClaim,
  SeasonTrack,
  StatApplyResult,
  StatsStore,
  StatValue,
  FunctionLogStore,
  TicketStore,
  TradeEndResult,
  TradeLine,
  TradeOffer,
  TradeOfferResult,
  TradeRules,
  TradeSettleResult,
  TradeState,
  WriteFence,
} from "../ports.ts";
import { friendEntryOf, friendStateOf, planFriendWrite, type FriendRow } from "../friends.ts";
import { approvalExpiry, offeredLines, planTrade, tradeStateAt, type TradeHolding, type TradeSidePlan } from "../trades.ts";
import { applyInventory, checkDistinctItems, historyCutoff, instancesNamedBy, itemsTouchedBy, runOutCutoff, type InventoryHistoryDraft } from "../items.ts";
import {
  changedOrder,
  matchesFilter,
  newStoredOrder,
  orderIdOf,
  orderKeys,
  orderRecord,
  orderStepOf,
  planOrder,
  planPayment,
  publicOrder,
  TEST_TRANSACTION_MARKER,
  transactionLedgerOf,
  type StoredOrder,
  type TransactionMarker,
} from "../payments/orders.ts";
import { claimKey, decideClaim, passHeld } from "../passes.ts";
import { applyWrite } from "../stats.ts";
import { functionLogOf, MAX_LOGS_PER_OWNER } from "../functions/logs.ts";

// Player data and the file index in PostgreSQL: plain SQL over the standard
// wire protocol, so any Postgres will do. Every table lives in one schema of
// its own, which lets the service share a cluster (even a database) with the
// website without a name ever colliding.
//
// Every statement is a single round trip, or one short transaction for the
// writes that check a limit. Nothing here scans: each query is a primary-key
// lookup or a range over one player's rows.

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,48}$/;

// Append only: a shipped entry is never edited, a change is a new entry.
// `{s}` is the schema.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE {s}.player_data (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    version INTEGER NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (owner_id, player_id, key)
  );

  CREATE TABLE {s}.player_files (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    name TEXT NOT NULL,
    size BIGINT NOT NULL,
    content_type TEXT NOT NULL,
    etag TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (owner_id, player_id, name)
  );
  `,
  `
  CREATE TABLE {s}.access_policies (
    owner_id TEXT PRIMARY KEY,
    policy TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  `,
  `
  CREATE TABLE {s}.privacy_log (
    id BIGSERIAL PRIMARY KEY,
    owner_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL,
    retained TEXT
  );
  CREATE INDEX privacy_log_owner ON {s}.privacy_log (owner_id, id);
  CREATE INDEX privacy_log_subject ON {s}.privacy_log (owner_id, subject, id);
  `,
  `
  CREATE TABLE {s}.config_log (
    id BIGSERIAL PRIMARY KEY,
    owner_id TEXT NOT NULL,
    area TEXT NOT NULL,
    action TEXT NOT NULL,
    key TEXT,
    project_id TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    actor_label TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL
  );
  CREATE INDEX config_log_owner ON {s}.config_log (owner_id, id);
  `,
  `
  CREATE TABLE {s}.server_tickets (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (owner_id, player_id, hash)
  );
  CREATE INDEX privacy_log_at ON {s}.privacy_log (at);
  `,
  `
  CREATE TABLE {s}.stat_definitions (
    owner_id TEXT PRIMARY KEY,
    definitions TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE {s}.player_stats (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    name TEXT NOT NULL,
    period TEXT NOT NULL,
    value BIGINT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (owner_id, player_id, name, period)
  );
  CREATE INDEX player_stats_rank ON {s}.player_stats (owner_id, name, period, value, updated_at, player_id COLLATE "C");
  CREATE TABLE {s}.leaderboard_names (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    PRIMARY KEY (owner_id, player_id)
  );
  `,
  // Entities: every data, file and stat row belongs to an entity under its root, the
  // player id. '' is the player's own, which every existing row becomes; the default is dropped right after,
  // so a write that does not say which entity it is for fails instead of landing on the player.
  `
  ALTER TABLE {s}.player_data ADD COLUMN entity_id TEXT NOT NULL DEFAULT '';
  ALTER TABLE {s}.player_data ALTER COLUMN entity_id DROP DEFAULT;
  ALTER TABLE {s}.player_data DROP CONSTRAINT player_data_pkey, ADD PRIMARY KEY (owner_id, player_id, entity_id, key);
  ALTER TABLE {s}.player_files ADD COLUMN entity_id TEXT NOT NULL DEFAULT '';
  ALTER TABLE {s}.player_files ALTER COLUMN entity_id DROP DEFAULT;
  ALTER TABLE {s}.player_files DROP CONSTRAINT player_files_pkey, ADD PRIMARY KEY (owner_id, player_id, entity_id, name);
  ALTER TABLE {s}.player_stats ADD COLUMN entity_id TEXT NOT NULL DEFAULT '';
  ALTER TABLE {s}.player_stats ALTER COLUMN entity_id DROP DEFAULT;
  ALTER TABLE {s}.player_stats DROP CONSTRAINT player_stats_pkey, ADD PRIMARY KEY (owner_id, player_id, entity_id, name, period);
  DROP INDEX {s}.player_stats_rank;
  CREATE INDEX player_stats_rank_entity ON {s}.player_stats (owner_id, entity_id, name, period, value, updated_at, player_id COLLATE "C");
  `,
  // Who besides the owner may read a value or a file (ports.ts Visibility). Every existing row is the owner's alone.
  `
  ALTER TABLE {s}.player_data ADD COLUMN visibility TEXT NOT NULL DEFAULT 'owner' CHECK (visibility IN ('owner', 'public'));
  ALTER TABLE {s}.player_files ADD COLUMN visibility TEXT NOT NULL DEFAULT 'owner' CHECK (visibility IN ('owner', 'public'));
  `,
  // A highest-first board ranks ties earliest first: value DESC, then updated_at and player_id ascending. The
  // rank index read backwards gives those two descending, so without this index every run of tied values is
  // sorted before a page can be cut from it.
  `
  CREATE INDEX player_stats_rank_desc ON {s}.player_stats (owner_id, entity_id, name, period, value DESC, updated_at, player_id COLLATE "C");
  `,
  // When an account deletion finished (ports.ts PrivacyRecord.finishedAt): a time, nothing about the player.
  `
  ALTER TABLE {s}.privacy_log ADD COLUMN finished_at TIMESTAMPTZ;
  `,
  // Which session stored a leaderboard name (a keyed hash of it): the same name from a new account under the same
  // player id is then a change of its own (ports.ts StatsStore.setDisplayName).
  `
  ALTER TABLE {s}.leaderboard_names ADD COLUMN session_tag TEXT NOT NULL DEFAULT '';
  `,
  // Which account of a player id wrote a row, and which request (ports.ts WriteFence). Every existing row is the
  // first generation's ('') and no request's.
  `
  ALTER TABLE {s}.player_data ADD COLUMN generation TEXT NOT NULL DEFAULT '', ADD COLUMN write_id TEXT NOT NULL DEFAULT '';
  ALTER TABLE {s}.player_files ADD COLUMN generation TEXT NOT NULL DEFAULT '', ADD COLUMN write_id TEXT NOT NULL DEFAULT '';
  ALTER TABLE {s}.player_stats ADD COLUMN generation TEXT NOT NULL DEFAULT '', ADD COLUMN write_id TEXT NOT NULL DEFAULT '';
  `,
  // Friends (ports.ts FriendStore): each player's side of a relationship, one row per side. The index on the other
  // player is how a deletion finds every row about the deleted one.
  `
  CREATE TABLE {s}.player_friends (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    other_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('outgoing', 'incoming', 'friends', 'blocked')),
    since TIMESTAMPTZ NOT NULL,
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, other_id)
  );
  CREATE INDEX player_friends_other ON {s}.player_friends (owner_id, other_id);
  `,
  // One-way follows (ports.ts FriendState `following`). The index on the other player now leads with the state:
  // it is also how followers are listed, in player id order.
  `
  ALTER TABLE {s}.player_friends DROP CONSTRAINT player_friends_state_check;
  ALTER TABLE {s}.player_friends ADD CONSTRAINT player_friends_state_check
    CHECK (state IN ('outgoing', 'incoming', 'friends', 'following', 'blocked'));
  DROP INDEX {s}.player_friends_other;
  CREATE INDEX player_friends_other ON {s}.player_friends (owner_id, other_id, state, player_id COLLATE "C");
  `,
  // Kept blocks (ports.ts FriendStore.deleteAll): a player's block of an account that was deleted since, naming
  // it only by its privacy subject (a keyed hash), never its id. The blocker's own; gone with the blocker.
  `
  CREATE TABLE {s}.player_blocks_kept (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    since TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (owner_id, player_id, subject)
  );
  `,
  // A follow kept under a waiting request (ports.ts FriendEntry.followingSince): when the follow began, or NULL.
  `
  ALTER TABLE {s}.player_friends ADD COLUMN following_since TIMESTAMPTZ;
  `,
  // The registry of a player's entities (ports.ts EntityStore): which exist under a root, of which type, under
  // which name. An id is unique within an owner, which is also how one is looked up by id alone. The two partial
  // indexes rank a stat's values across entities (never a player's own, ''): the boards of a stat kept per entity.
  `
  CREATE TABLE {s}.player_entities (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, entity_id)
  );
  CREATE UNIQUE INDEX player_entities_id ON {s}.player_entities (owner_id, entity_id);
  CREATE INDEX player_stats_rank_entities ON {s}.player_stats (owner_id, name, period, value, updated_at, entity_id COLLATE "C") WHERE entity_id <> '';
  CREATE INDEX player_stats_rank_entities_desc ON {s}.player_stats (owner_id, name, period, value DESC, updated_at, entity_id COLLATE "C") WHERE entity_id <> '';
  `,
  // Friend codes (ports.ts FriendStore.setCode): at most one per player, each held by one player of an owner,
  // which is also how a code is looked up.
  `
  CREATE TABLE {s}.player_friend_codes (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    code TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id)
  );
  CREATE UNIQUE INDEX player_friend_codes_code ON {s}.player_friend_codes (owner_id, code);
  `,
  // Items and inventory (ports.ts InventoryStore): the project's item catalog, and the stacks each player and
  // entity holds, one row per holder and item. A stack at 0 is no row. The index on the item is how a catalog
  // change finds the stacks of an item it removes.
  `
  CREATE TABLE {s}.item_definitions (
    owner_id TEXT PRIMARY KEY,
    definitions TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE {s}.player_inventory (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    item TEXT NOT NULL,
    count BIGINT NOT NULL CHECK (count > 0),
    updated_at TIMESTAMPTZ NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, entity_id, item)
  );
  CREATE INDEX player_inventory_item ON {s}.player_inventory (owner_id, item);
  `,
  // Inventory, part 2: a timed item's row runs until expires_at (NULL: any other
  // item); each holder's history, one row per item a change moved, pruned per holder in the write step (the index
  // is the holder's newest first); and how many of a limited item each holder bought in the current period. The
  // index on the item is how a catalog change finds the counts of an item it removes.
  `
  ALTER TABLE {s}.player_inventory ADD COLUMN expires_at TIMESTAMPTZ;
  CREATE TABLE {s}.player_inventory_history (
    id BIGSERIAL PRIMARY KEY,
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN ('player', 'server', 'admin')),
    op TEXT NOT NULL,
    item TEXT NOT NULL,
    delta BIGINT NOT NULL,
    count BIGINT NOT NULL,
    expires_at TIMESTAMPTZ,
    ref TEXT,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX player_inventory_history_holder ON {s}.player_inventory_history (owner_id, player_id, entity_id, id);
  CREATE TABLE {s}.player_purchase_counts (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    item TEXT NOT NULL,
    period TEXT NOT NULL,
    count BIGINT NOT NULL CHECK (count > 0),
    updated_at TIMESTAMPTZ NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, entity_id, item)
  );
  CREATE INDEX player_purchase_counts_item ON {s}.player_purchase_counts (owner_id, item);
  `,
  // Instances: each unit of an instanced item a holder holds, under its
  // holder and id (an id is only ever looked up under its holder). Its stack row keeps the count. The holder's index
  // lists a stack's instances in order (created_at, then id); the item index is how a catalog change finds the
  // instances of an item it removes. History entries name the instance they are about.
  `
  CREATE TABLE {s}.player_item_instances (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    id TEXT NOT NULL,
    item TEXT NOT NULL,
    data TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    bound BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, entity_id, id)
  );
  CREATE INDEX player_item_instances_stack ON {s}.player_item_instances (owner_id, player_id, entity_id, item, created_at, id COLLATE "C");
  CREATE INDEX player_item_instances_item ON {s}.player_item_instances (owner_id, item);
  ALTER TABLE {s}.player_inventory_history ADD COLUMN instance TEXT;
  `,
  // Seasons: the project's season calendar, one JSON document per owner;
  // and each tier's track a holder claimed of a season's battle pass, once. The key is what keeps a track from being
  // claimed twice; a row of another generation is replaced by the new account's.
  `
  CREATE TABLE {s}.season_calendars (
    owner_id TEXT PRIMARY KEY,
    calendar TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE {s}.player_season_claims (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    season TEXT NOT NULL,
    tier INTEGER NOT NULL CHECK (tier > 0),
    track TEXT NOT NULL CHECK (track IN ('free', 'premium')),
    claimed_at TIMESTAMPTZ NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, entity_id, season, tier, track)
  );
  `,
  // Trading: direct offers between two players of an owner, one row each,
  // found by id within the owner or by either player (the two indexes); what a stack holds of units received in a
  // trade under a hold, and until when (an instance: its own time); and how much of an item each player sent in
  // trades on the current UTC day, for daily limits (only that day is kept).
  `
  ALTER TABLE {s}.player_inventory ADD COLUMN held BIGINT NOT NULL DEFAULT 0 CHECK (held >= 0);
  ALTER TABLE {s}.player_inventory ADD COLUMN held_until TIMESTAMPTZ;
  ALTER TABLE {s}.player_item_instances ADD COLUMN held_until TIMESTAMPTZ;
  CREATE TABLE {s}.player_trades (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    give TEXT NOT NULL,
    want TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'pending_approval', 'done', 'cancelled', 'declined')),
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    settled_at TIMESTAMPTZ,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, id)
  );
  CREATE INDEX player_trades_from ON {s}.player_trades (owner_id, from_id, created_at);
  CREATE INDEX player_trades_to ON {s}.player_trades (owner_id, to_id, created_at);
  CREATE TABLE {s}.player_trade_counts (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    item TEXT NOT NULL,
    day TEXT NOT NULL,
    amount BIGINT NOT NULL CHECK (amount > 0),
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, item)
  );
  `,
  // A player's settled offers, sent and received, in the order they are listed and pruned (by when they settled or
  // expired): the list reads its newest through these, and the pruning finds a sender's oldest.
  `
  CREATE INDEX player_trades_from_ended ON {s}.player_trades (owner_id, from_id, (COALESCE(settled_at, expires_at)));
  CREATE INDEX player_trades_to_ended ON {s}.player_trades (owner_id, to_id, (COALESCE(settled_at, expires_at)));
  `,
  // The write that made an offer, kept apart from the one that changed it last (an accept, a decline): a late offer
  // is its sender's write and goes by it, whoever touched it since. Rows from before only know the last one.
  `
  ALTER TABLE {s}.player_trades ADD COLUMN offer_write_id TEXT NOT NULL DEFAULT '';
  UPDATE {s}.player_trades SET offer_write_id = write_id;
  `,
  // A season removed once its claims closed takes every claim of it, of every holder of the owner: found by season.
  `
  CREATE INDEX player_season_claims_season ON {s}.player_season_claims (owner_id, season COLLATE "C");
  `,
  // Every file of a project together, all scopes (`fileProjectOf`), for its byte cap. Triggers keep it, so every
  // path that writes or removes a file row is counted without being told. The trigger is made before the rows are
  // counted: CREATE TRIGGER locks out writers until this commits, so no write lands between the count and the
  // trigger (another instance's, during a deploy).
  `
  CREATE TABLE {s}.project_file_bytes (
    project TEXT PRIMARY KEY,
    bytes BIGINT NOT NULL
  );
  CREATE FUNCTION {s}.file_project(owner TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN left(owner, 8) <> 'project:' THEN owner ELSE split_part(substr(owner, 9), ':', 1) END
  $$;
  CREATE FUNCTION {s}.count_project_file_bytes() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
      UPDATE {s}.project_file_bytes SET bytes = bytes - OLD.size WHERE project = {s}.file_project(OLD.owner_id);
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
      INSERT INTO {s}.project_file_bytes (project, bytes) VALUES ({s}.file_project(NEW.owner_id), NEW.size)
        ON CONFLICT (project) DO UPDATE SET bytes = {s}.project_file_bytes.bytes + EXCLUDED.bytes;
    END IF;
    RETURN NULL;
  END
  $$;
  CREATE TRIGGER player_files_bytes AFTER INSERT OR DELETE OR UPDATE OF size, owner_id ON {s}.player_files
    FOR EACH ROW EXECUTE FUNCTION {s}.count_project_file_bytes();
  INSERT INTO {s}.project_file_bytes (project, bytes)
    SELECT {s}.file_project(owner_id), SUM(size) FROM {s}.player_files GROUP BY 1;
  `,
  // Payments: each order of a player, found by id within the owner, by the player's index,
  // and by the store's transaction id, unique per owner and provider (what makes a payment grant once). And each
  // project scope's settings per payment provider, secrets sealed, found by owner or by the webhook id.
  `
  CREATE TABLE {s}.player_orders (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    product TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    state TEXT NOT NULL CHECK (state IN ('pending', 'granted', 'failed', 'refunded')),
    transaction_id TEXT,
    store_ref TEXT,
    sandbox BOOLEAN NOT NULL,
    paid_amount BIGINT,
    paid_currency TEXT,
    granted TEXT NOT NULL,
    owed TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, id)
  );
  CREATE INDEX player_orders_player ON {s}.player_orders (owner_id, player_id, created_at);
  CREATE UNIQUE INDEX player_orders_transaction ON {s}.player_orders (owner_id, provider, transaction_id) WHERE transaction_id IS NOT NULL;
  CREATE TABLE {s}.payment_settings (
    owner_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    enabled BOOLEAN NOT NULL,
    settings TEXT NOT NULL,
    secrets TEXT NOT NULL,
    webhook_id TEXT NOT NULL UNIQUE,
    updated_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (owner_id, provider)
  );
  `,
  // An order paid at the store whose grant was refused is kept as 'paid' until its grant lands or it is refunded.
  `
  ALTER TABLE {s}.player_orders DROP CONSTRAINT player_orders_state_check;
  ALTER TABLE {s}.player_orders ADD CONSTRAINT player_orders_state_check CHECK (state IN ('pending', 'paid', 'granted', 'failed', 'refunded'));
  `,
  // What a deleted account's orders leave: a keyed hash per store transaction they were paid with, so a receipt never
  // grants twice (`TransactionMarker`). No player id, nothing else.
  `
  CREATE TABLE {s}.payment_transaction_marks (
    owner_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    mark TEXT NOT NULL,
    PRIMARY KEY (owner_id, provider, mark)
  );
  `,
  // Cloud code: each project scope's function registry and its sealed signing keys.
  `
  CREATE TABLE {s}.function_settings (
    owner_id TEXT NOT NULL PRIMARY KEY,
    registry TEXT,
    signing_keys TEXT NOT NULL,
    revision BIGINT NOT NULL CHECK (revision > 0),
    updated_at TIMESTAMPTZ NOT NULL
  );
  `,
  // Which GitHub workflows may deploy a scope's functions with GitHub's OIDC token (src/functions/deploy.ts).
  `
  ALTER TABLE {s}.function_settings ADD COLUMN deploy_trust TEXT;
  `,
  // Scheduled functions (src/functions/schedules.ts): each scope's schedules, each schedule's next run and lease, and
  // its recent runs (no arguments, no results).
  `
  CREATE TABLE {s}.function_schedules (
    owner_id TEXT NOT NULL PRIMARY KEY,
    schedules TEXT NOT NULL,
    project_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    revision BIGINT NOT NULL CHECK (revision > 0),
    updated_at TIMESTAMPTZ NOT NULL
  );
  CREATE TABLE {s}.function_schedule_states (
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    next_run_at TIMESTAMPTZ,
    failures INTEGER NOT NULL DEFAULT 0,
    paused_at TIMESTAMPTZ,
    lease_until TIMESTAMPTZ,
    lease_token TEXT,
    PRIMARY KEY (owner_id, name)
  );
  CREATE INDEX idx_function_schedule_states_due ON {s}.function_schedule_states (next_run_at) WHERE next_run_at IS NOT NULL;
  CREATE TABLE {s}.function_schedule_runs (
    id BIGSERIAL PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL,
    trigger TEXT NOT NULL,
    outcome TEXT NOT NULL,
    function_error TEXT,
    duration_ms INTEGER NOT NULL
  );
  CREATE INDEX idx_function_schedule_runs ON {s}.function_schedule_runs (owner_id, name, id);
  `,
  // Events and rules (src/events/): each scope's rules, each rule's counts and pause, its recent deliveries (no player,
  // no event data), and the deliveries waiting (a player's, with the request's write id and the id's generation).
  `
  CREATE TABLE {s}.event_rules (
    owner_id TEXT NOT NULL PRIMARY KEY,
    rules TEXT NOT NULL,
    project_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    revision BIGINT NOT NULL CHECK (revision > 0),
    updated_at TIMESTAMPTZ NOT NULL
  );
  CREATE TABLE {s}.event_rule_states (
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    failures INTEGER NOT NULL DEFAULT 0,
    paused_at TIMESTAMPTZ,
    delivered BIGINT NOT NULL DEFAULT 0,
    failed BIGINT NOT NULL DEFAULT 0,
    dropped_cap BIGINT NOT NULL DEFAULT 0,
    dropped_full BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (owner_id, name)
  );
  CREATE TABLE {s}.event_rule_runs (
    id BIGSERIAL PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL,
    trigger TEXT NOT NULL,
    outcome TEXT NOT NULL,
    function_error TEXT,
    duration_ms INTEGER NOT NULL,
    attempt INTEGER NOT NULL
  );
  CREATE INDEX idx_event_rule_runs ON {s}.event_rule_runs (owner_id, name, id);
  CREATE TABLE {s}.event_deliveries (
    id TEXT NOT NULL PRIMARY KEY,
    owner_id TEXT NOT NULL,
    player_id TEXT,
    rule TEXT NOT NULL,
    event TEXT NOT NULL,
    generation TEXT NOT NULL,
    write_id TEXT,
    created_at TIMESTAMPTZ NOT NULL,
    due_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_until TIMESTAMPTZ,
    lease_token TEXT
  );
  CREATE INDEX idx_event_deliveries_due ON {s}.event_deliveries (due_at);
  CREATE INDEX idx_event_deliveries_owner ON {s}.event_deliveries (owner_id, player_id);
  `,
  // Analytics (src/events/analytics.ts): which of each scope's events go to the project's Telemetry. Settings only; the
  // events themselves are never kept here.
  `
  CREATE TABLE {s}.event_analytics (
    owner_id TEXT NOT NULL PRIMARY KEY,
    settings TEXT NOT NULL,
    revision BIGINT NOT NULL CHECK (revision > 0),
    updated_at TIMESTAMPTZ NOT NULL
  );
  `,
  // Each upload's own object (`object_id`; '' is the key files had before), and the objects waiting to be removed
  // from storage (`PendingObject`): an entry removed or given another object queues its old one in the same step,
  // by trigger, so no path drops an entry and leaves its bytes unknown. `due_at` NULL is due now; an upload's
  // reservation is due later, unless its entry claims it first (by `object_id`). The trigger is made before any
  // row has an object of its own, and CREATE TRIGGER locks out writers until this commits.
  `
  ALTER TABLE {s}.player_files ADD COLUMN object_id TEXT NOT NULL DEFAULT '';
  CREATE TABLE {s}.file_objects_pending (
    id BIGSERIAL PRIMARY KEY,
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    name TEXT NOT NULL,
    object_id TEXT NOT NULL,
    due_at TIMESTAMPTZ
  );
  CREATE INDEX idx_file_objects_pending_player ON {s}.file_objects_pending (owner_id, player_id);
  CREATE INDEX idx_file_objects_pending_due ON {s}.file_objects_pending (due_at);
  CREATE UNIQUE INDEX idx_file_objects_pending_object ON {s}.file_objects_pending (owner_id, player_id, object_id) WHERE object_id <> '';
  CREATE FUNCTION {s}.queue_removed_file_object() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    INSERT INTO {s}.file_objects_pending (owner_id, player_id, entity_id, name, object_id, due_at)
      VALUES (OLD.owner_id, OLD.player_id, OLD.entity_id, OLD.name, OLD.object_id, NULL)
      ON CONFLICT (owner_id, player_id, object_id) WHERE object_id <> '' DO UPDATE SET due_at = NULL;
    RETURN NULL;
  END
  $$;
  CREATE TRIGGER player_files_object_removed AFTER DELETE ON {s}.player_files
    FOR EACH ROW EXECUTE FUNCTION {s}.queue_removed_file_object();
  CREATE TRIGGER player_files_object_replaced AFTER UPDATE OF object_id ON {s}.player_files
    FOR EACH ROW WHEN (OLD.object_id IS DISTINCT FROM NEW.object_id) EXECUTE FUNCTION {s}.queue_removed_file_object();
  `,
  // Player bans (ports.ts BanStore): a keyed hash of (owner, player id) and when the ban ends (NULL: never). No
  // player id, no reason: a ban outlives the account it was set on. Rows of bans that ended may be pruned.
  `
  CREATE TABLE {s}.player_bans (
    owner_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    expires_at TIMESTAMPTZ,
    PRIMARY KEY (owner_id, subject)
  );
  `,
  // A store transaction grants once in all the scopes of a project (`transactionLedgerOf`): its orders in the other
  // scopes are found by the transaction, whatever the owner.
  `
  CREATE INDEX player_orders_any_owner_transaction ON {s}.player_orders (provider, transaction_id) WHERE transaction_id IS NOT NULL;
  `,
  // A running deletion renews its record (`PrivacyLog.renew`): it counts as running until DELETION_SPAN_MS after the
  // later of `at` and this, so a slow one is never taken for over while it still erases.
  `
  ALTER TABLE {s}.privacy_log ADD COLUMN renewed_at TIMESTAMPTZ;
  `,
  // A store still owed word that an order was delivered (`InventoryStore.setFulfillment`): the receipt, sealed, and
  // when to try again. Part of the order, so it goes with it.
  `
  ALTER TABLE {s}.player_orders ADD COLUMN fulfill_receipt TEXT;
  ALTER TABLE {s}.player_orders ADD COLUMN fulfill_due_at TIMESTAMPTZ;
  CREATE INDEX player_orders_fulfill_due ON {s}.player_orders (fulfill_due_at) WHERE fulfill_due_at IS NOT NULL;
  `,
  // A write's prelude in one round trip (`writePrelude`): its advisory locks,
  // its deletion fence and its registry check, in the order given. VOLATILE (the default): each statement inside takes a
  // fresh snapshot, so the fence's read after its lock sees a deletion committed while the lock was awaited
  // (test "a write waiting on the fence sees the deletion committed meanwhile"). SECURITY INVOKER, a fixed
  // search_path, tables schema-qualified, and no one but its owner may call it.
  `
  CREATE FUNCTION {s}.purr_write_prelude(kinds TEXT[], a TEXT[], b TEXT[], c TEXT[], d TEXT[]) RETURNS TEXT
  LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog AS $prelude$
  DECLARE
    i INTEGER;
    newest TEXT;
  BEGIN
    FOR i IN 1 .. coalesce(array_length(kinds, 1), 0) LOOP
      IF kinds[i] = 'x' THEN
        PERFORM pg_advisory_xact_lock(hashtextextended(a[i], 0));
      ELSIF kinds[i] = 's' THEN
        PERFORM pg_advisory_xact_lock_shared(hashtextextended(a[i], 0));
      ELSIF kinds[i] = 'f' THEN
        -- The fence (checkFence): its shared lock, then, in a statement of its own, the newest deletion record.
        PERFORM pg_advisory_xact_lock_shared(hashtextextended(a[i], 0));
        newest := NULL;
        SELECT id::text INTO newest FROM {s}.privacy_log
          WHERE owner_id = b[i] AND subject = c[i] AND action = 'account_deleted' ORDER BY id DESC LIMIT 1;
        IF coalesce(newest, '') <> d[i] THEN
          RETURN 'fenced';
        END IF;
      ELSIF kinds[i] = 'r' THEN
        -- The registry (the registry step of writePrelude): the entity's row, held shared until the write commits.
        PERFORM 1 FROM {s}.player_entities WHERE owner_id = b[i] AND player_id = c[i] AND entity_id = d[i] FOR SHARE;
        IF NOT FOUND THEN
          RETURN 'entity_gone';
        END IF;
      ELSE
        RAISE EXCEPTION 'purr_write_prelude: unknown step %', kinds[i];
      END IF;
    END LOOP;
    RETURN 'ok';
  END
  $prelude$;
  REVOKE ALL ON FUNCTION {s}.purr_write_prelude(TEXT[], TEXT[], TEXT[], TEXT[], TEXT[]) FROM PUBLIC;
  `,
  // Hosted cloud code (src/hosting/versions.ts): the versions a scope keeps, saved with its registry in one replacement.
  `
  ALTER TABLE {s}.function_settings ADD COLUMN hosted_versions TEXT;
  `,
  // Studios' secrets for their hosted code, sealed: in the scope's settings row.
  `
  ALTER TABLE {s}.function_settings ADD COLUMN secrets TEXT;
  `,
  // What hosted functions logged, per call: a player's data when the call was for one
  // (fenced, deleted and exported with them), kept a fixed time for everyone.
  `
  CREATE TABLE {s}.function_logs (
    owner_id   TEXT NOT NULL,
    player_id  TEXT NOT NULL,
    call_id    TEXT NOT NULL,
    function   TEXT NOT NULL,
    at         TIMESTAMPTZ NOT NULL,
    outcome    TEXT NOT NULL,
    lines      TEXT NOT NULL,
    generation TEXT,
    write_id   TEXT,
    PRIMARY KEY (owner_id, player_id, call_id)
  );
  CREATE INDEX idx_function_logs_subject ON {s}.function_logs (owner_id, player_id, at);
  CREATE INDEX idx_function_logs_at ON {s}.function_logs (at);
  `,
  // Hosting turned on by the admin key and who may deploy; the studio's log view
  // reads a scope's newest calls across players.
  `
  ALTER TABLE {s}.function_settings ADD COLUMN hosting TEXT;
  CREATE INDEX idx_function_logs_owner ON {s}.function_logs (owner_id, at);
  `,
  // The notices of the check after a hosted deploy still to be sent to the website (ports.ts HostingNoticeStore): one
  // per owner and broken version, due again with backoff until delivered or a day old. Names and versions only.
  `
  CREATE TABLE {s}.hosting_notices (
    owner_id       TEXT NOT NULL,
    broken_version TEXT NOT NULL,
    project_id     TEXT NOT NULL,
    scope          TEXT NOT NULL,
    kind           TEXT NOT NULL,
    rolled_back_to TEXT,
    reason         TEXT NOT NULL,
    at             TIMESTAMPTZ NOT NULL,
    attempts       INTEGER NOT NULL DEFAULT 0,
    due_at         TIMESTAMPTZ NOT NULL,
    lease_token    TEXT,
    PRIMARY KEY (owner_id, broken_version)
  );
  CREATE INDEX idx_hosting_notices_due ON {s}.hosting_notices (due_at);
  `,
  // The live check's marks (ports.ts HostingLiveAlertStore): one per scope, the live version found broken outside the
  // 10 minutes after its deploy and since when; the owner is told once per mark. Names and versions only.
  `
  CREATE TABLE {s}.hosting_live_alerts (
    owner_id TEXT NOT NULL PRIMARY KEY,
    version  TEXT NOT NULL,
    since    TIMESTAMPTZ NOT NULL
  );
  `,
  // An upload's reservation an account's deletion cancelled (ports.ts PlayerFileIndex.pendingObjects): kept, never
  // claimable, until the reservation would have run out, when no upload can still complete; then its bytes are removed
  // once more and the row goes.
  `
  ALTER TABLE {s}.file_objects_pending ADD COLUMN held_until TIMESTAMPTZ;
  `,
  // Each project's file downloads per UTC month (ports.ts FileDownloadStore): bytes only, under the project's own owner
  // id (`project:<id>`), so a purged project's go with its other rows. A new table and nothing else: the version before
  // it never reads it, so it keeps working beside one that does (blue-green).
  `
  CREATE TABLE {s}.file_download_bytes (
    owner_id TEXT NOT NULL,
    month    TEXT NOT NULL,
    bytes    BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (owner_id, month)
  );
  `,
  // Every value of a project together, per owner id (scope), for its data cap and its count of scopes with data
  // (ports.ts ProjectDataLimits). A row counts its key and value as UTF-8 bytes.
  // Triggers keep it, so every path that writes or removes a value is counted without being told. Kept in 16 shards
  // per owner by the player id (sha256, the same on every server version), so a project's writes for different
  // players do not all queue on one counter row; a check sums them. The trigger is made before the rows are counted,
  // as for the files' total: CREATE TRIGGER locks out writers until this commits. Addressed by owner id, so a purge
  // erases it with the rest.
  `
  CREATE TABLE {s}.project_data_bytes (
    project TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    shard SMALLINT NOT NULL,
    bytes BIGINT NOT NULL,
    PRIMARY KEY (project, owner_id, shard)
  );
  CREATE FUNCTION {s}.data_shard(player TEXT) RETURNS SMALLINT LANGUAGE sql IMMUTABLE AS $$
    SELECT (get_byte(sha256(convert_to(player, 'UTF8')), 0) & 15)::smallint
  $$;
  CREATE FUNCTION {s}.count_project_data_bytes() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE
    delta BIGINT;
  BEGIN
    IF TG_OP = 'UPDATE' AND OLD.owner_id = NEW.owner_id AND OLD.player_id = NEW.player_id THEN
      delta := octet_length(NEW.key) + octet_length(NEW.value) - octet_length(OLD.key) - octet_length(OLD.value);
      IF delta <> 0 THEN
        UPDATE {s}.project_data_bytes SET bytes = bytes + delta
          WHERE project = {s}.file_project(NEW.owner_id) AND owner_id = NEW.owner_id AND shard = {s}.data_shard(NEW.player_id);
      END IF;
      RETURN NULL;
    END IF;
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
      UPDATE {s}.project_data_bytes SET bytes = bytes - octet_length(OLD.key) - octet_length(OLD.value)
        WHERE project = {s}.file_project(OLD.owner_id) AND owner_id = OLD.owner_id AND shard = {s}.data_shard(OLD.player_id);
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
      INSERT INTO {s}.project_data_bytes (project, owner_id, shard, bytes)
        VALUES ({s}.file_project(NEW.owner_id), NEW.owner_id, {s}.data_shard(NEW.player_id), octet_length(NEW.key) + octet_length(NEW.value))
        ON CONFLICT (project, owner_id, shard) DO UPDATE SET bytes = {s}.project_data_bytes.bytes + EXCLUDED.bytes;
    END IF;
    RETURN NULL;
  END
  $$;
  CREATE TRIGGER player_data_bytes AFTER INSERT OR DELETE OR UPDATE OF key, value, owner_id, player_id ON {s}.player_data
    FOR EACH ROW EXECUTE FUNCTION {s}.count_project_data_bytes();
  INSERT INTO {s}.project_data_bytes (project, owner_id, shard, bytes)
    SELECT {s}.file_project(owner_id), owner_id, {s}.data_shard(player_id), SUM(octet_length(key) + octet_length(value))
    FROM {s}.player_data GROUP BY 1, 2, 3;
  `,
  // A project's import ledgers count toward the project, and a publisher's scopes toward one publisher
  // (`dataProjectOf`): each counted as a project of its own before. The table is
  // locked against writers first, so no write is counted under the old rule after the rows are moved to the new one.
  `
  LOCK TABLE {s}.player_data IN SHARE ROW EXCLUSIVE MODE;
  CREATE FUNCTION {s}.data_project(owner TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
      WHEN left(owner, 8) IN ('project:', 'imports:') THEN split_part(substr(owner, 9), ':', 1)
      WHEN left(owner, 10) = 'publisher:' AND position(':' IN substr(owner, 11)) > 0
        THEN 'publisher:' || split_part(substr(owner, 11), ':', 1)
      ELSE owner
    END
  $$;
  CREATE OR REPLACE FUNCTION {s}.count_project_data_bytes() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE
    delta BIGINT;
  BEGIN
    IF TG_OP = 'UPDATE' AND OLD.owner_id = NEW.owner_id AND OLD.player_id = NEW.player_id THEN
      delta := octet_length(NEW.key) + octet_length(NEW.value) - octet_length(OLD.key) - octet_length(OLD.value);
      IF delta <> 0 THEN
        UPDATE {s}.project_data_bytes SET bytes = bytes + delta
          WHERE project = {s}.data_project(NEW.owner_id) AND owner_id = NEW.owner_id AND shard = {s}.data_shard(NEW.player_id);
      END IF;
      RETURN NULL;
    END IF;
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
      UPDATE {s}.project_data_bytes SET bytes = bytes - octet_length(OLD.key) - octet_length(OLD.value)
        WHERE project = {s}.data_project(OLD.owner_id) AND owner_id = OLD.owner_id AND shard = {s}.data_shard(OLD.player_id);
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
      INSERT INTO {s}.project_data_bytes (project, owner_id, shard, bytes)
        VALUES ({s}.data_project(NEW.owner_id), NEW.owner_id, {s}.data_shard(NEW.player_id), octet_length(NEW.key) + octet_length(NEW.value))
        ON CONFLICT (project, owner_id, shard) DO UPDATE SET bytes = {s}.project_data_bytes.bytes + EXCLUDED.bytes;
    END IF;
    RETURN NULL;
  END
  $$;
  UPDATE {s}.project_data_bytes SET project = {s}.data_project(owner_id) WHERE project <> {s}.data_project(owner_id);
  `,
  // A counter row that reaches 0 bytes is removed: an emptied scope's rows stayed
  // for ever, and every write's check read all of them (1,000,000 of them made one project's writes 335-485 ms). Its
  // shard has no value row left, so nothing updates it by its delta again; a later insert makes it anew.
  `
  LOCK TABLE {s}.player_data IN SHARE ROW EXCLUSIVE MODE;
  CREATE OR REPLACE FUNCTION {s}.count_project_data_bytes() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE
    delta BIGINT;
  BEGIN
    IF TG_OP = 'UPDATE' AND OLD.owner_id = NEW.owner_id AND OLD.player_id = NEW.player_id THEN
      delta := octet_length(NEW.key) + octet_length(NEW.value) - octet_length(OLD.key) - octet_length(OLD.value);
      IF delta <> 0 THEN
        UPDATE {s}.project_data_bytes SET bytes = bytes + delta
          WHERE project = {s}.data_project(NEW.owner_id) AND owner_id = NEW.owner_id AND shard = {s}.data_shard(NEW.player_id);
      END IF;
      RETURN NULL;
    END IF;
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
      UPDATE {s}.project_data_bytes SET bytes = bytes - octet_length(OLD.key) - octet_length(OLD.value)
        WHERE project = {s}.data_project(OLD.owner_id) AND owner_id = OLD.owner_id AND shard = {s}.data_shard(OLD.player_id);
      DELETE FROM {s}.project_data_bytes
        WHERE project = {s}.data_project(OLD.owner_id) AND owner_id = OLD.owner_id AND shard = {s}.data_shard(OLD.player_id) AND bytes = 0;
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
      INSERT INTO {s}.project_data_bytes (project, owner_id, shard, bytes)
        VALUES ({s}.data_project(NEW.owner_id), NEW.owner_id, {s}.data_shard(NEW.player_id), octet_length(NEW.key) + octet_length(NEW.value))
        ON CONFLICT (project, owner_id, shard) DO UPDATE SET bytes = {s}.project_data_bytes.bytes + EXCLUDED.bytes;
    END IF;
    RETURN NULL;
  END
  $$;
  DELETE FROM {s}.project_data_bytes WHERE bytes = 0;
  `,
  // A hosted deploy asked of the platform and not saved yet: its
  // function may exist with no hosted version naming it, so the sweep keeps it and a purged project's teardown deletes it.
  `
  ALTER TABLE {s}.function_settings ADD COLUMN hosted_pending_at TIMESTAMPTZ;
  `,
  // Unique names (ports.ts EntityNaming): one row per name held in a pool of an owner, by one of a player's entities.
  // A claimer holds the name's advisory lock (`nameLock`) while it decides; the primary key is the last word.
  `
  CREATE TABLE {s}.name_claims (
    owner_id TEXT NOT NULL,
    pool TEXT NOT NULL,
    name_key TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    claimed_at TIMESTAMPTZ NOT NULL,
    reserved_until TIMESTAMPTZ,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, pool, name_key)
  );
  CREATE INDEX name_claims_holder ON {s}.name_claims (owner_id, player_id, entity_id);
  `,
  // Rename cooldowns (ports.ts EntityNaming.playerRename): when an entity was last renamed by its player (or by a
  // server that charged them); null: never.
  `
  ALTER TABLE {s}.player_entities ADD COLUMN renamed_at TIMESTAMPTZ;
  `,
  // What a checkout asked its store to charge for and why a paid order waits (ports.ts OrderRecord), and an owner's
  // orders listed newest first, the paid ones waiting for their grant apart (`InventoryStore.ordersOf`).
  `
  ALTER TABLE {s}.player_orders ADD COLUMN asked TEXT;
  ALTER TABLE {s}.player_orders ADD COLUMN problem TEXT;
  CREATE INDEX player_orders_owner ON {s}.player_orders (owner_id, created_at, id COLLATE "C");
  CREATE INDEX player_orders_paid ON {s}.player_orders (owner_id, created_at, id COLLATE "C") WHERE state = 'paid';
  `,
];

/** How long a migration waits for a table's lock before it gives up and fails the start. */
const MIGRATION_LOCK_TIMEOUT_MS = 30_000;

/**
 * Creates the schema and applies missing migrations. Safe to run from several instances at once. `migrations`
 * (tests only) stops after that many, to build a schema as an older version left it.
 */
export async function migratePostgres(pool: Pool, schema: string, options: { migrations?: number } = {}): Promise<void> {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  await transaction(pool, async (client) => {
    // A migration may rewrite a large table: the pool's statement timeout (10 s) is for requests, not for this.
    await client.query("SET LOCAL statement_timeout = 0");
    // One migrator at a time; the lock is released with the transaction. Another instance's migration may take
    // as long as it takes, so this wait is not bounded by the lock timeout below.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`purr-backend-migrate:${schema}`]);
    // A table lock is bounded instead: a migration stuck behind a long transaction fails the start rather than
    // holding its queued ACCESS EXCLUSIVE lock in front of every request to that table.
    await client.query(`SET LOCAL lock_timeout = ${MIGRATION_LOCK_TIMEOUT_MS}`);
    // Postgres checks CREATE on the database before IF NOT EXISTS, so a role of its own (hosted databases)
    // that was given a schema made for it would be refused here: create only when it is missing.
    const exists = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
    if (exists.rowCount === 0) {
      try {
        await client.query(`CREATE SCHEMA ${schema}`);
      } catch (error) {
        if ((error as { code?: string }).code !== "42501") throw error;
        throw new Error(`The database role may not create schema ${schema}: CREATE SCHEMA ${schema} AUTHORIZATION <role>;`);
      }
    }
    await client.query(`CREATE TABLE IF NOT EXISTS ${schema}.schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const applied = await client.query(`SELECT COALESCE(MAX(version), 0)::int AS version FROM ${schema}.schema_migrations`);
    const last = Math.min(options.migrations ?? MIGRATIONS.length, MIGRATIONS.length);
    for (let i = applied.rows[0].version as number; i < last; i++) {
      await client.query(MIGRATIONS[i].replaceAll("{s}", schema));
      await client.query(`INSERT INTO ${schema}.schema_migrations (version) VALUES ($1)`, [i + 1]);
    }
  });
}

/**
 * Serializes the writers of one player for the rest of the transaction. A
 * limit ("at most N keys") is a count followed by an insert; without this,
 * two inserts of different new keys both pass the count.
 */
/** The advisory lock between a player's writes (shared) and the recording of that player's deletion (exclusive). */
const fenceLock = (ownerId: string, subject: string) => `deletion-fence\n${ownerId}\n${subject}`;

/**
 * The deletion fence of a write (`WriteFence.subject`), inside the write's own transaction: throws `FencedError`
 * when the subject's newest deletion record is not the one the write was decided under. The shared lock makes a
 * deletion being recorded wait for this write to commit (then its sweep removes it), or this write wait for the
 * record (then it sees it, and writes nothing): never a write that lands past a deletion unseen.
 */
export async function checkFence(client: PoolClient, schema: string, ownerId: string, fence: WriteFence): Promise<void> {
  await writePrelude(client, schema, [{ fence, ownerId }]);
}

/**
 * The ownership check of an account deletion's erasing step (`DeletionFence`), inside the step's own transaction and
 * after the player locks the step takes (the order every writer takes them in): throws `DeletionFencedError` unless the
 * deletion's record is still the subject's newest `account_deleted` record and has no finish. The shared side of the
 * player's fence lock is held to the end of the step: a newer deletion (`beginDeletion`) or the finish of a lapsed one
 * (`finish`, exclusive) waits for the step to commit, or the step waits for it and then removes nothing. Without a fence
 * it checks nothing (a deletion whose log is not in this database).
 */
export async function checkDeletion(client: PoolClient, schema: string, deletion: DeletionFence | undefined): Promise<void> {
  if (deletion === undefined) return;
  if (!/^\d{1,18}$/.test(deletion.deletionId)) throw new DeletionFencedError();
  const { ownerId } = deletion;
  const leaseMs = deletion.leaseMs;
  if (leaseMs !== undefined && (!Number.isSafeInteger(leaseMs) || leaseMs < 1)) throw new DeletionFencedError();
  await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [fenceLock(ownerId, deletion.subject)]);
  // The lease by the database's clock now, after the locks: `clock_timestamp()`, never `now()` (the transaction's start,
  // before any wait). Without a lease, only the record's standing.
  const held = await client.query(
    `SELECT 1 FROM ${schema}.privacy_log WHERE owner_id = $1 AND subject = $2 AND action = 'account_deleted' AND id = $3::bigint
       AND finished_at IS NULL
       AND ($4::bigint IS NULL OR GREATEST(at, COALESCE(renewed_at, at)) >= clock_timestamp() - make_interval(secs => $4::bigint / 1000.0))
       AND id = (SELECT max(id) FROM ${schema}.privacy_log WHERE owner_id = $1 AND subject = $2 AND action = 'account_deleted')`,
    [ownerId, deletion.subject, deletion.deletionId, leaseMs ?? null]
  );
  if ((held.rowCount ?? 0) === 0) throw new DeletionFencedError();
}

/** The key of a player's lock of one kind: writers of one player and kind run one at a time. */
const playerLockKey = (kind: string, ownerId: string, playerId: string) => `${kind}\n${ownerId}\n${playerId}`;

function lockPlayer(client: PoolClient, kind: string, ownerId: string, playerId: string): Promise<unknown> {
  return client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [playerLockKey(kind, ownerId, playerId)]);
}

/** One step of a write's prelude (`writePrelude`), run in the order given. */
export type PreludeStep =
  /** An advisory lock held to the end of the transaction, exclusive unless `shared`. */
  | { lock: string; shared?: boolean }
  /** The deletion fence (`checkFence`): nothing when the write carries no fence. */
  | { fence: WriteFence; ownerId: string }
  /**
   * The registry check of a write to an entity: nothing unless the write asks for it (`WriteFence.registered`), else
   * `EntityGoneError` when the entity has no row in the registry. The row is locked shared until the write commits: a
   * deletion of the entity waits for this write (and then removes what it wrote), or this write waits for the deletion
   * and finds no row. Never a write that lands behind a deleted entity.
   */
  | { registry: WriteFence; ownerId: string; playerId: string; entityId: string };

/** A player's lock of one kind as a prelude step (`lockPlayer`). */
const playerStep = (kind: string, ownerId: string, playerId: string): PreludeStep => ({ lock: playerLockKey(kind, ownerId, playerId) });

/**
 * A write's locks, deletion fence and registry check in one round trip (`purr_write_prelude`),
 * in exactly the order given, which must be the order every other writer takes them in. Inside the
 * write's transaction, as the statements it replaces were. Throws what they threw: `FencedError` when the newest
 * deletion record is not the write's generation, `EntityGoneError` when the entity has no registry row.
 */
export async function writePrelude(client: PoolClient, schema: string, steps: PreludeStep[]): Promise<void> {
  const kinds: string[] = [];
  const a: string[] = [];
  const b: string[] = [];
  const c: string[] = [];
  const d: string[] = [];
  for (const step of steps) {
    if ("lock" in step) {
      kinds.push(step.shared ? "s" : "x");
      a.push(step.lock);
      b.push("");
      c.push("");
      d.push("");
    } else if ("fence" in step) {
      const { fence, ownerId } = step;
      if (fence.subject === undefined || fence.generation === undefined) continue;
      kinds.push("f");
      a.push(fenceLock(ownerId, fence.subject));
      b.push(ownerId);
      c.push(fence.subject);
      d.push(fence.generation);
    } else {
      if (!step.registry.registered) continue;
      kinds.push("r");
      a.push("");
      b.push(step.ownerId);
      c.push(step.playerId);
      d.push(step.entityId);
    }
  }
  if (kinds.length === 0) return;
  const result = await client.query(`SELECT ${schema}.purr_write_prelude($1, $2, $3, $4, $5) AS outcome`, [kinds, a, b, c, d]);
  const outcome = result.rows[0]?.outcome as string | undefined;
  if (outcome === "ok") return;
  if (outcome === "fenced") throw new FencedError();
  if (outcome === "entity_gone") throw new EntityGoneError();
  throw new Error(`purr_write_prelude answered ${JSON.stringify(outcome)}`);
}

type EntityRow = { player_id: string; entity_id: string; type: string; name: string; created_at: Date; renamed_at: Date | null };
const toEntityRecord = (row: EntityRow): EntityRecord => ({
  entityId: row.entity_id,
  type: row.type,
  name: row.name,
  createdAt: iso(row.created_at),
  ...(row.renamed_at !== null ? { renamedAt: iso(row.renamed_at) } : {}),
});

/** The key of a name's lock: claimers of one name in one pool decide one at a time. */
const nameLock = (ownerId: string, pool: string, key: string) => `name\n${ownerId}\n${pool}\n${key}`;

/** Throws `NameTakenError` when another holder's live claim is on the name (`EntityNaming`); takes the name's lock. */
async function checkName(client: PoolClient, schema: string, ownerId: string, playerId: string, entityId: string, naming: EntityNaming | undefined) {
  if (!naming || naming.pool === null) return;
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [nameLock(ownerId, naming.pool, naming.key)]);
  const found = await client.query(
    `SELECT c.player_id, c.entity_id, c.reserved_until, (e.entity_id IS NOT NULL) AS registered
     FROM ${schema}.name_claims c
     LEFT JOIN ${schema}.player_entities e ON e.owner_id = c.owner_id AND e.player_id = c.player_id AND e.entity_id = c.entity_id
     WHERE c.owner_id = $1 AND c.pool = $2 AND c.name_key = $3`,
    [ownerId, naming.pool, naming.key]
  );
  const claim = found.rows[0] as { player_id: string; entity_id: string; reserved_until: Date | null; registered: boolean } | undefined;
  if (!claim) return;
  const stored = { playerId: claim.player_id, entityId: claim.entity_id, reservedUntil: claim.reserved_until === null ? null : iso(claim.reserved_until) };
  if (claimVerdict(stored, { playerId, entityId }, naming.at, claim.registered) === "taken") throw new NameTakenError();
}

/** The entity takes the name (checked by `checkName`, under its lock); every other name it held is released or reserved. */
async function takeName(
  client: PoolClient,
  schema: string,
  ownerId: string,
  playerId: string,
  entityId: string,
  naming: EntityNaming | undefined,
  fence: WriteFence
) {
  if (!naming) return;
  const table = `${schema}.name_claims`;
  if (naming.pool !== null) await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND pool = $2 AND name_key = $3`, [ownerId, naming.pool, naming.key]);
  const until = reservedUntilOf(naming.at, naming.releaseAfterMs);
  if (until === null) {
    await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND reserved_until IS NULL`, [ownerId, playerId, entityId]);
  } else {
    // One reservation per entity at most: renaming again and again never squats a trail of old names.
    await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND reserved_until IS NOT NULL`, [ownerId, playerId, entityId]);
    await client.query(`UPDATE ${table} SET reserved_until = $4 WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND reserved_until IS NULL`, [
      ownerId,
      playerId,
      entityId,
      until,
    ]);
  }
  if (naming.pool !== null) {
    await client.query(
      `INSERT INTO ${table} (owner_id, pool, name_key, player_id, entity_id, claimed_at, generation, write_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [ownerId, naming.pool, naming.key, playerId, entityId, naming.at, fence.generation ?? "", fence.writeId ?? ""]
    );
  }
}

/**
 * A rename inside the caller's transaction, its name taken in the same step (`EntityNaming`); false when there is no
 * such entity (of the fence's generation). The entity store's rename and an inventory's paid rename both run it.
 */
async function renameEntity(
  client: PoolClient,
  schema: string,
  ownerId: string,
  playerId: string,
  entityId: string,
  name: string,
  fence: WriteFence,
  naming: EntityNaming | undefined
): Promise<boolean> {
  const table = `${schema}.player_entities`;
  // The row locked first: a delete of the entity waits, or has removed it already.
  const row = await client.query(
    `SELECT generation, renamed_at FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 FOR UPDATE`,
    [ownerId, playerId, entityId]
  );
  const found = row.rows[0] as { generation: string; renamed_at: Date | null } | undefined;
  // A fenced rename changes only a row of its own generation: another generation's is absent to it (`WriteFence`).
  if (!found || (fence.generation !== undefined && found.generation !== fence.generation)) return false;
  // The player's own rename waits out the cooldown, decided under the row's lock.
  const own = naming?.playerRename;
  const until = own ? cooldownUntil(found.renamed_at === null ? null : iso(found.renamed_at), naming.at, own.cooldownMs) : null;
  if (until !== null) throw new RenameCooldownError(until);
  await checkName(client, schema, ownerId, playerId, entityId, naming);
  await takeName(client, schema, ownerId, playerId, entityId, naming, fence);
  // The row becomes the renaming write's (its write id; none: it keeps the one it had).
  await client.query(
    `UPDATE ${table} SET name = $1, write_id = COALESCE($2, write_id), renamed_at = COALESCE($3::timestamptz, renamed_at)
     WHERE owner_id = $4 AND player_id = $5 AND entity_id = $6`,
    [name, fence.writeId ?? null, own ? naming.at : null, ownerId, playerId, entityId]
  );
  return true;
}

/**
 * The registry of entities in PostgreSQL. A create takes the player's entities lock, so its counts and its insert
 * are one decision. A delete is one statement: it waits for the writes that hold the row shared (`writePrelude`'s registry step).
 */
export function createPostgresEntityStore(pool: Pool, schema: string): EntityStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.player_entities`;
  const claims = `${schema}.name_claims`;
  const columns = "player_id, entity_id, type, name, created_at, renamed_at";
  return {
    async get(ownerId, playerId, entityId) {
      const result = await pool.query(`SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3`, [
        ownerId,
        playerId,
        entityId,
      ]);
      return result.rows[0] ? toEntityRecord(result.rows[0]) : null;
    },
    async list(ownerId, playerId, type) {
      const result =
        type === undefined
          ? await pool.query(`SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND player_id = $2 ORDER BY created_at, entity_id COLLATE "C"`, [
              ownerId,
              playerId,
            ])
          : await pool.query(
              `SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND type = $3 ORDER BY created_at, entity_id COLLATE "C"`,
              [ownerId, playerId, type]
            );
      return (result.rows as EntityRow[]).map(toEntityRecord);
    },
    async find(ownerId, entityId) {
      const result = await pool.query(`SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND entity_id = $2`, [ownerId, entityId]);
      const row = result.rows[0] as EntityRow | undefined;
      return row ? { ...toEntityRecord(row), playerId: row.player_id } : null;
    },
    async create(ownerId, playerId, entity, options): Promise<EntityCreateResult> {
      return transaction(pool, async (client): Promise<EntityCreateResult> => {
        // The counts and the insert are one decision: two creates at once must not both pass a limit.
        await writePrelude(client, schema, [playerStep("entities", ownerId, playerId), { fence: options, ownerId }]);
        // A fenced create counts only its own generation's entities (`WriteFence`).
        const held =
          options.generation === undefined
            ? await client.query(
                `SELECT COUNT(*)::int AS total, (COUNT(*) FILTER (WHERE type = $3))::int AS of_type FROM ${table} WHERE owner_id = $1 AND player_id = $2`,
                [ownerId, playerId, entity.type]
              )
            : await client.query(
                `SELECT COUNT(*)::int AS total, (COUNT(*) FILTER (WHERE type = $3))::int AS of_type FROM ${table}
                 WHERE owner_id = $1 AND player_id = $2 AND generation = $4`,
                [ownerId, playerId, entity.type, options.generation]
              );
        if ((held.rows[0].of_type as number) >= options.maxOfType) return { ok: false, reason: "type_limit" };
        if ((held.rows[0].total as number) >= options.maxTotal) return { ok: false, reason: "total_limit" };
        await checkName(client, schema, ownerId, playerId, entity.entityId, options.naming);
        await client.query(
          `INSERT INTO ${table} (owner_id, player_id, entity_id, type, name, created_at, generation, write_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [ownerId, playerId, entity.entityId, entity.type, entity.name, entity.createdAt, options.generation ?? "", options.writeId ?? ""]
        );
        await takeName(client, schema, ownerId, playerId, entity.entityId, options.naming, options);
        return { ok: true, entity: { entityId: entity.entityId, type: entity.type, name: entity.name, createdAt: entity.createdAt } };
      });
    },
    async rename(ownerId, playerId, entityId, name, fence = {}, naming) {
      return transaction(pool, async (client) => {
        await checkFence(client, schema, ownerId, fence);
        return renameEntity(client, schema, ownerId, playerId, entityId, name, fence, naming);
      });
    },
    async delete(ownerId, playerId, entityId, ifWriteId) {
      // The row and its names in one statement: no name outlives its entity.
      const result = await pool.query(
        `WITH gone AS (
           DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND ($4::text IS NULL OR write_id = $4::text) RETURNING entity_id
         ), names AS (
           DELETE FROM ${claims} WHERE owner_id = $1 AND player_id = $2 AND entity_id IN (SELECT entity_id FROM gone)
         )
         SELECT count(*)::int AS n FROM gone`,
        [ownerId, playerId, entityId, ifWriteId ?? null]
      );
      return (result.rows[0].n as number) > 0;
    },
    async deleteAll(ownerId, playerId, deletion) {
      await transaction(pool, async (client) => {
        if (deletion !== undefined) {
          await lockPlayer(client, "entities", ownerId, playerId);
          await checkDeletion(client, schema, deletion);
        }
        await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
        await client.query(`DELETE FROM ${claims} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
      });
    },
    async names(ownerId, playerId) {
      const result = await pool.query(
        `SELECT pool, name_key, entity_id, claimed_at, reserved_until FROM ${claims} WHERE owner_id = $1 AND player_id = $2
         ORDER BY claimed_at, pool COLLATE "C", name_key COLLATE "C"`,
        [ownerId, playerId]
      );
      type Row = { pool: string; name_key: string; entity_id: string; claimed_at: Date; reserved_until: Date | null };
      return (result.rows as Row[]).map(
        (row): NameClaim => ({
          pool: row.pool,
          key: row.name_key,
          entityId: row.entity_id,
          claimedAt: iso(row.claimed_at),
          reservedUntil: row.reserved_until === null ? null : iso(row.reserved_until),
        })
      );
    },
    async nameHolder(ownerId, namePool, key, at) {
      const result = await pool.query(
        `SELECT c.player_id, c.entity_id, c.reserved_until, (e.entity_id IS NOT NULL) AS registered
         FROM ${claims} c
         LEFT JOIN ${table} e ON e.owner_id = c.owner_id AND e.player_id = c.player_id AND e.entity_id = c.entity_id
         WHERE c.owner_id = $1 AND c.pool = $2 AND c.name_key = $3`,
        [ownerId, namePool, key]
      );
      const row = result.rows[0] as { player_id: string; entity_id: string; reserved_until: Date | null; registered: boolean } | undefined;
      if (!row) return null;
      const reservedUntil = row.reserved_until === null ? null : iso(row.reserved_until);
      const holds = reservedUntil !== null ? Date.parse(reservedUntil) > Date.parse(at) : row.registered;
      return holds ? { playerId: row.player_id, entityId: row.entity_id, reservedUntil } : null;
    },
    async releaseReservation(ownerId, playerId, namePool, key) {
      const result = await pool.query(
        `DELETE FROM ${claims} WHERE owner_id = $1 AND player_id = $2 AND pool = $3 AND name_key = $4 AND reserved_until IS NOT NULL`,
        [ownerId, playerId, namePool, key]
      );
      return (result.rowCount ?? 0) > 0;
    },
  };
}

const iso =(value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();

type DataRow = { key: string; value: string; version: number; updated_at: Date; visibility: string };
const toDataEntry = (row: DataRow): DataEntry => ({
  key: row.key,
  value: row.value,
  version: row.version,
  updatedAt: iso(row.updated_at),
  visibility: visibilityOf(row.visibility),
});

export function createPostgresPlayerDataStore(pool: Pool, schema: string, now: () => Date = () => new Date()): PlayerDataStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.player_data`;
  const columns = "key, value, version, updated_at, visibility";
  /** How many keys count toward the limit: a fenced write counts only its own generation's (`WriteFence`). */
  async function countKeys(client: PoolClient, ownerId: string, playerId: string, entityId: string, generation: string | undefined): Promise<number> {
    const result =
      generation === undefined
        ? await client.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3`, [
            ownerId,
            playerId,
            entityId,
          ])
        : await client.query(
            `SELECT COUNT(*)::int AS n FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND generation = $4`,
            [ownerId, playerId, entityId, generation]
          );
    return result.rows[0].n as number;
  }
  /**
   * The project's total after a write that grows it by `growth` (`ProjectDataLimits`), read in the write's
   * transaction. The shards are read without a lock: writes of the same moment may pass the byte bound together by
   * what they write (ports.ts `PlayerDataStore.set`). A write that would add a scope takes the project's scope lock,
   * held to its commit, and reads again: two first writes to new scopes never both see the same count. Only those writes queue on it; the lock is taken after the player's, and nothing that holds it waits for a
   * player's lock, so it adds no deadlock.
   */
  async function checkProject(client: PoolClient, limits: ProjectDataLimits | undefined, ownerId: string, growth: number): Promise<{ projectBytes?: number }> {
    if (limits === undefined || growth <= 0) return {};
    const project = dataProjectOf(ownerId);
    const read = async () => {
      const result = await client.query(
        `SELECT owner_id, SUM(bytes)::bigint AS bytes FROM ${schema}.project_data_bytes WHERE project = $1 GROUP BY owner_id HAVING SUM(bytes) > 0`,
        [project]
      );
      return (result.rows as { owner_id: string; bytes: string }[]).map((row) => ({ ownerId: row.owner_id, bytes: Number(row.bytes) }));
    };
    let usage = await read();
    const scope = dataScopeOf(ownerId);
    if (!usage.some((u) => dataScopeOf(u.ownerId) === scope)) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`project-data-scopes\n${project}`]);
      usage = await read();
    }
    return { projectBytes: checkProjectData(usage, ownerId, growth, limits) };
  }

  return {
    async get(ownerId, playerId, key, entityId = PLAYER_ENTITY) {
      const result = await pool.query(
        `SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND key = $4`,
        [ownerId, playerId, entityId, key]
      );
      return result.rows[0] ? toDataEntry(result.rows[0]) : null;
    },

    async list(ownerId, playerId, entityId = PLAYER_ENTITY) {
      const result = await pool.query(
        `SELECT ${columns} FROM ${table}
         WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 ORDER BY key COLLATE "C"`,
        [ownerId, playerId, entityId]
      );
      return result.rows.map(toDataEntry);
    },

    async set(ownerId, playerId, key, value, options, entityId = PLAYER_ENTITY): Promise<DataWriteResult> {
      return transaction(pool, async (client): Promise<DataWriteResult> => {
        await writePrelude(client, schema, [
          playerStep("data", ownerId, playerId),
          { fence: options, ownerId },
          { registry: options, ownerId, playerId, entityId },
        ]);
        const current = await client.query(
          `SELECT version, visibility, generation, octet_length(key) + octet_length(value) AS size
           FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND key = $4`,
          [ownerId, playerId, entityId, key]
        );
        // Another generation's row is no row to build on (`WriteFence`).
        const found = current.rows[0] as { version: number; visibility: string; generation: string; size: number } | undefined;
        const row = found && (options.generation === undefined || found.generation === options.generation) ? found : undefined;
        const stored: number = row?.version ?? 0;
        if (options.ifVersion !== undefined && options.ifVersion !== stored) {
          return { ok: false, reason: "version_conflict", version: stored };
        }
        if (stored === 0 && (await countKeys(client, ownerId, playerId, entityId, options.generation)) >= options.maxKeys) {
          return { ok: false, reason: "key_limit" };
        }
        // The upsert replaces the stored row whichever generation wrote it.
        const project = await checkProject(client, options.project, ownerId, dataRowBytes(key, value) - Number(found?.size ?? 0));
        const visibility = options.visibility ?? visibilityOf(row?.visibility);
        const entry: DataEntry = { key, value, version: stored + 1, updatedAt: now().toISOString(), visibility };
        await client.query(
          `INSERT INTO ${table} (owner_id, player_id, entity_id, key, value, version, updated_at, visibility, generation, write_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, ''), COALESCE($10, ''))
           ON CONFLICT (owner_id, player_id, entity_id, key) DO UPDATE
             SET value = EXCLUDED.value, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at, visibility = EXCLUDED.visibility,
               generation = COALESCE($9, ${table}.generation), write_id = COALESCE($10, ${table}.write_id)`,
          [ownerId, playerId, entityId, key, value, entry.version, entry.updatedAt, visibility, options.generation ?? null, options.writeId ?? null]
        );
        return { ok: true, entry, ...project };
      });
    },

    async apply(ownerId, playerId, operations, options, entityId = PLAYER_ENTITY): Promise<DataApplyResult> {
      if (new Set(operations.map((o) => o.key)).size !== operations.length) throw new Error("apply needs distinct keys");
      // A fixed number of round trips however many operations: one read, one count, one upsert, one delete.
      return transaction(pool, async (client): Promise<DataApplyResult> => {
        await writePrelude(client, schema, [
          playerStep("data", ownerId, playerId),
          { fence: options, ownerId },
          { registry: options, ownerId, playerId, entityId },
        ]);
        const keys = operations.map((o) => o.key);
        const current = await client.query(
          `SELECT key, version, visibility, generation, octet_length(key) + octet_length(value) AS size FROM ${table}
           WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND key = ANY($4::text[])`,
          [ownerId, playerId, entityId, keys]
        );
        type Row = { key: string; version: number; visibility: string; generation: string; size: number };
        // A delete follows `delete`'s rule: a newer generation's row means this change is late (nothing of it
        // happens); an older one's is not this account's to remove (left out of `rows`, so it is not deleted).
        const deleting = new Set(operations.filter((o) => o.op === "delete").map((o) => o.key));
        const late = (current.rows as Row[]).some(
          (row) => options.generation !== undefined && deleting.has(row.key) && isNewerGeneration(row.generation, options.generation)
        );
        if (late) throw new FencedError();
        // Another generation's rows are no rows to build on (`WriteFence`).
        const fenced = (current.rows as Row[]).filter((row) => options.generation === undefined || row.generation === options.generation);
        const rows = new Map<string, Row>(fenced.map((row) => [row.key, row]));
        const stored = keys.map((key) => rows.get(key)?.version ?? 0);
        const index = operations.findIndex((o, i) => o.ifVersion !== undefined && o.ifVersion !== stored[i]);
        if (index >= 0) return { ok: false, reason: "version_conflict", index, version: stored[index] };

        const created = operations.filter((o, i) => o.op === "set" && stored[i] === 0).length;
        const removed = operations.filter((o, i) => o.op === "delete" && stored[i] !== 0).length;
        if (created > 0 && (await countKeys(client, ownerId, playerId, entityId, options.generation)) + created - removed > options.maxKeys) {
          return { ok: false, reason: "key_limit" };
        }
        // A set replaces the stored row whichever generation wrote it; a delete removes only its own generation's.
        const sizes = new Map<string, number>((current.rows as Row[]).map((row) => [row.key, Number(row.size)]));
        const growth = operations.reduce(
          (sum, o) => sum + (o.op === "set" ? dataRowBytes(o.key, o.value) - (sizes.get(o.key) ?? 0) : rows.has(o.key) ? -(sizes.get(o.key) ?? 0) : 0),
          0
        );
        const project = await checkProject(client, options.project, ownerId, growth);

        const updatedAt = now().toISOString();
        const visibilities = operations.map((o) => (o.op === "set" && o.visibility) || visibilityOf(rows.get(o.key)?.visibility));
        const sets = operations.flatMap((o, i) =>
          o.op === "set" ? [{ key: o.key, value: o.value, version: stored[i] + 1, visibility: visibilities[i] }] : []
        );
        if (sets.length > 0) {
          await client.query(
            `INSERT INTO ${table} (owner_id, player_id, entity_id, key, value, version, updated_at, visibility, generation, write_id)
             SELECT $1, $2, $3, s.key, s.value, s.version, $7, s.visibility, COALESCE($9, ''), COALESCE($10, '')
             FROM unnest($4::text[], $5::text[], $6::int[], $8::text[]) AS s(key, value, version, visibility)
             ON CONFLICT (owner_id, player_id, entity_id, key) DO UPDATE
               SET value = EXCLUDED.value, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at, visibility = EXCLUDED.visibility,
                 generation = COALESCE($9, ${table}.generation), write_id = COALESCE($10, ${table}.write_id)`,
            [
              ownerId,
              playerId,
              entityId,
              sets.map((s) => s.key),
              sets.map((s) => s.value),
              sets.map((s) => s.version),
              updatedAt,
              sets.map((s) => s.visibility),
              options.generation ?? null,
              options.writeId ?? null,
            ]
          );
        }
        // Only rows this change may build on: its own generation's.
        const deletes = operations.filter((o) => o.op === "delete" && rows.has(o.key)).map((o) => o.key);
        const gone = new Set<string>();
        if (deletes.length > 0) {
          const result = await client.query(
            `DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND key = ANY($4::text[])
               AND ($5::text IS NULL OR generation = $5) RETURNING key`,
            [ownerId, playerId, entityId, deletes, options.generation ?? null]
          );
          for (const row of result.rows as { key: string }[]) gone.add(row.key);
        }
        return {
          ...project,
          ok: true,
          results: operations.map((o, i): DataOperationResult =>
            o.op === "delete"
              ? { op: "delete", key: o.key, deleted: gone.has(o.key) }
              : { op: "set", entry: { key: o.key, value: o.value, version: stored[i] + 1, updatedAt, visibility: visibilities[i] } }
          ),
        };
      });
    },

    async delete(ownerId, playerId, key, entityId = PLAYER_ENTITY, ifWriteId, fence, deletion) {
      if (fence === undefined && deletion !== undefined) {
        return transaction(pool, async (client): Promise<boolean> => {
          await lockPlayer(client, "data", ownerId, playerId);
          await checkDeletion(client, schema, deletion);
          const removed = await client.query(
            `DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND key = $4 AND ($5::text IS NULL OR write_id = $5)`,
            [ownerId, playerId, entityId, key, ifWriteId ?? null]
          );
          return (removed.rowCount ?? 0) > 0;
        });
      }
      if (fence !== undefined) {
        return transaction(pool, async (client): Promise<boolean> => {
          await writePrelude(client, schema, [playerStep("data", ownerId, playerId), { fence, ownerId }]);
          await checkDeletion(client, schema, deletion);
          const found = await client.query(
            `SELECT generation FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND key = $4 FOR UPDATE`,
            [ownerId, playerId, entityId, key]
          );
          const generation = found.rows[0]?.generation as string | undefined;
          if (generation === undefined) return false;
          if (fence.generation !== undefined && generation !== fence.generation) {
            // A newer generation's row means this delete is late; an older one's is not this account's to remove.
            if (isNewerGeneration(generation, fence.generation)) throw new FencedError();
            return false;
          }
          const removed = await client.query(
            `DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND key = $4 AND ($5::text IS NULL OR write_id = $5)`,
            [ownerId, playerId, entityId, key, ifWriteId ?? null]
          );
          return (removed.rowCount ?? 0) > 0;
        });
      }
      const result =
        ifWriteId === undefined
          ? await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND key = $4`, [
              ownerId,
              playerId,
              entityId,
              key,
            ])
          : await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND key = $4 AND write_id = $5`, [
              ownerId,
              playerId,
              entityId,
              key,
              ifWriteId,
            ]);
      return (result.rowCount ?? 0) > 0;
    },

    async setVisibility(ownerId, playerId, key, visibility, entityId = PLAYER_ENTITY, ifWriteId, deletion) {
      const run = async (client: Pool | PoolClient) => {
        const result = await client.query(
          `UPDATE ${table} SET visibility = $1 WHERE owner_id = $2 AND player_id = $3 AND entity_id = $4 AND key = $5
           AND ($6::text IS NULL OR write_id = $6)`,
          [visibility, ownerId, playerId, entityId, key, ifWriteId ?? null]
        );
        return (result.rowCount ?? 0) > 0;
      };
      if (deletion === undefined) return run(pool);
      return transaction(pool, async (client): Promise<boolean> => {
        await lockPlayer(client, "data", ownerId, playerId);
        await checkDeletion(client, schema, deletion);
        return run(client);
      });
    },

    async deleteAll(ownerId, playerId, deletion) {
      if (deletion === undefined) {
        await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
        return;
      }
      await transaction(pool, async (client) => {
        await lockPlayer(client, "data", ownerId, playerId);
        await checkDeletion(client, schema, deletion);
        await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
      });
    },

    async entities(ownerId, playerId) {
      return entitiesOf(pool, table, ownerId, playerId);
    },
  };
}

/** The entities under a root that hold a row of `table`, in byte order (the player's own, '', first). */
async function entitiesOf(pool: Pool, table: string, ownerId: string, playerId: string): Promise<string[]> {
  const result = await pool.query(
    `SELECT DISTINCT entity_id COLLATE "C" AS entity_id FROM ${table} WHERE owner_id = $1 AND player_id = $2 ORDER BY 1`,
    [ownerId, playerId]
  );
  return result.rows.map((row: { entity_id: string }) => row.entity_id);
}

export function createPostgresPolicyStore(pool: Pool, schema: string): PolicyStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.access_policies`;
  return {
    async get(ownerId) {
      const result = await pool.query(`SELECT policy FROM ${table} WHERE owner_id = $1`, [ownerId]);
      return result.rows[0]?.policy ?? null;
    },
    async set(ownerId, policy) {
      await pool.query(
        `INSERT INTO ${table} (owner_id, policy, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (owner_id) DO UPDATE SET policy = EXCLUDED.policy, updated_at = NOW()`,
        [ownerId, policy]
      );
    },
    async delete(ownerId) {
      const result = await pool.query(`DELETE FROM ${table} WHERE owner_id = $1`, [ownerId]);
      return (result.rowCount ?? 0) > 0;
    },
  };
}

type PrivacyRow = {
  id: string;
  subject: string;
  action: string;
  actor: string;
  at: Date;
  retained: string | null;
  finished_at: Date | null;
  renewed_at: Date | null;
};

export function createPostgresPrivacyLog(pool: Pool, schema: string): PrivacyLog {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.privacy_log`;
  // `id` stays a bigint in SQL so ORDER BY sorts numbers (an `id::text AS id` alias sorts "9" after "10");
  // the driver hands a bigint over as a string.
  const columns = "id, subject, action, actor, at, retained, finished_at, renewed_at";
  const toRecord = (row: PrivacyRow): PrivacyRecord => ({
    id: String(row.id),
    subject: row.subject,
    action: row.action as PrivacyAction,
    actor: row.actor === "server" || row.actor === "support" || row.actor === "dashboard" ? row.actor : "player",
    at: iso(row.at),
    retained: row.retained === null ? null : (JSON.parse(row.retained) as Record<string, number>),
    finishedAt: row.finished_at === null ? null : iso(row.finished_at),
    renewedAt: row.renewed_at === null ? null : iso(row.renewed_at),
  });
  return {
    async append(ownerId, record) {
      const insert = (db: Pool | PoolClient) =>
        db.query(
          `INSERT INTO ${table} (owner_id, subject, action, actor, at, retained) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text AS id`,
          [ownerId, record.subject, record.action, record.actor, record.at, record.retained === null ? null : JSON.stringify(record.retained)]
        );
      // A deletion is recorded under the exclusive side of the player's fence (`checkFence`): every write of the
      // player decided before it either commits first or sees it.
      const result =
        record.action !== "account_deleted"
          ? await insert(pool)
          : await transaction(pool, async (client) => {
              await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [fenceLock(ownerId, record.subject)]);
              return insert(client);
            });
      return { ...record, id: result.rows[0].id, finishedAt: null, renewedAt: null };
    },
    async finish(ownerId, id, at, retained) {
      // A cursor-shaped id only: anything else names no record.
      if (!/^\d{1,18}$/.test(id)) return;
      // Under the exclusive side of the player's fence, as `renew`: an erasing step of the deletion that holds the shared
      // side (`checkDeletion`) commits first, or sees the finish and removes nothing.
      await transaction(pool, async (client) => {
        const found = await client.query(`SELECT subject FROM ${table} WHERE owner_id = $1 AND id = $2::bigint AND action = 'account_deleted'`, [
          ownerId,
          id,
        ]);
        if ((found.rowCount ?? 0) === 0) return;
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [fenceLock(ownerId, found.rows[0].subject)]);
        await client.query(
          `UPDATE ${table} SET finished_at = $1, retained = COALESCE($4, retained) WHERE owner_id = $2 AND id = $3::bigint AND action = 'account_deleted'`,
          [at, ownerId, id, retained === undefined ? null : JSON.stringify(retained)]
        );
      });
    },
    async beginDeletion(ownerId, record, runningSince) {
      // Under the exclusive side of the player's fence, as `append` records a deletion: a second deletion of the subject
      // waits here, then sees the first one's record and publishes nothing.
      return transaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [fenceLock(ownerId, record.subject)]);
        const running = await client.query(
          `SELECT 1 FROM ${table} WHERE owner_id = $1 AND subject = $2 AND action = 'account_deleted' AND finished_at IS NULL
             AND GREATEST(at, COALESCE(renewed_at, at)) >= $3::timestamptz
             AND id = (SELECT max(id) FROM ${table} WHERE owner_id = $1 AND subject = $2 AND action = 'account_deleted')`,
          [ownerId, record.subject, runningSince]
        );
        if ((running.rowCount ?? 0) > 0) return null;
        const result = await client.query(
          `INSERT INTO ${table} (owner_id, subject, action, actor, at, retained) VALUES ($1, $2, 'account_deleted', $3, $4, $5) RETURNING id::text AS id`,
          [ownerId, record.subject, record.actor, record.at, record.retained === null ? null : JSON.stringify(record.retained)]
        );
        return { ...record, action: "account_deleted" as const, id: result.rows[0].id, finishedAt: null, renewedAt: null };
      });
    },
    async renew(ownerId, id, at, runningSince) {
      if (!/^\d{1,18}$/.test(id)) return false;
      // Never a lapsed deletion (every instance may have taken it for over) nor one a newer deletion replaced. Under the
      // same lock `beginDeletion` takes: either this renewal commits first and the newer deletion sees the lease it
      // extended (and is refused), or the newer one commits first and this renews nothing.
      return transaction(pool, async (client) => {
        const found = await client.query(`SELECT subject FROM ${table} WHERE owner_id = $1 AND id = $2::bigint AND action = 'account_deleted'`, [
          ownerId,
          id,
        ]);
        if ((found.rowCount ?? 0) === 0) return false;
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [fenceLock(ownerId, found.rows[0].subject)]);
        const result = await client.query(
          `UPDATE ${table} AS d SET renewed_at = $1
            WHERE d.owner_id = $2 AND d.id = $3::bigint AND d.action = 'account_deleted' AND d.finished_at IS NULL
              AND GREATEST(d.at, COALESCE(d.renewed_at, d.at)) >= $4::timestamptz
              AND d.id = (SELECT max(n.id) FROM ${table} AS n WHERE n.owner_id = d.owner_id AND n.subject = d.subject AND n.action = 'account_deleted')`,
          [at, ownerId, id, runningSince]
        );
        return (result.rowCount ?? 0) > 0;
      });
    },
    async closeLapsed(ownerId, id, at, runningSince) {
      if (!/^\d{1,18}$/.test(id)) return false;
      // Under the exclusive side of the player's fence, the lock `renew` takes: a renewal that commits first keeps the
      // deletion running (it is heard of at or after the bound, and nothing is closed); one that waits finds it finished.
      return transaction(pool, async (client) => {
        const found = await client.query(`SELECT subject FROM ${table} WHERE owner_id = $1 AND id = $2::bigint AND action = 'account_deleted'`, [
          ownerId,
          id,
        ]);
        if ((found.rowCount ?? 0) === 0) return false;
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [fenceLock(ownerId, found.rows[0].subject)]);
        const closed = await client.query(
          `UPDATE ${table} SET finished_at = $1
            WHERE owner_id = $2 AND id = $3::bigint AND action = 'account_deleted' AND finished_at IS NULL
              AND GREATEST(at, COALESCE(renewed_at, at)) < $4::timestamptz`,
          [at, ownerId, id, runningSince]
        );
        if ((closed.rowCount ?? 0) > 0) return true;
        const finished = await client.query(
          `SELECT 1 FROM ${table} WHERE owner_id = $1 AND id = $2::bigint AND action = 'account_deleted' AND finished_at IS NOT NULL`,
          [ownerId, id]
        );
        return (finished.rowCount ?? 0) > 0;
      });
    },
    async list(ownerId, { subject, action, limit, before }) {
      const below = before !== undefined && /^\d{1,18}$/.test(before) ? before : "9223372036854775807";
      const result =
        subject === undefined
          ? action === undefined
            ? await pool.query(`SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND id < $2::bigint ORDER BY id DESC LIMIT $3`, [
                ownerId,
                below,
                limit,
              ])
            : await pool.query(
                `SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND action = $2 AND id < $3::bigint ORDER BY id DESC LIMIT $4`,
                [ownerId, action, below, limit]
              )
          : action === undefined
            ? await pool.query(
                `SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND subject = $2 AND id < $3::bigint ORDER BY id DESC LIMIT $4`,
                [ownerId, subject, below, limit]
              )
            : await pool.query(
                `SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND subject = $2 AND action = $3 AND id < $4::bigint ORDER BY id DESC LIMIT $5`,
                [ownerId, subject, action, below, limit]
              );
      return (result.rows as PrivacyRow[]).map(toRecord);
    },
    async forgetExports(ownerId, subject) {
      const result = await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND subject = $2 AND action IN ('data_exported', 'data_viewed')`, [
        ownerId,
        subject,
      ]);
      return result.rowCount ?? 0;
    },
    async prune(before) {
      // A subject's newest `account_deleted` record stays whatever its age: its id is the generation of the id's
      // current account (`WriteFence`), as in the SQLite store. In batches, each its own statement: one DELETE of
      // the whole backlog would hold its row locks, and the deletions that wait on them, until it is done.
      let removed = 0;
      for (;;) {
        const result = await pool.query(
          `DELETE FROM ${table} WHERE id IN (
             SELECT old.id FROM ${table} AS old WHERE old.at < $1 AND NOT (old.action = 'account_deleted' AND old.id = (
               SELECT max(newest.id) FROM ${table} AS newest
               WHERE newest.owner_id = old.owner_id AND newest.subject = old.subject AND newest.action = 'account_deleted'
             ))
             LIMIT $2
           )`,
          [before, PRIVACY_PRUNE_BATCH]
        );
        const count = result.rowCount ?? 0;
        removed += count;
        if (count < PRIVACY_PRUNE_BATCH) return removed;
      }
    },
  };
}

type ConfigRow = {
  id: string;
  area: string;
  action: string;
  key: string | null;
  project_id: string;
  actor_kind: string;
  actor_label: string;
  at: Date;
};

/**
 * Adds a configuration record and keeps the owner's newest `keep`: the history's own `append`, or inside the
 * transaction of a stats write that creates stats (one step with the definitions and values).
 */
async function appendConfigRecord(
  db: Pool | PoolClient,
  schema: string,
  ownerId: string,
  record: Omit<ConfigRecord, "id">,
  keep: number
): Promise<ConfigRecord> {
  const table = `${schema}.config_log`;
  const result = await db.query(
    `INSERT INTO ${table} (owner_id, area, action, key, project_id, actor_kind, actor_label, at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id::text AS id`,
    [ownerId, record.area, record.action, record.key, record.projectId, record.actorKind, record.actorLabel, record.at]
  );
  // Keeps the newest `keep`; a concurrent append can only make it keep one or two more for a moment.
  await db.query(
    `DELETE FROM ${table} WHERE owner_id = $1 AND id <= (
       SELECT id FROM ${table} WHERE owner_id = $1 ORDER BY id DESC LIMIT 1 OFFSET $2
     )`,
    [ownerId, keep]
  );
  return { ...record, id: result.rows[0].id };
}

export function createPostgresConfigLog(pool: Pool, schema: string): ConfigLog {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.config_log`;
  const columns = "id, area, action, key, project_id, actor_kind, actor_label, at";
  const toRecord = (row: ConfigRow): ConfigRecord => ({
    id: String(row.id),
    area: row.area as ConfigArea,
    action: row.action as ConfigAction,
    key: row.key,
    projectId: row.project_id,
    actorKind: configActorKind(row.actor_kind),
    actorLabel: row.actor_label,
    at: iso(row.at),
  });
  return {
    async append(ownerId, record, keep) {
      return appendConfigRecord(pool, schema, ownerId, record, keep);
    },
    async list(ownerIds, { limit, before }) {
      const below = before !== undefined && /^\d{1,18}$/.test(before) ? before : "9223372036854775807";
      const result = await pool.query(
        `SELECT ${columns} FROM ${table} WHERE owner_id = ANY($1::text[]) AND id < $2::bigint ORDER BY id DESC LIMIT $3`,
        [ownerIds, below, limit]
      );
      return (result.rows as ConfigRow[]).map(toRecord);
    },
    async ownersWithPrefix(prefix, limit) {
      // left(), not LIKE: a prefix is text. COLLATE "C": the same order as SQLite's, whatever the database's collation.
      const result = await pool.query(
        `SELECT DISTINCT owner_id COLLATE "C" AS owner_id FROM ${table}
         WHERE left(owner_id, char_length($1::text)) = $1::text ORDER BY 1 LIMIT $2`,
        [prefix, limit]
      );
      return (result.rows as { owner_id: string }[]).map((row) => row.owner_id);
    },
  };
}

type FileRow = { name: string; size: string | number; content_type: string; etag: string; updated_at: Date; visibility: string };
const toFileEntry = (row: FileRow): FileEntry => ({
  name: row.name,
  size: Number(row.size),
  contentType: row.content_type,
  etag: row.etag,
  updatedAt: iso(row.updated_at),
  visibility: visibilityOf(row.visibility),
});

export function createPostgresPlayerFileIndex(pool: Pool, schema: string): PlayerFileIndex {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.player_files`;
  const columns = "name, size, content_type, etag, updated_at, visibility";
  const pendingTable = `${schema}.file_objects_pending`;
  const pendingColumns = "id, owner_id, player_id, entity_id, name, object_id";

  return {
    async get(ownerId, playerId, name, entityId = PLAYER_ENTITY) {
      const result = await pool.query(
        `SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND name = $4`,
        [ownerId, playerId, entityId, name]
      );
      return result.rows[0] ? toFileEntry(result.rows[0]) : null;
    },

    async list(ownerId, playerId, entityId = PLAYER_ENTITY) {
      const result = await pool.query(
        `SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 ORDER BY name COLLATE "C"`,
        [ownerId, playerId, entityId]
      );
      return result.rows.map(toFileEntry);
    },

    async locate(ownerId, playerId, name, entityId = PLAYER_ENTITY) {
      const result = await pool.query(
        `SELECT ${columns}, object_id FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND name = $4`,
        [ownerId, playerId, entityId, name]
      );
      const row = result.rows[0];
      return row ? { ...toFileEntry(row), objectId: row.object_id as string } : null;
    },

    async queueObject(ownerId, playerId, object, dueAt, fence) {
      const insert = (client: Pool | PoolClient) =>
        client.query(
          `INSERT INTO ${pendingTable} (owner_id, player_id, entity_id, name, object_id, due_at) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (owner_id, player_id, object_id) WHERE object_id <> '' DO UPDATE
             SET due_at = CASE WHEN ${pendingTable}.held_until IS NULL THEN EXCLUDED.due_at ELSE ${pendingTable}.due_at END`,
          [ownerId, playerId, object.entityId, object.name, object.objectId, dueAt]
        );
      if (!fence) {
        await insert(pool);
        return;
      }
      // A reservation: under the player's deletion fence (the shared advisory lock `beginDeletion` takes exclusively),
      // so a deletion is either recorded before it (refused here) or waits for it and then takes it.
      await transaction(pool, async (client) => {
        await checkFence(client, schema, ownerId, fence);
        await insert(client);
      });
    },

    async pendingObjects(options) {
      // Listing takes what it lists: each row becomes due now, so no upload claims an object whose bytes go next. The
      // rows are locked as they are taken; the sweep skips one another sweep holds, a player's removal (a deletion
      // that must see every one) waits for it. A deletion's take holds a reservation it cancels until the reservation's
      // own due time (`held_until`): the upload may still complete its write until then, so the row stays and the sweep
      // removes the bytes again once it has passed. A held row keeps that time as its `due_at` too: a build from before
      // held cancellations, still running beside this one in a blue-green deploy or a rollback, reads `due_at`
      // alone, treats NULL as due now and forgets the row after one removal; it must not take the row before the upload
      // can no longer complete. The SET reads the row as it was.
      const player = options.ownerId !== undefined && options.playerId !== undefined;
      const take = (client: Pool | PoolClient) =>
        client.query(
        `UPDATE ${pendingTable}
            SET held_until = CASE WHEN $3::timestamptz IS NULL AND due_at IS NOT NULL THEN due_at ELSE NULL END,
                due_at = CASE WHEN $3::timestamptz IS NULL AND due_at IS NOT NULL THEN due_at ELSE NULL END
          WHERE id IN (
           SELECT id FROM ${pendingTable}
           WHERE ($1::text IS NULL OR (owner_id = $1 AND player_id = $2))
             AND ($3::timestamptz IS NULL
               OR ((due_at IS NULL OR due_at <= $3) AND (held_until IS NULL OR held_until <= $3)))
             AND ($3::timestamptz IS NOT NULL OR held_until IS NULL)
           ORDER BY id LIMIT $4 FOR UPDATE${player ? "" : " SKIP LOCKED"}
         ) RETURNING ${pendingColumns}`,
        [player ? options.ownerId : null, player ? options.playerId : null, options.at ?? null, options.limit]
      );
      // A deletion's take runs under the player's files lock and its ownership check (`DeletionFence`), in one step.
      const result =
        options.deletion === undefined || !player
          ? await take(pool)
          : await transaction(pool, async (client) => {
              await lockPlayer(client, "files", options.ownerId!, options.playerId!);
              await checkDeletion(client, schema, options.deletion);
              return take(client);
            });
      result.rows.sort((a, b) => Number(a.id) - Number(b.id));
      return result.rows.map(
        (row): PendingObject => ({
          id: String(row.id),
          ownerId: row.owner_id,
          playerId: row.player_id,
          entityId: row.entity_id,
          name: row.name,
          objectId: row.object_id,
        })
      );
    },

    async objectsRemoved(ids) {
      if (ids.length === 0) return;
      // A held cancellation stays until the sweep takes it again after `held_until` (which clears it).
      await pool.query(`DELETE FROM ${pendingTable} WHERE id = ANY($1::bigint[]) AND held_until IS NULL`, [ids]);
    },

    async heldUntil(ownerId, playerId) {
      const result = await pool.query(
        // A held cancellation, or a removal under way (taken or queued for now, `due_at` NULL, not yet forgotten): as now.
        `SELECT MAX(COALESCE(held_until, clock_timestamp())) AS until FROM ${pendingTable}
          WHERE owner_id = $1 AND player_id = $2 AND (held_until IS NOT NULL OR due_at IS NULL)`,
        [ownerId, playerId]
      );
      const until = result.rows[0]?.until as Date | null | undefined;
      return until ? until.toISOString() : null;
    },

    async put(ownerId, playerId, entry, limits, entityId = PLAYER_ENTITY): Promise<FileWriteResult> {
      return transaction(pool, async (client): Promise<FileWriteResult> => {
        await writePrelude(client, schema, [
          playerStep("files", ownerId, playerId),
          { fence: entry, ownerId },
          { registry: entry, ownerId, playerId, entityId },
        ]);
        // Locked before the project's total below, so this file's row and then the total is the order every writer
        // takes them in: a delete locks its rows and then the total (its trigger fires at the end of the statement).
        const current = await client.query(
          `SELECT ${columns}, generation FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND name = $4
           FOR UPDATE`,
          [ownerId, playerId, entityId, entry.name]
        );
        // Another generation's entry is no previous one (`WriteFence`): it is replaced, and counts toward no limit.
        const found = current.rows[0];
        const row = found && (entry.generation === undefined || found.generation === entry.generation) ? found : undefined;
        const previous = row ? toFileEntry(row) : null;
        if (limits) {
          const totals =
            entry.generation === undefined
              ? await client.query(
                  `SELECT COUNT(*)::int AS n, COALESCE(SUM(size), 0)::bigint AS bytes FROM ${table}
                   WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3`,
                  [ownerId, playerId, entityId]
                )
              : await client.query(
                  `SELECT COUNT(*)::int AS n, COALESCE(SUM(size), 0)::bigint AS bytes FROM ${table}
                   WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND generation = $4`,
                  [ownerId, playerId, entityId, entry.generation]
                );
          const { n, bytes } = totals.rows[0];
          if (!previous && n >= limits.maxFiles) return { ok: false, reason: "file_limit" };
          if (Number(bytes) - (previous?.size ?? 0) + entry.size > limits.maxTotalBytes) {
            return { ok: false, reason: "byte_limit" };
          }
          if (limits.maxProjectBytes !== undefined) {
            // Read under the total's row lock, held to the commit, so no two uploads pass on the same free space. The
            // trigger takes the same lock when the file row is written, so uploads of one project already waited for
            // each other there; this takes it a few statements sooner. The row is made when missing, so a project's
            // first uploads are counted one at a time too.
            const project = await client.query(
              `INSERT INTO ${schema}.project_file_bytes (project, bytes) VALUES ($1, 0)
               ON CONFLICT (project) DO UPDATE SET bytes = ${schema}.project_file_bytes.bytes
               RETURNING bytes`,
              [fileProjectOf(ownerId)]
            );
            // The row this write replaces leaves the total, whatever generation it was: the trigger takes it out.
            const total = Number(project.rows[0]?.bytes ?? 0) - Number(found?.size ?? 0) + entry.size;
            if (total > limits.maxProjectBytes) return { ok: false, reason: "project_byte_limit" };
          }
        }
        const visibility = entry.visibility ?? previous?.visibility ?? "owner";
        // Last, so a refusal above leaves the reservation as it was. The bytes are under the reserved object: no
        // reservation left means a sweep may have removed them, and the entry would point at nothing.
        const objectId = entry.objectId ?? "";
        if (objectId !== "") {
          // While it is still a reservation: once taken for removal (`due_at` NULL) or held as a cancellation
          // (`held_until`) it can no longer be claimed.
          const claimed = await client.query(
            `DELETE FROM ${pendingTable} WHERE owner_id = $1 AND player_id = $2 AND object_id = $3 AND due_at IS NOT NULL AND held_until IS NULL`,
            [ownerId, playerId, objectId]
          );
          if ((claimed.rowCount ?? 0) === 0) return { ok: false, reason: "upload_expired" };
        }
        // The object replaced, if any, is queued by the update's trigger.
        await client.query(
          `INSERT INTO ${table} (owner_id, player_id, entity_id, name, size, content_type, etag, updated_at, visibility, generation, write_id, object_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10, ''), COALESCE($11, ''), $12)
           ON CONFLICT (owner_id, player_id, entity_id, name) DO UPDATE
             SET size = EXCLUDED.size, content_type = EXCLUDED.content_type, etag = EXCLUDED.etag, updated_at = EXCLUDED.updated_at,
               visibility = EXCLUDED.visibility, generation = COALESCE($10, ${table}.generation), write_id = COALESCE($11, ${table}.write_id),
               object_id = EXCLUDED.object_id`,
          [
            ownerId,
            playerId,
            entityId,
            entry.name,
            entry.size,
            entry.contentType,
            entry.etag,
            entry.updatedAt,
            visibility,
            entry.generation ?? null,
            entry.writeId ?? null,
            objectId,
          ]
        );
        return { ok: true, previous };
      });
    },

    async delete(ownerId, playerId, name, entityId = PLAYER_ENTITY, ifWriteId, fence, deletion) {
      if (fence === undefined && deletion !== undefined) {
        return transaction(pool, async (client): Promise<boolean> => {
          await lockPlayer(client, "files", ownerId, playerId);
          await checkDeletion(client, schema, deletion);
          const removed = await client.query(
            `DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND name = $4 AND ($5::text IS NULL OR write_id = $5)`,
            [ownerId, playerId, entityId, name, ifWriteId ?? null]
          );
          return (removed.rowCount ?? 0) > 0;
        });
      }
      if (fence !== undefined) {
        return transaction(pool, async (client): Promise<boolean> => {
          await writePrelude(client, schema, [playerStep("files", ownerId, playerId), { fence, ownerId }]);
          await checkDeletion(client, schema, deletion);
          // This file's row, then (by the delete's trigger) the project's total: the order every writer takes them in.
          const found = await client.query(
            `SELECT generation FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND name = $4 FOR UPDATE`,
            [ownerId, playerId, entityId, name]
          );
          const generation = found.rows[0]?.generation as string | undefined;
          if (generation === undefined) return false;
          if (fence.generation !== undefined && generation !== fence.generation) {
            // A newer generation's entry means this delete is late; an older one's is not this account's to remove.
            if (isNewerGeneration(generation, fence.generation)) throw new FencedError();
            return false;
          }
          const removed = await client.query(
            `DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND name = $4 AND ($5::text IS NULL OR write_id = $5)`,
            [ownerId, playerId, entityId, name, ifWriteId ?? null]
          );
          return (removed.rowCount ?? 0) > 0;
        });
      }
      const result =
        ifWriteId === undefined
          ? await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND name = $4`, [
              ownerId,
              playerId,
              entityId,
              name,
            ])
          : await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND name = $4 AND write_id = $5`, [
              ownerId,
              playerId,
              entityId,
              name,
              ifWriteId,
            ]);
      return (result.rowCount ?? 0) > 0;
    },

    async setVisibility(ownerId, playerId, name, visibility, entityId = PLAYER_ENTITY, ifWriteId, deletion) {
      const run = async (client: Pool | PoolClient) => {
        const result = await client.query(
          `UPDATE ${table} SET visibility = $1 WHERE owner_id = $2 AND player_id = $3 AND entity_id = $4 AND name = $5
           AND ($6::text IS NULL OR write_id = $6)`,
          [visibility, ownerId, playerId, entityId, name, ifWriteId ?? null]
        );
        return (result.rowCount ?? 0) > 0;
      };
      if (deletion === undefined) return run(pool);
      return transaction(pool, async (client): Promise<boolean> => {
        await lockPlayer(client, "files", ownerId, playerId);
        await checkDeletion(client, schema, deletion);
        return run(client);
      });
    },

    async deleteAll(ownerId, playerId, deletion) {
      const remove = (client: Pool | PoolClient) =>
        client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 RETURNING entity_id, name`, [ownerId, playerId]);
      const result =
        deletion === undefined
          ? await remove(pool)
          : await transaction(pool, async (client) => {
              await lockPlayer(client, "files", ownerId, playerId);
              await checkDeletion(client, schema, deletion);
              return remove(client);
            });
      return result.rows.map((row: { entity_id: string; name: string }) => filePath(row.entity_id, row.name));
    },

    async entities(ownerId, playerId) {
      return entitiesOf(pool, table, ownerId, playerId);
    },
  };
}

export function createPostgresBanStore(pool: Pool, schema: string): BanStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.player_bans`;
  return {
    // Each write also removes up to 100 of the owner's bans that ran out by `now`, in the same statement (a ban set again
    // since is in force, so never swept). A read never writes. The end is checked again on the row
    // being deleted, not only in the subquery: under READ COMMITTED a renewal committed while the delete waited for the
    // row's lock is the version the delete rechecks, and it must survive.
    async set(ownerId, subject, expiresAt, now) {
      await pool.query(
        `WITH swept AS (
           DELETE FROM ${table} WHERE owner_id = $1 AND expires_at <= $4::timestamptz AND subject IN (
             SELECT subject FROM ${table} WHERE owner_id = $1 AND subject <> $2 AND expires_at <= $4::timestamptz LIMIT 100
           )
         )
         INSERT INTO ${table} (owner_id, subject, expires_at) VALUES ($1, $2, $3)
         ON CONFLICT (owner_id, subject) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
        [ownerId, subject, expiresAt, now]
      );
    },
    // The later end of the two, NULL being never (GREATEST would skip it). A ban that ran out is always the earlier one.
    async extend(ownerId, subject, expiresAt, now) {
      await pool.query(
        `WITH swept AS (
           DELETE FROM ${table} WHERE owner_id = $1 AND expires_at <= $4::timestamptz AND subject IN (
             SELECT subject FROM ${table} WHERE owner_id = $1 AND subject <> $2 AND expires_at <= $4::timestamptz LIMIT 100
           )
         )
         INSERT INTO ${table} AS kept (owner_id, subject, expires_at) VALUES ($1, $2, $3)
         ON CONFLICT (owner_id, subject) DO UPDATE SET expires_at =
           CASE WHEN kept.expires_at IS NULL OR EXCLUDED.expires_at IS NULL THEN NULL
                ELSE GREATEST(kept.expires_at, EXCLUDED.expires_at) END`,
        [ownerId, subject, expiresAt, now]
      );
    },
    async get(ownerId, subject, now) {
      const result = await pool.query(
        `SELECT expires_at FROM ${table} WHERE owner_id = $1 AND subject = $2 AND (expires_at IS NULL OR expires_at > $3::timestamptz)`,
        [ownerId, subject, now]
      );
      const row = result.rows[0] as { expires_at: Date | null } | undefined;
      return row ? { expiresAt: row.expires_at === null ? null : iso(row.expires_at) } : null;
    },
    async lift(ownerId, subject, now) {
      const result = await pool.query(
        `WITH swept AS (
           DELETE FROM ${table} WHERE owner_id = $1 AND expires_at <= $3::timestamptz AND subject IN (
             SELECT subject FROM ${table} WHERE owner_id = $1 AND subject <> $2 AND expires_at <= $3::timestamptz LIMIT 100
           )
         )
         DELETE FROM ${table} WHERE owner_id = $1 AND subject = $2 RETURNING (expires_at IS NULL OR expires_at > $3::timestamptz) AS in_force`,
        [ownerId, subject, now]
      );
      return (result.rows[0] as { in_force: boolean } | undefined)?.in_force === true;
    },
  };
}

/**
 * Each project's file downloads per UTC month in PostgreSQL (`FileDownloadStore`). A flush is one statement for every
 * project in it (one round trip from the pool), each row an atomic `bytes = bytes + n`: adds from any number of
 * instances at once all count. The text is fixed; only the values are parameters.
 */
export function createPostgresFileDownloadStore(pool: Pool, schema: string): FileDownloadStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.file_download_bytes`;
  const add = `INSERT INTO ${table} (owner_id, month, bytes)
     SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[])
     ON CONFLICT (owner_id, month) DO UPDATE SET bytes = ${table}.bytes + EXCLUDED.bytes`;
  const select = `SELECT bytes FROM ${table} WHERE owner_id = $1 AND month = $2`;
  return {
    async add(entries) {
      if (entries.length === 0) return;
      await pool.query(add, [
        entries.map((entry) => fileDownloadOwner(entry.projectId)),
        entries.map((entry) => entry.month),
        entries.map((entry) => String(entry.bytes)),
      ]);
    },
    async total(projectId, month) {
      const row = (await pool.query(select, [fileDownloadOwner(projectId), month])).rows[0] as { bytes: string } | undefined;
      return Number(row?.bytes ?? 0);
    },
  };
}

export function createPostgresTicketStore(pool: Pool, schema: string): TicketStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.server_tickets`;
  return {
    async issue(ownerId, playerId, hash, options) {
      const { expiresAt, now, max } = options;
      return transaction(pool, async (client) => {
        // The count and the insert are one decision: two issues at once must not both pass it.
        await writePrelude(client, schema, [playerStep("tickets", ownerId, playerId), { fence: options, ownerId }]);
        await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND expires_at <= $3`, [ownerId, playerId, now]);
        const count = await client.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
        if ((count.rows[0].n as number) >= max) return false;
        await client.query(`INSERT INTO ${table} (owner_id, player_id, hash, expires_at) VALUES ($1, $2, $3, $4)`, [ownerId, playerId, hash, expiresAt]);
        return true;
      });
    },
    async redeem(ownerId, playerId, hash, now) {
      // One statement: of two redeems at once, exactly one deletes the row.
      const result = await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND hash = $3 AND expires_at > $4`, [
        ownerId,
        playerId,
        hash,
        now,
      ]);
      return result.rowCount === 1;
    },
    async deleteAll(ownerId, playerId, deletion) {
      if (deletion === undefined) {
        await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
        return;
      }
      await transaction(pool, async (client) => {
        await lockPlayer(client, "tickets", ownerId, playerId);
        await checkDeletion(client, schema, deletion);
        await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
      });
    },
  };
}

/**
 * Hosted functions' logs in PostgreSQL. An append takes the subject's log lock and the deletion fence (`writePrelude`),
 * then the owner's log lock, inserts and trims in one transaction: appends at once never keep more than `max` for the
 * subject or `maxPerOwner` for the owner.
 */
export function createPostgresFunctionLogStore(pool: Pool, schema: string): FunctionLogStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.function_logs`;
  type Row = { call_id: string; function: string; at: Date; outcome: string; lines: string };
  return {
    async append(ownerId, playerId, entry, options) {
      await transaction(pool, async (client) => {
        // The owner's log lock last (no other writer takes it): appends of one scope trim its total one at a time, so
        // appends at once never leave more than its bound.
        await writePrelude(client, schema, [
          playerStep("function-logs", ownerId, playerId),
          { fence: options, ownerId },
          { lock: `function-logs-owner\n${ownerId}` },
        ]);
        await client.query(
          `INSERT INTO ${table} (owner_id, player_id, call_id, function, at, outcome, lines, generation, write_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (owner_id, player_id, call_id) DO NOTHING`,
          [ownerId, playerId, entry.callId, entry.function, entry.at, entry.outcome, JSON.stringify(entry.lines), options.generation ?? null, options.writeId || null]
        );
        await client.query(
          `DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND call_id NOT IN (
             SELECT call_id FROM ${table} WHERE owner_id = $1 AND player_id = $2 ORDER BY at DESC, call_id COLLATE "C" DESC LIMIT $3)`,
          [ownerId, playerId, options.max]
        );
        await client.query(
          `DELETE FROM ${table} WHERE ctid IN (
             SELECT ctid FROM ${table} WHERE owner_id = $1 ORDER BY at DESC, call_id COLLATE "C" DESC OFFSET $2)`,
          [ownerId, options.maxPerOwner ?? MAX_LOGS_PER_OWNER]
        );
      });
    },
    async list(ownerId, playerId, limit) {
      const result = await pool.query(
        `SELECT call_id, function, at, outcome, lines FROM ${table} WHERE owner_id = $1 AND player_id = $2 ORDER BY at DESC, call_id COLLATE "C" DESC LIMIT $3`,
        [ownerId, playerId, limit]
      );
      return (result.rows as Row[]).map((row) => functionLogOf({ ...row, at: iso(row.at) }));
    },
    async recent(ownerId, limit) {
      const result = await pool.query(
        `SELECT player_id, call_id, function, at, outcome, lines FROM ${table} WHERE owner_id = $1 ORDER BY at DESC, call_id COLLATE "C" DESC LIMIT $2`,
        [ownerId, limit]
      );
      return (result.rows as (Row & { player_id: string })[]).map((row) => ({ ...functionLogOf({ ...row, at: iso(row.at) }), playerId: row.player_id }));
    },
    async deleteAll(ownerId, playerId, deletion) {
      if (deletion === undefined) {
        await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
        return;
      }
      await transaction(pool, async (client) => {
        await lockPlayer(client, "function-logs", ownerId, playerId);
        await checkDeletion(client, schema, deletion);
        await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
      });
    },
    async deleteWrittenBy(ownerId, playerId, writeId) {
      await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND write_id = $3`, [ownerId, playerId, writeId]);
    },
    async prune(before) {
      // In batches, each its own statement, as the privacy log's sweep.
      let removed = 0;
      for (;;) {
        const result = await pool.query(`DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE at < $1 LIMIT $2)`, [before, PRIVACY_PRUNE_BATCH]);
        const changes = result.rowCount ?? 0;
        removed += changes;
        if (changes < PRIVACY_PRUNE_BATCH) return removed;
      }
    },
  };
}

/**
 * Cancels `from`'s open or waiting, not expired, offers to `to` at `at` (of `generation` only, when given), as
 * `from`'s own cancel would: a block or an unfriend by `from` then reads to `to` exactly as a cancel
 * (`FriendStore`). Inside the caller's transaction, under both players' friend locks.
 */
async function endOffers(
  client: PoolClient,
  schema: string,
  ownerId: string,
  from: string,
  to: string,
  options: { at: string; generation?: string; writeId?: string }
): Promise<void> {
  await client.query(
    `UPDATE ${schema}.player_trades SET state = 'cancelled', settled_at = $4, write_id = COALESCE($6::text, write_id)
     WHERE owner_id = $1 AND from_id = $2 AND to_id = $3 AND state IN ('open', 'pending_approval') AND expires_at > $4
       AND ($5::text IS NULL OR generation = $5::text)`,
    [ownerId, from, to, options.at, options.generation ?? null, options.writeId || null]
  );
}

type FriendDbRow = { other_id: string; state: string; since: Date; following_since: Date | null };

const toFriendRow = (row: FriendDbRow | undefined): FriendRow | null => {
  const state = row ? friendStateOf(row.state) : null;
  return row && state ? { state, since: iso(row.since), followingSince: row.following_since === null ? null : iso(row.following_since) } : null;
};

/**
 * Friends in PostgreSQL. Every change between two players (`write`, `remove`) takes both players' friend locks,
 * then both deletion fences, each pair in one fixed order (sorted), and a deletion takes the deleted player's
 * friend lock before anything else: so no two changes of one pair interleave (a request taken back while it is
 * accepted never leaves the two friends), and none can wait on another in a circle. Under the locks a write reads
 * both sides and the counts, decides (`planFriendWrite`) and writes.
 */
export function createPostgresFriendStore(pool: Pool, schema: string): FriendStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.player_friends`;
  const kept = `${schema}.player_blocks_kept`;
  const codes = `${schema}.player_friend_codes`;
  const columns = "other_id, state, since, following_since";
  /** Both players' friend locks and fences, in sorted order; the other's fence only while their side is open. */
  async function lockPair(client: PoolClient, ownerId: string, playerId: string, otherId: string, fences: Partial<FriendFences>): Promise<void> {
    const checked = [fences as WriteFence, ...(fences.other && !fences.otherGone ? [fences.other] : [])];
    checked.sort((a, b) => ((a.subject ?? "") < (b.subject ?? "") ? -1 : 1));
    // In one round trip, in the order they were taken one by one: both friend locks sorted, then the fences sorted.
    await writePrelude(client, schema, [
      ...[playerId, otherId].sort().map((id) => playerStep("friends", ownerId, id)),
      ...checked.map((fence) => ({ fence, ownerId })),
    ]);
  }
  return {
    async list(ownerId, playerId) {
      const result = await pool.query(
        `SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND player_id = $2 ORDER BY other_id COLLATE "C"`,
        [ownerId, playerId]
      );
      return (result.rows as FriendDbRow[]).flatMap((row) => {
        const r = toFriendRow(row);
        return r ? [friendEntryOf(row.other_id, r)] : [];
      });
    },
    async followers(ownerId, playerId, { limit, after }) {
      // Rows of others about the player, minus those the player blocked (a block lives on the player's side).
      const result = await pool.query(
        `SELECT f.player_id, f.since FROM ${table} f
         WHERE f.owner_id = $1 AND f.other_id = $2 AND f.state = 'following' AND f.player_id COLLATE "C" > $3
           AND NOT EXISTS (SELECT 1 FROM ${table} b
                           WHERE b.owner_id = f.owner_id AND b.player_id = f.other_id AND b.other_id = f.player_id AND b.state = 'blocked')
         ORDER BY f.player_id COLLATE "C" LIMIT $4`,
        [ownerId, playerId, after ?? "", limit]
      );
      return (result.rows as { player_id: string; since: Date }[]).map((row) => ({ playerId: row.player_id, since: iso(row.since) }));
    },
    async write(ownerId, playerId, otherId, change, options) {
      const gone = options.otherGone === true;
      return transaction(pool, async (client): Promise<FriendWriteResult> => {
        await lockPair(client, ownerId, playerId, otherId, options);
        if (options.subjects && !gone) {
          // The other's kept block of the player becomes a block row again, under both players' locks, without a
          // write id, and ends the rest between the two as a block does. Only the player under the id brings it back.
          const back = await client.query(`DELETE FROM ${kept} WHERE owner_id = $1 AND player_id = $2 AND subject = $3 RETURNING since`, [
            ownerId,
            otherId,
            options.subjects.player,
          ]);
          if (back.rows.length > 0) {
            await client.query(
              `INSERT INTO ${table} (owner_id, player_id, other_id, state, since, write_id, following_since) VALUES ($1, $2, $3, 'blocked', $4, '', NULL)
               ON CONFLICT (owner_id, player_id, other_id) DO UPDATE SET state = 'blocked', since = EXCLUDED.since, write_id = '', following_since = NULL`,
              [ownerId, otherId, playerId, back.rows[0].since]
            );
            await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND other_id = $3 AND state <> 'blocked'`, [
              ownerId,
              playerId,
              otherId,
            ]);
            await endOffers(client, schema, ownerId, otherId, playerId, { at: options.at });
          }
        }
        const one = `SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND other_id = $3`;
        const mine = toFriendRow((await client.query(one, [ownerId, playerId, otherId])).rows[0] as FriendDbRow | undefined);
        const theirs = gone ? null : toFriendRow((await client.query(one, [ownerId, otherId, playerId])).rows[0] as FriendDbRow | undefined);
        // Follows include those kept under a waiting request; blocks include kept blocks (one limit for both).
        const counts = await client.query(
          `SELECT
             COUNT(*) FILTER (WHERE player_id = $2 AND state IN ('friends', 'outgoing'))::int AS my_friends,
             COUNT(*) FILTER (WHERE player_id = $2 AND (state = 'following' OR following_since IS NOT NULL))::int AS my_following,
             (COUNT(*) FILTER (WHERE player_id = $2 AND state = 'blocked')
               + (SELECT COUNT(*) FROM ${kept} WHERE owner_id = $1 AND player_id = $2))::int AS my_blocked,
             COUNT(*) FILTER (WHERE player_id = $3 AND state = 'incoming')::int AS their_incoming
           FROM ${table} WHERE owner_id = $1 AND player_id IN ($2, $3)`,
          [ownerId, playerId, otherId]
        );
        const plan = planFriendWrite(
          change,
          {
            mine,
            theirs,
            closed: gone,
            myFriends: counts.rows[0].my_friends as number,
            myFollowing: counts.rows[0].my_following as number,
            myBlocked: counts.rows[0].my_blocked as number,
            theirIncoming: gone ? 0 : (counts.rows[0].their_incoming as number),
          },
          options.limits,
          options.at
        );
        if (!plan.ok) return plan;
        const writeId = options.writeId ?? "";
        const upsert = `INSERT INTO ${table} (owner_id, player_id, other_id, state, since, write_id, following_since) VALUES ($1, $2, $3, $4, $5, $6, $7)
          ON CONFLICT (owner_id, player_id, other_id) DO UPDATE SET
            state = EXCLUDED.state, since = EXCLUDED.since, write_id = EXCLUDED.write_id, following_since = EXCLUDED.following_since`;
        if (plan.mine) {
          await client.query(upsert, [ownerId, playerId, otherId, plan.mine.state, plan.mine.since, writeId, plan.mine.followingSince]);
        }
        if (plan.theirs === null) {
          await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND other_id = $3`, [ownerId, otherId, playerId]);
        } else if (plan.theirs) {
          await client.query(upsert, [ownerId, otherId, playerId, plan.theirs.state, plan.theirs.since, writeId, plan.theirs.followingSince]);
        }
        // A block cancels the player's offers to the other: to them it reads as the player's own cancel.
        if (change === "block") {
          await endOffers(client, schema, ownerId, playerId, otherId, { at: options.at, generation: options.generation, writeId: options.writeId });
        }
        return { ok: true, entry: friendEntryOf(otherId, plan.row) };
      });
    },
    async keptBlocks(ownerId, playerId) {
      const result = await pool.query(`SELECT COUNT(*)::int AS n FROM ${kept} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
      return result.rows[0].n as number;
    },
    async remove(ownerId, playerId, otherId, what, options = {}) {
      const gone = options.otherGone === true;
      // One row of one side in one state: the player's follow or block (player, other), or the other's follow (other, player).
      const one = `DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND other_id = $3 AND state = $4`;
      // A waiting request that took the place of a follow becomes that follow again; it is this change's row now.
      const restore = `UPDATE ${table} SET state = 'following', since = following_since, following_since = NULL, write_id = $4
        WHERE owner_id = $1 AND player_id = $2 AND other_id = $3 AND state IN ('outgoing', 'incoming') AND following_since IS NOT NULL`;
      const relationship = `DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND other_id = $3 AND state IN ('friends', 'outgoing', 'incoming')`;
      // Unfollowing under a waiting request: the request stays, without the follow.
      const dropKeptFollow = `UPDATE ${table} SET following_since = NULL
        WHERE owner_id = $1 AND player_id = $2 AND other_id = $3 AND state IN ('outgoing', 'incoming') AND following_since IS NOT NULL`;
      return transaction(pool, async (client) => {
        await lockPair(client, ownerId, playerId, otherId, options);
        const writeId = options.writeId ?? "";
        const run = async (sql: string, values: unknown[]) => (await client.query(sql, values)).rowCount ?? 0;
        let changed = 0;
        if (what === "remove") {
          // Ending a friendship cancels the player's offers to the other, as a block does (with `friends`, the two
          // must read alike to the other).
          const mine = await client.query(`SELECT state FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND other_id = $3`, [ownerId, playerId, otherId]);
          if (mine.rows[0]?.state === "friends") {
            await endOffers(client, schema, ownerId, playerId, otherId, {
              at: options.at ?? new Date().toISOString(),
              generation: options.generation,
              writeId: options.writeId,
            });
          }
          // Follows kept under the request come back first (never on a side that is closing), then the rest goes.
          changed += await run(restore, [ownerId, playerId, otherId, writeId]);
          if (!gone) changed += await run(restore, [ownerId, otherId, playerId, writeId]);
          changed += await run(relationship, [ownerId, playerId, otherId]);
          changed += await run(relationship, [ownerId, otherId, playerId]);
        } else if (what === "unfollow" || what === "follower") {
          const [follower, followed] = what === "unfollow" ? [playerId, otherId] : [otherId, playerId];
          changed += await run(one, [ownerId, follower, followed, "following"]);
          changed += await run(dropKeptFollow, [ownerId, follower, followed]);
        } else {
          changed += await run(one, [ownerId, playerId, otherId, "blocked"]);
          if (options.otherSubject !== undefined) {
            changed += await run(`DELETE FROM ${kept} WHERE owner_id = $1 AND player_id = $2 AND subject = $3`, [ownerId, playerId, options.otherSubject]);
          }
        }
        return changed > 0;
      });
    },
    async deleteAll(ownerId, playerId, { subject, maxKept, deletion }) {
      await transaction(pool, async (client) => {
        // The deleted player's own lock only: a change involving them waits, and taking no one else's keeps every
        // wait in the sorted order changes take them in.
        await lockPlayer(client, "friends", ownerId, playerId);
        await checkDeletion(client, schema, deletion);
        // Others' blocks of the player are kept by the subject alone, then every row naming the player goes.
        await client.query(
          `INSERT INTO ${kept} (owner_id, player_id, subject, since)
           SELECT owner_id, player_id, $3, since FROM ${table} WHERE owner_id = $1 AND other_id = $2 AND state = 'blocked'
           ON CONFLICT (owner_id, player_id, subject) DO NOTHING`,
          [ownerId, playerId, subject]
        );
        // Every blocker keeps their newest `maxKept`, oldest dropped first: one statement, however many blockers.
        await client.query(
          `DELETE FROM ${kept} k USING (
             SELECT player_id, subject, ROW_NUMBER() OVER (PARTITION BY player_id ORDER BY since DESC, subject COLLATE "C") AS n
             FROM ${kept}
             WHERE owner_id = $1 AND player_id IN (SELECT player_id FROM ${table} WHERE owner_id = $1 AND other_id = $2 AND state = 'blocked')
           ) r
           WHERE k.owner_id = $1 AND k.player_id = r.player_id AND k.subject = r.subject AND r.n > $3`,
          [ownerId, playerId, maxKept]
        );
        await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND (player_id = $2 OR other_id = $2)`, [ownerId, playerId]);
        await client.query(`DELETE FROM ${kept} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
        await client.query(`DELETE FROM ${codes} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
      });
    },
    async deleteWrittenBy(ownerId, playerId, writeId, sides) {
      // Rows written by no request carry ''; no request's id is ''.
      if (!writeId) return;
      await pool.query(`DELETE FROM ${codes} WHERE owner_id = $1 AND player_id = $2 AND write_id = $3`, [ownerId, playerId, writeId]);
      if (sides === "own") {
        await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND write_id = $2 AND player_id = $3`, [ownerId, writeId, playerId]);
        return;
      }
      await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND write_id = $2 AND (player_id = $3 OR other_id = $3)`, [
        ownerId,
        writeId,
        playerId,
      ]);
    },
    async code(ownerId, playerId) {
      const result = await pool.query(`SELECT code FROM ${codes} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
      return (result.rows[0] as { code: string } | undefined)?.code ?? null;
    },
    async setCode(ownerId, playerId, code, options) {
      try {
        return await transaction(pool, async (client) => {
          // The player's own lock (a deletion of them waits), then the code's: two players drawing one code queue.
          await writePrelude(client, schema, [
            playerStep("friends", ownerId, playerId),
            playerStep("friend-code", ownerId, code),
            { fence: options, ownerId },
          ]);
          const holder = await client.query(`SELECT player_id FROM ${codes} WHERE owner_id = $1 AND code = $2`, [ownerId, code]);
          const held = (holder.rows[0] as { player_id: string } | undefined)?.player_id;
          if (held !== undefined && held !== playerId) return false;
          await client.query(
            `INSERT INTO ${codes} (owner_id, player_id, code, created_at, write_id) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (owner_id, player_id) DO UPDATE SET code = EXCLUDED.code, created_at = EXCLUDED.created_at, write_id = EXCLUDED.write_id`,
            [ownerId, playerId, code, options.at, options.writeId ?? ""]
          );
          return true;
        });
      } catch (err) {
        // The unique index is the last word: a code taken in between is refused like one taken before.
        if ((err as { code?: string }).code === "23505") return false;
        throw err;
      }
    },
    async claimCode(ownerId, playerId, code, options) {
      try {
        return await transaction(pool, async (client) => {
          // As `setCode`: the player's own lock first, so two first claims of one player queue and the second finds
          // the first's code; then the code's.
          await writePrelude(client, schema, [
            playerStep("friends", ownerId, playerId),
            playerStep("friend-code", ownerId, code),
            { fence: options, ownerId },
          ]);
          const own = await client.query(`SELECT code FROM ${codes} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
          const held = (own.rows[0] as { code: string } | undefined)?.code;
          if (held !== undefined) return held;
          const holder = await client.query(`SELECT 1 FROM ${codes} WHERE owner_id = $1 AND code = $2`, [ownerId, code]);
          if (holder.rows.length > 0) return null;
          await client.query(`INSERT INTO ${codes} (owner_id, player_id, code, created_at, write_id) VALUES ($1, $2, $3, $4, $5)`, [
            ownerId,
            playerId,
            code,
            options.at,
            options.writeId ?? "",
          ]);
          return code;
        });
      } catch (err) {
        // The unique index on the code is the last word: a code taken in between is refused like one taken before.
        // The player's own row cannot be there: their lock is held from the read to the insert.
        if ((err as { code?: string }).code === "23505") return null;
        throw err;
      }
    },
    async findCode(ownerId, code) {
      const result = await pool.query(`SELECT player_id FROM ${codes} WHERE owner_id = $1 AND code = $2`, [ownerId, code]);
      return (result.rows[0] as { player_id: string } | undefined)?.player_id ?? null;
    },
  };
}

type StatRow = { name: string; period: string; value: string | number; updated_at: Date };
type RankRow = { player_id: string; value: string | number; updated_at: Date; display_name: string | null };

/**
 * Stats in PostgreSQL. A change of the definitions takes the owner's definitions lock exclusively; a write
 * takes it shared, then its player's lock: a write decided under definitions that are being replaced either
 * lands before the replacement (and is removed by it) or sees the new definitions and is refused.
 */
export function createPostgresStatsStore(pool: Pool, schema: string): StatsStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.player_stats`;
  const definitionsTable = `${schema}.stat_definitions`;
  const namesTable = `${schema}.leaderboard_names`;
  const definitionsLock = (ownerId: string) => `stat-definitions\n${ownerId}`;
  const toStatValue = (row: StatRow): StatValue => ({ name: row.name, period: row.period, value: Number(row.value), updatedAt: iso(row.updated_at) });
  // Player ids compare by bytes, as SQLite and the memory store compare them.
  const ranked = (direction: "DESC" | "ASC") =>
    `SELECT s.player_id, s.value, s.updated_at, n.display_name FROM ${table} s
     LEFT JOIN ${namesTable} n ON n.owner_id = s.owner_id AND n.player_id = s.player_id
     WHERE s.owner_id = $1 AND s.entity_id = '' AND s.name = $2 AND s.period = $3
     ORDER BY s.value ${direction}, s.updated_at, s.player_id COLLATE "C" LIMIT $4 OFFSET $5`;
  // Who is ahead, as two ranges of the ranking index, each counted no further than `within` ($5): a better value,
  // then the same value reached earlier (or at the same moment by a lower player id, by bytes). One condition
  // with OR would be a scan of the whole table.
  const ahead = (beats: ">" | "<") =>
    `WITH me AS (
       SELECT value, updated_at FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = '' AND name = $3 AND period = $4
     )
     SELECT me.value, ((
       SELECT COUNT(*) FROM (
         SELECT 1 FROM ${table} s WHERE s.owner_id = $1 AND s.entity_id = '' AND s.name = $3 AND s.period = $4
         AND s.value ${beats} me.value
         LIMIT $5
       ) better
     ) + (
       SELECT COUNT(*) FROM (
         SELECT 1 FROM ${table} s WHERE s.owner_id = $1 AND s.entity_id = '' AND s.name = $3 AND s.period = $4
         AND s.value = me.value AND (s.updated_at, s.player_id COLLATE "C") < (me.updated_at, $2::text COLLATE "C")
         LIMIT $5
       ) earlier
     ))::int AS ahead FROM me`;
  const top = { desc: ranked("DESC"), asc: ranked("ASC") };
  const position = { desc: ahead(">"), asc: ahead("<") };
  // A board of entities: values of registered entities of one type only, joined to the registry for what each is.
  const rankedEntities = (direction: "DESC" | "ASC") =>
    `SELECT s.entity_id, e.type, e.name, s.player_id, s.value, s.updated_at, n.display_name FROM ${table} s
     JOIN ${schema}.player_entities e ON e.owner_id = s.owner_id AND e.player_id = s.player_id AND e.entity_id = s.entity_id AND e.type = $4
     LEFT JOIN ${namesTable} n ON n.owner_id = s.owner_id AND n.player_id = s.player_id
     WHERE s.owner_id = $1 AND s.entity_id <> '' AND s.name = $2 AND s.period = $3
     ORDER BY s.value ${direction}, s.updated_at, s.entity_id COLLATE "C" LIMIT $5 OFFSET $6`;
  const topOfEntities = { desc: rankedEntities("DESC"), asc: rankedEntities("ASC") };

  return {
    async getDefinitions(ownerId) {
      const result = await pool.query(`SELECT definitions FROM ${definitionsTable} WHERE owner_id = $1`, [ownerId]);
      return (result.rows[0]?.definitions as string | undefined) ?? null;
    },
    async setDefinitions(ownerId, definitions, keep, expected) {
      return transaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [definitionsLock(ownerId)]);
        if (expected !== undefined) {
          const stored = await client.query(`SELECT definitions FROM ${definitionsTable} WHERE owner_id = $1`, [ownerId]);
          if (((stored.rows[0]?.definitions as string | undefined) ?? null) !== expected) return false;
        }
        if (definitions === null) {
          await client.query(`DELETE FROM ${definitionsTable} WHERE owner_id = $1`, [ownerId]);
        } else {
          await client.query(
            `INSERT INTO ${definitionsTable} (owner_id, definitions, updated_at) VALUES ($1, $2, NOW())
             ON CONFLICT (owner_id) DO UPDATE SET definitions = EXCLUDED.definitions, updated_at = EXCLUDED.updated_at`,
            [ownerId, definitions]
          );
        }
        await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND NOT (name = ANY($2::text[]))`, [ownerId, keep]);
        return true;
      });
    },
    async list(ownerId, playerId, entityId = PLAYER_ENTITY) {
      const result = await pool.query(
        `SELECT name, period, value, updated_at FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3
         ORDER BY name COLLATE "C", period COLLATE "C"`,
        [ownerId, playerId, entityId]
      );
      return result.rows.map(toStatValue);
    },
    async entities(ownerId, playerId) {
      return entitiesOf(pool, table, ownerId, playerId);
    },
    async apply(ownerId, playerId, writes, options, entityId = PLAYER_ENTITY): Promise<StatApplyResult> {
      const { at, definitions, newDefinitions, history, generation, writeId } = options;
      if (new Set(writes.map((w) => w.name)).size !== writes.length) throw new Error("apply needs distinct names");
      // A fixed number of round trips however many writes: one read, one upsert, one prune.
      return transaction(pool, async (client): Promise<StatApplyResult> => {
        // A write that creates stats changes the definitions, so it takes their lock as a change of them does.
        await writePrelude(client, schema, [
          { lock: definitionsLock(ownerId), shared: newDefinitions === undefined },
          playerStep("stats", ownerId, playerId),
          { fence: options, ownerId },
          { registry: options, ownerId, playerId, entityId },
        ]);
        const stored = await client.query(`SELECT definitions FROM ${definitionsTable} WHERE owner_id = $1`, [ownerId]);
        if (((stored.rows[0]?.definitions as string | undefined) ?? null) !== definitions) return { ok: false, reason: "definitions_changed" };

        const names = writes.map((w) => w.name);
        const current = await client.query(
          `SELECT name, period, value, updated_at, generation FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3
           AND (name, period) IN (SELECT * FROM unnest($4::text[], $5::text[]))`,
          [ownerId, playerId, entityId, names, writes.map((w) => w.period)]
        );
        // Another generation's value is no value to build on (`WriteFence`): a sum, max or min starts over.
        const own = (current.rows as (StatRow & { generation: string })[]).filter((row) => generation === undefined || row.generation === generation);
        const rows = new Map<string, StatValue>(own.map((row) => [row.name, toStatValue(row)]));
        const planned = [];
        for (const [index, w] of writes.entries()) {
          const row = rows.get(w.name) ?? null;
          const next = applyWrite(w, row ? row.value : null);
          if ("refused" in next) return { ok: false, reason: next.refused, index };
          planned.push({ w, next, row });
        }

        // A record that cannot be written throws, and the transaction takes everything back with it.
        for (const record of history?.records ?? []) await appendConfigRecord(client, schema, ownerId, record, history?.keep ?? 0);

        if (newDefinitions !== undefined) {
          await client.query(
            `INSERT INTO ${definitionsTable} (owner_id, definitions, updated_at) VALUES ($1, $2, NOW())
             ON CONFLICT (owner_id) DO UPDATE SET definitions = EXCLUDED.definitions, updated_at = EXCLUDED.updated_at`,
            [ownerId, newDefinitions]
          );
        }
        const changed = planned.filter((p) => p.next.changed);
        if (changed.length > 0) {
          await client.query(
            `INSERT INTO ${table} (owner_id, player_id, entity_id, name, period, value, updated_at, generation, write_id)
             SELECT $1, $2, $3, s.name, s.period, s.value, $7, COALESCE($8, ''), COALESCE($9, '')
             FROM unnest($4::text[], $5::text[], $6::bigint[]) AS s(name, period, value)
             ON CONFLICT (owner_id, player_id, entity_id, name, period) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at,
               generation = COALESCE($8, ${table}.generation), write_id = COALESCE($9, ${table}.write_id)`,
            [
              ownerId,
              playerId,
              entityId,
              changed.map((p) => p.w.name),
              changed.map((p) => p.w.period),
              changed.map((p) => String(p.next.value)),
              at,
              generation ?? null,
              writeId ?? null,
            ]
          );
        }
        const kept = writes.flatMap((w) => w.keep.map((period) => [w.name, period]));
        await client.query(
          `DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND name = ANY($4::text[])
           AND (name, period) NOT IN (SELECT * FROM unnest($5::text[], $6::text[]))`,
          [ownerId, playerId, entityId, names, kept.map((k) => k[0]), kept.map((k) => k[1])]
        );
        return {
          ok: true,
          values: planned.map(({ w, next, row }) => ({
            name: w.name,
            period: w.period,
            value: next.value,
            updatedAt: next.changed || !row ? at : row.updatedAt,
          })),
        };
      });
    },
    async top(ownerId, name, period, { order, limit, offset }) {
      const result = await pool.query(top[order], [ownerId, name, period, limit, offset]);
      return (result.rows as RankRow[]).map((row) => ({
        playerId: row.player_id,
        value: Number(row.value),
        updatedAt: iso(row.updated_at),
        displayName: row.display_name,
      }));
    },
    async topEntities(ownerId, name, period, type, { order, limit, offset }) {
      const result = await pool.query(topOfEntities[order], [ownerId, name, period, type, limit, offset]);
      type Row = RankRow & { entity_id: string; type: string; name: string };
      return (result.rows as Row[]).map((row) => ({
        entityId: row.entity_id,
        type: row.type,
        name: row.name,
        playerId: row.player_id,
        value: Number(row.value),
        updatedAt: iso(row.updated_at),
        displayName: row.display_name,
      }));
    },
    async deleteEntity(ownerId, playerId, entityId) {
      if (entityId === PLAYER_ENTITY) return;
      await transaction(pool, async (client) => {
        await lockPlayer(client, "stats", ownerId, playerId);
        await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3`, [ownerId, playerId, entityId]);
      });
    },
    async position(ownerId, playerId, name, period, order, within) {
      const result = await pool.query(position[order], [ownerId, playerId, name, period, within]);
      const row = result.rows[0] as { value: string | number; ahead: number } | undefined;
      return row ? { rank: row.ahead >= within ? null : row.ahead + 1, value: Number(row.value) } : null;
    },
    async valuesOf(ownerId, name, period, playerIds) {
      if (playerIds.length === 0) return [];
      const result = await pool.query(
        `SELECT s.player_id, s.value, s.updated_at, n.display_name FROM ${table} s
         LEFT JOIN ${namesTable} n ON n.owner_id = s.owner_id AND n.player_id = s.player_id
         WHERE s.owner_id = $1 AND s.entity_id = '' AND s.name = $2 AND s.period = $3 AND s.player_id = ANY($4::text[])`,
        [ownerId, name, period, playerIds.slice(0, MAX_RANKED_PLAYERS)]
      );
      return (result.rows as RankRow[]).map((row) => ({
        playerId: row.player_id,
        value: Number(row.value),
        updatedAt: iso(row.updated_at),
        displayName: row.display_name,
      }));
    },
    async getDisplayName(ownerId, playerId) {
      const result = await pool.query(`SELECT display_name FROM ${namesTable} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
      return (result.rows[0]?.display_name as string | undefined) ?? null;
    },
    async getDisplayNames(ownerId, playerIds) {
      if (playerIds.length === 0) return {};
      const result = await pool.query(`SELECT player_id, display_name FROM ${namesTable} WHERE owner_id = $1 AND player_id = ANY($2::text[])`, [
        ownerId,
        playerIds.slice(0, MAX_RANKED_PLAYERS),
      ]);
      return Object.fromEntries((result.rows as { player_id: string; display_name: string }[]).map((row) => [row.player_id, row.display_name]));
    },
    async hasDisplayName(ownerId, playerId, displayName, sessionTag) {
      const result = await pool.query(
        `SELECT 1 FROM ${namesTable} WHERE owner_id = $1 AND player_id = $2 AND display_name = $3 AND session_tag = $4`,
        [ownerId, playerId, displayName, sessionTag]
      );
      return result.rows.length > 0;
    },
    async setDisplayName(ownerId, playerId, displayName, sessionTag, fence = {}) {
      // Unchanged (the usual case, every request of a session) writes nothing, and says so.
      const upsert = (db: Pool | PoolClient) =>
        db.query(
          `INSERT INTO ${namesTable} (owner_id, player_id, display_name, session_tag) VALUES ($1, $2, $3, $4)
           ON CONFLICT (owner_id, player_id) DO UPDATE SET display_name = EXCLUDED.display_name, session_tag = EXCLUDED.session_tag
           WHERE ${namesTable}.display_name IS DISTINCT FROM EXCLUDED.display_name OR ${namesTable}.session_tag IS DISTINCT FROM EXCLUDED.session_tag`,
          [ownerId, playerId, displayName, sessionTag]
        );
      if (fence.subject === undefined) return ((await upsert(pool)).rowCount ?? 0) > 0;
      return transaction(pool, async (client) => {
        await checkFence(client, schema, ownerId, fence);
        return ((await upsert(client)).rowCount ?? 0) > 0;
      });
    },
    async deleteAll(ownerId, playerId, deletion) {
      await transaction(pool, async (client) => {
        await lockPlayer(client, "stats", ownerId, playerId);
        await checkDeletion(client, schema, deletion);
        await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
        await client.query(`DELETE FROM ${namesTable} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
      });
    },
    async deleteWrittenBy(ownerId, playerId, writeId, entityId = PLAYER_ENTITY) {
      await transaction(pool, async (client) => {
        await lockPlayer(client, "stats", ownerId, playerId);
        await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND write_id = $4`, [
          ownerId,
          playerId,
          entityId,
          writeId,
        ]);
      });
    },
    async deleteDisplayName(ownerId, playerId, only) {
      if (only === undefined) {
        await pool.query(`DELETE FROM ${namesTable} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
      } else {
        await pool.query(`DELETE FROM ${namesTable} WHERE owner_id = $1 AND player_id = $2 AND display_name = $3 AND session_tag = $4`, [
          ownerId,
          playerId,
          only.displayName,
          only.sessionTag,
        ]);
      }
    },
  };
}

type InventoryRow = {
  item: string;
  count: string | number;
  updated_at: Date;
  expires_at: Date | null;
  held: string | number;
  held_until: Date | null;
  generation: string;
  write_id: string;
};

/** A stack as listed: the held fields only while some of it is held from a trade (as stored). */
function stackOf(row: InventoryRow): InventoryStack {
  const stack: InventoryStack = { item: row.item, count: Number(row.count), updatedAt: iso(row.updated_at), expiresAt: row.expires_at === null ? null : iso(row.expires_at) };
  return Number(row.held) > 0 && row.held_until !== null ? { ...stack, held: Number(row.held), heldUntil: iso(row.held_until) } : stack;
}
type InventoryHistoryRow = {
  id: string;
  at: Date;
  actor: string;
  op: string;
  item: string;
  delta: string;
  count: string;
  expires_at: Date | null;
  ref: string | null;
  instance: string | null;
};
type InstanceRow = { id: string; item: string; data: string; version: number; bound: boolean; created_at: Date; held_until: Date | null };

function instanceOf(row: InstanceRow): InventoryInstance {
  const instance: InventoryInstance = { id: row.id, data: row.data, version: Number(row.version), bound: row.bound === true, createdAt: iso(row.created_at) };
  return row.held_until === null ? instance : { ...instance, heldUntil: iso(row.held_until) };
}

type TradeRow = {
  id: string;
  from_id: string;
  to_id: string;
  give: string;
  want: string;
  state: string;
  created_at: Date;
  expires_at: Date;
  settled_at: Date | null;
  generation: string;
};

/** An offer as stored, its state as it reads at `at` when given (`expired` once its time is over). */
function tradeOf(row: TradeRow, at?: string): TradeOffer {
  const offer: TradeOffer = {
    id: row.id,
    from: row.from_id,
    to: row.to_id,
    give: JSON.parse(row.give) as TradeLine[],
    want: JSON.parse(row.want) as TradeLine[],
    state: row.state as TradeState,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    settledAt: row.settled_at === null ? null : iso(row.settled_at),
  };
  return at === undefined ? offer : { ...offer, state: tradeStateAt(offer, at) };
}

/** Each stack with the instances of its item from `rows` (one holder's, in order), the ones in `always` even when none. */
function withInstances(stacks: InventoryStack[], rows: InstanceRow[], always: ReadonlySet<string> = new Set()): InventoryStack[] {
  const byItem = new Map<string, InventoryInstance[]>();
  for (const row of rows) byItem.set(row.item, [...(byItem.get(row.item) ?? []), instanceOf(row)]);
  return stacks.map((s) => (byItem.has(s.item) || always.has(s.item) ? { ...s, instances: byItem.get(s.item) ?? [] } : s));
}

/**
 * Inventories in PostgreSQL. A change of the catalog takes the owner's catalog lock exclusively; a change of an
 * inventory takes it shared, then the root player's lock, so one root's changes run one at a time (two purchases
 * never both see the same gold, nor pass a purchase limit together) and a change decided under a catalog being
 * replaced either lands before the replacement (and is removed by it) or sees the new catalog and is refused.
 */
/** Payment settings in PostgreSQL: a replacement locks its row (or the owner's provider) for its read and write. */
export function createPostgresPaymentSettingsStore(pool: Pool, schema: string): PaymentSettingsStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.payment_settings`;
  const columns = "provider, enabled, settings, secrets, webhook_id, updated_at";
  type Row = { provider: string; enabled: boolean; settings: string; secrets: string; webhook_id: string; updated_at: Date };
  const of = (row: Row): PaymentSettingsRecord => ({
    provider: row.provider,
    enabled: row.enabled,
    settings: JSON.parse(row.settings) as Record<string, string>,
    secrets: row.secrets,
    webhookId: row.webhook_id,
    updatedAt: iso(row.updated_at),
  });
  const one = async (db: Pool | PoolClient, ownerId: string, provider: string) => {
    const row = (await db.query(`SELECT ${columns} FROM ${table} WHERE owner_id = $1 AND provider = $2`, [ownerId, provider])).rows[0] as Row | undefined;
    return row ? of(row) : null;
  };
  return {
    async list(ownerId) {
      const result = await pool.query(`SELECT ${columns} FROM ${table} WHERE owner_id = $1 ORDER BY provider COLLATE "C"`, [ownerId]);
      return (result.rows as Row[]).map(of);
    },
    async get(ownerId, provider) {
      return one(pool, ownerId, provider);
    },
    async put(ownerId, record, { webhookId, at, expected }) {
      return transaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`payment-settings\n${ownerId}\n${record.provider}`]);
        if (expected !== undefined && ((await one(client, ownerId, record.provider))?.secrets ?? null) !== expected) return null;
        await client.query(
          `INSERT INTO ${table} (owner_id, provider, enabled, settings, secrets, webhook_id, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (owner_id, provider) DO UPDATE SET enabled = EXCLUDED.enabled, settings = EXCLUDED.settings, secrets = EXCLUDED.secrets,
             updated_at = EXCLUDED.updated_at`,
          [ownerId, record.provider, record.enabled, JSON.stringify(record.settings), record.secrets, webhookId, at]
        );
        return one(client, ownerId, record.provider);
      });
    },
    async delete(ownerId, provider) {
      return ((await pool.query(`DELETE FROM ${table} WHERE owner_id = $1 AND provider = $2`, [ownerId, provider])).rowCount ?? 0) > 0;
    },
    async findWebhook(webhookId) {
      const row = (await pool.query(`SELECT owner_id, provider FROM ${table} WHERE webhook_id = $1`, [webhookId])).rows[0] as { owner_id: string; provider: string } | undefined;
      return row ? { ownerId: row.owner_id, provider: row.provider } : null;
    },
  };
}

/** Cloud code settings in PostgreSQL: a replacement locks the owner for its read and write. */
export function createPostgresFunctionSettingsStore(pool: Pool, schema: string): FunctionSettingsStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const table = `${schema}.function_settings`;
  type Row = {
    registry: string | null;
    signing_keys: string;
    deploy_trust: string | null;
    hosted_versions: string | null;
    secrets: string | null;
    hosting: string | null;
    revision: string | number;
    updated_at: Date;
  };
  const of = (row: Row): FunctionSettingsRecord => ({
    registry: row.registry,
    signingKeys: row.signing_keys,
    deployTrust: row.deploy_trust,
    hostedVersions: row.hosted_versions,
    secrets: row.secrets,
    hosting: row.hosting,
    revision: Number(row.revision),
    updatedAt: iso(row.updated_at),
  });
  const one = async (db: Pool | PoolClient, ownerId: string) => {
    const row = (
      await db.query(
        `SELECT registry, signing_keys, deploy_trust, hosted_versions, secrets, hosting, revision, updated_at FROM ${table} WHERE owner_id = $1`,
        [ownerId]
      )
    ).rows[0] as Row | undefined;
    return row ? of(row) : null;
  };
  return {
    async get(ownerId) {
      return one(pool, ownerId);
    },
    async put(ownerId, record, { at, expected }) {
      return transaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`function-settings\n${ownerId}`]);
        const current = await one(client, ownerId);
        if ((current?.revision ?? null) !== expected) return null;
        await client.query(
          `INSERT INTO ${table} (owner_id, registry, signing_keys, deploy_trust, hosted_versions, secrets, hosting, revision, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (owner_id) DO UPDATE SET registry = EXCLUDED.registry, signing_keys = EXCLUDED.signing_keys,
             deploy_trust = EXCLUDED.deploy_trust, hosted_versions = EXCLUDED.hosted_versions, secrets = EXCLUDED.secrets,
             hosting = EXCLUDED.hosting, revision = EXCLUDED.revision, updated_at = EXCLUDED.updated_at`,
          [
            ownerId,
            record.registry,
            record.signingKeys,
            record.deployTrust,
            record.hostedVersions,
            record.secrets,
            record.hosting,
            (current?.revision ?? 0) + 1,
            at,
          ]
        );
        return one(client, ownerId);
      });
    },
    async delete(ownerId) {
      return ((await pool.query(`DELETE FROM ${table} WHERE owner_id = $1`, [ownerId])).rowCount ?? 0) > 0;
    },
    async hostedOwners() {
      const { rows } = await pool.query(`SELECT owner_id FROM ${table} WHERE hosted_versions IS NOT NULL OR hosted_pending_at IS NOT NULL`);
      return rows.map((row: { owner_id: string }) => row.owner_id);
    },
    async hostedOwnersChangedSince(since) {
      const { rows } = await pool.query(`SELECT owner_id FROM ${table} WHERE hosted_versions IS NOT NULL AND updated_at >= $1`, [since]);
      return rows.map((row: { owner_id: string }) => row.owner_id);
    },
    async markHostedPending(ownerId, at) {
      // The note before, read in the same statement as the change: the row is locked by the update.
      const { rows } = await pool.query(
        `UPDATE ${table} AS t SET hosted_pending_at = $2 FROM (SELECT owner_id, hosted_pending_at FROM ${table} WHERE owner_id = $1 FOR UPDATE) AS before
         WHERE t.owner_id = before.owner_id RETURNING before.hosted_pending_at`,
        [ownerId, at]
      );
      const before = (rows[0] as { hosted_pending_at: Date | null } | undefined)?.hosted_pending_at ?? null;
      return before === null ? null : iso(before);
    },
    async hostedPending(ownerId) {
      const row = (await pool.query(`SELECT hosted_pending_at FROM ${table} WHERE owner_id = $1`, [ownerId])).rows[0] as { hosted_pending_at: Date | null } | undefined;
      return row?.hosted_pending_at ? iso(row.hosted_pending_at) : null;
    },
    async clearHostedPending(ownerId, only) {
      if (only === undefined) await pool.query(`UPDATE ${table} SET hosted_pending_at = NULL WHERE owner_id = $1`, [ownerId]);
      else await pool.query(`UPDATE ${table} SET hosted_pending_at = NULL WHERE owner_id = $1 AND hosted_pending_at = $2`, [ownerId, only]);
    },
  };
}

export function createPostgresInventoryStore(pool: Pool, schema: string, options: { transactionMark?: TransactionMarker } = {}): InventoryStore {
  if (!SCHEMA_RE.test(schema)) throw new Error(`Invalid schema name ${JSON.stringify(schema)}`);
  const markOf = options.transactionMark ?? TEST_TRANSACTION_MARKER;
  const marksTable = `${schema}.payment_transaction_marks`;
  /**
   * Whether the transaction is used outside the owner's orders: the owner's own mark (written before marks were per
   * project), the project ledger's mark, or an order of another scope of the project (`transactionLedgerOf`, the scope
   * compared exactly with `starts_with`, never LIKE). Read under `transactionLock`, after the owner's own order.
   */
  const isMarked = async (db: Pool | PoolClient, ownerId: string, provider: string, transactionId: string) => {
    const ledger = transactionLedgerOf(ownerId);
    const result = await db.query(
      `SELECT 1 FROM ${marksTable} WHERE provider = $2 AND ((owner_id = $1 AND mark = $3) OR (owner_id = $4 AND mark = $5))
       UNION ALL
       SELECT 1 FROM ${ordersTable} WHERE $6::text IS NOT NULL AND provider = $2 AND transaction_id = $7 AND owner_id <> $1 AND starts_with(owner_id, $6::text)
       LIMIT 1`,
      [ownerId, provider, markOf(ownerId, provider, transactionId), ledger.key, markOf(ledger.key, provider, transactionId), ledger.prefix, transactionId]
    );
    return result.rows.length > 0;
  };
  /** The mark of a transaction as written now: under the project's ledger (`transactionLedgerOf`). */
  const insertMark = (client: PoolClient, ownerId: string, provider: string, transactionId: string) => {
    const { key } = transactionLedgerOf(ownerId);
    return client.query(`INSERT INTO ${marksTable} (owner_id, provider, mark) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [key, provider, markOf(key, provider, transactionId)]);
  };
  /**
   * The lock every grant, payment and early refund of one store transaction takes, per project (not per scope), so
   * two scopes' redeems of one receipt meet: the second reads the first's order.
   */
  const transactionLock = (client: PoolClient, ownerId: string, provider: string, transactionId: string) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`payment-transaction\n${transactionLedgerOf(ownerId).key}\n${provider}\n${transactionId}`]);
  const table = `${schema}.player_inventory`;
  const historyTable = `${schema}.player_inventory_history`;
  const countsTable = `${schema}.player_purchase_counts`;
  const instancesTable = `${schema}.player_item_instances`;
  const claimsTable = `${schema}.player_season_claims`;
  const definitionsTable = `${schema}.item_definitions`;
  const instanceColumns = "id, item, data, version, bound, created_at, held_until";
  const definitionsLock = (ownerId: string) => `item-definitions\n${ownerId}`;
  const stored = async (db: Pool | PoolClient, ownerId: string) =>
    ((await db.query(`SELECT definitions FROM ${definitionsTable} WHERE owner_id = $1`, [ownerId])).rows[0]?.definitions as string | undefined) ?? null;
  /**
   * Prunes the history of each holder (`players[i]`, `entities[i]`) of the owner to its newest MAX_INVENTORY_HISTORY
   * entries within INVENTORY_HISTORY_DAYS of `at`: one statement, each holder through its own index range.
   */
  const prune = (client: PoolClient, ownerId: string, players: string[], entities: string[], at: string) =>
    client.query(
      `DELETE FROM ${historyTable} h USING (
         SELECT x.player_id, x.entity_id, COALESCE((
           SELECT id FROM ${historyTable} n WHERE n.owner_id = $1 AND n.player_id = x.player_id AND n.entity_id = x.entity_id
           ORDER BY id DESC OFFSET ${MAX_INVENTORY_HISTORY} LIMIT 1), -1) AS oldest_gone
         FROM unnest($2::text[], $3::text[]) AS x(player_id, entity_id)
       ) t
       WHERE h.owner_id = $1 AND h.player_id = t.player_id AND h.entity_id = t.entity_id AND (h.at < $4 OR h.id <= t.oldest_gone)`,
      [ownerId, players, entities, historyCutoff(at, INVENTORY_HISTORY_DAYS)]
    );

  // Payment orders: by id within the owner, by the player's index, by transaction (unique per owner and provider).
  const ordersTable = `${schema}.player_orders`;
  const orderColumns =
    "id, player_id, provider, product, quantity, state, transaction_id, store_ref, sandbox, paid_amount, paid_currency, granted, owed, created_at, updated_at, generation, write_id, asked, problem";
  type OrderRow = {
    id: string;
    player_id: string;
    provider: string;
    product: string;
    quantity: number;
    state: OrderState;
    transaction_id: string | null;
    store_ref: string | null;
    sandbox: boolean;
    paid_amount: string | null;
    paid_currency: string | null;
    granted: string;
    owed: string;
    created_at: Date;
    updated_at: Date;
    generation: string;
    write_id: string;
    asked: string | null;
    problem: string | null;
  };
  const orderOf = (row: OrderRow): StoredOrder => ({
    id: row.id,
    provider: row.provider,
    product: row.product,
    quantity: Number(row.quantity),
    state: row.state,
    transactionId: row.transaction_id,
    storeRef: row.store_ref,
    sandbox: row.sandbox,
    paid: row.paid_amount === null || row.paid_currency === null ? null : { amount: Number(row.paid_amount), currency: row.paid_currency },
    granted: JSON.parse(row.granted) as OrderLine[],
    owed: JSON.parse(row.owed) as OrderLine[],
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    playerId: row.player_id,
    asked: row.asked,
    problem: row.problem,
    generation: row.generation,
    writeId: row.write_id,
  });
  const readOrder = async (db: Pool | PoolClient, ownerId: string, key: { id: string } | { provider: string; transactionId: string }) => {
    const result =
      "id" in key
        ? await db.query(`SELECT ${orderColumns} FROM ${ordersTable} WHERE owner_id = $1 AND id = $2`, [ownerId, key.id])
        : await db.query(`SELECT ${orderColumns} FROM ${ordersTable} WHERE owner_id = $1 AND provider = $2 AND transaction_id = $3`, [ownerId, key.provider, key.transactionId]);
    const row = result.rows[0] as OrderRow | undefined;
    return row ? orderOf(row) : null;
  };
  const putOrder = (client: PoolClient, ownerId: string, o: StoredOrder) =>
    client.query(
      `INSERT INTO ${ordersTable} (owner_id, ${orderColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
       ON CONFLICT (owner_id, id) DO UPDATE SET state = EXCLUDED.state, transaction_id = EXCLUDED.transaction_id, store_ref = EXCLUDED.store_ref,
         sandbox = EXCLUDED.sandbox, paid_amount = EXCLUDED.paid_amount, paid_currency = EXCLUDED.paid_currency, granted = EXCLUDED.granted,
         owed = EXCLUDED.owed, updated_at = EXCLUDED.updated_at, generation = EXCLUDED.generation, write_id = EXCLUDED.write_id,
         asked = EXCLUDED.asked, problem = EXCLUDED.problem`,
      [
        ownerId, o.id, o.playerId, o.provider, o.product, o.quantity, o.state, o.transactionId, o.storeRef, o.sandbox,
        o.paid === null ? null : String(o.paid.amount), o.paid?.currency ?? null, JSON.stringify(o.granted), JSON.stringify(o.owed),
        o.createdAt, o.updatedAt, o.generation, o.writeId, o.asked, o.problem,
      ]
    );
  // An owner's orders (`ordersOf`), a state read at the time ($3: `ORDER_PENDING_MS` before it). The paid ones, few among
  // many, have an index and a statement of their own.
  const orderFilter = `owner_id = $1
       AND ($2::text IS NULL OR CASE WHEN state = 'pending' AND created_at <= $3::timestamptz THEN 'failed' ELSE state END = $2::text)
       AND ($4::text IS NULL OR provider = $4::text) AND ($5::text IS NULL OR transaction_id = $5::text) AND ($6::text IS NULL OR player_id = $6::text)
       AND ($7::timestamptz IS NULL OR created_at < $7::timestamptz OR created_at = $7::timestamptz AND id COLLATE "C" < $8::text COLLATE "C")
     ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT $9`;
  const ownerOrders = `SELECT ${orderColumns} FROM ${ordersTable} WHERE ${orderFilter}`;
  const ownerPaidOrders = `SELECT ${orderColumns} FROM ${ordersTable} WHERE state = 'paid' AND ${orderFilter}`;
  /** A write of `generation` that finds an order of the player of a newer one is late (`WriteFence`). */
  const ordersNotLate = async (client: PoolClient, ownerId: string, playerId: string, generation: string | undefined) => {
    if (generation === undefined) return;
    const newest = await client.query(
      `SELECT generation FROM ${ordersTable} WHERE owner_id = $1 AND player_id = $2 ORDER BY length(generation) DESC, generation COLLATE "C" DESC LIMIT 1`,
      [ownerId, playerId]
    );
    const found = newest.rows[0]?.generation as string | undefined;
    if (found !== undefined && isNewerGeneration(found, generation)) throw new FencedError();
  };

  const calendarsTable = `${schema}.season_calendars`;
  const storedSeasons = async (db: Pool | PoolClient, ownerId: string) =>
    ((await db.query(`SELECT calendar FROM ${calendarsTable} WHERE owner_id = $1`, [ownerId])).rows[0]?.calendar as string | undefined) ?? null;

  // Trades. Every read of an offer is under its owner; a player's are found by either side's index.
  const tradesTable = `${schema}.player_trades`;
  const tradeCountsTable = `${schema}.player_trade_counts`;
  const friendsTable = `${schema}.player_friends`;
  const keptTable = `${schema}.player_blocks_kept`;
  const tradeColumns = "id, from_id, to_id, give, want, state, created_at, expires_at, settled_at, generation";
  /**
   * The receiver's own block of the sender: the one thing that hides an offer from its receiver. (The sender's block
   * of the receiver cancels their offers instead, `endOffers`, so it reads as a cancel.)
   */
  const receiverBlocks = (t: string) =>
    `EXISTS (SELECT 1 FROM ${friendsTable} b WHERE b.owner_id = ${t}.owner_id AND b.player_id = ${t}.to_id AND b.other_id = ${t}.from_id
       AND b.state = 'blocked')`;
  /**
   * A trade's locks: the catalog's lock shared (like any change of an inventory), both players' inventory locks and
   * then both players' friend locks, each in sorted order, so two trades between the same players, either way, never
   * wait on each other in a circle; then both fences, in sorted order, as a friend change takes them.
   */
  async function lockTrade(client: PoolClient, ownerId: string, players: string[], fences: WriteFence[]): Promise<void> {
    const sorted = [...new Set(players)].sort();
    const checked = [...fences].sort((a, b) => ((a.subject ?? "") < (b.subject ?? "") ? -1 : 1));
    // In one round trip, in the order they were taken one by one: the catalog's lock shared, every player's inventory
    // lock sorted, then their friend locks sorted, then the fences sorted.
    await writePrelude(client, schema, [
      { lock: definitionsLock(ownerId), shared: true },
      ...sorted.map((id) => playerStep("inventory", ownerId, id)),
      ...sorted.map((id) => playerStep("friends", ownerId, id)),
      ...checked.map((fence) => ({ fence, ownerId })),
    ]);
  }
  const stateOf = async (client: PoolClient, ownerId: string, playerId: string, otherId: string) =>
    ((await client.query(`SELECT state FROM ${friendsTable} WHERE owner_id = $1 AND player_id = $2 AND other_id = $3`, [ownerId, playerId, otherId])).rows[0]
      ?.state as string | undefined) ?? null;
  /** Whether the two may trade now: mutual friends for `friends`; never with a block either way. */
  const mayTrade = async (client: PoolClient, ownerId: string, a: string, b: string, rules: TradeRules) => {
    const [ab, ba] = [await stateOf(client, ownerId, a, b), await stateOf(client, ownerId, b, a)];
    if (ab === "blocked" || ba === "blocked") return false;
    return rules.with === "anyone" || (ab === "friends" && ba === "friends");
  };
  /**
   * The blocker's kept block of `subject` becomes a block row of `blocked` again, without a write id, and ends the
   * rest between the two as a block does (the blocker's offers to them are cancelled at `at`): what a friend write
   * does for the id's new account (under both friend locks).
   */
  const bringBack = async (client: PoolClient, ownerId: string, blocker: string, blocked: string, subject: string, at: string) => {
    const back = await client.query(`DELETE FROM ${keptTable} WHERE owner_id = $1 AND player_id = $2 AND subject = $3 RETURNING since`, [ownerId, blocker, subject]);
    if (back.rows.length === 0) return;
    await client.query(
      `INSERT INTO ${friendsTable} (owner_id, player_id, other_id, state, since, write_id, following_since) VALUES ($1, $2, $3, 'blocked', $4, '', NULL)
       ON CONFLICT (owner_id, player_id, other_id) DO UPDATE SET state = 'blocked', since = EXCLUDED.since, write_id = '', following_since = NULL`,
      [ownerId, blocker, blocked, back.rows[0].since]
    );
    await client.query(`DELETE FROM ${friendsTable} WHERE owner_id = $1 AND player_id = $2 AND other_id = $3 AND state <> 'blocked'`, [ownerId, blocked, blocker]);
    await endOffers(client, schema, ownerId, blocker, blocked, { at });
  };
  /**
   * Each player's offers settled or expired `TRADE_KEEP_DAYS` ago, and their sent ones beyond the newest
   * `MAX_SETTLED_OFFERS_KEPT`: run by every trade write for both its players, so spam stays bounded wherever it lands.
   */
  // A row another transaction holds is skipped (the next write prunes it): two prunes of rows naming the same
  // players, under different players' locks, never wait on each other.
  const pruneTrades = async (client: PoolClient, ownerId: string, players: string[], at: string) => {
    await client.query(
      `DELETE FROM ${tradesTable} WHERE owner_id = $1 AND id IN (
         SELECT id FROM ${tradesTable} WHERE owner_id = $1 AND (from_id = ANY($2::text[]) OR to_id = ANY($2::text[]))
           AND COALESCE(settled_at, expires_at) < $3 FOR UPDATE SKIP LOCKED)`,
      [ownerId, players, historyCutoff(at, TRADE_KEEP_DAYS)]
    );
    for (const player of players) {
      await client.query(
        `DELETE FROM ${tradesTable} WHERE owner_id = $1 AND id IN (
           SELECT id FROM ${tradesTable} WHERE owner_id = $1 AND from_id = $2 AND (state NOT IN ('open', 'pending_approval') OR expires_at <= $3)
           ORDER BY COALESCE(settled_at, expires_at) DESC, id COLLATE "C" DESC OFFSET ${MAX_SETTLED_OFFERS_KEPT} FOR UPDATE SKIP LOCKED)`,
        [ownerId, player, at]
      );
    }
  };
  /** Whether the receiver sees an offer: they did not block its sender, and an open one is among their newest MAX_RECEIVED_OFFERS. */
  const seenBy = async (client: PoolClient, ownerId: string, row: TradeRow, at: string, state = tradeStateAt(tradeOf(row), at)) => {
    if ((await stateOf(client, ownerId, row.to_id, row.from_id)) === "blocked") return false;
    if (state !== "open") return true;
    // Counted no further than MAX_RECEIVED_OFFERS, however many there are.
    const newer = await client.query(
      `SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM ${tradesTable} t WHERE t.owner_id = $1 AND t.to_id = $2 AND t.state = 'open' AND t.expires_at > $3
         AND (t.created_at > $4 OR (t.created_at = $4 AND t.id COLLATE "C" > $5)) AND NOT ${receiverBlocks("t")} LIMIT ${MAX_RECEIVED_OFFERS}) n`,
      [ownerId, row.to_id, at, row.created_at, row.id]
    );
    return (newer.rows[0].n as number) < MAX_RECEIVED_OFFERS;
  };
  /** One player's side of a trade as stored, of their generation only (`TradeHolding`). */
  const holdingOf = async (client: PoolClient, ownerId: string, playerId: string, generation: string | undefined, offer: Pick<TradeOffer, "give" | "want">, day: string): Promise<TradeHolding> => {
    const ours = (row: { generation: string }) => generation === undefined || row.generation === generation;
    const lines = [...offer.give, ...offer.want];
    const ids = [...new Set(lines.flatMap((l) => ("instance" in l ? [l.instance] : [])))];
    type Named = { id: string; item: string; version: number; generation: string; bound: boolean; held_until: Date | null; data: string };
    const instances = ((
      await client.query(
        `SELECT id, item, version, generation, bound, held_until, data FROM ${instancesTable}
         WHERE owner_id = $1 AND player_id = $2 AND entity_id = '' AND id = ANY($3::text[])`,
        [ownerId, playerId, ids]
      )
    ).rows as Named[]).filter(ours);
    const names = [...new Set([...lines.flatMap((l) => ("amount" in l ? [l.item] : [])), ...instances.map((i) => i.item)])];
    const stacks = ((
      await client.query(`SELECT item, count, held, held_until, generation FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = '' AND item = ANY($3::text[])`, [
        ownerId,
        playerId,
        names,
      ])
    ).rows as InventoryRow[]).filter(ours);
    const sent = ((
      await client.query(`SELECT item, day, amount, generation FROM ${tradeCountsTable} WHERE owner_id = $1 AND player_id = $2 AND item = ANY($3::text[])`, [
        ownerId,
        playerId,
        names,
      ])
    ).rows as { item: string; day: string; amount: string; generation: string }[]).filter((r) => ours(r) && r.day === day);
    const count = await client.query(
      `SELECT COUNT(*)::int AS n FROM ${instancesTable} WHERE owner_id = $1 AND player_id = $2 AND entity_id = '' AND ($3::text IS NULL OR generation = $3::text)`,
      [ownerId, playerId, generation ?? null]
    );
    return {
      stacks: new Map(stacks.map((r) => [r.item, { count: Number(r.count), held: Number(r.held), heldUntil: r.held_until === null ? null : iso(r.held_until) }])),
      instances: new Map(
        instances.map((i) => [i.id, { item: i.item, version: Number(i.version), bound: i.bound === true, heldUntil: i.held_until === null ? null : iso(i.held_until), data: i.data }])
      ),
      instanceCount: count.rows[0].n as number,
      sentToday: new Map(sent.map((r) => [r.item, Number(r.amount)])),
    };
  };
  /** Writes one side of a planned trade: its stacks, the instances it receives (from `other`), its history and its daily counts. */
  const writeSide = async (
    client: PoolClient,
    ownerId: string,
    playerId: string,
    other: string,
    side: TradeSidePlan,
    received: { id: string; heldUntil: string | null }[],
    fence: WriteFence,
    at: string,
    actor: "player" | "server",
    day: string
  ) => {
    const generation = fence.generation ?? null;
    const writeId = fence.writeId ?? null;
    const kept = side.stacks.filter((s) => s.count > 0);
    const emptied = side.stacks.filter((s) => s.count === 0).map((s) => s.item);
    if (kept.length > 0) {
      await client.query(
        `INSERT INTO ${table} (owner_id, player_id, entity_id, item, count, updated_at, expires_at, generation, write_id, held, held_until)
         SELECT $1, $2, '', s.item, s.count, $5, NULL, COALESCE($6, ''), COALESCE($7, ''), s.held, s.held_until
         FROM unnest($3::text[], $4::bigint[], $8::bigint[], $9::timestamptz[]) AS s(item, count, held, held_until)
         ON CONFLICT (owner_id, player_id, entity_id, item) DO UPDATE SET count = EXCLUDED.count, updated_at = EXCLUDED.updated_at,
           expires_at = NULL, generation = COALESCE($6, ${table}.generation), write_id = COALESCE($7, ${table}.write_id),
           held = EXCLUDED.held, held_until = EXCLUDED.held_until`,
        [
          ownerId,
          playerId,
          kept.map((s) => s.item),
          kept.map((s) => String(s.count)),
          at,
          generation,
          writeId,
          kept.map((s) => String(s.held)),
          kept.map((s) => s.heldUntil),
        ]
      );
    }
    if (emptied.length > 0) {
      await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = '' AND item = ANY($3::text[])`, [ownerId, playerId, emptied]);
    }
    if (generation !== null) {
      // A stack's instances of an older generation are none of this one's: they go before this side's arrive.
      // Never a newer one's (`isNewerGeneration`: longer, or of one length greater).
      await client.query(
        `DELETE FROM ${instancesTable} WHERE owner_id = $1 AND player_id = $2 AND entity_id = '' AND item = ANY($3::text[])
           AND (length(generation) < length($4) OR (length(generation) = length($4) AND generation COLLATE "C" < $4))`,
        [ownerId, playerId, side.stacks.map((s) => s.item), generation]
      );
    }
    if (received.length > 0) {
      // An instance changes hands with its id, data and version: its row moves to this player.
      await client.query(
        `UPDATE ${instancesTable} i SET player_id = $2, generation = COALESCE($5, ''), write_id = COALESCE($6, ''), held_until = m.held_until
         FROM unnest($4::text[], $7::timestamptz[]) AS m(id, held_until)
         WHERE i.owner_id = $1 AND i.player_id = $3 AND i.entity_id = '' AND i.id = m.id`,
        [ownerId, playerId, other, received.map((r) => r.id), generation, writeId, received.map((r) => r.heldUntil)]
      );
    }
    const h = side.history;
    if (h.length > 0) {
      await client.query(
        `INSERT INTO ${historyTable} (owner_id, player_id, entity_id, at, actor, op, item, delta, count, expires_at, ref, generation, write_id, instance)
         SELECT $1, $2, '', $3, $4, e.op, e.item, e.delta, e.count, NULL, e.ref, COALESCE($5, ''), COALESCE($6, ''), e.instance
         FROM unnest($7::text[], $8::text[], $9::bigint[], $10::bigint[], $11::text[], $12::text[]) WITH ORDINALITY AS e(op, item, delta, count, ref, instance, n)
         ORDER BY e.n`,
        [
          ownerId,
          playerId,
          at,
          actor,
          generation,
          writeId,
          h.map((e) => e.op),
          h.map((e) => e.item),
          h.map((e) => String(e.delta)),
          h.map((e) => String(e.count)),
          h.map((e) => e.ref),
          h.map((e) => e.instance),
        ]
      );
    }
    if (side.sent.length > 0) {
      await client.query(
        `INSERT INTO ${tradeCountsTable} (owner_id, player_id, item, day, amount, generation, write_id)
         SELECT $1, $2, s.item, $4, s.amount, COALESCE($6, ''), COALESCE($7, '') FROM unnest($3::text[], $5::bigint[]) AS s(item, amount)
         ON CONFLICT (owner_id, player_id, item) DO UPDATE SET day = EXCLUDED.day, amount = EXCLUDED.amount,
           generation = EXCLUDED.generation, write_id = EXCLUDED.write_id`,
        [ownerId, playerId, side.sent.map((s) => s.item), day, side.sent.map((s) => String(s.amount)), generation, writeId]
      );
    }
    await prune(client, ownerId, [playerId], [PLAYER_ENTITY], at);
  };

  return {
    async offerTrade(ownerId, offer, options) {
      const { rules } = options;
      return transaction(pool, async (client): Promise<TradeOfferResult> => {
        // The sender's inventory (their open offers, what they give) and both friend sides (blocks, a kept block).
        await lockTrade(client, ownerId, [offer.from, offer.to], [options]);
        if ((await stored(client, ownerId)) !== options.definitions) return { ok: false, reason: "definitions_changed" };
        // The sender is the id's player dealing with the receiver: the receiver's kept block of them comes back.
        if (options.subject !== undefined) await bringBack(client, ownerId, offer.to, offer.from, options.subject, offer.createdAt);
        // Only the sender's own side refuses: their block, or not being friends. The receiver's block hides it instead.
        if ((await stateOf(client, ownerId, offer.from, offer.to)) === "blocked") return { ok: false, reason: "trade_refused" };
        if (rules.with === "friends" && !(await mayTrade(client, ownerId, offer.from, offer.to, rules))) return { ok: false, reason: "trade_refused" };
        // The sender's open offers: in all, and to this receiver.
        const open = await client.query(
          `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE to_id = $5)::int AS pair FROM ${tradesTable}
           WHERE owner_id = $1 AND from_id = $2 AND state IN ('open', 'pending_approval')
             AND expires_at > $3 AND ($4::text IS NULL OR generation = $4::text)`,
          [ownerId, offer.from, offer.createdAt, options.generation ?? null, offer.to]
        );
        if ((open.rows[0].n as number) >= rules.maxOpenOffers) return { ok: false, reason: "open_offer_limit" };
        if ((open.rows[0].pair as number) >= rules.maxOffersPerPair) return { ok: false, reason: "pair_offer_limit" };
        const side = await holdingOf(client, ownerId, offer.from, options.generation, { give: offer.give, want: [] }, rules.day);
        const give = offeredLines(offer.give, side, rules, offer.createdAt);
        if (!give) return { ok: false, reason: "trade_unavailable" };
        await client.query(
          `INSERT INTO ${tradesTable} (owner_id, id, from_id, to_id, give, want, state, created_at, expires_at, settled_at, generation, write_id, offer_write_id)
           VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8, NULL, $9, $10, $10)`,
          [ownerId, offer.id, offer.from, offer.to, JSON.stringify(give), JSON.stringify(offer.want), offer.createdAt, offer.expiresAt, options.generation ?? "", options.writeId ?? ""]
        );
        await pruneTrades(client, ownerId, [offer.from, offer.to], offer.createdAt);
        return { ok: true, offer: { ...offer, give, state: "open", settledAt: null } };
      });
    },
    async findTrade(ownerId, id) {
      const row = (await pool.query(`SELECT ${tradeColumns} FROM ${tradesTable} WHERE owner_id = $1 AND id = $2`, [ownerId, id])).rows[0] as TradeRow | undefined;
      return row ? tradeOf(row) : null;
    },
    async trades(ownerId, playerId, { at, settled, all }) {
      const order = `ORDER BY t.created_at DESC, t.id COLLATE "C" DESC`;
      const outgoing = await pool.query(
        `SELECT ${tradeColumns} FROM ${tradesTable} t WHERE t.owner_id = $1 AND t.from_id = $2 AND t.state IN ('open', 'pending_approval') AND t.expires_at > $3 ${order}`,
        [ownerId, playerId, at]
      );
      // With `all` (the export), every offer naming the player. Otherwise only what their own block leaves: every one
      // waiting for approval (they accepted it), and only the newest MAX_RECEIVED_OFFERS open ones, read no further.
      const live = `t.owner_id = $1 AND t.to_id = $2 AND t.expires_at > $3`;
      const incoming = await pool.query(
        all
          ? `SELECT ${tradeColumns} FROM ${tradesTable} t WHERE ${live} AND t.state IN ('open', 'pending_approval') ${order}`
          : `SELECT * FROM (
               (SELECT ${tradeColumns} FROM ${tradesTable} t WHERE ${live} AND t.state = 'pending_approval' AND NOT ${receiverBlocks("t")})
               UNION ALL
               (SELECT ${tradeColumns} FROM ${tradesTable} t WHERE ${live} AND t.state = 'open' AND NOT ${receiverBlocks("t")} ${order} LIMIT ${MAX_RECEIVED_OFFERS})
             ) t ${order}`,
        [ownerId, playerId, at]
      );
      // The newest settled ones: the newest of each side, each read through its own index, then merged.
      const ended = "COALESCE(t.settled_at, t.expires_at)";
      const settledOrder = `ORDER BY ended DESC, id COLLATE "C" DESC LIMIT $4`;
      const over = `(t.state NOT IN ('open', 'pending_approval') OR t.expires_at <= $3)`;
      const rest = await pool.query(
        `SELECT * FROM (
           (SELECT ${tradeColumns}, ${ended} AS ended FROM ${tradesTable} t WHERE t.owner_id = $1 AND t.from_id = $2 AND ${over}
            ORDER BY ${ended} DESC, t.id COLLATE "C" DESC LIMIT $4)
           UNION ALL
           (SELECT ${tradeColumns}, ${ended} AS ended FROM ${tradesTable} t WHERE t.owner_id = $1 AND t.to_id = $2 AND ${over}
              ${all ? "" : `AND (t.state = 'done' OR NOT ${receiverBlocks("t")})`}
            ORDER BY ${ended} DESC, t.id COLLATE "C" DESC LIMIT $4)
         ) t ${settledOrder}`,
        [ownerId, playerId, at, all ? null : settled]
      );
      return {
        incoming: (incoming.rows as TradeRow[]).map((r) => tradeOf(r, at)),
        outgoing: (outgoing.rows as TradeRow[]).map((r) => tradeOf(r, at)),
        settled: (rest.rows as TradeRow[]).map((r) => tradeOf(r, at)),
      };
    },
    async settleTrade(ownerId, id, options) {
      const { rules, at } = options;
      const select = `SELECT ${tradeColumns} FROM ${tradesTable} WHERE owner_id = $1 AND id = $2`;
      // Whose it is, to take their locks: an offer's two players never change.
      const found = (await pool.query(select, [ownerId, id])).rows[0] as TradeRow | undefined;
      if (!found) return { ok: false, reason: "not_found" };
      return transaction(pool, async (client): Promise<TradeSettleResult> => {
        await lockTrade(client, ownerId, [found.from_id, found.to_id], [options, options.other]);
        if ((await stored(client, ownerId)) !== options.definitions) return { ok: false, reason: "definitions_changed" };
        const row = (await client.query(`${select} FOR UPDATE`, [ownerId, id])).rows[0] as TradeRow | undefined;
        if (!row) return { ok: false, reason: "not_found" };
        // An offer of an account deleted since is none to accept (its deletion removed it; this one was late).
        if (options.other.generation !== undefined && row.generation !== options.other.generation) return { ok: false, reason: "not_found" };
        let state = tradeStateAt(tradeOf(row), at);
        if (options.as !== null) {
          if (row.to_id !== options.as) return { ok: false, reason: "not_found" };
          // The receiver is the id's player dealing with the sender: the sender's kept block of them comes back, and
          // cancels the sender's offers to them (this one too) as any block of theirs does.
          if (options.subject !== undefined) {
            await bringBack(client, ownerId, row.from_id, row.to_id, options.subject, at);
            state = tradeStateAt(tradeOf((await client.query(select, [ownerId, id])).rows[0] as TradeRow), at);
          }
          if (!(await seenBy(client, ownerId, row, at, state))) return { ok: false, reason: "not_found" };
          if (state !== "open") return { ok: false, reason: "trade_closed", state };
        } else if (state !== "pending_approval") {
          return { ok: false, reason: "trade_closed", state };
        }
        if (!(await mayTrade(client, ownerId, row.from_id, row.to_id, rules))) return { ok: false, reason: "trade_refused" };
        const offer = tradeOf(row);
        const from = await holdingOf(client, ownerId, row.from_id, options.other.generation, offer, rules.day);
        const to = await holdingOf(client, ownerId, row.to_id, options.generation, offer, rules.day);
        const plan = planTrade(offer, from, to, rules, at);
        if (!plan.ok) return plan;
        const setState = (state: string, settledAt: string | null) =>
          client.query(`UPDATE ${tradesTable} SET state = $3, settled_at = $4, write_id = COALESCE($5, write_id) WHERE owner_id = $1 AND id = $2`, [
            ownerId,
            id,
            state,
            settledAt,
            options.writeId ?? null,
          ]);
        if (options.approval && options.as !== null) {
          // It waits its own window from the accept, never only what was left of the offer's time.
          const expiresAt = approvalExpiry(at, rules);
          await client.query(
            `UPDATE ${tradesTable} SET state = 'pending_approval', expires_at = $3, write_id = COALESCE($4, write_id) WHERE owner_id = $1 AND id = $2`,
            [ownerId, id, expiresAt, options.writeId ?? null]
          );
          await pruneTrades(client, ownerId, [row.from_id, row.to_id], at);
          return { ok: true, offer: { ...offer, state: "pending_approval", expiresAt } };
        }
        const actor = options.as === null ? "server" : "player";
        const receivedBy = (side: "from" | "to") => plan.moves.filter((m) => m.to === side);
        await writeSide(client, ownerId, row.from_id, row.to_id, plan.from, receivedBy("from"), options.other, at, actor, rules.day);
        await writeSide(client, ownerId, row.to_id, row.from_id, plan.to, receivedBy("to"), options, at, actor, rules.day);
        await setState("done", at);
        await pruneTrades(client, ownerId, [row.from_id, row.to_id], at);
        return { ok: true, offer: { ...offer, state: "done", settledAt: at } };
      });
    },
    async endTrade(ownerId, id, options) {
      const { at } = options;
      return transaction(pool, async (client): Promise<TradeEndResult> => {
        await checkFence(client, schema, ownerId, options);
        const row = (await client.query(`SELECT ${tradeColumns} FROM ${tradesTable} WHERE owner_id = $1 AND id = $2 FOR UPDATE`, [ownerId, id])).rows[0] as
          | TradeRow
          | undefined;
        if (!row) return { ok: false, reason: "not_found" };
        const state = tradeStateAt(tradeOf(row), at);
        let ended: "cancelled" | "declined";
        if (options.as === null) {
          if (state !== "pending_approval") return { ok: false, reason: "trade_closed", state };
          ended = "declined";
        } else if (row.from_id === options.as) {
          if (options.generation !== undefined && row.generation !== options.generation) return { ok: false, reason: "not_found" };
          ended = "cancelled";
        } else if (row.to_id === options.as && (await seenBy(client, ownerId, row, at))) {
          ended = "declined";
        } else {
          return { ok: false, reason: "not_found" };
        }
        if (state !== "open" && state !== "pending_approval") return { ok: false, reason: "trade_closed", state };
        await client.query(`UPDATE ${tradesTable} SET state = $3, settled_at = $4, write_id = COALESCE($5, write_id) WHERE owner_id = $1 AND id = $2`, [
          ownerId,
          id,
          ended,
          at,
          options.writeId ?? null,
        ]);
        await pruneTrades(client, ownerId, [row.from_id, row.to_id], at);
        return { ok: true, offer: { ...tradeOf(row), state: ended, settledAt: at } };
      });
    },
    async tradeCounts(ownerId, playerId) {
      const result = await pool.query(`SELECT item, day, amount FROM ${tradeCountsTable} WHERE owner_id = $1 AND player_id = $2 ORDER BY item COLLATE "C"`, [
        ownerId,
        playerId,
      ]);
      return (result.rows as { item: string; day: string; amount: string }[]).map((r) => ({ item: r.item, day: r.day, amount: Number(r.amount) }));
    },
    async getDefinitions(ownerId) {
      return stored(pool, ownerId);
    },
    async getSeasons(ownerId) {
      return storedSeasons(pool, ownerId);
    },
    async setSeasons(ownerId, calendar, { expected, definitions, moves, pruned }) {
      return transaction(pool, async (client) => {
        // The catalog's lock, exclusively: no change of an inventory, nor of the catalog, runs alongside.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [definitionsLock(ownerId)]);
        if ((await storedSeasons(client, ownerId)) !== expected || (await stored(client, ownerId)) !== definitions) return false;
        if (calendar === null) {
          await client.query(`DELETE FROM ${calendarsTable} WHERE owner_id = $1`, [ownerId]);
        } else {
          await client.query(
            `INSERT INTO ${calendarsTable} (owner_id, calendar, updated_at) VALUES ($1, $2, NOW())
             ON CONFLICT (owner_id) DO UPDATE SET calendar = EXCLUDED.calendar, updated_at = EXCLUDED.updated_at`,
            [ownerId, calendar]
          );
        }
        // A season's end moved: every pass of it held, of every holder of the owner, runs until the new end.
        for (const { items, from, to } of moves) {
          await client.query(`UPDATE ${table} SET expires_at = $4 WHERE owner_id = $1 AND item = ANY($2::text[]) AND expires_at = $3`, [ownerId, items, from, to]);
        }
        // Seasons removed once their claims closed: every claim of them, of every holder of the owner, goes.
        if (pruned.length > 0) await client.query(`DELETE FROM ${claimsTable} WHERE owner_id = $1 AND season = ANY($2::text[])`, [ownerId, pruned]);
        return true;
      });
    },
    async setDefinitions(ownerId, definitions, stacks, expected, at = new Date().toISOString()) {
      return transaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [definitionsLock(ownerId)]);
        if (expected !== undefined && (await stored(client, ownerId)) !== expected) return false;
        if (definitions === null) {
          await client.query(`DELETE FROM ${definitionsTable} WHERE owner_id = $1`, [ownerId]);
        } else {
          await client.query(
            `INSERT INTO ${definitionsTable} (owner_id, definitions, updated_at) VALUES ($1, $2, NOW())
             ON CONFLICT (owner_id) DO UPDATE SET definitions = EXCLUDED.definitions, updated_at = EXCLUDED.updated_at`,
            [ownerId, definitions]
          );
        }
        // Named items go through the (owner_id, item) indexes, while the exclusive catalog lock is held: no scan of
        // the owner's stacks, and no statement at all when nothing goes. Only a catalog nobody could read names
        // what stays instead, and looks at every stack of the owner.
        const keep = "keepOnly" in stacks;
        const items = keep ? stacks.keepOnly : stacks.remove;
        if (!keep && items.length === 0) return true;
        const removed = keep ? "NOT (item = ANY($2::text[]))" : "item = ANY($2::text[])";
        // What a stack held is recorded from the rows this statement deletes, so a row a deletion of the player took
        // first is never recorded under them. A timed one's delta is the whole seconds it had left; an instanced
        // one is recorded one entry per instance it deletes, naming it.
        const recorded = await client.query(
          `WITH gone AS (
             DELETE FROM ${table} WHERE owner_id = $1 AND ${removed}
             RETURNING player_id, entity_id, item, count, expires_at, generation
           ), gone_instances AS (
             DELETE FROM ${instancesTable} WHERE owner_id = $1 AND ${removed}
             RETURNING player_id, entity_id, item, id, generation
           ), entries AS (
             SELECT g.player_id, g.entity_id, g.item, g.generation, NULL::text AS instance,
               CASE WHEN g.expires_at IS NULL THEN -g.count ELSE -(FLOOR(EXTRACT(EPOCH FROM (g.expires_at - $3::timestamptz)))::bigint) END AS delta
             FROM gone g WHERE (g.expires_at IS NULL OR g.expires_at > $3::timestamptz)
               AND NOT EXISTS (SELECT 1 FROM gone_instances i WHERE i.player_id = g.player_id AND i.entity_id = g.entity_id AND i.item = g.item)
             UNION ALL
             SELECT player_id, entity_id, item, generation, id, -1 FROM gone_instances
           ), recorded AS (
             INSERT INTO ${historyTable} (owner_id, player_id, entity_id, at, actor, op, item, delta, count, expires_at, ref, generation, write_id, instance)
             SELECT $1, player_id, entity_id, $3::timestamptz, 'admin', 'removed', item, delta, 0, NULL, NULL, generation, '', instance
             FROM entries
             ORDER BY player_id COLLATE "C", entity_id COLLATE "C", item COLLATE "C", instance COLLATE "C" NULLS FIRST
             RETURNING player_id, entity_id
           )
           SELECT DISTINCT player_id, entity_id FROM recorded`,
          [ownerId, items, at]
        );
        await client.query(`DELETE FROM ${countsTable} WHERE owner_id = $1 AND ${removed}`, [ownerId, items]);
        const holders = recorded.rows as { player_id: string; entity_id: string }[];
        if (holders.length > 0) await prune(client, ownerId, holders.map((h) => h.player_id), holders.map((h) => h.entity_id), at);
        return true;
      });
    },
    async list(ownerId, playerId, entityId = PLAYER_ENTITY) {
      // Stacks and instances from one snapshot: a change committed between the two reads would otherwise answer a
      // stack's count with another moment's instances. Read only, so it waits on no lock and holds none.
      return transaction(pool, async (client) => {
        await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
        const result = await client.query(
          `SELECT item, count, updated_at, expires_at, held, held_until FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 ORDER BY item COLLATE "C"`,
          [ownerId, playerId, entityId]
        );
        const stacks = (result.rows as InventoryRow[]).map(stackOf);
        const units = await client.query(
          `SELECT ${instanceColumns} FROM ${instancesTable} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3
           ORDER BY item COLLATE "C", created_at, id COLLATE "C"`,
          [ownerId, playerId, entityId]
        );
        return withInstances(stacks, units.rows as InstanceRow[]);
      });
    },
    async entities(ownerId, playerId) {
      const result = await pool.query(
        `SELECT entity_id COLLATE "C" AS entity_id FROM ${table} WHERE owner_id = $1 AND player_id = $2
         UNION SELECT entity_id COLLATE "C" FROM ${historyTable} WHERE owner_id = $1 AND player_id = $2
         UNION SELECT entity_id COLLATE "C" FROM ${countsTable} WHERE owner_id = $1 AND player_id = $2
         UNION SELECT entity_id COLLATE "C" FROM ${claimsTable} WHERE owner_id = $1 AND player_id = $2
         ORDER BY 1`,
        [ownerId, playerId]
      );
      return result.rows.map((row: { entity_id: string }) => row.entity_id);
    },
    async apply(ownerId, playerId, given, options, entityId = PLAYER_ENTITY): Promise<InventoryApplyResult> {
      const { at, definitions, generation, writeId, actor, claim } = options;
      if (claim && given.length > 0) throw new Error("a claim decides its own operations");
      // A fixed number of round trips however many operations.
      return transaction(pool, async (client): Promise<InventoryApplyResult> => {
        await writePrelude(client, schema, [
          { lock: definitionsLock(ownerId), shared: true },
          playerStep("inventory", ownerId, playerId),
          { fence: options, ownerId },
          { registry: options, ownerId, playerId, entityId },
        ]);
        if ((await stored(client, ownerId)) !== definitions) return { ok: false, reason: "definitions_changed" };
        if (options.seasons !== undefined && (await storedSeasons(client, ownerId)) !== options.seasons) return { ok: false, reason: "definitions_changed" };
        // Another generation's stack, purchase count, instance or claim is none to build on (`WriteFence`): it counts as nothing.
        const ours = (row: { generation: string }) => generation === undefined || row.generation === generation;
        // One of a newer generation means this write is late: the id was deleted, and its new account wrote since.
        const notLate = <T extends { generation: string }>(found: T[]): T[] => {
          if (generation !== undefined && found.some((r) => isNewerGeneration(r.generation, generation))) throw new FencedError();
          return found;
        };
        let operations = given;
        let records: SeasonTierClaim[] | undefined;
        if (claim) {
          // What is left to claim, decided against the claims and the pass under the root's lock: never claimed twice.
          const rows = notLate(
            (
              await client.query(
                `SELECT tier, track, generation FROM ${claimsTable} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND season = $4`,
                [ownerId, playerId, entityId, claim.season]
              )
            ).rows as { tier: number; track: SeasonTrack; generation: string }[]
          );
          const pass = notLate(
            (
              await client.query(
                `SELECT expires_at, generation FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND item = $4`,
                [ownerId, playerId, entityId, claim.pass.item]
              )
            ).rows as { expires_at: Date | null; generation: string }[]
          ).find(ours);
          const expiresAt = pass?.expires_at ? iso(pass.expires_at) : null;
          const claimed = new Set(rows.filter(ours).map((r) => claimKey(Number(r.tier), r.track)));
          const decided = decideClaim(claim, claimed, passHeld(expiresAt, at, claim.pass.endsAt));
          if (!("ok" in decided)) {
            const { refused, ...rest } = decided;
            return { ok: false, reason: refused, ...rest } as InventoryApplyResult;
          }
          if (decided.records.length === 0) return { ok: true, stacks: [], claimed: [] };
          operations = decided.operations;
          records = decided.records;
        }
        // An order and its grant (or a refund and what it takes back): decided under the player's lock, and for a
        // store transaction under that transaction's own lock too, so two players' redeems of one receipt (each under
        // its own player's lock) still meet. The unique index stays the last word.
        const step = orderStepOf(options);
        let orderWrite: ((history: InventoryHistoryDraft[]) => StoredOrder) | undefined;
        if (step) {
          if (entityId !== PLAYER_ENTITY || claim) throw new Error("an order is the player's own, and no claim");
          const id = orderIdOf(step);
          const byId = id === null ? null : await readOrder(client, ownerId, { id });
          const keys = orderKeys(step, byId);
          let byTransaction: StoredOrder | null = null;
          let marked = false;
          if (keys.transaction) {
            const { provider, transactionId } = keys.transaction;
            await transactionLock(client, ownerId, provider, transactionId);
            byTransaction = await readOrder(client, ownerId, { provider, transactionId });
            // Read after the orders: a deletion that commits in between leaves either its order or its mark.
            if (!byTransaction) marked = await isMarked(client, ownerId, provider, transactionId);
          }
          const bought =
            keys.product === null
              ? 0
              : Number(
                  (
                    await client.query(
                      `SELECT COALESCE(SUM(quantity), 0)::bigint AS n FROM ${ordersTable} WHERE owner_id = $1 AND player_id = $2 AND product = $3
                       AND state IN ('paid', 'granted', 'refunded') AND ($4::text IS NULL OR generation = $4::text)`,
                      [ownerId, playerId, keys.product, generation ?? null]
                    )
                  ).rows[0].n
                );
          const plan = planOrder(step, { byId, byTransaction, marked, bought }, { playerId, at, operations, limit: options.productLimit, generation, writeId });
          if ("refused" in plan) return plan.refused;
          operations = plan.operations;
          orderWrite = plan.write;
        }
        checkDistinctItems(operations);
        const named = instancesNamedBy(operations);
        const limited = operations.flatMap((o) => (o.op !== "update" && o.purchaseLimit ? [o.item] : []));
        // Instances named, under this holder only: an id is never looked up across holders.
        type Named = { id: string; item: string; version: number; generation: string; held_until: Date | null };
        const found =
          named.ids.length === 0
            ? []
            : notLate(
                (
                  await client.query(
                    `SELECT id, item, version, generation, held_until FROM ${instancesTable}
                     WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND id = ANY($4::text[])`,
                    [ownerId, playerId, entityId, named.ids]
                  )
                ).rows as Named[]
              ).filter(ours);
        const touched = [...new Set([...itemsTouchedBy(operations), ...found.map((i) => i.item)])];
        const held = named.creates
          ? Number(
              (
                await client.query(
                  `SELECT COUNT(*)::int AS n FROM ${instancesTable}
                   WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND ($4::text IS NULL OR generation = $4::text)`,
                  [ownerId, playerId, entityId, generation ?? null]
                )
              ).rows[0].n
            )
          : 0;
        const current = await client.query(
          `SELECT item, count, updated_at, expires_at, held, held_until, generation, write_id FROM ${table}
           WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND item = ANY($4::text[])`,
          [ownerId, playerId, entityId, touched]
        );
        const own = new Map(notLate(current.rows as InventoryRow[]).filter(ours).map((row) => [row.item, row]));
        const bought =
          limited.length === 0
            ? []
            : notLate(
                (
                  await client.query(
                    `SELECT item, period, count, generation FROM ${countsTable}
                     WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND item = ANY($4::text[])`,
                    [ownerId, playerId, entityId, limited]
                  )
                ).rows as { item: string; period: string; count: string; generation: string }[]
              ).filter(ours);
        const result = applyInventory(
          operations,
          new Map(
            [...own].map(([item, row]) => [
              item,
              {
                count: Number(row.count),
                expiresAt: row.expires_at === null ? null : iso(row.expires_at),
                held: Number(row.held),
                heldUntil: row.held_until === null ? null : iso(row.held_until),
              },
            ])
          ),
          at,
          new Map(bought.map((row) => [row.item, { period: row.period, count: Number(row.count) }])),
          { found: new Map(found.map((i) => [i.id, { item: i.item, version: Number(i.version), heldUntil: i.held_until === null ? null : iso(i.held_until) }])), count: held },
          undefined,
          { player: actor === "player" }
        );
        if (!("ok" in result)) {
          const { refused, ...rest } = result;
          return { ok: false, reason: refused, ...rest } as InventoryApplyResult;
        }
        // A paid rename, in this transaction: refused, it rolls back with everything else.
        if (options.rename) {
          if (entityId !== PLAYER_ENTITY || claim || step) throw new Error("a paid rename is paid from the player's own inventory, with no claim or order");
          const { entityId: renamed, name, naming } = options.rename;
          if (!(await renameEntity(client, schema, ownerId, playerId, renamed, name, { generation, writeId }, naming))) throw new EntityGoneError();
        }
        // What ran out long enough ago goes with this write; a run-out item it touches is written again below.
        await client.query(
          `DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND expires_at IS NOT NULL AND expires_at <= $4`,
          [ownerId, playerId, entityId, runOutCutoff(at)]
        );
        const changed = result.counts.filter((c) => c.changed);
        const kept = changed.filter((c) => c.after > 0);
        const emptied = changed.filter((c) => c.after === 0).map((c) => c.item);
        if (kept.length > 0) {
          // What is still held keeps its time; once nothing is, the time goes too.
          const heldUntil = (c: (typeof kept)[number]) => {
            const until = own.get(c.item)?.held_until;
            return c.held > 0 && until ? iso(until) : null;
          };
          // Stamped with this write's generation and id; an unfenced write keeps the ones the row had.
          await client.query(
            `INSERT INTO ${table} (owner_id, player_id, entity_id, item, count, updated_at, expires_at, generation, write_id, held, held_until)
             SELECT $1, $2, $3, s.item, s.count, $6, s.expires_at, COALESCE($7, ''), COALESCE($8, ''), s.held, s.held_until
             FROM unnest($4::text[], $5::bigint[], $9::timestamptz[], $10::bigint[], $11::timestamptz[]) AS s(item, count, expires_at, held, held_until)
             ON CONFLICT (owner_id, player_id, entity_id, item) DO UPDATE SET count = EXCLUDED.count, updated_at = EXCLUDED.updated_at,
               expires_at = EXCLUDED.expires_at, generation = COALESCE($7, ${table}.generation), write_id = COALESCE($8, ${table}.write_id),
               held = EXCLUDED.held, held_until = EXCLUDED.held_until`,
            [
              ownerId,
              playerId,
              entityId,
              kept.map((c) => c.item),
              kept.map((c) => String(c.after)),
              at,
              generation ?? null,
              writeId ?? null,
              kept.map((c) => c.expiresAt),
              kept.map((c) => String(heldUntil(c) === null ? 0 : c.held)),
              kept.map(heldUntil),
            ]
          );
        }
        if (emptied.length > 0) {
          await client.query(`DELETE FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND item = ANY($4::text[])`, [
            ownerId,
            playerId,
            entityId,
            emptied,
          ]);
        }
        if (result.purchases.length > 0) {
          await client.query(
            `INSERT INTO ${countsTable} (owner_id, player_id, entity_id, item, period, count, updated_at, generation, write_id)
             SELECT $1, $2, $3, s.item, s.period, s.count, $7, COALESCE($8, ''), COALESCE($9, '')
             FROM unnest($4::text[], $5::text[], $6::bigint[]) AS s(item, period, count)
             ON CONFLICT (owner_id, player_id, entity_id, item) DO UPDATE SET period = EXCLUDED.period, count = EXCLUDED.count,
               updated_at = EXCLUDED.updated_at, generation = EXCLUDED.generation, write_id = EXCLUDED.write_id`,
            [
              ownerId,
              playerId,
              entityId,
              result.purchases.map((p) => p.item),
              result.purchases.map((p) => p.period),
              result.purchases.map((p) => String(p.count)),
              at,
              generation ?? null,
              writeId ?? null,
            ]
          );
        }
        const changes = result.instances;
        if (generation !== undefined && changes.items.length > 0) {
          // A stack's instances of an older generation are none of this one's: they go when it writes the stack. Never a
          // newer one's (`isNewerGeneration`: longer, or of one length greater): a write that finds those was refused.
          await client.query(
            `DELETE FROM ${instancesTable} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND item = ANY($4::text[])
               AND (length(generation) < length($5) OR (length(generation) = length($5) AND generation COLLATE "C" < $5))`,
            [ownerId, playerId, entityId, changes.items, generation]
          );
        }
        if (changes.consumed.length > 0) {
          await client.query(`DELETE FROM ${instancesTable} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND id = ANY($4::text[])`, [
            ownerId,
            playerId,
            entityId,
            changes.consumed,
          ]);
        }
        if (changes.created.length > 0) {
          const c = changes.created;
          // Stamped with this write; an unfenced write takes its stack's generation.
          await client.query(
            `INSERT INTO ${instancesTable} (owner_id, player_id, entity_id, id, item, data, version, bound, created_at, generation, write_id)
             SELECT $1, $2, $3, n.id, n.item, n.data, 1, FALSE, $7, n.generation, COALESCE($8, '')
             FROM unnest($4::text[], $5::text[], $6::text[], $9::text[]) AS n(id, item, data, generation)`,
            [
              ownerId,
              playerId,
              entityId,
              c.map((i) => i.id),
              c.map((i) => i.item),
              c.map((i) => i.data),
              at,
              writeId ?? null,
              c.map((i) => generation ?? own.get(i.item)?.generation ?? ""),
            ]
          );
        }
        if (changes.updated.length > 0) {
          const u = changes.updated;
          await client.query(
            `UPDATE ${instancesTable} i SET data = COALESCE(c.data, i.data), bound = COALESCE(c.bound, i.bound), version = c.version,
               generation = COALESCE($8, i.generation), write_id = COALESCE($9, i.write_id)
             FROM unnest($4::text[], $5::text[], $6::boolean[], $7::int[]) AS c(id, data, bound, version)
             WHERE i.owner_id = $1 AND i.player_id = $2 AND i.entity_id = $3 AND i.id = c.id`,
            [
              ownerId,
              playerId,
              entityId,
              u.map((x) => x.id),
              u.map((x) => x.data ?? null),
              u.map((x) => x.bound ?? null),
              u.map((x) => x.version),
              generation ?? null,
              writeId ?? null,
            ]
          );
          // An update changes the stack, not its count: the row is stamped with the write, so it goes with that write.
          await client.query(
            `UPDATE ${table} SET generation = COALESCE($5, generation), write_id = COALESCE($6, write_id)
             WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND item = ANY($4::text[])`,
            [ownerId, playerId, entityId, changes.updatedItems, generation ?? null, writeId ?? null]
          );
        }
        if (result.history.length > 0) {
          const h = result.history;
          await client.query(
            `INSERT INTO ${historyTable} (owner_id, player_id, entity_id, at, actor, op, item, delta, count, expires_at, ref, generation, write_id, instance)
             SELECT $1, $2, $3, $4, $5, e.op, e.item, e.delta, e.count, e.expires_at, e.ref, COALESCE($6, ''), COALESCE($7, ''), e.instance
             FROM unnest($8::text[], $9::text[], $10::bigint[], $11::bigint[], $12::timestamptz[], $13::text[], $14::text[])
               WITH ORDINALITY AS e(op, item, delta, count, expires_at, ref, instance, n)
             ORDER BY e.n`,
            [
              ownerId,
              playerId,
              entityId,
              at,
              actor,
              generation ?? null,
              writeId ?? null,
              h.map((e) => e.op),
              h.map((e) => e.item),
              h.map((e) => String(e.delta)),
              h.map((e) => String(e.count)),
              h.map((e) => e.expiresAt),
              h.map((e) => e.ref),
              h.map((e) => e.instance),
            ]
          );
        }
        if (records && records.length > 0) {
          // Only a claim of another generation is ever in the way (this one's were decided unclaimed): it is replaced.
          await client.query(
            `INSERT INTO ${claimsTable} (owner_id, player_id, entity_id, season, tier, track, claimed_at, generation, write_id)
             SELECT $1, $2, $3, $4, c.tier, c.track, $7, COALESCE($8, ''), COALESCE($9, '')
             FROM unnest($5::int[], $6::text[]) AS c(tier, track)
             ON CONFLICT (owner_id, player_id, entity_id, season, tier, track) DO UPDATE SET claimed_at = EXCLUDED.claimed_at,
               generation = EXCLUDED.generation, write_id = EXCLUDED.write_id`,
            [
              ownerId,
              playerId,
              entityId,
              claim?.season ?? "",
              records.map((r) => r.tier),
              records.map((r) => r.track),
              at,
              generation ?? null,
              writeId ?? null,
            ]
          );
        }
        await prune(client, ownerId, [playerId], [entityId], at);
        const ordered = orderWrite ? orderWrite(result.history) : undefined;
        if (ordered) await putOrder(client, ownerId, ordered);
        // What its store is still owed, kept with the grant (`fulfillment`): never a grant without it.
        if (ordered && options.fulfillment) {
          await client.query(`UPDATE ${ordersTable} SET fulfill_receipt = $3, fulfill_due_at = $4 WHERE owner_id = $1 AND id = $2`, [
            ownerId,
            ordered.id,
            options.fulfillment.receipt,
            options.fulfillment.dueAt,
          ]);
        }
        const stacks = result.counts.map(({ item, after, expiresAt, changed, held }): InventoryStack => {
          const row = own.get(item);
          if (!changed) return { item, count: after, updatedAt: row ? iso(row.updated_at) : at, expiresAt };
          const hold = held > 0 && row?.held_until ? { held, heldUntil: iso(row.held_until) } : {};
          return { item, count: after, updatedAt: at, expiresAt, ...hold };
        });
        const claimedNow = { ...(records ? { claimed: records } : {}), ...(ordered ? { order: publicOrder(ordered) } : {}) };
        if (changes.items.length === 0) return { ok: true, stacks, ...claimedNow };
        // Each instanced stack the change touched, with its instances after it.
        const after = await client.query(
          `SELECT ${instanceColumns} FROM ${instancesTable} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND item = ANY($4::text[])
           ORDER BY item COLLATE "C", created_at, id COLLATE "C"`,
          [ownerId, playerId, entityId, changes.items]
        );
        return { ok: true, stacks: withInstances(stacks, after.rows as InstanceRow[], new Set(changes.items)), ...claimedNow };
      });
    },
    async claims(ownerId, playerId, entityId = PLAYER_ENTITY) {
      const result = await pool.query(
        `SELECT season, tier, track, claimed_at FROM ${claimsTable} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3
         ORDER BY season COLLATE "C", tier, track COLLATE "C"`,
        [ownerId, playerId, entityId]
      );
      return (result.rows as { season: string; tier: number; track: SeasonTrack; claimed_at: Date }[]).map((row) => ({
        season: row.season,
        tier: Number(row.tier),
        track: row.track,
        claimedAt: iso(row.claimed_at),
      }));
    },
    async history(ownerId, playerId, { limit, before }, entityId = PLAYER_ENTITY) {
      const result = await pool.query(
        // Ordered by the column, not the text it is answered as ("999" sorts after "1000").
        `SELECT h.id::text AS id, h.at, h.actor, h.op, h.item, h.delta, h.count, h.expires_at, h.ref, h.instance FROM ${historyTable} h
         WHERE h.owner_id = $1 AND h.player_id = $2 AND h.entity_id = $3 AND ($4::bigint IS NULL OR h.id < $4::bigint)
         ORDER BY h.id DESC LIMIT $5`,
        [ownerId, playerId, entityId, before ?? null, limit]
      );
      return (result.rows as InventoryHistoryRow[]).map((row) => ({
        id: row.id,
        at: iso(row.at),
        actor: row.actor === "player" || row.actor === "server" ? row.actor : "admin",
        op: row.op as InventoryHistoryOp,
        item: row.item,
        delta: Number(row.delta),
        instance: row.instance,
        count: Number(row.count),
        expiresAt: row.expires_at === null ? null : iso(row.expires_at),
        ref: row.ref,
      }));
    },
    async purchases(ownerId, playerId, entityId = PLAYER_ENTITY) {
      const result = await pool.query(
        `SELECT item, period, count, updated_at FROM ${countsTable} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 ORDER BY item COLLATE "C"`,
        [ownerId, playerId, entityId]
      );
      return (result.rows as { item: string; period: string; count: string; updated_at: Date }[]).map((row) => ({
        item: row.item,
        period: row.period,
        count: Number(row.count),
        updatedAt: iso(row.updated_at),
      }));
    },
    // The catalog's lock first, shared, as every change of an inventory takes it: a catalog change (which removes
    // stacks and instances of every holder in one statement, under the lock exclusively) never runs alongside, so
    // the two never lock rows of the two tables in opposite orders (a deadlock), and its history record of a stack
    // this removes is committed before the history is deleted here, or never written.
    async deleteAll(ownerId, playerId, deletion) {
      await transaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [definitionsLock(ownerId)]);
        await lockPlayer(client, "inventory", ownerId, playerId);
        await checkDeletion(client, schema, deletion);
        for (const rows of [table, instancesTable, historyTable, countsTable, claimsTable, tradeCountsTable]) {
          await client.query(`DELETE FROM ${rows} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
        }
        // Every offer the player sent or received: the other side sees it gone.
        await client.query(`DELETE FROM ${tradesTable} WHERE owner_id = $1 AND (from_id = $2 OR to_id = $2)`, [ownerId, playerId]);
        // A transaction the orders were paid with stays used, in every scope of the project: only its mark is kept
        // (`TransactionMarker`, under the project's ledger). Marked in the same transaction as the orders go, so a
        // redeem reading after sees one or the other.
        const paid = await client.query(
          `SELECT provider, transaction_id FROM ${ordersTable} WHERE owner_id = $1 AND player_id = $2 AND transaction_id IS NOT NULL`,
          [ownerId, playerId]
        );
        for (const row of paid.rows as { provider: string; transaction_id: string }[]) {
          await insertMark(client, ownerId, row.provider, row.transaction_id);
        }
        await client.query(`DELETE FROM ${ordersTable} WHERE owner_id = $1 AND player_id = $2`, [ownerId, playerId]);
      });
    },
    // Under the player's inventory lock, as `apply`: a pending count and an insert are one decision.
    async createOrder(ownerId, playerId, order, options) {
      const { at, generation } = options;
      return transaction(pool, async (client): Promise<OrderCreateResult> => {
        await writePrelude(client, schema, [playerStep("inventory", ownerId, playerId), { fence: options, ownerId }]);
        await ordersNotLate(client, ownerId, playerId, generation);
        const open = await client.query(
          `SELECT COUNT(*)::int AS n FROM ${ordersTable} WHERE owner_id = $1 AND player_id = $2 AND state = 'pending' AND created_at > $3
             AND ($4::text IS NULL OR generation = $4::text)`,
          [ownerId, playerId, new Date(Date.parse(at) - ORDER_PENDING_MS).toISOString(), generation ?? null]
        );
        if (Number(open.rows[0].n) >= options.maxPending) return { ok: false, reason: "pending_limit", limit: options.maxPending };
        if (options.productLimit !== undefined) {
          // Under the player's lock: two checkouts at once count each other.
          const held = await client.query(
            `SELECT COALESCE(SUM(quantity), 0)::bigint AS n FROM ${ordersTable} WHERE owner_id = $1 AND player_id = $2 AND product = $3
               AND (state IN ('paid', 'granted', 'refunded') OR state = 'pending' AND (created_at > $4 OR created_at > $7 AND provider = ANY($6::text[])))
               AND ($5::text IS NULL OR generation = $5::text)`,
            [
              ownerId, playerId, order.product, new Date(Date.parse(at) - ORDER_PENDING_MS).toISOString(), generation ?? null,
              [...(options.heldProviders ?? [])], new Date(Date.parse(at) - ORDER_HELD_MS).toISOString(),
            ]
          );
          if (Number(held.rows[0].n) + order.quantity > options.productLimit) return { ok: false, reason: "product_limit", limit: options.productLimit };
        }
        const row = newStoredOrder(order, playerId, options);
        await putOrder(client, ownerId, row);
        return { ok: true, order: publicOrder(row) };
      });
    },
    async updateOrder(ownerId, playerId, id, change, options) {
      return transaction(pool, async (client) => {
        await writePrelude(client, schema, [playerStep("inventory", ownerId, playerId), { fence: options, ownerId }]);
        const found = await readOrder(client, ownerId, { id });
        if (!found || found.playerId !== playerId) return null;
        if (options.generation !== undefined && isNewerGeneration(found.generation, options.generation)) throw new FencedError();
        if (found.state !== "pending" || (options.generation !== undefined && found.generation !== options.generation)) return null;
        const updated = changedOrder(found, change, options);
        await putOrder(client, ownerId, updated);
        return publicOrder(updated);
      });
    },
    async dropOrder(ownerId, playerId, id, fence) {
      return transaction(pool, async (client) => {
        await writePrelude(client, schema, [playerStep("inventory", ownerId, playerId), { fence, ownerId }]);
        const dropped = await client.query(
          `DELETE FROM ${ordersTable} WHERE owner_id = $1 AND player_id = $2 AND id = $3 AND state = 'pending' AND ($4::text IS NULL OR generation = $4::text)`,
          [ownerId, playerId, id, fence.generation ?? null]
        );
        return (dropped.rowCount ?? 0) > 0;
      });
    },
    // Under the player's lock and the transaction's own, as `apply` takes them: never two orders with one transaction.
    async recordPayment(ownerId, playerId, id, payment, options) {
      return transaction(pool, async (client): Promise<OrderPaymentResult> => {
        await writePrelude(client, schema, [playerStep("inventory", ownerId, playerId), { fence: options, ownerId }]);
        const byId = await readOrder(client, ownerId, { id });
        let byTransaction: StoredOrder | null = null;
        if (byId) {
          await transactionLock(client, ownerId, byId.provider, payment.transactionId);
          byTransaction = await readOrder(client, ownerId, { provider: byId.provider, transactionId: payment.transactionId });
        }
        const marked = byId !== null && byTransaction === null && (await isMarked(client, ownerId, byId.provider, payment.transactionId));
        const plan = planPayment({ byId, byTransaction, marked }, payment, { playerId, ...options });
        if ("refused" in plan) return plan.refused;
        if ("same" in plan) return { ok: true, order: plan.same };
        await putOrder(client, ownerId, plan.write);
        return { ok: true, order: publicOrder(plan.write) };
      });
    },
    async orders(ownerId, playerId, { at, limit, id }) {
      const result = await pool.query(
        `SELECT ${orderColumns} FROM ${ordersTable} WHERE owner_id = $1 AND player_id = $2 AND ($3::text IS NULL OR id = $3::text)
         ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT $4`,
        [ownerId, playerId, id ?? null, limit ?? null]
      );
      return (result.rows as OrderRow[]).map((row) => publicOrder(orderOf(row), at));
    },
    async ordersOf(ownerId, filter) {
      const { id, transactionId, provider } = filter;
      if (id !== undefined || (transactionId !== undefined && provider !== undefined)) {
        const found = await readOrder(pool, ownerId, id !== undefined ? { id } : { provider: provider as string, transactionId: transactionId as string });
        return found && matchesFilter(found, filter) ? [orderRecord(found, filter.at)] : [];
      }
      const result = await pool.query(filter.state === "paid" ? ownerPaidOrders : ownerOrders, [
        ownerId,
        filter.state ?? null,
        new Date(Date.parse(filter.at) - ORDER_PENDING_MS).toISOString(),
        provider ?? null,
        transactionId ?? null,
        filter.playerId ?? null,
        filter.before?.createdAt ?? null,
        filter.before?.id ?? null,
        filter.limit,
      ]);
      return (result.rows as OrderRow[]).map((row) => orderRecord(orderOf(row), filter.at));
    },
    async bought(ownerId, playerId, product) {
      const result = await pool.query(
        `SELECT COALESCE(SUM(quantity), 0)::bigint AS n FROM ${ordersTable} WHERE owner_id = $1 AND player_id = $2 AND product = $3
         AND state IN ('paid', 'granted', 'refunded')`,
        [ownerId, playerId, product]
      );
      return Number(result.rows[0].n);
    },
    async setFulfillment(ownerId, playerId, id, fulfillment, fence) {
      const result = await pool.query(
        `UPDATE ${ordersTable} SET fulfill_receipt = $4, fulfill_due_at = $5
         WHERE owner_id = $1 AND player_id = $2 AND id = $3 AND ($6::text IS NULL OR generation = $6::text)`,
        [ownerId, playerId, id, fulfillment?.receipt ?? null, fulfillment?.dueAt ?? null, fence?.generation ?? null]
      );
      return (result.rowCount ?? 0) > 0;
    },
    async fulfillmentsDue(at, leaseUntil, limit, options = {}) {
      // Taken and moved on in one statement; rows another instance is taking are skipped, not waited for. The due time is
      // checked again on the locked row: one another instance took since the places were counted is no longer due.
      const result = await pool.query(
        `UPDATE ${ordersTable} AS o SET fulfill_due_at = $2
         FROM (SELECT d.owner_id, d.id FROM ${ordersTable} AS d
               JOIN (SELECT owner_id, id, ROW_NUMBER() OVER (PARTITION BY owner_id ORDER BY fulfill_due_at, created_at, id) AS place
                     FROM ${ordersTable} WHERE fulfill_due_at IS NOT NULL AND fulfill_due_at <= $1
                       AND ($5::text[] IS NULL OR provider = ANY($5::text[])) AND provider <> ALL($6::text[])) AS p
                 ON p.owner_id = d.owner_id AND p.id = d.id AND p.place <= $4
               WHERE d.fulfill_due_at <= $1
               ORDER BY d.fulfill_due_at, d.created_at, d.id LIMIT $3 FOR UPDATE OF d SKIP LOCKED) AS due
         WHERE o.owner_id = due.owner_id AND o.id = due.id
         RETURNING o.owner_id, o.player_id, o.id, o.provider, o.created_at, o.fulfill_receipt`,
        [at, leaseUntil, limit, options.perOwner ?? limit, options.only ? [...options.only] : null, [...(options.except ?? [])]]
      );
      // RETURNING gives no order.
      return (result.rows as { owner_id: string; player_id: string; id: string; provider: string; created_at: Date; fulfill_receipt: string }[])
        .map((row) => ({
          ownerId: row.owner_id,
          playerId: row.player_id,
          id: row.id,
          provider: row.provider,
          createdAt: iso(row.created_at),
          receipt: row.fulfill_receipt,
        }))
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    },
    async findOrder(ownerId, key, at) {
      const found = await readOrder(pool, ownerId, key);
      return found ? { ...publicOrder(found, at), playerId: found.playerId } : null;
    },
    // Under the transaction's own lock, as `apply` and `recordPayment` take it: a grant of it either committed before
    // the look (its order is found) or reads the mark after.
    async noteRefund(ownerId, provider, transactionId, at) {
      return transaction(pool, async (client) => {
        await transactionLock(client, ownerId, provider, transactionId);
        const found = await readOrder(client, ownerId, { provider, transactionId });
        if (found) return { ...publicOrder(found, at), playerId: found.playerId };
        await insertMark(client, ownerId, provider, transactionId);
        return null;
      });
    },
    async deleteEntity(ownerId, playerId, entityId) {
      if (entityId === PLAYER_ENTITY) return;
      await transaction(pool, async (client) => {
        // The catalog's lock first, shared, as `deleteAll`.
        await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [definitionsLock(ownerId)]);
        await lockPlayer(client, "inventory", ownerId, playerId);
        for (const rows of [table, instancesTable, historyTable, countsTable, claimsTable]) {
          await client.query(`DELETE FROM ${rows} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3`, [ownerId, playerId, entityId]);
        }
      });
    },
    async deleteWrittenBy(ownerId, playerId, writeId, entityId = PLAYER_ENTITY) {
      await transaction(pool, async (client) => {
        // The catalog's lock first, shared, as `deleteAll`.
        await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [definitionsLock(ownerId)]);
        await lockPlayer(client, "inventory", ownerId, playerId);
        // Instances go with their stacks, never by their own write id: a stack's count is how many it has.
        await client.query(
          `DELETE FROM ${instancesTable} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND item IN (
             SELECT item FROM ${table} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND write_id = $4)`,
          [ownerId, playerId, entityId, writeId]
        );
        for (const rows of [table, historyTable, countsTable, claimsTable]) {
          await client.query(`DELETE FROM ${rows} WHERE owner_id = $1 AND player_id = $2 AND entity_id = $3 AND write_id = $4`, [
            ownerId,
            playerId,
            entityId,
            writeId,
          ]);
        }
        // Trades are the player's own: offers either way this write made or changed last, and its daily counts.
        if (entityId === PLAYER_ENTITY && writeId !== "") {
          // Also every offer the player sent that this write made, whoever changed it since (an accept, a decline).
          await client.query(
            `DELETE FROM ${tradesTable} WHERE owner_id = $1 AND ((from_id = $2 OR to_id = $2) AND write_id = $3 OR from_id = $2 AND offer_write_id = $3)`,
            [ownerId, playerId, writeId]
          );
          await client.query(`DELETE FROM ${tradeCountsTable} WHERE owner_id = $1 AND player_id = $2 AND write_id = $3`, [ownerId, playerId, writeId]);
          await client.query(`DELETE FROM ${ordersTable} WHERE owner_id = $1 AND player_id = $2 AND write_id = $3`, [ownerId, playerId, writeId]);
        }
      });
    },
  };
}

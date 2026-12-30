import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

// One SQLite file holds every local store. The player tables mirror the
// website's (migrations 027-029) so the two stay easy to compare; sessions
// are stored by token hash here rather than by token.
//
// Append only: a shipped entry is never edited, a change is a new entry.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE player_accounts (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    provider TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, player_id)
  ) WITHOUT ROWID;

  CREATE TABLE player_sessions (
    token_hash TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    provider TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX idx_player_sessions_player ON player_sessions (owner_id, player_id);
  CREATE INDEX idx_player_sessions_expires ON player_sessions (expires_at);

  CREATE TABLE player_credentials (
    owner_id TEXT NOT NULL,
    username TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    player_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, username)
  ) WITHOUT ROWID;

  CREATE TABLE player_data (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    version INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, player_id, key)
  ) WITHOUT ROWID;

  CREATE TABLE player_files (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    content_type TEXT NOT NULL,
    etag TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, player_id, name)
  ) WITHOUT ROWID;
  `,
  `
  CREATE TABLE access_policies (
    owner_id TEXT PRIMARY KEY,
    policy TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) WITHOUT ROWID;
  `,
  // As on the website: a sign-in method that signs in to an account other than its own.
  `
  CREATE TABLE player_identities (
    owner_id TEXT NOT NULL,
    identity_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, identity_id)
  ) WITHOUT ROWID;
  CREATE INDEX idx_player_identities_player ON player_identities (owner_id, player_id);
  `,
  // That an account deletion or a data export happened: no player id, no data (ports.ts PrivacyLog).
  `
  CREATE TABLE privacy_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    at TEXT NOT NULL,
    retained TEXT
  );
  CREATE INDEX idx_privacy_log_owner ON privacy_log (owner_id, id);
  CREATE INDEX idx_privacy_log_subject ON privacy_log (owner_id, subject, id);
  `,
  // Who changed the access policy or shared data, and when: names of keys, never values (ports.ts ConfigLog).
  `
  CREATE TABLE config_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL,
    area TEXT NOT NULL,
    action TEXT NOT NULL,
    key TEXT,
    project_id TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    actor_label TEXT NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX idx_config_log_owner ON config_log (owner_id, id);
  `,
  // One-time tickets a player hands to the game's server: a hash only, never the ticket (ports.ts TicketStore).
  `
  CREATE TABLE server_tickets (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, player_id, hash)
  ) WITHOUT ROWID;
  `,
  `
  CREATE INDEX idx_privacy_log_at ON privacy_log (at);
  `,
  // Player statistics, the project's stat definitions, and the name a player has on leaderboards (ports.ts StatsStore).
  `
  CREATE TABLE stat_definitions (
    owner_id TEXT PRIMARY KEY,
    definitions TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE player_stats (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    name TEXT NOT NULL,
    period TEXT NOT NULL,
    value INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, player_id, name, period)
  ) WITHOUT ROWID;
  CREATE INDEX idx_player_stats_rank ON player_stats (owner_id, name, period, value, updated_at, player_id);

  CREATE TABLE leaderboard_names (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    PRIMARY KEY (owner_id, player_id)
  ) WITHOUT ROWID;
  `,
  // Entities: every data, file and stat row belongs to an entity under its root,
  // the player id. '' is the player's own, which every existing row becomes. No default: a write that does not
  // say which entity it is for fails instead of landing on the player. SQLite cannot change a primary key, so
  // each table is copied into its new layout.
  `
  CREATE TABLE player_data_entities (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    version INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, player_id, entity_id, key)
  ) WITHOUT ROWID;
  INSERT INTO player_data_entities SELECT owner_id, player_id, '', key, value, version, updated_at FROM player_data;
  DROP TABLE player_data;
  ALTER TABLE player_data_entities RENAME TO player_data;

  CREATE TABLE player_files_entities (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    content_type TEXT NOT NULL,
    etag TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, player_id, entity_id, name)
  ) WITHOUT ROWID;
  INSERT INTO player_files_entities SELECT owner_id, player_id, '', name, size, content_type, etag, updated_at FROM player_files;
  DROP TABLE player_files;
  ALTER TABLE player_files_entities RENAME TO player_files;

  CREATE TABLE player_stats_entities (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    name TEXT NOT NULL,
    period TEXT NOT NULL,
    value INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, player_id, entity_id, name, period)
  ) WITHOUT ROWID;
  INSERT INTO player_stats_entities SELECT owner_id, player_id, '', name, period, value, updated_at FROM player_stats;
  DROP TABLE player_stats;
  ALTER TABLE player_stats_entities RENAME TO player_stats;
  CREATE INDEX idx_player_stats_rank_entity ON player_stats (owner_id, entity_id, name, period, value, updated_at, player_id);
  `,
  // Who besides the owner may read a value or a file (ports.ts Visibility). Every existing row is the owner's alone.
  `
  ALTER TABLE player_data ADD COLUMN visibility TEXT NOT NULL DEFAULT 'owner' CHECK (visibility IN ('owner', 'public'));
  ALTER TABLE player_files ADD COLUMN visibility TEXT NOT NULL DEFAULT 'owner' CHECK (visibility IN ('owner', 'public'));
  `,
  // A highest-first board ranks ties earliest first: value DESC, then updated_at and player_id ascending. The
  // rank index read backwards gives those two descending, so without this index every run of tied values is
  // sorted before a page can be cut from it.
  `
  CREATE INDEX idx_player_stats_rank_desc ON player_stats (owner_id, entity_id, name, period, value DESC, updated_at, player_id);
  `,
  // When an account deletion finished (ports.ts PrivacyRecord.finishedAt): a time, nothing about the player.
  `
  ALTER TABLE privacy_log ADD COLUMN finished_at TEXT;
  `,
  // Which session stored a leaderboard name (a keyed hash of it): the same name from a new account under the same
  // player id is then a change of its own (ports.ts StatsStore.setDisplayName).
  `
  ALTER TABLE leaderboard_names ADD COLUMN session_tag TEXT NOT NULL DEFAULT '';
  `,
  // Which account of a player id wrote a row, and which request (ports.ts WriteFence). Every existing row is the
  // first generation's ('') and no request's.
  `
  ALTER TABLE player_data ADD COLUMN generation TEXT NOT NULL DEFAULT '';
  ALTER TABLE player_data ADD COLUMN write_id TEXT NOT NULL DEFAULT '';
  ALTER TABLE player_files ADD COLUMN generation TEXT NOT NULL DEFAULT '';
  ALTER TABLE player_files ADD COLUMN write_id TEXT NOT NULL DEFAULT '';
  ALTER TABLE player_stats ADD COLUMN generation TEXT NOT NULL DEFAULT '';
  ALTER TABLE player_stats ADD COLUMN write_id TEXT NOT NULL DEFAULT '';
  `,
  // Friends (ports.ts FriendStore): each player's side of a relationship, one row per side. The index on the other
  // player is how a deletion finds every row about the deleted one.
  `
  CREATE TABLE player_friends (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    other_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('outgoing', 'incoming', 'friends', 'blocked')),
    since TEXT NOT NULL,
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, other_id)
  ) WITHOUT ROWID;
  CREATE INDEX idx_player_friends_other ON player_friends (owner_id, other_id);
  `,
  // One-way follows (ports.ts FriendState `following`). SQLite cannot change a CHECK, so the table is copied into
  // its new layout. The index on the other player now leads with the state: it is also how followers are listed.
  `
  CREATE TABLE player_friends_follow (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    other_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('outgoing', 'incoming', 'friends', 'following', 'blocked')),
    since TEXT NOT NULL,
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, other_id)
  ) WITHOUT ROWID;
  INSERT INTO player_friends_follow SELECT owner_id, player_id, other_id, state, since, write_id FROM player_friends;
  DROP TABLE player_friends;
  ALTER TABLE player_friends_follow RENAME TO player_friends;
  CREATE INDEX idx_player_friends_other ON player_friends (owner_id, other_id, state, player_id);
  `,
  // Kept blocks (ports.ts FriendStore.deleteAll): a player's block of an account that was deleted since, naming
  // it only by its privacy subject (a keyed hash), never its id. The blocker's own; gone with the blocker.
  `
  CREATE TABLE player_blocks_kept (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    since TEXT NOT NULL,
    PRIMARY KEY (owner_id, player_id, subject)
  ) WITHOUT ROWID;
  `,
  // A follow kept under a waiting request (ports.ts FriendEntry.followingSince): when the follow began, or NULL.
  `
  ALTER TABLE player_friends ADD COLUMN following_since TEXT;
  `,
  // The registry of a player's entities (ports.ts EntityStore): which exist under a root, of which type, under
  // which name. An id is unique within an owner, which is also how one is looked up by id alone. The two partial
  // indexes rank a stat's values across entities (never a player's own, ''): the boards of a stat kept per entity.
  `
  CREATE TABLE player_entities (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, entity_id)
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX idx_player_entities_id ON player_entities (owner_id, entity_id);
  CREATE INDEX idx_player_stats_rank_entities ON player_stats (owner_id, name, period, value, updated_at, entity_id) WHERE entity_id <> '';
  CREATE INDEX idx_player_stats_rank_entities_desc ON player_stats (owner_id, name, period, value DESC, updated_at, entity_id) WHERE entity_id <> '';
  `,
  // Friend codes (ports.ts FriendStore.setCode): at most one per player, each held by one player of an owner,
  // which is also how a code is looked up.
  `
  CREATE TABLE player_friend_codes (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    code TEXT NOT NULL,
    created_at TEXT NOT NULL,
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id)
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX idx_player_friend_codes_code ON player_friend_codes (owner_id, code);
  `,
  // Items and inventory (ports.ts InventoryStore): the project's item catalog, and the stacks each player and
  // entity holds, one row per holder and item. A stack at 0 is no row. The index on the item is how a catalog
  // change finds the stacks of an item it removes.
  `
  CREATE TABLE item_definitions (
    owner_id TEXT PRIMARY KEY,
    definitions TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE player_inventory (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    item TEXT NOT NULL,
    count INTEGER NOT NULL CHECK (count > 0),
    updated_at TEXT NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, entity_id, item)
  ) WITHOUT ROWID;
  CREATE INDEX idx_player_inventory_item ON player_inventory (owner_id, item);
  `,
  // Inventory, part 2: a timed item's row runs until expires_at (NULL: any other
  // item); each holder's history, one row per item a change moved, pruned per holder in the write step (the index
  // is the holder's newest first); and how many of a limited item each holder bought in the current period. The
  // index on the item is how a catalog change finds the counts of an item it removes.
  `
  ALTER TABLE player_inventory ADD COLUMN expires_at TEXT;

  CREATE TABLE player_inventory_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    at TEXT NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN ('player', 'server', 'admin')),
    op TEXT NOT NULL,
    item TEXT NOT NULL,
    delta INTEGER NOT NULL,
    count INTEGER NOT NULL,
    expires_at TEXT,
    ref TEXT,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX idx_player_inventory_history_holder ON player_inventory_history (owner_id, player_id, entity_id, id);

  CREATE TABLE player_purchase_counts (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    item TEXT NOT NULL,
    period TEXT NOT NULL,
    count INTEGER NOT NULL CHECK (count > 0),
    updated_at TEXT NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, entity_id, item)
  ) WITHOUT ROWID;
  CREATE INDEX idx_player_purchase_counts_item ON player_purchase_counts (owner_id, item);
  `,
  // Instances: each unit of an instanced item a holder holds, under its
  // holder and id (an id is only ever looked up under its holder). Its stack row keeps the count. The holder's index
  // lists a stack's instances in order (created_at, then id); the item index is how a catalog change finds the
  // instances of an item it removes. History entries name the instance they are about.
  `
  CREATE TABLE player_item_instances (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    id TEXT NOT NULL,
    item TEXT NOT NULL,
    data TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    bound INTEGER NOT NULL DEFAULT 0 CHECK (bound IN (0, 1)),
    created_at TEXT NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, entity_id, id)
  ) WITHOUT ROWID;
  CREATE INDEX idx_player_item_instances_stack ON player_item_instances (owner_id, player_id, entity_id, item, created_at, id);
  CREATE INDEX idx_player_item_instances_item ON player_item_instances (owner_id, item);

  ALTER TABLE player_inventory_history ADD COLUMN instance TEXT;
  `,
  // Seasons: the project's season calendar, one JSON document per owner;
  // and each tier's track a holder claimed of a season's battle pass, once. The key is what keeps a track from being
  // claimed twice; a row of another generation is replaced by the new account's.
  `
  CREATE TABLE season_calendars (
    owner_id TEXT PRIMARY KEY,
    calendar TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE player_season_claims (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    season TEXT NOT NULL,
    tier INTEGER NOT NULL CHECK (tier > 0),
    track TEXT NOT NULL CHECK (track IN ('free', 'premium')),
    claimed_at TEXT NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, entity_id, season, tier, track)
  ) WITHOUT ROWID;
  `,
  // Trading: direct offers between two players of an owner, one row each,
  // found by id within the owner or by either player (the two indexes); what a stack holds of units received in a
  // trade under a hold, and until when (an instance: its own time); and how much of an item each player sent in
  // trades on the current UTC day, for daily limits (only that day is kept).
  `
  ALTER TABLE player_inventory ADD COLUMN held INTEGER NOT NULL DEFAULT 0 CHECK (held >= 0);
  ALTER TABLE player_inventory ADD COLUMN held_until TEXT;
  ALTER TABLE player_item_instances ADD COLUMN held_until TEXT;

  CREATE TABLE player_trades (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    give TEXT NOT NULL,
    want TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'pending_approval', 'done', 'cancelled', 'declined')),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    settled_at TEXT,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, id)
  ) WITHOUT ROWID;
  CREATE INDEX idx_player_trades_from ON player_trades (owner_id, from_id, created_at);
  CREATE INDEX idx_player_trades_to ON player_trades (owner_id, to_id, created_at);

  CREATE TABLE player_trade_counts (
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    item TEXT NOT NULL,
    day TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount > 0),
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, player_id, item)
  ) WITHOUT ROWID;
  `,
  // A player's settled offers, sent and received, in the order they are listed and pruned (by when they settled or
  // expired): the list reads its newest through these, and the pruning finds a sender's oldest.
  `
  CREATE INDEX idx_player_trades_from_ended ON player_trades (owner_id, from_id, COALESCE(settled_at, expires_at));
  CREATE INDEX idx_player_trades_to_ended ON player_trades (owner_id, to_id, COALESCE(settled_at, expires_at));
  `,
  // The write that made an offer, kept apart from the one that changed it last (an accept, a decline): a late offer
  // is its sender's write and goes by it, whoever touched it since. Rows from before only know the last one.
  `
  ALTER TABLE player_trades ADD COLUMN offer_write_id TEXT NOT NULL DEFAULT '';
  UPDATE player_trades SET offer_write_id = write_id;
  `,
  // A season removed once its claims closed takes every claim of it, of every holder of the owner: found by season.
  `
  CREATE INDEX idx_player_season_claims_season ON player_season_claims (owner_id, season);
  `,
  // Every file of a project together, all scopes (`fileProjectOf`), for its byte cap. Triggers keep it, so every
  // path that writes or removes a file row is counted without being told; it starts from the rows already there.
  `
  CREATE TABLE project_file_bytes (
    project TEXT PRIMARY KEY,
    bytes INTEGER NOT NULL
  ) WITHOUT ROWID;
  INSERT INTO project_file_bytes (project, bytes)
    SELECT ${fileProjectSql("owner_id")}, SUM(size) FROM player_files GROUP BY 1;
  CREATE TRIGGER player_files_bytes_insert AFTER INSERT ON player_files BEGIN
    INSERT INTO project_file_bytes (project, bytes) VALUES (${fileProjectSql("NEW.owner_id")}, NEW.size)
      ON CONFLICT (project) DO UPDATE SET bytes = bytes + excluded.bytes;
  END;
  CREATE TRIGGER player_files_bytes_update AFTER UPDATE OF size, owner_id ON player_files BEGIN
    UPDATE project_file_bytes SET bytes = bytes - OLD.size WHERE project = ${fileProjectSql("OLD.owner_id")};
    INSERT INTO project_file_bytes (project, bytes) VALUES (${fileProjectSql("NEW.owner_id")}, NEW.size)
      ON CONFLICT (project) DO UPDATE SET bytes = bytes + excluded.bytes;
  END;
  CREATE TRIGGER player_files_bytes_delete AFTER DELETE ON player_files BEGIN
    UPDATE project_file_bytes SET bytes = bytes - OLD.size WHERE project = ${fileProjectSql("OLD.owner_id")};
  END;
  `,
  // Payments: each order of a player, found by id within the owner, by the player's index,
  // and by the store's transaction id, unique per owner and provider (what makes a payment grant once). And each
  // project scope's settings per payment provider, secrets sealed, found by owner or by the webhook id.
  `
  CREATE TABLE player_orders (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    product TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    state TEXT NOT NULL CHECK (state IN ('pending', 'granted', 'failed', 'refunded')),
    transaction_id TEXT,
    store_ref TEXT,
    sandbox INTEGER NOT NULL CHECK (sandbox IN (0, 1)),
    paid_amount INTEGER,
    paid_currency TEXT,
    granted TEXT NOT NULL,
    owed TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, id)
  ) WITHOUT ROWID;
  CREATE INDEX idx_player_orders_player ON player_orders (owner_id, player_id, created_at);
  CREATE UNIQUE INDEX idx_player_orders_transaction ON player_orders (owner_id, provider, transaction_id) WHERE transaction_id IS NOT NULL;

  CREATE TABLE payment_settings (
    owner_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    settings TEXT NOT NULL,
    secrets TEXT NOT NULL,
    webhook_id TEXT NOT NULL UNIQUE,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, provider)
  ) WITHOUT ROWID;
  `,
  // An order paid at the store whose grant was refused is kept as 'paid' until its grant lands or it is refunded.
  // SQLite cannot change a CHECK in place: the table is rebuilt with every row, and its indexes made again.
  `
  CREATE TABLE player_orders_next (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    product TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    state TEXT NOT NULL CHECK (state IN ('pending', 'paid', 'granted', 'failed', 'refunded')),
    transaction_id TEXT,
    store_ref TEXT,
    sandbox INTEGER NOT NULL CHECK (sandbox IN (0, 1)),
    paid_amount INTEGER,
    paid_currency TEXT,
    granted TEXT NOT NULL,
    owed TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, id)
  ) WITHOUT ROWID;
  INSERT INTO player_orders_next SELECT * FROM player_orders;
  DROP TABLE player_orders;
  ALTER TABLE player_orders_next RENAME TO player_orders;
  CREATE INDEX idx_player_orders_player ON player_orders (owner_id, player_id, created_at);
  CREATE UNIQUE INDEX idx_player_orders_transaction ON player_orders (owner_id, provider, transaction_id) WHERE transaction_id IS NOT NULL;
  `,
  // What a deleted account's orders leave: a keyed hash per store transaction they were paid with, so a receipt never
  // grants twice (`TransactionMarker`). No player id, nothing else.
  `
  CREATE TABLE payment_transaction_marks (
    owner_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    mark TEXT NOT NULL,
    PRIMARY KEY (owner_id, provider, mark)
  ) WITHOUT ROWID;
  `,
  // Cloud code: each project scope's function registry and its sealed signing keys.
  `
  CREATE TABLE function_settings (
    owner_id TEXT NOT NULL PRIMARY KEY,
    registry TEXT,
    signing_keys TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    updated_at TEXT NOT NULL
  ) WITHOUT ROWID;
  `,
  // Which GitHub workflows may deploy a scope's functions with GitHub's OIDC token (src/functions/deploy.ts).
  `
  ALTER TABLE function_settings ADD COLUMN deploy_trust TEXT;
  `,
  // Scheduled functions (src/functions/schedules.ts): each scope's schedules, each schedule's next run and lease, and
  // its recent runs (no arguments, no results).
  `
  CREATE TABLE function_schedules (
    owner_id TEXT NOT NULL PRIMARY KEY,
    schedules TEXT NOT NULL,
    project_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    updated_at TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE function_schedule_states (
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    next_run_at TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    paused_at TEXT,
    lease_until TEXT,
    lease_token TEXT,
    PRIMARY KEY (owner_id, name)
  ) WITHOUT ROWID;
  CREATE INDEX idx_function_schedule_states_due ON function_schedule_states (next_run_at) WHERE next_run_at IS NOT NULL;
  CREATE TABLE function_schedule_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    at TEXT NOT NULL,
    trigger TEXT NOT NULL,
    outcome TEXT NOT NULL,
    function_error TEXT,
    duration_ms INTEGER NOT NULL
  );
  CREATE INDEX idx_function_schedule_runs ON function_schedule_runs (owner_id, name, id);
  `,
  // Events and rules (src/events/): each scope's rules, each rule's counts and pause, its recent deliveries (no player,
  // no event data), and the deliveries waiting (a player's, with the request's write id and the id's generation).
  `
  CREATE TABLE event_rules (
    owner_id TEXT NOT NULL PRIMARY KEY,
    rules TEXT NOT NULL,
    project_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    updated_at TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE event_rule_states (
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    failures INTEGER NOT NULL DEFAULT 0,
    paused_at TEXT,
    delivered INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    dropped_cap INTEGER NOT NULL DEFAULT 0,
    dropped_full INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner_id, name)
  ) WITHOUT ROWID;
  CREATE TABLE event_rule_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    at TEXT NOT NULL,
    trigger TEXT NOT NULL,
    outcome TEXT NOT NULL,
    function_error TEXT,
    duration_ms INTEGER NOT NULL,
    attempt INTEGER NOT NULL
  );
  CREATE INDEX idx_event_rule_runs ON event_rule_runs (owner_id, name, id);
  CREATE TABLE event_deliveries (
    id TEXT NOT NULL PRIMARY KEY,
    owner_id TEXT NOT NULL,
    player_id TEXT,
    rule TEXT NOT NULL,
    event TEXT NOT NULL,
    generation TEXT NOT NULL,
    write_id TEXT,
    created_at TEXT NOT NULL,
    due_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_until TEXT,
    lease_token TEXT
  ) WITHOUT ROWID;
  CREATE INDEX idx_event_deliveries_due ON event_deliveries (due_at);
  CREATE INDEX idx_event_deliveries_owner ON event_deliveries (owner_id, player_id);
  `,
  // Analytics (src/events/analytics.ts): which of each scope's events go to the project's Telemetry. Settings only; the
  // events themselves are never kept here.
  `
  CREATE TABLE event_analytics (
    owner_id TEXT NOT NULL PRIMARY KEY,
    settings TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    updated_at TEXT NOT NULL
  ) WITHOUT ROWID;
  `,
  // Each upload's own object (`object_id`; '' is the key files had before), and the objects waiting to be removed
  // from storage (`PendingObject`): an entry removed or given another object queues its old one in the same step,
  // by trigger, so no path drops an entry and leaves its bytes unknown. `due_at` NULL is due now; an upload's
  // reservation is due later, unless its entry claims it first (by `object_id`).
  `
  ALTER TABLE player_files ADD COLUMN object_id TEXT NOT NULL DEFAULT '';
  CREATE TABLE file_objects_pending (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    name TEXT NOT NULL,
    object_id TEXT NOT NULL,
    due_at TEXT
  );
  CREATE INDEX idx_file_objects_pending_player ON file_objects_pending (owner_id, player_id);
  CREATE INDEX idx_file_objects_pending_due ON file_objects_pending (due_at);
  CREATE UNIQUE INDEX idx_file_objects_pending_object ON file_objects_pending (owner_id, player_id, object_id) WHERE object_id <> '';
  CREATE TRIGGER player_files_object_removed AFTER DELETE ON player_files BEGIN
    INSERT INTO file_objects_pending (owner_id, player_id, entity_id, name, object_id, due_at)
      VALUES (OLD.owner_id, OLD.player_id, OLD.entity_id, OLD.name, OLD.object_id, NULL)
      ON CONFLICT (owner_id, player_id, object_id) WHERE object_id <> '' DO UPDATE SET due_at = NULL;
  END;
  CREATE TRIGGER player_files_object_replaced AFTER UPDATE OF object_id ON player_files WHEN OLD.object_id IS NOT NEW.object_id BEGIN
    INSERT INTO file_objects_pending (owner_id, player_id, entity_id, name, object_id, due_at)
      VALUES (OLD.owner_id, OLD.player_id, OLD.entity_id, OLD.name, OLD.object_id, NULL)
      ON CONFLICT (owner_id, player_id, object_id) WHERE object_id <> '' DO UPDATE SET due_at = NULL;
  END;
  `,
  // Player bans (ports.ts BanStore): a keyed hash of (owner, player id) and when the ban ends (NULL: never). No
  // player id, no reason: a ban outlives the account it was set on. Rows of bans that ended may be pruned.
  `
  CREATE TABLE player_bans (
    owner_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    expires_at TEXT,
    PRIMARY KEY (owner_id, subject)
  ) WITHOUT ROWID;
  `,
  // A store transaction grants once in all the scopes of a project (`transactionLedgerOf`): its orders in the other
  // scopes are found by the transaction, whatever the owner.
  `
  CREATE INDEX idx_player_orders_any_owner_transaction ON player_orders (provider, transaction_id) WHERE transaction_id IS NOT NULL;
  `,
  // A running deletion renews its record (`PrivacyLog.renew`): it counts as running until DELETION_SPAN_MS after the
  // later of `at` and this, so a slow one is never taken for over while it still erases.
  `
  ALTER TABLE privacy_log ADD COLUMN renewed_at TEXT;
  `,
  // A store still owed word that an order was delivered (`InventoryStore.setFulfillment`): the receipt, sealed, and
  // when to try again. Part of the order, so it goes with it.
  `
  ALTER TABLE player_orders ADD COLUMN fulfill_receipt TEXT;
  ALTER TABLE player_orders ADD COLUMN fulfill_due_at TEXT;
  CREATE INDEX idx_player_orders_fulfill_due ON player_orders (fulfill_due_at) WHERE fulfill_due_at IS NOT NULL;
  `,
  // Hosted cloud code (src/hosting/versions.ts): the versions a scope keeps, saved with its registry in one replacement.
  `
  ALTER TABLE function_settings ADD COLUMN hosted_versions TEXT;
  `,
  // Studios' secrets for their hosted code, sealed: in the scope's settings row, so a
  // change is one replacement and deleting the scope's settings deletes them.
  `
  ALTER TABLE function_settings ADD COLUMN secrets TEXT;
  `,
  // What hosted functions logged, per call: a player's data when the call was for one
  // (fenced, deleted and exported with them), kept a fixed time for everyone.
  `
  CREATE TABLE function_logs (
    owner_id   TEXT NOT NULL,
    player_id  TEXT NOT NULL,
    call_id    TEXT NOT NULL,
    function   TEXT NOT NULL,
    at         TEXT NOT NULL,
    outcome    TEXT NOT NULL,
    lines      TEXT NOT NULL,
    generation TEXT,
    write_id   TEXT,
    PRIMARY KEY (owner_id, player_id, call_id)
  );
  CREATE INDEX idx_function_logs_subject ON function_logs (owner_id, player_id, at);
  CREATE INDEX idx_function_logs_at ON function_logs (at);
  `,
  // Hosting turned on by the admin key and who may deploy; the studio's log view
  // reads a scope's newest calls across players.
  `
  ALTER TABLE function_settings ADD COLUMN hosting TEXT;
  CREATE INDEX idx_function_logs_owner ON function_logs (owner_id, at);
  `,
  // The notices of the check after a hosted deploy still to be sent to the website (ports.ts HostingNoticeStore): one
  // per owner and broken version, due again with backoff until delivered or a day old. Names and versions only.
  `
  CREATE TABLE hosting_notices (
    owner_id       TEXT NOT NULL,
    broken_version TEXT NOT NULL,
    project_id     TEXT NOT NULL,
    scope          TEXT NOT NULL,
    kind           TEXT NOT NULL,
    rolled_back_to TEXT,
    reason         TEXT NOT NULL,
    at             TEXT NOT NULL,
    attempts       INTEGER NOT NULL DEFAULT 0,
    due_at         TEXT NOT NULL,
    lease_token    TEXT,
    PRIMARY KEY (owner_id, broken_version)
  );
  CREATE INDEX idx_hosting_notices_due ON hosting_notices (due_at);
  `,
  // The live check's marks (ports.ts HostingLiveAlertStore): one per scope, the live version found broken outside the
  // 10 minutes after its deploy and since when; the owner is told once per mark. Names and versions only.
  `
  CREATE TABLE hosting_live_alerts (
    owner_id TEXT NOT NULL PRIMARY KEY,
    version  TEXT NOT NULL,
    since    TEXT NOT NULL
  );
  `,
  // An upload's reservation an account's deletion cancelled (ports.ts PlayerFileIndex.pendingObjects): kept, never
  // claimable, until the reservation would have run out, when no upload can still complete; then its bytes are removed
  // once more and the row goes.
  `
  ALTER TABLE file_objects_pending ADD COLUMN held_until TEXT;
  `,
  // Each project's file downloads per UTC month (ports.ts FileDownloadStore): bytes only, under the project's own owner
  // id (`project:<id>`), so a purged project's go with its other rows.
  `
  CREATE TABLE file_download_bytes (
    owner_id TEXT NOT NULL,
    month    TEXT NOT NULL,
    bytes    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner_id, month)
  );
  `,
  // Every value of a project together, per owner id (scope), for its data cap and its count of scopes with data
  // (ports.ts ProjectDataLimits). A row counts its key and value as UTF-8 bytes.
  // Triggers keep it, so every path that writes or removes a value is counted without being told; it starts from the
  // rows already there. Addressed by owner id, so a purge erases it with the rest.
  `
  CREATE TABLE project_data_bytes (
    project TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    PRIMARY KEY (project, owner_id)
  ) WITHOUT ROWID;
  INSERT INTO project_data_bytes (project, owner_id, bytes)
    SELECT ${fileProjectSql("owner_id")}, owner_id, SUM(length(CAST(key AS BLOB)) + length(CAST(value AS BLOB))) FROM player_data GROUP BY owner_id;
  CREATE TRIGGER player_data_bytes_insert AFTER INSERT ON player_data BEGIN
    INSERT INTO project_data_bytes (project, owner_id, bytes)
      VALUES (${fileProjectSql("NEW.owner_id")}, NEW.owner_id, length(CAST(NEW.key AS BLOB)) + length(CAST(NEW.value AS BLOB)))
      ON CONFLICT (project, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  END;
  CREATE TRIGGER player_data_bytes_update AFTER UPDATE OF key, value, owner_id ON player_data BEGIN
    UPDATE project_data_bytes SET bytes = bytes - length(CAST(OLD.key AS BLOB)) - length(CAST(OLD.value AS BLOB))
      WHERE project = ${fileProjectSql("OLD.owner_id")} AND owner_id = OLD.owner_id;
    INSERT INTO project_data_bytes (project, owner_id, bytes)
      VALUES (${fileProjectSql("NEW.owner_id")}, NEW.owner_id, length(CAST(NEW.key AS BLOB)) + length(CAST(NEW.value AS BLOB)))
      ON CONFLICT (project, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  END;
  CREATE TRIGGER player_data_bytes_delete AFTER DELETE ON player_data BEGIN
    UPDATE project_data_bytes SET bytes = bytes - length(CAST(OLD.key AS BLOB)) - length(CAST(OLD.value AS BLOB))
      WHERE project = ${fileProjectSql("OLD.owner_id")} AND owner_id = OLD.owner_id;
  END;
  `,
  // A project's import ledgers count toward the project, and a publisher's scopes toward one publisher
  // (`dataProjectOf`): each counted as a project of its own before. The triggers
  // are made again with the new rule and the rows already counted are moved to it.
  `
  DROP TRIGGER player_data_bytes_insert;
  DROP TRIGGER player_data_bytes_update;
  DROP TRIGGER player_data_bytes_delete;
  CREATE TRIGGER player_data_bytes_insert AFTER INSERT ON player_data BEGIN
    INSERT INTO project_data_bytes (project, owner_id, bytes)
      VALUES (${dataProjectSql("NEW.owner_id")}, NEW.owner_id, length(CAST(NEW.key AS BLOB)) + length(CAST(NEW.value AS BLOB)))
      ON CONFLICT (project, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  END;
  CREATE TRIGGER player_data_bytes_update AFTER UPDATE OF key, value, owner_id ON player_data BEGIN
    UPDATE project_data_bytes SET bytes = bytes - length(CAST(OLD.key AS BLOB)) - length(CAST(OLD.value AS BLOB))
      WHERE project = ${dataProjectSql("OLD.owner_id")} AND owner_id = OLD.owner_id;
    INSERT INTO project_data_bytes (project, owner_id, bytes)
      VALUES (${dataProjectSql("NEW.owner_id")}, NEW.owner_id, length(CAST(NEW.key AS BLOB)) + length(CAST(NEW.value AS BLOB)))
      ON CONFLICT (project, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  END;
  CREATE TRIGGER player_data_bytes_delete AFTER DELETE ON player_data BEGIN
    UPDATE project_data_bytes SET bytes = bytes - length(CAST(OLD.key AS BLOB)) - length(CAST(OLD.value AS BLOB))
      WHERE project = ${dataProjectSql("OLD.owner_id")} AND owner_id = OLD.owner_id;
  END;
  UPDATE project_data_bytes SET project = ${dataProjectSql("owner_id")} WHERE project <> ${dataProjectSql("owner_id")};
  `,
  // A hosted deploy asked of the platform and not saved yet: its
  // function may exist with no hosted version naming it, so the sweep keeps it and a purged project's teardown deletes it.
  `
  ALTER TABLE function_settings ADD COLUMN hosted_pending_at TEXT;
  `,
  // Unique names (ports.ts EntityNaming): one row per name held in a pool of an owner, by one of a player's entities.
  // The primary key settles two claims at once; the second index finds a player's and an entity's claims.
  `
  CREATE TABLE name_claims (
    owner_id TEXT NOT NULL,
    pool TEXT NOT NULL,
    name_key TEXT NOT NULL,
    player_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    claimed_at TEXT NOT NULL,
    reserved_until TEXT,
    generation TEXT NOT NULL DEFAULT '',
    write_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (owner_id, pool, name_key)
  );
  CREATE INDEX idx_name_claims_holder ON name_claims (owner_id, player_id, entity_id);
  `,
  // Rename cooldowns (ports.ts EntityNaming.playerRename, PlayerNaming.cooldownMs): when an entity or an account was
  // last renamed by its player (or by a server that charged them); null: never.
  `
  ALTER TABLE player_entities ADD COLUMN renamed_at TEXT;
  ALTER TABLE player_accounts ADD COLUMN renamed_at TEXT;
  `,
  // What a checkout asked its store to charge for and why a paid order waits (ports.ts OrderRecord), and an owner's
  // orders listed newest first, the paid ones waiting for their grant apart (`InventoryStore.ordersOf`).
  `
  ALTER TABLE player_orders ADD COLUMN asked TEXT;
  ALTER TABLE player_orders ADD COLUMN problem TEXT;
  CREATE INDEX idx_player_orders_owner ON player_orders (owner_id, created_at, id);
  CREATE INDEX idx_player_orders_paid ON player_orders (owner_id, created_at, id) WHERE state = 'paid';
  `,
];

/** `dataProjectOf` (ports.ts) in SQLite. `project:` and `imports:` are both 8 characters long; `publisher:` is 10. */
function dataProjectSql(column: string): string {
  const rest = `substr(${column}, 9)`;
  const publisher = `substr(${column}, 11)`;
  return (
    `(CASE WHEN substr(${column}, 1, 8) IN ('project:', 'imports:') THEN ` +
    `(CASE WHEN instr(${rest}, ':') = 0 THEN ${rest} ELSE substr(${rest}, 1, instr(${rest}, ':') - 1) END) ` +
    `WHEN substr(${column}, 1, 10) = 'publisher:' THEN ` +
    `(CASE WHEN instr(${publisher}, ':') = 0 THEN ${column} ELSE substr(${column}, 1, 9 + instr(${publisher}, ':')) END) ` +
    `ELSE ${column} END)`
  );
}

/** `fileProjectOf` (ports.ts) in SQLite: the id between `project:` and the next `:`, or the whole owner id. */
export function fileProjectSql(column: string): string {
  const rest = `substr(${column}, 9)`;
  return (
    `(CASE WHEN substr(${column}, 1, 8) <> 'project:' THEN ${column} ` +
    `WHEN instr(${rest}, ':') = 0 THEN ${rest} ` +
    `ELSE substr(${rest}, 1, instr(${rest}, ':') - 1) END)`
  );
}

/**
 * Opens (and migrates) the database at `path`; `:memory:` for tests. `migrations` (tests only) stops after that
 * many, to build a database as an older version left it.
 */
export function openDatabase(path: string, options: { migrations?: number } = {}): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  const { user_version: applied } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  const last = Math.min(options.migrations ?? MIGRATIONS.length, MIGRATIONS.length);
  for (let i = applied; i < last; i++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    });
  }
  return db;
}

/** Runs `fn` as one write transaction. `fn` must be synchronous. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

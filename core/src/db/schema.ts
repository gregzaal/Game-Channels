import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Allowed values, inlined here because this file is also the drizzle-kit migration
 * entrypoint (its bundler can't resolve cross-file `.js` imports). Each MUST stay in
 * sync with the list of the same name in `domain/auth.ts`, `domain/fleets.ts` or
 * `domain/gameTypes.ts`; `schema.unit.test.ts` asserts they match.
 */
const AUTH_STATUSES = ['trial', 'active', 'grace', 'expired', 'blocked'] as const;
const FLEETS = ['prod'] as const;
const GAME_KINDS = ['game', 'app', 'unknown'] as const;
const GAME_SOURCES = ['seed', 'observed', 'admin'] as const;
const GUILD_GAME_STATES = [
  'creating',
  'active',
  'archiving',
  'archived',
  'restoring',
  'dormant',
  'removed',
  'blocked',
] as const;
const ACCESS_MODES = ['direct', 'promoting', 'role', 'demoting', 'thread'] as const;
const PLACED_BY = ['bot', 'person'] as const;
const GUILD_GAME_SOURCES = ['starter', 'auto', 'suggested', 'manual', 'adopted', 'import'] as const;
const MATCH_DISPOSITIONS = ['match', 'ignore', 'never_suggest', 'separate'] as const;
const MEMBERSHIP_STATES = ['joining', 'joined', 'leaving', 'left'] as const;
const MEMBERSHIP_SOURCES = ['auto', 'self', 'admin', 'import', 'found'] as const;
const UPDATE_KINDS = [
  'create',
  'alias',
  'quiet_report',
  'space',
  'delete_notice',
  'problem',
  'moved',
  'sorting_offer',
  'existing_channel',
] as const;
const UPDATE_STATES = ['open', 'accepted', 'dismissed', 'undone', 'expired', 'info'] as const;
const REQUEST_STATES = ['open', 'refused', 'added', 'told'] as const;
const OPERATION_KINDS = [
  'create',
  'promote',
  'demote',
  'split_category',
  'thread_to_channel',
  'archive',
  'restore',
  'remove_unused',
  'merge',
  'delete',
  'delete_archived',
  'switch_on',
  'open_channel',
] as const;
const OPERATION_STATES = ['running', 'done', 'failed', 'cancelled'] as const;
const GUILD_RESOURCE_KINDS = [
  'games_category',
  'archive_category',
  'directory_channel',
  'directory_message',
] as const;

/** One fleet today. The column defaults to `prod`, so a second identity is additive. */
const fleet = () => text('fleet', { enum: FLEETS }).notNull().default('prod');

/**
 * Drizzle schema. Postgres is the source of truth, and Discord a projection of it.
 *
 * Conventions:
 * - Discord snowflake ids are `text`, to avoid precision loss and keep them opaque.
 * - All timestamps are `timestamptz` with DB-side defaults. A `date` is a UTC day.
 * - Per-guild data is keyed by `guild_id`; a corrupt row quarantines to its
 *   guild without affecting others.
 *
 * Migrations are expand, then contract: add columns and tables first, and drop only
 * in a later release once nothing references them.
 */

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

// ---------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------

/** Per-guild settings and auth state. The settings cache is invalidated via NOTIFY. */
export const guilds = pgTable('guilds', {
  guildId: text('guild_id').primaryKey(),
  authStatus: text('auth_status', { enum: AUTH_STATUSES }).notNull().default('trial'),
  /** When the current trial/subscription window ends. */
  authExpiresAt: timestamp('auth_expires_at', { withTimezone: true }),
  /** When the current grace window ends (null = not in grace). */
  graceUntil: timestamp('grace_until', { withTimezone: true }),
  /**
   * When the bot was last removed from this guild (null = it is in the guild), across
   * all fleets. `guild_fleet_presence` is the per-fleet record.
   */
  botRemovedAt: timestamp('bot_removed_at', { withTimezone: true }),
  /** Display name, icon hash and owner, copied from the gateway. Hints, never ground truth. */
  name: text('name'),
  iconHash: text('icon_hash'),
  ownerId: text('owner_id'),
  preferredLocale: text('preferred_locale'),
  /** Locale of the first command run in this guild. Write-once, and carries no user ID. */
  firstCommandLocale: text('first_command_locale'),
  /** Latest member-count sample (a hint, never ground truth). */
  memberCount: integer('member_count'),
  memberCountUpdatedAt: timestamp('member_count_updated_at', { withTimezone: true }),
  /** What an admin chose, and nothing else. Shape and defaults: `domain/settings.ts`. */
  settings: jsonb('settings')
    .notNull()
    .default(sql`'{}'::jsonb`),
  /** The bot's own bookkeeping about the guild. */
  metadata: jsonb('metadata')
    .notNull()
    .default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Which fleets are present in a guild, and since when. */
export const guildFleetPresence = pgTable(
  'guild_fleet_presence',
  {
    guildId: text('guild_id').notNull(),
    fleet: fleet(),
    /** First time this fleet saw the guild. Never updated after insert. */
    firstSeenAt: createdAt(),
    /** When this fleet was removed (null = present). Cleared on re-add. */
    removedAt: timestamp('removed_at', { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.guildId, t.fleet] }),
    // "which guilds is this fleet in", for reconcile and the operator console.
    index('guild_fleet_presence_fleet_idx').on(t.fleet, t.removedAt),
  ],
);

/**
 * What the bot made or uses in a server besides game channels: its categories and the
 * directory. Kept apart from `guilds.settings`, so the bot and an admin never overwrite
 * each other's changes.
 */
export const guildResources = pgTable(
  'guild_resources',
  {
    guildId: text('guild_id')
      .notNull()
      .references(() => guilds.guildId, { onDelete: 'cascade' }),
    kind: text('kind', { enum: GUILD_RESOURCE_KINDS }).notNull(),
    /** Tells categories of one kind apart. A new one gets the highest plus one. */
    ordinal: integer('ordinal').notNull().default(0),
    discordId: text('discord_id').notNull(),
    /** Categories only: the name the bot gave it. Another one in Discord is a person's rename. */
    name: text('name'),
    /** Not used any more. Categories used to divide the alphabet between them. */
    rangeStart: text('range_start'),
    /** False once a person renames it: the bot then never deletes it. */
    managed: boolean('managed').notNull().default(true),
    /** Directory message only: hash of what was last rendered, to skip identical edits. */
    contentHash: text('content_hash'),
  },
  (t) => [primaryKey({ columns: [t.guildId, t.kind, t.ordinal] })],
);

// ---------------------------------------------------------------------------
// The catalogue. Global, and holds no member data.
// ---------------------------------------------------------------------------

/** Every game and app the bot knows by name. */
export const games = pgTable(
  'games',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    name: text('name').notNull(),
    kind: text('kind', { enum: GAME_KINDS }).notNull().default('unknown'),
    /** Position in the first preview's list of common games. Null for all others. */
    commonRank: integer('common_rank'),
    source: text('source', { enum: GAME_SOURCES }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  // Nulls are distinct in Postgres, so this constrains only the ranked games.
  (t) => [uniqueIndex('games_common_rank_key').on(t.commonRank)],
);

/** Every name a game is known by, normalised by `normaliseGameName`. */
export const gameNames = pgTable(
  'game_names',
  {
    normName: text('norm_name').primaryKey(),
    gameId: bigint('game_id', { mode: 'number' })
      .notNull()
      .references(() => games.id, { onDelete: 'cascade' }),
    displayName: text('display_name').notNull(),
  },
  (t) => [index('game_names_game_idx').on(t.gameId)],
);

/** Discord application ids that identify one game. Never a console's or launcher's own id. */
export const gameAppIds = pgTable(
  'game_app_ids',
  {
    applicationId: text('application_id').primaryKey(),
    gameId: bigint('game_id', { mode: 'number' })
      .notNull()
      .references(() => games.id, { onDelete: 'cascade' }),
  },
  (t) => [index('game_app_ids_game_idx').on(t.gameId)],
);

/** One row: the last catalogue seed applied to this database. */
export const catalogueState = pgTable(
  'catalogue_state',
  {
    id: smallint('id').primaryKey().default(1),
    seedVersion: integer('seed_version').notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [check('catalogue_state_one_row', sql`${t.id} = 1`)],
);

// ---------------------------------------------------------------------------
// Games in a server
// ---------------------------------------------------------------------------

/** One row per game in a server. */
export const guildGames = pgTable(
  'guild_games',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    guildId: text('guild_id')
      .notNull()
      .references(() => guilds.guildId, { onDelete: 'cascade' }),
    /** As shown in this server. */
    name: text('name').notNull(),
    /**
     * Decides its category and place in it (`gameSortKey`). Order rows with
     * `compareSortKeys` in code: the database's collation sorts differently.
     */
    sortKey: text('sort_key').notNull(),
    state: text('state', { enum: GUILD_GAME_STATES }).notNull().default('creating'),
    accessMode: text('access_mode', { enum: ACCESS_MODES }).notNull().default('direct'),
    channelId: text('channel_id'),
    /** The channel's name as the bot last knew it. Another name in Discord is a person's rename. */
    channelName: text('channel_name'),
    /** The category the bot last put it in. Another one in Discord is a person's move. */
    parentId: text('parent_id'),
    roleId: text('role_id'),
    /** `person` for a role an admin chose. The bot gives and takes it, and never deletes it. */
    roleBy: text('role_by', { enum: PLACED_BY }).notNull().default('bot'),
    /** Kept after a thread game moves to a channel, because its messages stay there. */
    threadId: text('thread_id'),
    /** `person` once someone moves or renames the channel. The bot then never moves it. */
    placedBy: text('placed_by', { enum: PLACED_BY }).notNull().default('bot'),
    source: text('source', { enum: GUILD_GAME_SOURCES }).notNull(),
    /** Last day anyone played it. No person attached. */
    lastPlayedOn: date('last_played_on', { mode: 'string' }),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    /** Set when a person brings a quiet game back, so it isn't archived again at once. */
    quietSnoozedUntil: timestamp('quiet_snoozed_until', { withTimezone: true }),
    /** What to put back on restore. Shape: `preArchiveSchema` in `domain/archive.ts`. */
    preArchive: jsonb('pre_archive'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /** An admin pressed Keep on a notice, so this archive is never deleted for its age. */
    keepArchive: boolean('keep_archive').notNull().default(false),
    /**
     * For a channel that a person made: the roles and bots that saw it until the bot made it
     * private, so that an admin can be told, or it can be undone.
     */
    hiddenFrom: jsonb('hidden_from').$type<{
      roles: string[];
      bots: string[];
      /** What `@everyone` had, as bit fields. Null for no entry, missing from before it was kept. */
      everyone?: { allow: string; deny: string } | null;
    }>(),
    /** The message at the top of its channel or thread. Null when it isn't known or was deleted. */
    introMessageId: text('intro_message_id'),
    /** A hash of what that message was last made to say. Another one means it is out of date. */
    introHash: text('intro_hash'),
    /** How active it is, for the order of channels. Only follows a clear change. */
    sortScore: doublePrecision('sort_score'),
  },
  (t) => [
    index('guild_games_guild_state_idx').on(t.guildId, t.state),
    // Nulls are distinct in Postgres, so these constrain only the ids that are set.
    uniqueIndex('guild_games_channel_key').on(t.channelId),
    uniqueIndex('guild_games_role_key').on(t.roleId),
    uniqueIndex('guild_games_thread_key').on(t.threadId),
  ],
);

/**
 * Which catalogue games lead to which channel, and what a server ignores.
 *
 * The primary key is what stops two triggers from creating the same game twice.
 */
export const guildGameMatches = pgTable(
  'guild_game_matches',
  {
    guildId: text('guild_id')
      .notNull()
      .references(() => guilds.guildId, { onDelete: 'cascade' }),
    gameId: bigint('game_id', { mode: 'number' })
      .notNull()
      .references(() => games.id),
    guildGameId: bigint('guild_game_id', { mode: 'number' }).references(() => guildGames.id, {
      onDelete: 'cascade',
    }),
    disposition: text('disposition', { enum: MATCH_DISPOSITIONS }).notNull(),
    /** An open channel of the server's own that is for this game, so it gets no other. */
    openChannelId: text('open_channel_id'),
  },
  (t) => [
    primaryKey({ columns: [t.guildId, t.gameId] }),
    index('guild_game_matches_game_idx').on(t.gameId),
    index('guild_game_matches_guild_game_idx').on(t.guildGameId),
    check(
      'guild_game_matches_target',
      sql`(${t.disposition} = 'match') = (${t.guildGameId} IS NOT NULL)`,
    ),
  ],
);

/**
 * The order of the channels in one category with games in it, as last seen, and which of them
 * keep their place. Shapes: `domain/channelOrder.ts`.
 */
export const channelOrders = pgTable(
  'channel_orders',
  {
    guildId: text('guild_id')
      .notNull()
      .references(() => guilds.guildId, { onDelete: 'cascade' }),
    categoryId: text('category_id').notNull(),
    /** Channel id to position. */
    known: jsonb('known').notNull(),
    /** False once an admin switched sorting off for this category. */
    sorted: boolean('sorted').notNull().default(true),
    /** A change that was sent, or was about to be. */
    pending: jsonb('pending'),
    /** Channels with a fixed place, in order. */
    pins: jsonb('pins')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Channels a person moved here from another category, until a card says so. */
    arrivals: jsonb('arrivals')
      .notNull()
      .default(sql`'[]'::jsonb`),
    lastPinnedAt: timestamp('last_pinned_at', { withTimezone: true }),
    /** Days in a row on which Discord refused the new order. */
    refusals: integer('refusals').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.guildId, t.categoryId] })],
);

/**
 * How many people wrote in a game's channel on a day, counted up to 3, and not who. Rows are
 * deleted after 28 days.
 */
export const channelMessageDays = pgTable(
  'channel_message_days',
  {
    guildId: text('guild_id')
      .notNull()
      .references(() => guilds.guildId, { onDelete: 'cascade' }),
    guildGameId: bigint('guild_game_id', { mode: 'number' })
      .notNull()
      .references(() => guildGames.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    writers: smallint('writers').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.guildGameId, t.day] }),
    index('channel_message_days_guild_idx').on(t.guildId),
  ],
);

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

/**
 * Who was seen playing what, as one date. Rows are deleted after 7 days.
 *
 * **No foreign keys, on purpose.** Rows from many servers are written in one statement,
 * and one server's missing parent row would fail the batch for all of them. An orphan
 * is harmless and gone within a week. Deleting a server must delete its rows here too.
 */
export const playActivity = pgTable(
  'play_activity',
  {
    guildId: text('guild_id').notNull(),
    gameId: bigint('game_id', { mode: 'number' }).notNull(),
    userId: text('user_id').notNull(),
    lastSeenOn: date('last_seen_on', { mode: 'string' }).notNull(),
  },
  (t) => [
    // In this order, so counting one game's players is a prefix scan.
    primaryKey({ columns: [t.guildId, t.gameId, t.userId] }),
    // For deleting one person's rows. No index on the date: it would make every update
    // dearer, and the nightly delete can afford a scan.
    index('play_activity_guild_user_idx').on(t.guildId, t.userId),
  ],
);

/**
 * Who has joined or left which game. This, not Discord, answers "how many members".
 * A `left` row is what makes leaving permanent.
 */
export const memberships = pgTable(
  'memberships',
  {
    guildId: text('guild_id')
      .notNull()
      .references(() => guilds.guildId, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    guildGameId: bigint('guild_game_id', { mode: 'number' })
      .notNull()
      .references(() => guildGames.id, { onDelete: 'cascade' }),
    state: text('state', { enum: MEMBERSHIP_STATES }).notNull(),
    source: text('source', { enum: MEMBERSHIP_SOURCES }).notNull(),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.guildId, t.userId, t.guildGameId] }),
    index('memberships_game_state_idx').on(t.guildGameId, t.state),
  ],
);

/** Rows exist only for people who changed the default. */
export const memberPrefs = pgTable(
  'member_prefs',
  {
    guildId: text('guild_id')
      .notNull()
      .references(() => guilds.guildId, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    /** Off means never added, never recorded and never counted. */
    autoAdd: boolean('auto_add').notNull().default(true),
  },
  (t) => [primaryKey({ columns: [t.guildId, t.userId] })],
);

// ---------------------------------------------------------------------------
// Work and what was said about it
// ---------------------------------------------------------------------------

/** Every card and report in a server's updates channel. */
export const updates = pgTable(
  'updates',
  {
    /** Used in button ids. */
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    guildId: text('guild_id')
      .notNull()
      .references(() => guilds.guildId, { onDelete: 'cascade' }),
    gameId: bigint('game_id', { mode: 'number' }).references(() => games.id, {
      onDelete: 'set null',
    }),
    kind: text('kind', { enum: UPDATE_KINDS }).notNull(),
    /**
     * What the card is about, which with `kind` makes it unique while open: `game:12`,
     * `guild_game:7`, `missing_manage_roles`. Always set, because a unique index on a
     * nullable `game_id` would let every problem card without a game be posted twice.
     */
    subject: text('subject').notNull(),
    state: text('state', { enum: UPDATE_STATES }).notNull().default('open'),
    channelId: text('channel_id'),
    messageId: text('message_id'),
    /** For example, the games a report archived, for Undo. */
    payload: jsonb('payload')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** "Not now" waits until this time. */
    snoozeUntil: timestamp('snooze_until', { withTimezone: true }),
    resolvedBy: text('resolved_by'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('updates_open_key')
      .on(t.guildId, t.kind, t.subject)
      .where(sql`state = 'open'`),
    index('updates_guild_idx').on(t.guildId, t.createdAt),
    index('updates_game_idx').on(t.gameId),
  ],
);

/**
 * Who asked for a channel for a game, on the card that asks an admin. Deleted after 30 days,
 * and when the person leaves the server.
 */
export const gameRequests = pgTable(
  'game_requests',
  {
    /** A game has one open card at most, so this also allows one open request per person. */
    updateId: bigint('update_id', { mode: 'number' })
      .notNull()
      .references(() => updates.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    guildId: text('guild_id')
      .notNull()
      .references(() => guilds.guildId, { onDelete: 'cascade' }),
    gameId: bigint('game_id', { mode: 'number' })
      .notNull()
      .references(() => games.id),
    state: text('state', { enum: REQUEST_STATES }).notNull().default('open'),
    /** It opened the card, which is what the daily limit counts. */
    opened: boolean('opened').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.updateId, t.userId] }),
    index('game_requests_guild_user_idx').on(t.guildId, t.userId),
    index('game_requests_game_idx').on(t.gameId),
  ],
);

/**
 * How often the admins said "Not now" to a person's requests for a game. Deleted when the
 * person leaves the server, and when the game gets a channel.
 */
export const gameRequestWaits = pgTable(
  'game_request_waits',
  {
    guildId: text('guild_id')
      .notNull()
      .references(() => guilds.guildId, { onDelete: 'cascade' }),
    gameId: bigint('game_id', { mode: 'number' })
      .notNull()
      .references(() => games.id),
    /** `everyone` for the wait that holds for the whole server. */
    userId: text('user_id').notNull(),
    refusals: integer('refusals').notNull(),
    /** Null means for good, after "Never". */
    until: timestamp('until', { withTimezone: true }),
    /** What `until` was before the last answer, for Undo. */
    wasUntil: timestamp('was_until', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.guildId, t.gameId, t.userId] }),
    index('game_request_waits_game_idx').on(t.gameId),
  ],
);

/**
 * Every change to a server that takes more than one step, with its progress.
 *
 * A step does its Discord call, saves the result here and advances, so a process that
 * stops anywhere resumes from the saved step.
 */
export const operations = pgTable(
  'operations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    guildId: text('guild_id')
      .notNull()
      .references(() => guilds.guildId, { onDelete: 'cascade' }),
    kind: text('kind', { enum: OPERATION_KINDS }).notNull(),
    guildGameId: bigint('guild_game_id', { mode: 'number' }).references(() => guildGames.id, {
      onDelete: 'set null',
    }),
    step: text('step').notNull(),
    state: text('state', { enum: OPERATION_STATES }).notNull().default('running'),
    /** Discord ids saved so far, and what Undo needs. */
    payload: jsonb('payload')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Finished rows stay for 30 days, so a key must name the occasion and not just the game. */
    idempotencyKey: text('idempotency_key').notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('operations_idempotency_key').on(t.idempotencyKey),
    index('operations_running_idx')
      .on(t.guildId)
      .where(sql`state = 'running'`),
    index('operations_guild_game_idx').on(t.guildGameId),
  ],
);

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

/**
 * Operational conditions worth telling someone about.
 *
 * The unique index is PARTIAL, on unresolved rows only: a total constraint would let
 * the first occurrence of a repeating condition silence every later one.
 */
export const alerts = pgTable(
  'alerts',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    /**
     * Which fleet the condition was observed on. Plain text, not the FLEETS
     * enum, for the same reason `metrics_hourly.fleet` is: the out-of-process
     * checker raises alerts that are about the cluster rather than about a bot,
     * and needs a value (`shared`) that is not a fleet.
     */
    fleet: text('fleet').notNull().default('prod'),
    /** Stable slug for the CONDITION: `db.ping`, `reconcile.failed`. */
    key: text('key').notNull(),
    /**
     * What the condition is about, when that narrows it: a guild id, a shard
     * id, a metric name. Empty string when the condition is fleet-wide, rather
     * than null, so it can sit in a unique index without null semantics.
     */
    target: text('target').notNull().default(''),
    /**
     * Who should see it. The two populations only partly overlap: shard-lease
     * health is meaningless to a self-hoster and a permission failure is
     * theirs alone to fix.
     */
    audience: text('audience', { enum: ['hosted', 'self_host', 'both'] })
      .notNull()
      .default('hosted'),
    severity: text('severity', { enum: ['info', 'warn', 'critical'] })
      .notNull()
      .default('warn'),
    message: text('message').notNull(),
    details: jsonb('details')
      .notNull()
      .default(sql`'{}'::jsonb`),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    /** Bumped each time the condition is seen again while still open. */
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    occurrences: integer('occurrences').notNull().default(1),
    /**
     * Set when the condition stops being true. An alert that resolves itself is
     * still worth keeping: "this flapped nine times last week" is a different
     * and more useful fact than nine unrelated rows.
     */
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    /**
     * Claim lease for the retry loop. `FOR UPDATE ... SKIP LOCKED` is not sufficient on its own: the row
     * lock dies with the claiming transaction and the Discord post deliberately
     * happens after the commit, so the lock only separates *simultaneous*
     * claims. This is what stops two instances a second apart both sending.
     */
    claimedUntil: timestamp('claimed_until', { withTimezone: true }),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    /**
     * When someone was last told this condition is STILL true.
     *
     * `delivered_at` answers "was this ever sent", which is the wrong question
     * for an outage nobody has fixed: the first message goes out, the row keeps
     * being re-stamped by the watcher, and the channel says nothing for the
     * next seventeen hours. This column is what the reminder loop claims over,
     * so a critical that stays open keeps saying so on a timer.
     *
     * Null means never reminded, which reads as "due one interval after it
     * opened" rather than "due now" -- see `claimReminders`.
     */
    lastRemindedAt: timestamp('last_reminded_at', { withTimezone: true }),
  },
  (t) => [
    /**
     * Partial, on open rows only. See the note above: a total constraint would
     * mean a condition that recurs after being resolved could never open again.
     */
    uniqueIndex('alerts_open_key')
      .on(t.fleet, t.key, t.target)
      .where(sql`resolved_at IS NULL`),
    index('alerts_undelivered_idx')
      .on(t.openedAt)
      .where(sql`delivered_at IS NULL`),
    /**
     * What the retry loop actually claims over.
     *
     * `alerts_undelivered_idx` above is not it: nothing set `delivered_at`
     * until the delivery loop existed, so that partial index covered 100% of
     * the table and was worth nothing. This one also excludes resolved rows,
     * which is the difference between "still true and nobody has been told"
     * and "was true once".
     */
    index('alerts_claimable_idx')
      .on(t.fleet, t.openedAt)
      .where(sql`delivered_at IS NULL AND resolved_at IS NULL`),
    index('alerts_recent_idx').on(t.openedAt),
  ],
);

// ---------------------------------------------------------------------------
// Coordination
// ---------------------------------------------------------------------------

/** Shard ownership leases. A heartbeated row grants an instance a shard. */
export const shardLeases = pgTable(
  'shard_leases',
  {
    /**
     * Fleet-scoped: two fleets shard independently and would otherwise fight
     * over shard 0. Part of the primary key, not just a column.
     */
    fleet: fleet(),
    shardId: integer('shard_id').notNull(),
    /** Total shard count this lease was claimed under. */
    totalShards: integer('total_shards').notNull(),
    /** The instance currently holding the lease (null = unclaimed). */
    instanceId: text('instance_id'),
    /** Last heartbeat; an expired heartbeat lets another instance re-claim. */
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.fleet, t.shardId] }),
    index('shard_leases_instance_idx').on(t.instanceId),
  ],
);

/**
 * Per-bucket identify spacing. Discord requires identifies within a
 * `max_concurrency` bucket (`shardId % max_concurrency`) to be spaced apart; this
 * row records the last identify time per bucket so the identify throttler can
 * serialize them cluster-wide (checked under the identify advisory lock).
 */
export const identifyBuckets = pgTable(
  'identify_buckets',
  {
    /**
     * Fleet-scoped because Discord's `max_concurrency` is per APPLICATION. A
     * shared bucket would make one fleet delay the other's identifies and
     * compute the wrong spacing for both.
     */
    fleet: fleet(),
    bucket: integer('bucket').notNull(),
    lastIdentifyAt: timestamp('last_identify_at', { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.fleet, t.bucket] })],
);

/**
 * Last-run bookkeeping for jobs that one instance runs per window. Checked and
 * updated under a per-job advisory lock, the same pattern as `identify_buckets`.
 */
export const jobRuns = pgTable('job_runs', {
  job: text('job').primaryKey(),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  /** Instance that ran it last (diagnostics). */
  lastRunBy: text('last_run_by'),
  updatedAt: updatedAt(),
});

/** DB-backed feature flags / kill-switches togglable without a deploy. */
export const runtimeFlags = pgTable(
  'runtime_flags',
  {
    /** Fleet-scoped: pausing beta must not pause production. */
    fleet: fleet(),
    key: text('key').notNull(),
    value: jsonb('value').notNull(),
    description: text('description'),
    updatedBy: text('updated_by'),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.fleet, t.key] })],
);

/** Append-only log of operational actions (flag changes, forced reconciles, blocks). */
export const opsAudit = pgTable(
  'ops_audit',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    /** Who performed the action: 'agent', 'system', or a human identifier. */
    actor: text('actor').notNull(),
    /** What action was taken (e.g. 'flag.set', 'guild.block', 'reconcile.force'). */
    action: text('action').notNull(),
    /** Optional target (e.g. a guild id or flag key). */
    target: text('target'),
    /**
     * Which fleet acted. NULLABLE on purpose: actions taken from the web
     * console originate outside any fleet, and recording a fleet for them
     * would be a lie rather than a default.
     */
    fleet: text('fleet', { enum: FLEETS }),
    /** Why, and any structured details. */
    details: jsonb('details')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [index('ops_audit_created_idx').on(t.createdAt)],
);

// ---------------------------------------------------------------------------
// Metric store. Two narrow tables hold every
// operational time series; `domain/metrics.ts` owns what each name means.
// ---------------------------------------------------------------------------

/**
 * The fleet column on a metric row: a `Fleet`, or the literal `'shared'` for a
 * fact about the customer base rather than about one bot.
 *
 * Deliberately plain `text` and NOT the `FLEETS` enum, and deliberately NOT
 * NULL. See `METRIC_SHARED_SCOPE` in `domain/metrics.ts` for the reasoning:
 * nullable is impossible in a primary key, and widening `Fleet` to carry
 * `'shared'` would leak a non-fleet into `shard_leases`, `runtime_flags` and the
 * advisory-lock ordinals.
 */
const metricFleet = () => text('fleet').notNull().default('prod');

/**
 * The writing instance, or `''` for a row nobody owns privately.
 *
 * This column is what makes a counter write idempotent instead of additive. Each
 * instance owns its own row per bucket and rewrites its own running total, so a
 * retried flush lands on the same number rather than doubling it (golden rule 1,
 * applied to telemetry). Readers sum across instances. Rows computed by the
 * cluster-singleton rollup are shared facts and carry `''`.
 */
const metricInstance = () => text('instance').notNull().default('');

/**
 * Hourly operational metrics.
 *
 * The five-column primary key is the whole design and every part earns its
 * place: `bucket` is when, `metric` is what, `fleet` is whose bot (or nobody's),
 * `instance` is which writer (see above), and `key` is the metric's own
 * dimension - a command name, an auth status, a tier - or `''` for a metric with
 * no dimension.
 *
 * Retention is 90 days here and forever in {@link metricsDaily}.
 */
export const metricsHourly = pgTable(
  'metrics_hourly',
  {
    /** `date_trunc('hour', ...)`, UTC. */
    bucket: timestamp('bucket', { withTimezone: true }).notNull(),
    metric: text('metric').notNull(),
    fleet: metricFleet(),
    instance: metricInstance(),
    key: text('key').notNull().default(''),
    value: bigint('value', { mode: 'number' }).notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.bucket, t.metric, t.fleet, t.instance, t.key] }),
    /**
     * "One metric over time" is every chart's query, and the primary key leads
     * with `bucket`, so it cannot serve it without scanning every metric in the
     * range.
     */
    index('metrics_hourly_metric_idx').on(t.metric, t.bucket),
  ],
);

/**
 * Daily operational metrics, kept forever.
 *
 * Derived from {@link metricsHourly} by a recompute-and-overwrite rollup, which
 * is what makes re-running it idempotent, and **collapses `instance` to `''`**:
 * nobody asks which machine created rooms on a given day two years ago, and
 * machine ids churn, so keeping them here would grow the long-term table without
 * bound for no reader.
 */
export const metricsDaily = pgTable(
  'metrics_daily',
  {
    /** `date_trunc('day', ...)`, UTC. */
    bucket: timestamp('bucket', { withTimezone: true }).notNull(),
    metric: text('metric').notNull(),
    fleet: metricFleet(),
    instance: metricInstance(),
    key: text('key').notNull().default(''),
    value: bigint('value', { mode: 'number' }).notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.bucket, t.metric, t.fleet, t.instance, t.key] }),
    index('metrics_daily_metric_idx').on(t.metric, t.bucket),
  ],
);

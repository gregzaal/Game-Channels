/**
 * The closed sets of values stored in the game tables.
 *
 * `db/schema.ts` repeats these literals, because drizzle-kit's bundler can't follow
 * cross-file `.js` imports. `schema.unit.test.ts` asserts the two match.
 */

/** What a catalogue entry is. `app` entries never get a channel unless an admin asks. */
export const GAME_KINDS = ['game', 'app', 'unknown'] as const;
export type GameKind = (typeof GAME_KINDS)[number];

export const GAME_SOURCES = ['seed', 'observed', 'admin'] as const;
export type GameSource = (typeof GAME_SOURCES)[number];

/**
 * Where one server's game is in its life.
 *
 *  - `creating`: recorded, but the channel may not exist yet.
 *  - `active`: has a channel or a thread.
 *  - `archiving`, `archived`, `restoring`: read-only under "Archived games", and the ways in and out.
 *  - `dormant`: the unused channel was removed. Members are kept for when it returns.
 *  - `removed`: a person deleted the channel, or an admin stopped tracking the game.
 *  - `blocked`: can't go on until something in the server is fixed.
 */
export const GUILD_GAME_STATES = [
  'creating',
  'active',
  'archiving',
  'archived',
  'restoring',
  'dormant',
  'removed',
  'blocked',
] as const;
export type GuildGameState = (typeof GUILD_GAME_STATES)[number];

/** How a game's members get to see it. The two `-ing` modes are safe to stop and resume in. */
export const ACCESS_MODES = ['direct', 'promoting', 'role', 'demoting', 'thread'] as const;
export type AccessMode = (typeof ACCESS_MODES)[number];

export const PLACED_BY = ['bot', 'person'] as const;
export type PlacedBy = (typeof PLACED_BY)[number];

export const GUILD_GAME_SOURCES = [
  'starter',
  'auto',
  'suggested',
  'manual',
  'adopted',
  'import',
] as const;
export type GuildGameSource = (typeof GUILD_GAME_SOURCES)[number];

/**
 * What a server does with a catalogue game.
 *
 *  - `match`: leads to one of the server's game channels.
 *  - `ignore`: not a game here. Never recorded.
 *  - `never_suggest`: a game, but the admin doesn't want a channel for it.
 *  - `separate`: a beta or demo that this server wants kept apart from its base game,
 *    which is what Undo on an automatic alias records.
 */
export const MATCH_DISPOSITIONS = ['match', 'ignore', 'never_suggest', 'separate'] as const;
export type MatchDisposition = (typeof MATCH_DISPOSITIONS)[number];

export const MEMBERSHIP_STATES = ['joining', 'joined', 'leaving', 'left'] as const;
export type MembershipState = (typeof MEMBERSHIP_STATES)[number];

/** `found` is someone who already had access when the bot looked. */
export const MEMBERSHIP_SOURCES = ['auto', 'self', 'admin', 'import', 'found'] as const;
export type MembershipSource = (typeof MEMBERSHIP_SOURCES)[number];

export const UPDATE_KINDS = [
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
export type UpdateKind = (typeof UPDATE_KINDS)[number];

export const UPDATE_STATES = [
  'open',
  'accepted',
  'dismissed',
  'undone',
  'expired',
  'info',
] as const;
export type UpdateState = (typeof UPDATE_STATES)[number];

/** A person's request for a game: `added` to its channel, then `told` that it is ready. */
export const REQUEST_STATES = ['open', 'refused', 'added', 'told'] as const;
export type RequestState = (typeof REQUEST_STATES)[number];

export const OPERATION_KINDS = [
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
export type OperationKind = (typeof OPERATION_KINDS)[number];

export const OPERATION_STATES = ['running', 'done', 'failed', 'cancelled'] as const;
export type OperationState = (typeof OPERATION_STATES)[number];

export const GUILD_RESOURCE_KINDS = [
  'games_category',
  'archive_category',
  'directory_channel',
  'directory_message',
] as const;
export type GuildResourceKind = (typeof GUILD_RESOURCE_KINDS)[number];

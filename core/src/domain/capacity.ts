import { DISCORD_LIMITS, type Limits } from './limits.js';

/**
 * Where a new game can live.
 *
 * `blocked` means neither a channel nor a thread is possible. One card says why, and the
 * game waits.
 */
export type HomeDecision =
  | { home: 'channel' }
  | { home: 'thread' }
  | { home: 'blocked'; reason: 'no_thread_permission' | 'no_directory' };

export interface SpaceInput {
  /** Every channel and category in the server, whoever made it. */
  channels: number;
  /** Channels this needs: 1, or 2 when a category has to be made as well. */
  needed: number;
  /** Whether the bot may create and manage private threads. */
  canUseThreads: boolean;
  /** Whether the directory channel exists. Threads live in it. */
  hasDirectory: boolean;
  limits: Pick<Limits, 'threadsFrom'>;
}

/** Decides between a channel and a private thread for a game that has neither. */
export function decideHome(input: SpaceInput): HomeDecision {
  if (input.channels + input.needed <= input.limits.threadsFrom) return { home: 'channel' };
  if (!input.canUseThreads) return { home: 'blocked', reason: 'no_thread_permission' };
  if (!input.hasDirectory) return { home: 'blocked', reason: 'no_directory' };
  return { home: 'thread' };
}

export interface ThreadGame {
  guildGameId: number;
  members: number;
  /** Different people in the last 7 days. */
  players: number;
}

/** Members at which a thread is treated as full, a little before Discord says so. */
const THREAD_NEARLY_FULL = DISCORD_LIMITS.threadMembers - 50;

/**
 * Which thread game gets a channel next, or null while there is no room.
 *
 * A thread that is nearly full goes first, because nobody else can join it. Then the game
 * most people played this week. The gap between `channelsBelow` and `threadsFrom` keeps a
 * server from going back and forth.
 */
export function nextThreadToMove(
  channels: number,
  threads: readonly ThreadGame[],
  limits: Pick<Limits, 'channelsBelow'>,
): ThreadGame | null {
  if (channels >= limits.channelsBelow) return null;
  const full = (g: ThreadGame) => Number(g.members >= THREAD_NEARLY_FULL);
  return (
    [...threads].sort(
      (a, b) =>
        full(b) - full(a) ||
        b.players - a.players ||
        b.members - a.members ||
        a.guildGameId - b.guildGameId,
    )[0] ?? null
  );
}

/**
 * Whether to suggest deleting old archives: the server has run out of channels, archives
 * are the largest part of what the bot holds, and the admin hasn't chosen yet. The caller
 * posts it once.
 */
export function shouldSuggestArchiveDeletion(input: {
  channels: number;
  archived: number;
  active: number;
  deleteArchivedAfterDays: number | null;
  limits: Pick<Limits, 'threadsFrom'>;
}): boolean {
  return (
    input.deleteArchivedAfterDays === null &&
    input.channels >= input.limits.threadsFrom &&
    input.archived > input.active
  );
}

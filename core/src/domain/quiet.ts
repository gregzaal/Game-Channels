import type { AccessMode, GuildGameSource, GuildGameState } from './gameTypes.js';

/** Quiet channels handled in one day, so that one report's picker can hold them all. */
export const QUIET_PER_DAY = 25;

/** Notice given before an old archive is deleted, and the wait after switching that on. */
export const DELETE_NOTICE_DAYS = 30;

const DAY_MS = 86_400_000;
const DISCORD_EPOCH = 1_420_070_400_000n;

/** When Discord made an object, from its id. */
export function snowflakeTime(id: string): Date {
  return new Date(Number((BigInt(id) >> 22n) + DISCORD_EPOCH));
}

/** The lowest id that something made at this moment can have. */
export function snowflakeAt(at: Date): string {
  return String((BigInt(at.getTime()) - DISCORD_EPOCH) << 22n);
}

/** Channels the bot created for itself. Only these can be removed when unused. */
const REMOVABLE: ReadonlySet<GuildGameSource> = new Set(['starter', 'auto', 'suggested', 'manual']);

export interface QuietGame {
  guildGameId: number;
  state: GuildGameState;
  accessMode: AccessMode;
  source: GuildGameSource;
  channelId: string;
  /** When the bot began to look after it. Nobody knows who played it before that. */
  createdAt: Date;
  /** UTC day, or null when nobody was ever seen playing it here. */
  lastPlayedOn: string | null;
  /**
   * The channel's `last_message_id` from a fresh channel list. Null means the channel
   * never had a message. Undefined means it couldn't be read, and the game is skipped.
   */
  lastMessageId: string | null | undefined;
  quietSnoozedUntil: Date | null;
}

export interface QuietPlan {
  /**
   * The most quiet first. `check_unused` means: make it read-only, run {@link proveUnused},
   * then remove it if that says so and archive it if not.
   */
  actions: { guildGameId: number; action: 'archive' | 'check_unused'; idleDays: number }[];
  /** Quiet games left for the coming days. The report says how many. */
  remaining: number;
}

/**
 * Finds the games to archive or remove today.
 *
 * A game is quiet when nobody played it and nobody posted for the chosen number of days, and
 * both the channel and the bot's own record of it are older than that. So a channel that was
 * imported or taken over gets the full time first, however long nobody has written in it.
 */
export function planQuiet(
  games: readonly QuietGame[],
  options: {
    /** The server's setting. Null means never. */
    quietDays: number | null;
    /** Channels already archived or removed today by this rule. */
    doneToday: number;
    now: Date;
  },
): QuietPlan {
  const { quietDays, now } = options;
  if (quietDays === null) return { actions: [], remaining: 0 };
  const cutoff = now.getTime() - quietDays * DAY_MS;

  const quiet = games
    .flatMap((game) => {
      if (game.state !== 'active' || game.accessMode === 'thread') return [];
      if (game.lastMessageId === undefined) return [];
      if (game.quietSnoozedUntil && game.quietSnoozedUntil > now) return [];
      const lastUse = Math.max(
        snowflakeTime(game.channelId).getTime(),
        game.createdAt.getTime(),
        game.lastMessageId === null ? 0 : snowflakeTime(game.lastMessageId).getTime(),
        // Played at any moment of that day.
        game.lastPlayedOn === null ? 0 : Date.parse(game.lastPlayedOn) + DAY_MS,
      );
      return lastUse < cutoff ? [{ game, lastUse }] : [];
    })
    .sort((a, b) => a.lastUse - b.lastUse || a.game.guildGameId - b.game.guildGameId);

  const today = quiet.slice(0, Math.max(0, QUIET_PER_DAY - options.doneToday));
  return {
    actions: today.map(({ game, lastUse }) => ({
      guildGameId: game.guildGameId,
      idleDays: Math.floor((now.getTime() - lastUse) / DAY_MS),
      action: REMOVABLE.has(game.source) ? 'check_unused' : 'archive',
    })),
    remaining: quiet.length - today.length,
  };
}

/** Messages to ask for when checking a channel. More than this can't be proven unused. */
export const UNUSED_CHECK_MESSAGES = 100;

/** What was read from a channel, all of it after the channel became read-only. */
export interface UnusedEvidence {
  source: GuildGameSource;
  botId: string;
  /** Whether the read-only change had landed before anything below was read. */
  readOnlyFirst: boolean;
  /** The channel's `last_message_id`, or undefined when it couldn't be read. */
  lastMessageId: string | null | undefined;
  /** The latest {@link UNUSED_CHECK_MESSAGES} messages, or null when the read failed. */
  messages: readonly { id: string; authorId: string }[] | null;
  /** Active and archived threads, public and private, or null when a read failed. */
  threads: number | null;
}

export type UnusedVerdict =
  | { unused: true }
  | {
      unused: false;
      reason:
        | 'not_ours'
        | 'not_read_only'
        | 'read_failed'
        | 'has_threads'
        | 'too_many_messages'
        | 'someone_wrote'
        | 'message_deleted';
    };

/**
 * Whether it is certain that nobody but the bot ever wrote in a channel.
 *
 * This guards the only deletion that no person chose, so every doubt means no, and the
 * channel is archived instead.
 */
export function proveUnused(evidence: UnusedEvidence): UnusedVerdict {
  const no = (reason: Extract<UnusedVerdict, { unused: false }>['reason']): UnusedVerdict => ({
    unused: false,
    reason,
  });

  const { messages, lastMessageId } = evidence;
  if (!REMOVABLE.has(evidence.source)) return no('not_ours');
  if (!evidence.readOnlyFirst) return no('not_read_only');
  if (messages === null || evidence.threads === null || lastMessageId === undefined) {
    return no('read_failed');
  }
  if (evidence.threads > 0) return no('has_threads');
  // A full page may have more behind it.
  if (messages.length >= UNUSED_CHECK_MESSAGES) return no('too_many_messages');
  if (messages.some((m) => m.authorId !== evidence.botId)) return no('someone_wrote');
  // Discord keeps the id of the last message after it is deleted, so an id that isn't on
  // the list belonged to a message someone took away.
  if (lastMessageId !== null && !messages.some((m) => m.id === lastMessageId)) {
    return no('message_deleted');
  }
  return { unused: true };
}

export interface ArchivedGame {
  guildGameId: number;
  archivedAt: Date;
  /** When its deletion was announced, or null. */
  noticedAt: Date | null;
  /** Whether an admin pressed Keep. */
  kept: boolean;
}

export interface ArchiveDeletionPlan {
  /** Announce these now. They are deleted {@link DELETE_NOTICE_DAYS} days later at the earliest. */
  notice: number[];
  delete: number[];
}

/**
 * Which archives to announce for deletion and which to delete.
 *
 * Nothing goes without a notice at least 30 days old, and nothing in the first 30 days
 * after the setting was switched on or changed.
 */
export function planArchiveDeletion(
  games: readonly ArchivedGame[],
  options: { afterDays: number | null; setAt: Date | null; now: Date },
): ArchiveDeletionPlan {
  const { afterDays, setAt } = options;
  const plan: ArchiveDeletionPlan = { notice: [], delete: [] };
  if (afterDays === null || setAt === null) return plan;
  const now = options.now.getTime();
  const wait = DELETE_NOTICE_DAYS * DAY_MS;

  for (const game of games) {
    if (game.kept) continue;
    const due = Math.max(game.archivedAt.getTime() + afterDays * DAY_MS, setAt.getTime() + wait);
    // A notice from before the setting last changed announced something else.
    if (game.noticedAt === null || game.noticedAt < setAt) {
      if (now >= due - wait) plan.notice.push(game.guildGameId);
    } else if (now >= Math.max(due, game.noticedAt.getTime() + wait)) {
      plan.delete.push(game.guildGameId);
    }
  }
  return plan;
}

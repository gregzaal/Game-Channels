import {
  nextThreadToMove,
  OVERWRITE_MEMBER,
  OVERWRITE_ROLE,
  PERMISSIONS,
  settableBits,
  type Overwrite,
} from '@game-channels/core';
import type { GamesContext } from './context.js';
import type { Result } from './discordActions.js';
import type { OperationEngine } from './engine.js';

const { createPrivateThreads, manageThreads, sendMessagesInThreads, addReactions } = PERMISSIONS;
/** Off until the reconciler knows about threads. */
export const THREADS_READY: boolean = false;
const NEEDED = createPrivateThreads | manageThreads | sendMessagesInThreads;

/**
 * Private threads for games, under the channel people pick their games in. They are only
 * used where a server has no room for more channels.
 */
export class Threads {
  constructor(
    private readonly ctx: GamesContext,
    private readonly engine: OperationEngine,
  ) {}

  /** Whether the bot may make threads in the server as a whole. */
  allowed(guildId: string): boolean {
    if (!THREADS_READY) return false;
    const held = this.ctx.deps.discord.botPermissions(guildId) ?? 0n;
    return (held & PERMISSIONS.administrator) !== 0n || (held & NEEDED) === NEEDED;
  }

  /** The channel threads go in, if it exists. */
  async home(guildId: string): Promise<string | undefined> {
    const { discord, resources } = this.ctx.deps;
    const [row] = await resources.list(guildId, 'directory_channel');
    return discord.cachedChannels(guildId)?.find((c) => c.id === row?.discordId && !c.hidden)?.id;
  }

  /**
   * Lets the bot open threads in the directory, and lets people write and react in those they
   * are in. Until the first thread, nobody can do either there.
   */
  async open(guildId: string, channelId: string): Promise<Result> {
    const { discord } = this.ctx.deps;
    const fresh = await discord.getChannel(guildId, channelId);
    if (!fresh.ok) return fresh;
    const settable = settableBits(discord.botPermissions(guildId) ?? 0n);
    const change = (
      type: Overwrite['type'],
      id: string,
      allow: bigint,
      clear: bigint,
    ): Overwrite | null => {
      const now = fresh.value.overwrites.find((o) => o.type === type && o.id === id);
      const before = now ?? { id, type, allow: 0n, deny: 0n };
      const after = {
        ...before,
        allow: (before.allow | allow) & settable,
        deny: before.deny & ~(allow | clear) & settable,
      };
      return after.allow === before.allow && after.deny === before.deny ? null : after;
    };
    const everyone = sendMessagesInThreads | addReactions;
    for (const entry of [
      change(OVERWRITE_MEMBER, discord.botId, NEEDED, 0n),
      change(OVERWRITE_ROLE, guildId, 0n, everyone),
    ]) {
      if (!entry) continue;
      const result = await discord.putOverwrite(guildId, channelId, entry, 'Threads for games');
      if (!result.ok) return result;
    }
    return { ok: true, value: undefined };
  }

  /** Archives a thread for good: only moderators can open it again. */
  async close(guildId: string, threadId: string, reason: string): Promise<Result> {
    const { discord } = this.ctx.deps;
    const thread = await discord.getThread(guildId, threadId);
    if (!thread.ok) {
      return thread.failure.kind === 'missing' ? { ok: true, value: undefined } : thread;
    }
    const { archived, locked } = thread.value;
    if (archived && locked) return { ok: true, value: undefined };
    if (archived) {
      const opened = await discord.editThread(guildId, threadId, { archived: false }, reason);
      if (!opened.ok) return opened;
    }
    return discord.editThread(guildId, threadId, { archived: true, locked: true }, reason);
  }

  async reopen(guildId: string, threadId: string, reason: string): Promise<Result> {
    const edit = { archived: false, locked: false };
    return this.ctx.deps.discord.editThread(guildId, threadId, edit, reason);
  }

  /** Starts giving the busiest thread game a channel, if there is room by now. */
  async consider(guildId: string): Promise<void> {
    const { discord, games, memberships, operations } = this.ctx.deps;
    const { hold, paused, limits } = await this.ctx.policy();
    const channels = discord.cachedChannels(guildId);
    if (hold || paused || !channels || channels.length >= limits.channelsBelow) return;
    const threads = (await games.list(guildId, ['active'])).filter(
      (g) => g.accessMode === 'thread',
    );
    if (threads.length === 0) return;
    if ((await operations.running(guildId)).some((o) => o.kind === 'thread_to_channel')) return;
    const now = this.ctx.now();
    const members = await memberships.counts(guildId);
    const week = await games.weeklyPlayers(guildId, now);
    const next = nextThreadToMove(
      channels.length,
      threads.map((g) => ({
        guildGameId: g.id,
        members: members.get(g.id) ?? 0,
        players: week.get(g.id) ?? 0,
      })),
      limits,
    );
    if (!next) return;
    await operations.add([
      {
        guildId,
        guildGameId: next.guildGameId,
        kind: 'thread_to_channel',
        step: 'prepare',
        idempotencyKey: `thread_to_channel:${next.guildGameId}:${now.toISOString()}`,
        createdAt: now,
      },
    ]);
    this.engine.wake(guildId);
  }
}

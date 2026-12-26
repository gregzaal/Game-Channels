import { inspectOverwrites, type GuildGameRow, type MembershipRecord } from '@game-channels/core';
import { mdName } from '../../ui/text.js';
import { noteView } from '../../ui/views/updates.js';
import type { AccessWriter, SyncResult } from './access.js';
import { subjects, type Cards } from './cards.js';
import type { GamesContext } from './context.js';
import type { ChannelInfo } from './discordActions.js';
import { isOutage, type OperationEngine } from './engine.js';
import type { PermissionCheck } from './permissions.js';
import type { Players } from './players.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Changes that arrive together, such as a permission sync, are looked at together. */
const EVENT_MS = 3_000;
const RETRY_MS = [30_000, 2 * MINUTE_MS, 10 * MINUTE_MS];
const LOOKUP_CHUNK = 100;
const MAX_PASSES = 4;
/** Finished operations are kept this long, to see what happened. */
const KEEP_OPERATIONS_MS = 30 * DAY_MS;

export type ReconcileReason = 'ready' | 'daily' | 'resumed';

/** The minute of the UTC day a server's daily pass runs at. Spreads servers over the day. */
export function dailyMinute(guildId: string): number {
  return Number((BigInt(guildId) >> 22n) % 1440n);
}

export interface ReconcilerDeps {
  ctx: GamesContext;
  engine: OperationEngine;
  access: AccessWriter;
  players: Players;
  cards: Cards;
  permissions: PermissionCheck;
  /** Servers this process is connected to. */
  guildIds: () => Iterable<string>;
}

/**
 * Finds out where Discord and the database disagree, and settles it.
 *
 * Something a person did is accepted. Something the bot left unfinished is finished. What
 * looks like damage is repaired. The cache only says where to look: before anything is
 * concluded, the channel is read from Discord, because a channel missing from a list or a
 * cache may still exist.
 *
 * Every finding is handled in a turn of its own, so members don't wait for a long pass.
 */
export class Reconciler {
  private readonly events = new Map<string, Set<string>>();
  private readonly retries = new Map<string, number>();
  /** People with an entry of their own on a channel who turned out to be bots. */
  private readonly bots = new Set<string>();
  private lastMinute: number | undefined;
  private passes = 0;
  private readonly queue: (() => void)[] = [];

  private readonly dailyListeners = new Set<(guildId: string) => void>();

  constructor(private readonly d: ReconcilerDeps) {}

  /** Servers where a join or leave is waiting to be tried again. */
  get retrying(): number {
    return this.retries.size;
  }

  onDaily(listener: (guildId: string) => void): () => void {
    this.dailyListeners.add(listener);
    return () => void this.dailyListeners.delete(listener);
  }

  // -- When -----------------------------------------------------------------------------------

  /** Runs each server's daily pass at its own time. */
  start(): void {
    this.lastMinute = this.minute();
    const tick = (): void => {
      this.d.ctx.later(MINUTE_MS, tick);
      const now = this.minute();
      const from = this.lastMinute ?? now;
      this.lastMinute = now;
      // More than one minute may have passed.
      const due = (now - from + 1440) % 1440;
      for (const guildId of this.d.guildIds()) {
        const ago = (now - dailyMinute(guildId) + 1440) % 1440;
        if (ago < due) void this.run(guildId, 'daily');
      }
    };
    this.d.ctx.later(MINUTE_MS, tick);
  }

  private minute(): number {
    return Math.floor((this.d.ctx.now().getTime() % DAY_MS) / MINUTE_MS);
  }

  /** A channel was changed or deleted. Most often that was the bot itself. */
  channelEvent(guildId: string, channelId: string): void {
    const waiting = this.events.get(guildId);
    if (waiting) {
      waiting.add(channelId);
      return;
    }
    this.events.set(guildId, new Set([channelId]));
    this.d.ctx.later(EVENT_MS, () => {
      const ids = this.events.get(guildId) ?? new Set();
      this.events.delete(guildId);
      void this.d.ctx.run(guildId, 'changed channels', () => this.changed(guildId, ids));
    });
  }

  private async changed(guildId: string, channelIds: ReadonlySet<string>): Promise<void> {
    const { discord, games, resources } = this.d.ctx.deps;
    if ((await this.d.ctx.policy()).paused) return;
    const channels = discord.cachedChannels(guildId);
    if (!channels) return;
    const byId = new Map(channels.map((c) => [c.id, c]));
    const categories = await resources.list(guildId, 'games_category');
    if (categories.some((c) => channelIds.has(c.discordId) && !byId.has(c.discordId))) {
      await this.regather(guildId, 'deleted');
    }
    for (const game of await games.list(guildId, ['active'])) {
      if (!game.channelId || !channelIds.has(game.channelId)) continue;
      const rows = await this.d.ctx.deps.memberships.ofGame(game.id);
      if (this.looksWrong(game, byId.get(game.channelId), rows))
        await this.inspect(guildId, game.id);
    }
  }

  /** Some change couldn't be made in Discord. Tries again, less and less often. */
  unfinished(guildId: string): void {
    if (this.retries.has(guildId)) return;
    this.retry(guildId, 0);
  }

  private retry(guildId: string, attempt: number): void {
    this.retries.set(guildId, attempt);
    this.d.ctx.later(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!, () => {
      void this.d.ctx.track(
        this.finishAll(guildId)
          .catch(() => false)
          .then((ok) => {
            if (ok) this.retries.delete(guildId);
            else this.retry(guildId, attempt + 1);
          }),
      );
    });
  }

  // -- The pass -------------------------------------------------------------------------------

  /** Never throws. Does nothing for a server Discord hasn't sent. */
  async run(guildId: string, reason: ReconcileReason): Promise<void> {
    // A start brings every server at once, and they share one database.
    if (this.passes >= MAX_PASSES) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.passes += 1;
    try {
      await this.d.ctx.track(this.pass(guildId, reason));
    } catch (err) {
      this.d.ctx.deps.logger.error({ err, guildId, reason }, 'reconciling failed');
    } finally {
      this.passes -= 1;
      this.queue.shift()?.();
    }
  }

  private async pass(guildId: string, reason: ReconcileReason): Promise<void> {
    const { ctx, engine, players } = this.d;
    const { memberships } = ctx.deps;
    const daily = reason === 'daily';
    const policy = await ctx.policy();
    if (policy.paused || (daily && policy.noDailyPass)) return;
    if (daily && ctx.deps.discord.cachedChannels(guildId)) this.announceDaily(guildId);

    const suspects = await ctx.run(guildId, 'look for differences', () =>
      this.survey(guildId, daily),
    );
    engine.wake(guildId);
    if (!suspects) return;
    for (const gameId of suspects) {
      await ctx.run(guildId, 'settle a difference', () => this.inspect(guildId, gameId));
    }
    if (daily) await this.findLeavers(guildId);
    if (!(await this.finishAll(guildId))) this.unfinished(guildId);

    const missed = new Map<number, string[]>();
    for (const { guildGameId, userId } of await memberships.playersToAdd(guildId, ctx.now())) {
      missed.set(guildGameId, [...(missed.get(guildGameId) ?? []), userId]);
    }
    for (const [gameId, userIds] of missed) {
      await ctx.run(guildId, 'add players that were missed', async () => {
        const game = await ctx.deps.games.get(guildId, gameId);
        if (game) await players.add(game, userIds);
      });
    }
    if (daily) {
      const before = new Date(ctx.now().getTime() - KEEP_OPERATIONS_MS);
      await ctx.deps.operations.deleteFinished(guildId, before);
    }
  }

  private announceDaily(guildId: string): void {
    for (const listener of this.dailyListeners) {
      try {
        listener(guildId);
      } catch (err) {
        this.d.ctx.deps.logger.error({ err, guildId }, 'a daily listener failed');
      }
    }
  }

  /** Which games to look at closely. Null when nothing can be said or done now. */
  private async survey(guildId: string, daily: boolean): Promise<number[] | null> {
    const { ctx, cards, permissions, players } = this.d;
    const { discord, games, memberships, operations, resources } = ctx.deps;
    if (!discord.cachedChannels(guildId)) return null;
    const known = await games.list(guildId);
    await cards.postMissing(guildId);
    if (known.length === 0) return null;
    if (await permissions.hold(guildId)) return null;
    await permissions.clear(guildId);

    const running = new Set((await operations.running(guildId)).map((o) => o.guildGameId));
    const today = ctx.now().toISOString().slice(0, 10);
    for (const game of known) {
      const stuck = game.state === 'creating' && !running.has(game.id);
      if (stuck) await players.restart(game, `resumed:${ctx.now().toISOString()}`);
      else if (daily && game.state === 'blocked') await players.restart(game, today);
    }

    const list = daily ? await discord.listChannels(guildId) : null;
    if (list && !list.ok) return null;
    const channels = list?.value ?? discord.cachedChannels(guildId);
    if (!channels) return null;
    const byId = new Map(channels.map((c) => [c.id, c]));
    const categories = await resources.list(guildId, 'games_category');
    if (categories.some((c) => !byId.has(c.discordId))) await this.regather(guildId, 'missing');

    const rows = new Map<number, MembershipRecord[]>();
    for (const row of await memberships.ofGuild(guildId)) {
      const list = rows.get(row.guildGameId) ?? [];
      list.push(row);
      rows.set(row.guildGameId, list);
    }
    return known
      .filter((g) => g.state === 'active')
      .filter((g) => this.looksWrong(g, byId.get(g.channelId ?? ''), rows.get(g.id) ?? []))
      .map((g) => g.id);
  }

  private access(channel: ChannelInfo, rows: readonly MembershipRecord[], guildId: string) {
    const found = inspectOverwrites({
      guildId,
      botId: this.d.ctx.deps.discord.botId,
      current: channel.overwrites,
      roleId: null,
      expected: rows.filter((m) => m.state === 'joined').map((m) => m.userId),
    });
    // Whoever is on their way in or out is unfinished work and no surprise.
    const moving = new Set(
      rows.filter((m) => m.state === 'joining' || m.state === 'leaving').map((m) => m.userId),
    );
    return {
      ...found,
      found: found.found.filter((id) => !moving.has(id) && !this.bots.has(id)),
    };
  }

  private looksWrong(
    game: GuildGameRow,
    channel: ChannelInfo | undefined,
    rows: readonly MembershipRecord[],
  ): boolean {
    if (!channel || channel.hidden) return true;
    if (game.channelName !== null && channel.name !== game.channelName) return true;
    if (game.placedBy === 'bot' && channel.parentId !== game.parentId) return true;
    const { reset, removed, found } = this.access(channel, rows, game.guildId);
    return reset || removed.length > 0 || found.length > 0;
  }

  /** Reads one game's channel from Discord and acts on what is different. */
  private async inspect(guildId: string, gameId: number): Promise<void> {
    const { ctx, cards } = this.d;
    const { discord, games, memberships, lookup } = ctx.deps;
    const game = await games.get(guildId, gameId);
    if (game?.state !== 'active' || !game.channelId) return;
    const fresh = await discord.getChannel(guildId, game.channelId);
    if (!fresh.ok && fresh.failure.kind === 'missing') return this.gone(game);
    if (!fresh.ok || fresh.value.hidden) {
      return cards.problem({
        guildId,
        subject: subjects.game(gameId),
        text: `I can not see the channel for **${mdName(game.name)}** any more. Give me **View Channel** there and I carry on. Until then I leave it alone.`,
      });
    }
    await cards.solved(guildId, subjects.game(gameId));
    const channel = fresh.value;
    await this.acceptPlace(game, channel);

    const rows = await memberships.ofGame(gameId);
    const { reset, removed, found } = this.access(channel, rows, guildId);
    if (found.length > 0) {
      const people = await lookup(guildId, found);
      const joined = found.filter((id) => people.get(id)?.bot === false);
      await memberships.set(guildId, gameId, joined, 'joined', 'found');
      for (const id of found) {
        if (people.get(id)?.bot) this.bots.add(id);
        if (people.get(id) !== null) continue;
        await discord.deleteOverwrite(guildId, channel.id, id, 'Not in the server any more');
      }
    }
    if (reset) {
      await memberships.reopen(gameId);
      const result = await this.d.access.sync(game, { repair: true });
      this.report(game, result);
      if (result.ok) {
        await cards.note(
          guildId,
          noteView({
            text: `<#${channel.id}> had lost its permissions, for example through **Sync permissions with category**. I made it private again, and everyone who was in it can still see it.`,
          }),
        );
      }
    } else if (removed.length > 0) {
      await memberships.set(guildId, gameId, removed, 'left');
    }
    if (reset || removed.length > 0 || found.length > 0) ctx.changed(guildId);
  }

  /** A rename or a move by a person stands, and the bot never moves that channel again. */
  private async acceptPlace(game: GuildGameRow, channel: ChannelInfo): Promise<void> {
    const { discord, games, operations } = this.d.ctx.deps;
    const renamed = game.channelName !== null && channel.name !== game.channelName;
    const moved = channel.parentId !== game.parentId;
    if (!renamed && !moved) return;
    // An operation may be moving channels right now.
    if ((await operations.running(game.guildId)).length > 0 && !renamed) return;
    if (moved && !renamed && game.parentId !== null && channel.parentId === null) {
      // Deleting a category moves its channels out of it, which nobody chose for this one.
      const parent = await discord.getChannel(game.guildId, game.parentId);
      if (!parent.ok) {
        if (parent.failure.kind === 'missing') await this.regather(game.guildId, 'deleted');
        return;
      }
    }
    await games.update(game.id, {
      placedBy: 'person',
      channelName: channel.name,
      parentId: channel.parentId,
    });
  }

  /** Records that the bot's channels need putting back into categories. */
  private async regather(guildId: string, why: string): Promise<void> {
    const { operations } = this.d.ctx.deps;
    const running = await operations.running(guildId);
    if (running.some((o) => o.kind === 'split_category')) return;
    const now = this.d.ctx.now();
    await operations.add([
      {
        guildId,
        kind: 'split_category',
        step: 'move',
        idempotencyKey: `regather:${guildId}:${why}:${now.toISOString()}`,
        createdAt: now,
      },
    ]);
    this.d.engine.wake(guildId);
  }

  /** A person deleted the channel. Asks what they want instead of making a new one. */
  async gone(game: GuildGameRow): Promise<void> {
    const { ctx, cards } = this.d;
    await cards.problem({
      guildId: game.guildId,
      subject: subjects.game(game.id),
      text: `The channel for **${mdName(game.name)}** was deleted. Should I make a new one, or stop tracking the game here?`,
      choices: 'removed',
    });
    await ctx.deps.games.update(game.id, { state: 'removed', channelId: null, parentId: null });
    ctx.changed(game.guildId);
  }

  // -- People ---------------------------------------------------------------------------------

  /**
   * Someone left the server. Discord removes their roles but keeps their channel entries, so
   * they would still see every channel if they came back.
   */
  memberLeft(guildId: string, userId: string): void {
    void this.d.ctx.run(guildId, 'someone left the server', () => this.forget(guildId, userId));
  }

  private async forget(guildId: string, userId: string): Promise<void> {
    const { ctx } = this.d;
    const { discord, games, memberships } = ctx.deps;
    const rows = await memberships.ofPerson(guildId, userId);
    let failed = false;
    for (const row of rows) {
      if (row.state === 'left') continue;
      const game = await games.get(guildId, row.guildGameId);
      if (!game?.channelId) continue;
      // Saved first, so that it is finished after a restart.
      await memberships.set(guildId, game.id, [userId], 'leaving');
      const result = await discord
        .deleteOverwrite(guildId, game.channelId, userId, 'Left the server')
        .catch((err: unknown) => {
          ctx.deps.logger.warn({ err, guildId }, 'could not remove someone who left');
          return undefined;
        });
      if (!result?.ok && result?.failure.kind !== 'missing') failed = true;
    }
    if (failed) {
      ctx.later(MINUTE_MS, () => this.memberLeft(guildId, userId));
      return;
    }
    await memberships.forgetPerson(guildId, userId);
    if (rows.length > 0) ctx.changed(guildId);
  }

  /** Asks Discord about everyone with a row, 100 at a time. Costs no REST request. */
  private async findLeavers(guildId: string): Promise<void> {
    const { lookup, memberships, logger } = this.d.ctx.deps;
    const people = [...new Set((await memberships.ofGuild(guildId)).map((m) => m.userId))];
    for (let i = 0; i < people.length; i += LOOKUP_CHUNK) {
      const chunk = people.slice(i, i + LOOKUP_CHUNK);
      let answer;
      try {
        answer = await lookup(guildId, chunk);
      } catch (err) {
        logger.warn({ err, guildId }, 'could not check who left the server');
        return;
      }
      const absent = chunk.filter((id) => answer.get(id) === null);
      if (absent.length > 10 && absent.length > chunk.length / 2) {
        logger.error({ guildId, absent: absent.length }, 'too many people seem to have left');
        return;
      }
      for (const id of absent) {
        await this.d.ctx.run(guildId, 'someone left the server', () => this.forget(guildId, id));
      }
    }
  }

  // -- Unfinished changes -----------------------------------------------------------------------

  /** Makes every waiting change. False when some are still waiting. */
  private async finishAll(guildId: string): Promise<boolean> {
    const { ctx } = this.d;
    if ((await ctx.policy()).paused) return false;
    const active = await ctx.deps.games.list(guildId, ['active']);
    let done = true;
    for (const { id } of active) {
      let more = true;
      while (more) {
        const result = await ctx.run(guildId, 'finish joins and leaves', async () => {
          const game = await ctx.deps.games.get(guildId, id);
          if (game?.state !== 'active') return { ok: true, more: false } as const;
          try {
            const synced = await this.d.access.sync(game);
            await this.failed(game, synced);
            return synced;
          } catch (err) {
            // Not this server's fault, so it must not trip its breaker and block members.
            if (!isOutage(err)) throw err;
            ctx.deps.logger.warn({ err, guildId, gameId: id }, 'changes wait for Discord');
            return undefined;
          }
        });
        more = result?.ok === true && result.more;
        if (!result?.ok && result?.failure.kind !== 'limit') done = false;
      }
    }
    return done;
  }

  private async failed(game: GuildGameRow, result: SyncResult): Promise<void> {
    if (result.ok) return;
    const { ctx, cards } = this.d;
    if (result.failure.kind === 'missing') {
      await this.inspect(game.guildId, game.id);
    } else if (result.failure.kind === 'forbidden') {
      // With the permissions there for the server as a whole, this channel denies them.
      if (await this.d.permissions.hold(game.guildId)) return;
      await cards.problem({
        guildId: game.guildId,
        subject: subjects.game(game.id),
        text: `I may not change who sees <#${game.channelId}>. Give me **Manage Channels** and **Manage Permissions** there, and I carry on by myself.`,
      });
    } else if (result.failure.kind === 'limit') {
      const rows = await ctx.deps.memberships.ofGame(game.id);
      const waiting = rows.filter((m) => m.state === 'joining').map((m) => m.userId);
      await ctx.deps.memberships.forget(game.id, waiting);
    }
  }

  private report(game: GuildGameRow, result: SyncResult): void {
    if (!result.ok || result.more) this.unfinished(game.guildId);
  }
}

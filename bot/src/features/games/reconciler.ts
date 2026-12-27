import {
  channelSlug,
  inspectOverwrites,
  isTooSmallForRole,
  utcDay,
  type GuildGameRow,
  type MembershipRecord,
} from '@game-channels/core';
import { chunk, mdName } from '../../ui/text.js';
import { noteView } from '../../ui/views/updates.js';
import { hasRoleAccess, placeOf, type AccessWriter, type SyncResult } from './access.js';
import { subjects, type Cards } from './cards.js';
import type { GamesContext, Policy } from './context.js';
import type { ChannelInfo } from './discordActions.js';
import type { OperationEngine } from './engine.js';
import {
  dropRole,
  nameOf,
  stateWithoutArchive,
  WITHOUT_CHANNEL,
  type Lifecycle,
} from './lifecycle.js';
import type { PermissionCheck } from './permissions.js';
import type { CategoryKind, Placement } from './placement.js';
import type { Players } from './players.js';
import type { RoleBudget, RoleWork } from './roles.js';
import type { Sorting } from './sorting.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Changes that arrive together, such as a permission sync, are looked at together. */
const EVENT_MS = 3_000;
const RETRY_MS = [30_000, 2 * MINUTE_MS, 10 * MINUTE_MS];
const LOOKUP_CHUNK = 100;
/** Whose roles are compared in one turn. */
const MEMBERS_PER_TURN = 1_000;
const MAX_PASSES = 4;
const AREAS = ['games_category', 'archive_category'] as const satisfies CategoryKind[];
/** States in which nothing is being done to a game's channel, so a difference means something. */
const SETTLED: readonly GuildGameRow['state'][] = ['active', 'archived'];
/** After Discord didn't answer in the middle of a pass. */
const CUT_SHORT_MS = 10 * 60_000;
/** Finished operations are kept this long, to see what happened. */
const KEEP_OPERATIONS_MS = 30 * DAY_MS;

export type ReconcileReason = 'ready' | 'daily' | 'resumed';

/** The minute of the UTC day a server's daily pass runs at. Spreads servers over the day. */
export function dailyMinute(guildId: string): number {
  return Number((BigInt(guildId) >> 22n) % 1440n);
}

function byGame(rows: readonly MembershipRecord[]): Map<number, MembershipRecord[]> {
  const games = new Map<number, MembershipRecord[]>();
  for (const row of rows) {
    const list = games.get(row.guildGameId);
    if (list) list.push(row);
    else games.set(row.guildGameId, [row]);
  }
  return games;
}

export interface ReconcilerDeps {
  ctx: GamesContext;
  engine: OperationEngine;
  access: AccessWriter;
  players: Players;
  cards: Cards;
  permissions: PermissionCheck;
  roles: RoleWork;
  budget: RoleBudget;
  lifecycle: Lifecycle;
  placement: Placement;
  archives: Placement;
  sorting: Sorting;
  /** Parts of the pass that belong to other modules. Each runs in a turn of its own. */
  chores: readonly {
    name: string;
    when: 'always' | 'daily';
    run: (guildId: string) => Promise<void>;
  }[];
  /** The rest of the daily work, which is long and takes turns of its own. */
  afterDaily: (guildId: string) => Promise<void>;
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
  private readonly events = new Map<
    string,
    { ids: Set<string>; members: Map<string, readonly string[]> }
  >();
  /** Whether to start over when done. */
  private readonly finishing = new Map<string, boolean>();
  private readonly retries = new Map<string, number>();
  /** People with an entry of their own on a channel who turned out to be bots. */
  private readonly bots = new Set<string>();
  private lastMinute: number | undefined;
  private passes = 0;
  /** The pass of a server that is running, and the one after it, which every other asks for. */
  private readonly passing = new Map<
    string,
    { work: Promise<void>; next?: { reason: ReconcileReason; work: Promise<void> } }
  >();
  /** Servers whose pass ended early, and starts again soon. */
  private readonly cutShort = new Set<string>();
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
    this.waitingFor(guildId).ids.add(channelId);
  }

  /** Someone's roles changed. Most often that was the bot itself as well. */
  rolesEvent(guildId: string, userId: string, roles: readonly string[]): void {
    this.waitingFor(guildId).members.set(userId, roles);
  }

  private waitingFor(guildId: string) {
    const known = this.events.get(guildId);
    if (known) return known;
    const waiting = { ids: new Set<string>(), members: new Map<string, readonly string[]>() };
    this.events.set(guildId, waiting);
    this.d.ctx.later(EVENT_MS, () => {
      this.events.delete(guildId);
      void this.d.ctx.track(this.handleEvents(guildId, waiting.ids, waiting.members));
    });
    return waiting;
  }

  /** Never throws. */
  private async handleEvents(
    guildId: string,
    ids: ReadonlySet<string>,
    members: ReadonlyMap<string, readonly string[]>,
  ): Promise<void> {
    const { ctx } = this.d;
    if (ids.size > 0) {
      const suspects = await ctx.run(guildId, 'changed channels', () => this.changed(guildId, ids));
      if (!(await this.inspectAll(guildId, suspects ?? []))) this.passSoon(guildId);
    }
    for (const some of chunk([...members], MEMBERS_PER_TURN)) {
      const differ = await ctx.run(guildId, 'changed roles', () => this.roleChanges(guildId, some));
      // Nothing to compare, so the rest needn't be looked at either.
      if (!differ) return;
      for (const userId of differ) {
        await ctx.run(guildId, 'a changed role', () => this.roleChanged(guildId, userId));
      }
    }
  }

  /** @param changed ids of channels, threads and roles. Returns games to look at closely. */
  private async changed(guildId: string, changed: ReadonlySet<string>): Promise<number[]> {
    const { discord, games, memberships, resources } = this.d.ctx.deps;
    const policy = await this.d.ctx.policy();
    if (policy.paused) return [];
    const channels = discord.cachedChannels(guildId);
    if (!channels) return [];
    const suspects: number[] = [];
    const byId = new Map(channels.map((c) => [c.id, c]));
    for (const kind of AREAS) {
      const categories = await resources.list(guildId, kind);
      if (categories.some((c) => changed.has(c.discordId) && !byId.has(c.discordId))) {
        await this.regather(guildId, 'deleted', kind);
      }
    }
    const concerned: GuildGameRow[] = [];
    for (const game of await games.list(guildId, SETTLED)) {
      if (game.accessMode === 'thread') {
        if (changed.has(game.threadId ?? '')) suspects.push(game.id);
      } else if (
        [game.channelId, game.roleId].some((id) => id !== null && changed.has(id)) ||
        // Someone deleted the category it was in.
        (game.parentId !== null && changed.has(game.parentId) && !byId.has(game.parentId))
      ) {
        concerned.push(game);
      }
    }
    const rows = byGame(await memberships.ofGames(concerned.map((g) => g.id)));
    for (const game of concerned) {
      const channel = byId.get(game.channelId ?? '');
      if (this.looksWrong(game, channel, rows.get(game.id) ?? [], policy)) suspects.push(game.id);
    }
    await this.d.sorting.check(guildId);
    return suspects;
  }

  /** One turn each. False when Discord didn't answer, after which the rest isn't tried. */
  private async inspectAll(guildId: string, gameIds: readonly number[]): Promise<boolean> {
    for (const gameId of gameIds) {
      const done = await this.d.ctx.run(guildId, 'settle a difference', async () => {
        await this.inspect(guildId, gameId);
        return true;
      });
      if (!done) return false;
    }
    return true;
  }

  /** Whose memberships don't fit the roles they now have. Null when no game has a role. */
  private async roleChanges(
    guildId: string,
    members: readonly (readonly [userId: string, roles: readonly string[]])[],
  ): Promise<string[] | null> {
    if ((await this.d.ctx.policy()).paused) return null;
    const people = members.filter(
      ([id]) => !this.bots.has(id) && id !== this.d.ctx.deps.discord.botId,
    );
    const differ = await this.compareRoles(guildId, people);
    return differ && [...differ.keys()];
  }

  /**
   * Which games people should join or leave, going by their roles. Reads the database twice,
   * however many people there are, because a pass brings everyone in the server.
   */
  private async compareRoles(
    guildId: string,
    people: readonly (readonly [userId: string, roles: readonly string[]])[],
  ): Promise<Map<string, { game: GuildGameRow; to: 'joined' | 'left' }[]> | null> {
    const { discord, games, memberships } = this.d.ctx.deps;
    const withRole = (await games.list(guildId, SETTLED)).filter((g) => g.accessMode === 'role');
    const channels = discord.cachedChannels(guildId);
    // Most servers have none, and this runs for every change to any member.
    if (withRole.length === 0 || !channels) return null;
    const rows = await memberships.ofPeople(
      guildId,
      people.map(([id]) => id),
      withRole.map((g) => g.id),
    );
    const states = new Map(rows.map((r) => [`${r.userId}:${r.guildGameId}`, r.state]));
    const byId = new Map(channels.map((c) => [c.id, c]));
    const differ = new Map<string, { game: GuildGameRow; to: 'joined' | 'left' }[]>();
    for (const [userId, held] of people) {
      const changes = withRole.flatMap((game): { game: GuildGameRow; to: 'joined' | 'left' }[] => {
        const has = held.includes(game.roleId ?? '');
        const state = states.get(`${userId}:${game.id}`) ?? 'left';
        if (state === 'joined' && !has) {
          // An entry of their own lets them in as well.
          const own = byId.get(game.channelId ?? '')?.overwrites ?? [];
          return own.some((o) => o.id === userId) ? [] : [{ game, to: 'left' }];
        }
        return state === 'left' && has ? [{ game, to: 'joined' }] : [];
      });
      if (changes.length > 0) differ.set(userId, changes);
    }
    return differ;
  }

  /** A person gave or took a game's role by hand, which counts as joining or leaving. */
  private async roleChanged(guildId: string, userId: string): Promise<void> {
    const { discord, memberships } = this.d.ctx.deps;
    // The event may be older than what the bot has done since.
    const now = await discord.memberRoles(guildId, userId);
    if (!now.ok) return;
    const differ = await this.compareRoles(guildId, [[userId, now.value]]);
    for (const { game, to } of differ?.get(userId) ?? []) {
      const source = to === 'joined' ? 'found' : undefined;
      await memberships.set(guildId, game.id, [userId], to, source);
      this.d.ctx.changed(guildId);
    }
  }

  /** Some change couldn't be made in Discord. Tries again, less and less often. */
  unfinished(guildId: string): void {
    if (this.retries.has(guildId)) return;
    this.retry(guildId, 0);
  }

  /** Makes waiting changes now, a few in each turn. */
  finishNow(guildId: string): void {
    const again = this.finishing.has(guildId);
    this.finishing.set(guildId, again);
    // The run under way starts over for what was added since.
    if (again) return;
    void this.d.ctx.track(
      this.finishAll(guildId)
        .catch(() => false)
        .then((ok) => {
          const more = this.finishing.get(guildId);
          this.finishing.delete(guildId);
          if (!ok) this.unfinished(guildId);
          else if (more) this.finishNow(guildId);
        }),
    );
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

  /**
   * Never throws. Does nothing for a server Discord hasn't sent.
   *
   * A server has one pass at a time. Whoever asks for one meanwhile shares the next, so that
   * no server can take the places of all others.
   */
  run(guildId: string, reason: ReconcileReason): Promise<void> {
    const current = this.passing.get(guildId);
    if (current) {
      if (current.next) {
        if (reason === 'daily') current.next.reason = reason;
        return current.next.work;
      }
      const next = { reason, work: Promise.resolve() };
      next.work = this.d.ctx.track(current.work.then(() => this.run(guildId, next.reason)));
      current.next = next;
      return next.work;
    }
    const work = this.inPlace(guildId, reason).then(() => void this.passing.delete(guildId));
    this.passing.set(guildId, { work });
    return work;
  }

  private passSoon(guildId: string): void {
    if (this.cutShort.has(guildId)) return;
    this.cutShort.add(guildId);
    this.d.ctx.later(CUT_SHORT_MS, () => {
      this.cutShort.delete(guildId);
      void this.run(guildId, 'resumed');
    });
  }

  private async inPlace(guildId: string, reason: ReconcileReason): Promise<void> {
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
    const { discord, memberships, operations } = ctx.deps;
    const daily = reason === 'daily';
    const policy = await ctx.policy();
    if (policy.paused || (daily && policy.noDailyPass)) return;
    if (daily && ctx.deps.discord.cachedChannels(guildId)) this.announceDaily(guildId);

    const suspects = await ctx.run(guildId, 'look for differences', () =>
      this.survey(guildId, daily),
    );
    engine.wake(guildId);
    if (!suspects) return;
    if (!(await this.inspectAll(guildId, suspects))) return this.passSoon(guildId);
    await ctx.run(guildId, 'look at the order', () => this.d.sorting.check(guildId));
    if (daily) await this.findLeavers(guildId);
    await ctx.run(guildId, 'roles', () => this.d.budget.consider(guildId));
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
    for (const chore of this.d.chores) {
      if (daily || chore.when === 'always') {
        await ctx.run(guildId, chore.name, () => chore.run(guildId));
      }
    }
    if (daily) {
      for (const kind of AREAS) {
        await ctx.run(guildId, 'look at categories', async () => {
          const area = kind === 'games_category' ? this.d.placement : this.d.archives;
          if (!discord.cachedChannels(guildId) || (await operations.running(guildId)).length > 0) {
            return;
          }
          if (await area.isUntidy(guildId)) return this.regather(guildId, 'untidy', kind);
          // One that emptied right before a restart.
          await area.tidy(guildId);
        });
      }
      await this.d.afterDaily(guildId);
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
    // The rest of the pass still has suggestions to post.
    if (known.length === 0) return [];
    if (await permissions.hold(guildId)) return null;
    await permissions.clear(guildId);

    const running = new Set((await operations.running(guildId)).map((o) => o.guildGameId));
    for (const game of known) {
      const idle = !running.has(game.id);
      if (idle && game.state === 'creating') {
        await players.restart(game, `resumed:${ctx.now().toISOString()}`);
      } else if (daily && game.state === 'blocked') {
        await players.restart(game, utcDay(ctx.now()));
      } else if (idle && (game.state === 'archiving' || game.state === 'restoring')) {
        // Its work ended without an end. Open for its people is the safe way out.
        await this.d.lifecycle.restore(game, { by: 'person' });
      } else if (idle && (await this.isRoleLeft(game))) {
        await dropRole(ctx, game);
      }
    }

    const list = daily ? await discord.listChannels(guildId) : null;
    if (list && !list.ok) return null;
    const channels = list?.value ?? discord.cachedChannels(guildId);
    if (!channels) return null;
    const byId = new Map(channels.map((c) => [c.id, c]));
    for (const kind of AREAS) {
      const categories = await resources.list(guildId, kind);
      if (categories.some((c) => !byId.has(c.discordId))) {
        await this.regather(guildId, 'missing', kind);
      }
    }

    const rows = byGame(await memberships.ofGuild(guildId));
    const policy = await ctx.policy();
    return known
      .filter((g) => SETTLED.includes(g.state))
      .filter((g) =>
        // Who is in a thread can only be asked for, one request each.
        g.accessMode === 'thread'
          ? daily
          : this.looksWrong(g, byId.get(g.channelId ?? ''), rows.get(g.id) ?? [], policy),
      )
      .map((g) => g.id);
  }

  private access(channel: ChannelInfo, rows: readonly MembershipRecord[], game: GuildGameRow) {
    const joined = rows.filter((m) => m.state === 'joined').map((m) => m.userId);
    const own = this.d.access.ownEntries(channel.overwrites);
    const direct = game.accessMode === 'direct';
    const found = inspectOverwrites({
      guildId: game.guildId,
      botId: this.d.ctx.deps.discord.botId,
      current: channel.overwrites,
      roleId: game.accessMode === 'role' ? game.roleId : null,
      // With a role, not everyone has an entry of their own.
      expected: direct ? joined : joined.filter((id) => own.has(id)),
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
    policy: Policy,
  ): boolean {
    if (!channel || channel.hidden || this.roleIsGone(game)) return true;
    if (channel.name !== game.channelName) return true;
    if (channel.parentId !== game.parentId) return true;
    const { reset, botMissing, removed, found } = this.access(channel, rows, game);
    if (reset || removed.length > 0 || found.length > 0) return true;
    return (
      botMissing && !this.isLeftAlone(game, policy) && !this.losesRole(game, channel, rows, policy)
    );
  }

  /** Whether it is about to go back to direct access, which gives the bot its entry as well. */
  private losesRole(
    game: GuildGameRow,
    channel: ChannelInfo,
    rows: readonly MembershipRecord[],
    { limits }: Policy,
  ): boolean {
    if (game.accessMode !== 'role' || game.roleBy !== 'bot' || game.state !== 'active')
      return false;
    const members = rows.filter((m) => m.state === 'joined' || m.state === 'joining').length;
    const own = this.d.access.ownEntries(channel.overwrites).size;
    return isTooSmallForRole({ members, otherEntries: channel.overwrites.length - own }, limits);
  }

  /** On hold, what the old bot made stays as it is, so that the old bot could go on with it. */
  private isLeftAlone(game: GuildGameRow, { hold }: Policy): boolean {
    return hold && game.source === 'import';
  }

  /** Whether the bot's role outlived the channel, and nobody is asked if they want a new one. */
  private async isRoleLeft(game: GuildGameRow): Promise<boolean> {
    if (game.state !== 'removed' && game.state !== 'dormant') return false;
    if (!game.roleId || game.roleBy !== 'bot' || placeOf(game)) return false;
    const { updates } = this.d.ctx.deps;
    return !(await updates.findOpen(game.guildId, 'problem', subjects.game(game.id)));
  }

  private roleIsGone({ guildId, roleId }: GuildGameRow): boolean {
    const roles = this.d.ctx.deps.discord.cachedRoleIds(guildId);
    return roleId !== null && roles !== null && !roles.has(roleId);
  }

  /** Reads one game's channel from Discord and acts on what is different. */
  private async inspect(guildId: string, gameId: number): Promise<void> {
    const { ctx, cards } = this.d;
    const { discord, games, memberships } = ctx.deps;
    const game = await games.get(guildId, gameId);
    if (!game || !SETTLED.includes(game.state)) return;
    if (game.accessMode === 'thread') return this.inspectThread(game);
    if (!game.channelId) return;
    const fresh = await discord.getChannel(guildId, game.channelId);
    // First, because whoever deletes a channel may delete its role as well.
    if (!fresh.ok && fresh.failure.kind === 'missing') return this.gone(game);
    if (this.roleIsGone(game) && (await this.roleLost(game))) return;
    if (!fresh.ok || fresh.value.hidden) {
      return cards.problem({
        guildId,
        subject: subjects.game(gameId),
        text: `The bot cannot see the channel for **${mdName(game.name)}** any more. Give it **View Channel** there and it carries on. Until then the channel is left alone.`,
      });
    }
    await cards.solved(guildId, subjects.game(gameId));
    const channel = fresh.value;
    await this.acceptPlace(game, channel);

    const rows = await memberships.ofGame(gameId);
    const { reset, botMissing, removed, found } = this.access(channel, rows, game);
    const leftAlone = this.isLeftAlone(game, await ctx.policy());
    if (found.length > 0) {
      const people = ctx.members(guildId, found);
      const joined = found.filter((id) => people.get(id)?.bot === false);
      await memberships.set(guildId, gameId, joined, 'joined', 'found');
      let writes = 0;
      for (const id of found) {
        if (people.get(id)?.bot) this.bots.add(id);
        // Any more of them are for the next time, because nobody misses these.
        if (leftAlone || people.get(id) !== null || ctx.isEnough(guildId, writes)) continue;
        writes += 1;
        await discord.deleteOverwrite(guildId, channel.id, id, 'Not in the server any more');
      }
    }
    if (leftAlone && (reset || botMissing)) return;
    if (reset) {
      // Whoever has the role still has it.
      if (game.accessMode !== 'role') await memberships.reopen(gameId);
      const hideRoles = this.fromCategory(game, channel);
      const result = await this.d.access.repair(game, { hideRoles });
      this.report(game, result);
      if (result.ok && !result.more) this.report(game, await this.d.access.sync(game));
      if (result.ok) {
        await cards.note(
          guildId,
          noteView({
            text: `<#${channel.id}> had lost its permissions, for example through **Sync permissions with category**. It is private again, and everyone who was in it can still see it.`,
          }),
        );
      }
    } else {
      if (botMissing) this.report(game, await this.d.access.repair(game, {}));
      await memberships.set(guildId, gameId, removed, 'left');
    }
    if (reset || removed.length > 0 || found.length > 0) ctx.changed(guildId);
  }

  /** Roles that see a channel only because it took over the permissions of its category. */
  private fromCategory(game: GuildGameRow, channel: ChannelInfo): string[] {
    const { discord } = this.d.ctx.deps;
    const parent = discord.cachedChannel(game.guildId, channel.parentId);
    const there = new Set(this.d.access.otherRoles(game, parent?.overwrites ?? []));
    return this.d.access.otherRoles(game, channel.overwrites).filter((id) => there.has(id));
  }

  /**
   * Someone deleted a game's role. Everyone who had it gets back in directly, or through
   * a new role if they are too many. False when it is there after all.
   */
  private async roleLost(game: GuildGameRow): Promise<boolean> {
    const { ctx, budget, roles } = this.d;
    const { discord, games, memberships, operations } = ctx.deps;
    const list = await discord.listRoles(game.guildId);
    if (!list.ok || list.value.some((r) => r.id === game.roleId)) return false;
    // A change under way finds out by itself.
    const running = await operations.running(game.guildId);
    if (running.some((o) => o.guildGameId === game.id)) return true;
    const { limits } = await ctx.policy();
    const members = (await memberships.counts(game.guildId)).get(game.id) ?? 0;
    const kind = members > limits.directMax ? 'promote' : 'demote';
    await games.update(game.id, {
      roleId: null,
      roleBy: 'bot',
      accessMode: kind === 'promote' ? 'promoting' : 'demoting',
    });
    await budget.start(game.guildId, game.id, kind, 'role deleted');
    await roles.explain(game, 'deleted');
    return true;
  }

  /** Reads who is in a game's thread from Discord. Nothing else can be wrong with one. */
  private async inspectThread(game: GuildGameRow): Promise<void> {
    const { ctx } = this.d;
    const { discord, memberships, logger } = ctx.deps;
    const { guildId } = game;
    const thread = await discord.getThread(guildId, game.threadId!);
    if (!thread.ok) {
      if (thread.failure.kind === 'missing') await this.gone(game);
      return;
    }
    const list = await discord.threadMembers(guildId, game.threadId!);
    if (!list.ok) return;
    const inIt = new Set(list.value);
    const rows = new Map((await memberships.ofGame(game.id)).map((r) => [r.userId, r.state]));
    const joined = [...rows].filter(([, state]) => state === 'joined').map(([id]) => id);
    const left = joined.filter((id) => !inIt.has(id));
    if (!inIt.has(discord.botId) || left.length > Math.max(3, joined.length / 2)) {
      logger.warn({ guildId, gameId: game.id }, 'the members of a thread look wrong');
    } else {
      await memberships.set(guildId, game.id, left, 'left');
    }
    const strangers = list.value.filter(
      (id) => id !== discord.botId && !this.bots.has(id) && (rows.get(id) ?? 'left') === 'left',
    );
    if (strangers.length > 0) {
      const people = ctx.members(guildId, strangers);
      for (const id of strangers) if (people.get(id)?.bot) this.bots.add(id);
      const found = strangers.filter((id) => people.get(id)?.bot === false);
      await memberships.set(guildId, game.id, found, 'joined', 'found');
    }
    if (left.length > 0 || strangers.length > 0) ctx.changed(guildId);
  }

  /**
   * A rename or a move by a person stands. A channel put in a category that isn't the bot's
   * stays there, and one that is put back among the others is the bot's to place again.
   */
  private async acceptPlace(game: GuildGameRow, channel: ChannelInfo): Promise<void> {
    const { discord, games, operations, resources } = this.d.ctx.deps;
    const renamed = game.channelName !== null && channel.name !== game.channelName;
    const moved = channel.parentId !== game.parentId;
    // Unknown since Discord didn't say what came of a rename.
    if (game.channelName === null) await games.update(game.id, { channelName: channel.name });
    if (!renamed && !moved) return;
    // An operation may be moving channels right now.
    if ((await operations.running(game.guildId)).length > 0 && !renamed) return;
    if (moved && !renamed && game.parentId !== null && channel.parentId === null) {
      // Deleting a category moves its channels out of it, which nobody chose for this one.
      const parent = await discord.getChannel(game.guildId, game.parentId);
      if (!parent.ok) {
        if (parent.failure.kind === 'missing') {
          const kind = game.state === 'archived' ? 'archive_category' : 'games_category';
          await this.regather(game.guildId, 'deleted', kind);
        }
        return;
      }
    }
    const own = await resources.list(game.guildId, 'games_category');
    const isBack =
      game.state !== 'archived' &&
      moved &&
      own.some((c) => c.discordId === channel.parentId) &&
      channel.name === channelSlug(game.name, game.id);
    await games.update(game.id, {
      placedBy: isBack ? 'bot' : 'person',
      channelName: channel.name,
      parentId: channel.parentId,
      // Whoever takes care of an old archive wants to have it.
      ...(game.state === 'archived' ? { keepArchive: true } : {}),
    });
    if (moved && game.state !== 'archived') {
      await this.d.sorting.arrived(game.guildId, channel.id, game.parentId);
    }
  }

  /** Records that the bot's channels need putting back into categories. */
  private async regather(guildId: string, why: string, area: CategoryKind): Promise<void> {
    const { operations } = this.d.ctx.deps;
    const running = await operations.running(guildId);
    const same = (payload: unknown) =>
      ((payload as { area?: unknown }).area ?? 'games_category') === area;
    if (running.some((o) => o.kind === 'split_category' && same(o.payload))) return;
    const now = this.d.ctx.now();
    await operations.add([
      {
        guildId,
        kind: 'split_category',
        step: 'move',
        payload: { area },
        idempotencyKey: `regather:${guildId}:${area}:${why}:${now.toISOString()}`,
        createdAt: now,
      },
    ]);
    this.d.engine.wake(guildId);
  }

  /**
   * A person deleted the channel. Asks what they want instead of making a new one, and keeps
   * the role until they answer. With an archive there is nothing to ask.
   */
  async gone(game: GuildGameRow): Promise<void> {
    const { ctx, cards } = this.d;
    if (game.state !== 'active' && game.state !== 'creating') {
      const state = stateWithoutArchive(game);
      await ctx.deps.games.update(game.id, { ...WITHOUT_CHANNEL, state });
      ctx.changed(game.guildId);
      return dropRole(ctx, game);
    }
    const what = game.accessMode === 'thread' ? 'thread' : 'channel';
    await cards.problem({
      guildId: game.guildId,
      subject: subjects.game(game.id),
      text: `The ${what} for **${mdName(game.name)}** was deleted. Make a new one, or stop tracking the game here?`,
      choices: 'removed',
    });
    await ctx.deps.games.update(game.id, { ...WITHOUT_CHANNEL, state: 'removed' });
    ctx.changed(game.guildId);
  }

  // -- People ---------------------------------------------------------------------------------

  /**
   * Someone left the server. Discord removes their roles but keeps their channel entries, so
   * they would still see every channel if they came back.
   *
   * @param record saves it, unless that has happened
   */
  memberLeft(guildId: string, userId: string, record: () => Promise<void>): Promise<boolean> {
    return this.d.ctx.track(this.forget(guildId, userId, { record }));
  }

  /**
   * Takes someone off every channel, a few in each turn. False if it couldn't even be saved.
   *
   * @param options.unless ends it, because they are there after all
   * @param options.again only what an earlier try left
   */
  private async forget(
    guildId: string,
    userId: string,
    options: { unless?: () => boolean; again?: boolean; record?: () => Promise<void> } = {},
  ): Promise<boolean> {
    const { ctx } = this.d;
    /** Whether Discord did it, per game. */
    const tried = new Map<number, boolean>();
    const record = options.record ?? (() => this.recordLeaver(guildId, userId));
    let recorded = options.again ?? false;
    let more = true;
    while (more) {
      more =
        (await ctx.run(guildId, 'someone left the server', async () => {
          if (options.unless?.()) return false;
          if (!recorded) await record();
          recorded = true;
          return this.takeOff(guildId, userId, tried);
        })) ?? false;
    }
    if ([...tried.values()].includes(false)) {
      ctx.later(MINUTE_MS, () => void ctx.track(this.forget(guildId, userId, { again: true })));
    }
    return recorded;
  }

  /** Saved first, so that it is finished after a restart. */
  async recordLeaver(guildId: string, userId: string): Promise<void> {
    const { ctx } = this.d;
    const { games, memberships } = ctx.deps;
    const rows = await memberships.ofPerson(guildId, userId);
    for (const row of rows) {
      const game = await games.get(guildId, row.guildGameId);
      // Leaving a server takes someone out of its roles and threads.
      if (row.state !== 'left' && game?.channelId && this.mayHaveEntry(game, userId)) {
        await memberships.set(guildId, game.id, [userId], 'leaving');
      }
    }
    await memberships.forgetPerson(guildId, userId);
    if (rows.length > 0) ctx.changed(guildId);
  }

  /** Whether some are left for another turn. They may have come back since the last one. */
  private async takeOff(
    guildId: string,
    userId: string,
    tried: Map<number, boolean>,
  ): Promise<boolean> {
    const { ctx } = this.d;
    const { discord, games, memberships, logger } = ctx.deps;
    let writes = 0;
    for (const row of await memberships.ofPerson(guildId, userId)) {
      if (row.state !== 'leaving' || tried.has(row.guildGameId)) continue;
      if (ctx.isEnough(guildId, writes++)) return true;
      const channelId = (await games.get(guildId, row.guildGameId))?.channelId;
      const result = channelId
        ? await discord
            .deleteOverwrite(guildId, channelId, userId, 'Left the server')
            .catch((err: unknown) => {
              logger.warn({ err, guildId }, 'could not remove someone who left');
              return undefined;
            })
        : undefined;
      const done = !channelId || result?.ok === true || result?.failure.kind === 'missing';
      tried.set(row.guildGameId, done);
      if (done) await memberships.forget(row.guildGameId, [userId]);
    }
    return false;
  }

  private mayHaveEntry(game: GuildGameRow, userId: string): boolean {
    if (game.accessMode !== 'role') return true;
    const channel = this.d.ctx.deps.discord.cachedChannel(game.guildId, game.channelId);
    return !channel || channel.overwrites.some((o) => o.id === userId);
  }

  /** Asks Discord about everyone with a row, 100 at a time. Costs no REST request. */
  private async findLeavers(guildId: string): Promise<void> {
    const { ctx } = this.d;
    const { games, memberships, logger } = ctx.deps;
    const byRole = (await games.list(guildId, SETTLED)).some((g) => g.accessMode === 'role');
    const people = [...new Set((await memberships.ofGuild(guildId)).map((m) => m.userId))];
    for (let i = 0; i < people.length; i += LOOKUP_CHUNK) {
      const chunk = people.slice(i, i + LOOKUP_CHUNK);
      const asked = ctx.now();
      let answer;
      try {
        answer = await ctx.lookup(guildId, chunk);
      } catch (err) {
        logger.warn({ err, guildId }, 'could not check who left the server');
        return;
      }
      const absent = chunk.filter((id) => answer.get(id) === null);
      if (absent.length > 10 && absent.length > chunk.length / 2) {
        logger.error({ guildId, absent: absent.length }, 'too many people seem to have left');
        return;
      }
      // Someone who lost a game's role while nobody was looking.
      if (byRole) {
        for (const [id, member] of answer) if (member) this.rolesEvent(guildId, id, member.roles);
      }
      for (const id of absent) {
        await this.forget(guildId, id, { unless: () => ctx.wasHereSince(guildId, id, asked) });
      }
    }
  }

  // -- Unfinished changes -----------------------------------------------------------------------

  /** Makes every waiting change. False when some are still waiting. */
  private async finishAll(guildId: string): Promise<boolean> {
    const { ctx } = this.d;
    if ((await ctx.policy()).paused) return false;
    let done = true;
    for (const id of await ctx.deps.memberships.gamesWithWork(guildId)) {
      let more = true;
      while (more) {
        const result = await ctx.run(guildId, 'finish joins and leaves', async () => {
          const game = await ctx.deps.games.get(guildId, id);
          if (!game || !SETTLED.includes(game.state)) return { ok: true, more: false } as const;
          const synced = await this.d.access.sync(game);
          await this.failed(game, synced);
          return synced;
        });
        more = result?.ok === true && result.more;
        if (!result?.ok && result?.failure.kind !== 'limit') done = false;
      }
    }
    return done;
  }

  private async failed(game: GuildGameRow, result: SyncResult): Promise<void> {
    if (result.ok) return;
    const { cards } = this.d;
    if (result.failure.kind === 'missing') {
      await this.inspect(game.guildId, game.id);
    } else if (result.failure.kind === 'forbidden') {
      // With the permissions there for the server as a whole, this channel denies them.
      if (await this.d.permissions.hold(game.guildId)) return;
      if (await this.roleAbove(game)) return;
      const place = `<#${placeOf(game)}>`;
      const text =
        game.accessMode === 'thread'
          ? `The bot is not allowed to change who is in ${place}. Give it **Manage Threads** in the channel around the thread, and it carries on by itself.`
          : `The bot is not allowed to change who sees ${place}. Give it **Manage Channels** and **Manage Permissions** there, and it carries on by itself.`;
      await cards.problem({ guildId: game.guildId, subject: subjects.game(game.id), text });
    } else if (result.failure.kind === 'limit') {
      // Whoever waits asked for it, or was in the game before. The next pass tries again.
      await cards.full(game);
    }
  }

  /**
   * Someone moved a game's role above the bot's, so the bot can't give it any more. It does
   * without a role of its own, and asks about one that an admin chose.
   */
  private async roleAbove(game: GuildGameRow): Promise<boolean> {
    const { ctx, budget, cards, roles } = this.d;
    const { discord, memberships, operations } = ctx.deps;
    const { guildId, roleId } = game;
    if (!hasRoleAccess(game) || !roleId || !discord.isRoleAbove(guildId, roleId)) return false;
    const members = (await memberships.counts(guildId)).get(game.id) ?? 0;
    const { limits } = await ctx.policy();
    if (game.roleBy === 'bot' && members + 3 <= limits.directMax) {
      const running = await operations.running(guildId);
      if (!running.some((o) => o.guildGameId === game.id)) {
        await budget.start(guildId, game.id, 'demote', 'role above the bot');
        await roles.explain(game, 'above');
      }
      return true;
    }
    await cards.problem({
      guildId,
      subject: subjects.game(game.id),
      text: `<@&${roleId}> is above the bot's own role, so it cannot be given to people who play ${nameOf(game)}. Move the bot's role above it under **Server Settings** > **Roles**, and the bot carries on by itself.`,
    });
    return true;
  }

  private report(game: GuildGameRow, result: SyncResult): void {
    if (!result.ok || result.more) this.unfinished(game.guildId);
  }
}

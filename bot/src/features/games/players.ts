import {
  cleanGameName,
  decideAutoJoin,
  decideThreshold,
  hasRoomForMember,
  resolveTracking,
  utcDay,
  type CreatedGuildGame,
  type GuildGameRow,
  type GuildGameSource,
} from '@game-channels/core';
import type { AccessWriter } from './access.js';
import type { Cards } from './cards.js';
import type { GamesContext } from './context.js';
import type { OperationEngine } from './engine.js';
import { preArchiveOf, type Lifecycle } from './lifecycle.js';
import type { RoleBudget } from './roles.js';
import type { Sighting } from './service.js';
import type { Existing } from './existing.js';
import type { Suggestions } from './suggestions.js';
import type { Welcome } from './welcome.js';

/** What happens because of what people play: joining a game, and creating one. */
export class Players {
  private readonly waiting = new Map<string, Map<number, string[]>>();

  constructor(
    private readonly ctx: GamesContext,
    private readonly engine: OperationEngine,
    private readonly access: AccessWriter,
    private readonly cards: Cards,
    private readonly welcome: Welcome,
    /** Some change is still to be made in Discord, or, if `failed`, couldn't be made yet. */
    private readonly onUnfinished: (guildId: string, failed: boolean) => void,
    private readonly lifecycle: Lifecycle,
    private readonly budget: RoleBudget,
  ) {}

  /** Set right after both exist, because each needs the other. */
  suggestions!: Suggestions;
  existing!: Pick<Existing, 'asks'>;

  /**
   * Handles one game per turn of the server's queue, so that commands get in between when
   * many people play at once. Collects who else plays it until its turn comes.
   */
  sighting({ guildId, gameId, userId }: Sighting): void {
    const waiting = this.waiting.get(guildId);
    if (waiting) {
      waiting.set(gameId, [...(waiting.get(gameId) ?? []), userId]);
      return;
    }
    const games = new Map([[gameId, [userId]]]);
    this.waiting.set(guildId, games);
    void this.ctx.track(this.handleAll(guildId, games));
  }

  private async handleAll(guildId: string, games: Map<number, string[]>): Promise<void> {
    for (const [gameId] of games) {
      let userIds: string[] | undefined;
      await this.ctx.run(guildId, 'sightings', () => {
        userIds ??= games.get(gameId) ?? [];
        games.delete(gameId);
        return this.handle(guildId, gameId, userIds);
      });
      // Refused by the queue. The reconciler finds these people again.
      if (!userIds) games.delete(gameId);
    }
    this.waiting.delete(guildId);
  }

  private async handle(guildId: string, catalogueId: number, userIds: string[]): Promise<void> {
    if ((await this.ctx.policy()).paused || !(await this.ctx.settings(guildId)).enabled) return;
    const game = await this.ctx.deps.games.matching(guildId, catalogueId);
    if (!game) await this.consider(guildId, catalogueId);
    else if (game.state === 'archived' || game.state === 'dormant') await this.comeBack(game);
    else await this.add(game, userIds);
  }

  /**
   * Adds people who were seen playing, as far as the server's rules and their own choices
   * allow. Whoever ever left the game is skipped.
   */
  async add(game: GuildGameRow, userIds: readonly string[]): Promise<void> {
    const { guildId, state } = game;
    // A channel that is still being made takes them in as part of that.
    if (state !== 'active' && state !== 'creating') return;
    let people = await this.allowed(guildId, userIds);
    if (state === 'active') people = await this.thatFit(game, people);
    const added = await this.ctx.deps.memberships.addNew(guildId, game.id, people, 'auto');
    if (added.length === 0) return;
    this.welcome.add(game, added);
    if (state === 'active') await this.settleNow(game);
    this.ctx.changed(guildId);
  }

  /** Lets in whoever is recorded, a few now and the rest in turns of their own. */
  async settleNow(game: GuildGameRow): Promise<void> {
    const { guildId, id: gameId } = game;
    const result = await this.access.sync(game).catch((err: unknown) => {
      this.ctx.deps.logger.warn({ err, guildId, gameId }, 'could not add players yet');
      return undefined;
    });
    if (!result?.ok || result.more) this.onUnfinished(guildId, !result?.ok);
    await this.budget.afterJoin(game);
  }

  private async thatFit(game: GuildGameRow, people: string[]): Promise<string[]> {
    const { limits } = await this.ctx.policy();
    const entries = this.access.entries(game);
    const fit = people.filter((_, i) => hasRoomForMember(entries + i, 'auto', limits));
    if (fit.length < people.length) {
      await this.cards.full(game);
    }
    return fit;
  }

  /**
   * Which of these the server's rules and their own switch allow.
   *
   * Detection records only people, and only those the server tracks. Roles are looked at
   * again here, because someone may have lost one since. That can end the turn, see
   * {@link GamesContext.members}.
   */
  async allowed(guildId: string, userIds: readonly string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    const { discord, prefs } = this.ctx.deps;
    const settings = await this.ctx.settings(guildId);
    if (!settings.enabled || !settings.autoJoin) return [];
    const tracking = resolveTracking(settings.trackRoleIds, discord.cachedRoleIds(guildId));
    if (tracking.kind === 'stopped') return [];
    const optedOut = (await prefs.optedOut([guildId])).get(guildId);
    const members = tracking.kind === 'roles' ? this.ctx.members(guildId, userIds) : null;
    return userIds.filter((userId) => {
      const member = members?.get(userId);
      if (members && !member) return false;
      return decideAutoJoin({
        autoJoin: settings.autoJoin,
        tracking,
        memberRoleIds: member?.roles ?? null,
        isBot: member?.bot ?? false,
        autoAdd: !optedOut?.has(userId),
        // `addNew` skips everyone who has a row.
        membership: null,
      }).join;
    });
  }

  /** Whether a game without a channel should get one now. */
  private async consider(guildId: string, catalogueId: number): Promise<void> {
    const { games, activity } = this.ctx.deps;
    const disposition = await games.disposition(guildId, catalogueId);
    if (disposition === 'ignore' || disposition === 'never_suggest') return;
    const known = (await games.catalogue([catalogueId])).get(catalogueId);
    if (!known || known.kind === 'app') return;
    const now = this.ctx.now();
    const players = await activity.countPlayers(guildId, [catalogueId], now);
    const decision = decideThreshold({
      settings: await this.ctx.settings(guildId),
      players,
      game: null,
      suggestion: await this.suggestions.stateOf(guildId, catalogueId, players),
      createdToday: await games.countAutomaticSince(guildId, new Date(utcDay(now))),
      limits: (await this.ctx.policy()).limits,
      now,
    });
    if (decision.action !== 'suggest' && decision.action !== 'create') return;
    if (await this.existing.asks(guildId, catalogueId, known.name)) return;
    if (decision.action === 'suggest') {
      await this.suggestions.suggest(guildId, catalogueId, known.name);
    } else {
      await this.create({ guildId, catalogueId, name: known.name, source: 'auto' });
      await this.suggestions.settled(guildId, catalogueId);
    }
  }

  /** Whether enough people play a game again that lost its channel, or whose is archived. */
  async comeBack(game: GuildGameRow): Promise<void> {
    const { games } = this.ctx.deps;
    const { guildId, state } = game;
    // An admin answered a request for it with "Never".
    if (await this.ctx.deps.requests.isRefusedForGood(guildId, game.id)) return;
    const now = this.ctx.now();
    const week = (await games.weeklyPlayers(guildId, now)).get(game.id) ?? 0;
    const { action } = decideThreshold({
      settings: await this.ctx.settings(guildId),
      players: week,
      game: { state, archivedBy: preArchiveOf(game)?.by ?? 'person' },
      suggestion: { open: false, snoozedUntil: null },
      createdToday: await games.countAutomaticSince(guildId, new Date(utcDay(now))),
      limits: (await this.ctx.policy()).limits,
      now,
    });
    if (action === 'restore') await this.lifecycle.restore(game, { by: 'auto', week });
    if (action === 'recreate') {
      const names = await games.matchesOf(guildId, game.id);
      for (const { gameId, name } of names) {
        if (await this.existing.asks(guildId, gameId, name)) return;
      }
      await this.restart(game, `back:${now.toISOString()}`, { auto: true });
    }
  }

  /** Looks again at every game that may come back by itself, in case a sighting got lost. */
  async lookForReturns(guildId: string): Promise<void> {
    if (!(await this.ctx.settings(guildId)).enabled) return;
    const away = await this.ctx.deps.games.list(guildId, ['archived', 'dormant']);
    if (away.length === 0) return;
    const week = await this.ctx.deps.games.weeklyPlayers(guildId, this.ctx.now());
    for (const game of away) if (week.has(game.id)) await this.comeBack(game);
  }

  /** Records a new game and starts making its channel. */
  async create(input: {
    guildId: string;
    catalogueId: number;
    name: string;
    source: GuildGameSource;
    payload?: Record<string, unknown>;
    createdAt?: Date;
  }): Promise<CreatedGuildGame> {
    const { guildId, catalogueId, source, payload = {} } = input;
    const result = await this.ctx.deps.games.create({
      guildId,
      catalogueId,
      name: cleanGameName(input.name) || `Game ${catalogueId}`,
      source,
      operation: (id) => ({
        kind: 'create',
        step: 'prepare',
        payload: { ...payload, ...(source === 'auto' ? { auto: true } : {}) },
        idempotencyKey: `create:${id}`,
        createdAt: input.createdAt ?? this.ctx.now(),
      }),
    });
    if (result.created) {
      this.ctx.deps.onMatchesChanged(guildId);
      this.engine.wake(guildId);
    }
    return result;
  }

  /**
   * Starts making a channel again for a game that has a row already. A channel it still has
   * is finished instead of made anew.
   */
  async restart(
    game: GuildGameRow,
    occasion: string,
    payload: Record<string, unknown> = {},
  ): Promise<void> {
    const { games, memberships, operations } = this.ctx.deps;
    await memberships.reopen(game.id);
    await games.update(game.id, { state: 'creating' });
    await operations.add([
      {
        guildId: game.guildId,
        guildGameId: game.id,
        kind: 'create',
        step: game.channelId ? 'members' : 'prepare',
        payload: { search: true, ...payload },
        idempotencyKey: `create:${game.id}:${occasion}`,
        createdAt: this.ctx.now(),
      },
    ]);
    this.ctx.changed(game.guildId);
    this.engine.wake(game.guildId);
  }
}

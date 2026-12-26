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
import { subjects, type Cards } from './cards.js';
import type { GamesContext } from './context.js';
import type { OperationEngine } from './engine.js';
import type { Sighting } from './service.js';
import type { Welcome } from './welcome.js';

/** What happens because of what people play: joining a game, and creating one. */
export class Players {
  private readonly waiting = new Map<string, Sighting[]>();

  constructor(
    private readonly ctx: GamesContext,
    private readonly engine: OperationEngine,
    private readonly access: AccessWriter,
    private readonly cards: Cards,
    private readonly welcome: Welcome,
    /** Some change couldn't be made in Discord yet. */
    private readonly onUnfinished: (guildId: string) => void,
  ) {}

  /** Collects sightings while the server's queue is busy, and handles them together. */
  sighting(sighting: Sighting): void {
    const { guildId } = sighting;
    const waiting = this.waiting.get(guildId);
    if (waiting) {
      waiting.push(sighting);
      return;
    }
    const batch = [sighting];
    this.waiting.set(guildId, batch);
    const take = (): void => {
      if (this.waiting.get(guildId) === batch) this.waiting.delete(guildId);
    };
    void this.ctx
      .run(guildId, 'sightings', () => {
        take();
        return this.handle(guildId, batch);
      })
      // Refused by the queue. The reconciler finds these people again.
      .then(take);
  }

  private async handle(guildId: string, batch: readonly Sighting[]): Promise<void> {
    if ((await this.ctx.policy()).paused || !(await this.ctx.settings(guildId)).enabled) return;
    const players = new Map<number, string[]>();
    for (const { gameId, userId } of batch) {
      players.set(gameId, [...(players.get(gameId) ?? []), userId]);
    }
    for (const [catalogueId, userIds] of players) {
      const game = await this.ctx.deps.games.matching(guildId, catalogueId);
      if (game) await this.add(game, userIds);
      else await this.consider(guildId, catalogueId);
    }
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
    if (state === 'active') {
      const result = await this.access.sync(game).catch((err: unknown) => {
        this.ctx.deps.logger.warn({ err, guildId, gameId: game.id }, 'could not add players yet');
        return undefined;
      });
      if (!result?.ok || result.more) this.onUnfinished(guildId);
    }
    this.ctx.changed(guildId);
  }

  private async thatFit(game: GuildGameRow, people: string[]): Promise<string[]> {
    const { limits } = await this.ctx.policy();
    const entries = this.access.entries(game);
    const fit = people.filter((_, i) => hasRoomForMember(entries + i, 'auto', limits));
    if (fit.length < people.length) {
      await this.cards.problem({
        guildId: game.guildId,
        subject: subjects.full(game.id),
        text: `<#${game.channelId}> has as many people as I add to one channel. I will not add more by myself, but people can still join it.`,
      });
    }
    return fit;
  }

  /**
   * Which of these the server's rules and their own switch allow.
   *
   * Detection records only people, and only those the server tracks. Roles are looked at
   * again here, because someone may have lost one since.
   */
  async allowed(guildId: string, userIds: readonly string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    const { discord, prefs, lookup } = this.ctx.deps;
    const settings = await this.ctx.settings(guildId);
    if (!settings.enabled || !settings.autoJoin) return [];
    const tracking = resolveTracking(settings.trackRoleIds, discord.cachedRoleIds(guildId));
    if (tracking.kind === 'stopped') return [];
    const optedOut = (await prefs.optedOut([guildId])).get(guildId);
    const members = tracking.kind === 'roles' ? await lookup(guildId, userIds) : null;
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
    const decision = decideThreshold({
      settings: await this.ctx.settings(guildId),
      players: await activity.countPlayers(guildId, [catalogueId], now),
      game: null,
      suggestion: { open: false, snoozedUntil: null },
      createdToday: await games.countAutomaticSince(guildId, new Date(utcDay(now))),
      limits: (await this.ctx.policy()).limits,
      now,
    });
    if (decision.action === 'create') {
      await this.create({ guildId, catalogueId, name: known.name, source: 'auto' });
    }
    // Phase 4: `suggest` posts the "ask first" card.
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

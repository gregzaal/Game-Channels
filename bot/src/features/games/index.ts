import {
  compareSortKeys,
  gameSortKey,
  GuildGameRepository,
  GuildResourceRepository,
  hasRoomForMember,
  MembershipRepository,
  OperationRepository,
  UpdateRepository,
  type Database,
  type GuildGameRow,
  type OperationKind,
  type OperationRow,
  type UpdateRow,
} from '@game-channels/core';
import { Events, PermissionsBitField, type Client } from 'discord.js';
import { missingPermissions } from '../../discord/permissions.js';
import { noteView } from '../../ui/views/updates.js';
import { mdName, plural } from '../../ui/text.js';
import { AccessWriter, placeOf } from './access.js';
import { Cards, problemOf as cardProblem, subjects } from './cards.js';
import { GamesContext, type GamesDeps } from './context.js';
import { CreateChannel, RegatherChannels } from './createChannel.js';
import type { Failure } from './discordActions.js';
import { OperationEngine, type OperationRunner, type StepResult } from './engine.js';
import { PermissionCheck } from './permissions.js';
import { Placement, ServerUnavailableError } from './placement.js';
import { Players } from './players.js';
import { Reconciler, type ReconcileReason } from './reconciler.js';
import type {
  AddGameInput,
  AddGameResult,
  ChannelCheck,
  ChooseResult,
  GameRef,
  GamesService,
  GameSummary,
  JoinResult,
  LeaveResult,
  MyGames,
  Person,
  Problem,
  Progress,
  ResolveRemovedResult,
  RoleCheck,
  ServerStatus,
  Sighting,
  Space,
} from './service.js';
import { ChangeAccess, RoleBudget, RoleWork } from './roles.js';
import { Threads } from './threads.js';
import { Welcome } from './welcome.js';

export * from './service.js';
export {
  DiscordRefusedError,
  RestDiscordActions,
  type DiscordActions,
  type Failure,
  type Result,
} from './discordActions.js';
export { subjects } from './cards.js';

export type CreateGamesDeps = Omit<
  GamesDeps,
  'games' | 'memberships' | 'operations' | 'resources' | 'updates'
> & {
  db: Database;
  /** Servers this process is connected to. */
  guildIds: () => Iterable<string>;
  /** An operation ended. For metrics. */
  onOperation?: (kind: OperationKind, ok: boolean) => void;
};

/** Builds the feature. Call {@link Games.attach} before login. */
export function createGames({ db, guildIds, onOperation, ...deps }: CreateGamesDeps): Games {
  return new Games(
    {
      ...deps,
      games: new GuildGameRepository(db),
      memberships: new MembershipRepository(db),
      operations: new OperationRepository(db),
      resources: new GuildResourceRepository(db),
      updates: new UpdateRepository(db),
    },
    guildIds,
    onOperation,
  );
}

const DIRECTORY = '#pick-your-games';

/** Someone who only plays a game must never get one of these. */
const POWERS = PermissionsBitField.resolve([
  'Administrator',
  'ManageGuild',
  'ManageRoles',
  'ManageChannels',
  'ManageMessages',
  'ManageThreads',
  'ManageWebhooks',
  'ManageNicknames',
  'ManageEvents',
  'ManageGuildExpressions',
  'KickMembers',
  'BanMembers',
  'ModerateMembers',
  'MentionEveryone',
  'MuteMembers',
  'DeafenMembers',
  'MoveMembers',
  'ViewAuditLog',
]);

const PRESENT: GuildGameRow['state'][] = ['active'];

const problemOf = (failure: Failure): Problem =>
  failure.kind === 'forbidden' ? 'permissions' : 'discord';

const refOf = (game: GuildGameRow): GameRef => ({
  id: game.id,
  name: game.name,
  channelId: placeOf(game) ?? '',
  ...(game.accessMode === 'thread' ? { thread: true } : {}),
});

interface SwitchOnRun {
  gameIds: Set<number>;
  finished: Set<number>;
  failed: Set<number>;
  onProgress?: (progress: Progress) => void;
}

export class Games implements GamesService {
  private readonly ctx: GamesContext;
  private readonly engine: OperationEngine;
  private readonly access: AccessWriter;
  private readonly cards: Cards;
  private readonly permissions: PermissionCheck;
  private readonly players: Players;
  private readonly reconciler: Reconciler;
  private readonly runs = new Set<SwitchOnRun>();
  private readonly waitingFor = new Map<number, NonNullable<AddGameInput['onDone']>[]>();

  constructor(
    deps: GamesDeps,
    guildIds: () => Iterable<string>,
    onOperation?: CreateGamesDeps['onOperation'],
  ) {
    const ctx = new GamesContext(deps);
    this.ctx = ctx;
    this.engine = new OperationEngine(ctx);
    this.access = new AccessWriter(ctx);
    this.cards = new Cards(ctx);
    this.permissions = new PermissionCheck(ctx, this.cards);
    const placement = new Placement(ctx);
    const welcome = new Welcome(ctx);
    this.players = new Players(ctx, this.engine, this.access, this.cards, welcome, (guildId) =>
      this.reconciler.unfinished(guildId),
    );
    const { engine, access, cards, permissions, players } = this;
    const reconciler = new Reconciler({
      ctx,
      engine,
      access,
      players,
      cards,
      permissions,
      guildIds,
    });
    this.reconciler = reconciler;

    const archives = new Placement(ctx, 'archive_category');
    const roles = new RoleWork(ctx, access, cards);
    const budget = new RoleBudget(ctx, engine, access);
    const threads = new Threads(ctx, engine);
    const onGone = (game: GuildGameRow): Promise<void> => reconciler.gone(game);
    const making = new CreateChannel({
      ctx,
      cards,
      permissions,
      placement,
      access,
      roles,
      budget,
      threads,
      players,
      welcome,
      onGone,
    });
    engine.register('create', making);
    engine.register('thread_to_channel', making);
    engine.register(
      'split_category',
      new RegatherChannels({ ctx, permissions, placement, archives }),
    );
    const changeAccess = new ChangeAccess({ ctx, roles, cards, permissions, onGone });
    engine.register('promote', changeAccess);
    engine.register('demote', changeAccess);
    engine.register('switch_on', this.switchOnRunner());
    engine.onFinished((op, ok) => this.finished(op, ok));
    if (onOperation) engine.onFinished((op, ok) => onOperation(op.kind, ok));
  }

  // -- Connecting it --------------------------------------------------------------------------

  /** Listens for what people do to channels. Returns a function that stops everything. */
  attach(client: Client): () => void {
    const onChannel = (channel: { id: string; guildId?: string | null }): void => {
      if (channel.guildId) this.reconciler.channelEvent(channel.guildId, channel.id);
    };
    const onUpdate = (_: unknown, channel: { id: string; guildId?: string | null }): void =>
      onChannel(channel);
    const onRole = (_: unknown, role: { guild: { id: string } }): void =>
      this.permissionsChanged(role.guild.id);
    const onMember = (_: unknown, member: { id: string; guild: { id: string } }): void => {
      if (member.id === client.user?.id) this.permissionsChanged(member.guild.id);
    };
    client.on(Events.ChannelUpdate, onUpdate);
    client.on(Events.ChannelDelete, onChannel);
    client.on(Events.GuildRoleUpdate, onRole);
    client.on(Events.GuildMemberUpdate, onMember);
    this.reconciler.start();
    return () => {
      client.off(Events.ChannelUpdate, onUpdate);
      client.off(Events.ChannelDelete, onChannel);
      client.off(Events.GuildRoleUpdate, onRole);
      client.off(Events.GuildMemberUpdate, onMember);
      this.stop();
    };
  }

  /** For `registerGuildLifecycle`. Never throws. */
  onGuildReady(guildId: string): void {
    void this.reconcile(guildId, 'ready');
  }

  /** For `MemberDirectory.onLeft`. */
  onMemberLeft(guildId: string, userId: string): void {
    this.reconciler.memberLeft(guildId, userId);
  }

  onChannelEvent(guildId: string, channelId: string): void {
    this.reconciler.channelEvent(guildId, channelId);
  }

  reconcile(guildId: string, reason: ReconcileReason): Promise<void> {
    return this.reconciler.run(guildId, reason);
  }

  /** Roles or the bot's own membership changed. Only matters while something was missing. */
  permissionsChanged(guildId: string): void {
    if (this.permissions.isShort(guildId)) void this.reconcile(guildId, 'resumed');
  }

  /** When a server's daily pass starts, for checks of other parts. */
  onDaily(listener: (guildId: string) => void): () => void {
    return this.reconciler.onDaily(listener);
  }

  /** For `/diagnostics`. */
  get stats(): { serversWithWork: number; retrying: number } {
    return { serversWithWork: this.engine.active, retrying: this.reconciler.retrying };
  }

  /**
   * The channel people pick games in was deleted. Asks what to do instead of making a new
   * one. Call it in the server's queue, as often as it is noticed.
   */
  async directoryMissing(guildId: string): Promise<void> {
    const [row] = await this.ctx.deps.resources.list(guildId, 'directory_channel');
    if (!row?.managed) return;
    await this.cards.problem({
      guildId,
      subject: subjects.directory,
      text: `**${DIRECTORY}** was deleted. Should I make a new one, or do without it?`,
      choices: 'removed',
    });
  }

  stop(): void {
    this.ctx.stop();
  }

  /** Resolves when nothing is queued or running. For tests. */
  settled(): Promise<void> {
    return this.ctx.settled();
  }

  // -- What people do -------------------------------------------------------------------------

  async join(who: Person, gameId: number): Promise<JoinResult> {
    const { games, memberships } = this.ctx.deps;
    const { guildId, userId } = who;
    const game = await games.get(guildId, gameId);
    if (game?.state === 'creating') {
      await memberships.set(guildId, gameId, [userId], 'joining', 'self');
      return { result: 'soon', name: game.name };
    }
    // Phase 4: someone may also join an archived game, to read it.
    if (!game || !PRESENT.includes(game.state)) return { result: 'unknown_game' };

    const before = await memberships.get(guildId, userId, gameId);
    if (before?.state === 'joined') return { result: 'already', game: refOf(game) };
    const { limits } = await this.ctx.policy();
    if (!hasRoomForMember(this.access.entries(game), 'person', limits)) {
      return { result: 'full', name: game.name };
    }
    await memberships.set(guildId, gameId, [userId], 'joining', 'self');
    const failure = await this.settle(game, userId);
    if (!failure) {
      this.ctx.changed(guildId);
      return { result: 'joined', game: refOf(game) };
    }
    if (failure !== 'thrown' && failure.kind === 'limit') {
      await memberships.forget(gameId, [userId]);
      return { result: 'full', name: game.name };
    }
    const problem = failure === 'thrown' ? 'discord' : problemOf(failure);
    return { result: 'failed', name: game.name, problem };
  }

  async leave(who: Person, gameId: number): Promise<LeaveResult> {
    const { games, memberships } = this.ctx.deps;
    const { guildId, userId } = who;
    const game = await games.get(guildId, gameId);
    if (!game || game.state === 'removed') return { result: 'unknown_game' };
    const ref = { id: game.id, name: game.name };
    const before = await memberships.get(guildId, userId, gameId);
    if (!before || before.state === 'left') return { result: 'not_in', game: ref };
    await memberships.set(guildId, gameId, [userId], 'leaving');
    // While the channel is being made, that work takes the person off again.
    if (game.state === 'creating' || !game.channelId) return { result: 'left', game: ref };
    const failure = await this.settle(game, userId);
    this.ctx.changed(guildId);
    if (!failure) return { result: 'left', game: ref };
    const problem = failure === 'thrown' ? 'discord' : problemOf(failure);
    return { result: 'failed', name: game.name, problem };
  }

  /** Makes one person's waiting change now. If Discord won't, it is tried again later. */
  private async settle(
    game: GuildGameRow,
    userId: string,
  ): Promise<Failure | 'thrown' | undefined> {
    const { memberships, logger } = this.ctx.deps;
    const { guildId } = game;
    const row = await memberships.get(guildId, userId, game.id);
    if (!row) return undefined;
    let failure: Failure | 'thrown';
    try {
      const result = await this.access.change(game, row);
      if (result.ok) return undefined;
      failure = result.failure;
    } catch (err) {
      logger.warn({ err, guildId, gameId: game.id }, 'a join or leave will be tried again');
      failure = 'thrown';
    }
    if (failure === 'thrown' || failure.kind !== 'limit') this.reconciler.unfinished(guildId);
    if (failure !== 'thrown' && failure.kind === 'missing' && game.channelId) {
      this.reconciler.channelEvent(guildId, game.channelId);
    }
    return failure;
  }

  async choose(who: Person, choice: { join: number[]; leave: number[] }): Promise<ChooseResult> {
    const result: ChooseResult = { joined: [], left: [], failed: [] };
    for (const id of new Set(choice.leave)) {
      const done = await this.leave(who, id);
      if (done.result === 'left') result.left.push(done.game);
      else if (done.result === 'failed') result.failed.push(done.name);
    }
    for (const id of new Set(choice.join)) {
      const done = await this.join(who, id);
      if (done.result === 'joined') result.joined.push(done.game);
      else if (done.result === 'failed' || done.result === 'full') result.failed.push(done.name);
    }
    return result;
  }

  setAutoAdd({ guildId, userId }: Person, on: boolean): Promise<void> {
    return this.ctx.deps.prefs.setAutoAdd(guildId, userId, on);
  }

  // -- What admins do -------------------------------------------------------------------------

  async switchOn(input: {
    guildId: string;
    catalogueIds: number[];
    onProgress?: (progress: Progress) => void;
  }): Promise<Progress> {
    const { guildId } = input;
    const { changeSettings, operations, logger } = this.ctx.deps;
    const now = this.ctx.now();
    await changeSettings.change(
      guildId,
      (current) => ({ enabled: true, switchedOnAt: current.switchedOnAt ?? now.toISOString() }),
      now,
    );
    const [op] = await operations.add([
      {
        guildId,
        kind: 'switch_on',
        step: 'record',
        payload: { catalogueIds: [...new Set(input.catalogueIds)] },
        idempotencyKey: `switch_on:${guildId}:${now.toISOString()}`,
        createdAt: now,
      },
    ]);
    let gameIds: number[] = [];
    if (op) {
      try {
        gameIds = await this.recordChoice(op);
        await operations.finish(op.id, 'done');
      } catch (err) {
        // It is recorded, so the engine does it again.
        logger.error({ err, guildId }, 'switching on was interrupted, and carries on by itself');
      }
    }
    const run: SwitchOnRun = {
      gameIds: new Set(gameIds),
      finished: new Set(),
      failed: new Set(),
      ...(input.onProgress ? { onProgress: input.onProgress } : {}),
    };
    if (gameIds.length > 0) this.runs.add(run);
    this.ctx.changed(guildId);
    this.engine.wake(guildId);
    return { done: 0, total: gameIds.length, failed: 0 };
  }

  /**
   * Adds the games an admin chose, and the report that follows when all of them are done.
   * Operations run oldest first, so each gets its own time.
   */
  private async recordChoice(op: OperationRow): Promise<number[]> {
    const { games, operations } = this.ctx.deps;
    const { guildId } = op;
    const ids = (op.payload as { catalogueIds?: unknown }).catalogueIds;
    const catalogue = await games.catalogue(Array.isArray(ids) ? ids.map(Number) : []);
    const chosen = [...catalogue]
      .map(([id, { name }]) => ({ id, name, key: gameSortKey(name) }))
      // In this order each new channel goes last, and none has to be moved.
      .sort((a, b) => compareSortKeys(a.key, b.key));
    const at = (n: number): Date => new Date(op.createdAt.getTime() + 1 + n);
    const gameIds: number[] = [];
    for (const [i, { id, name }] of chosen.entries()) {
      const { created, game } = await this.players.create({
        guildId,
        catalogueId: id,
        name,
        source: 'starter',
        createdAt: at(i),
      });
      // One that is under way already may be from this choice, recorded before a restart.
      if (created || game.state === 'creating') gameIds.push(game.id);
    }
    if (gameIds.length > 0) {
      await operations.add([
        {
          guildId,
          kind: 'switch_on',
          step: 'report',
          payload: { gameIds },
          idempotencyKey: `switch_on_report:${op.id}`,
          createdAt: at(chosen.length),
        },
      ]);
    }
    return gameIds;
  }

  private switchOnRunner(): OperationRunner {
    return {
      run: async (op): Promise<StepResult> => {
        if (op.step === 'record') {
          await this.recordChoice(op);
          return { kind: 'done' };
        }
        const { gameIds } = op.payload as { gameIds?: unknown };
        const wanted = new Set(Array.isArray(gameIds) ? gameIds.map(Number) : []);
        const games = (await this.ctx.deps.games.list(op.guildId)).filter((g) => wanted.has(g.id));
        const made = games.filter((g) => g.state === 'active').length;
        const failed = games.filter((g) => g.state === 'blocked').length;
        await this.cards.note(
          op.guildId,
          noteView({
            text: `I am switched on, and ${plural(made, 'game')} ${made === 1 ? 'has' : 'have'} a channel now.${
              failed > 0 ? ` ${failed} more could not get one. /setup says why.` : ''
            }`,
          }),
        );
        return { kind: 'done' };
      },
      onFailed: async () => undefined,
    };
  }

  async addGame(input: AddGameInput): Promise<AddGameResult> {
    const { games } = this.ctx.deps;
    const { guildId, catalogueId, channelId, roleId, onDone } = input;
    const existing = await games.matching(guildId, catalogueId);
    if (existing && ['active', 'archived', 'archiving', 'restoring'].includes(existing.state)) {
      return { result: 'exists', game: refOf(existing) };
    }
    if (roleId) {
      const check = await this.checkRole(guildId, roleId);
      if (check.result !== 'ok') return check;
    }
    if (channelId) {
      const check = await this.checkChannel(guildId, channelId);
      if (check.result !== 'ok') return check;
    }
    const payload = channelId ? { adoptChannelId: channelId } : {};
    if (roleId) return { result: 'role_unusable', reason: 'I cannot use existing roles yet.' };
    let game = existing;
    if (!game) {
      const source = channelId ? 'adopted' : 'manual';
      ({ game } = await this.players.create({
        guildId,
        catalogueId,
        name: input.name,
        source,
        payload,
      }));
    } else if (game.state !== 'creating') {
      const card = await this.ctx.deps.updates.findOpen(guildId, 'problem', subjects.game(game.id));
      if (card) await this.cards.close(card, 'accepted', null, 'It is getting a channel.');
      await this.players.restart(game, `added:${this.ctx.now().toISOString()}`, payload);
    }
    if (onDone) this.waitingFor.set(game.id, [...(this.waitingFor.get(game.id) ?? []), onDone]);
    return { result: 'started', gameId: game.id };
  }

  async checkChannel(guildId: string, channelId: string): Promise<ChannelCheck> {
    const { discord, games, resources } = this.ctx.deps;
    const channel = discord.cachedChannels(guildId)?.find((c) => c.id === channelId);
    const special = discord.specialChannels(guildId);
    if (channel?.kind !== 'text' || channel.hidden || !special) {
      return { result: 'channel_unusable' };
    }
    const { updatesChannelId } = await this.ctx.settings(guildId);
    const used = (await resources.list(guildId)).find((r) => r.discordId === channelId);
    const what =
      channelId === special.rules
        ? "is this server's rules channel"
        : channelId === special.system
          ? 'is where Discord posts new members and boosts'
          : channelId === special.publicUpdates || channelId === special.safetyAlerts
            ? 'is where Discord sends notices to your moderators'
            : channelId === updatesChannelId
              ? 'is where I post updates for admins'
              : used
                ? 'is where people pick their games'
                : null;
    if (what) {
      const reason = `<#${channelId}> ${what}, so I will not hide it from everyone else.`;
      return { result: 'channel_protected', reason };
    }
    const taken = (await games.list(guildId)).some(
      (g) => g.channelId === channelId && g.state !== 'removed',
    );
    return { result: taken ? 'channel_unusable' : 'ok' };
  }

  async checkRole(guildId: string, roleId: string): Promise<RoleCheck> {
    const { discord, games } = this.ctx.deps;
    const role = discord.cachedRoles(guildId)?.find((r) => r.id === roleId);
    const position = discord.botRolePosition(guildId);
    const no = (reason: string): RoleCheck => ({ result: 'role_unusable', reason });
    if (!role || position === null) return no('I cannot find that role.');
    if (roleId === guildId) return no('Everyone has that role, so the channel would be public.');
    if (role.managed) return no('That role belongs to a bot or an integration.');
    if (role.position >= position) {
      return no('That role is above mine, so I cannot give it to anyone. Move my role up first.');
    }
    if ((role.permissions & POWERS) !== 0n) {
      return no('That role can moderate this server, and I would give it to everyone who plays.');
    }
    const { trackRoleIds } = await this.ctx.settings(guildId);
    if (trackRoleIds.includes(roleId)) {
      return no('That role decides whose games I look at, so I will not give it to anyone.');
    }
    const other = (await games.list(guildId)).find((g) => g.roleId === roleId);
    return other ? no(`That role belongs to **${mdName(other.name)}**.`) : { result: 'ok' };
  }

  async setPaused(guildId: string, paused: boolean): Promise<void> {
    await this.ctx.deps.changeSettings.change(guildId, { enabled: !paused }, this.ctx.now());
    this.ctx.changed(guildId);
    // Finds everyone who played something meanwhile.
    if (!paused) void this.reconcile(guildId, 'resumed');
  }

  async resolveRemoved(input: {
    guildId: string;
    updateId: number;
    choice: 'recreate' | 'stop';
    byUserId: string;
  }): Promise<ResolveRemovedResult> {
    const { games, updates, onMatchesChanged } = this.ctx.deps;
    const { guildId, updateId, choice, byUserId } = input;
    const card = await updates.get(guildId, updateId);
    if (card?.state === 'open' && card.subject === subjects.directory) {
      return this.resolveDirectory(card, choice, byUserId);
    }
    const id = Number(/^guild_game:(\d+)$/.exec(card?.subject ?? '')?.[1]);
    const game = card?.state === 'open' && id ? await games.get(guildId, id) : undefined;
    if (!card || game?.state !== 'removed') return { result: 'already_resolved' };
    const { name } = game;
    if (choice === 'recreate') {
      await this.players.restart(game, `recreate:${updateId}`);
      const text = `**${mdName(name)}** is getting a new channel. Chosen by <@${byUserId}>.`;
      await this.cards.close(card, 'accepted', byUserId, text);
      return { result: 'started', name };
    }
    await games.remove(id, { neverSuggest: true });
    onMatchesChanged(guildId);
    this.ctx.changed(guildId);
    const text = `I do not track **${mdName(name)}** here any more. Chosen by <@${byUserId}>.\n-# /addgame brings it back.`;
    await this.cards.close(card, 'dismissed', byUserId, text);
    return { result: 'stopped', name };
  }

  private async resolveDirectory(
    card: UpdateRow,
    choice: 'recreate' | 'stop',
    byUserId: string,
  ): Promise<ResolveRemovedResult> {
    const { resources } = this.ctx.deps;
    const { guildId } = card;
    if (choice === 'recreate') {
      for (const kind of ['directory_message', 'directory_channel'] as const) {
        for (const row of await resources.list(guildId, kind)) {
          await resources.remove(guildId, kind, row.ordinal);
        }
      }
      const text = `**${DIRECTORY}** is being made again. Chosen by <@${byUserId}>.`;
      await this.cards.close(card, 'accepted', byUserId, text);
      this.ctx.changed(guildId);
      return { result: 'started', name: DIRECTORY };
    }
    for (const row of await resources.list(guildId, 'directory_channel')) {
      await resources.update(guildId, 'directory_channel', row.ordinal, { managed: false });
    }
    const text = `I do without **${DIRECTORY}** from now on. People can still use /join and /leave. Chosen by <@${byUserId}>.`;
    await this.cards.close(card, 'dismissed', byUserId, text);
    return { result: 'stopped', name: DIRECTORY };
  }

  /** Tells whoever started it in this process. After a restart nobody is waiting. */
  private finished(op: OperationRow, ok: boolean): void {
    const gameId = op.guildGameId;
    if (op.kind !== 'create' || gameId === null) return;
    for (const run of this.runs) {
      if (!run.gameIds.has(gameId)) continue;
      run.finished.add(gameId);
      if (!ok) run.failed.add(gameId);
      if (run.finished.size === run.gameIds.size) this.runs.delete(run);
      run.onProgress?.({
        done: run.finished.size,
        total: run.gameIds.size,
        failed: run.failed.size,
      });
    }
    const waiting = this.waitingFor.get(gameId);
    if (!waiting) return;
    this.waitingFor.delete(gameId);
    void this.ctx
      .track(this.game(op.guildId, gameId))
      .then((game) => {
        const channelId = game?.channelId;
        for (const done of waiting) {
          if (!ok || !game || !channelId) done({ ok: false });
          else {
            const { id, name, members } = game;
            done({ ok: true, game: { id, name, channelId }, members });
          }
        }
      })
      .catch((err: unknown) => {
        this.ctx.deps.logger.error({ err, guildId: op.guildId }, 'could not report a new channel');
      });
  }

  // -- What detection reports -----------------------------------------------------------------

  onSighting(sighting: Sighting): void {
    this.players.sighting(sighting);
  }

  // -- Reads for views ------------------------------------------------------------------------

  async status(guildId: string): Promise<ServerStatus> {
    const { discord, games, updates } = this.ctx.deps;
    const settings = await this.ctx.settings(guildId);
    const held = discord.botPermissions(guildId);
    return {
      state: settings.enabled ? 'on' : settings.switchedOnAt ? 'paused' : 'new',
      missingPermissions: held === null ? [] : missingPermissions(new PermissionsBitField(held)),
      creating: (await games.list(guildId, ['creating'])).length,
      problems: (await updates.listOpen(guildId, 'problem')).map((u) => ({
        updateId: u.id,
        subject: u.subject,
        ...cardProblem(u),
      })),
    };
  }

  private async summaries(guildId: string, rows: GuildGameRow[]): Promise<GameSummary[]> {
    if (rows.length === 0) return [];
    const { games, memberships } = this.ctx.deps;
    const members = await memberships.counts(guildId);
    const week = await games.weeklyPlayers(guildId, this.ctx.now());
    return rows.map((g) => ({
      id: g.id,
      name: g.name,
      channelId: placeOf(g),
      thread: g.accessMode === 'thread',
      archived: g.state === 'archived',
      roleId: g.roleId,
      members: members.get(g.id) ?? 0,
      week: week.get(g.id) ?? 0,
      createdAt: g.createdAt,
    }));
  }

  async games(guildId: string): Promise<GameSummary[]> {
    return this.summaries(guildId, await this.ctx.deps.games.list(guildId, PRESENT));
  }

  async game(guildId: string, gameId: number): Promise<GameSummary | null> {
    const row = await this.ctx.deps.games.get(guildId, gameId);
    return row ? ((await this.summaries(guildId, [row]))[0] ?? null) : null;
  }

  async myGames({ guildId, userId }: Person): Promise<MyGames> {
    const { games, memberships, prefs } = this.ctx.deps;
    const rows = await memberships.ofPerson(guildId, userId);
    const known = new Map((await games.list(guildId, PRESENT)).map((g) => [g.id, g]));
    const result: MyGames = {
      games: [],
      left: [],
      autoAdd: await prefs.isAutoAdd(guildId, userId),
    };
    for (const row of rows) {
      const game = known.get(row.guildGameId);
      if (!game) continue;
      const { id, name } = game;
      const since = row.changedAt;
      if (row.state === 'left' || row.state === 'leaving') result.left.push({ id, name, since });
      else {
        const source = row.source === 'auto' ? 'auto' : 'self';
        result.games.push({ id, name, channelId: refOf(game).channelId, source, since });
      }
    }
    return result;
  }

  async space(guildId: string): Promise<Space> {
    const { discord, games, resources } = this.ctx.deps;
    const channels = discord.cachedChannels(guildId);
    if (!channels) throw new ServerUnavailableError();
    const rows = await games.list(guildId);
    const ours = new Set(rows.flatMap((g) => g.channelId ?? []));
    return {
      channels: channels.length,
      roles: discord.cachedRoleIds(guildId)?.size ?? 0,
      categories: (await resources.list(guildId, 'games_category')).flatMap((r) => {
        const category = channels.find((c) => c.id === r.discordId);
        if (!category) return [];
        const inIt = channels.filter((c) => c.parentId === category.id && ours.has(c.id));
        return { name: category.name, games: inIt.length };
      }),
      archived: rows.filter((g) => g.state === 'archived').length,
      threads: rows.filter((g) => g.accessMode === 'thread').length,
    };
  }

  onChanged(listener: (guildId: string) => void): () => void {
    return this.ctx.onChanged(listener);
  }
}

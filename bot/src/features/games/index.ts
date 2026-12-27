import {
  CatalogueRepository,
  ChannelOrderRepository,
  cleanGameName,
  compareSortKeys,
  GameRequestRepository,
  gameSortKey,
  GuildGameRepository,
  GuildResourceRepository,
  hasRoomForMember,
  MembershipRepository,
  MessageDayRepository,
  OperationRepository,
  PERMISSIONS,
  UpdateRepository,
  type ChannelOrder,
  type Database,
  type GuildGameRow,
  type OperationKind,
  type OperationRow,
  type UpdateRow,
} from '@game-channels/core';
import { Events, PermissionsBitField, type Client } from 'discord.js';
import { z } from 'zod';
import type { ManageService } from '../manage/types.js';
import { missingPermissions } from '../../discord/permissions.js';
import { noteView } from '../../ui/views/updates.js';
import { mdName, plural } from '../../ui/text.js';
import { AccessWriter, placeOf } from './access.js';
import { Cards, problemOf as cardProblem, subjects } from './cards.js';
import { GamesContext, type GamesDeps } from './context.js';
import { CreateChannel, RegatherChannels } from './createChannel.js';
import type { Failure } from './discordActions.js';
import { OperationEngine, type OperationRunner, type StepResult } from './engine.js';
import {
  ArchiveChannel,
  DeleteGame,
  Lifecycle,
  MergeGames,
  RestoreChannel,
  WITHOUT_CHANNEL,
  nameOf,
} from './lifecycle.js';
import { Manager } from './manager.js';
import { MovedCard } from './movedCard.js';
import { NewGames } from './newGames.js';
import { OrderDesk, type OrderChoice } from './orderDesk.js';
import { PermissionCheck } from './permissions.js';
import { Placement, ServerUnavailableError } from './placement.js';
import { Players } from './players.js';
import { Purge } from './purge.js';
import { Quiet } from './quiet.js';
import { Existing, type ExistingChoice } from './existing.js';
import { Introductions } from './introductions.js';
import { Reconciler, type ReconcileReason } from './reconciler.js';
import type {
  AddGameInput,
  AddGameResult,
  AskResult,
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
  SwitchOnChannel,
} from './service.js';
import { ChangeAccess, RoleBudget, RoleWork } from './roles.js';
import { Sorting } from './sorting.js';
import { Suggestions, type Made, type MakeInput } from './suggestions.js';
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
  | 'games'
  | 'memberships'
  | 'operations'
  | 'resources'
  | 'updates'
  | 'requests'
  | 'orders'
  | 'messageDays'
> & {
  db: Database;
  /** Servers this process is connected to. */
  guildIds: () => Iterable<string>;
  /** An operation ended. For metrics. */
  onOperation?: (kind: OperationKind, ok: boolean) => void;
};

export interface GamesOptions {
  guildIds: () => Iterable<string>;
  /** Turns names that an admin typed into catalogue games. */
  catalogue: Pick<CatalogueRepository, 'observe'>;
  onOperation?: CreateGamesDeps['onOperation'];
}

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
      requests: new GameRequestRepository(db),
      orders: new ChannelOrderRepository(db),
      messageDays: new MessageDayRepository(db),
    },
    {
      guildIds,
      catalogue: new CatalogueRepository(db),
      ...(onOperation ? { onOperation } : {}),
    },
  );
}

const DIRECTORY = '#pick-your-games';

/** Someone who only plays a game must never get one of these. */
export const POWERS = PermissionsBitField.resolve([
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

/**
 * discord.js emits these only for members and threads in its cache, and the bot keeps neither
 * there. So they are read as Discord sends them.
 */
const rawSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('GUILD_MEMBER_UPDATE'),
    d: z.object({
      guild_id: z.string(),
      user: z.object({ id: z.string(), bot: z.boolean().default(false) }),
      roles: z.array(z.string()),
    }),
  }),
  z.object({
    t: z.enum(['THREAD_DELETE', 'THREAD_MEMBERS_UPDATE']),
    d: z.object({ guild_id: z.string(), id: z.string() }),
  }),
]);

const RAW_EVENTS = new Set(['GUILD_MEMBER_UPDATE', 'THREAD_DELETE', 'THREAD_MEMBERS_UPDATE']);

/** An archive can still be read, so people can join and leave it as well. */
const PRESENT: GuildGameRow['state'][] = ['active', 'archived'];
/** On its way from one state to the next. Joins and leaves are carried out at the end. */
const MOVING: GuildGameRow['state'][] = ['creating', 'archiving', 'restoring'];
/** Changes made while someone waits for the answer to their choice. */
const CHOICES_AT_ONCE = 4;

const problemOf = (failure: Failure): Problem =>
  failure.kind === 'forbidden' ? 'permissions' : 'discord';

const refOf = (game: GuildGameRow): GameRef => ({
  id: game.id,
  name: game.name,
  channelId: placeOf(game) ?? '',
  ...(game.accessMode === 'thread' ? { thread: true } : {}),
});

const choiceSchema = z.object({
  catalogueIds: z.array(z.coerce.number()).default([]),
  existing: z
    .array(
      z.object({
        gameId: z.number(),
        channelId: z.string(),
        roleId: z.string().nullable().default(null),
        use: z.boolean(),
      }),
    )
    .default([]),
  sortToo: z.boolean().default(false),
});

interface SwitchOnRun {
  gameIds: Set<number>;
  finished: Set<number>;
  failed: Set<number>;
  onProgress?: (progress: Progress) => void;
}

export class Games implements GamesService, ManageService {
  private readonly ctx: GamesContext;
  private readonly engine: OperationEngine;
  private readonly access: AccessWriter;
  private readonly cards: Cards;
  private readonly permissions: PermissionCheck;
  private readonly players: Players;
  private readonly reconciler: Reconciler;
  private readonly introductions: Introductions;
  private readonly budget: RoleBudget;
  private readonly suggestions: Suggestions;
  private readonly quiet: Quiet;
  private readonly purge: Purge;
  private readonly manager: Manager;
  private readonly lifecycle: Lifecycle;
  private readonly order: OrderDesk;
  private readonly newGames: NewGames;
  private readonly existing: Existing;
  private readonly moved: MovedCard;
  /** Who left a server, until that is saved. A new entry for each time they leave. */
  private readonly left = new Map<string, symbol>();
  private readonly runs = new Set<SwitchOnRun>();
  private readonly waitingFor = new Map<
    number,
    { onDone: NonNullable<AddGameInput['onDone']>; userId: string | undefined }[]
  >();

  constructor(deps: GamesDeps, { guildIds, catalogue, onOperation }: GamesOptions) {
    const ctx = new GamesContext(deps);
    this.ctx = ctx;
    this.engine = new OperationEngine(ctx, (op) => this.abandoned(op));
    this.access = new AccessWriter(ctx);
    this.cards = new Cards(ctx);
    this.permissions = new PermissionCheck(ctx, this.cards);
    const { engine, access, cards, permissions } = this;
    const sorting = new Sorting({
      ctx,
      cards,
      permissions,
      engine,
      onMoved: (guildId) => this.moved.soon(guildId),
    });
    this.moved = new MovedCard({ ctx, cards, sorting });
    const order = new OrderDesk({ ctx, cards, sorting });
    this.order = order;
    const newGames = new NewGames({ ctx, cards });
    this.newGames = newGames;
    const placement = new Placement(ctx, 'games_category', sorting);
    const archives = new Placement(ctx, 'archive_category');
    const welcome = new Welcome(ctx);
    const roles = new RoleWork(ctx, access, cards);
    const budget = new RoleBudget(ctx, engine, access);
    const threads = new Threads(ctx, engine);
    const lifecycle = new Lifecycle(ctx, engine);
    this.lifecycle = lifecycle;
    const players = new Players(
      ctx,
      engine,
      access,
      cards,
      welcome,
      (guildId, failed) =>
        failed ? this.reconciler.unfinished(guildId) : this.reconciler.finishNow(guildId),
      lifecycle,
      budget,
    );
    this.players = players;
    this.budget = budget;
    this.suggestions = new Suggestions({
      ctx,
      cards,
      lifecycle,
      players,
      make: (input) => this.make(input),
      mergeArchived: ({ guildId, id }, into) => this.manager.merge(guildId, id, into.id, 'archive'),
    });
    players.suggestions = this.suggestions;
    const existing = new Existing({
      ctx,
      cards,
      engine,
      sorting,
      checkChannel: (guildId, channelId) => this.checkChannel(guildId, channelId),
      checkRole: (guildId, roleId) => this.checkRole(guildId, roleId),
      addGame: (input) => this.addGame(input),
    });
    players.existing = existing;
    this.existing = existing;
    engine.register('open_channel', existing);
    this.quiet = new Quiet(ctx, engine, cards, lifecycle, players);
    this.purge = new Purge({ ctx, engine, cards, permissions, archives });
    this.manager = new Manager({
      ctx,
      engine,
      access,
      lifecycle,
      players,
      catalogue,
      refOf,
      checkChannel: (guildId, channelId) => this.checkChannel(guildId, channelId),
      placeIn: (guildId, channelId) => order.placeOf(guildId, channelId),
      canReopen: existing.canReopen,
      onRenamed: (guildId) => this.updateIntroductions(guildId),
    });
    this.introductions = new Introductions(ctx);
    ctx.onChanged((guildId) => this.introductions.soon(guildId));
    const { quiet, purge, suggestions, introductions } = this;
    const daily = 'daily' as const;
    this.reconciler = new Reconciler({
      ctx,
      engine,
      access,
      players,
      cards,
      permissions,
      roles,
      budget,
      lifecycle,
      placement,
      archives,
      sorting,
      afterDaily: async (id) => {
        await sorting.daily(id);
        await order.offer(id);
      },
      guildIds,
      chores: [
        { name: 'suggestions', when: 'always', run: (id) => suggestions.postMissing(id) },
        { name: 'moved channels', when: 'always', run: (id) => this.moved.postMissing(id) },
        { name: 'questions about channels', when: daily, run: (id) => existing.redraw(id) },
        { name: 'channels to ask about', when: 'always', run: (id) => existing.postMissing(id) },
        { name: 'open channels', when: daily, run: (id) => existing.forgetGone(id) },
        { name: 'who asked', when: daily, run: (id) => suggestions.forgetGone(id) },
        { name: 'games that return', when: daily, run: (id) => players.lookForReturns(id) },
        { name: 'quiet report', when: 'always', run: (id) => quiet.resume(id) },
        { name: 'quiet games', when: daily, run: (id) => quiet.daily(id) },
        { name: 'old archives', when: daily, run: (id) => purge.daily(id) },
        { name: 'threads', when: 'always', run: (id) => threads.consider(id) },
        { name: 'channel messages', when: 'always', run: (id) => introductions.catchUp(id) },
        { name: 'space', when: daily, run: (id) => purge.suggest(id) },
        { name: 'a full category', when: 'always', run: (id) => newGames.consider(id) },
      ],
    });

    const onGone = (game: GuildGameRow): Promise<void> => this.reconciler.gone(game);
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
      suggestions,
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
    const moving = {
      ctx,
      cards,
      permissions,
      access,
      placement,
      archives,
      roles,
      threads,
      players,
      lifecycle,
      suggestions,
      onGone,
    };
    const archive = new ArchiveChannel(moving);
    engine.register('archive', {
      run: (op) => (op.step === 'report' ? quiet.report(op) : archive.run(op)),
      onFailed: (op, reason) => archive.onFailed(op, reason),
    });
    engine.register('remove_unused', archive);
    engine.register('restore', new RestoreChannel(moving));
    engine.register('delete', new DeleteGame(moving));
    engine.register('merge', new MergeGames(moving));
    engine.register('delete_archived', purge);
    // Each of these may make room for the next.
    engine.onFinished((op, ok) => {
      const { guildId, kind } = op;
      if (ok && ['promote', 'demote', 'archive', 'restore'].includes(kind)) {
        void ctx.run(guildId, 'roles', () => budget.consider(guildId));
      }
      if (['thread_to_channel', 'delete', 'delete_archived', 'remove_unused'].includes(kind)) {
        void ctx.run(guildId, 'threads', () => threads.consider(guildId));
      }
    });
    engine.register('switch_on', this.switchOnRunner());
    engine.onFinished((op, ok) => this.finished(op, ok));
    engine.onFinished((op) => {
      sorting.finished(op);
      void ctx.run(op.guildId, 'a full category', () => newGames.consider(op.guildId));
      if (op.kind === 'create') {
        void ctx.run(op.guildId, 'channels to ask about', () => existing.postMissing(op.guildId));
      }
    });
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
    const onRoleGone = (role: { id: string; guild: { id: string } }): void =>
      this.reconciler.channelEvent(role.guild.id, role.id);
    const onMember = (_: unknown, member: { id: string; guild: { id: string } }): void => {
      if (member.id === client.user?.id) this.permissionsChanged(member.guild.id);
    };
    const onRaw = (packet: { t?: string | null }): void => {
      // Nearly everything Discord sends is something else, so that is dropped first.
      if (!packet.t || !RAW_EVENTS.has(packet.t)) return;
      const event = rawSchema.safeParse(packet);
      if (!event.success) return;
      const { t, d } = event.data;
      if (t !== 'GUILD_MEMBER_UPDATE') return this.reconciler.channelEvent(d.guild_id, d.id);
      if (!d.user.bot) this.reconciler.rolesEvent(d.guild_id, d.user.id, d.roles);
    };
    client.on(Events.ChannelUpdate, onUpdate);
    client.on(Events.ChannelDelete, onChannel);
    client.on(Events.GuildRoleUpdate, onRole);
    client.on(Events.GuildRoleDelete, onRoleGone);
    client.on(Events.Raw, onRaw);
    client.on(Events.GuildMemberUpdate, onMember);
    this.reconciler.start();
    return () => {
      client.off(Events.ChannelUpdate, onUpdate);
      client.off(Events.ChannelDelete, onChannel);
      client.off(Events.GuildRoleUpdate, onRole);
      client.off(Events.GuildRoleDelete, onRoleGone);
      client.off(Events.Raw, onRaw);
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
    const key = `${guildId}:${userId}`;
    const time = Symbol();
    this.left.set(key, time);
    const isOpen = (): boolean => this.left.get(key) === time;
    const save = async (): Promise<void> => {
      const saved = await this.reconciler.memberLeft(guildId, userId, () =>
        isOpen() ? this.recordLeft({ guildId, userId }) : Promise.resolve(),
      );
      // The database was away, for example.
      if (!saved && isOpen()) this.ctx.later(60_000, () => void save());
    };
    void save();
  }

  /**
   * What someone does goes ahead of queued work. So if they left the server before it and that
   * isn't saved yet, it is saved first, or it would take back what they do now.
   */
  private async acts(who: Person): Promise<void> {
    this.ctx.isHere(who.guildId, who.userId);
    await this.recordLeft(who);
  }

  private async recordLeft({ guildId, userId }: Person): Promise<void> {
    const key = `${guildId}:${userId}`;
    if (!this.left.has(key)) return;
    await this.suggestions.someoneLeft(guildId, userId);
    await this.reconciler.recordLeaver(guildId, userId);
    this.left.delete(key);
  }

  /** An operation ended that nothing could end properly, so its game would be stuck. */
  private async abandoned(op: OperationRow): Promise<void> {
    const { discord, games } = this.ctx.deps;
    const { guildId } = op;
    const game = op.guildGameId === null ? undefined : await games.get(guildId, op.guildGameId);
    if (!game || !MOVING.includes(game.state)) return;
    const everyone = discord
      .cachedChannel(guildId, game.channelId)
      ?.overwrites.find((o) => o.id === guildId);
    const isLocked = ((everyone?.deny ?? 0n) & PERMISSIONS.sendMessages) !== 0n;
    await games.update(
      game.id,
      game.state === 'creating'
        ? { state: 'blocked' }
        : isLocked
          ? { state: 'archived', archivedAt: game.archivedAt ?? this.ctx.now() }
          : { state: 'active', archivedAt: null, preArchive: null },
    );
    this.ctx.changed(guildId);
    await this.cards.problem({
      guildId,
      subject: subjects.game(game.id),
      text: `Something went wrong while ${nameOf(game)} was being changed, so the change was stopped. Look at it with /managegame, and try again there if it is not as it should be.`,
    });
  }

  /** Also for a role or a thread. */
  onChannelEvent(guildId: string, channelId: string): void {
    this.reconciler.channelEvent(guildId, channelId);
  }

  onRolesEvent(guildId: string, userId: string, roles: readonly string[]): void {
    this.reconciler.rolesEvent(guildId, userId, roles);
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
      text: `**${DIRECTORY}** was deleted. Make a new one, or do without it?`,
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
    await this.acts(who);
    const game = await games.get(guildId, gameId);
    if (game && MOVING.includes(game.state)) {
      await memberships.set(guildId, gameId, [userId], 'joining', 'self');
      return { result: 'soon', name: game.name };
    }
    if (!game || !PRESENT.includes(game.state)) return { result: 'unknown_game' };

    const before = await memberships.get(guildId, userId, gameId);
    if (before?.state === 'joined') {
      // Their own choice from now on, which Undo of a merge goes by.
      if (before.source !== 'self') {
        await memberships.set(guildId, gameId, [userId], 'joined', 'self');
      }
      return { result: 'already', game: refOf(game) };
    }
    const { limits } = await this.ctx.policy();
    if (!hasRoomForMember(this.access.entries(game), 'person', limits)) {
      return { result: 'full', name: game.name };
    }
    await memberships.set(guildId, gameId, [userId], 'joining', 'self');
    const failure = await this.settle(game, userId);
    if (!failure) {
      this.ctx.changed(guildId);
      await this.budget.afterJoin(game);
      return { result: 'joined', game: refOf(game) };
    }
    if (failure !== 'thrown' && failure.kind === 'limit') {
      await memberships.forget(gameId, [userId]);
      return { result: 'full', name: game.name };
    }
    const problem = failure === 'thrown' ? 'discord' : problemOf(failure);
    return { result: 'failed', name: game.name, problem };
  }

  async ask(
    who: Person,
    { catalogueId, name }: { catalogueId: number; name: string },
  ): Promise<AskResult> {
    const { games, memberships } = this.ctx.deps;
    const { guildId, userId } = who;
    await this.acts(who);
    if (!(await this.ctx.settings(guildId)).switchedOnAt) return { result: 'off' };
    const clean = cleanGameName(name) ?? `Game ${catalogueId}`;
    const open = (await this.existing.openChannels(guildId)).find(
      (c) => c.catalogueId === catalogueId,
    );
    if (open) return { result: 'open', channelId: open.channelId };
    const asked = await this.suggestions.ask(who, catalogueId, clean);
    if (asked !== 'has_channel') return asked;
    const game = (await games.matching(guildId, catalogueId))!;
    const mine = await memberships.get(guildId, userId, game.id);
    const isIn = mine?.state === 'joined' || mine?.state === 'joining';
    if (game.state === 'active') return { result: isIn ? 'in' : 'exists', game: refOf(game) };
    if (!isIn) await memberships.set(guildId, game.id, [userId], 'joining', 'self');
    return { result: 'making' };
  }

  async cannotAsk({ guildId, userId }: Person): ReturnType<GamesService['cannotAsk']> {
    if (!(await this.ctx.settings(guildId)).switchedOnAt) return { result: 'off' };
    return (await this.ctx.deps.requests.limitOf(guildId, userId, this.ctx.now())) ?? null;
  }

  async leave(who: Person, gameId: number): Promise<LeaveResult> {
    const { games, memberships } = this.ctx.deps;
    const { guildId, userId } = who;
    await this.acts(who);
    const game = await games.get(guildId, gameId);
    if (!game || game.state === 'removed') return { result: 'unknown_game' };
    const ref = { id: game.id, name: game.name };
    const before = await memberships.get(guildId, userId, gameId);
    if (!before || before.state === 'left') return { result: 'not_in', game: ref };
    await memberships.set(guildId, gameId, [userId], 'leaving');
    // While the channel is being made, that work takes the person off again.
    if (!PRESENT.includes(game.state) || !placeOf(game)) return { result: 'left', game: ref };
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
    if (failure !== 'thrown' && failure.kind === 'missing') {
      this.reconciler.channelEvent(guildId, placeOf(game) ?? '');
    }
    return failure;
  }

  /**
   * The first few changes are made now. The rest is saved and follows a few at a time, so that
   * others don't wait for someone who chose fifty games.
   */
  async choose(who: Person, choice: { join: number[]; leave: number[] }): Promise<ChooseResult> {
    const { guildId, userId } = who;
    await this.acts(who);
    const { games, memberships } = this.ctx.deps;
    const result: ChooseResult = { joined: [], left: [], failed: [] };
    let now = 0;
    let later = false;
    for (const id of new Set(choice.leave)) {
      if (now++ < CHOICES_AT_ONCE) {
        const done = await this.leave(who, id);
        if (done.result === 'left') result.left.push(done.game);
        else if (done.result === 'failed') result.failed.push(done.name);
        continue;
      }
      const game = await games.get(guildId, id);
      const row = game && (await memberships.get(guildId, userId, id));
      if (!game || game.state === 'removed' || !row || row.state === 'left') continue;
      await memberships.set(guildId, id, [userId], 'leaving');
      result.left.push({ id, name: game.name });
      later = true;
    }
    const { limits } = await this.ctx.policy();
    for (const id of new Set(choice.join)) {
      if (now++ < CHOICES_AT_ONCE) {
        const done = await this.join(who, id);
        if (done.result === 'joined') result.joined.push(done.game);
        else if (done.result === 'failed' || done.result === 'full') result.failed.push(done.name);
        continue;
      }
      const game = await games.get(guildId, id);
      if (!game || ![...PRESENT, ...MOVING].includes(game.state)) continue;
      if ((await memberships.get(guildId, userId, id))?.state === 'joined') continue;
      if (!hasRoomForMember(this.access.entries(game), 'person', limits)) {
        result.failed.push(game.name);
        continue;
      }
      await memberships.set(guildId, id, [userId], 'joining', 'self');
      if (PRESENT.includes(game.state)) result.joined.push(refOf(game));
      later = true;
    }
    if (later) {
      this.ctx.changed(guildId);
      this.reconciler.finishNow(guildId);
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
    /** Channels that are there already, and whether each is to be used or left as it is. */
    existing?: SwitchOnChannel[];
    /** Lets the bot sort the used ones as well. */
    sortToo?: boolean;
    onProgress?: (progress: Progress) => void;
  }): Promise<Progress> {
    const { guildId } = input;
    const { changeSettings, operations, orders, logger } = this.ctx.deps;
    const now = this.ctx.now();
    // A server that ran before has an order of its own, so there an admin has to start it.
    if (!(await this.ctx.settings(guildId)).switchedOnAt) await orders.start(guildId, now);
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
        payload: {
          catalogueIds: [...new Set(input.catalogueIds)],
          existing: input.existing ?? [],
          sortToo: input.sortToo ?? false,
        },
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
    const { catalogueIds, existing, sortToo } = choiceSchema.parse(op.payload);
    for (const { gameId, channelId, use } of existing) {
      if (!use) await this.existing.leaveOpen(guildId, gameId, channelId);
    }
    const uses = new Map<number, Record<string, unknown>>();
    for (const { gameId, channelId, roleId, use } of existing) {
      // It may have been deleted, or become something else, since the preview.
      if (!use || (await this.checkChannel(guildId, channelId)).result !== 'ok') continue;
      const isRoleFine = roleId && (await this.checkRole(guildId, roleId)).result === 'ok';
      const role = isRoleFine ? { adoptRoleId: roleId } : {};
      uses.set(gameId, { adoptChannelId: channelId, sortToo, ...role });
    }
    const catalogue = await games.catalogue([...catalogueIds, ...uses.keys()]);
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
        source: uses.has(id) ? 'adopted' : 'starter',
        payload: uses.get(id) ?? {},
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
            text: `Game Channels is switched on, and ${plural(made, 'game')} ${made === 1 ? 'has' : 'have'} a channel now.${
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
    const { games, memberships } = this.ctx.deps;
    const { guildId, catalogueId, channelId, roleId, byUserId, onDone } = input;
    if (byUserId) await this.acts({ guildId, userId: byUserId });
    const existing = await games.matching(guildId, catalogueId);
    const archived = existing?.state === 'archived' || existing?.state === 'archiving';
    if (
      existing &&
      (['active', 'restoring'].includes(existing.state) || (archived && (channelId || roleId)))
    ) {
      const mine = byUserId && (await memberships.get(guildId, byUserId, existing.id));
      const isIn = mine ? ['joining', 'joined'].includes(mine.state) : false;
      return { result: 'exists', game: refOf(existing), isIn };
    }
    if (roleId) {
      const check = await this.checkRole(guildId, roleId);
      if (check.result !== 'ok') return check;
    }
    if (channelId) {
      const check = await this.checkChannel(guildId, channelId);
      if (check.result !== 'ok') return check;
    }
    const payload = {
      ...(channelId ? { adoptChannelId: channelId } : {}),
      ...(roleId ? { adoptRoleId: roleId } : {}),
    };
    if (channelId) {
      // A game nobody manages any more may still have it on record.
      const old = (await games.list(guildId, ['removed'])).find((g) => g.channelId === channelId);
      if (old && old.id !== existing?.id) await games.update(old.id, WITHOUT_CHANNEL);
    }
    if (existing?.state === 'creating' && (channelId || roleId)) {
      if (!(await this.useInstead(existing, payload))) {
        const reason = `A channel for **${mdName(existing.name)}** is being made right now. Try again in a minute.`;
        return { result: 'channel_protected', reason };
      }
    }
    const source = channelId ? 'adopted' : 'manual';
    const { game, how } = await this.make(
      { guildId, catalogueId, name: input.name, source },
      payload,
    );
    const restoring = how === 'restoring';
    await this.suggestions.settled(guildId, catalogueId, {
      restored: restoring,
      ...(byUserId ? { userId: byUserId } : {}),
    });
    if (onDone) {
      const waiting = { onDone, userId: byUserId };
      this.waitingFor.set(game.id, [...(this.waitingFor.get(game.id) ?? []), waiting]);
    }
    return { result: 'started', gameId: game.id, restoring };
  }

  /**
   * Nobody notices when the channel of a game that isn't managed any more is deleted, and an
   * archive may have gone a moment ago. Without this, the game would try to use it again.
   */
  private async withoutLost(game: GuildGameRow): Promise<GuildGameRow> {
    const { discord, games } = this.ctx.deps;
    const { guildId, channelId, threadId } = game;
    if (game.state !== 'removed' && game.state !== 'archived') return game;
    const place = channelId
      ? await discord.getChannel(guildId, channelId)
      : threadId && (await discord.getThread(guildId, threadId));
    if (!place || place.ok || place.failure.kind !== 'missing') return game;
    await games.update(game.id, { ...WITHOUT_CHANNEL, state: 'removed' });
    return { ...game, ...WITHOUT_CHANNEL, state: 'removed' };
  }

  /** Gives a game a channel, whatever became of it before. */
  private async make(
    { guildId, catalogueId, name, source }: MakeInput,
    payload: { adoptChannelId?: string; adoptRoleId?: string } = {},
  ): Promise<Made> {
    const { games, updates, onMatchesChanged } = this.ctx.deps;
    const found = await games.matching(guildId, catalogueId);
    const existing = found && (await this.withoutLost(found));
    if (!existing) {
      const { game } = await this.players.create({ guildId, catalogueId, name, source, payload });
      return { game, how: 'making' };
    }
    const adopts = payload.adoptChannelId !== undefined;
    switch (existing.state) {
      case 'active':
        return { game: existing, how: 'ready' };
      case 'creating':
        return { game: existing, how: 'making' };
      case 'restoring':
        return { game: existing, how: 'restoring' };
      case 'removed':
        if (!existing.archivedAt || adopts || !placeOf(existing)) break;
        // Its archive is still there, and nobody else has touched it.
        await games.update(existing.id, { state: 'archived' });
        onMatchesChanged(guildId);
        await this.manager.restore(guildId, existing.id);
        return { game: existing, how: 'restoring' };
      case 'archived':
      case 'archiving':
        await this.manager.restore(guildId, existing.id);
        return { game: existing, how: 'restoring' };
    }
    const card = await updates.findOpen(guildId, 'problem', subjects.game(existing.id));
    if (card) await this.cards.close(card, 'accepted', null, 'It is getting a channel.');
    if (adopts) await games.update(existing.id, WITHOUT_CHANNEL);
    const now = adopts ? { ...existing, channelId: null } : existing;
    // Only an unfinished try can have left a channel. One that a game had is not looked for.
    const search = existing.state === 'blocked';
    const occasion = `added:${this.ctx.now().toISOString()}`;
    await this.players.restart(now, occasion, { search, ...payload });
    onMatchesChanged(guildId);
    return { game: existing, how: 'making' };
  }

  /** Has a game that has no channel yet use an existing channel or role. */
  private async useInstead(
    game: GuildGameRow,
    choice: { adoptChannelId?: string; adoptRoleId?: string },
  ): Promise<boolean> {
    const { operations } = this.ctx.deps;
    const op = (await operations.running(game.guildId)).find(
      (o) => o.guildGameId === game.id && o.kind === 'create',
    );
    if (!op || game.channelId || game.threadId) return false;
    const payload = op.payload as Record<string, unknown>;
    // Discord may have made one already, and the answer got lost.
    if (['channel', 'thread'].includes(op.step) && payload['tried'] === true) return false;
    await operations.advance(op.id, 'prepare', { ...payload, ...choice });
    this.engine.wake(game.guildId);
    return true;
  }

  async checkChannel(guildId: string, channelId: string): Promise<ChannelCheck> {
    const { discord, games, resources } = this.ctx.deps;
    const channel = discord.cachedChannel(guildId, channelId);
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
              ? 'is where updates for admins are posted'
              : used
                ? 'is where people pick their games'
                : null;
    if (what) {
      const reason = `<#${channelId}> ${what}, so it cannot be hidden from everyone else.`;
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
    const above = discord.isRoleAbove(guildId, roleId);
    const no = (reason: string): RoleCheck => ({ result: 'role_unusable', reason });
    if (!role || above === null) return no('That role cannot be found.');
    if (roleId === guildId) return no('Everyone has that role, so the channel would be public.');
    if (role.managed) return no('That role belongs to a bot or an integration.');
    if (above) {
      return no(
        "That role is above the bot's own role, so it cannot be given to anyone. Move the bot's role up first.",
      );
    }
    if ((role.permissions & POWERS) !== 0n) {
      return no('That role can moderate this server, and everyone who plays would get it.');
    }
    const { trackRoleIds } = await this.ctx.settings(guildId);
    if (trackRoleIds.includes(roleId)) {
      return no('That role decides whose games are tracked, so it cannot be given to players.');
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

  updateIntroductions(guildId: string): void {
    void this.ctx.track(this.introductions.update(guildId));
    // The directory says as well how people are added.
    this.ctx.changed(guildId);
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
      // A channel it had before that belongs to the server now, and must not be taken back.
      await this.players.restart(game, `recreate:${updateId}`, { search: false });
      const text = `**${mdName(name)}** is getting a new channel. Chosen by <@${byUserId}>.`;
      await this.cards.close(card, 'accepted', byUserId, text);
      return { result: 'started', name };
    }
    if (game.roleId && game.roleBy === 'bot') {
      await this.lifecycle.startDelete(game);
    } else {
      await games.remove(id, { neverSuggest: true });
      onMatchesChanged(guildId);
    }
    this.ctx.changed(guildId);
    const text = `**${mdName(name)}** is not tracked here any more. Chosen by <@${byUserId}>.\n-# /addgame brings it back.`;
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
      await this.forgetDirectory(guildId);
      const text = `**${DIRECTORY}** is being made again. Chosen by <@${byUserId}>.`;
      await this.cards.close(card, 'accepted', byUserId, text);
      return { result: 'started', name: DIRECTORY };
    }
    for (const row of await resources.list(guildId, 'directory_channel')) {
      await resources.update(guildId, 'directory_channel', row.ordinal, { managed: false });
    }
    const text = `There is no **${DIRECTORY}** from now on. People can still use /join and /leave. Chosen by <@${byUserId}>.`;
    await this.cards.close(card, 'dismissed', byUserId, text);
    return { result: 'stopped', name: DIRECTORY };
  }

  // -- Managing one game at a time ------------------------------------------------------------

  listGames(guildId: string) {
    return this.manager.listGames(guildId);
  }

  gameDetail(guildId: string, gameId: number) {
    return this.manager.gameDetail(guildId, gameId);
  }

  editGame(...input: Parameters<ManageService['editGame']>) {
    return this.manager.editGame(...input);
  }

  merge(guildId: string, fromId: number, intoId: number, old: 'archive' | 'delete') {
    return this.manager.merge(guildId, fromId, intoId, old);
  }

  archive(guildId: string, gameId: number) {
    return this.manager.archive(guildId, gameId);
  }

  restore(guildId: string, gameId: number) {
    return this.manager.restore(guildId, gameId);
  }

  ignore(guildId: string, gameId: number) {
    return this.manager.ignore(guildId, gameId);
  }

  deleteGame(guildId: string, gameId: number) {
    return this.manager.deleteGame(guildId, gameId);
  }

  undoManage(guildId: string, gameId: number) {
    return this.manager.undoManage(guildId, gameId);
  }

  suggestion(guildId: string, updateId: number) {
    return this.suggestions.read(guildId, updateId);
  }

  resolveSuggestion(...input: Parameters<ManageService['resolveSuggestion']>) {
    return this.suggestions.resolve(...input);
  }

  async undoSuggestion(guildId: string, updateId: number) {
    return { result: await this.suggestions.undo(guildId, updateId) };
  }

  reportBack(guildId: string, updateId: number, gameIds: number[] | 'all') {
    return this.quiet.back(guildId, updateId, gameIds);
  }

  keepArchives(guildId: string, updateId: number, gameIds: number[] | 'all') {
    return this.purge.keep(guildId, updateId, gameIds);
  }

  // -- The order of channels --------------------------------------------------------------------

  answerMoved(...input: Parameters<MovedCard['answer']>) {
    return this.moved.answer(...input);
  }

  orderInfo(guildId: string) {
    return this.order.info(guildId);
  }

  changeOrder(...input: Parameters<OrderDesk['change']>) {
    return this.order.change(...input);
  }

  previewOrder(...input: Parameters<OrderDesk['preview']>) {
    return this.order.preview(...input);
  }

  beginSorting(guildId: string, by: Exclude<ChannelOrder, 'hand'>, choice: OrderChoice, u: string) {
    return this.order.begin(guildId, by, choice, u);
  }

  declineSorting(guildId: string, updateId: number, byUserId: string) {
    return this.order.decline(guildId, updateId, byUserId);
  }

  freePlaces(guildId: string, channelIds: readonly string[] | 'all') {
    return this.order.free(guildId, channelIds);
  }

  async placeKept(guildId: string, gameId: number, kept: boolean): Promise<boolean> {
    const game = await this.ctx.deps.games.get(guildId, gameId);
    if (!game?.channelId) return false;
    if (kept) await this.order.keep(guildId, [game.channelId]);
    else await this.order.free(guildId, [game.channelId]);
    return true;
  }

  /** Channels named after some of these games, the most recently used first. */
  existingChannels(guildId: string, games: ReadonlyMap<number, string>) {
    return this.existing.list(guildId, games);
  }

  answerExisting(guildId: string, updateId: number, choice: ExistingChoice, byUserId: string) {
    return this.existing.answer(guildId, updateId, choice, byUserId);
  }

  unpostedExisting(guildId: string) {
    return this.existing.unposted(guildId);
  }

  reopen(guildId: string, gameId: number) {
    return this.existing.reopen(guildId, gameId);
  }

  categoryForNewGames(guildId: string) {
    return this.newGames.current(guildId);
  }

  chooseCategory(...input: Parameters<NewGames['choose']>) {
    return this.newGames.choose(...input);
  }

  fullCategorySeen(guildId: string, updateId: number, byUserId: string) {
    return this.newGames.seen(guildId, updateId, byUserId);
  }

  /** Whether an admin chose to do without the channel people pick their games in. */
  async isDirectoryOff(guildId: string): Promise<boolean> {
    const [row] = await this.ctx.deps.resources.list(guildId, 'directory_channel');
    return row?.managed === false;
  }

  /** Makes the directory again after that. */
  async bringBackDirectory(guildId: string): Promise<void> {
    if (await this.isDirectoryOff(guildId)) await this.forgetDirectory(guildId);
  }

  private async forgetDirectory(guildId: string): Promise<void> {
    const { resources } = this.ctx.deps;
    for (const kind of ['directory_message', 'directory_channel'] as const) {
      for (const row of await resources.list(guildId, kind)) {
        await resources.remove(guildId, kind, row.ordinal);
      }
    }
    this.ctx.changed(guildId);
  }

  /** Tells whoever started it in this process. After a restart nobody is waiting. */
  private finished(op: OperationRow, ok: boolean): void {
    const gameId = op.guildGameId;
    if ((op.kind !== 'create' && op.kind !== 'restore') || gameId === null) return;
    for (const run of op.kind === 'create' ? this.runs : []) {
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
    const { memberships } = this.ctx.deps;
    void this.ctx
      .track(this.game(op.guildId, gameId))
      .then(async (game) => {
        const channelId = game?.channelId;
        for (const { onDone, userId } of waiting) {
          if (!ok || !game || !channelId) {
            onDone({ ok: false });
            continue;
          }
          const { id, name, members } = game;
          const mine = userId && (await memberships.get(op.guildId, userId, id));
          const isIn = mine ? mine.state === 'joined' : false;
          onDone({ ok: true, game: { id, name, channelId }, members, isIn });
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
      unpostedRequests: await this.suggestions.unposted(guildId),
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
      open: (await this.existing.openChannels(guildId)).map(({ catalogueId, ...c }) => ({
        id: catalogueId,
        ...c,
      })),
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

import {
  channelSlug,
  decideHome,
  DISCORD_LIMITS,
  OVERWRITE_MEMBER,
  planCreateAccess,
  planOverwrites,
  snowflakeTime,
  type CategoryStep,
  type GuildGameRow,
  type OperationRow,
  type Overwrite,
} from '@game-channels/core';
import { z } from 'zod';
import { mdName } from '../../ui/text.js';
import { noteCopy, noteView } from '../../ui/views/updates.js';
import { placeOf, type AccessWriter } from './access.js';
import { subjects, type Cards } from './cards.js';
import type { GamesContext } from './context.js';
import { DiscordRefusedError, findLost, type Failure } from './discordActions.js';
import type { OperationRunner, StepResult } from './engine.js';
import { introductionOf } from './introductions.js';
import type { PermissionCheck } from './permissions.js';
import type { PlacedPlan, Placement } from './placement.js';
import type { Players } from './players.js';
import { deleteRole, roleProgressSchema, type RoleBudget, type RoleWork } from './roles.js';
import type { Suggestions } from './suggestions.js';
import type { Threads } from './threads.js';
import type { Welcome } from './welcome.js';
import { peopleWhoWrote, WRITER_PAGES } from './writers.js';

export const planSchema = z.object({
  ordinal: z.number(),
  steps: z.array(z.custom<CategoryStep>((v) => typeof v === 'object' && v !== null)),
});

const payloadSchema = z.object({
  /** Nobody asked for it, so it counts towards the day's limit. */
  auto: z.boolean().optional(),
  /** Saved before the first step runs, so a resumed operation does the same. */
  plan: planSchema.optional(),
  /** Steps of the plan that are done. */
  at: z.number().default(0),
  /** The current step may have reached Discord already. Look before doing it again. */
  tried: z.boolean().default(false),
  /** An earlier operation may have left a channel behind. */
  search: z.boolean().default(false),
  replans: z.number().default(0),
  /** `/addgame` with a channel or role that exists. */
  adoptChannelId: z.string().optional(),
  adoptRoleId: z.string().optional(),
  /** Lets the bot sort it. Otherwise it keeps its place. */
  sortToo: z.boolean().optional(),
  /** How far it has read who wrote there. */
  read: z.object({ before: z.string(), pages: z.number() }).optional(),
  /** No more people fit. Whoever still waits is tried again later. */
  full: z.boolean().optional(),
  /** Moving to a role, while the channel is still being made. */
  role: roleProgressSchema.optional(),
});
type Payload = z.output<typeof payloadSchema>;

const GATE_MS = 15_000;
export const MAX_REPLANS = 5;
/** Discord's limit for the name of a thread. */
const THREAD_NAME = 100;

const next = (step: string, payload: Payload): StepResult => ({ kind: 'next', step, payload });

export interface CreateDeps {
  ctx: GamesContext;
  cards: Cards;
  permissions: PermissionCheck;
  placement: Placement;
  access: AccessWriter;
  roles: RoleWork;
  budget: RoleBudget;
  threads: Threads;
  players: Players;
  welcome: Welcome;
  suggestions: Suggestions;
  /** The channel turned out to be deleted. */
  onGone: (game: GuildGameRow) => Promise<void>;
}

/**
 * Makes a game's channel: `prepare`, `category` (once per step of the plan), `channel`,
 * `holders` or `promote` for a game with a role, `members`, `activate`, `intro`, `ready` for
 * those who asked for it, `sort`. In a server without room, `thread` takes the place of `category` and `channel`.
 *
 * The create request already carries the full permissions, so the channel is private from
 * the start. Everything that creates something saves `tried` first and, when it finds that
 * set, looks for what an earlier try left behind.
 *
 * `thread_to_channel` is the same for a game that lives in a thread. It stays usable all the
 * while, and `link` closes the thread at the end.
 */
export class CreateChannel implements OperationRunner {
  constructor(private readonly d: CreateDeps) {}

  async run(op: OperationRow): Promise<StepResult> {
    const { games, discord } = this.d.ctx.deps;
    const game = op.guildGameId === null ? undefined : await games.get(op.guildId, op.guildGameId);
    if (!game) return { kind: 'cancelled', reason: 'the game is gone' };
    const payload = payloadSchema.parse(op.payload);
    if (op.step === 'intro') return this.intro(op, game, payload);
    if (op.step === 'ready') {
      if (game.state === 'active') await this.d.suggestions.ready(game, false);
      return next('sort', payload);
    }
    if (op.step === 'sort') return this.sort(op, game, payload);
    const moving = op.kind === 'thread_to_channel';
    // Stopped between saving `active` and saving the next step.
    if (!moving && op.step === 'activate' && game.state === 'active') {
      return this.announce(game, payload);
    }
    if (game.state !== (moving ? 'active' : 'creating')) {
      return { kind: 'cancelled', reason: `it is ${game.state}` };
    }
    const hold = await this.d.permissions.hold(op.guildId);
    if (hold) return hold;
    if (!discord.cachedChannels(op.guildId)) {
      return { kind: 'wait', reason: 'server unavailable', ms: GATE_MS };
    }
    switch (op.step) {
      case 'prepare':
        return moving ? this.prepareMove(game, payload) : this.prepare(game, payload);
      case 'writers':
        return this.writers(game, payload);
      case 'adopt':
        return this.adopt(game, payload);
      case 'category':
        return this.category(op, game, payload);
      case 'thread':
        return this.thread(op, game, payload);
      case 'channel':
        return this.channel(op, game, payload);
      case 'holders':
        return this.holders(game, payload);
      case 'promote':
        return this.promote(op, game, payload);
      case 'members':
        return this.members(game, payload);
      case 'activate':
        return this.activate(op, game, payload);
      case 'link':
        return this.link(op, game, payload);
      default:
        return { kind: 'failed', reason: `unknown step ${op.step}` };
    }
  }

  async onFailed(op: OperationRow, reason: string): Promise<void> {
    const { games } = this.d.ctx.deps;
    const game = op.guildGameId === null ? undefined : await games.get(op.guildId, op.guildGameId);
    // Past `creating` the channel works, and only the introduction or the order is missing.
    if (game?.state !== 'creating') return;
    if (reason !== NO_SPACE) {
      const text =
        reason === ON_HOLD
          ? `The category for **${mdName(game.name)}** is full, and there cannot be another one at the moment. The game's channel has to wait until there can.`
          : `The channel for **${mdName(game.name)}** could not be made. ${
              reason.includes('forbidden')
                ? "Discord did not allow it. Check that the bot's role can manage channels and permissions, also in the category for games."
                : 'Discord refused it.'
            }`;
      await this.d.cards.problem({
        guildId: op.guildId,
        subject: subjects.game(game.id),
        text: `${text}\n-# This is tried again once a day.`,
      });
    }
    await games.update(game.id, { state: 'blocked' });
    this.d.ctx.changed(op.guildId);
  }

  private async prepare(game: GuildGameRow, payload: Payload): Promise<StepResult> {
    const { ctx, placement, cards, threads } = this.d;
    const { guildId } = game;
    const { adoptRoleId } = payload;
    if (adoptRoleId && game.roleId !== adoptRoleId) {
      // The one from before its channel was deleted, which nobody would know of any more.
      await deleteRole(ctx, game);
      const change = { roleId: adoptRoleId, roleBy: 'person', accessMode: 'role' } as const;
      await ctx.deps.games.update(game.id, change);
      Object.assign(game, change);
    }
    // Whoever has the role comes before those who wrote there, who may be the same people.
    if (payload.adoptChannelId) return next(adoptRoleId ? 'holders' : 'writers', payload);
    if (game.source === 'auto' && !(await ctx.settings(guildId)).enabled) {
      await ctx.deps.games.remove(game.id);
      ctx.deps.onMatchesChanged(guildId);
      return { kind: 'cancelled', reason: 'the server was paused' };
    }
    const gate = await ctx.deps.gate.allowCreate(guildId);
    if (!gate.allowed) {
      return { kind: 'wait', reason: gate.reason ?? 'not now', ms: GATE_MS, aside: true };
    }

    const layout = await placement.read(guildId);
    const plan = await placement.plan(layout);
    const { limits } = await ctx.policy();
    const channels = layout.channels.length;
    const home = decideHome({
      channels,
      needed: 1 + plan.newCategories,
      canUseThreads: threads.allowed(guildId),
      hasDirectory: (await threads.home(guildId)) !== undefined,
      limits,
    });
    if (home.home === 'thread') return next('thread', { ...payload, tried: false });
    if (home.home === 'blocked') {
      const why =
        home.reason === 'no_directory'
          ? 'New games would open as threads under **#pick-your-games**, but that channel is gone.'
          : 'New games would open as private threads, but the bot needs **Create Private Threads** and **Manage Threads** for that.';
      await cards.problem({
        guildId,
        subject: subjects.space,
        text: `This server uses ${channels} of the ${DISCORD_LIMITS.channels} channels Discord allows, and the last ${DISCORD_LIMITS.channels - limits.threadsFrom} are left to you. ${why}\n-# This is tried again once a day.`,
      });
      return { kind: 'failed', reason: NO_SPACE };
    }
    if (plan.onHold) return { kind: 'failed', reason: ON_HOLD };
    return this.planned(payload, plan);
  }

  /** A thread game gets a channel only while there is room for one. */
  private async prepareMove(game: GuildGameRow, payload: Payload): Promise<StepResult> {
    const { ctx, placement } = this.d;
    if (game.channelId) return next('members', payload);
    if (!game.threadId) return { kind: 'cancelled', reason: 'it has no thread' };
    const layout = await placement.read(game.guildId);
    const plan = await placement.plan(layout);
    const { limits } = await ctx.policy();
    if (layout.channels.length + 1 + plan.newCategories > limits.threadsFrom || plan.onHold) {
      return { kind: 'cancelled', reason: 'no room for a channel' };
    }
    return this.planned(payload, plan);
  }

  private planned(payload: Payload, { ordinal, steps }: PlacedPlan): StepResult {
    return next(steps.length > 0 ? 'category' : 'channel', {
      ...payload,
      plan: { ordinal, steps },
      at: 0,
      tried: false,
    });
  }

  private async category(
    op: OperationRow,
    game: GuildGameRow,
    payload: Payload,
  ): Promise<StepResult> {
    const { ctx, placement } = this.d;
    const step = payload.plan?.steps[payload.at];
    if (!step) return next('channel', { ...payload, tried: false });
    if (!payload.tried) await ctx.deps.operations.savePayload(op.id, { ...payload, tried: true });
    const result = await placement.run(game.guildId, step, op.createdAt, payload.tried);
    if (!result.ok) return this.refused(payload, result.failure);
    return next('category', { ...payload, at: payload.at + 1, tried: false });
  }

  /** Who played it lately and may be added. Recorded before Discord hears of it. */
  private async eligible(game: GuildGameRow): Promise<string[]> {
    const { ctx, players } = this.d;
    const { guildId } = game;
    const seen = await ctx.deps.memberships.playersToAdd(guildId, ctx.now(), game.id);
    return players.allowed(
      guildId,
      seen.map((p) => p.userId),
    );
  }

  /** Opens a private thread under the directory, for a server that is nearly full. */
  private async thread(
    op: OperationRow,
    game: GuildGameRow,
    payload: Payload,
  ): Promise<StepResult> {
    const { ctx, threads, welcome, cards } = this.d;
    const { discord, games, memberships, operations, requests } = ctx.deps;
    const { guildId } = game;
    if (game.threadId && !game.channelId) return next('members', payload);
    const home = await threads.home(guildId);
    if (!home) return next('prepare', payload);
    const opened = await threads.open(guildId, home);
    if (!opened.ok) return this.refused(payload, opened.failure);

    await requests.addAsked(guildId, game.id);
    const added = await memberships.addNew(guildId, game.id, await this.eligible(game), 'auto');
    welcome.add(game, added);
    const name = game.name.slice(0, THREAD_NAME);
    let id: string | undefined;
    if (payload.tried || payload.search) {
      const active = await discord.activeThreads(guildId);
      if (!active.ok) return this.refused(payload, active.failure);
      const taken = new Set((await games.list(guildId)).flatMap((g) => g.threadId ?? []));
      id = active.value.find(
        (t) =>
          t.name === name &&
          t.parentId === home &&
          t.ownerId === discord.botId &&
          t.isPrivate &&
          !taken.has(t.id) &&
          snowflakeTime(t.id).getTime() >= game.createdAt.getTime() - 60_000,
      )?.id;
    }
    if (!id) {
      if (!payload.tried) await operations.savePayload(op.id, { ...payload, tried: true });
      const made = await discord.createThread(guildId, home, name, `For people who play it`);
      if (!made.ok && made.failure.kind === 'limit') {
        await cards.problem({
          guildId,
          subject: subjects.space,
          text: `This server has no room for more channels or threads. New games have to wait until some are deleted.\n-# This is tried again once a day.`,
        });
        return { kind: 'failed', reason: NO_SPACE };
      }
      if (!made.ok) return this.refused(payload, made.failure);
      id = made.value.id;
    }
    await games.update(game.id, {
      threadId: id,
      channelId: null,
      channelName: null,
      parentId: null,
      accessMode: 'thread',
      placedBy: 'bot',
    });
    return next('members', { ...payload, tried: false });
  }

  private async channel(
    op: OperationRow,
    game: GuildGameRow,
    payload: Payload,
  ): Promise<StepResult> {
    const { ctx, placement, budget, welcome } = this.d;
    const { discord, games, memberships, operations, logger } = ctx.deps;
    const { guildId } = game;
    if (game.channelId) return next(this.after(game), payload);
    const cached = discord.cachedChannels(guildId) ?? [];
    const parentId = payload.plan && (await placement.categoryId(guildId, payload.plan.ordinal));
    if (!parentId || !cached.some((c) => c.id === parentId)) return this.replan(payload);

    // From the thread they are in, everyone needs a way into the channel.
    if (game.accessMode === 'thread') await memberships.reopen(game.id);
    // Who gets in, saved before Discord hears of it.
    await ctx.deps.requests.addAsked(guildId, game.id);
    const { limits } = await ctx.policy();
    const allowed = await this.eligible(game);
    const waiting = async (): Promise<string[]> =>
      (await memberships.ofGame(game.id))
        .filter((m) => m.state === 'joining' || m.state === 'joined')
        .map((m) => m.userId);
    // A game that had a role, or was given one, keeps it.
    const hasRole =
      game.roleId !== null && (discord.cachedRoleIds(guildId)?.has(game.roleId) ?? false);
    const start = planCreateAccess(
      [...(await waiting()), ...allowed],
      hasRole ? 0 : await budget.slots(guildId),
      limits,
    );
    const mode = hasRole
      ? game.accessMode === 'role'
        ? 'role'
        : 'promoting'
      : start.mode === 'promoting'
        ? 'promoting'
        : 'direct';
    const direct = mode === 'direct';
    const fits = new Set(start.members);
    const added = await memberships.addNew(
      guildId,
      game.id,
      allowed.filter((id) => !direct || fits.has(id)),
      'auto',
    );
    welcome.add(game, added);
    const plan = planOverwrites({
      guildId,
      botId: discord.botId,
      botPermissions: discord.botPermissions(guildId) ?? 0n,
      current: [],
      change: direct ? { show: await waiting() } : { showRole: hasRole ? game.roleId : null },
    });
    const first = plan.ok ? plan.writes[0] : undefined;
    if (first?.kind !== 'replace_all') throw new Error('No permissions to create a channel with');

    const name = channelSlug(game.name, game.id);
    let channel;
    if (payload.tried || payload.search) {
      const list = await discord.listChannels(guildId);
      if (!list.ok) return this.refused(payload, list.failure);
      channel = findLost(list.value, {
        name,
        createdAfter: op.kind === 'create' ? game.createdAt : op.createdAt,
        overwrites: first.overwrites.filter((o) => o.id === discord.botId || o.id === guildId),
        taken: new Set((await games.list(guildId)).flatMap((g) => g.channelId ?? [])),
      });
      if (channel)
        logger.info({ guildId, gameId: game.id }, 'found the channel an earlier try made');
    }
    if (!channel) {
      if (!payload.tried) await operations.savePayload(op.id, { ...payload, tried: true });
      const made = await discord.createChannel(
        guildId,
        { kind: 'text', name, parentId, overwrites: first.overwrites },
        `For people who play ${game.name}`.slice(0, 200),
      );
      if (!made.ok) return this.refused(payload, made.failure);
      channel = made.value;
      if (channel.name !== name) {
        logger.info({ guildId, gameId: game.id }, 'Discord changed a channel name');
      }
    }
    await games.update(game.id, {
      channelId: channel.id,
      channelName: channel.name,
      parentId: channel.parentId,
      hiddenFrom: null,
      accessMode: mode,
      ...(hasRole ? {} : { roleId: null, roleBy: 'bot' as const }),
      placedBy: 'bot',
    });
    // Discord leaves out people who aren't in the server without saying so.
    const kept = new Set(channel.overwrites.map((o) => o.id));
    if (!payload.tried) {
      await memberships.forget(
        game.id,
        first.overwrites
          .filter((o: Overwrite) => o.type === OVERWRITE_MEMBER && !kept.has(o.id))
          .map((o) => o.id),
      );
    }
    await this.d.access.settleSeen(game, channel.overwrites);
    return next(this.after({ ...game, accessMode: mode }), { ...payload, tried: false });
  }

  /** What comes after the channel, depending on how people get in. */
  private after(game: GuildGameRow): string {
    if (game.accessMode === 'promoting') return 'promote';
    return game.accessMode === 'role' && game.roleBy === 'person' ? 'holders' : 'members';
  }

  /** Whoever has a role that an admin chose is in the game, one page per turn. */
  private async holders(game: GuildGameRow, payload: Payload): Promise<StepResult> {
    const progress = payload.role ?? roleProgressSchema.parse({});
    const then = payload.adoptChannelId && !game.channelId ? 'writers' : 'members';
    if (!game.roleId) return next(then, payload);
    const upTo = await this.d.roles.recordHolders(game, game.roleId, progress.holdersUpTo);
    if (upTo === 'end') return next(then, { ...payload, role: undefined });
    return next('holders', { ...payload, role: { ...progress, holdersUpTo: upTo } });
  }

  private async promote(
    op: OperationRow,
    game: GuildGameRow,
    payload: Payload,
  ): Promise<StepResult> {
    const { ctx, roles } = this.d;
    const progress = payload.role ?? roleProgressSchema.parse({});
    const turn = await roles.promote(game, progress, (role) =>
      ctx.deps.operations.savePayload(op.id, { ...payload, role }),
    );
    switch (turn.kind) {
      case 'more':
        return next('promote', { ...payload, role: turn.progress });
      case 'gone':
        await roles.finishMaking(game, progress);
        await this.d.onGone((await ctx.deps.games.get(game.guildId, game.id)) ?? game);
        return { kind: 'cancelled', reason: 'the channel was deleted' };
      case 'refused':
        await ctx.deps.games.update(game.id, { accessMode: 'direct', roleId: null, roleBy: 'bot' });
        await ctx.deps.memberships.reopen(game.id);
        await roles.explain(game, 'above');
        return next('members', { ...payload, role: undefined });
      default:
        // One that an admin chose, for a game that was in a thread, has holders of its own.
        return next(game.roleBy === 'person' ? 'holders' : 'members', {
          ...payload,
          role: undefined,
        });
    }
  }

  /**
   * Records who is in a channel that a person made, before it becomes private: people with an
   * entry of their own, and then those who wrote there lately, one page of messages a turn.
   */
  private async writers(game: GuildGameRow, payload: Payload): Promise<StepResult> {
    const { ctx, access } = this.d;
    const { discord, memberships } = ctx.deps;
    const { guildId } = game;
    const channelId = payload.adoptChannelId!;
    const channel = discord.cachedChannel(guildId, channelId);
    const pages = payload.read?.pages ?? 0;
    const { userIds, before } = await peopleWhoWrote(
      ctx,
      guildId,
      channelId,
      payload.read?.before ?? null,
    );
    if (pages === 0) {
      // First, so that it stays known who had one.
      const own = [...access.ownEntries(channel?.overwrites ?? [])];
      const people = ctx.members(guildId, own);
      const found = own.filter((id) => people.get(id)?.bot === false);
      await memberships.addFound(guildId, game.id, found);
    }
    await memberships.addNew(guildId, game.id, userIds, 'self');
    if (before && pages + 1 < WRITER_PAGES) {
      return next('writers', { ...payload, read: { before, pages: pages + 1 } });
    }
    return next('adopt', { ...payload, read: undefined });
  }

  /**
   * Uses a channel that a person made. It becomes private: people who see it through an entry
   * of their own are in the game from now on, and other bots and all roles lose View. The rest
   * of what their entries say stays.
   */
  private async adopt(game: GuildGameRow, payload: Payload): Promise<StepResult> {
    const { ctx, access } = this.d;
    const { discord, games, memberships } = ctx.deps;
    const { guildId } = game;
    const found = await discord.getChannel(guildId, payload.adoptChannelId!);
    if (!found.ok || found.value.hidden) {
      return { kind: 'failed', reason: found.ok ? 'forbidden' : found.failure.kind };
    }
    const channel = found.value;
    const onIt = [...access.ownEntries(channel.overwrites)];
    const people = ctx.members(guildId, onIt);
    const eligible = await this.eligible(game);
    const place = {
      channelId: channel.id,
      channelName: channel.name,
      parentId: channel.parentId,
      accessMode: game.roleId ? 'role' : 'direct',
      placedBy: 'person',
    } as const;
    const adopted = { ...game, ...place };
    const hideRoles = access.otherRoles(adopted, channel.overwrites);
    const bots = onIt.filter((id) => people.get(id)?.bot);
    // An earlier try may have hidden some already.
    const before = game.channelId === channel.id ? game.hiddenFrom : null;
    const all = channel.overwrites.find((o) => o.id === guildId);
    const everyone = all ? { allow: String(all.allow), deny: String(all.deny) } : null;
    const hiddenFrom = before ?? { roles: hideRoles, bots, everyone };
    await games.update(game.id, { ...place, hiddenFrom });
    await memberships.addNew(
      guildId,
      game.id,
      onIt.filter((id) => people.get(id)?.bot === false),
      'found',
    );
    await ctx.deps.requests.addAsked(guildId, game.id);
    await memberships.addNew(guildId, game.id, eligible, 'auto');
    const inIt = new Set(
      (await memberships.ofGame(game.id)).filter((r) => r.state !== 'left').map((r) => r.userId),
    );
    const hide = onIt.filter((id) => !inIt.has(id));
    const result = await access.repair(adopted, { hide, hideRoles });
    if (!result.ok) return { kind: 'failed', reason: result.failure.kind };
    // Whatever is left to hide, before anything else.
    if (result.more) return next('adopt', payload);
    return next(this.after(adopted), payload);
  }

  /** Whoever didn't fit in the create request, and whoever came or went since. */
  private async members(game: GuildGameRow, payload: Payload): Promise<StepResult> {
    const { access, cards } = this.d;
    const result = await access.sync(game);
    if (result.ok) return next(result.more ? 'members' : 'activate', payload);
    if (result.failure.kind === 'missing') {
      await this.d.onGone(game);
      return { kind: 'cancelled', reason: 'the channel was deleted' };
    }
    if (result.failure.kind === 'limit') {
      // Nobody else fits, and whoever is in it can use it.
      await cards.full(game);
      return next('activate', { ...payload, full: true });
    }
    return this.refused(payload, result.failure);
  }

  private async activate(
    op: OperationRow,
    game: GuildGameRow,
    payload: Payload,
  ): Promise<StepResult> {
    const { ctx } = this.d;
    // Also for a channel that was there already, and for who asked in the meantime.
    if (op.kind === 'create') await ctx.deps.requests.addAsked(game.guildId, game.id);
    const rows = await ctx.deps.memberships.ofGame(game.id);
    const waits = (r: { state: string }) => r.state === 'joining' || r.state === 'leaving';
    if (!payload.full && rows.some(waits)) return next('members', payload);
    if (op.kind === 'thread_to_channel') return next('link', { ...payload, tried: false });
    await ctx.deps.games.update(game.id, { state: 'active' });
    return this.announce(game, payload);
  }

  private async announce(game: GuildGameRow, payload: Payload): Promise<StepResult> {
    const { ctx, cards } = this.d;
    await cards.solved(game.guildId, subjects.game(game.id));
    await cards.solved(game.guildId, subjects.space);
    ctx.changed(game.guildId);
    await this.d.budget.afterJoin(game);
    return next('intro', { ...payload, tried: false });
  }

  /** Points from the old thread to the new channel, and closes the thread. */
  private async link(op: OperationRow, game: GuildGameRow, payload: Payload): Promise<StepResult> {
    const { ctx, threads } = this.d;
    const { discord, operations, logger } = ctx.deps;
    const { guildId, channelId, threadId } = game;
    if (!channelId || !threadId) return next('intro', { ...payload, tried: false });
    const mark = `<#${channelId}>`;
    let posted = false;
    if (payload.tried) {
      const found = await discord.findMessage(guildId, threadId, mark);
      posted = found.ok ? found.value !== null : found.failure.kind === 'missing';
    } else {
      await operations.savePayload(op.id, { ...payload, tried: true });
    }
    if (!posted) {
      const text = `There is room for a channel now. Go on in ${mark}.\n-# This thread stays readable.`;
      const sent = await discord.sendMessage(guildId, threadId, noteView({ text }));
      if (!sent.ok) logger.warn({ guildId, failure: sent.failure }, 'could not link to a channel');
    }
    const closed = await threads.close(guildId, threadId, 'The game has a channel now');
    if (!closed.ok) logger.warn({ guildId, failure: closed.failure }, 'could not close a thread');
    ctx.changed(guildId);
    return next('intro', { ...payload, tried: false });
  }

  private async intro(op: OperationRow, game: GuildGameRow, payload: Payload): Promise<StepResult> {
    const { discord, games, memberships, operations, logger } = this.d.ctx.deps;
    const { guildId } = game;
    const place = placeOf(game);
    if (!place) return { kind: 'done' };
    const after = op.kind === 'create' ? 'ready' : 'sort';
    // A channel that was kept may have one, such as when a game is tracked again.
    if (payload.tried || game.introMessageId) {
      const found = await discord.findIntroduction(guildId, place, game.id);
      if (found.ok && found.value) {
        // The settings may have changed since, so the next pass compares it.
        const introMessageId = found.value.messageId;
        await games.update(game.id, { introMessageId, introHash: null });
      }
      if (!found.ok || found.value) return next(after, payload);
    } else {
      await operations.savePayload(op.id, { ...payload, tried: true });
    }
    const { view, hash } = introductionOf(
      game,
      await this.d.ctx.settings(guildId),
      (await memberships.counts(guildId)).get(game.id) ?? 0,
      await this.d.ctx.policy(),
    );
    const sent = await discord.sendMessage(guildId, place, view);
    if (sent.ok) {
      await games.update(game.id, { introMessageId: sent.value.messageId, introHash: hash });
    } else {
      logger.warn({ guildId, gameId: game.id, failure: sent.failure }, 'no introduction posted');
    }
    return next(after, payload);
  }

  private async sort(op: OperationRow, game: GuildGameRow, payload: Payload): Promise<StepResult> {
    const { ctx, placement, cards, threads } = this.d;
    const { guildId, channelId, threadId } = game;
    if (game.accessMode === 'thread' && threadId) {
      const home = await threads.home(guildId);
      const members = (await ctx.deps.memberships.counts(guildId)).get(game.id) ?? 0;
      const channels = ctx.deps.discord.cachedChannels(guildId)?.length ?? 0;
      if (home) {
        const text = noteCopy.openedThread(threadId, members, home, channels);
        await cards.note(guildId, noteView({ text, manageGameId: game.id, seeSpace: true }));
      }
      return { kind: 'done' };
    }
    if (payload.adoptChannelId && channelId) {
      // Someone chose its place.
      if (payload.sortToo) await placement.place(guildId, channelId);
      else await placement.keep(guildId, channelId);
      return { kind: 'done' };
    }
    if (!payload.plan || game.placedBy === 'person') return { kind: 'done' };
    if (!channelId) return { kind: 'done' };
    const { ordinal, steps } = payload.plan;
    const result = await placement.place(guildId, channelId);
    if (!result.ok) {
      ctx.deps.logger.warn(
        { guildId, failure: result.failure },
        'could not put a channel in its place',
      );
    }
    if (op.kind === 'thread_to_channel') {
      const members = (await ctx.deps.memberships.counts(guildId)).get(game.id) ?? 0;
      const text = noteCopy.movedToChannel(channelId, members);
      await cards.note(guildId, noteView({ text, manageGameId: game.id }));
    } else if (steps.some((s) => s.kind === 'sort')) {
      const week = (await ctx.deps.games.weeklyPlayers(guildId, ctx.now())).get(game.id) ?? 0;
      const name = await placement.nameOf(guildId, ordinal);
      await cards.note(guildId, noteView({ text: noteCopy.newCategory(channelId, week, name) }));
    }
    return { kind: 'done' };
  }

  private refused(payload: Payload, failure: Failure): StepResult {
    // Someone else's channel took the last place in the category, or it was deleted.
    if (failure.kind === 'limit' && failure.limit === 'category') return this.replan(payload);
    throw new DiscordRefusedError(failure);
  }

  private replan(payload: Payload): StepResult {
    const { plan: _, ...rest } = payload;
    if (payload.replans >= MAX_REPLANS) return { kind: 'failed', reason: 'no category to use' };
    return next('prepare', {
      ...rest,
      search: payload.search || payload.tried,
      replans: payload.replans + 1,
    });
  }
}

const NO_SPACE = 'no space';
const ON_HOLD = 'on hold';

const regatherSchema = z.object({
  /** Which categories. */
  area: z.enum(['games_category', 'archive_category']).default('games_category'),
  steps: planSchema.shape.steps.default([]),
  at: z.number().default(0),
  tried: z.boolean().default(false),
  /** Placed once already in this operation. */
  placed: z.array(z.number()).default([]),
});

/**
 * Puts channels back in a category, one after the other, after a person deleted theirs. Then
 * deletes empty categories.
 */
export class RegatherChannels implements OperationRunner {
  constructor(
    private readonly d: Pick<CreateDeps, 'ctx' | 'permissions' | 'placement'> & {
      archives: Placement;
    },
  ) {}

  async run(op: OperationRow): Promise<StepResult> {
    const { ctx, permissions } = this.d;
    const { guildId } = op;
    const payload = regatherSchema.parse(op.payload);
    const placement = payload.area === 'games_category' ? this.d.placement : this.d.archives;
    const hold = await permissions.hold(guildId);
    if (hold) return hold;

    const step = payload.steps[payload.at];
    if (step) {
      if (!payload.tried) await ctx.deps.operations.savePayload(op.id, { ...payload, tried: true });
      const result = await placement.run(guildId, step, op.createdAt, payload.tried);
      if (!result.ok) throw new DiscordRefusedError(result.failure);
      return {
        kind: 'next',
        step: op.step,
        payload: { ...payload, at: payload.at + 1, tried: false },
      };
    }

    const layout = await placement.read(guildId);
    const { hold: held } = await ctx.policy();
    const lost = layout.misplaced.find((id) => !payload.placed.includes(id));
    if (lost !== undefined) {
      const { ordinal, steps, onHold, noRoom } = await placement.plan(layout);
      const placed = [...payload.placed, lost];
      // It stays where it is, and the next daily pass looks again.
      if (onHold || noRoom) {
        return { kind: 'next', step: 'move', payload: { ...payload, steps: [], at: 0, placed } };
      }
      return {
        kind: 'next',
        step: 'move',
        payload: {
          area: payload.area,
          steps: [
            ...steps,
            { kind: 'move_channel', guildGameId: lost, toOrdinal: ordinal },
          ] satisfies CategoryStep[],
          at: 0,
          tried: false,
          placed,
        },
      };
    }
    const empty = held || op.step === 'clean' ? [] : placement.planEmpty(layout);
    if (empty.length === 0) return { kind: 'done' };
    return { kind: 'next', step: 'clean', payload: { ...payload, steps: empty, at: 0 } };
  }

  async onFailed(op: OperationRow, reason: string): Promise<void> {
    this.d.ctx.deps.logger.warn({ guildId: op.guildId, reason }, 'could not sort out categories');
  }
}

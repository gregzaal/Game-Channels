import {
  bareName,
  OVERWRITE_ROLE,
  PERMISSIONS,
  planOpening,
  type GuildGameRow,
  type OperationRow,
  type UpdateRow,
} from '@game-channels/core';
import { z } from 'zod';
import type { MessageView } from '../../ui/components.js';
import { ids } from '../../ui/ids.js';
import { mdName } from '../../ui/text.js';
import { existingCopy, existingView, usingView } from '../../ui/views/existing.js';
import { noteView } from '../../ui/views/updates.js';
import type { Cards } from './cards.js';
import type { GamesContext } from './context.js';
import { DiscordRefusedError, markOf, type ChannelInfo } from './discordActions.js';
import type { OperationEngine, OperationRunner, StepResult } from './engine.js';
import type { AddGameInput, AddGameResult, ChannelCheck, RoleCheck } from './service.js';
import type { Sorting } from './sorting.js';
import { peopleWhoWrote, WRITER_PAGES, type Written } from './writers.js';

/** A channel named after a game, that the bot has nothing to do with yet. */
export interface ExistingChannel {
  /** The game in the catalogue. */
  gameId: number;
  name: string;
  channelId: string;
  channelName: string;
  /** False for a forum or an announcement channel, which can't be a game's. */
  usable: boolean;
  /** The only role that opens it, if the game could have that role. */
  role: { id: string; name: string } | null;
}

export type ExistingChoice = 'use' | 'role' | 'open' | 'new';
export type ExistingAnswer =
  | { result: 'done'; view: MessageView }
  | { result: 'already' }
  | { result: 'refused'; reason: string };

const payloadSchema = z
  .object({
    name: z.string().default(''),
    channelId: z.string().default(''),
    /** How many keep access, as the card says. */
    people: z.number().nullable().default(null),
    /** What someone answered. */
    action: z.enum(['use', 'role', 'open', 'new']).optional(),
  })
  .passthrough();

const subjectOf = (catalogueId: number): string => `existing:${catalogueId}`;
const VIEW = PERMISSIONS.viewChannel;

const openingSchema = z.object({
  channelId: z.string(),
  name: z.string(),
  before: z.object({
    roles: z.array(z.string()),
    bots: z.array(z.string()),
    everyone: z.object({ allow: z.string(), deny: z.string() }).nullable(),
  }),
  /** People who had an entry of their own, and those the bot let in. */
  show: z.array(z.string()),
  hide: z.array(z.string()),
  /** The game's role, which the bot made, or gave to these people. */
  dropRole: z.string().nullable(),
  revoke: z.object({ roleId: z.string(), userIds: z.array(z.string()) }).nullable(),
});

export interface ExistingDeps {
  ctx: GamesContext;
  cards: Cards;
  engine: OperationEngine;
  sorting: Sorting;
  checkChannel: (guildId: string, channelId: string) => Promise<ChannelCheck>;
  checkRole: (guildId: string, roleId: string) => Promise<RoleCheck>;
  addGame: (input: AddGameInput) => Promise<AddGameResult>;
}

/**
 * Channels a server already has for a game. Before the bot makes one by itself, it looks for
 * them and asks. Matching is strict, because some games are called like ordinary words.
 */
export class Existing implements OperationRunner {
  constructor(private readonly d: ExistingDeps) {}

  /** The first channel named after each of these games, usable ones first. */
  async find(guildId: string, games: ReadonlyMap<number, string>): Promise<ExistingChannel[]> {
    const { ctx, checkChannel } = this.d;
    const { discord } = ctx.deps;
    const channels = discord.cachedChannels(guildId) ?? [];
    const special = discord.specialChannels(guildId);
    if (!special || games.size === 0) return [];
    const byName = new Map<string, number>();
    const others = await ctx.deps.games.namesOf([...games.keys()]);
    for (const [gameId, name] of [...games, ...others.map((o) => [o.gameId, o.name] as const)]) {
      const bare = bareName(name);
      if (bare.length > 1 && !byName.has(bare)) byName.set(bare, gameId);
    }
    const rows = await ctx.deps.games.list(guildId);
    const used = new Set(rows.flatMap((g) => g.channelId ?? []));
    const found = new Map<number, ExistingChannel>();
    const inOrder = [
      ...channels.filter((c) => c.kind === 'text'),
      ...channels.filter((c) => c.kind === 'other'),
    ];
    for (const channel of inOrder) {
      const gameId = channel.hidden ? undefined : byName.get(bareName(channel.name));
      if (gameId === undefined || found.has(gameId) || used.has(channel.id)) continue;
      const usable = channel.kind === 'text';
      const isFree = usable
        ? (await checkChannel(guildId, channel.id)).result === 'ok'
        : !Object.values(special).includes(channel.id);
      if (!isFree) continue;
      found.set(gameId, {
        gameId,
        name: games.get(gameId)!,
        channelId: channel.id,
        channelName: channel.name,
        usable,
        role: usable ? await this.roleOf(guildId, channel, channels) : null,
      });
    }
    return [...found.values()];
  }

  /** {@link find}, with the most recently used first. */
  async list(guildId: string, games: ReadonlyMap<number, string>): Promise<ExistingChannel[]> {
    const found = await this.find(guildId, games);
    if (found.length < 2) return found;
    const fresh = await this.d.ctx.deps.discord.listChannels(guildId);
    if (!fresh.ok) return found;
    const last = new Map(fresh.value.map((c) => [c.id, BigInt(c.lastMessageId ?? 0)]));
    const at = (c: ExistingChannel): bigint => last.get(c.channelId) ?? 0n;
    return found.sort((a, b) => (at(b) > at(a) ? 1 : at(b) < at(a) ? -1 : 0));
  }

  /** A role that opens this private channel and nothing else, so that players may have it. */
  private async roleOf(
    guildId: string,
    channel: ChannelInfo,
    all: readonly ChannelInfo[],
  ): Promise<{ id: string; name: string } | null> {
    const opens = (c: ChannelInfo): string[] =>
      c.overwrites
        .filter((o) => o.type === OVERWRITE_ROLE && o.id !== guildId && (o.allow & VIEW) !== 0n)
        .map((o) => o.id);
    const everyone = channel.overwrites.find((o) => o.id === guildId);
    if (((everyone?.deny ?? 0n) & VIEW) === 0n) return null;
    const roles = (this.d.ctx.deps.discord.cachedRoles(guildId) ?? []).filter((r) => !r.managed);
    const [role, more] = roles.filter((r) => opens(channel).includes(r.id));
    if (!role || more) return null;
    if (all.some((c) => c.id !== channel.id && opens(c).includes(role.id))) return null;
    const { result } = await this.d.checkRole(guildId, role.id);
    return result === 'ok' ? { id: role.id, name: role.name } : null;
  }

  // -- Asking ---------------------------------------------------------------------------------

  /**
   * Whether an admin has to say first what to do with a channel that is there already. Call it
   * before a channel is made that nobody asked for.
   */
  async asks(guildId: string, catalogueId: number, name: string): Promise<boolean> {
    const { ctx, cards } = this.d;
    const { updates } = ctx.deps;
    const subject = subjectOf(catalogueId);
    const last = await updates.latestAbout(guildId, 'existing_channel', subject);
    if (last && payloadSchema.parse(last.payload).action === 'new') return false;
    const [found] = await this.find(guildId, new Map([[catalogueId, name]]));
    if (last?.state === 'open') {
      if (found?.channelId === payloadSchema.parse(last.payload).channelId) return true;
      await cards.close(last, 'expired', null, existingCopy.gone(name));
    }
    if (!found) return false;
    const { update } = await updates.open({
      guildId,
      kind: 'existing_channel',
      subject,
      gameId: catalogueId,
      payload: { name, channelId: found.channelId },
    });
    void ctx.track(this.post(update));
    return true;
  }

  /** Counts who will keep access, in turns of their own, and posts the card. */
  private async post(card: UpdateRow): Promise<void> {
    const { ctx, cards } = this.d;
    const { guildId } = card;
    if (!(await ctx.settings(guildId)).updatesChannelId) return;
    try {
      const people = await this.whoStays(card);
      await ctx.run(guildId, 'ask about a channel', async () => {
        const now = await ctx.deps.updates.get(guildId, card.id);
        const view = now?.state === 'open' && !now.messageId && (await this.view(now, people));
        if (!view) return;
        const payload = { ...(now.payload as Record<string, unknown>), people };
        await ctx.deps.updates.savePayload(now.id, payload);
        await cards.postOnce({ ...now, payload }, view, markOf(ids.exist.open(card.id)));
      });
    } catch (err) {
      ctx.deps.logger.warn({ err, guildId }, 'could not ask about a channel yet');
    }
  }

  private async whoStays(card: UpdateRow): Promise<number> {
    const { ctx } = this.d;
    const { guildId } = card;
    const { channelId } = payloadSchema.parse(card.payload);
    const channel = ctx.deps.discord.cachedChannel(guildId, channelId);
    if (channel?.kind !== 'text') return 0;
    const own = channel.overwrites
      .filter((o) => o.type !== OVERWRITE_ROLE && (o.allow & VIEW) !== 0n)
      .map((o) => o.id);
    const inIt = new Set<string>();
    const members = await ctx.lookup(guildId, own);
    for (const id of own) if (members.get(id)?.bot === false) inIt.add(id);
    let before: string | null = null;
    for (let page = 0; page < WRITER_PAGES; page++) {
      const from = before;
      const read = (): Promise<Written> => peopleWhoWrote(ctx, guildId, channelId, from);
      const turn: Written | undefined = await ctx.run(guildId, 'read who wrote', read);
      for (const id of turn?.userIds ?? []) inIt.add(id);
      if (!turn?.before) break;
      before = turn.before;
    }
    return inIt.size;
  }

  /** Null when there is nothing to ask any more. */
  private async view(card: UpdateRow, people: number | null): Promise<MessageView | null> {
    const { name, channelId } = payloadSchema.parse(card.payload);
    const games = new Map([[card.gameId ?? 0, name]]);
    const found = (await this.find(card.guildId, games)).find((c) => c.channelId === channelId);
    return found ? existingView({ updateId: card.id, people, ...found }) : null;
  }

  /** Whether the game got a channel some other way since it was asked, such as /addgame. */
  private async isSettled(card: UpdateRow): Promise<boolean> {
    const game = await this.d.ctx.deps.games.matching(card.guildId, card.gameId!);
    return !!game && !['dormant', 'removed', 'blocked'].includes(game.state);
  }

  /** Once a day, finds questions whose message someone deleted, so that they are asked again. */
  async redraw(guildId: string): Promise<void> {
    const { updates, discord } = this.d.ctx.deps;
    for (const card of await updates.listOpen(guildId, 'existing_channel')) {
      if (!card.channelId || !card.messageId) continue;
      const { people } = payloadSchema.parse(card.payload);
      const view = await this.view(card, people);
      if (!view) continue;
      const shown = await discord.editMessage(guildId, card.channelId, card.messageId, view);
      if (!shown.ok && shown.failure.kind === 'missing') await updates.forgetMessage(card.id);
    }
  }

  /** Closes questions that are settled, and posts those that have no message, one in each turn. */
  async postMissing(guildId: string): Promise<void> {
    const { updates } = this.d.ctx.deps;
    const open: UpdateRow[] = [];
    for (const card of await updates.listOpen(guildId, 'existing_channel')) {
      if (!(await this.isSettled(card))) {
        open.push(card);
        continue;
      }
      const { name } = payloadSchema.parse(card.payload);
      await this.d.cards.close(card, 'expired', null, existingCopy.settled(name));
    }
    const next = open.find((c) => !c.messageId);
    if (next) void this.d.ctx.track(this.post(next));
  }

  /** The cards nobody can see, because no updates channel is set. */
  async unposted(guildId: string): Promise<MessageView[]> {
    const open = await this.d.ctx.deps.updates.listOpen(guildId, 'existing_channel');
    const views: MessageView[] = [];
    for (const card of open.filter((c) => !c.messageId)) {
      const view = await this.view(card, null);
      if (view) views.push(view);
    }
    return views;
  }

  async answer(
    guildId: string,
    updateId: number,
    choice: ExistingChoice,
    byUserId: string,
  ): Promise<ExistingAnswer> {
    const { ctx, cards, addGame } = this.d;
    const { updates } = ctx.deps;
    const card = await updates.get(guildId, updateId);
    if (card?.kind !== 'existing_channel' || card.state !== 'open' || card.gameId === null) {
      return { result: 'already' };
    }
    const { name, channelId } = payloadSchema.parse(card.payload);
    const { gameId } = card;
    if (await this.isSettled(card)) {
      await cards.close(card, 'expired', null, existingCopy.settled(name));
      return { result: 'already' };
    }
    const settle = async (state: 'accepted' | 'dismissed', view: MessageView) => {
      await updates.savePayload(updateId, { ...(card.payload as object), action: choice });
      await updates.resolve(updateId, state, byUserId);
      return { result: 'done', view } as const;
    };
    if (choice === 'open') {
      if (!(await this.leaveOpen(guildId, gameId, channelId))) return { result: 'already' };
      return settle('dismissed', noteView({ text: existingCopy.leftOpen(channelId, name) }));
    }
    if (choice === 'new') {
      await addGame({ guildId, catalogueId: gameId, name, byUserId });
      return settle('dismissed', noteView({ text: existingCopy.making(name) }));
    }
    const found = await this.find(guildId, new Map([[gameId, name]]));
    const here = found.find((c) => c.channelId === channelId);
    const roleId = choice === 'role' ? here?.role?.id : null;
    if (roleId === undefined) return { result: 'refused', reason: existingCopy.roleGone };
    const made = await addGame({
      guildId,
      catalogueId: gameId,
      name,
      channelId,
      roleId,
      byUserId,
    });
    if (made.result !== 'started' && made.result !== 'exists') {
      const reason = 'reason' in made && made.reason ? made.reason : existingCopy.unusable;
      return { result: 'refused', reason };
    }
    const id = made.result === 'started' ? made.gameId : made.game.id;
    return settle('accepted', usingView({ gameId: id, channelId, name, byUserId }));
  }

  // -- Channels that stay as they are ---------------------------------------------------------

  /** The game gets no channel, and `/games` points to this one. False when it has one by now. */
  async leaveOpen(guildId: string, catalogueId: number, channelId: string): Promise<boolean> {
    const { games, onMatchesChanged } = this.d.ctx.deps;
    const done = await games.leaveOpen(guildId, catalogueId, channelId);
    if (done) onMatchesChanged(guildId);
    return done;
  }

  /** Channels that were left open and are still there. */
  async openChannels(
    guildId: string,
  ): Promise<{ catalogueId: number; name: string; channelId: string }[]> {
    const { discord, games } = this.d.ctx.deps;
    const rows = await games.openChannels(guildId);
    return rows.filter((r) => discord.cachedChannel(guildId, r.channelId));
  }

  /** A game whose open channel was deleted can get one of its own again. */
  async forgetGone(guildId: string): Promise<void> {
    const { discord, games, onMatchesChanged } = this.d.ctx.deps;
    if (!discord.cachedChannels(guildId)?.length) return;
    for (const { catalogueId, channelId } of await games.openChannels(guildId)) {
      if (discord.cachedChannel(guildId, channelId)) continue;
      const found = await discord.getChannel(guildId, channelId);
      if (found.ok || found.failure.kind !== 'missing') continue;
      await games.decide(guildId, catalogueId, null);
      onMatchesChanged(guildId);
    }
  }

  // -- Making one open again ------------------------------------------------------------------

  /** Whether what the channel was like before is known. */
  canReopen = (game: GuildGameRow): boolean =>
    game.state === 'active' && !!game.channelId && game.hiddenFrom?.everyone !== undefined;

  /** Gives a channel back as it was, and stops managing it. Null when that isn't possible. */
  async reopen(guildId: string, gameId: number): Promise<{ channelId: string } | null> {
    const { ctx, engine, sorting } = this.d;
    const { games, memberships, operations, onMatchesChanged } = ctx.deps;
    const game = await games.get(guildId, gameId);
    if (!game?.channelId || !this.canReopen(game)) return null;
    if ((await operations.running(guildId)).some((o) => o.guildGameId === gameId)) return null;
    const { channelId, hiddenFrom, roleId } = game;
    const people = await memberships.ofGame(gameId);
    const had = people.filter((p) => p.source === 'found');
    const isIn = (p: { state: string }) => p.state === 'joined' || p.state === 'joining';
    const added = people.filter((p) => p.source !== 'found').map((p) => p.userId);
    const theirRole = game.roleBy === 'person' && roleId;
    const payload: z.output<typeof openingSchema> = {
      channelId,
      name: game.name,
      before: {
        roles: [...hiddenFrom!.roles, ...(theirRole ? [theirRole] : [])],
        bots: hiddenFrom!.bots,
        everyone: hiddenFrom!.everyone ?? null,
      },
      // Those who have the role see it through that.
      show: theirRole ? [] : had.filter(isIn).map((p) => p.userId),
      hide: added,
      dropRole: theirRole ? null : roleId,
      revoke: theirRole ? { roleId: theirRole, userIds: added } : null,
    };
    await sorting.free(guildId, [channelId]);
    await games.giveBack(gameId, channelId, {
      guildId,
      guildGameId: null,
      kind: 'open_channel',
      step: 'open',
      payload,
      idempotencyKey: `open:${gameId}`,
      createdAt: ctx.now(),
    });
    onMatchesChanged(guildId);
    ctx.changed(guildId);
    engine.wake(guildId);
    return { channelId };
  }

  /** The work of {@link reopen}. The game is gone by now, so nothing makes it private again. */
  async run(op: OperationRow): Promise<StepResult> {
    const { ctx } = this.d;
    const { discord } = ctx.deps;
    const { guildId } = op;
    const payload = openingSchema.parse(op.payload);
    const { channelId, before, show, hide, dropRole, revoke } = payload;
    const why = 'Open again, as it was before';
    if (op.step === 'open') {
      const channel = await discord.getChannel(guildId, channelId);
      if (!channel.ok) {
        if (channel.failure.kind === 'missing') return { kind: 'done' };
        throw new DiscordRefusedError(channel.failure);
      }
      const writes = planOpening({
        guildId,
        botId: discord.botId,
        botPermissions: discord.botPermissions(guildId) ?? 0n,
        current: channel.value.overwrites,
        before: {
          ...before,
          everyone: before.everyone && {
            allow: BigInt(before.everyone.allow),
            deny: BigInt(before.everyone.deny),
          },
        },
        show,
        hide,
        dropRole,
      });
      for (const [done, write] of writes.entries()) {
        if (ctx.isEnough(guildId, done)) return { kind: 'next', step: 'open', payload };
        const result =
          write.kind === 'replace_all'
            ? await discord.editChannel(guildId, channelId, { overwrites: write.overwrites }, why)
            : write.kind === 'put'
              ? await discord.putOverwrite(guildId, channelId, write.overwrite, why)
              : await discord.deleteOverwrite(guildId, channelId, write.id, why);
        if (!result.ok && !['unknown_member', 'missing'].includes(result.failure.kind)) {
          throw new DiscordRefusedError(result.failure);
        }
      }
      return { kind: 'next', step: 'roles', payload };
    }
    if (dropRole) {
      const result = await discord.deleteRole(guildId, dropRole, why);
      if (!result.ok && result.failure.kind !== 'missing') {
        throw new DiscordRefusedError(result.failure);
      }
    }
    for (const [done, userId] of (revoke?.userIds ?? []).entries()) {
      if (ctx.isEnough(guildId, done)) {
        const rest = { roleId: revoke!.roleId, userIds: revoke!.userIds.slice(done) };
        return { kind: 'next', step: 'roles', payload: { ...payload, revoke: rest } };
      }
      const result = await discord.revokeRole(guildId, userId, revoke!.roleId, why);
      if (!result.ok && !['unknown_member', 'missing'].includes(result.failure.kind)) {
        throw new DiscordRefusedError(result.failure);
      }
    }
    // Nobody needs to know any more who was in it.
    await ctx.deps.operations.savePayload(op.id, { channelId });
    return { kind: 'done' };
  }

  async onFailed(op: OperationRow): Promise<void> {
    const parsed = openingSchema.safeParse(op.payload);
    if (!parsed.success) return;
    const { channelId, name } = parsed.data;
    await this.d.cards.note(
      op.guildId,
      noteView({
        text: `<#${channelId}> is not used for **${mdName(name)}** any more, but Discord did not let the bot change who can see it. Check its permissions.`,
      }),
    );
  }
}

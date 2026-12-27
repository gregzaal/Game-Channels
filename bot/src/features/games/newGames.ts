import {
  ARCHIVE_CATEGORY_NAME,
  GAMES_CATEGORY_NAME,
  orderCategories,
  planPlacement,
  type UpdateRow,
} from '@game-channels/core';
import { z } from 'zod';
import type { MessageView } from '../../ui/components.js';
import { ids } from '../../ui/ids.js';
import { mdName } from '../../ui/text.js';
import { nearlyFullView, noteView, type NearlyFullInput } from '../../ui/views/updates.js';
import type { Cards } from './cards.js';
import type { GamesContext } from './context.js';
import { markOf } from './discordActions.js';

/** With this few places left, admins may want to do something themselves. */
const FEW = 5;
/** And with this many, there is nothing to say any more. */
const ENOUGH = 10;

const payloadSchema = z
  .object({
    /** What its message says, to know when that has changed. */
    shows: z.string().optional(),
    /** The category had room again after it, so filling up is news once more. */
    over: z.boolean().default(false),
  })
  .passthrough();

const SUBJECT = 'category:';
const subjectOf = (categoryId: string): string => SUBJECT + categoryId;

export type ChooseCategoryResult = { ok: true; text: string } | { ok: false; reason: string };

/** The category that new games go in, and the card about it filling up. */
export class NewGames {
  constructor(private readonly d: { ctx: GamesContext; cards: Cards }) {}

  /** The bot's categories in order, and what is in each. Null when nothing is known. */
  private async chain(guildId: string) {
    const { discord, resources } = this.d.ctx.deps;
    const channels = discord.cachedChannels(guildId);
    if (!channels?.length) return null;
    return orderCategories(await resources.list(guildId, 'games_category')).flatMap((row) => {
      const category = channels.find((c) => c.id === row.discordId);
      const inIt = channels.filter((c) => c.parentId === row.discordId).length;
      return category ? [{ ...row, name: category.name, channels: inIt }] : [];
    });
  }

  /** Null when the bot makes one of its own, or has. */
  async current(guildId: string): Promise<{ id: string; name: string } | null> {
    const [first] = (await this.chain(guildId)) ?? [];
    return first ? { id: first.discordId, name: first.name } : null;
  }

  /** Makes a category the place for new games. Null lets the bot make one. */
  async choose(
    guildId: string,
    categoryId: string | null,
    byUserId: string,
  ): Promise<ChooseCategoryResult> {
    const { ctx, cards } = this.d;
    const { discord, operations, orders, resources, updates } = ctx.deps;
    const no = (reason: string) => ({ ok: false, reason }) as const;
    const chain = await this.chain(guildId);
    if (!chain) return no('Discord has not sent the details of this server yet. Try again soon.');
    const [first] = chain;
    const isSame = categoryId ? first?.discordId === categoryId : !first || first.managed;
    const channels = discord.cachedChannels(guildId) ?? [];
    const category = channels.find((c) => c.id === categoryId);
    const name = category?.name ?? GAMES_CATEGORY_NAME;
    const text = categoryId
      ? `New games go in **${mdName(name)}** from now on. Channels that exist already stay where they are.`
      : `New games go in a new category called **${name}** from now on. Channels that exist already stay where they are.`;
    if (isSame) return { ok: true, text };
    if (categoryId) {
      if (category?.kind !== 'category') return no('That category is not there any more.');
      if (category.hidden || !discord.canManage(guildId, categoryId)) {
        return no(
          'The bot cannot use that category. Give it **View Channel** and **Manage Channels** there first.',
        );
      }
      const archives = await resources.list(guildId, 'archive_category');
      if (archives.some((r) => r.discordId === categoryId)) {
        return no(`**${mdName(name)}** is where ${ARCHIVE_CATEGORY_NAME.toLowerCase()} go.`);
      }
      const { categorySize } = (await ctx.policy()).limits;
      if (channels.filter((c) => c.parentId === categoryId).length >= categorySize) {
        return no(`**${mdName(name)}** is full. Discord allows 50 channels in a category.`);
      }
    }
    // Their plans name the categories there are now.
    if ((await operations.running(guildId)).length > 0) {
      return no('Channels are being made or moved right now. Try again in a minute.');
    }
    await orders.useForNewGames(guildId, categoryId ? { id: categoryId, name } : null);
    for (const card of await updates.listOpen(guildId, 'space')) {
      if (card.subject.startsWith(SUBJECT)) await cards.close(card, 'accepted', byUserId, text);
    }
    ctx.changed(guildId);
    return { ok: true, text };
  }

  // -- The card -------------------------------------------------------------------------------

  /** Says so once when the last places are being taken. Call it in a turn, as often as wanted. */
  async consider(guildId: string): Promise<void> {
    const { ctx, cards } = this.d;
    const { orders, updates } = ctx.deps;
    const { enabled, channelOrder } = await ctx.settings(guildId);
    const { paused, hold, noSorting, limits } = await ctx.policy();
    if (!enabled || paused || hold) return;
    const chain = await this.chain(guildId);
    const last = chain?.at(-1);
    if (!chain || !last) return;
    const free = chain.reduce((n, c) => n + Math.max(0, limits.categorySize - c.channels), 0);
    const subject = subjectOf(last.discordId);
    for (const card of await updates.listOpen(guildId, 'space')) {
      if (card.subject.startsWith(SUBJECT) && (card.subject !== subject || free >= ENOUGH)) {
        await this.finish(card);
        const text = `**${mdName(last.name)}** has room again.`;
        await cards.close(card, 'expired', null, card.subject === subject ? text : NEXT_ONE);
      }
    }
    const latest = await updates.latestAbout(guildId, 'space', subject);
    if (free >= ENOUGH) {
      if (latest) await this.finish(latest);
      return;
    }
    const over = !latest || payloadSchema.parse(latest.payload).over;
    if (free > FEW ? latest?.state !== 'open' : latest?.state !== 'open' && !over) return;

    const [next] = planPlacement({
      baseName: chain[0]!.managed ? GAMES_CATEGORY_NAME : chain[0]!.name,
      categories: chain.map((c) => ({ ...c, channels: limits.categorySize })),
      capacity: limits.categorySize,
    }).steps;
    const moves =
      channelOrder !== 'hand' && !noSorting && !!(await orders.state(guildId)).sortingSince;
    const { update } = await updates.open({ guildId, kind: 'space', subject });
    const input: NearlyFullInput = {
      updateId: update.id,
      name: last.name,
      channels: last.channels,
      capacity: limits.categorySize,
      next: next?.kind === 'create_category' ? next.name : GAMES_CATEGORY_NAME,
      moves,
    };
    const shows = `${last.name}:${last.channels}:${moves}`;
    const payload = payloadSchema.parse(update.payload);
    const view = nearlyFullView(input);
    if (update.messageId) {
      if (payload.shows === shows) return;
      await cards.redraw(update, view);
    } else if (!(await cards.postOnce(update, view, markOf(ids.space.ok(update.id))))) {
      return;
    }
    const now = await updates.get(guildId, update.id);
    await updates.savePayload(update.id, { ...(now?.payload as object), shows });
  }

  private async finish(card: UpdateRow): Promise<void> {
    const payload = payloadSchema.parse(card.payload);
    if (!payload.over)
      await this.d.ctx.deps.updates.savePayload(card.id, { ...payload, over: true });
  }

  /** "Got it". Null when it was answered before. */
  async seen(guildId: string, updateId: number, byUserId: string): Promise<MessageView | null> {
    const { updates } = this.d.ctx.deps;
    const card = await updates.get(guildId, updateId);
    if (card?.kind !== 'space' || card.state !== 'open') return null;
    await updates.resolve(updateId, 'accepted', byUserId);
    return noteView({
      text: 'Another category is opened when this one is full. **Category for new games** in /setup changes where they go.',
    });
  }
}

const NEXT_ONE = 'New games go in another category now.';

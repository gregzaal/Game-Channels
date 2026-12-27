import type { ChannelOrder, UpdateRow } from '@game-channels/core';
import type { MessageView } from '../../ui/components.js';
import { ids } from '../../ui/ids.js';
import {
  offerView,
  orderCopy,
  type OrderedChannel,
  type OrderPreviewInput,
} from '../../ui/views/order.js';
import { noteView } from '../../ui/views/updates.js';
import type { Cards } from './cards.js';
import type { GamesContext } from './context.js';
import { markOf } from './discordActions.js';
import type { Area, Sorting } from './sorting.js';

const SUBJECT = 'sorting';
/** Discord offers this many categories or channels in one list. */
const LISTED = 25;

type Sorts = Exclude<ChannelOrder, 'hand'>;

export interface OrderInfo {
  by: ChannelOrder;
  /** Whether the bot sorts now. */
  started: boolean;
  /** Games whose place a person chose. */
  kept: OrderedChannel[];
  /** The categories with games in them, 25 at most. */
  categories: { id: string; name: string; sorted: boolean }[];
}

/** What someone has picked in a preview. */
export interface OrderChoice {
  /** Channels that are to stay where they are, of those that were `offered`. */
  keep: string[];
  offered: string[];
  /** Categories to sort. */
  sorted: string[];
}

const keptIn = (area: Area): OrderedChannel[] =>
  area.row.pins.flatMap(({ channelId: id, other }) => {
    const game = other ? undefined : area.games.get(id);
    return game ? [{ id, name: game.name }] : [];
  });

/** What admins see and choose about the order of channels. */
export class OrderDesk {
  constructor(private readonly d: { ctx: GamesContext; cards: Cards; sorting: Sorting }) {}

  async info(guildId: string): Promise<OrderInfo> {
    const { channelOrder: by } = await this.d.ctx.settings(guildId);
    const scene = await this.d.sorting.check(guildId);
    const areas = (scene?.areas ?? []).filter((a) => a.games.size > 0);
    return {
      by,
      started: scene?.started ?? false,
      kept: areas.flatMap(keptIn),
      categories: areas
        .slice(0, LISTED)
        .map(({ id, name, row }) => ({ id, name, sorted: row.sorted })),
    };
  }

  /**
   * Another option. Where the bot hasn't sorted until now, nothing is sorted yet and the
   * answer is what it would do.
   *
   * @param sorted the categories to sort, of those in {@link info}
   */
  async change(
    guildId: string,
    by: ChannelOrder,
    sorted: readonly string[] | null,
  ): Promise<OrderPreviewInput | null> {
    const { ctx, sorting } = this.d;
    const { started, categories } = await this.info(guildId);
    const isNew = !(await ctx.settings(guildId)).switchedOnAt;
    if (sorted) await this.sortOnly(guildId, categories, sorted);
    if (by !== 'hand' && !started && !isNew) return this.preview(guildId, by);
    if (isNew) await ctx.deps.changeSettings.change(guildId, { channelOrder: by }, ctx.now());
    else await sorting.start(guildId, by);
    if (by === 'hand') await this.settle(guildId, null, orderCopy.notNow);
    return null;
  }

  private sortOnly(
    guildId: string,
    among: readonly { id: string }[],
    sorted: readonly string[],
  ): Promise<void> {
    return this.d.sorting.chooseCategories(
      guildId,
      new Map(among.map(({ id }) => [id, sorted.includes(id)])),
    );
  }

  /** What sorting would do. Null while Discord hasn't sent the server. */
  async preview(
    guildId: string,
    by: Sorts,
    choice?: OrderChoice,
  ): Promise<OrderPreviewInput | null> {
    const { ctx, sorting } = this.d;
    const areas = await sorting.preview(guildId, by, choice);
    if (!areas) return null;
    const counted = (await ctx.deps.orders.state(guildId)).messagesCountedThrough;
    return {
      by,
      counting: by === 'active' && counted === null,
      categories: areas.map(({ area, to, kept }) => {
        const games = (order: readonly string[]) => order.filter((id) => area.games.has(id));
        const before = games(area.order);
        return {
          id: area.id,
          name: area.name,
          sorted: area.row.sorted,
          channels: games(to).map((id, i) => ({
            id,
            name: area.games.get(id)!.name,
            up: before.indexOf(id) - i,
            kept: kept.has(id),
          })),
        };
      }),
    };
  }

  /** Starts sorting as in the preview. */
  async begin(guildId: string, by: Sorts, choice: OrderChoice, byUserId: string): Promise<void> {
    const { ctx, sorting } = this.d;
    const { categories } = await this.info(guildId);
    await this.sortOnly(guildId, categories, choice.sorted);
    const { keep, offered } = choice;
    await sorting.free(
      guildId,
      offered.filter((id) => !keep.includes(id)),
    );
    await sorting.keep(guildId, keep);
    await sorting.start(guildId, by);
    await this.settle(guildId, byUserId, orderCopy.started);
    const counted = (await ctx.deps.orders.state(guildId)).messagesCountedThrough;
    // Takes turns of its own, so it can't be waited for here.
    if (by === 'active' && counted === null) void ctx.track(this.countFirst(guildId));
  }

  private async countFirst(guildId: string): Promise<void> {
    const { ctx, sorting } = this.d;
    try {
      if (!(await sorting.countMessages(guildId))) return;
    } catch (err) {
      // The daily pass does it again.
      ctx.deps.logger.warn({ err, guildId }, 'could not count messages');
      return;
    }
    await ctx.run(guildId, 'sort by messages', async () => {
      const { channelOrder: by } = await ctx.settings(guildId);
      if (by === 'active') await sorting.start(guildId, by, true);
    });
  }

  // -- The card that offers it ----------------------------------------------------------------

  /** Once, on a server that had its channels before they could be sorted. Takes turns of its own. */
  async offer(guildId: string): Promise<void> {
    const { ctx, cards, sorting } = this.d;
    const by = await ctx.run(guildId, 'whether to offer sorting', async () => {
      const { enabled, switchedOnAt, updatesChannelId, channelOrder } = await ctx.settings(guildId);
      const { paused, hold, noSorting } = await ctx.policy();
      if (!enabled || !switchedOnAt || !updatesChannelId || paused || hold || noSorting) return;
      const { orders, updates } = ctx.deps;
      if (channelOrder === 'hand' || (await orders.state(guildId)).sortingSince) return;
      const [card] = await updates.latest(guildId, 'sorting_offer', 1);
      if (card && card.state !== 'open') return;
      const scene = await sorting.check(guildId);
      return scene?.areas.some((a) => a.games.size > 1) ? channelOrder : undefined;
    });
    if (!by) return;
    // So that the preview shows what would really happen.
    if (by === 'active' && !(await sorting.countMessages(guildId))) return;
    await ctx.run(guildId, 'offer sorting', async () => {
      const { update } = await ctx.deps.updates.open({
        guildId,
        kind: 'sorting_offer',
        subject: SUBJECT,
      });
      const view = offerView({ updateId: update.id });
      await cards.postOnce(update, view, markOf(ids.order.preview(update.id)));
    });
  }

  /** "Not now". Null when it was answered before. */
  async decline(guildId: string, updateId: number, byUserId: string): Promise<MessageView | null> {
    const { updates } = this.d.ctx.deps;
    const card = await updates.get(guildId, updateId);
    if (card?.kind !== 'sorting_offer' || card.state !== 'open') return null;
    await updates.resolve(updateId, 'dismissed', byUserId);
    return noteView({ text: orderCopy.notNow });
  }

  private async settle(guildId: string, byUserId: string | null, text: string): Promise<void> {
    const card: UpdateRow | undefined = await this.d.ctx.deps.updates.findOpen(
      guildId,
      'sorting_offer',
      SUBJECT,
    );
    if (card) await this.d.cards.close(card, 'accepted', byUserId, text);
  }

  // -- One game -------------------------------------------------------------------------------

  /** Whether a game's place is kept or sorted. Null where the bot doesn't sort it. */
  async placeOf(guildId: string, channelId: string): Promise<'kept' | 'sorted' | null> {
    const scene = await this.d.sorting.check(guildId);
    const area = scene?.areas.find((a) => a.games.has(channelId));
    if (!scene?.started || !area?.row.sorted) return null;
    return area.row.pins.some((p) => p.channelId === channelId) ? 'kept' : 'sorted';
  }

  /** Lets the bot sort some or all channels again. Returns which that were. */
  async free(guildId: string, channelIds: readonly string[] | 'all'): Promise<string[]> {
    const { sorting } = this.d;
    const freed = await sorting.free(guildId, channelIds);
    if (freed.length > 0) await sorting.sort(guildId);
    return freed;
  }

  keep(guildId: string, channelIds: readonly string[]): Promise<string[]> {
    return this.d.sorting.keep(guildId, channelIds);
  }
}

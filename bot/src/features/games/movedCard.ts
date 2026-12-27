import type { UpdateRow } from '@game-channels/core';
import type { MessageView } from '../../ui/components.js';
import { ids } from '../../ui/ids.js';
import { movedView, orderCopy, type MovedInput } from '../../ui/views/order.js';
import { noteView } from '../../ui/views/updates.js';
import type { Cards } from './cards.js';
import type { GamesContext } from './context.js';
import { markOf } from './discordActions.js';
import type { Area, Scene, Sorting } from './sorting.js';

/** An evening of arranging makes one card. */
const GATHER_MS = 2 * 60_000;
const SUBJECT = 'moved';

const named = (area: Area, channelIds: readonly string[]) =>
  channelIds.flatMap((id) => {
    const game = area.games.get(id);
    return game ? [{ id, name: game.name }] : [];
  });

/** What nobody has answered yet, which is all that a card shows. */
function untold({ areas }: Scene): Omit<MovedInput, 'updateId'> {
  const pinsOf = (a: Area) => a.row.pins.filter((p) => p.tell);
  return {
    moved: areas
      .map((a) => ({
        category: a.name,
        channels: named(
          a,
          pinsOf(a).map((p) => p.channelId),
        ),
        total: a.games.size,
      }))
      .filter((m) => m.channels.length > 0),
    swapped: areas.some((a) => pinsOf(a).some((p) => p.swapped)),
    arrivals: areas
      .map((a) => ({ category: a.name, channels: named(a, a.row.arrivals) }))
      .filter((m) => m.channels.length > 0),
  };
}

/**
 * The one card about channels that people moved. Their places are kept already when it is
 * posted, so nothing depends on an answer.
 */
export class MovedCard {
  private readonly waiting = new Map<string, () => void>();

  constructor(private readonly d: { ctx: GamesContext; cards: Cards; sorting: Sorting }) {}

  /** Something was moved. Says so once nothing has been for a while. */
  soon(guildId: string): void {
    this.waiting.get(guildId)?.();
    const cancel = this.d.ctx.later(GATHER_MS, () => {
      this.waiting.delete(guildId);
      void this.d.ctx.run(guildId, 'channels that were moved', () => this.show(guildId));
    });
    this.waiting.set(guildId, cancel);
  }

  /** After a restart, nothing remembers that a card was to follow. */
  async postMissing(guildId: string): Promise<void> {
    const rows = await this.d.ctx.deps.orders.list(guildId);
    const isUntold = rows.some((r) => r.arrivals.length > 0 || r.pins.some((p) => p.tell));
    const card = await this.open(guildId);
    if ((isUntold && !card?.messageId) || (card && !isUntold)) this.soon(guildId);
  }

  private open(guildId: string): Promise<UpdateRow | undefined> {
    return this.d.ctx.deps.updates.findOpen(guildId, 'moved', SUBJECT);
  }

  private async show(guildId: string): Promise<void> {
    const { ctx, cards, sorting } = this.d;
    const scene = await sorting.check(guildId);
    if (!scene) return;
    const what = untold(scene);
    if (what.moved.length + what.arrivals.length === 0) {
      const card = await this.open(guildId);
      if (card) await cards.close(card, 'expired', null, orderCopy.gone);
      return;
    }
    const { update } = await ctx.deps.updates.open({ guildId, kind: 'moved', subject: SUBJECT });
    const view = movedView({ updateId: update.id, ...what });
    if (update.messageId) await cards.redraw(update, view);
    else await cards.postOnce(update, view, markOf(ids.order.keep(update.id)));
  }

  /**
   * An answer. Returns the card as it is now, or null when someone else was first.
   *
   * @param choice `keep` them, `sort` all or some, or keep the `places` of those that came
   *   to another category
   */
  async answer(
    guildId: string,
    updateId: number,
    choice: 'keep' | 'sort' | 'places' | { sort: readonly string[] },
    byUserId: string,
  ): Promise<MessageView | null> {
    const { ctx, sorting } = this.d;
    const { updates } = ctx.deps;
    const card = await updates.get(guildId, updateId);
    if (card?.kind !== 'moved' || card.state !== 'open') return null;
    const scene = await sorting.check(guildId);
    if (!scene) return null;
    const before = untold(scene);
    const moved = before.moved.flatMap((m) => m.channels.map((c) => c.id));
    const came = before.arrivals.flatMap((a) => a.channels.map((c) => c.id));

    let text = orderCopy.kept([...moved, ...came]);
    if (choice === 'keep') {
      await sorting.told(guildId, [...moved, ...came]);
    } else if (choice === 'places') {
      const kept = await sorting.keep(guildId, came);
      await sorting.told(guildId, came);
      text = kept.length > 0 ? orderCopy.kept(kept) : orderCopy.gone;
    } else {
      const wanted = choice === 'sort' ? moved : moved.filter((id) => choice.sort.includes(id));
      const freed = await sorting.free(guildId, wanted);
      text = freed.length > 0 ? orderCopy.sorted(freed) : orderCopy.gone;
      if (freed.length > 0) await sorting.sort(guildId);
    }
    const after = await sorting.check(guildId);
    const left = after && untold(after);
    if (left && left.moved.length + left.arrivals.length > 0) {
      return movedView({ updateId, ...left });
    }
    await updates.resolve(updateId, 'accepted', byUserId);
    return noteView({ text });
  }
}

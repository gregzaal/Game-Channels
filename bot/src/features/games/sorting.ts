import {
  activityScore,
  isInOrder,
  lastPosition,
  MAX_WRITERS,
  measurePins,
  messagesSince,
  movedBetween,
  nextScore,
  orderCategories,
  placePins,
  planCategoryMoves,
  readOrder,
  swappedBetween,
  resolveTracking,
  snowflakeAt,
  snowflakeTime,
  sortGames,
  spread,
  utcDay,
  whoMoved,
  type CategoryStep,
  type ChannelOrder,
  type ChannelOrderChange,
  type ChannelOrderRow,
  type GuildGameRow,
  type OperationKind,
  type OperationRow,
  type Pin,
  type Positions,
  type SortedGame,
} from '@game-channels/core';
import { DiscordAPIError } from 'discord.js';
import { mdName } from '../../ui/text.js';
import { subjects, type Cards } from './cards.js';
import type { GamesContext } from './context.js';
import type { ChannelInfo, Result } from './discordActions.js';
import type { OperationEngine } from './engine.js';
import { isOutage } from './outage.js';
import type { PermissionCheck } from './permissions.js';

const DAY_MS = 86_400_000;
/** The updates about a new order are here by then, or it never got to Discord. */
const ARRIVE_MS = 60_000;
/** How soon a sort is tried again that had to wait for that. */
const AGAIN_MS = 5_000;
/** Whoever moved a channel this lately may still be arranging them. */
const ARRANGING_MS = 10 * 60_000;
/** Refused on this many days in a row, an admin has to hear of it. */
const REFUSED_DAYS = 3;
/** Changes of category in one day. */
const MOVES_PER_DAY = 10;
/** Pages of 100 messages read in one channel, at most. */
export const MESSAGE_PAGES = 5;
const PAGE = 100;
/** Games with a channel of their own. Any other channel keeps its place, also an archive. */
const SORTED: GuildGameRow['state'][] = ['creating', 'active', 'archiving', 'restoring', 'blocked'];
/** Operations that bring a channel to a category. */
const MOVING: ReadonlySet<OperationKind> = new Set([
  'create',
  'thread_to_channel',
  'restore',
  'split_category',
]);
const REASONS: Record<ChannelOrder, string> = {
  active: 'Sorted by activity',
  played: 'Sorted by players',
  name: 'Sorted by name',
  hand: '',
};
const DONE: Result = { ok: true, value: undefined };

/** A category with a game's channel in it, and what is known about its order. */
export interface Area {
  id: string;
  name: string;
  /** Its place among the bot's own categories, or null for one that belongs to the server. */
  ordinal: number | null;
  /** Everything in it, voice channels included. */
  channels: number;
  now: Positions;
  order: string[];
  /** By channel. */
  games: ReadonlyMap<string, GuildGameRow>;
  row: ChannelOrderRow;
  /** What the bot sent has not arrived yet. */
  waits: boolean;
}

export interface Scene {
  areas: Area[];
  by: ChannelOrder;
  /** Whether the bot may change the order here at all. */
  started: boolean;
}

type Marks = Omit<Pin, 'channelId' | 'side' | 'gap'>;

const isPinned = (area: Area, channelId: string): boolean =>
  area.row.pins.some((p) => p.channelId === channelId);

const samePositions = (a: Positions, b: Positions): boolean => {
  const ids = Object.keys(a);
  return ids.length === Object.keys(b).length && ids.every((id) => a[id] === b[id]);
};

/**
 * The order of game channels in their categories.
 *
 * Whatever a person moves keeps its place from then on, so before anything is sorted, the
 * order in Discord is compared with the last one that was seen. The design, with everything
 * Discord does with positions: every category has numbers of its own, equal numbers have no
 * reliable order, and any change may renumber channels that nobody touched.
 */
export class Sorting {
  /** Checks that wait for a moment, per server. */
  private readonly checks = new Map<string, () => void>();
  /** Sorts that wait for the last one to arrive. */
  private readonly again = new Map<string, { all: boolean; daily: boolean }>();
  /** Servers whose daily sort waits until nothing else is being done to their channels. */
  private readonly due = new Set<string>();

  constructor(
    private readonly d: {
      ctx: GamesContext;
      cards: Cards;
      permissions: PermissionCheck;
      engine: OperationEngine;
      /** A person moved something that nobody has been told about. */
      onMoved: (guildId: string) => void;
    },
  ) {}

  // -- Noticing what people move --------------------------------------------------------------

  /**
   * Finds out what people moved since the last time, and fixes it where it is now. Null when
   * nothing is known about the server at the moment. Call it in a turn.
   */
  async check(guildId: string): Promise<Scene | null> {
    const { ctx } = this.d;
    const { discord, games, orders, resources } = ctx.deps;
    const channels = discord.cachedChannels(guildId);
    // An empty cache looks just like an empty server.
    if (!channels?.length) return null;
    const rows = new Map((await orders.list(guildId)).map((r) => [r.categoryId, r]));
    const known = new Map(
      (await games.list(guildId, SORTED)).flatMap((g) => (g.channelId ? [[g.channelId, g]] : [])),
    );
    if (rows.size === 0 && known.size === 0) return null;
    const own = await resources.list(guildId);
    const archives = new Set(
      own.flatMap((r) => (r.kind === 'archive_category' ? r.discordId : [])),
    );
    const chain = orderCategories(own.filter((r) => r.kind === 'games_category'));
    const { channelOrder: by } = await ctx.settings(guildId);
    const started = by !== 'hand' && (await orders.state(guildId)).sortingSince !== null;

    const areas: Area[] = [];
    for (const category of channels) {
      if (category.kind !== 'category' || archives.has(category.id)) continue;
      const inIt = channels.filter((c) => c.parentId === category.id);
      const listed = inIt.filter((c) => c.kind === 'text' || c.kind === 'other');
      const row = rows.get(category.id);
      if (!row && !listed.some((c) => known.has(c.id))) continue;
      const now = Object.fromEntries(listed.map((c) => [c.id, c.position]));
      const here = {
        id: category.id,
        name: category.name,
        ordinal: chain.find((r) => r.discordId === category.id)?.ordinal ?? null,
        channels: inIt.length,
        now,
        order: readOrder(now),
        games: new Map(
          listed.flatMap((c) => (known.has(c.id) ? [[c.id, known.get(c.id)!] as const] : [])),
        ),
      };
      areas.push(await this.look(guildId, here, row, started));
    }
    const left = new Set(areas.map((a) => a.id));
    for (const id of rows.keys()) if (!left.has(id)) await orders.remove(guildId, id);
    return { areas, by, started };
  }

  /** One category of a check. */
  private async look(
    guildId: string,
    area: Omit<Area, 'row' | 'waits'>,
    saved: ChannelOrderRow | undefined,
    started: boolean,
  ): Promise<Area> {
    const { ctx } = this.d;
    const { logger, orders } = ctx.deps;
    const { now, order, games } = area;
    const at = ctx.now();
    const row: ChannelOrderRow = saved ?? {
      guildId,
      categoryId: area.id,
      known: now,
      sorted: true,
      pending: null,
      pins: [],
      arrivals: [],
      lastPinnedAt: null,
      refusals: 0,
    };
    const { pending } = row;
    if (pending && !order.every((id) => !(id in pending.to) || now[id] === pending.to[id])) {
      const age = Math.abs(at.getTime() - Date.parse(pending.at));
      // Until then, half of it looks as if a person had moved the other half.
      if (age < ARRIVE_MS) {
        this.checkLater(guildId, ARRIVE_MS - age + 1);
        return { ...area, row, waits: true };
      }
    }

    const sorts = started && row.sorted;
    const { moved } = whoMoved(row.known, now, pending);
    const movedGames = moved.filter((id) => games.has(id));
    if (movedGames.length > 0) {
      // On a server that hasn't started, this is only to see that drags are recognised.
      logger.info({ guildId, categoryId: area.id, channelIds: movedGames, sorts }, 'moved by hand');
    }
    const fixed = new Map<string, Marks>();
    for (const pin of row.pins) {
      const isGame = games.has(pin.channelId);
      // Whatever has become a game's channel since is sorted like the others.
      if (!(pin.channelId in now) || (pin.other && isGame)) continue;
      fixed.set(pin.channelId, isGame ? pin : { since: pin.since, other: true });
    }
    for (const id of order) {
      if (!games.has(id) && !fixed.has(id)) {
        fixed.set(id, { since: at.toISOString(), other: true });
      }
    }
    if (sorts) {
      const swaps = swappedBetween(readOrder(row.known), order);
      for (const id of movedGames) {
        const swapped = swaps.has(id) ? { swapped: true } : {};
        fixed.set(id, { since: at.toISOString(), tell: true, ...swapped });
      }
    }
    const again = sorts
      ? moved.length > 0
      : !pending && movedBetween(readOrder(row.known), order).length > 0;
    const change: ChannelOrderChange = {
      known: now,
      pending: null,
      pins: pinsAt(order, fixed, row.pins, again),
      arrivals: row.arrivals.filter((id) => games.has(id)),
      ...(sorts && moved.length > 0 ? { lastPinnedAt: at } : {}),
    };
    const isNew =
      !saved ||
      pending !== null ||
      change.lastPinnedAt !== undefined ||
      !samePositions(row.known, now) ||
      JSON.stringify(change.pins) !== JSON.stringify(row.pins) ||
      change.arrivals!.length !== row.arrivals.length;
    if (isNew) await orders.save(guildId, area.id, change);
    if (sorts && movedGames.length > 0) this.d.onMoved(guildId);
    return { ...area, row: { ...row, ...change }, waits: false };
  }

  /**
   * A person put a game's channel in another category. Among the bot's own that fixes its
   * place as well. In any other, only the category is theirs to choose.
   */
  async arrived(guildId: string, channelId: string, from: string | null): Promise<void> {
    const scene = await this.check(guildId);
    const area = scene?.areas.find((a) => a.games.has(channelId));
    if (!scene?.started || !area?.row.sorted) return;
    const at = this.d.ctx.now();
    if (area.ordinal === null) {
      const arrivals = [...new Set([...area.row.arrivals, channelId])];
      await this.d.ctx.deps.orders.save(guildId, area.id, { arrivals, lastPinnedAt: at });
    } else {
      if (!scene.areas.some((a) => a.ordinal !== null && a.id === from)) return;
      const marks = { since: at.toISOString(), tell: true };
      await this.savePins(area, new Map([[channelId, marks]]), []);
      await this.d.ctx.deps.orders.save(guildId, area.id, { lastPinnedAt: at });
    }
    this.d.onMoved(guildId);
  }

  // -- Places that are kept -------------------------------------------------------------------

  /** Fixes channels where they are. Returns those it did that for. Call it in a turn. */
  async keep(guildId: string, channelIds: readonly string[]): Promise<string[]> {
    const scene = await this.check(guildId);
    const since = this.d.ctx.now().toISOString();
    const done: string[] = [];
    for (const area of scene?.areas ?? []) {
      const some = channelIds.filter((id) => area.games.has(id));
      done.push(...some);
      const add = some.filter((id) => !isPinned(area, id));
      if (add.length > 0) await this.savePins(area, new Map(add.map((id) => [id, { since }])), []);
    }
    return done;
  }

  /** Lets go of fixed places. Returns whose. The order follows with the next sort. */
  async free(guildId: string, channelIds: readonly string[] | 'all'): Promise<string[]> {
    const scene = await this.check(guildId);
    const done: string[] = [];
    for (const area of scene?.areas ?? []) {
      const some = area.row.pins
        .filter((p) => !p.other && (channelIds === 'all' || channelIds.includes(p.channelId)))
        .map((p) => p.channelId);
      if (some.length > 0) await this.savePins(area, new Map(), some);
      done.push(...some);
    }
    return done;
  }

  /** An admin has seen that these were moved, so no card has to say it any more. */
  async told(guildId: string, channelIds: readonly string[]): Promise<void> {
    const { orders } = this.d.ctx.deps;
    for (const { categoryId, pins, arrivals } of await orders.list(guildId)) {
      const isTold = (id: string): boolean => channelIds.includes(id);
      if (![...arrivals, ...pins.map((p) => p.channelId)].some(isTold)) continue;
      await orders.save(guildId, categoryId, {
        arrivals: arrivals.filter((id) => !isTold(id)),
        pins: pins.map(({ tell, swapped, ...pin }) =>
          isTold(pin.channelId) ? pin : { ...pin, tell, swapped },
        ),
      });
    }
  }

  /** Measures every fixed place again, because what they are counted in has changed. */
  private async savePins(
    area: Area,
    add: ReadonlyMap<string, Marks>,
    drop: readonly string[],
  ): Promise<void> {
    const fixed = new Map<string, Marks>(area.row.pins.map((p) => [p.channelId, p]));
    for (const id of drop) fixed.delete(id);
    for (const [id, marks] of add) fixed.set(id, marks);
    const pins = pinsAt(area.order, fixed, [], true);
    await this.d.ctx.deps.orders.save(area.row.guildId, area.id, { pins });
    area.row = { ...area.row, pins };
  }

  // -- Sorting --------------------------------------------------------------------------------

  /** Whether anything may be sorted in this server now. */
  private async maySort(guildId: string): Promise<boolean> {
    const { ctx, permissions } = this.d;
    const { paused, hold, noSorting } = await ctx.policy();
    if (paused || hold || noSorting) return false;
    return (await ctx.settings(guildId)).enabled && !(await permissions.hold(guildId));
  }

  /** Whether channels of a category find their place by a sort, and not by going last. */
  private async sortsIn(guildId: string, area: Area | undefined, scene: Scene | null) {
    return !!scene?.started && !!area?.row.sorted && (await this.maySort(guildId));
  }

  /**
   * Puts a channel that is new in its category where it belongs, which without sorting is the
   * end. Doing it twice changes nothing. Call it in a turn.
   */
  async place(guildId: string, channelId: string): Promise<Result> {
    await this.forget(guildId, channelId);
    const scene = await this.check(guildId);
    const area = scene?.areas.find((a) => a.games.has(channelId));
    if (area && isPinned(area, channelId)) await this.savePins(area, new Map(), [channelId]);
    if (!(await this.sortsIn(guildId, area, scene))) return this.last(guildId, channelId, scene);
    const running = await this.d.ctx.deps.operations.running(guildId);
    const making = running.filter((o) => ['create', 'thread_to_channel'].includes(o.kind));
    // Once is enough for all of them.
    if (making.length <= 1) await this.sort(guildId, { only: area!.id });
    return DONE;
  }

  /**
   * Forgets where a channel was. One that left and came back before anyone looked would seem
   * to have been dragged from its old place to its new one.
   */
  private async forget(guildId: string, channelId: string): Promise<void> {
    const { orders } = this.d.ctx.deps;
    const without = (all: Positions): Record<string, number> =>
      Object.fromEntries(Object.entries(all).filter(([id]) => id !== channelId));
    for (const { categoryId, known, pending } of await orders.list(guildId)) {
      if (!(channelId in known) && !(pending && channelId in pending.to)) continue;
      await orders.save(guildId, categoryId, {
        known: without(known),
        pending: pending && {
          ...pending,
          from: without(pending.from),
          to: without(pending.to),
        },
      });
    }
  }

  private async last(guildId: string, channelId: string, scene: Scene | null): Promise<Result> {
    const { ctx } = this.d;
    const channels = ctx.deps.discord.cachedChannels(guildId) ?? [];
    const position = lastPosition(channels.map(positioned), channelId);
    if (position === null) return DONE;
    const area = scene?.areas.find((a) => channelId in a.now);
    if (scene?.started && area) {
      // Or it would look as if a person had put it there.
      const { from, to } = area.waits ? area.row.pending! : { from: area.now, to: area.now };
      const pending = {
        from: { ...from, [channelId]: area.now[channelId]! },
        to: { ...to, [channelId]: position },
        at: ctx.now().toISOString(),
      };
      await ctx.deps.orders.save(guildId, area.id, { pending });
    }
    const result = await ctx.deps.discord.setPositions(
      guildId,
      [{ id: channelId, position }],
      'New channels go last',
    );
    return result.ok || result.failure.kind === 'missing' ? DONE : result;
  }

  /**
   * Sorts now, with one request per category and none where nothing changes. Call it in a turn.
   *
   * @param options.only one category
   * @param options.all also moves channels between the bot's categories, as many as it takes
   * @param options.daily follows how active the games are, and leaves alone what someone is
   *   arranging
   */
  async sort(
    guildId: string,
    options: { only?: string; all?: boolean; daily?: boolean } = {},
  ): Promise<void> {
    const { only, all = false, daily = false } = options;
    const { ctx } = this.d;
    const scene = await this.check(guildId);
    if (!scene?.started) return;
    const scores = await this.scores(guildId, scene, scene.by, daily ? 'follow' : 'missing');
    await ctx.deps.games.saveScores(scores.changed);
    if (!(await this.maySort(guildId))) return;
    const idle = (await ctx.deps.operations.running(guildId)).length === 0;
    if (daily && !idle) return void this.due.add(guildId);
    const isArranging = (area: Area): boolean => {
      const at = area.row.lastPinnedAt?.getTime();
      return daily && at !== undefined && Math.abs(ctx.now().getTime() - at) < ARRANGING_MS;
    };
    const areas = scene.areas.filter(
      (a) => a.row.sorted && a.games.size > 1 && (!only || a.id === only) && !isArranging(a),
    );
    if (areas.some((a) => a.waits)) {
      this.sortLater(guildId, { all, daily });
      return;
    }
    if ((daily || all) && idle && !scene.areas.some(isArranging)) {
      const moves = this.between(scene, scores.of, (await ctx.policy()).limits.categorySize);
      // Everything is sorted when they are done.
      if (moves.length > 0) return this.move(guildId, all ? moves : moves.slice(0, MOVES_PER_DAY));
    }
    for (const area of areas) {
      await this.send(guildId, area, wanted(area, scene.by, scores.of), scene.by, daily);
    }
  }

  private async send(
    guildId: string,
    area: Area,
    order: string[],
    by: ChannelOrder,
    daily: boolean,
  ): Promise<void> {
    const { ctx, cards } = this.d;
    const { discord, logger, orders } = ctx.deps;
    const { refusals } = area.row;
    if (isInOrder(area.now, order)) return;
    await orders.keepOrderBefore(guildId, area.id, area.order);
    const to = spread(order);
    // Saved first, so that whatever becomes of it is known to be the bot's own work.
    const pending = { from: { ...area.now }, to, at: ctx.now().toISOString() };
    await orders.save(guildId, area.id, { pending });
    this.checkLater(guildId, ARRIVE_MS + 1);
    const positions = order.map((id) => ({ id, position: to[id]! }));
    try {
      const result = await discord.setPositions(guildId, positions, REASONS[by]);
      if (result.ok) {
        if (refusals > 0) {
          await orders.save(guildId, area.id, { refusals: 0 });
          await cards.solved(guildId, subjects.order(area.id));
        }
        return;
      }
      logger.warn({ guildId, categoryId: area.id, failure: result.failure }, 'could not sort');
    } catch (err) {
      if (isOutage(err) || !(err instanceof DiscordAPIError)) throw err;
      logger.warn({ err, guildId, categoryId: area.id }, 'Discord refused a new order');
    }
    const now = daily ? refusals + 1 : refusals;
    await orders.save(guildId, area.id, { pending: null, refusals: now });
    if (now < REFUSED_DAYS) return;
    await cards.problem({
      guildId,
      subject: subjects.order(area.id),
      text: `Discord has refused to sort the channels in **${mdName(area.name)}** for ${now} days. Check that the bot's role has **Manage Channels**. This is tried again once a day, and until then the order stays as it is.`,
    });
  }

  /** What has to change category so that the first of the bot's holds the first games. */
  private between(
    scene: Scene,
    scores: ReadonlyMap<number, number>,
    capacity: number,
  ): CategoryStep[] {
    const chain = orderCategories(
      scene.areas.flatMap((a) =>
        a.ordinal !== null && a.row.sorted ? [{ ...a, ordinal: a.ordinal }] : [],
      ),
    );
    if (chain.length < 2) return [];
    const free = chain.map((area) => ({ area, games: freeGames(area, scores) }));
    const all = free.flatMap(({ area, games }) =>
      games.map((g) => ({ ...g, ordinal: area.ordinal })),
    );
    return planCategoryMoves(
      free.map(({ area, games }) => ({
        ordinal: area.ordinal,
        staying: area.channels - games.length,
      })),
      sortGames(all, scene.by),
      capacity,
    ).map((m) => ({ kind: 'move_channel', ...m, between: true }));
  }

  private async move(guildId: string, steps: CategoryStep[]): Promise<void> {
    const { ctx, engine } = this.d;
    const now = ctx.now();
    await ctx.deps.operations.add([
      {
        guildId,
        kind: 'split_category',
        step: 'move',
        payload: { area: 'games_category', steps },
        idempotencyKey: `between:${guildId}:${now.toISOString()}`,
        createdAt: now,
      },
    ]);
    engine.wake(guildId);
  }

  // -- How active games are ---------------------------------------------------------------------

  /**
   * @param how `follow` only takes over clear changes, `missing` leaves every saved score as
   *   it is, and `anew` forgets them
   */
  private async scores(
    guildId: string,
    { areas }: Scene,
    by: ChannelOrder,
    how: 'follow' | 'missing' | 'anew',
  ): Promise<{ of: Map<number, number>; changed: Map<number, number> }> {
    const of = new Map<number, number>();
    const changed = new Map<number, number>();
    if (by !== 'active' && by !== 'played') return { of, changed };
    const { games, messageDays } = this.d.ctx.deps;
    const now = this.d.ctx.now();
    const week = await games.weeklyPlayers(guildId, now);
    const days = by === 'active' ? await messageDays.recent(guildId, now) : null;
    for (const { id, sortScore } of areas.flatMap((a) => [...a.games.values()])) {
      const saved = how === 'anew' ? null : sortScore;
      const fresh = activityScore(week.get(id) ?? 0, days?.get(id) ?? []);
      const score = how === 'missing' && saved !== null ? saved : nextScore(saved, fresh);
      of.set(id, score);
      if (score !== sortScore) changed.set(id, score);
    }
    return { of, changed };
  }

  /** The daily work: counts messages, then sorts. Takes turns of its own. */
  async daily(guildId: string): Promise<void> {
    const { ctx } = this.d;
    const scene = await ctx.run(guildId, 'look at the order', () => this.check(guildId));
    if (!scene?.started) return;
    if (scene.by === 'active') await this.countMessages(guildId);
    await ctx.run(guildId, 'sort channels', () => this.sort(guildId, { daily: true }));
  }

  /**
   * Counts on how many days how many people wrote, from where the last count ended until
   * yesterday. Nothing about who is saved. Takes turns of its own. False when it couldn't
   * finish, after which it starts over the next time with the same result.
   */
  async countMessages(guildId: string): Promise<boolean> {
    const { ctx } = this.d;
    const { discord, games, messageDays, orders, prefs } = ctx.deps;
    const now = ctx.now();
    const today = utcDay(now);
    const through = utcDay(new Date(now.getTime() - DAY_MS));
    const plan = await ctx.run(guildId, 'look for new messages', async () => {
      const { messagesCountedThrough: last } = await orders.state(guildId);
      const first = messagesSince(now);
      const from = last && last >= first ? utcDay(new Date(Date.parse(last) + DAY_MS)) : first;
      if (from > through) return { from, channels: [] };
      const { trackRoleIds } = await ctx.settings(guildId);
      const tracking = resolveTracking(trackRoleIds, discord.cachedRoleIds(guildId));
      const list = await discord.listChannels(guildId);
      if (!list.ok) return null;
      const latest = new Map(list.value.map((c) => [c.id, c.hidden ? null : c.lastMessageId]));
      const channels =
        tracking.kind === 'stopped'
          ? []
          : (await games.list(guildId, ['active'])).flatMap(({ id, channelId }) => {
              const message = channelId && latest.get(channelId);
              const isNew = message && utcDay(snowflakeTime(message)) >= from;
              return channelId && isNew ? [{ id, channelId }] : [];
            });
      const optedOut = (await prefs.optedOut([guildId])).get(guildId) ?? new Set<string>();
      return { from, channels, tracking, optedOut };
    });
    if (!plan) return false;
    for (const { id, channelId } of plan.channels) {
      const roles = plan.tracking?.kind === 'roles' ? plan.tracking.roleIds : null;
      const days = await this.writers(guildId, channelId, plan.from, today, async (userIds) => {
        const members = roles && (await ctx.lookup(guildId, userIds));
        return userIds.filter(
          (userId) =>
            !plan.optedOut?.has(userId) &&
            (!members || !!members.get(userId)?.roles.some((r) => roles.has(r))),
        );
      });
      if (!days) return false;
      const saved = await ctx.run(guildId, 'save how many wrote', async () => {
        await messageDays.save(guildId, id, days);
        return true;
      });
      if (!saved) return false;
    }
    const done = await ctx.run(guildId, 'messages are counted', async () => {
      await orders.countedThrough(guildId, through);
      return true;
    });
    return done ?? false;
  }

  /**
   * How many people wrote in a channel on each day, newest first and one page in each turn. A
   * day with enough of them is skipped from there on. Null when Discord didn't answer.
   */
  private async writers(
    guildId: string,
    channelId: string,
    from: string,
    until: string,
    counts: (userIds: string[]) => Promise<string[]>,
  ): Promise<Map<string, number> | null> {
    const { ctx } = this.d;
    const days = new Map<string, Set<string>>();
    let before = snowflakeAt(new Date(until));
    for (let page = 0; page < MESSAGE_PAGES; page++) {
      const answer = await ctx.run(guildId, 'read who wrote', () =>
        ctx.deps.discord.messagesBefore(guildId, channelId, before),
      );
      if (!answer) return null;
      // Gone, or hidden from the bot, which others look after.
      if (!answer.ok) break;
      const dayOf = (id: string): string => utcDay(snowflakeTime(id));
      const messages = answer.value.filter((m) => dayOf(m.id) >= from);
      const people = [...new Set(messages.flatMap((m) => (m.written ? m.authorId : [])))];
      let counted: Set<string>;
      try {
        counted = new Set(people.length > 0 ? await counts(people) : []);
      } catch (err) {
        ctx.deps.logger.warn({ err, guildId }, 'could not find out whose messages count');
        return null;
      }
      for (const { id, authorId, written } of messages) {
        if (!written || !counted.has(authorId)) continue;
        days.set(dayOf(id), (days.get(dayOf(id)) ?? new Set()).add(authorId));
      }
      const oldest = messages.at(-1);
      if (!oldest || messages.length < PAGE) break;
      const day = dayOf(oldest.id);
      const isEnough = (days.get(day)?.size ?? 0) >= MAX_WRITERS;
      if (isEnough && day === from) break;
      before = isEnough ? snowflakeAt(new Date(day)) : oldest.id;
    }
    return new Map([...days].map(([day, people]) => [day, people.size]));
  }

  // -- For whoever asks ---------------------------------------------------------------------------

  /**
   * What sorting would do with an option.
   *
   * @param choice what to keep in place, instead of what is kept now, and what to sort
   */
  async preview(
    guildId: string,
    by: ChannelOrder,
    choice?: { keep: readonly string[]; offered: readonly string[]; sorted: readonly string[] },
  ): Promise<{ area: Area; to: string[]; kept: ReadonlySet<string> }[] | null> {
    const scene = await this.check(guildId);
    if (!scene) return null;
    const how = scene.started && scene.by === by ? 'missing' : 'anew';
    const { of } = await this.scores(guildId, scene, by, how);
    const since = this.d.ctx.now().toISOString();
    return scene.areas
      .filter((a) => a.games.size > 0)
      .map((found) => {
        const fixed = new Map<string, Marks>(found.row.pins.map((p) => [p.channelId, p]));
        for (const id of choice?.offered ?? []) if (found.games.has(id)) fixed.delete(id);
        for (const id of choice?.keep ?? []) if (found.games.has(id)) fixed.set(id, { since });
        const pins = choice ? pinsAt(found.order, fixed, [], true) : found.row.pins;
        const sorted = choice ? choice.sorted.includes(found.id) : found.row.sorted;
        const area = { ...found, row: { ...found.row, pins, sorted } };
        return {
          area,
          to: sorted ? wanted(area, by, of) : area.order,
          kept: new Set(pins.flatMap((p) => (p.other ? [] : p.channelId))),
        };
      });
  }

  /**
   * Sorts by this from now on, and starts right away. Call it in a turn.
   *
   * @param anew also forgets the saved scores when it was sorted by this before
   */
  async start(guildId: string, by: ChannelOrder, anew = false): Promise<void> {
    const { changeSettings, games, orders } = this.d.ctx.deps;
    const scene = await this.check(guildId);
    if (scene && by !== 'hand') {
      const how = anew || !scene.started || scene.by !== by ? 'anew' : 'missing';
      const { changed } = await this.scores(guildId, scene, by, how);
      await games.saveScores(changed);
    }
    await changeSettings.change(guildId, { channelOrder: by }, this.d.ctx.now());
    if (by === 'hand') return;
    await orders.start(guildId, this.d.ctx.now());
    await this.sort(guildId, { all: true });
  }

  /** Switches sorting on or off for these categories. Call it in a turn. */
  async chooseCategories(guildId: string, sorted: ReadonlyMap<string, boolean>): Promise<void> {
    const scene = await this.check(guildId);
    for (const { id, row } of scene?.areas ?? []) {
      const on = sorted.get(id) ?? row.sorted;
      if (on !== row.sorted) await this.d.ctx.deps.orders.save(guildId, id, { sorted: on });
    }
  }

  /** An operation ended, which may have brought channels to a category. */
  finished({ guildId, kind }: Pick<OperationRow, 'guildId' | 'kind'>): void {
    const daily = this.due.delete(guildId);
    if (daily || MOVING.has(kind)) this.sortLater(guildId, { all: false, daily });
  }

  private checkLater(guildId: string, ms: number): void {
    this.checks.get(guildId)?.();
    const cancel = this.d.ctx.later(ms, () => {
      this.checks.delete(guildId);
      void this.d.ctx.run(guildId, 'look at the order', () => this.check(guildId));
    });
    this.checks.set(guildId, cancel);
  }

  /** Sorts everything soon. Several that wait become one. */
  private sortLater(guildId: string, { all, daily }: { all: boolean; daily: boolean }): void {
    const waiting = this.again.get(guildId);
    this.again.set(guildId, {
      all: all || (waiting?.all ?? false),
      daily: daily && (waiting?.daily ?? true),
    });
    if (waiting) return;
    this.d.ctx.later(AGAIN_MS, () => {
      const options = this.again.get(guildId);
      this.again.delete(guildId);
      void this.d.ctx.run(guildId, 'sort channels', () => this.sort(guildId, options));
    });
  }
}

const positioned = (c: ChannelInfo) => ({ ...c, isCategory: c.kind === 'category' });

/** @param again measures every place, and not only the new ones */
function pinsAt(
  order: readonly string[],
  fixed: ReadonlyMap<string, Marks>,
  before: readonly Pin[],
  again: boolean,
): Pin[] {
  const known = new Map(before.map((p) => [p.channelId, p]));
  return measurePins(order, fixed).map((pin) => {
    const was = again ? undefined : known.get(pin.channelId);
    return was ? { ...pin, side: was.side, gap: was.gap } : pin;
  });
}

const freeGames = (area: Area, scores: ReadonlyMap<number, number>): SortedGame[] =>
  area.order.flatMap((channelId) => {
    const game = area.games.get(channelId);
    if (!game || isPinned(area, channelId)) return [];
    const { id: guildGameId, sortKey } = game;
    return [{ channelId, guildGameId, sortKey, score: scores.get(guildGameId) ?? 0 }];
  });

/** The order a category should have. */
const wanted = (area: Area, by: ChannelOrder, scores: ReadonlyMap<number, number>): string[] =>
  placePins(
    sortGames(freeGames(area, scores), by).map((g) => g.channelId),
    area.row.pins,
  );

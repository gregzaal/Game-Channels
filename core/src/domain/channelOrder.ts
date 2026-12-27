import { compareSortKeys } from './names.js';

/**
 * The order of game channels within a category, and which category of the bot's a game is in.
 * Pure, so that all of it can be tried on random servers.
 *
 * Orders are compared, never position numbers: any drag, deletion or tidying by Discord
 * renumbers channels that nobody touched.
 */

export const CHANNEL_ORDERS = ['active', 'played', 'name', 'hand'] as const;
export type ChannelOrder = (typeof CHANNEL_ORDERS)[number];

/** Channel id to position. */
export type Positions = Readonly<Record<string, number>>;

/** A channel that keeps its place. */
export interface Pin {
  channelId: string;
  side: 'top' | 'bottom';
  /** How many channels without a fixed place are above it, or below for `bottom`. */
  gap: number;
  since: string;
  /** Not a game's channel, so nobody is told and nothing offers to sort it. */
  other?: boolean | undefined;
  /** No card has said so yet. */
  tell?: boolean | undefined;
  /** It changed places with the channel next to it, so it may be the one nobody touched. */
  swapped?: boolean | undefined;
}

/** A change that was sent, or was about to be. */
export interface PendingOrder {
  from: Record<string, number>;
  to: Record<string, number>;
  at: string;
}

const STEP = 16;

const byId = (a: string, b: string): number => a.length - b.length || (a < b ? -1 : Number(a > b));

/** The ids in the order Discord documents: by position, and by id where that is equal. */
export function readOrder(positions: Positions): string[] {
  return Object.keys(positions).sort((a, b) => positions[a]! - positions[b]! || byId(a, b));
}

/** Leaves room between channels. Never 0, because Discord refuses less than that. */
export const spread = (order: readonly string[]): Record<string, number> =>
  Object.fromEntries(order.map((id, i) => [id, (i + 1) * STEP]));

/** Whether the positions already say this, without two channels sharing one. */
export function isInOrder(positions: Positions, order: readonly string[]): boolean {
  return order.every((id, i) => i === 0 || positions[order[i - 1]!]! < positions[id]!);
}

/**
 * Which channels left their place, going from one order to another: those that are not in
 * every longest unchanged sequence. Of two neighbours that swapped, that is both, because
 * nothing says which one was dragged.
 */
export function movedBetween(before: readonly string[], after: readonly string[]): string[] {
  const rank = new Map(before.map((id, i) => [id, i]));
  const common = after.filter((id) => rank.has(id));
  const ranks = common.map((id) => rank.get(id)!);
  const n = ranks.length;
  const ending = Array<number>(n).fill(1);
  const starting = Array<number>(n).fill(1);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) {
      if (ranks[j]! < ranks[i]!) ending[i] = Math.max(ending[i]!, ending[j]! + 1);
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = i + 1; j < n; j++) {
      if (ranks[i]! < ranks[j]!) starting[i] = Math.max(starting[i]!, starting[j]! + 1);
    }
  }
  const longest = Math.max(0, ...ending);
  const inSome = ranks.map((_, i) => ending[i]! + starting[i]! - 1 === longest);
  const at = new Map<number, number>();
  inSome.forEach((is, i) => is && at.set(ending[i]!, (at.get(ending[i]!) ?? 0) + 1));
  return common.filter((_, i) => !inSome[i] || at.get(ending[i]!)! > 1);
}

/** Those that changed places with the channel next to them. Either of the two may have been dragged. */
export function swappedBetween(before: readonly string[], after: readonly string[]): Set<string> {
  const rank = new Map(before.map((id, i) => [id, i]));
  return new Set(
    after.flatMap((id, i) => {
      const next = after[i + 1];
      const isPair = next !== undefined && rank.has(id) && rank.get(next) === rank.get(id)! - 1;
      return isPair ? [id, next] : [];
    }),
  );
}

export interface Verdict {
  /** Channels a person moved, or another bot. */
  moved: string[];
  /** Whether what was sent has arrived. True without a change under way. */
  arrived: boolean;
}

/**
 * Who moved something since `known`. Channels that are only in one of the two were created,
 * deleted, or came from another category, which says nothing about the others.
 */
export function whoMoved(
  known: Positions,
  now: Positions,
  pending: Pick<PendingOrder, 'from' | 'to'> | null,
): Verdict {
  const order = readOrder(now);
  if (pending) {
    const { from, to } = pending;
    const both = order.filter((id) => id in to && id in from);
    if (both.every((id) => now[id] === to[id])) return { moved: [], arrived: true };
    if (both.every((id) => now[id] === to[id] || now[id] === from[id])) {
      return { moved: [], arrived: false };
    }
    const fromTo = new Set(movedBetween(readOrder(to), order));
    const moved = movedBetween(readOrder(from), order).filter((id) => fromTo.has(id));
    const shared = nowShared(now, (id) => id in to && now[id] !== to[id] && now[id] !== from[id]);
    return { moved: order.filter((id) => moved.includes(id) || shared.has(id)), arrived: true };
  }
  const moved = new Set(movedBetween(readOrder(known), order));
  // The bot never sends equal positions, so whoever newly shares one was dragged there. Without
  // this, a drag that ends on such a tie can look like no change at all.
  const shared = nowShared(now, (id) => id in known && known[id] !== now[id]);
  return { moved: order.filter((id) => moved.has(id) || shared.has(id)), arrived: true };
}

/** Channels that share a position with another one, of those that `changed`. */
function nowShared(now: Positions, changed: (id: string) => boolean): Set<string> {
  const count = new Map<number, number>();
  for (const position of Object.values(now)) count.set(position, (count.get(position) ?? 0) + 1);
  return new Set(Object.keys(now).filter((id) => count.get(now[id]!)! > 1 && changed(id)));
}

/**
 * Writes down where channels with a fixed place are, counted in channels without one. So a
 * block of fixed channels at the top closes up when one of them goes.
 */
export function measurePins(
  order: readonly string[],
  fixed: ReadonlyMap<string, Omit<Pin, 'channelId' | 'side' | 'gap'>>,
): Pin[] {
  const free = order.filter((id) => !fixed.has(id)).length;
  let above = 0;
  return order.flatMap((channelId): Pin[] => {
    const pin = fixed.get(channelId);
    if (!pin) {
      above += 1;
      return [];
    }
    const place =
      above === free && above > 0
        ? ({ side: 'bottom', gap: 0 } as const)
        : ({ side: 'top', gap: above } as const);
    return [
      {
        channelId,
        ...place,
        since: pin.since,
        ...(pin.other ? { other: true } : {}),
        ...(pin.tell ? { tell: true } : {}),
        ...(pin.swapped ? { swapped: true } : {}),
      },
    ];
  });
}

/** Puts channels with a fixed place among the others. They never overtake each other. */
export function placePins(
  free: readonly string[],
  pins: readonly Pick<Pin, 'channelId' | 'side' | 'gap'>[],
): string[] {
  const slots = Array.from({ length: free.length + 1 }, (): string[] => []);
  let last = 0;
  for (const { channelId, side, gap } of pins) {
    const at = side === 'top' ? Math.min(gap, free.length) : Math.max(0, free.length - gap);
    last = Math.max(last, at);
    slots[last]!.push(channelId);
  }
  return slots.flatMap((slot, i) => (i < free.length ? [...slot, free[i]!] : slot));
}

// -- Scores -----------------------------------------------------------------------------------

/** Days of messages that count. */
export const MESSAGE_DAYS = 28;
/** More people than this on one day count as this many. */
export const MAX_WRITERS = 3;
const WRITER_WEIGHT = 0.5;
const HALF_LIFE_DAYS = 7;

/**
 * How active a game is: different people who played it this week, and those who wrote in its
 * channel on each of the last days. One person writing on one day is half a player at first.
 *
 * @param days `age` 1 is yesterday
 */
export function activityScore(
  players: number,
  days: readonly { age: number; writers: number }[],
): number {
  const written = days
    .filter((d) => d.age >= 1 && d.age <= MESSAGE_DAYS)
    .reduce(
      (sum, d) => sum + Math.min(MAX_WRITERS, d.writers) * 0.5 ** ((d.age - 1) / HALF_LIFE_DAYS),
      0,
    );
  return players + WRITER_WEIGHT * written;
}

/**
 * The score to sort by. It only follows a clear change, so that channels don't change places
 * every day for next to nothing.
 */
export function nextScore(saved: number | null, fresh: number): number {
  if (fresh < 0.5) return 0;
  if (saved === null) return fresh;
  const change = Math.abs(fresh - saved);
  return change >= 2 && change >= saved * 0.25 ? fresh : saved;
}

export interface SortedGame {
  channelId: string;
  guildGameId: number;
  sortKey: string;
  score: number;
}

/** @param games in the order they have now, which those that are equal keep */
export function sortGames<T extends SortedGame>(games: readonly T[], by: ChannelOrder): T[] {
  if (by === 'hand') return [...games];
  return [...games].sort((a, b) =>
    by === 'name'
      ? compareSortKeys(a.sortKey, b.sortKey) || a.guildGameId - b.guildGameId
      : b.score - a.score,
  );
}

// -- Between the bot's own categories ----------------------------------------------------------

export interface ChainCategory {
  ordinal: number;
  /** Everything in it that stays there: fixed channels, and those that are no game's. */
  staying: number;
}

export interface CategoryMove {
  guildGameId: number;
  toOrdinal: number;
}

/**
 * The moves that make the first category hold the first games, and so on, in the order they
 * have to be made: none goes to a category that is full at that moment. As few channels as
 * possible change category. Empty when there is no free place to begin with.
 *
 * @param categories first to last
 * @param games every game without a fixed place, sorted, with the category it is in
 */
export function planCategoryMoves(
  categories: readonly ChainCategory[],
  games: readonly { guildGameId: number; ordinal: number }[],
  capacity: number,
): CategoryMove[] {
  const count = games.length;
  // best[i]: the least number of moves with the first i games in the categories so far.
  let best = Array<number>(count + 1).fill(Infinity);
  best[0] = 0;
  const cuts: number[][] = [];
  for (const { ordinal, staying } of categories) {
    const room = Math.max(0, capacity - staying);
    const next = Array<number>(count + 1).fill(Infinity);
    const cut = Array<number>(count + 1).fill(0);
    for (let from = 0; from <= count; from++) {
      let cost = best[from]!;
      for (let to = from; cost < Infinity && to <= Math.min(count, from + room); to++) {
        if (to > from && games[to - 1]!.ordinal !== ordinal) cost += 1;
        if (cost < next[to]!) {
          next[to] = cost;
          cut[to] = from;
        }
      }
    }
    best = next;
    cuts.push(cut);
  }
  if (best[count] === Infinity) return [];
  const target = new Map<number, number>();
  for (let c = categories.length - 1, end = count; c >= 0; c--) {
    const from = cuts[c]![end]!;
    for (const game of games.slice(from, end)) target.set(game.guildGameId, categories[c]!.ordinal);
    end = from;
  }

  const at = new Map(games.map((g) => [g.guildGameId, g.ordinal]));
  const held = new Map(
    categories.map((c) => [
      c.ordinal,
      c.staying + games.filter((g) => g.ordinal === c.ordinal).length,
    ]),
  );
  const hasRoom = (ordinal: number): boolean => (held.get(ordinal) ?? 0) < capacity;
  const moves: CategoryMove[] = [];
  const move = (guildGameId: number, toOrdinal: number): void => {
    held.set(at.get(guildGameId)!, held.get(at.get(guildGameId)!)! - 1);
    held.set(toOrdinal, (held.get(toOrdinal) ?? 0) + 1);
    at.set(guildGameId, toOrdinal);
    moves.push({ guildGameId, toOrdinal });
  };
  for (;;) {
    const waiting = games.filter((g) => at.get(g.guildGameId) !== target.get(g.guildGameId));
    if (waiting.length === 0) return moves;
    const direct = waiting.find((g) => hasRoom(target.get(g.guildGameId)!));
    if (direct) {
      move(direct.guildGameId, target.get(direct.guildGameId)!);
      continue;
    }
    // They wait for each other's places. One of those in the way steps aside, if it can.
    const full = target.get(waiting[0]!.guildGameId);
    const inTheWay = waiting.find((g) => at.get(g.guildGameId) === full);
    const aside = categories.find((c) => hasRoom(c.ordinal));
    if (!aside || !inTheWay) return [];
    move(inTheWay.guildGameId, aside.ordinal);
  }
}

// -- Channels a server already has -------------------------------------------------------------

/** A name reduced to its letters and digits, to compare a channel's with a game's. */
export const bareName = (name: string): string =>
  name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');

import type { PlacedBy } from './gameTypes.js';
import { DISCORD_LIMITS } from './limits.js';
import { compareSortKeys, truncate } from './names.js';

/**
 * Which category a game channel goes in, and how a full category splits by letter.
 *
 * Categories of one kind divide the alphabet between them. Each holds the names from its
 * `rangeStart` up to where the next one starts. The archive uses the same rules with its
 * own base name.
 */

export const GAMES_CATEGORY_NAME = 'Games';
export const ARCHIVE_CATEGORY_NAME = 'Archived games';

export interface CategoryState {
  ordinal: number;
  /** Null for the category that starts at the beginning. */
  rangeStart: string | null;
  /** False once a person renamed it. The bot then neither renames nor splits it. */
  managed: boolean;
  /** Every channel in it now, whoever made or placed it. */
  channels: number;
}

export interface PlacedGame {
  guildGameId: number;
  sortKey: string;
  /** The category of this kind it is in now, or null when it is in none of them. */
  ordinal: number | null;
  /** Channels a person placed count towards the 50 and never move. */
  placedBy: PlacedBy;
}

export type CategoryStep =
  | { kind: 'create_category'; ordinal: number; name: string; rangeStart: string | null }
  /** One channel edit that sets the parent. Discord refuses moving two in one request. */
  | { kind: 'move_channel'; guildGameId: number; toOrdinal: number }
  | { kind: 'rename_category'; ordinal: number; name: string }
  /** One request that puts these categories, and the bot's channels in them, in order. */
  | { kind: 'sort'; ordinals: number[] }
  /** Database only. */
  | { kind: 'set_range'; ordinal: number; rangeStart: string | null }
  | { kind: 'delete_category'; ordinal: number };

export interface PlacementPlan {
  /** Where the channel goes once the steps are done. */
  ordinal: number;
  /** Save these with the operation before the first one runs, so a resumed split is the same split. */
  steps: CategoryStep[];
  /** Channels the steps add to the server, for `decideHome`. */
  newCategories: number;
}

const CAPACITY: number = DISCORD_LIMITS.channelsPerCategory;

/** How much less even a split may be if that makes for a shorter label. */
const BALANCE_SLACK = 6;

const compareStarts = (a: string | null, b: string | null): number =>
  a === b ? 0 : a === null ? -1 : b === null ? 1 : compareSortKeys(a, b);

/** In the order they appear in the channel list. */
export function orderCategories<T extends Pick<CategoryState, 'ordinal' | 'rangeStart'>>(
  categories: readonly T[],
): T[] {
  return [...categories].sort(
    (a, b) => compareStarts(a.rangeStart, b.rangeStart) || a.ordinal - b.ordinal,
  );
}

/** The category a name belongs in. Of two that start at the same place, the newer one. */
function categoryFor(
  categories: readonly CategoryState[],
  sortKey: string,
): CategoryState | undefined {
  return (
    orderCategories(categories)
      .filter((c) => compareStarts(c.rangeStart, sortKey) <= 0)
      .at(-1) ?? orderCategories(categories)[0]
  );
}

/** Where a category's names end: the start of the next one, or null for no end. */
function rangeEnd(
  categories: readonly CategoryState[],
  category: Pick<CategoryState, 'rangeStart'>,
): string | null {
  return (
    orderCategories(categories).find((c) => compareStarts(c.rangeStart, category.rangeStart) > 0)
      ?.rangeStart ?? null
  );
}

/**
 * Plans where one channel goes: a new one, a restored one, or one that lost its category.
 *
 * A full category splits first. The upper half moves to a new one, once, at one edit per
 * channel.
 */
export function planPlacement(input: {
  baseName: string;
  categories: readonly CategoryState[];
  /** Every other game channel in these categories. Not the one being placed. */
  games: readonly PlacedGame[];
  sortKey: string;
  /** Channels one category may hold. */
  capacity?: number;
}): PlacementPlan {
  const { baseName, categories, games, sortKey, capacity = CAPACITY } = input;
  const ordinal = Math.max(-1, ...categories.map((c) => c.ordinal)) + 1;
  const target = categoryFor(categories, sortKey);

  if (!target) {
    return {
      ordinal,
      steps: [{ kind: 'create_category', ordinal, name: baseName, rangeStart: null }],
      newCategories: 1,
    };
  }
  if (target.channels < capacity) {
    return { ordinal: target.ordinal, steps: [], newCategories: 0 };
  }

  const movable = target.managed
    ? games
        .filter((g) => g.ordinal === target.ordinal && g.placedBy === 'bot')
        .sort((a, b) => compareSortKeys(a.sortKey, b.sortKey) || a.guildGameId - b.guildGameId)
    : [];
  const split = chooseSplit(
    [...movable.map((g) => g.sortKey), sortKey].sort(compareSortKeys),
    Math.max(0, target.channels - movable.length),
    capacity,
  );
  // With no useful split a new category takes over the range, and the old one keeps what
  // it can't give away.
  const rangeStart = split ?? target.rangeStart;
  const moves =
    split === null && movable.length < target.channels
      ? movable
      : movable.filter((g) => split !== null && compareSortKeys(g.sortKey, split) >= 0);

  const after: CategoryState[] = [
    ...categories,
    { ordinal, rangeStart, managed: true, channels: 0 },
  ];
  const keys = [...games.map((g) => g.sortKey), sortKey];
  const steps: CategoryStep[] = [
    {
      kind: 'create_category',
      ordinal,
      name: categoryName(baseName, after, ordinal, keys),
      rangeStart,
    },
    ...moves.map((g) => ({
      kind: 'move_channel' as const,
      guildGameId: g.guildGameId,
      toOrdinal: ordinal,
    })),
    ...renames(baseName, categories, after, keys),
    { kind: 'sort', ordinals: [target.ordinal, ordinal] },
  ];
  return {
    ordinal: categoryFor(after, sortKey)!.ordinal,
    steps,
    newCategories: 1,
  };
}

/**
 * Where to cut a sorted list of names, as the first letters of the upper part, or null
 * when no cut helps.
 *
 * Takes the shortest letters whose best cut is nearly as even as any cut could be. So
 * one letter where that works, and "can" where fifty names start with C.
 *
 * @param fixed channels that stay in the lower part whatever happens
 */
function chooseSplit(keys: readonly string[], fixed: number, capacity: number): string | null {
  const cuts: { start: string; length: number; cost: number }[] = [];
  for (let lower = 1; lower < keys.length; lower++) {
    const above = [...keys[lower]!];
    const below = [...keys[lower - 1]!];
    let same = 0;
    while (same < above.length && above[same] === below[same]) same++;
    if (same === above.length) continue;
    let length = same + 1;
    while (above[length - 1] === ' ' && length < above.length) length++;
    const cost = Math.max(fixed + lower, keys.length - lower);
    if (cost <= capacity) cuts.push({ start: above.slice(0, length).join(''), length, cost });
  }
  const ideal = Math.min(...cuts.map((c) => c.cost));
  // Giving everything away beats every cut when the fixed channels fill most of it.
  if (cuts.length === 0 || (fixed > 0 && Math.max(fixed, keys.length) < ideal)) return null;
  return cuts
    .filter((c) => c.cost <= ideal + BALANCE_SLACK)
    .sort((a, b) => a.length - b.length || a.cost - b.cost)[0]!.start;
}

/**
 * The next channel that is in the wrong category, or null. Place it with
 * {@link planPlacement}, then ask again. This finishes an interrupted split and gathers
 * channels whose category a person deleted.
 */
export function nextMisplaced(
  categories: readonly CategoryState[],
  games: readonly PlacedGame[],
): PlacedGame | null {
  const byOrdinal = new Map(categories.map((c) => [c.ordinal, c]));
  return (
    games.find((g) => {
      if (g.placedBy === 'person') return false;
      const home = g.ordinal === null ? undefined : byOrdinal.get(g.ordinal);
      if (!home) return true;
      const end = rangeEnd(categories, home);
      return (
        compareStarts(home.rangeStart, g.sortKey) > 0 ||
        (end !== null && compareSortKeys(g.sortKey, end) >= 0)
      );
    }) ?? null
  );
}

/**
 * Deletes the categories of the bot's that hold nothing, and gives their range to a
 * neighbour. Half-empty ones are never joined up: members only see categories with a
 * channel of theirs, so it would be a lot of moving for little.
 */
export function planEmptyCategories(input: {
  baseName: string;
  categories: readonly CategoryState[];
  games: readonly PlacedGame[];
}): CategoryStep[] {
  const { baseName, categories } = input;
  const empty = categories.filter((c) => c.managed && c.channels === 0);
  if (empty.length === 0) return [];
  const kept = orderCategories(categories.filter((c) => !empty.includes(c)));
  const steps: CategoryStep[] = [];
  const after = kept.map((c, i) => {
    if (i > 0 || c.rangeStart === null) return c;
    steps.push({ kind: 'set_range', ordinal: c.ordinal, rangeStart: null });
    return { ...c, rangeStart: null };
  });
  const keys = input.games.map((g) => g.sortKey);
  return [
    ...steps,
    ...empty.map((c) => ({ kind: 'delete_category' as const, ordinal: c.ordinal })),
    ...renames(baseName, categories, after, keys),
  ];
}

function renames(
  baseName: string,
  before: readonly CategoryState[],
  after: readonly CategoryState[],
  keys: readonly string[],
): CategoryStep[] {
  return orderCategories(after).flatMap((c) => {
    if (!c.managed || !before.some((b) => b.ordinal === c.ordinal)) return [];
    const name = categoryName(baseName, after, c.ordinal, keys);
    return name === categoryName(baseName, before, c.ordinal, keys)
      ? []
      : [{ kind: 'rename_category' as const, ordinal: c.ordinal, name }];
  });
}

/**
 * A category's name: "Games" while it holds everything, otherwise "Games A–L".
 *
 * The letters say which names belong there and not which are there, so the name stays
 * right as games come and go.
 *
 * @param keys sort keys of all games, for ranges outside the Latin alphabet, which have
 *   no fixed end
 */
export function categoryName(
  baseName: string,
  categories: readonly CategoryState[],
  ordinal: number,
  keys: readonly string[],
): string {
  const category = categories.find((c) => c.ordinal === ordinal);
  if (!category) return baseName;
  const start = category.rangeStart;
  const end = rangeEnd(categories, category);
  if (start === null && end === null) return baseName;

  const last = keys
    .filter((k) => compareStarts(start, k) <= 0 && (end === null || compareSortKeys(k, end) < 0))
    .sort(compareSortKeys)
    .at(-1);
  const to = end === null ? lastLetter(start, last) : lettersBefore(end, start, last);
  const from = start ?? (/^\d/.test(to) ? '0' : 'a');
  const label = from === to ? show(from) : `${show(from)}–${show(to)}`;
  return `${baseName} ${label}`;
}

const isLatin = (text: string): boolean => /^[!-~]/.test(text);

function lastLetter(start: string | null, last: string | undefined): string {
  if (start === null || isLatin(start)) return 'z';
  return last ? [...last][0]! : start;
}

/** The highest letters that still sort before `end`, at least as high as `start`. */
function lettersBefore(end: string, start: string | null, last: string | undefined): string {
  const letters = [...end];
  const tail = letters.pop()!;
  const head = letters.join('');
  if (!isLatin(tail) && tail !== ' ') {
    return last && !isLatin(last) ? [...last].slice(0, letters.length + 1).join('') : 'z';
  }
  if (/[b-z1-9]/.test(tail)) return head + String.fromCharCode(tail.charCodeAt(0) - 1);
  if (head === '') return tail === 'a' ? '9' : '0';
  // Nothing sorts between "c" and "ca" but a bare "c", so say B. Unless it starts at C.
  const shorter = lettersBefore(head, start, last);
  return start !== null && compareSortKeys(shorter, start) < 0 ? head : shorter;
}

function show(letters: string): string {
  const [first = '', ...rest] = [...letters];
  return truncate(first.toUpperCase() + rest.join(''), 30);
}

export interface PositionedChannel {
  id: string;
  parentId: string | null;
  isCategory: boolean;
  position: number;
}

/**
 * The positions to send so that these categories stand together in order, and the games in
 * them by name. Empty when nothing is out of place.
 *
 * Everything else keeps its place: other categories keep their order, and a person's channel
 * among the games keeps its slot. Discord counts positions inside each category and orders
 * equal ones by id.
 *
 * @param categoryIds the bot's categories, in the order they should have
 * @param games only channels the bot placed
 */
export function planPositions(
  channels: readonly PositionedChannel[],
  categoryIds: readonly string[],
  games: readonly { channelId: string; sortKey: string }[],
): { id: string; position: number }[] {
  const inOrder = (list: PositionedChannel[]) =>
    list.sort((a, b) => a.position - b.position || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  const moves = (now: PositionedChannel[], wanted: PositionedChannel[]) =>
    wanted.every((c, i) => c === now[i])
      ? []
      : wanted.flatMap((c, position) => (c.position === position ? [] : [{ id: c.id, position }]));

  const all = inOrder(channels.filter((c) => c.isCategory));
  const ours = categoryIds.flatMap((id) => all.find((c) => c.id === id) ?? []);
  const first = all.findIndex((c) => ours.includes(c));
  const wanted = all.filter((c) => !ours.includes(c));
  wanted.splice(Math.max(0, first), 0, ...ours);
  const result = moves(all, wanted);

  const keys = new Map(games.map((g) => [g.channelId, g.sortKey]));
  for (const category of ours) {
    const children = inOrder(channels.filter((c) => c.parentId === category.id));
    const sorted = children
      .filter((c) => keys.has(c.id))
      .sort((a, b) => compareSortKeys(keys.get(a.id)!, keys.get(b.id)!));
    let next = 0;
    result.push(
      ...moves(
        children,
        children.map((c) => (keys.has(c.id) ? sorted[next++]! : c)),
      ),
    );
  }
  return result;
}

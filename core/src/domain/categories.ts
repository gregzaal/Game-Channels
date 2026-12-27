import type { PlacedBy } from './gameTypes.js';
import { DISCORD_LIMITS } from './limits.js';

/**
 * Which category a game channel goes in. New channels go to the first category with room, and
 * a full one gets another beside it. Nothing that has a place is moved, because people arrange
 * their channels by hand. The archive uses the same rules with its own base name.
 */

export const GAMES_CATEGORY_NAME = 'Games';
export const ARCHIVE_CATEGORY_NAME = 'Archived games';

export interface CategoryState {
  /** They appear in this order. */
  ordinal: number;
  /** False once a person renamed it. The bot then never deletes it. */
  managed: boolean;
  /** Every channel in it now, whoever made or placed it. */
  channels: number;
}

export type CategoryStep =
  | { kind: 'create_category'; ordinal: number; name: string }
  /**
   * Sets the parent. The channel goes last in it, or, when it goes from one of the bot's
   * categories to another to be sorted, wherever Discord puts it for the moment.
   */
  | { kind: 'move_channel'; guildGameId: number; toOrdinal: number; between?: boolean }
  /** Puts the bot's categories one after the other. What is in them stays as it is. */
  | { kind: 'sort' }
  | { kind: 'delete_category'; ordinal: number };

export interface PlacementPlan {
  /** Where the channel goes once the steps are done. */
  ordinal: number;
  /** Save these with the operation before the first one runs, so a resumed one does the same. */
  steps: CategoryStep[];
  /** Channels the steps add to the server, for `decideHome`. */
  newCategories: number;
}

const CAPACITY: number = DISCORD_LIMITS.channelsPerCategory;

/** In the order they appear in the channel list. */
export function orderCategories<T extends Pick<CategoryState, 'ordinal'>>(
  categories: readonly T[],
): T[] {
  return [...categories].sort((a, b) => a.ordinal - b.ordinal);
}

/** Plans where one channel goes: a new one, a restored one, or one that lost its category. */
export function planPlacement(input: {
  baseName: string;
  categories: readonly CategoryState[];
  /** Channels one category may hold. */
  capacity?: number;
}): PlacementPlan {
  const { baseName, categories, capacity = CAPACITY } = input;
  const target = orderCategories(categories).find((c) => c.channels < capacity);
  if (target) return { ordinal: target.ordinal, steps: [], newCategories: 0 };

  const ordinal = Math.max(-1, ...categories.map((c) => c.ordinal)) + 1;
  const name = ordinal === 0 ? baseName : `${baseName} ${ordinal + 1}`;
  return {
    ordinal,
    steps: [
      { kind: 'create_category', ordinal, name },
      ...(categories.length > 0 ? [{ kind: 'sort' as const }] : []),
    ],
    newCategories: 1,
  };
}

/**
 * Whether a channel has to go back in one of these categories. A category that isn't the bot's
 * is as good as any: a person chose it, or it was the bot's until another one was chosen for
 * new games. Place it with {@link planPlacement}.
 */
export function isMisplaced(
  game: {
    placedBy: PlacedBy;
    /** The category it is in, and the one it was in when somebody last looked. */
    parentId: string | null;
    savedParentId: string | null;
  },
  known: {
    /** Of the kind it belongs in. */
    ours: ReadonlySet<string>;
    archives: ReadonlySet<string>;
    /** Every category in the server. */
    all: ReadonlySet<string>;
    isArchive: boolean;
  },
): boolean {
  const { placedBy, parentId, savedParentId } = game;
  const byBot = placedBy === 'bot';
  if (parentId !== null) {
    // An archive goes to the others, and what is back has no place among them.
    return byBot && (known.isArchive ? !known.ours.has(parentId) : known.archives.has(parentId));
  }
  // Deleting a category moves its channels out of it, and nobody chose that for them.
  return savedParentId === null ? byBot : !known.all.has(savedParentId);
}

/**
 * Deletes the categories of the bot's that hold nothing. Half-empty ones are never joined up:
 * members only see categories with a channel of theirs, so it would be a lot of moving for little.
 */
export function planEmptyCategories(categories: readonly CategoryState[]): CategoryStep[] {
  return orderCategories(categories)
    .filter((c) => c.managed && c.channels === 0)
    .map((c) => ({ kind: 'delete_category', ordinal: c.ordinal }));
}

export interface PositionedChannel {
  id: string;
  parentId: string | null;
  isCategory: boolean;
  position: number;
}

/**
 * The positions to send so that these categories stand together in order. Empty when nothing is
 * out of place. Other categories keep their order, and no channel in a category is touched.
 * Discord orders equal positions by id.
 *
 * @param categoryIds the bot's categories, in the order they should have
 */
export function planPositions(
  channels: readonly PositionedChannel[],
  categoryIds: readonly string[],
): { id: string; position: number }[] {
  const all = channels
    .filter((c) => c.isCategory)
    .sort((a, b) => a.position - b.position || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  const ours = categoryIds.flatMap((id) => all.find((c) => c.id === id) ?? []);
  const first = all.findIndex((c) => ours.includes(c));
  const wanted = all.filter((c) => !ours.includes(c));
  wanted.splice(Math.max(0, first), 0, ...ours);
  return wanted.every((c, i) => c === all[i])
    ? []
    : wanted.flatMap((c, position) => (c.position === position ? [] : [{ id: c.id, position }]));
}

/**
 * The position that puts a channel last in its category, or null when it is last already.
 */
export function lastPosition(
  channels: readonly PositionedChannel[],
  channelId: string,
): number | null {
  const channel = channels.find((c) => c.id === channelId);
  if (!channel?.parentId) return null;
  const others = channels.filter((c) => c.parentId === channel.parentId && c.id !== channelId);
  const last = Math.max(-1, ...others.map((c) => c.position));
  return channel.position > last ? null : last + 1;
}

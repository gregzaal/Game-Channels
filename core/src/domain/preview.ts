import { isTracked, type Tracking } from './eligibility.js';
import { compareSortKeys, gameSortKey } from './names.js';

/** Options in one Discord select menu. */
export const MAX_PREVIEW_OPTIONS = 25;

export interface PreviewSighting {
  gameId: number;
  name: string;
  userId: string;
  /** Null when not known. That person is then not counted in a role-limited server. */
  memberRoleIds: readonly string[] | null;
}

export interface PreviewInput {
  /** Who is playing what right now: games only, no bots and nobody who opted out. */
  playing: Iterable<PreviewSighting>;
  /** The catalogue's common games. */
  common: Iterable<{ gameId: number; name: string; rank: number }>;
  threshold: number;
  tracking: Tracking;
  /**
   * What the admin has ticked, once they have changed anything. Null until then, and the
   * threshold decides. Survives a change of threshold or roles.
   */
  chosen: ReadonlySet<number> | null;
}

export interface PreviewOption {
  gameId: number;
  name: string;
  ticked: boolean;
}

export interface Preview {
  /** Being played here right now, most players first. */
  playing: (PreviewOption & { players: number })[];
  /** Games being played before the list was cut to 25. */
  playingTotal: number;
  /** Common games nobody here is playing. */
  common: PreviewOption[];
}

/**
 * The games offered before a server switches on.
 *
 * Only a game that meets the server's own threshold right now starts out ticked. The rest
 * are there for an admin who wants more. A game the admin ticked always stays on the list.
 */
export function planPreview(input: PreviewInput): Preview {
  const { chosen, threshold } = input;
  const seen = new Map<number, { name: string; people: Set<string> }>();
  for (const sighting of input.playing) {
    if (isTracked(input.tracking, sighting.memberRoleIds) !== 'yes') continue;
    const entry = seen.get(sighting.gameId) ?? { name: sighting.name, people: new Set() };
    entry.people.add(sighting.userId);
    seen.set(sighting.gameId, entry);
  }

  const all = [...seen]
    .map(([gameId, { name, people }]) => ({
      gameId,
      name,
      players: people.size,
      ticked: chosen ? chosen.has(gameId) : people.size >= threshold,
    }))
    .sort((a, b) => b.players - a.players || byName(a, b));
  const kept = new Set(
    [...all].sort((a, b) => Number(b.ticked) - Number(a.ticked)).slice(0, MAX_PREVIEW_OPTIONS),
  );

  const common = [...input.common]
    .filter((g) => !seen.has(g.gameId))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, MAX_PREVIEW_OPTIONS)
    .map(({ gameId, name }) => ({ gameId, name, ticked: chosen?.has(gameId) ?? false }));

  return { playing: all.filter((g) => kept.has(g)), playingTotal: all.length, common };
}

const byName = (a: { name: string }, b: { name: string }): number =>
  compareSortKeys(gameSortKey(a.name), gameSortKey(b.name));

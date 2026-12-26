import type { GameKind, MatchDisposition } from './gameTypes.js';
import { cleanGameName, gameSortKey, normaliseGameName } from './names.js';

/** Whether a Discord activity type means a game. Only 0, Playing, does. */
export function isGameActivity(type: number): boolean {
  return type === 0;
}

/**
 * Application ids that report many different games, because the id belongs to the console
 * and not to the game: Xbox and PlayStation.
 */
export const SHARED_APPLICATION_IDS: ReadonlySet<string> = new Set([
  '438122941302046720',
  '1008890872156405890',
]);

const VARIANT_SUFFIX =
  /[\s:,([-]*\b(?:(?:open|closed|public|technical|network)[\s-]+(?:alpha|beta|test|playtest)(?:[\s-]+(?:server|realm|client|branch))?|pre-?alpha|beta|play-?test|demo|test[\s-]+(?:server|realm|client)|ptr|pts|experimental(?:[\s-]+(?:branch|server))?)(?:[\s-]+\d{1,2})?[\s)\]]*$/iu;

/**
 * The game a beta, demo or playtest belongs to, or null for a name that isn't one.
 *
 * A lone "Alpha" is not on the list, because it ends real titles such as "Street Fighter
 * Alpha".
 */
export function baseGameName(name: string): string | null {
  let base = name.trimEnd();
  for (;;) {
    const next = base.replace(VARIANT_SUFFIX, '').trimEnd();
    if (next === base) break;
    if (!/[\p{L}\p{N}]/u.test(next)) return null;
    base = next;
  }
  return base === name.trimEnd() ? null : base;
}

const words = (name: string): string[] =>
  gameSortKey(name)
    .replace(/^!/, '')
    .split(' ')
    .filter((w) => w !== '');

const FILLER = new Set(['the', 'and', 'for', 'game', 'edition', 'online']);
const NUMBER = /^(?:\d+|i{2,3}|iv|vi{0,3}|ix|x)$/;

/**
 * Whether two names under one application id can be the same game under a new name.
 *
 * An id is no proof by itself: consoles, launchers and presence tools send one id for
 * every game. A wrong "yes" silently puts people in the wrong channel, while a wrong "no"
 * makes a second game that an admin can merge, so this asks for a word in common and for
 * the same number in both.
 */
export function plausiblySameGame(a: string, b: string): boolean {
  const left = words(a);
  const right = words(b);
  const numbers = (list: string[]) =>
    list
      .filter((w) => NUMBER.test(w))
      .sort()
      .join();
  if (numbers(left) !== numbers(right)) return false;
  const shared = new Set(right.filter((w) => [...w].length >= 3 && !FILLER.has(w)));
  return left.some((w) => shared.has(w)) || left.join('') === right.join('');
}

export interface CatalogueGame {
  id: number;
  name: string;
  kind: GameKind;
}

/** The global catalogue, as the bot holds it in memory. */
export interface CatalogueLookup {
  byName(normName: string): CatalogueGame | undefined;
  byApplicationId(applicationId: string): CatalogueGame | undefined;
}

export interface GuildMatch {
  disposition: MatchDisposition;
  guildGameId: number | null;
}

/** One server's rows in `guild_game_matches`. */
export interface GuildMatchLookup {
  get(gameId: number): GuildMatch | undefined;
}

export interface ReportedActivity {
  type: number;
  name: string;
  applicationId?: string | null | undefined;
}

export interface NewCatalogueGame {
  name: string;
  normName: string;
  /** Store this id with the game, or null when the id proves nothing. */
  applicationId: string | null;
}

export type Learned =
  | { kind: 'name'; gameId: number; normName: string; name: string }
  | { kind: 'application_id'; gameId: number; applicationId: string };

export type Resolution =
  /** Not a game, or not wanted here. Never stored or counted. */
  | { kind: 'drop'; reason: 'activity_type' | 'no_name' | 'app' | 'ignored' | 'never_suggest' }
  /** Not in the catalogue. Add these, then resolve the same activity again. */
  | { kind: 'create'; games: NewCatalogueGame[] }
  | {
      kind: 'game';
      /** What the sighting counts for. */
      gameId: number;
      /** The server's game, or null when it has none yet. */
      guildGameId: number | null;
      /** Facts to add to the catalogue, so the next sighting is recognised sooner. */
      learn: Learned[];
      /**
       * Set when a beta or demo was counted for its base game and the server hasn't
       * recorded that. If `guildGameId` is set, store the match and post the card with
       * Undo. Undo stores `separate` for this id.
       */
      newAlias: { gameId: number; name: string } | null;
    };

/**
 * Turns what Discord reports into a game.
 *
 * A server's own decision about either candidate comes first. Then a name the catalogue
 * knows, then a known application id. The name goes before the id because one id can cover
 * several known games, as a launcher's does, and the id still catches the case it is good
 * for: a known game reporting a name nobody has seen.
 */
export function resolveActivity(
  activity: ReportedActivity,
  catalogue: CatalogueLookup,
  guild: GuildMatchLookup,
): Resolution {
  if (!isGameActivity(activity.type)) return { kind: 'drop', reason: 'activity_type' };
  const name = cleanGameName(activity.name);
  const normName = name === null ? '' : normaliseGameName(name);
  if (name === null || normName === '') return { kind: 'drop', reason: 'no_name' };

  const applicationId =
    activity.applicationId && !SHARED_APPLICATION_IDS.has(activity.applicationId)
      ? activity.applicationId
      : null;
  const named = catalogue.byName(normName);
  const identified = applicationId ? catalogue.byApplicationId(applicationId) : undefined;
  const sameApp = identified && plausiblySameGame(name, identified.name) ? identified : undefined;

  const base = baseGameName(name);
  if (!named && base !== null) {
    const missing: NewCatalogueGame[] = [{ name, normName, applicationId: null }];
    const baseNorm = normaliseGameName(base);
    if (!catalogue.byName(baseNorm)) {
      missing.unshift({ name: base, normName: baseNorm, applicationId: null });
    }
    return { kind: 'create', games: missing };
  }

  const candidates = [named, sameApp].filter((g) => g !== undefined);
  const game = candidates.find((g) => guild.get(g.id) !== undefined) ?? candidates[0];
  if (!game) {
    return {
      kind: 'create',
      games: [{ name, normName, applicationId: identified ? null : applicationId }],
    };
  }

  const learn: Learned[] = [];
  if (!named) learn.push({ kind: 'name', gameId: game.id, normName, name });
  if (applicationId && !identified && base === null) {
    learn.push({ kind: 'application_id', gameId: game.id, applicationId });
  }

  const own = guild.get(game.id);
  // Only a variant with an entry of its own. One the seed lists under its base game has
  // resolved to that game already.
  if (!own && base !== null && normaliseGameName(game.name) === normName) {
    const baseNorm = normaliseGameName(base);
    const baseGame = catalogue.byName(baseNorm);
    if (!baseGame) {
      return {
        kind: 'create',
        games: [{ name: base, normName: baseNorm, applicationId: null }],
      };
    }
    return decide(baseGame, guild.get(baseGame.id), learn, { gameId: game.id, name });
  }
  return decide(game, own, learn, null);
}

function decide(
  game: CatalogueGame,
  match: GuildMatch | undefined,
  learn: Learned[],
  newAlias: { gameId: number; name: string } | null,
): Resolution {
  if (match?.disposition === 'ignore') return { kind: 'drop', reason: 'ignored' };
  if (match?.disposition === 'never_suggest') return { kind: 'drop', reason: 'never_suggest' };
  // An app counts only where an admin gave it a channel.
  if (game.kind === 'app' && match?.disposition !== 'match') {
    return { kind: 'drop', reason: 'app' };
  }
  return {
    kind: 'game',
    gameId: game.id,
    guildGameId: match?.guildGameId ?? null,
    learn,
    newAlias,
  };
}

/**
 * Whether to offer two of a server's games as a merge: the same words with different
 * spacing or punctuation, a beta or demo of the other, or at least two words in common and
 * one word apart.
 *
 * Never two that differ by a number, such as "Modern Warfare II" and "III".
 */
export function looksLikeSameGame(a: string, b: string): boolean {
  const left = words(baseGameName(a) ?? a);
  const right = words(baseGameName(b) ?? b);
  if (left.join('') === right.join('')) return left.length > 0;
  if (Math.abs(left.length - right.length) > 1) return false;

  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  let end = 0;
  while (
    end < left.length - start &&
    end < right.length - start &&
    left[left.length - 1 - end] === right[right.length - 1 - end]
  ) {
    end++;
  }
  const differ = [
    ...left.slice(start, left.length - end),
    ...right.slice(start, right.length - end),
  ];
  if (differ.some((w) => /\d|^[ivx]+$/.test(w))) return false;
  const apart = Math.max(left.length, right.length) - start - end;
  return apart === 1 && start + end >= 2;
}

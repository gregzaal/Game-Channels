/**
 * Game names, which are untrusted: any program can report any text as the game it is.
 *
 * A name takes several forms, and mixing them up is a bug:
 *
 *  - `cleanGameName` is run once, where a name enters the bot. Everything else expects
 *    its result.
 *  - `normaliseGameName` is for comparing. Never shown.
 *  - `gameSortKey` is for ordering and for choosing a category. Never shown.
 *  - `markdownGameName` is for putting a name in message text.
 *  - `channelSlug` and `roleName` name things in Discord.
 *
 * Buttons, select options and modal titles don't render markdown, so they take the
 * clean name as it is.
 */

/** Longest name kept. Discord allows 128 in an activity and 100 in most places we show one. */
export const MAX_GAME_NAME = 100;

const TRADEMARKS = /[®™©℠]|\((?:tm|r|c)\)/giu;
/** Controls, line and paragraph separators, and characters that are invisible or reorder text. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\u115f\u1160\u3164\uffa0\u2800]/gu;
/** Mentions of people, roles, channels, commands, custom emoji and timestamps. */
const DISCORD_TOKEN = /<(?:@[!&]?|#)\d+>|<a?:\w+:\d+>|<t:-?\d+(?::\w)?>|<\/[^:>]+:\d+>|<id:\w+>/gu;
/**
 * Anything with "://", whatever is in front of it, because apps also link an address glued to
 * a digit or an accented letter. Invites work without it.
 */
const LINK = /[a-z0-9+.-]*:\/\/\S*|\bwww\.\S+|discord(?:app)?\.(?:gg|com)\/\S*/giu;
/** Piled up marks draw over the lines around them. No language needs more than three. */
const EXTRA_MARKS = /(\p{M}{3})\p{M}+/gu;
const COMBINING_LATIN = /[\u0300-\u036f]/gu;

/** Cuts by whole characters, so an emoji or a rare letter is never split in half. */
export function truncate(text: string, max: number, ellipsis = ''): string {
  if (text.length <= max) return text;
  let out = '';
  for (const char of text) {
    if (out.length + char.length + ellipsis.length > max) break;
    out += char;
  }
  return out.trimEnd() + ellipsis;
}

/**
 * The name to store and show, or null when nothing readable is left.
 *
 * Takes out trademark signs, mentions, links, invisible characters and piled up marks. The
 * spelling is otherwise the game's own. A clean name stays as it is when cleaned again.
 */
export function cleanGameName(raw: string): string | null {
  let name = raw;
  // Everything is repeated, because removing one thing can join the halves of another. This
  // ends, since each round but the last takes something out.
  for (let before; before !== name; ) {
    before = name;
    name = cleanOnce(name);
  }
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(name) ? name : null;
}

function cleanOnce(raw: string): string {
  const name = raw
    .normalize('NFC')
    .replace(/[\t\n\r]/g, ' ')
    .replace(INVISIBLE, '')
    .replace(TRADEMARKS, '')
    .replace(DISCORD_TOKEN, ' ')
    .replace(LINK, ' ')
    .replace(/@(?=everyone|here)/giu, '')
    .replace(EXTRA_MARKS, '$1')
    .replace(/\s+/gu, ' ')
    .trim()
    // "Foo™ : Bar" leaves a gap that was never in the title.
    .replace(/ +(?=[:,])/g, '');
  return truncate(name, MAX_GAME_NAME);
}

/**
 * The form names are compared in. Two names that differ only by case, spacing,
 * trademark signs, the style of quotes, or a colon or dash give the same result:
 * "Counter-Strike: Global Offensive" is also written "Counter Strike Global Offensive".
 *
 * Other punctuation is kept, and so are numbers: "Overwatch" and "Overwatch 2" are
 * different games. Returns an empty string when there is nothing to compare.
 */
export function normaliseGameName(raw: string): string {
  const name = foldGameName(raw);
  const joined = name
    .replace(/[:-]/g, ' ')
    .replace(/ +/g, ' ')
    .replace(/ +(?=,)/g, '')
    .trim();
  // A name of nothing but dashes still has to be told apart from no name.
  return joined || name;
}

function foldGameName(raw: string): string {
  return (
    raw
      // Before NFKC, which would turn ™ into the letters "TM".
      .replace(TRADEMARKS, '')
      .normalize('NFKC')
      .replace(/[\t\n\r]/g, ' ')
      .replace(INVISIBLE, '')
      .toLowerCase()
      // Lower-casing İ leaves a combining dot behind.
      .normalize('NFKC')
      .replace(/[‘’‚‛`´′ʼ]/gu, "'")
      .replace(/[“”„‟″«»]/gu, '"')
      .replace(/[\p{Pd}−]/gu, '-')
      .replace(/\s+/gu, ' ')
      .replace(/ +(?=[:,])/g, '')
      .trim()
  );
}

/** Latin letters that have no accent to strip but should still sort with their base letter. */
const LATIN_FOLDS: Record<string, string> = {
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ð: 'd',
  þ: 'th',
  ı: 'i',
};

/**
 * What a game is ordered by. Compare two with {@link compareSortKeys}.
 *
 * Symbols come first, then digits, then Latin letters without their accents, then other
 * scripts in Unicode order. Punctuation inside a name counts as a space.
 */
export function gameSortKey(name: string): string {
  const base = foldGameName(name)
    .normalize('NFD')
    .replace(COMBINING_LATIN, '')
    .normalize('NFC')
    .replace(/[ßæœøłđðþı]/gu, (c) => LATIN_FOLDS[c] ?? c);
  const words = base
    .replace(/'/g, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
  // A leading "!" keeps names that start with a symbol, or hold nothing else, at the front.
  return /^[\p{L}\p{N}]/u.test(base) ? words : `!${words}`;
}

/** Orders by code point. `<` compares UTF-16 units, which puts rare characters elsewhere. */
export function compareSortKeys(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const diff = left[i]!.codePointAt(0)! - right[i]!.codePointAt(0)!;
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

/** Discord's own limit on a channel's name. */
export const MAX_CHANNEL_NAME = 100;

/**
 * A text channel's name. Keeps letters of every script. A title with none, such as
 * "!!!", becomes `game-<id>`.
 */
export function channelSlug(name: string, id: number): string {
  const slug = normaliseGameName(name)
    .replace(/['"]/g, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '-')
    .replace(/^[-\p{M}]+/u, '');
  return truncate(slug, MAX_CHANNEL_NAME).replace(/-+$/, '') || `game-${id}`;
}

/** The role for a large game. Takes a clean name. */
export function roleName(name: string): string {
  return truncate(name, 100);
}

/**
 * A clean name, safe inside message text. Discord drops a backslash before any symbol,
 * so the reader sees the name exactly as it is spelled.
 */
export function markdownGameName(name: string): string {
  return name
    .replace(/[\\*_~`|[\]()<>@]/g, '\\$&')
    .replace(/^([#+-])/, '\\$1')
    .replace(/^(\d+)([.)])/, '$1\\$2');
}

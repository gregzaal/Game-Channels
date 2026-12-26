import { gameSortKey } from './names.js';

/** A name prepared for {@link nameMatch}: small letters without accents or punctuation. */
export function searchKey(name: string): string {
  return gameSortKey(name).replace(/^!/, '');
}

const compact = (key: string): string => key.replaceAll(' ', '');

/** "counter strike 2" gives "cs2", and "baldurs gate 3" gives "bg3". */
const initials = (key: string): string =>
  key
    .split(' ')
    .map((word) => (/^\d/.test(word) ? word : ([...word][0] ?? '')))
    .join('');

/** How many mistakes are forgiven in something this long. */
const allowance = (length: number): number =>
  length < 4 ? 0 : length < 8 ? 1 : length < 12 ? 2 : 3;

/**
 * How well what someone typed fits a name, both from {@link searchKey}. 0 is the same name,
 * higher is worse, and null is no match.
 */
export function nameMatch(query: string, name: string): number | null {
  if (query === name) return 0;
  const typed = compact(query);
  const whole = compact(name);
  if (!typed) return null;
  if (typed === whole) return 0;
  if (whole.startsWith(typed)) return 1;
  const words = name.split(' ');
  if (query.split(' ').every((part) => words.some((word) => word.startsWith(part)))) return 2;
  if (typed.length > 1 && initials(name).startsWith(typed)) return 3;
  if (whole.includes(typed)) return 4;
  const allowed = allowance(typed.length);
  if (allowed === 0) return null;
  let best = Infinity;
  for (let start = 0; start < words.length; start += 1) {
    best = Math.min(best, distanceToStart(typed, words.slice(start).join(''), allowed));
  }
  return best <= allowed ? 4 + best : null;
}

/**
 * Fewest single letter changes that turn `typed` into the start of `text`. Swapping two
 * neighbours counts as one.
 */
function distanceToStart(typed: string, text: string, max: number): number {
  const end = Math.min(text.length, typed.length + max);
  let beforeLast: number[] = [];
  let last = Array.from({ length: end + 1 }, (_, j) => j);
  for (let i = 1; i <= typed.length; i += 1) {
    const now = [i];
    for (let j = 1; j <= end; j += 1) {
      const same = typed[i - 1] === text[j - 1];
      let cost = Math.min(last[j]! + 1, now[j - 1]! + 1, last[j - 1]! + (same ? 0 : 1));
      if (i > 1 && j > 1 && typed[i - 1] === text[j - 2] && typed[i - 2] === text[j - 1]) {
        cost = Math.min(cost, beforeLast[j - 2]! + 1);
      }
      now.push(cost);
    }
    if (Math.min(...now) > max) return Infinity;
    beforeLast = last;
    last = now;
  }
  return Math.min(...last);
}

export interface Found<T> {
  item: T;
  /** See {@link nameMatch}. */
  match: number;
}

/**
 * Finds items by name, best first. Equally good ones keep the order they came in, and an
 * empty query returns all of them.
 */
export function searchByName<T>(
  typed: string,
  items: Iterable<T>,
  nameOf: (item: T) => string,
): Found<T>[] {
  const query = searchKey(typed);
  const found: Found<T>[] = [];
  for (const item of items) {
    const match = query ? nameMatch(query, searchKey(nameOf(item))) : 0;
    if (match !== null) found.push({ item, match });
  }
  return found.sort((a, b) => a.match - b.match);
}

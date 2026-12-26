import { cleanGameName, markdownGameName, truncate } from '@game-channels/core';

/** Most characters of text Discord accepts in one message. */
export const MAX_TEXT = 4000;

/** A game's name for buttons, options and titles, which show markdown as typed. */
export const plainName = (name: string, max = 100): string =>
  truncate(cleanGameName(name) ?? 'Unnamed game', max, '…');

/** A game's name inside message text. */
export const mdName = (name: string): string => markdownGameName(plainName(name));

export const channel = (id: string) => `<#${id}>`;
export const user = (id: string) => `<@${id}>`;
export const role = (id: string) => `<@&${id}>`;
export const roleList = (ids: string[]) => ids.map(role).join(' or ');

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** How many of `lines`, in order, fit in `budget` characters when joined by `separator`. */
export function fitCount(lines: string[], budget: number, separator = '\n'): number {
  let used = -separator.length;
  let count = 0;
  for (const line of lines) {
    used += separator.length + line.length;
    if (used > budget) break;
    count++;
  }
  return count;
}

/** A list that ends with "and N more" when it can't all be shown. */
export function fitList(items: string[], budget: number, separator = ', ', max = Infinity): string {
  const capped = items.slice(0, max);
  if (items.length <= max && items.join(separator).length <= budget) return items.join(separator);
  const tail = (n: number) => ` and ${n} more`;
  const count = fitCount(capped, budget - tail(items.length).length, separator);
  return capped.slice(0, count).join(separator) + tail(items.length - count);
}

/** The first letters of an alphabetical group, such as "A to F". */
export function span(names: string[]): string {
  const first = (name: string) => ([...plainName(name)][0] ?? '?').toUpperCase();
  const a = first(names[0]!);
  const b = first(names[names.length - 1]!);
  return a === b ? a : `${a} to ${b}`;
}

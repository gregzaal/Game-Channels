import { compareSortKeys, gameSortKey } from '@game-channels/core';
import {
  ACCENT,
  button,
  container,
  fold,
  message,
  row,
  section,
  separator,
  text,
  type InContainer,
  type MessageView,
  type RenderOptions,
} from '../components.js';
import { ids } from '../ids.js';
import { MAX_TEXT, chunk, fitCount, mdName, plural, span } from '../text.js';

export interface DirectoryGame {
  id: number;
  name: string;
  members: number;
  /** Different people who played it in the last 7 days. */
  week: number;
}

export interface DirectoryInput {
  games: DirectoryGame[];
  /** Whether playing a game is enough to be added. */
  addsEveryone?: boolean;
}

const TOP = 5;

/** The public message in #pick-your-games. */
export function directoryView(input: DirectoryInput, options: RenderOptions = {}): MessageView {
  const active = [...input.games].sort((a, b) => b.week - a.week || b.members - a.members);
  const head = [
    `## Pick your games\nEvery game here has its own channel that only its players can see. Join the ones you like${(input.addsEveryone ?? true) ? ', or just start playing to be added automatically' : ''}.`,
    '### Popular this week',
  ] as const;
  const top = active.slice(0, TOP).map((g) => ({
    game: g,
    content: `**${mdName(g.name)}**\n-# ${plural(g.members, 'member')}, ${g.week} played this week`,
  }));

  const line = (g: DirectoryGame) => `- ${mdName(g.name)} (${g.members})`;
  const footer = (n: number) => `-# And ${n} more. Use /join to find any of them.`;
  // Room for the list once everything around it is counted, including the four plain-mode
  // headings and the footer.
  const budget =
    MAX_TEXT -
    head.join('').length -
    top.reduce((n, t) => n + t.content.length, 0) -
    footer(input.games.length).length -
    200;
  const shown = active.slice(0, fitCount(active.map(line), budget));
  const listed = shown
    .map((g) => ({ g, key: gameSortKey(g.name) }))
    .sort((a, b) => compareSortKeys(a.key, b.key))
    .map((x) => x.g);
  const hidden = input.games.length - shown.length;

  const children: InContainer[] = [text(head[0])];
  if (top.length) {
    children.push(separator(), text(head[1]));
    for (const t of top) {
      children.push(section(t.content, button(ids.dir.join(t.game.id), 'Join')));
    }
  }
  if (listed.length) {
    const groups =
      listed.length <= 25
        ? [
            {
              label: hidden ? 'Most active games' : `All ${plural(listed.length, 'game')}`,
              description: 'A to Z, with member counts',
              components: [text(listed.map(line).join('\n'))],
            },
          ]
        : chunk(listed, Math.ceil(listed.length / 4)).map((c) => ({
            label: span(c.map((g) => g.name)),
            description: plural(c.length, 'game'),
            components: [text(c.map(line).join('\n'))],
          }));
    children.push(separator(), ...fold(groups, options));
  }
  if (hidden) children.push(text(footer(hidden)));
  children.push(
    row(
      button(ids.dir.choose(), 'Choose my games', 'primary', !input.games.length),
      button(ids.dir.mine(), 'My games'),
    ),
  );
  return message([container(ACCENT, ...children)]);
}

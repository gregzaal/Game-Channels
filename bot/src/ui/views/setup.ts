import type { ChannelOrder } from '@game-channels/core';
import {
  ACCENT,
  MUTED,
  button,
  container,
  fold,
  linkButton,
  menu,
  message,
  row,
  section,
  separator,
  stringSelect,
  text,
  type FoldItem,
  type InContainer,
  type InFold,
  type MessageView,
  type RenderOptions,
} from '../components.js';
import { ids } from '../ids.js';
import { orderCopy } from './order.js';
import { MAX_TEXT, channel, fitList, mdName, plainName, plural, roleList } from '../text.js';
import { welcomeLine, type WelcomeState } from './welcomeMessage.js';

export interface Links {
  docsUrl: string;
  supportUrl: string;
}

export function helloView({ docsUrl }: Pick<Links, 'docsUrl'>): MessageView {
  return message([
    container(
      ACCENT,
      text(
        '## Thanks for adding Game Channels\nEach game gets its own text channel, shown only to the people who play it. Nothing has been created yet.',
      ),
      row(button(ids.setup.open(), 'Set up', 'primary'), linkButton('How it works', docsUrl)),
    ),
  ]);
}

export interface SetupSettings {
  createMode: 'auto' | 'ask' | 'manual';
  threshold: number;
  updatesChannelId: string | null;
  autoJoin: boolean;
  trackRoleIds: string[];
  quietDays: number | null;
  /** The server's own text for the top of a channel, or null for the default. */
  introText: string | null;
  welcome: Omit<WelcomeState, 'text'>;
  channelOrder: ChannelOrder;
}

/** What is known about the order of channels besides the setting. */
export interface OrderState {
  /** False while an admin has yet to start it. */
  started: boolean;
  kept: { id: string; name: string }[];
  /** The category for new games, or null for one that is still to be made. */
  newGames: { id: string; name: string } | null;
}

function rulesText(s: SetupSettings): string {
  if (s.createMode === 'manual') return 'Only created by hand with /addgame.';
  const when = `when ${s.threshold} different people play a game within 7 days.`;
  if (s.createMode === 'auto') return `Created ${when}`;
  const where = s.updatesChannelId ? channel(s.updatesChannelId) : 'the updates channel';
  return `A question is posted in ${where} ${when}`;
}

function orderText(by: ChannelOrder, { started, kept }: Pick<OrderState, 'started' | 'kept'>) {
  if (by === 'hand') return 'By hand. The bot never sorts, and new channels go last.';
  const name = orderCopy.names[by];
  if (!started) return `Not sorted yet. Choose **${name}** or another order to see a preview.`;
  const how = by === 'name' ? name : `${name} first`;
  const places = kept.length
    ? ` ${plural(kept.length, 'channel')} ${kept.length === 1 ? 'is' : 'are'} kept in place.`
    : '';
  return `${how}, updated once a day.${places}`;
}

/** The part of /setup that reads the same before and after switching on. */
function settingsLines(
  s: SetupSettings,
  order: Pick<OrderState, 'started' | 'kept'>,
): InContainer[] {
  const tracked = s.trackRoleIds.length
    ? `Only people with ${roleList(s.trackRoleIds)} are tracked, and added`
    : 'Added';
  const members = s.autoJoin
    ? `${tracked} when they play, if their game activity is on.`
    : 'People join by themselves. Nobody is added automatically.';
  const quiet =
    s.quietDays === null
      ? 'Never.'
      : `After ${s.quietDays} days, and brought back when enough people play again.`;
  return [
    section(`**New channels**\n${rulesText(s)}`, button(ids.setup.rules(), 'Change')),
    section(`**How people join channels**\n${members}`, button(ids.setup.members(), 'Change')),
    section(`**Archive quiet channels**\n${quiet}`, button(ids.setup.quiet(), 'Change')),
    section(
      `**Channel order**\n${orderText(s.channelOrder, order)}`,
      button(ids.order.change(), 'Change'),
    ),
    section(
      `**Channel message**\nPosted at the top of each channel. ${s.introText === null ? 'The standard text.' : 'Your own text.'}`,
      button(ids.setup.intro(), 'Change'),
    ),
    section(
      `**Welcome message**\n${welcomeLine(s.welcome)}`,
      button(ids.setup.welcome(!s.welcome.enabled), s.welcome.enabled ? 'Turn off' : 'Turn on'),
    ),
  ];
}

const help = ({ docsUrl, supportUrl }: Links) => [
  { label: 'Read the docs', url: docsUrl },
  { label: 'Get help', url: supportUrl },
];

export interface SetupStartInput {
  settings: SetupSettings;
  links: Links;
  /** Names of permissions the bot lacks. */
  missingPermissions?: string[];
  newGames?: OrderState['newGames'];
}

export function setupStartView(input: SetupStartInput, options: RenderOptions = {}): MessageView {
  const missing = input.missingPermissions ?? [];
  return message([
    container(
      ACCENT,
      text('## Set up Game Channels'),
      text(
        missing.length
          ? `⚠️ The bot is missing these permissions: ${missing.join(', ')}.`
          : '✅ The bot has every permission it needs.',
      ),
      separator(),
      ...settingsLines(input.settings, { started: true, kept: [] }),
      section(
        `**Category for new games**\n${input.newGames ? channel(input.newGames.id) : 'A new one called Games.'}`,
        button(ids.order.category(), 'Change'),
      ),
      separator(),
      row(button(ids.setup.preview(), 'Preview', 'primary'), ...menu(help(input.links), options)),
      text('-# Previewing changes nothing.'),
    ),
  ]);
}

export interface PreviewGame {
  /** `games.id`, from the catalogue. */
  id: number;
  name: string;
  ticked: boolean;
}

export interface SetupPreviewInput {
  threshold: number;
  /** Being played now, most players first. Only the first 25 are offered. */
  now: (PreviewGame & { players: number })[];
  common: PreviewGame[];
  /** Channels named after a game, which would get no second one. */
  existing?: ExistingOption[];
  /** Lets the bot sort those that are used. */
  sortToo?: boolean;
}

export interface ExistingOption {
  gameId: number;
  name: string;
  channelId: string;
  channelName: string;
  usable: boolean;
  role: { id: string; name: string } | null;
  ticked: boolean;
}

/** What an option in the list of existing channels stands for. */
export const existingValue = (c: ExistingOption): string =>
  [c.gameId, c.channelId, c.role?.id ?? ''].join(':');

const OPTIONS = 25;

export function setupPreviewView(input: SetupPreviewInput): MessageView {
  const now = input.now.slice(0, OPTIONS);
  const common = input.common.slice(0, OPTIONS);
  const existing = (input.existing ?? []).filter((c) => c.usable).slice(0, OPTIONS);
  const others = (input.existing ?? []).filter((c) => !c.usable);
  const used = existing.filter((c) => c.ticked).length;
  const n = [...now, ...common, ...existing].filter((g) => g.ticked).length;
  const hit = input.now.some((g) => g.players >= input.threshold);
  const why = hit
    ? `Games with ${input.threshold} people playing right now are ticked, as your rules say.`
    : `No game has ${input.threshold} people playing right now, so nothing is ticked.`;

  const select = (id: string, placeholder: string, games: (PreviewGame & { players?: number })[]) =>
    row(
      stringSelect(
        id,
        games.map((g) => ({
          value: String(g.id),
          label: plainName(g.name),
          ...(g.players === undefined
            ? {}
            : { description: plural(g.players, 'person', 'people') }),
          default: g.ticked,
        })),
        { placeholder, min: 0, max: games.length },
      ),
    );

  const children: InContainer[] = [
    text(`## ${plural(n, 'channel')} to start with\n${why} More channels appear as people play.`),
  ];
  const order =
    input.now.length > OPTIONS ? 'The 25 most played, most players first.' : 'Most players first.';
  children.push(text(`**Being played here right now**\n${now.length ? order : 'Nothing yet.'}`));
  if (now.length) children.push(select(ids.setup.now(), 'None of these', now));
  if (common.length) {
    children.push(
      text('**Common games**\nPopular in a lot of servers. Add any you want from the start.'),
      select(ids.setup.common(), 'Add common games', common),
    );
  }
  if (existing.length) {
    children.push(
      text(
        "**Channels you already have**\nThese look like they belong to a game. Tick the ones to use. Only the game's players will see them afterwards, with everyone who wrote there in the last 90 days. The others stay as they are, and their games get no second channel.",
      ),
      row(
        stringSelect(
          ids.setup.existing(),
          existing.map((c) => ({
            value: existingValue(c),
            label: `#${plainName(c.channelName, 90)}`,
            description: c.role
              ? `${plainName(c.name, 40)}, with the role ${plainName(c.role.name, 40)}`
              : plainName(c.name, 90),
            default: c.ticked,
          })),
          { placeholder: 'Use none of these', min: 0, max: existing.length },
        ),
      ),
    );
    if (used) {
      children.push(
        section(
          input.sortToo
            ? 'The bot sorts them with the others.'
            : 'They keep their place in the list.',
          button(
            ids.setup.sortToo(!input.sortToo),
            input.sortToo ? 'Keep their places' : 'Sort these too',
          ),
        ),
      );
    }
  }
  if (others.length) {
    const list = fitList(
      others.map((c) => channel(c.channelId)),
      300,
    );
    children.push(
      text(`-# Not text channels, so they can't be used and stay as they are: ${list}`),
    );
  }
  children.push(
    separator(),
    text('There will also be a **#pick-your-games** channel, where people choose their games.'),
    row(
      button(
        ids.setup.switchOn(),
        used
          ? `Switch on with ${plural(n, 'channel')}`
          : n
            ? `Create ${plural(n, 'channel')}`
            : 'Switch on without channels',
        'success',
      ),
      button(ids.setup.back(), 'Back'),
    ),
  );
  return message([container(ACCENT, ...children)]);
}

/** Asked before an existing channel is given to a game, because most people stop seeing it. */
export function adoptChannelView(input: {
  channelId: string;
  game: { id: number; name: string };
}): MessageView {
  const { channelId, game } = input;
  return message([
    text(
      `Use ${channel(channelId)} for **${mdName(game.name)}**? It will only be visible to the game's players, and to anyone who was given access by name. Everyone else stops seeing it, including through their roles.`,
    ),
    row(
      button(ids.setup.adopt(channelId, game.id), 'Use this channel', 'primary'),
      button(ids.setup.dismiss(), 'Cancel'),
    ),
  ]);
}

export function setupWorkingView({ done, total }: { done: number; total: number }): MessageView {
  return message([
    container(
      ACCENT,
      text(`## Creating channels\n${done} of ${total} done`),
      text('-# You can close this. It carries on by itself.'),
    ),
  ]);
}

export interface DashboardGame {
  id: number;
  name: string;
  channelId: string;
  members: number;
  week: number;
}

export interface SpaceUsage {
  channels: number;
  roles: number;
  categories: { name: string; games: number }[];
  archived: number;
  threads: number;
}

export interface DashboardInput {
  settings: SetupSettings;
  links: Links;
  paused: boolean;
  /** Active games, in any order. */
  games: DashboardGame[];
  space: SpaceUsage;
  order: OrderState;
  /** Apps that never get a channel. */
  ignored: string[];
  /** A line about the server's plan, hosted only. */
  planLine?: string;
  open?: 'space';
  /** Names of permissions the bot lacks. */
  missingPermissions?: string[];
  /** Channels being made now. */
  creating?: number;
  /** Games that members asked for on cards that couldn't be posted. */
  unpostedRequests?: string[];
  /** An admin chose to do without the channel people pick their games in. */
  directoryOff?: boolean;
  /** Whether games can be managed one by one, which needs /managegame. */
  managing?: boolean;
}

/** Characters of text in some components. */
function textLength(components: InContainer[]): number {
  let length = 0;
  const walk = (node: { content?: string; components?: unknown[] }): void => {
    length += node.content?.length ?? 0;
    for (const child of node.components ?? []) walk(child as typeof node);
  };
  for (const component of components) walk(component.toJSON() as object);
  return length;
}

const LISTED = 15;
/** Characters kept for the ignored apps, however long the rest is. */
const MIN_IGNORED = 60;
const MAX_CATEGORY_LINES = 25;

export function dashboardView(input: DashboardInput, options: RenderOptions = {}): MessageView {
  const games = [...input.games].sort((a, b) => b.week - a.week || b.members - a.members);
  const { space } = input;
  const status = input.paused ? '⏸️ Paused. Existing channels stay as they are.' : '🟢 On';
  const waiting = (input.unpostedRequests ?? []).map((name) => `**${mdName(name)}**`);
  const missing = input.missingPermissions ?? [];
  const header = [
    `## Game Channels\n${status}`,
    ...(missing.length
      ? [
          `⚠️ The bot is missing these permissions: ${missing.join(', ')}. It carries on once they are back.`,
        ]
      : []),
    ...(input.creating ? [`Creating ${plural(input.creating, 'channel')} now.`] : []),
    ...(waiting.length
      ? [
          `Members asked for ${plural(waiting.length, 'channel')}, and that could not be posted in the updates channel: ${fitList(waiting, 300, ', ', 5)}. Add one with /addgame.`,
        ]
      : []),
    `-# ${plural(games.length, 'channel')}.${input.planLine ? ` ${input.planLine}` : ''}`,
  ].join('\n');

  const { newGames, kept, started } = input.order;
  const lines = [`- **New games go in** ${newGames ? channel(newGames.id) : 'a new category'}`];
  const categories = space.categories
    .slice(0, MAX_CATEGORY_LINES)
    .map((c) => `- **${mdName(c.name).slice(0, 60)}** ${c.games} of 50`);
  lines.push(...categories);
  if (space.categories.length > MAX_CATEGORY_LINES) {
    lines.push(`- and ${space.categories.length - MAX_CATEGORY_LINES} more categories`);
  }
  if (space.archived) lines.push(`- **Archived games** ${space.archived} of 50`);
  if (space.threads) lines.push(`- **Private threads** ${space.threads}`);
  lines.push(
    '-# New channels go into another category once one is full, only games with 90 players get a role, and new games open as private threads once 480 channels are in use.',
  );
  const spaceText = lines.join('\n');
  const settings = settingsLines(input.settings, input.order);
  if (input.directoryOff) {
    settings.push(
      section(
        '**#pick-your-games**\nTurned off. People can still use /join. If you bring it back, it appears within a few minutes.',
        button(ids.setup.directory(), 'Bring it back'),
      ),
    );
  }
  // Room for everything whose length varies, without the headings and a short list of
  // ignored apps.
  const room = MAX_TEXT - header.length - spaceText.length - textLength(settings) - 330;
  const listGames = (count: number): string => {
    const lines = games
      .slice(0, count)
      .map((g) => `- ${channel(g.channelId)} ${g.members} members, ${g.week} played this week`);
    if (games.length > count) {
      const find = input.managing ? ' Use /managegame to find any of them.' : '';
      lines.push(`-# And ${games.length - count} more.${find}`);
    }
    return lines.join('\n');
  };
  let count = Math.min(LISTED, games.length);
  while (count > 0 && listGames(count).length > room - MIN_IGNORED) count -= 1;
  const listed = listGames(count);

  const channels: InFold[] = [text(listed || 'No channels yet.')];
  if (games.length && input.managing) {
    channels.push(
      row(
        stringSelect(
          ids.setup.manage(),
          games.slice(0, OPTIONS).map((g) => ({ value: String(g.id), label: plainName(g.name) })),
          { placeholder: 'Manage a game' },
        ),
      ),
    );
  }

  const folds: FoldItem[] = [
    {
      label: 'Channels',
      description: `${games.length} active, ${space.archived} archived`,
      components: channels,
    },
    {
      label: 'Space',
      description: `${space.channels} of 500 channels, ${space.roles} of 250 roles`,
      expanded: input.open === 'space',
      components: [
        text(spaceText),
        row(
          button(ids.order.category(), 'Category for new games'),
          ...(input.managing ? [button(ids.setup.purge(), 'Old archives')] : []),
        ),
      ],
    },
  ];
  if (input.ignored.length) {
    folds.push({
      label: 'Ignored',
      description: `${input.ignored.length} apps that never get a channel`,
      components: [text(fitList(input.ignored.map(mdName), room - listed.length))],
    });
  }

  return message([
    container(
      input.paused ? MUTED : ACCENT,
      text(header),
      // Without these, everything at once is just within the 40 components Discord allows.
      ...(input.directoryOff ? [] : [separator()]),
      ...settings,
      ...(input.directoryOff ? [] : [separator()]),
      ...fold(folds, options),
      row(
        button(ids.setup.add(), 'Add a game', 'primary'),
        button(ids.setup.pause(!input.paused), input.paused ? 'Resume' : 'Pause'),
        ...(started && kept.length ? [button(ids.order.kept(), 'Kept in place')] : []),
        ...menu(help(input.links), options),
      ),
    ),
  ]);
}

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
import { MAX_TEXT, channel, fitList, mdName, plainName, plural, roleList } from '../text.js';
import { welcomeSummary, type WelcomeState } from './welcomeMessage.js';

export interface Links {
  docsUrl: string;
  supportUrl: string;
}

export function helloView({ docsUrl }: Pick<Links, 'docsUrl'>): MessageView {
  return message([
    container(
      ACCENT,
      text(
        '## Thanks for adding Game Channels\nI give each game its own text channel and show it only to the people who play it. Nothing has been created yet.',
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
  welcome: Omit<WelcomeState, 'text'>;
}

function rulesText(s: SetupSettings): string {
  if (s.createMode === 'manual') return 'Only created by hand with /addgame.';
  const when = `when ${s.threshold} different people play a game within 7 days.`;
  if (s.createMode === 'auto') return `Created ${when}`;
  const where = s.updatesChannelId ? channel(s.updatesChannelId) : 'the updates channel';
  return `I ask in ${where} ${when}`;
}

/** The part of /setup that reads the same before and after switching on. */
function settingsLines(s: SetupSettings): InContainer[] {
  const tracked = s.trackRoleIds.length
    ? `Only people with ${roleList(s.trackRoleIds)} are tracked, and added`
    : 'Added';
  const members = s.autoJoin
    ? `${tracked} when Discord shows them playing. Anyone can leave, and leaving sticks.`
    : 'Join by themselves. I never add anyone.';
  const quiet =
    s.quietDays === null
      ? 'Never archived.'
      : `Archived by themselves after ${s.quietDays} quiet days, and brought back when people play again.`;
  return [
    section(`**New channels**\n${rulesText(s)}`, button(ids.setup.rules(), 'Change')),
    section(`**Members**\n${members}`, button(ids.setup.members(), 'Change')),
    text(`**Quiet channels**\n${quiet}`),
    text(`**Welcome message**\n${welcomeSummary(s.welcome)}`),
    row(
      button(ids.setup.welcome(!s.welcome.enabled), s.welcome.enabled ? 'Turn off' : 'Turn on'),
      button(ids.setup.customize(), 'Customize'),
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
}

export function setupStartView(input: SetupStartInput, options: RenderOptions = {}): MessageView {
  const missing = input.missingPermissions ?? [];
  return message([
    container(
      ACCENT,
      text('## Set up Game Channels'),
      text(
        missing.length
          ? `⚠️ I am missing these permissions: ${missing.join(', ')}.`
          : '✅ I have every permission I need.',
      ),
      separator(),
      ...settingsLines(input.settings),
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
}

const OPTIONS = 25;

export function setupPreviewView(input: SetupPreviewInput): MessageView {
  const now = input.now.slice(0, OPTIONS);
  const common = input.common.slice(0, OPTIONS);
  const n = [...now, ...common].filter((g) => g.ticked).length;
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
  children.push(
    separator(),
    text('I will also add **#pick-your-games**, where people choose their games.'),
    row(
      button(
        ids.setup.switchOn(),
        n ? `Create ${plural(n, 'channel')}` : 'Switch on without channels',
        'success',
      ),
      button(ids.setup.back(), 'Back'),
    ),
  );
  return message([container(ACCENT, ...children)]);
}

export function setupWorkingView({ done, total }: { done: number; total: number }): MessageView {
  return message([
    container(
      ACCENT,
      text(`## Creating channels\n${done} of ${total} done`),
      text('-# You can close this. I will carry on.'),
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
  /** Apps that never get a channel. */
  ignored: string[];
  /** A line about the server's plan, hosted only. */
  planLine?: string;
  open?: 'space';
}

const LISTED = 15;
const MAX_CATEGORY_LINES = 25;

export function dashboardView(input: DashboardInput, options: RenderOptions = {}): MessageView {
  const games = [...input.games].sort((a, b) => b.week - a.week || b.members - a.members);
  const { space } = input;
  const status = input.paused ? '⏸️ Paused. Existing channels stay as they are.' : '🟢 On';
  const header = `## Game Channels\n${status}\n-# ${plural(games.length, 'channel')}.${input.planLine ? ` ${input.planLine}` : ''}`;

  const listed = games
    .slice(0, LISTED)
    .map((g) => `- ${channel(g.channelId)} ${g.members} members, ${g.week} played this week`);
  if (games.length > LISTED) {
    listed.push(`-# And ${games.length - LISTED} more. Use /managegame to find any of them.`);
  }
  const channels: InFold[] = [text(listed.join('\n') || 'No channels yet.')];
  if (games.length) {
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

  const lines = space.categories
    .slice(0, MAX_CATEGORY_LINES)
    .map((c) => `- **${mdName(c.name).slice(0, 60)}** ${c.games} of 50`);
  if (space.categories.length > MAX_CATEGORY_LINES) {
    lines.push(`- and ${space.categories.length - MAX_CATEGORY_LINES} more categories`);
  }
  if (space.archived) lines.push(`- **Archived games** ${space.archived} of 50`);
  if (space.threads) lines.push(`- **Private threads** ${space.threads}`);
  lines.push(
    '-# I split a category before it fills, give a role only to games with 90 players, and open new games as private threads once 480 channels are in use.',
  );
  const spaceText = lines.join('\n');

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
      components: [text(spaceText), row(button(ids.setup.purge(), 'Old archives'))],
    },
  ];
  const settings = settingsLines(input.settings);
  if (input.ignored.length) {
    // What is left after everything else, with room for the headings and role mentions.
    const room = MAX_TEXT - header.length - listed.join('\n').length - spaceText.length - 1100;
    folds.push({
      label: 'Ignored',
      description: `${input.ignored.length} apps that never get a channel`,
      components: [text(fitList(input.ignored.map(mdName), Math.max(room, 200)))],
    });
  }

  return message([
    container(
      input.paused ? MUTED : ACCENT,
      text(header),
      separator(),
      ...settings,
      separator(),
      ...fold(folds, options),
      row(
        button(ids.setup.add(), 'Add a game', 'primary'),
        button(ids.setup.pause(!input.paused), input.paused ? 'Resume' : 'Pause'),
        ...menu(help(input.links), options),
      ),
    ),
  ]);
}

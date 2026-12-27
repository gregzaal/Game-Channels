import {
  ACCENT,
  button,
  container,
  linkButton,
  menu,
  message,
  row,
  section,
  separator,
  text,
  type InContainer,
  type MessageView,
  type RenderOptions,
} from '../components.js';
import type { JoinResult, LeaveResult } from '../../features/games/service.js';
import { ids } from '../ids.js';
import { MAX_TEXT, channel, fitList, mdName, plural, user } from '../text.js';

export interface GameRef {
  id: number;
  name: string;
  /** The game's channel, or its thread. */
  channelId: string;
  thread?: boolean;
}

export interface JoinedInput {
  game: GameRef;
  /** What the press found: a fresh join, an existing one, or an undone one. */
  result: 'joined' | 'already' | 'left';
}

export function joinedView({ game, result }: JoinedInput): MessageView {
  if (result === 'left') {
    return message([
      text(`You left **${mdName(game.name)}**. You will not be added again unless you rejoin.`),
      row(button(ids.dir.rejoin(game.id), 'Rejoin'), button(ids.dir.mine(), 'My games')),
    ]);
  }
  const already = result === 'already';
  return message([
    text(
      already
        ? `You are already in ${channel(game.channelId)}.`
        : `You are in. ${channel(game.channelId)} is in your channel list now.`,
    ),
    row(
      button(ids.dir.undo(game.id), already ? 'Leave it' : 'Undo'),
      button(ids.dir.mine(), 'My games'),
    ),
  ]);
}

export interface ChosenInput {
  addedChannelIds: string[];
  leftNames: string[];
  /** Games that couldn't be changed now. */
  failedNames?: string[];
}

export function chosenView(input: ChosenInput): MessageView {
  const { addedChannelIds, leftNames, failedNames = [] } = input;
  const half = MAX_TEXT / 3 - 150;
  const lines: string[] = [];
  if (addedChannelIds.length) {
    lines.push(`Joined ${fitList(addedChannelIds.map(channel), half)}.`);
  }
  if (leftNames.length) {
    const those = leftNames.length > 1 ? 'those' : 'that';
    lines.push(
      `Left ${fitList(leftNames.map(mdName), half)}. You will not be added to ${those} again unless you rejoin.`,
    );
  }
  if (failedNames.length) {
    lines.push(`${fitList(failedNames.map(mdName), half)} could not be changed just now.`);
  }
  return message([text(lines.join('\n') || 'Nothing changed.')]);
}

export interface Membership {
  id: number;
  channelId: string;
  source: 'auto' | 'self';
  since: Date;
}

export interface MyGamesInput {
  /** In the order to show them. */
  games: Membership[];
  left: { id: number; name: string }[];
  /** Channels that the bot leaves alone. */
  open?: { channelId: string }[];
  autoAdd: boolean;
  privacyUrl: string;
  now: Date;
}

const DAY = 86_400_000;
const GONE = 'That game is not here any more.';

/** Why the person is in a game, such as "Added 2 weeks ago when you played it". */
export function howJoined(
  { source, since }: Pick<Membership, 'source' | 'since'>,
  now: Date,
): string {
  const days = Math.floor(now.getTime() / DAY) - Math.floor(since.getTime() / DAY);
  const month = since.toLocaleString('en-GB', {
    month: 'long',
    timeZone: 'UTC',
    ...(since.getUTCFullYear() === now.getUTCFullYear() ? {} : { year: 'numeric' }),
  });
  const auto = source === 'auto';
  if (days <= 0) return auto ? 'Added today when you played it' : 'You joined today';
  if (days < 28) {
    const ago = days < 7 ? plural(days, 'day') : plural(Math.floor(days / 7), 'week');
    return auto ? `Added ${ago} ago when you played it` : `You joined ${ago} ago`;
  }
  return auto ? `Added in ${month} when you played it` : `You joined in ${month}`;
}

const MY_GAMES = 6;
const MY_LEFT = 3;

export function myGamesView(input: MyGamesInput): MessageView {
  const { games, left, autoAdd } = input;
  const children: InContainer[] = [text('## Your games')];
  if (!games.length) children.push(text('You are not in any yet.'));
  for (const g of games.slice(0, MY_GAMES)) {
    children.push(
      section(
        `${channel(g.channelId)}\n-# ${howJoined(g, input.now)}`,
        button(ids.my.leave(g.id), 'Leave'),
      ),
    );
  }
  if (games.length > MY_GAMES) {
    children.push(
      text(`-# And ${games.length - MY_GAMES} more. Use Choose games to see them all.`),
    );
  }
  if (input.open?.length) {
    children.push(
      text(
        `-# These games have a channel that is not managed by the bot: ${fitList(
          input.open.map((c) => channel(c.channelId)),
          600,
        )}`,
      ),
    );
  }
  if (left.length) {
    children.push(separator(), text('### Games you left\nYou will not be added to these again.'));
    for (const g of left.slice(0, MY_LEFT)) {
      children.push(section(`**${mdName(g.name)}**`, button(ids.my.rejoin(g.id), 'Rejoin')));
    }
    if (left.length > MY_LEFT) {
      children.push(text(`-# And ${left.length - MY_LEFT} more. Use /join to rejoin them.`));
    }
  }
  children.push(
    separator(),
    section(
      autoAdd
        ? '**Automatic adding is on**\n-# You are added to a channel when Discord shows you playing its game.'
        : '**Automatic adding is off**\n-# What you play is not recorded, and what was recorded is deleted. You can still join channels yourself.',
      button(ids.my.auto(!autoAdd), autoAdd ? 'Turn off' : 'Turn on'),
    ),
    row(
      button(ids.dir.choose(), 'Choose games', 'primary'),
      linkButton('What is stored', input.privacyUrl),
    ),
  );
  return message([container(ACCENT, ...children)]);
}

export interface LeaveAskInput {
  game: GameRef;
  /** Where the person can join again. Missing while there is no directory. */
  directoryChannelId?: string | undefined;
}

export function leaveAskView({ game, directoryChannelId }: LeaveAskInput): MessageView {
  const place = game.thread ? 'thread' : 'channel';
  const again = directoryChannelId ? `in ${channel(directoryChannelId)}` : 'with /join';
  return message([
    text(
      `Leave **${mdName(game.name)}**? The ${place} disappears from your list and you will not be added again.\n-# You can rejoin any time ${again}.`,
    ),
    row(button(ids.leave.yes(game.id), 'Leave', 'danger'), button(ids.leave.no(), 'Stay')),
  ]);
}

export interface IntroInput {
  game: Omit<GameRef, 'channelId'>;
  /** How many people are in it. */
  players: number;
  /** The server's own text or the default. `{game}` and `{num}` are filled in. */
  text: string;
}

/** Posted when a game's channel or thread is created, and edited when what it says changes. */
export function introView(
  { game, players, text: template }: IntroInput,
  options: RenderOptions = {},
): MessageView {
  const filled = fill(template, { game: mdName(game.name), num: String(players) });
  return message([
    container(
      ACCENT,
      text(filled.replace('There are `1` players here', 'There is `1` player here')),
      row(
        button(ids.dir.mine(), 'Other games'),
        ...menu(
          [
            { id: ids.leave.ask(game.id), label: game.thread ? 'Leave thread' : 'Leave channel' },
            { id: ids.my.stop(), label: "Don't track me" },
          ],
          options,
        ),
      ),
    ),
  ]);
}

/** After "Don't track me" or `/dont-track-me`. */
export function notTrackedView(): MessageView {
  return message([
    text(
      'What you play in this server is not tracked any more, and you will not be added to channels automatically. What was recorded is deleted.\n-# You stay in the channels you are in, and can still join others yourself.',
    ),
    row(button(ids.my.auto(true), 'Track me again'), button(ids.dir.mine(), 'My games')),
  ]);
}

/** Most people one welcome message names. */
export const WELCOME_NAMES = 10;

/** The people being welcomed, as they appear in place of `{user}`. */
function who(userIds: string[]): string {
  const named = userIds.slice(0, WELCOME_NAMES).map(user);
  const others = userIds.length - named.length;
  if (others) return `${named.join(', ')} and ${plural(others, 'other')}`;
  const last = named.pop() ?? '';
  return named.length ? `${named.join(', ')} and ${last}` : last;
}

/** Fills in a server's own text. Each placeholder may appear any number of times. */
function fill(template: string, values: Record<string, string>): string {
  const filled = template.replace(/\{(\w+)\}/g, (all, key: string) => values[key] ?? all);
  if (filled.length <= MAX_TEXT) return filled;
  // Only a text that repeats a placeholder many times gets here. Don't leave half a mention.
  return `${filled.slice(0, MAX_TEXT - 1).replace(/<[^>]*$|[\uD800-\uDBFF]$/, '')}…`;
}

export const fillWelcome = (template: string, people: string, gameName: string): string =>
  fill(template, { user: people, game: mdName(gameName) });

export interface WelcomeInput {
  game: Omit<GameRef, 'channelId'>;
  /** Everyone this message welcomes, at least one. */
  userIds: string[];
  text: string;
  ping: boolean;
}

export function welcomeView(input: WelcomeInput): MessageView {
  const { game, userIds } = input;
  return message(
    [
      text(fillWelcome(input.text, who(userIds), game.name)),
      row(
        button(ids.leave.ask(game.id), game.thread ? 'Leave thread' : 'Leave channel'),
        button(ids.dir.mine(), 'My games'),
      ),
    ],
    userIds.slice(0, WELCOME_NAMES),
    !input.ping,
  );
}

/** What to say after trying to join, whether by a button or `/join`. */
export function joinResultView(result: JoinResult): MessageView {
  if ('game' in result) {
    return joinedView({ game: result.game, result: result.result });
  }
  if (result.result === 'unknown_game') return message([text(GONE)]);
  const name = `**${mdName(result.name)}**`;
  if (result.result === 'soon') {
    return message([text(`${name} is getting its channel. You will be in it once it exists.`)]);
  }
  if (result.result === 'full') {
    return message([text(`The channel for ${name} is full, so you could not be added.`)]);
  }
  return message([
    text(
      result.problem === 'permissions'
        ? `The bot is missing a permission in this server. You will be added to ${name} once it is back.`
        : `Discord is not answering properly. You will be added to ${name} as soon as it does.`,
    ),
  ]);
}

/** What to say after trying to leave, whether by a button or `/leave`. */
export function leaveResultView(result: LeaveResult): MessageView {
  if (result.result === 'unknown_game') return message([text(GONE)]);
  if (result.result === 'failed') {
    return message([
      text(
        `You left **${mdName(result.name)}**. The channel disappears from your list as soon as Discord allows it.`,
      ),
    ]);
  }
  const name = `**${mdName(result.game.name)}**`;
  return message([
    text(
      result.result === 'left'
        ? `You left ${name}. You will not be added again unless you rejoin.`
        : `You are not in ${name}.`,
    ),
  ]);
}

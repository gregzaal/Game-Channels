/** Asking for a channel: the private answers, the card for the admins, and what follows. */
import {
  ACCENT,
  button,
  container,
  menu,
  message,
  row,
  text,
  type MessageView,
  type RenderOptions,
} from '../components.js';
import { ids } from '../ids.js';
import { channel, mdName, plainName, plural, user } from '../text.js';
import { suggestView } from './updates.js';

/** "@a, @b and 4 others". */
export function people(userIds: readonly string[], max = 5): string {
  const named = userIds.slice(0, max).map(user);
  const others = userIds.length - named.length;
  if (others) named.push(plural(others, 'other'));
  const last = named.pop() ?? '';
  return named.length ? `${named.join(', ')} and ${last}` : last;
}

const inTime = (at: Date): string => `<t:${Math.ceil(at.getTime() / 1000)}:R>`;

/** What someone hears who used `/addgame` without being an admin. */
export type AskAnswer = { name: string } & (
  | { kind: 'sent' | 'archived'; left: number }
  | { kind: 'joined' | 'again' | 'making' | 'never' | 'full' | 'off' | 'pick' }
  | { kind: 'exists' | 'in'; game: { id: number; channelId: string } }
  | { kind: 'open'; channelId: string }
  | { kind: 'later' | 'wait' | 'limit'; until: Date }
);

export function askView(answer: AskAnswer): MessageView {
  const name = `**${mdName(answer.name)}**`;
  const more = (left: number): string =>
    left > 0
      ? `\n-# You can make ${plural(left, 'more request')} for now.`
      : '\n-# That was your last request for now.';
  const say = (content: string): MessageView => message([text(content)]);
  switch (answer.kind) {
    case 'sent':
      return say(
        `The admins were asked to give ${name} a channel. If they do, you will be added and mentioned there.${more(answer.left)}`,
      );
    case 'archived':
      return say(
        `The admins were asked to bring back the channel for ${name}. It is archived and its messages are kept. If they agree, you will be added and mentioned there.${more(answer.left)}`,
      );
    case 'joined':
      return say(
        `${name} has already been asked for. Your name is on the request now, so you will be added too if the admins agree.\n-# This does not use one of your requests.`,
      );
    case 'again':
      return say(`You already asked for ${name}. The admins have not answered yet.`);
    case 'exists':
      return message([
        text(`${name} already has a channel: ${channel(answer.game.channelId)}`),
        row(button(ids.dir.join(answer.game.id), 'Join', 'primary')),
      ]);
    case 'in':
      return say(
        `${name} already has a channel, and you are in it: ${channel(answer.game.channelId)}`,
      );
    case 'making':
      return say(`The channel for ${name} is being made. You will be added when it is ready.`);
    case 'later':
      return say(`The admins said not now to ${name}. You can ask for it ${inTime(answer.until)}.`);
    case 'wait':
      return say(
        `The admins said not now when you asked for ${name}. You can ask again ${inTime(answer.until)}.\n-# Each time they say not now, your wait for that game doubles.`,
      );
    case 'open':
      return say(`${name} has a channel already: ${channel(answer.channelId)}`);
    case 'never':
      return say(`The admins decided against a channel for ${name}.`);
    case 'limit':
      return say(
        `You have made 3 requests in the last 24 hours, which is the limit. You can ask again ${inTime(answer.until)}.`,
      );
    case 'full':
      return say(
        'Many requests are waiting for the admins already. Try again after they have answered some.',
      );
    case 'off':
      return say('Game Channels is not switched on here yet. An admin can do that with /setup.');
    case 'pick':
      return say(
        'Only admins can choose an existing channel. Run /addgame again without it to ask for a new one.',
      );
  }
}

/** After `/join` with a game that has no channel. */
export const noGameView = (name: string, isAdmin: boolean): MessageView =>
  message([
    text(
      `**${mdName(name)}** has no channel here yet. Run /addgame to ${isAdmin ? 'make one' : 'ask the admins for one'}.`,
    ),
  ]);

export interface RequestInput {
  updateId: number;
  name: string;
  week: number;
  /** Who asked, first come first. Without anyone, it is the bot that asks. */
  asked: readonly string[];
  /** It has a channel in the archive. */
  archived: boolean;
}

/** The "ask first" card, which says who asked if anyone did. */
export function requestView(input: RequestInput, options: RenderOptions = {}): MessageView {
  const { updateId, week, asked, archived } = input;
  if (asked.length === 0) return suggestView(input, options);
  const played = week
    ? `${plural(week, 'different person', 'different people')} played it this week.`
    : 'Nobody played it this week.';
  return message([
    container(
      ACCENT,
      text(
        `### ${archived ? 'Bring back' : 'Make'} the channel for ${mdName(input.name)}?\n${people(asked)} asked for it. ${played}`,
      ),
      row(
        button(
          ids.sug.create(updateId),
          archived ? 'Restore channel' : 'Create channel',
          'success',
        ),
        button(ids.sug.later(updateId), 'Not now'),
        ...menu(
          [
            {
              id: ids.sug.merge(updateId),
              label: 'Add to an existing game',
              description: `Treat ${plainName(input.name, 60)} as another name for it`,
            },
            { id: ids.sug.never(updateId), label: 'Never suggest this', danger: true },
          ],
          options,
        ),
      ),
    ),
  ]);
}

const wereAdded = (asked: number): string =>
  `${plural(asked, 'person', 'people')} who asked ${asked === 1 ? 'was' : 'were'} added`;

export const requestCopy = {
  /** Until the channel is there. */
  making: (name: string, restored: boolean, byUserId: string | null) =>
    `**${mdName(name)}** is ${restored ? 'coming back from the archive' : 'getting a channel'}.${
      byUserId ? ` Approved by ${user(byUserId)}.` : ''
    }`,
  ready: (channelId: string, restored: boolean, byUserId: string | null, asked: number) =>
    `**${channel(channelId)} ${restored ? 'restored' : 'created'}**${byUserId ? ` by ${user(byUserId)}` : ''}.${
      asked === 0 ? '' : byUserId ? ` ${wereAdded(asked)}.` : ' Everyone who asked was added.'
    }`,
  later: (
    name: string,
    byUserId: string,
    refused: readonly { userId: string; days: number }[],
    /** It gets a channel by itself once this many play it. */
    returnsAt: number | null,
  ) => {
    const [first] = refused;
    const who =
      refused.length === 1 && first
        ? `${user(first.userId)} not for ${first.days} days`
        : 'those who asked not for at least 7 days';
    return `**${mdName(name)}** skipped by ${user(byUserId)}. Nobody can ask for it for a day, and ${who}.${
      returnsAt === null ? '' : ` It still gets a channel if ${returnsAt} people play it in a week.`
    }`;
  },
  never: (name: string, byUserId: string) =>
    `**${mdName(name)}** will not get a channel, and nobody can ask for one. Set by ${user(byUserId)}.`,
  merged: (name: string, into: string, channelId: string, byUserId: string, asked: number) =>
    `**${mdName(name)}** now counts as **${mdName(into)}**. Set by ${user(byUserId)}. ${wereAdded(asked)} to ${channel(channelId)}.`,
  /** When an answer was cut short after they were added. */
  settled: (name: string, channelId: string) =>
    `**${mdName(name)}** has a channel: ${channel(channelId)}. Everyone who asked was added.`,
  /** Everyone who asked has left the server, or it was a month ago. */
  lapsed: (name: string) => `Nobody is waiting for a channel for **${mdName(name)}** any more.`,
};

/** Discord pings 100 people in one message at most. */
const PINGS = 100;

/** Posted once in the new channel. It pings the people who asked, and nobody else. */
export function readyView(name: string, userIds: readonly string[]): MessageView {
  return message(
    [
      text(
        `${people(userIds, PINGS)}, the channel for **${mdName(name)}** that you asked for is ready.`,
      ),
    ],
    userIds.slice(0, PINGS),
  );
}

/** The admin's private answer once the channel exists. */
export function addedView(game: { id: number; channelId: string }, isIn: boolean): MessageView {
  return message([
    text(
      `${channel(game.channelId)} is ${isIn ? 'ready, and you are in it.' : 'ready. You are not in it.'}`,
    ),
    row(
      ...(isIn ? [] : [button(ids.dir.join(game.id), 'Join', 'primary')]),
      button(ids.mg.open(game.id), 'Manage'),
    ),
  ]);
}

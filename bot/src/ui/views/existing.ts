/** Channels a server already had for a game. */
import {
  ACCENT,
  MUTED,
  button,
  container,
  message,
  row,
  text,
  type MessageView,
} from '../components.js';
import { ids } from '../ids.js';
import { channel, mdName, plainName, plural, role as roleMention, user } from '../text.js';

export interface ExistingInput {
  updateId: number;
  name: string;
  channelId: string;
  channelName: string;
  usable: boolean;
  role: { id: string; name: string } | null;
  /** Who keeps access, or null when nobody has counted. */
  people: number | null;
}

/** Asked instead of making a second channel. */
export function existingView(input: ExistingInput): MessageView {
  const { updateId, channelId, usable, role, people } = input;
  const name = mdName(input.name);
  const short = plainName(input.name, 60);
  const who =
    people === null
      ? 'People who wrote there in the last 90 days keep access.'
      : people === 0
        ? 'Nobody wrote there in the last 90 days.'
        : `${plural(people, 'person', 'people')} who wrote there in the last 90 days or were let in by name ${people === 1 ? 'keeps' : 'keep'} access.`;
  const about = usable
    ? `If ${channel(channelId)} is used for it, only the game's players will see it. ${who}${
        role ? `\n${roleMention(role.id)} opens it now, and can become the game's role.` : ''
      }`
    : `${channel(channelId)} is not a text channel, so it can't be used for a game.`;
  return message([
    container(
      ACCENT,
      text(
        `### #${mdName(input.channelName)} already exists\n**${name}** is played enough here to get a channel. ${about}\n-# No channel is made until someone answers.`,
      ),
      row(
        ...(usable ? [button(ids.exist.use(updateId), `Use it for ${short}`, 'success')] : []),
        ...(role ? [button(ids.exist.role(updateId), 'Use it with its role', 'success')] : []),
        button(ids.exist.open(updateId), 'Leave it open'),
        button(ids.exist.fresh(updateId), 'Make a new one'),
      ),
    ),
  ]);
}

export function usingView(input: {
  gameId: number;
  channelId: string;
  name: string;
  byUserId: string;
}): MessageView {
  return message([
    container(
      MUTED,
      text(
        `${channel(input.channelId)} is used for **${mdName(input.name)}** now. Chosen by ${user(input.byUserId)}.\n-# Its place in the category is kept. /managegame changes that.`,
      ),
      row(button(ids.mg.reopen(input.gameId), 'Make it open again')),
    ),
  ]);
}

/** Asked first, because people see messages again that were private. */
export const reopenAskView = (game: { id: number; name: string; channelId: string }): MessageView =>
  message([
    text(
      `Make ${channel(game.channelId)} open again? Everyone who could see it before sees it again, with everything that was written since. The bot stops using it for **${mdName(game.name)}**, and the game gets no other channel.`,
    ),
    row(button(ids.mg.reopenYes(game.id), 'Make it open again', 'danger')),
  ]);

export const existingCopy = {
  leftOpen: (channelId: string, name: string) =>
    `${channel(channelId)} stays as it is, and **${mdName(name)}** gets no other channel. /games points to it.\n-# /addgame changes that.`,
  making: (name: string) => `**${mdName(name)}** is getting a new channel.`,
  gone: (name: string) => `The channel for **${mdName(name)}** that was here is gone or in use.`,
  settled: (name: string) => `**${mdName(name)}** has a channel now.`,
  roleGone: 'That role cannot be used any more. Use the channel without it.',
  unusable: 'That channel cannot be used. It may belong to another game.',
  reopening: (channelId: string) => `Making ${channel(channelId)} open again, as it was before.`,
  cannotReopen:
    'That is not possible right now. The channel may still be in the works, or how it was before is not known.',
};

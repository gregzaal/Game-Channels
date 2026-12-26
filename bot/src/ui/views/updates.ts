import {
  ACCENT,
  MUTED,
  button,
  container,
  menu,
  message,
  row,
  stringSelect,
  text,
  type InContainer,
  type MessageView,
  type RenderOptions,
} from '../components.js';
import { ids } from '../ids.js';
import { channel, fitList, mdName, plainName, plural, user } from '../text.js';

export interface SuggestInput {
  updateId: number;
  name: string;
  week: number;
}

/** The "ask first" card. */
export function suggestView(input: SuggestInput, options: RenderOptions = {}): MessageView {
  const name = mdName(input.name);
  return message([
    container(
      ACCENT,
      text(`### Make a channel for ${name}?\n${input.week} different people played it this week.`),
      row(
        button(ids.sug.create(input.updateId), 'Create channel', 'success'),
        button(ids.sug.later(input.updateId), 'Not now'),
        ...menu(
          [
            {
              id: ids.sug.merge(input.updateId),
              label: 'Add to an existing game',
              description: `Treat ${plainName(input.name, 60)} as another name for it`,
            },
            { id: ids.sug.never(input.updateId), label: 'Never suggest this', danger: true },
          ],
          options,
        ),
      ),
    ),
  ]);
}

export interface SuggestDoneInput {
  updateId: number;
  text: string;
  undo?: boolean;
  /** Offers Manage for the game the card ended up creating. */
  manageGameId?: number;
}

export function suggestDoneView(input: SuggestDoneInput): MessageView {
  const buttons = [];
  if (input.undo) buttons.push(button(ids.sug.undo(input.updateId), 'Undo'));
  if (input.undo && input.manageGameId !== undefined) {
    buttons.push(button(ids.mg.open(input.manageGameId), 'Manage'));
  }
  return message([
    container(MUTED, text(input.text), ...(buttons.length ? [row(...buttons)] : [])),
  ]);
}

export const suggestCopy = {
  created: (channelId: string, userId: string, members: number) =>
    `**${channel(channelId)} created** by ${user(userId)}. ${plural(members, 'member')} added.`,
  later: (name: string, userId: string, askAgainAt: number) =>
    `**${mdName(name)}** skipped by ${user(userId)}. I will ask again if ${askAgainAt} people play it in a week.`,
  never: (name: string, userId: string) =>
    `I will never suggest **${mdName(name)}** again. Set by ${user(userId)}.`,
  merged: (name: string, into: string, userId: string) =>
    `**${mdName(name)}** now counts as **${mdName(into)}**. Set by ${user(userId)}.`,
};

export interface QuietGame {
  id: number;
  name: string;
  idleDays: number;
}

export interface QuietReportInput {
  updateId: number;
  days: number;
  archived: QuietGame[];
  removed: QuietGame[];
  /** Brought back since the report was posted. */
  backIds: number[];
  /** Still to be done on later days. */
  more: number;
}

const NAMED = 20;
const PICKED = 25;

export function quietReportView(input: QuietReportInput): MessageView {
  const back = new Set(input.backIds);
  const every = [...input.archived, ...input.removed];
  const archived = input.archived.filter((g) => !back.has(g.id));
  const removed = input.removed.filter((g) => !back.has(g.id));
  const returned = every.filter((g) => back.has(g.id));
  const offered = [...archived, ...removed].slice(0, PICKED);
  const names = (games: QuietGame[]) =>
    fitList(
      games.map((g) => mdName(g.name)),
      1100,
      ', ',
      NAMED,
    );

  const later = input.more ? `\n-# I do 25 a day at most. ${input.more} more to go.` : '';
  const children: InContainer[] = [
    text(
      `### ${plural(every.length, 'channel')} went quiet\nNobody played or posted in them for ${input.days} days. They come back by themselves when enough people play again.${later}`,
    ),
  ];
  if (archived.length) {
    children.push(text(`**Archived (${archived.length})**\n${names(archived)}`));
  }
  if (removed.length) {
    const these = removed.length > 1 ? 'these' : 'this one';
    children.push(
      text(`**Removed (${removed.length})**\n${names(removed)}\n-# Nobody ever wrote in ${these}.`),
    );
  }
  if (returned.length) {
    const these = returned.length > 1 ? 'these' : 'this one';
    children.push(
      text(
        `**Brought back (${returned.length})**\n${names(returned)}\n-# I will not archive ${these} again.`,
      ),
    );
  }
  if (offered.length) {
    children.push(
      row(
        stringSelect(
          ids.quiet.back(input.updateId),
          offered.map((g) => ({
            value: String(g.id),
            label: plainName(g.name),
            description: `Last active ${plural(g.idleDays, 'day')} ago`,
          })),
          { placeholder: 'Bring some back', min: 1, max: offered.length },
        ),
      ),
      row(button(ids.quiet.undo(input.updateId), 'Bring all back')),
    );
  }
  return message([container(MUTED, ...children)]);
}

export interface NoteInput {
  text: string;
  manageGameId?: number;
  /** Also offer the Space section of /setup. */
  seeSpace?: boolean;
}

/** One line in the updates channel for something the bot did. */
export function noteView(input: NoteInput): MessageView {
  const buttons = [];
  if (input.manageGameId !== undefined) {
    buttons.push(button(ids.mg.open(input.manageGameId), 'Manage'));
    if (input.seeSpace) buttons.push(button(ids.setup.space(), 'See space'));
  }
  return message([
    container(MUTED, text(input.text), ...(buttons.length ? [row(...buttons)] : [])),
  ]);
}

export const noteCopy = {
  split: (channelId: string, players: number, categories: string[]) =>
    `${channel(channelId)} created. ${players} people played it this week.\n-# Discord allows 50 channels in a category, so I split **Games** into ${categories.map((c) => `**${mdName(c)}**`).join(' and ')}.`,
  gotRole: (channelId: string, players: number) =>
    `${channel(channelId)} has ${players} players, so it now has its own role. Everyone kept their access.\n-# Smaller games add people to the channel directly, which leaves the 250 roles Discord allows for you.`,
  openedThread: (threadId: string, people: number, directoryId: string, channels: number) =>
    `${channel(threadId)} opened as a private thread for ${plural(people, 'person', 'people')}, under ${channel(directoryId)}.\n-# This server uses ${channels} of the 500 channels Discord allows, and I leave the last 20 to you. It gets a channel when one frees up.`,
  movedToChannel: (channelId: string, players: number) =>
    `${channel(channelId)} has its own channel now that there is room. Its ${plural(players, 'player')} can already see it.\n-# The old thread stays readable and links to the channel.`,
  alreadyBack: (name: string) => `**${mdName(name)}** is already back.`,
  back: (channelId: string, players: number) =>
    `${channel(channelId)} is back, because ${players} people played it this week. Everyone who was in it can see it again.`,
};

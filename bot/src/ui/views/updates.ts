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
  if (input.manageGameId !== undefined) {
    buttons.push(button(ids.mg.open(input.manageGameId), 'Manage'));
  }
  return message([
    container(MUTED, text(input.text), ...(buttons.length ? [row(...buttons)] : [])),
  ]);
}

export const suggestCopy = {
  created: (channelId: string, userId: string, members: number) =>
    `**${channel(channelId)} created** by ${user(userId)}. ${plural(members, 'member')} added.`,
  creating: (name: string, userId: string) =>
    `**${mdName(name)}** is getting a channel. Approved by ${user(userId)}.`,
  later: (name: string, userId: string, askAgainAt: number) =>
    `**${mdName(name)}** skipped by ${user(userId)}. The question comes back if ${askAgainAt} people play it in a week.`,
  never: (name: string, userId: string) =>
    `**${mdName(name)}** will never be suggested again. Set by ${user(userId)}.`,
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

  const later = input.more
    ? `\n-# At most 25 a day are archived or removed. ${input.more} more to go.`
    : '';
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
    const these = returned.length > 1 ? 'These' : 'This one';
    children.push(
      text(
        `**Brought back (${returned.length})**\n${names(returned)}\n-# ${these} will not be archived again.`,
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
  newCategory: (channelId: string, players: number, category: string) =>
    `${channel(channelId)} created. ${players} people played it this week.\n-# Discord allows 50 channels in a category, so it went into a new one, **${mdName(category)}**.`,
  gotRole: (channelId: string, players: number) =>
    `${channel(channelId)} has ${players} players, so it now has its own role. Everyone kept their access.\n-# Smaller games add people to the channel directly, which leaves the 250 roles Discord allows for you.`,
  openedThread: (threadId: string, people: number, directoryId: string, channels: number) =>
    `${channel(threadId)} opened as a private thread for ${plural(people, 'person', 'people')}, under ${channel(directoryId)}.\n-# This server uses ${channels} of the 500 channels Discord allows, and the last 20 are left to you. It gets a channel when one frees up.`,
  movedToChannel: (channelId: string, players: number) =>
    `${channel(channelId)} has its own channel now that there is room. Its ${plural(players, 'player')} can already see it.\n-# The old thread stays readable and links to the channel.`,
  leftBehind: (into: string, from: string, userIds: string[], old: 'archive' | 'delete') => {
    const some = userIds.slice(0, 20).map((id) => `<@${id}>`);
    const more = userIds.length - some.length;
    const who = `${some.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
    return `${channel(into)} is full, so these players could not move there: ${who}.\n-# They can still read ${channel(from)}, which ${old === 'delete' ? 'was archived instead of deleted' : 'is archived'}. Adding them is tried again once a day.`;
  },
  alreadyBack: (name: string) => `**${mdName(name)}** is already back.`,
  back: (channelId: string, players: number) =>
    `${channel(channelId)} is back, because ${players} people played it this week. Everyone who was in it can see it again.`,
};

export interface ProblemInput {
  updateId: number;
  text: string;
  /** For a channel someone deleted. */
  choices?: 'removed';
}

/** A card about something that needs an admin. */
export function problemView({ updateId, text: body, choices }: ProblemInput): MessageView {
  const buttons =
    choices === 'removed'
      ? [
          row(
            button(ids.problem.recreate(updateId), 'Recreate', 'primary'),
            button(ids.problem.stop(updateId), 'Stop tracking'),
          ),
        ]
      : [];
  return message([container(ACCENT, text(body), ...buttons)]);
}

export interface NearlyFullInput {
  updateId: number;
  name: string;
  channels: number;
  capacity: number;
  /** The category that is opened next. */
  next: string;
  /** Whether channels are moved between the bot's categories to sort them. */
  moves: boolean;
}

/** The category for new games has a few places left. */
export function nearlyFullView(input: NearlyFullInput): MessageView {
  const { updateId, channels, capacity, moves } = input;
  const [name, next] = [mdName(input.name), mdName(input.next)];
  return message([
    container(
      ACCENT,
      text(
        `### ${name} is nearly full\nIt has ${channels} of the ${capacity} channels Discord allows in a category. You don't have to do anything: when it is full, the bot opens **${next}** below it${moves ? ', and the quietest games move there' : ''}.\n-# To split it yourself, for example by genre, make a category and drag channels into it. They stay there.`,
      ),
      row(
        button(ids.space.choose(updateId), 'Choose another category for new games'),
        button(ids.space.ok(updateId), 'Got it'),
      ),
    ),
  ]);
}

export interface DeleteNoticeInput {
  updateId: number;
  /** When the channels are deleted. At least 30 days after the notice is posted. */
  deleteOn: Date;
  /** Every channel the notice covers, 25 at most. One that isn't listed is never deleted. */
  games: { id: number; name: string }[];
  keptIds: number[];
  deletedIds: number[];
  /** Deleting old archives has been switched off since. */
  off?: boolean;
}

export const NOTICE_GAMES = 25;

/** Warns that archived channels will be deleted, and offers to keep them. */
export function deleteNoticeView(input: DeleteNoticeInput): MessageView {
  const { updateId, games, off = false } = input;
  // Refused rather than cut short, so that a channel is never left out without anyone knowing.
  if (games.length > NOTICE_GAMES) throw new Error(`A notice covers ${NOTICE_GAMES} games at most`);
  const kept = new Set(input.keptIds);
  const deleted = new Set(input.deletedIds);
  const gone = games.filter((g) => deleted.has(g.id));
  const saved = games.filter((g) => !deleted.has(g.id) && kept.has(g.id));
  const due = games.filter((g) => !deleted.has(g.id) && !kept.has(g.id));
  const open = !off && due.length > 0;
  const names = (list: typeof games) =>
    fitList(
      list.map((g) => mdName(g.name)),
      1100,
    );
  const channels = (n: number) => plural(n, 'archived channel');

  const date = `<t:${Math.floor(input.deleteOn.getTime() / 1000)}:D>`;
  const head = open
    ? `### ${channels(due.length)} will be deleted\nOn ${date}, ${due.length > 1 ? 'these' : 'this one'} and every message in ${due.length > 1 ? 'them' : 'it'} will be deleted. That cannot be undone.`
    : off && due.length
      ? '### Nothing will be deleted\nDeleting old archives has been switched off.'
      : gone.length
        ? '### Old archives deleted'
        : '### Keeping these archives\nNothing here will be deleted.';

  const children: InContainer[] = [text(head)];
  if (open) children.push(text(names(due)));
  if (saved.length) {
    children.push(
      text(
        `**Keeping (${saved.length})**\n${names(saved)}\n-# ${saved.length > 1 ? 'These' : 'This one'} will not be deleted unless someone changes that.`,
      ),
    );
  }
  if (gone.length) children.push(text(`**Deleted (${gone.length})**\n${names(gone)}`));
  if (open) {
    children.push(
      row(
        stringSelect(
          ids.purge.keep(updateId),
          due.map((g) => ({ value: String(g.id), label: plainName(g.name) })),
          { placeholder: 'Choose which to keep', min: 1, max: due.length },
        ),
      ),
      row(button(ids.purge.keepAll(updateId), 'Keep all', 'primary')),
    );
  }
  return message([container(open ? ACCENT : MUTED, ...children)]);
}

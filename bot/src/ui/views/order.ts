/** Everything people see about the order of channels, apart from the forms. */
import type { ChannelOrder } from '@game-channels/core';
import {
  ACCENT,
  button,
  container,
  message,
  row,
  separator,
  stringSelect,
  text,
  type InContainer,
  type MessageView,
} from '../components.js';
import { ids } from '../ids.js';
import { channel, fitList, mdName, plainName, plural } from '../text.js';

const OPTIONS = 25;
/** With more than this, naming them all helps nobody. */
const MANY = 10;

export interface OrderedChannel {
  id: string;
  /** The game's. */
  name: string;
}

export const orderCopy = {
  names: {
    active: 'Most active',
    played: 'Most played',
    name: 'A to Z',
    hand: 'By hand',
  } satisfies Record<ChannelOrder, string>,
  about: {
    active: 'People playing this week, and people writing in the channel',
    played: 'People playing this week',
    name: 'By the name of the game',
    hand: 'The bot never sorts. New channels go last',
  } satisfies Record<ChannelOrder, string>,
  sorted: (channelIds: string[]) => `The bot sorts ${some(channelIds)} again.`,
  kept: (channelIds: string[]) =>
    `${some(channelIds)} ${channelIds.length === 1 ? 'stays' : 'stay'} in place.`,
  gone: 'Those channels are not kept in place any more, so nothing changed.',
  started: 'Channels are sorted from now on, once a day.',
  afterStart:
    'Drag a channel and it stays where you put it. **Channel order** in /setup changes this.',
  notNow:
    'Channels stay as they are. **Channel order** in /setup starts sorting whenever you want it.',
};

const some = (channelIds: string[]): string => fitList(channelIds.map(channel), 1000);

/** One line per category. */
const byCategory = (groups: { category: string; channels: OrderedChannel[] }[]): string =>
  fitList(
    groups.map(
      (g) =>
        `**${mdName(plainName(g.category, 40))}:** ${fitList(
          g.channels.map((c) => channel(c.id)),
          Math.max(200, Math.floor(1800 / groups.length)),
        )}`,
    ),
    2000,
    '\n',
  );

export interface MovedInput {
  updateId: number;
  /** By category, and what each has in all. */
  moved: { category: string; channels: OrderedChannel[]; total: number }[];
  /** Neighbours changed places, and either may be the one that was moved. */
  swapped: boolean;
  /** Channels that were put in a category which isn't the bot's. */
  arrivals: { category: string; channels: OrderedChannel[] }[];
}

/** The card about channels that a person moved. */
export function movedView({ updateId, moved, swapped, arrivals }: MovedInput): MessageView {
  const channels = moved.flatMap((m) => m.channels);
  const [only] = channels;
  const [first] = moved;
  const children: InContainer[] = [];
  if (first && only) {
    const isMost =
      channels.length > MANY || (channels.length > 3 && channels.length > first.total / 2);
    const note = swapped
      ? '\n-# Where two channels next to each other changed places, both are kept.'
      : '';
    children.push(
      text(
        moved.length === 1 && isMost
          ? `### ${mdName(first.category)} was reordered\n${channels.length} of ${first.total} channels are in a new place. They stay there, and the bot sorts the others around them.`
          : channels.length === 1
            ? `### A channel was moved by hand\n${channel(only.id)} stays where it is now, and the bot sorts the other channels around it.`
            : `### ${channels.length} channels were moved by hand\nThey stay where they are now, and the bot sorts the other channels around them.\n${byCategory(moved)}${note}`,
      ),
    );
    if (channels.length > 1) {
      children.push(
        row(pick(ids.order.some(updateId), channels, 'Let the bot sort these again')),
        row(
          button(ids.order.keep(updateId), 'Keep them all', 'primary'),
          button(ids.order.sort(updateId), 'Let the bot sort them all'),
        ),
      );
    } else {
      children.push(
        row(
          button(ids.order.keep(updateId), 'Keep it there', 'primary'),
          button(ids.order.sort(updateId), 'Let the bot sort it'),
        ),
      );
    }
  }
  const came = arrivals.flatMap((a) => a.channels);
  if (came.length > 0) {
    const one = came.length === 1;
    const title = one ? 'A channel is' : `${came.length} channels are`;
    const they = one ? 'It stays' : 'They stay';
    const it = one ? 'it' : 'them';
    const where = fitList([...new Set(arrivals.map((a) => `**${mdName(a.category)}**`))], 500);
    if (children.length > 0) children.push(separator());
    children.push(
      text(
        `### ${title} in another category now\n${they} in ${where}, and the bot sorts ${it} there.`,
      ),
      row(
        button(ids.order.places(updateId), one ? 'Keep its place too' : 'Keep their places too'),
        ...(first ? [] : [button(ids.order.keep(updateId), 'Got it')]),
      ),
    );
  }
  return message([container(ACCENT, ...children)]);
}

/** Picks channels by the names of their games. */
function pick(
  id: string,
  channels: (OrderedChannel & { on?: boolean })[],
  placeholder: string,
  min = 1,
) {
  const offered = channels.slice(0, OPTIONS);
  return stringSelect(
    id,
    offered.map((c) => ({
      value: c.id,
      label: plainName(c.name),
      ...(c.on === undefined ? {} : { default: c.on }),
    })),
    { placeholder, min, max: offered.length },
  );
}

/** Every fixed place, for /setup. */
export function keptView(kept: OrderedChannel[]): MessageView {
  if (kept.length === 0) return message([text('No channel is kept in place. The bot sorts all.')]);
  return message([
    container(
      ACCENT,
      text(
        `### ${plural(kept.length, 'channel')} kept in place\nSomeone chose where ${kept.length === 1 ? 'it is' : 'these are'}, and the bot sorts the others around ${kept.length === 1 ? 'it' : 'them'}.\n${fitList(
          kept.map((c) => channel(c.id)),
          2000,
        )}`,
      ),
      row(pick(ids.order.free(), kept, 'Let the bot sort these again')),
      row(button(ids.order.freeAll(), 'Let the bot sort them all')),
    ),
  ]);
}

export function offerView({ updateId }: { updateId: number }): MessageView {
  return message([
    container(
      ACCENT,
      text(
        '### Channels can be sorted now\nThe most active games go to the top, once a day. Nothing moves until you start it.',
      ),
      row(
        button(ids.order.preview(updateId), 'Preview', 'primary'),
        button(ids.order.notNow(updateId), 'Not now'),
      ),
    ),
  ]);
}

export interface OrderPreviewInput {
  by: Exclude<ChannelOrder, 'hand'>;
  categories: {
    id: string;
    name: string;
    sorted: boolean;
    /** In their new order, with how many places up each one goes. */
    channels: (OrderedChannel & { up: number; kept: boolean })[];
  }[];
  /** Messages are not counted yet. */
  counting: boolean;
}

/** Characters for the lists of all categories together. */
const LISTS = 2600;

export function orderPreviewView({ by, categories, counting }: OrderPreviewInput): MessageView {
  const every = categories.flatMap((c) => c.channels);
  const moving = every.filter((c) => c.up !== 0).length;
  const shown = categories.filter((c) => c.channels.length > 0).slice(0, 8);
  const lists = shown.map((c) => {
    const lines = c.channels.map((one, i) => {
      const by = Math.abs(one.up);
      const how = one.kept ? ' 📌' : one.up === 0 ? '' : ` ${one.up > 0 ? '⬆️' : '⬇️'} ${by}`;
      return `${i + 1}. ${channel(one.id)}${how}`;
    });
    const off = c.sorted ? '' : '\n-# Not sorted.';
    const list = c.sorted ? `\n${fitList(lines, Math.floor(LISTS / shown.length), '\n')}` : '';
    return text(`**${mdName(c.name)}**${off}${list}`);
  });
  // Those that would move furthest are the ones someone may want to keep.
  const offered = [...every]
    .sort((a, b) => Number(b.kept) - Number(a.kept) || Math.abs(b.up) - Math.abs(a.up))
    .map((c) => ({ id: c.id, name: c.name, on: c.kept }));
  const areas = categories.slice(0, OPTIONS);
  return message([
    container(
      ACCENT,
      text(
        `## ${moving === 0 ? 'No channel moves' : `${plural(moving, 'channel')} would move`}\n**${orderCopy.names[by]}** comes first. Nothing has changed yet.${counting ? '\n-# Messages are still being counted, so the order can change a little.' : ''}`,
      ),
      ...lists,
      separator(),
      ...(offered.length > 0
        ? [row(pick(ids.order.previewKeep(by), offered, 'Keep these where they are', 0))]
        : []),
      ...(areas.length > 0
        ? [
            row(
              stringSelect(
                ids.order.previewSorted(by),
                areas.map((c) => ({ value: c.id, label: plainName(c.name), default: c.sorted })),
                { placeholder: 'Sort these categories', min: 0, max: areas.length },
              ),
            ),
          ]
        : []),
      row(button(ids.order.begin(by), 'Start sorting', 'success')),
    ),
  ]);
}

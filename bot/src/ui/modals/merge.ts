import { RadioGroupBuilder, type ModalBuilder } from 'discord.js';
import { z } from 'zod';
import { stringSelect } from '../components.js';
import { chunk, plainName, span } from '../text.js';
import {
  databaseId,
  label,
  modal,
  parse,
  value,
  type Parsed,
  type SubmittedFields,
} from './shared.js';

export interface MergeInput {
  /** `ids.mg.saveMerge(gameId)` or `ids.sug.saveMerge(updateId)`. */
  customId: string;
  name: string;
  /** Games it could become part of, not including itself. */
  others: { id: number; name: string; week: number }[];
  /** Preselected. */
  intoId?: number;
  /** The channel being merged away, when there is one. */
  channelName?: string;
}

const PER_MENU = 25;
/** Four menus, leaving a row for what happens to the old channel. */
const CEILING = 100;

/** Null when there is nothing to merge into. */
export function mergeModal(input: MergeInput): ModalBuilder | null {
  if (!input.others.length) return null;
  const active = [...input.others].sort((a, b) => b.week - a.week || a.id - b.id);
  const chosen = active.find((g) => g.id === input.intoId);
  const shown = (chosen ? [chosen, ...active.filter((g) => g !== chosen)] : active).slice(
    0,
    CEILING,
  );
  const single = shown.length <= PER_MENU;
  const lists = single
    ? [shown]
    : chunk(
        [...shown].sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })),
        PER_MENU,
      );
  const description = `Its channel gets everyone who plays ${plainName(input.name, 60)}`;
  const menus = lists.map((list, i) => {
    const select = stringSelect(
      `into${i}`,
      list.map((g) => ({
        value: String(g.id),
        label: plainName(g.name),
        default: g.id === input.intoId,
      })),
      { placeholder: 'Choose a game' },
    );
    if (!single) select.setRequired(false).setMinValues(0);
    const title = single ? 'Merge into' : `Merge into, ${span(list.map((g) => g.name))}`;
    return label(title, select, i === 0 ? description.slice(0, 100) : undefined);
  });

  const old = input.channelName
    ? label(
        `What happens to #${plainName(input.channelName)}`.slice(0, 45),
        new RadioGroupBuilder()
          .setCustomId('old')
          .setRequired(true)
          .addOptions([
            {
              value: 'archive',
              label: 'Archive it',
              description: 'Keeps the message history',
              default: true,
            },
            { value: 'delete', label: 'Delete it', description: 'Message history is lost' },
          ]),
      )
    : undefined;
  const parts = old ? [...menus, old] : menus;
  return modal(input.customId, `Merge ${plainName(input.name, 38)}`, parts);
}

const schema = z.object({
  into: z.tuple([databaseId]).transform(([id]) => id),
  old: z
    .enum(['archive', 'delete'])
    .nullish()
    .transform((v) => v ?? null),
});

export function parseMerge(fields: SubmittedFields): Parsed<z.output<typeof schema>> {
  const into = [...fields].filter(([id]) => /^into\d$/.test(id)).flatMap(([, f]) => f.values ?? []);
  return parse(
    schema,
    { into, old: value(fields, 'old') },
    { into: into.length ? 'Choose just one game.' : 'Choose a game to merge into.' },
  );
}

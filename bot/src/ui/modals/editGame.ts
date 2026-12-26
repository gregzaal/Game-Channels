import { cleanGameName } from '@game-channels/core';
import type { ModalBuilder } from 'discord.js';
import { z } from 'zod';
import { ids } from '../ids.js';
import { fitCount, plainName } from '../text.js';
import {
  label,
  modal,
  optionalId,
  parse,
  textChannelSelect,
  textInput,
  value,
  values,
  type Parsed,
  type SubmittedFields,
} from './shared.js';

export interface EditGameInput {
  id: number;
  name: string;
  matchNames: string[];
  /** Null for a thread game, which can't be moved to a channel here. */
  channelId: string | null;
}

/** Discord's most for a paragraph input. Anything shorter could drop names on saving. */
const MAX_NAMES = 4000;
const MAX_NAME = 100;

export function editGameModal(input: EditGameInput): ModalBuilder {
  const names = input.matchNames.map((n) => plainName(n));
  const parts = [
    label('Display name', textInput('name', { value: plainName(input.name), max: MAX_NAME })),
    label(
      'Names to look for',
      textInput('names', {
        paragraph: true,
        value: names.slice(0, fitCount(names, MAX_NAMES)).join('\n'),
        max: MAX_NAMES,
      }),
      'One per line, as Discord shows them',
    ),
  ];
  if (input.channelId) {
    parts.push(label('Channel', textChannelSelect('channel', { channelId: input.channelId })));
  }
  return modal(ids.mg.saveEdit(input.id), `Edit ${plainName(input.name, 40)}`, parts);
}

const gameName = z
  .string()
  .transform((s) => cleanGameName(s))
  .pipe(z.string().max(MAX_NAME));

const schema = z.object({
  name: gameName,
  names: z
    .string()
    .max(MAX_NAMES)
    .transform((s) => [...new Set(s.split('\n').flatMap((l) => cleanGameName(l) ?? []))])
    .pipe(z.array(z.string()).min(1)),
  channelId: optionalId,
});

const NEEDED = 'A display name and at least one name to look for are needed.';

export function parseEditGame(fields: SubmittedFields): Parsed<z.output<typeof schema>> {
  return parse(
    schema,
    {
      name: value(fields, 'name'),
      names: value(fields, 'names'),
      channelId: values(fields, 'channel'),
    },
    { name: NEEDED, names: NEEDED },
  );
}

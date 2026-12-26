import { CheckboxGroupBuilder, type ModalBuilder } from 'discord.js';
import { z } from 'zod';
import { text } from '../components.js';
import { ids } from '../ids.js';
import { mdName, plainName } from '../text.js';
import { label, modal, parse, values, type Parsed, type SubmittedFields } from './shared.js';

export interface DeleteInput {
  id: number;
  name: string;
  channelName: string;
  hasRole: boolean;
}

export function deleteModal(input: DeleteInput): ModalBuilder {
  const role = input.hasRole ? `, and the **${mdName(input.name)}** role` : '';
  return modal(ids.mg.saveDelete(input.id), `Delete ${plainName(input.name, 38)}`, [
    text(
      `This deletes the **#${mdName(input.channelName)}** channel and all of its messages${role}. It cannot be undone. Archiving keeps the messages.`,
    ),
    label(
      'Confirm',
      new CheckboxGroupBuilder()
        .setCustomId('sure')
        .setRequired(true)
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions({ value: 'yes', label: 'Delete it permanently' }),
    ),
  ]);
}

const schema = z.object({ sure: z.tuple([z.literal('yes')]) });

export function parseDelete(fields: SubmittedFields): Parsed<{ confirmed: true }> {
  const result = parse(
    schema,
    { sure: values(fields, 'sure') },
    { sure: 'Tick the box to confirm.' },
  );
  return result.ok ? { ok: true, value: { confirmed: true } } : result;
}

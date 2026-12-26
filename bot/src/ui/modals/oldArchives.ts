import type { ModalBuilder } from 'discord.js';
import { z } from 'zod';
import { stringSelect, text } from '../components.js';
import { ids } from '../ids.js';
import { label, modal, parse, values, type Parsed, type SubmittedFields } from './shared.js';

const CHOICES = [
  ['never', 'Never'],
  ['365', 'After 1 year'],
  ['730', 'After 2 years'],
] as const;

export function oldArchivesModal(input: { deleteArchivedAfterDays: number | null }): ModalBuilder {
  const current = String(input.deleteArchivedAfterDays ?? 'never');
  return modal(ids.setup.savePurge(), 'Old archives', [
    text(
      'Archived channels count towards the 500 that Discord allows. One with messages in it is never deleted unless you choose to here.\nEach one is listed in the updates channel 30 days before, with a button to keep it.',
    ),
    label(
      'Delete archived channels',
      stringSelect(
        'purge',
        CHOICES.map(([value, name]) => ({ value, label: name, default: value === current })),
      ),
      'Their messages are deleted with them',
    ),
  ]);
}

const schema = z.object({
  deleteArchivedAfterDays: z
    .tuple([z.enum(['never', '365', '730'])])
    .transform(([d]) => (d === 'never' ? null : (Number(d) as 365 | 730))),
});

export function parseOldArchives(fields: SubmittedFields): Parsed<z.output<typeof schema>> {
  return parse(schema, { deleteArchivedAfterDays: values(fields, 'purge') });
}

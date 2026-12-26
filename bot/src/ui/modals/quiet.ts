import type { ModalBuilder } from 'discord.js';
import { z } from 'zod';
import { stringSelect } from '../components.js';
import { ids } from '../ids.js';
import { label, modal, parse, values, type Parsed, type SubmittedFields } from './shared.js';

const CHOICES = [
  ['30', 'After 30 days'],
  ['60', 'After 60 days'],
  ['90', 'After 90 days'],
  ['never', 'Never'],
] as const;

export function quietModal(input: { quietDays: number | null }): ModalBuilder {
  const current = String(input.quietDays ?? 'never');
  return modal(ids.setup.saveQuiet(), 'Archive quiet channels', [
    label(
      'When to archive them',
      stringSelect(
        'quiet',
        CHOICES.map(([value, name]) => ({ value, label: name, default: value === current })),
      ),
      'No messages and nobody playing. Channels nobody ever wrote in are removed.',
    ),
  ]);
}

const schema = z.object({
  quietDays: z
    .tuple([z.enum(['30', '60', '90', 'never'])])
    .transform(([d]) => (d === 'never' ? null : (Number(d) as 30 | 60 | 90))),
});

export function parseQuiet(fields: SubmittedFields): Parsed<z.output<typeof schema>> {
  return parse(schema, { quietDays: values(fields, 'quiet') });
}

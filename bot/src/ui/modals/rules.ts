import { RadioGroupBuilder, type ModalBuilder } from 'discord.js';
import { z } from 'zod';
import { stringSelect } from '../components.js';
import { ids } from '../ids.js';
import {
  label,
  modal,
  optionalId,
  parse,
  textChannelSelect,
  value,
  values,
  type Parsed,
  type SubmittedFields,
} from './shared.js';

export interface RulesInput {
  createMode: 'auto' | 'ask' | 'manual';
  threshold: number;
  updatesChannelId: string | null;
  quietDays: number | null;
}

const THRESHOLDS = [2, 3, 4, 5, 8, 12, 20];
const QUIET = [
  ['30', 'After 30 days'],
  ['60', 'After 60 days'],
  ['90', 'After 90 days'],
  ['never', 'Never'],
] as const;

export function rulesModal(input: RulesInput): ModalBuilder {
  const mode = (value: RulesInput['createMode'], name: string, description?: string) => ({
    value,
    label: name,
    ...(description ? { description } : {}),
    default: value === input.createMode,
  });
  // A number set elsewhere still has to be on the list, or saving would change it.
  const thresholds = [...new Set([...THRESHOLDS, input.threshold])].sort((a, b) => a - b);
  const quiet = input.quietDays === null ? 'never' : String(input.quietDays);
  return modal(ids.setup.saveRules(), 'Rules', [
    label(
      'When enough people play a game',
      new RadioGroupBuilder()
        .setCustomId('mode')
        .setRequired(true)
        .addOptions([
          mode('auto', 'Create its channel'),
          mode('ask', 'Ask in the updates channel first'),
          mode('manual', 'Do nothing', 'Channels are only made with /addgame'),
        ]),
    ),
    label(
      'How many people is enough',
      stringSelect(
        'need',
        thresholds.map((n) => ({
          value: String(n),
          label: `${n} people`,
          default: n === input.threshold,
        })),
      ),
      'Different people who played it in the last 7 days',
    ),
    label(
      'Updates channel',
      textChannelSelect('updates', { channelId: input.updatesChannelId }),
      'Where I ask questions and report changes',
    ),
    label(
      'Archive quiet channels',
      stringSelect(
        'quiet',
        QUIET.map(([value, name]) => ({ value, label: name, default: value === quiet })),
      ),
      'No messages and nobody playing. Channels nobody ever wrote in are removed.',
    ),
  ]);
}

const schema = z.object({
  createMode: z.enum(['auto', 'ask', 'manual']),
  threshold: z.tuple([z.coerce.number().int().min(2).max(20)]).transform(([n]) => n),
  updatesChannelId: optionalId,
  quietDays: z
    .tuple([z.enum(['30', '60', '90', 'never'])])
    .transform(([d]) => (d === 'never' ? null : (Number(d) as 30 | 60 | 90))),
});

export function parseRules(fields: SubmittedFields): Parsed<z.output<typeof schema>> {
  return parse(schema, {
    createMode: value(fields, 'mode'),
    threshold: values(fields, 'need'),
    updatesChannelId: values(fields, 'updates'),
    quietDays: values(fields, 'quiet'),
  });
}

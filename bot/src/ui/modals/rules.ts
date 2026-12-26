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
}

const THRESHOLDS = [2, 3, 4, 5, 8, 12, 20];

export function rulesModal(input: RulesInput): ModalBuilder {
  const mode = (value: RulesInput['createMode'], name: string, description?: string) => ({
    value,
    label: name,
    ...(description ? { description } : {}),
    default: value === input.createMode,
  });
  // A number set elsewhere still has to be on the list, or saving would change it.
  const thresholds = [...new Set([...THRESHOLDS, input.threshold])].sort((a, b) => a - b);
  return modal(ids.setup.saveRules(), 'New channels', [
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
      'Where questions and changes are posted',
    ),
  ]);
}

const schema = z.object({
  createMode: z.enum(['auto', 'ask', 'manual']),
  threshold: z.tuple([z.coerce.number().int().min(2).max(20)]).transform(([n]) => n),
  updatesChannelId: optionalId,
});

export function parseRules(fields: SubmittedFields): Parsed<z.output<typeof schema>> {
  return parse(schema, {
    createMode: value(fields, 'mode'),
    threshold: values(fields, 'need'),
    updatesChannelId: values(fields, 'updates'),
  });
}

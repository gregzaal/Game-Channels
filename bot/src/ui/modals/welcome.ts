import { RadioGroupBuilder, type ModalBuilder } from 'discord.js';
import { z } from 'zod';
import { ids } from '../ids.js';
import type { WelcomeState } from '../views/welcomeMessage.js';
import {
  label,
  modal,
  parse,
  roleFilter,
  roleIds,
  textInput,
  value,
  values,
  type Parsed,
  type SubmittedFields,
} from './shared.js';

const MAX = 500;

export function welcomeModal(input: Omit<WelcomeState, 'enabled'>): ModalBuilder {
  return modal(ids.welcome.save(), 'Welcome message', [
    label(
      'Message',
      textInput('msg', { paragraph: true, value: input.text.slice(0, MAX), max: MAX }),
      '{user} and {game} are filled in for you',
    ),
    label(
      'Notification',
      new RadioGroupBuilder()
        .setCustomId('how')
        .setRequired(true)
        .addOptions([
          { value: 'quiet', label: 'Without a ping', default: !input.ping },
          { value: 'ping', label: 'With a ping', default: input.ping },
        ]),
      'People who arrive close together share one message',
    ),
    label(
      'Only welcome people with these roles',
      roleFilter('wroles', input.roleIds),
      'Leave empty to welcome everyone who is added',
    ),
  ]);
}

const schema = z.object({
  text: z
    .string()
    .max(MAX)
    .refine((s) => s.trim() !== ''),
  ping: z.enum(['quiet', 'ping']).transform((how) => how === 'ping'),
  roleIds,
});

export function parseWelcome(fields: SubmittedFields): Parsed<z.output<typeof schema>> {
  return parse(
    schema,
    { text: value(fields, 'msg'), ping: value(fields, 'how'), roleIds: values(fields, 'wroles') },
    { text: 'Enter a message.' },
  );
}

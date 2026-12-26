import { cleanGameName } from '@game-channels/core';
import { RoleSelectMenuBuilder, type ModalBuilder } from 'discord.js';
import { z } from 'zod';
import { ids } from '../ids.js';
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

/** `role` asks for an existing role too. */
export function addGameModal({ role = false } = {}): ModalBuilder {
  return modal(ids.setup.saveAdd(), 'Add a game', [
    label(
      'Game',
      textInput('name', { max: 100, placeholder: 'Hollow Knight: Silksong' }),
      "As Discord shows it under a member's name",
    ),
    label(
      'Use an existing channel',
      textChannelSelect('channel', { required: false, placeholder: 'Make a new one' }),
      "It will only be visible to the game's players. You are asked again before it changes.",
    ),
    ...(role
      ? [
          label(
            'Use an existing role',
            new RoleSelectMenuBuilder()
              .setCustomId('role')
              .setRequired(false)
              .setMinValues(0)
              .setPlaceholder('Make a new one'),
          ),
        ]
      : []),
  ]);
}

const schema = z.object({
  name: z
    .string()
    .transform((s) => cleanGameName(s))
    .pipe(z.string()),
  channelId: optionalId,
  roleId: optionalId,
});

export function parseAddGame(fields: SubmittedFields): Parsed<z.output<typeof schema>> {
  return parse(
    schema,
    {
      name: value(fields, 'name'),
      channelId: values(fields, 'channel'),
      roleId: values(fields, 'role'),
    },
    { name: 'Enter the name of a game.' },
  );
}

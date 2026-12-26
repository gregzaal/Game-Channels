import { MAX_INTRO_TEXT, defaultIntroText, type GuildSettings } from '@game-channels/core';
import type { ModalBuilder } from 'discord.js';
import { z } from 'zod';
import { ids } from '../ids.js';
import {
  label,
  modal,
  parse,
  textInput,
  value,
  type Parsed,
  type SubmittedFields,
} from './shared.js';

type Input = Pick<GuildSettings, 'introText' | 'autoJoin' | 'trackRoleIds'>;

export function introModal(settings: Input): ModalBuilder {
  return modal(ids.setup.saveIntro(), 'Channel message', [
    label(
      'Message at the top of each channel',
      textInput('msg', {
        paragraph: true,
        value: settings.introText ?? defaultIntroText(settings),
        max: MAX_INTRO_TEXT,
        required: false,
      }),
      "{game} and {num} become the game's name and number of players. Leave empty for the standard text.",
    ),
  ]);
}

/** The built-in texts, which stay unsaved so that they keep following the server's settings. */
const DEFAULTS = [true, false].map((autoJoin) => defaultIntroText({ autoJoin, trackRoleIds: [] }));

const schema = z.object({
  introText: z
    .string()
    .max(MAX_INTRO_TEXT)
    .default('')
    .transform((s) => s.replace(/\r\n/g, '\n').trim())
    .transform((s) => (s === '' || DEFAULTS.includes(s) ? null : s)),
});

export function parseIntro(fields: SubmittedFields): Parsed<z.output<typeof schema>> {
  return parse(schema, { introText: value(fields, 'msg') ?? undefined });
}

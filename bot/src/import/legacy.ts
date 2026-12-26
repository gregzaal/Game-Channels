import { z } from 'zod';

/** One game in the old bot's file. */
export interface OldGame {
  name: string;
  /** Names that lead to it. The old bot compared them without regard to case. */
  names: string[];
  channelId: string | null;
  roleId: string | null;
  /** Who left, so that playing it doesn't add them again. */
  left: string[];
}

/** What the old Python bot kept about one server, in `guilds/<server ID>.json`. */
export interface OldServer {
  guildId: string;
  enabled: boolean;
  /** People playing at the same time before a game got a channel. */
  threshold: number;
  requiredRoleId: string | null;
  /** Where the old bot said that it made a channel. */
  updatesChannelId: string | null;
  categoryId: string | null;
  directoryChannelId: string | null;
  games: OldGame[];
  /** Entries that can't be read, by name. */
  unreadable: string[];
  /** Pairs of names. The old bot had a place for them and never used it. */
  aliases: [string, string][];
  /** Names that must never get a channel. Not used by the old bot either. */
  blacklist: string[];
  /** Messages an admin wrote, by the setting they were in. */
  texts: { setting: string; text: string }[];
  /** Settings that nothing here knows. */
  unknown: string[];
}

/** An ID, which Python wrote as a number, or nothing: `0`, `""` and `null` all mean that. */
const optionalId = z
  .union([z.string(), z.number(), z.null()])
  .optional()
  .transform((v) => (/^[1-9]\d{16,19}$/.test(String(v)) ? String(v) : null));
const idList = z
  .array(z.union([z.string(), z.number()]))
  .default([])
  .transform((list) => list.map(String));

const optionalText = z
  .string()
  .nullish()
  .transform((v) => v ?? '');

const gameSchema = z.object({
  channel_id: optionalId,
  role_id: optionalId,
  games: z.array(z.string()).default([]),
  users_who_left: idList,
});

const TEXTS = ['welcome', 'welcome_old', 'subcommunity_announcement'] as const;
const serverSchema = z.object({
  enabled: z.boolean().default(false),
  playerthreshold: z.coerce.number().int().default(4),
  requiredrole: optionalId,
  admin_channel_id: optionalId,
  wrapper_category: optionalId,
  instructions_channel: optionalId,
  /** Its message. The new bot can't use it, because it is made in another way. */
  instructions_message: optionalId,
  subcommunities: z.record(z.unknown()).default({}),
  aliases: z.record(z.string()).default({}),
  blacklist: z.array(z.string()).default([]),
  welcome: optionalText,
  welcome_old: optionalText,
  subcommunity_announcement: optionalText,
});

/** IDs are larger than JavaScript's exact numbers, so those are read as text. */
function parseExactly(text: string): unknown {
  const reviver = (_: string, value: unknown, context?: { source?: string }): unknown =>
    typeof value === 'number' && !Number.isSafeInteger(value) ? (context?.source ?? value) : value;
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
}

/** Throws an error that says what is wrong with the file. */
export function parseOldServer(guildId: string, text: string): OldServer {
  let raw: unknown;
  try {
    raw = parseExactly(text.replace(/^\ufeff/, ''));
  } catch {
    throw new Error('It is not valid JSON.');
  }
  const parsed = serverSchema.safeParse(raw);
  if (!parsed.success) {
    const where = parsed.error.issues.map((i) => i.path.join('.') || 'the file').join(', ');
    throw new Error(`These settings can't be read: ${where}.`);
  }
  const data = parsed.data;
  const games: OldGame[] = [];
  const unreadable: string[] = [];
  for (const [name, entry] of Object.entries(data.subcommunities)) {
    const game = gameSchema.safeParse(entry);
    if (!game.success) {
      unreadable.push(name);
      continue;
    }
    games.push({
      name,
      names: [name, ...game.data.games],
      channelId: game.data.channel_id,
      roleId: game.data.role_id,
      left: game.data.users_who_left,
    });
  }
  return {
    guildId,
    enabled: data.enabled,
    threshold: data.playerthreshold,
    requiredRoleId: data.requiredrole,
    updatesChannelId: data.admin_channel_id,
    categoryId: data.wrapper_category,
    directoryChannelId: data.instructions_channel,
    games,
    unreadable,
    aliases: Object.entries(data.aliases),
    blacklist: data.blacklist,
    texts: TEXTS.flatMap((setting) =>
      data[setting].trim() === '' ? [] : [{ setting, text: data[setting] }],
    ),
    unknown: Object.keys(raw as object).filter((key) => !(key in serverSchema.shape)),
  };
}

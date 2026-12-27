import { z } from 'zod';
import { CHANNEL_ORDERS } from './channelOrder.js';

/** The welcome message's built-in text. */
export const DEFAULT_WELCOME_TEXT = 'Hey {user}! Welcome to the **{game}** channel!';
export const MAX_WELCOME_TEXT = 500;
export const MAX_INTRO_TEXT = 1_000;
/** Most roles one role filter can hold, for tracking and for the welcome message. */
export const MAX_FILTER_ROLES = 10;

export const CREATE_MODES = ['auto', 'ask', 'manual'] as const;
export type CreateMode = (typeof CREATE_MODES)[number];

export const QUIET_DAYS = [30, 60, 90] as const;
export const DELETE_ARCHIVED_AFTER_DAYS = [365, 730] as const;

const snowflake = z.string().regex(/^\d{17,20}$/, 'not a Discord id');
const roleIds = z.array(snowflake).max(MAX_FILTER_ROLES);
const oneOf = <const T extends readonly [number, ...number[]]>(values: T) =>
  z.custom<T[number]>((v) => (values as readonly unknown[]).includes(v), {
    message: `must be one of ${values.join(', ')}`,
  });

const welcomeFields = {
  enabled: z.boolean(),
  /** False sends the message without a notification. */
  ping: z.boolean(),
  text: z
    .string()
    .max(MAX_WELCOME_TEXT)
    .refine((s) => s.trim() !== '', 'must not be empty'),
  /** Only people with one of these are welcomed. Empty means everyone. */
  roleIds,
};

const settingsFields = {
  enabled: z.boolean(),
  createMode: z.enum(CREATE_MODES),
  /** Different people who must play a game within 7 days before it gets a channel. */
  threshold: z.number().int().min(2).max(20),
  autoJoin: z.boolean(),
  /** The message at the top of every channel. Null means {@link defaultIntroText}. */
  introText: z
    .string()
    .max(MAX_INTRO_TEXT)
    .refine((s) => s.trim() !== '', 'must not be empty')
    .nullable(),
  /** Only people with one of these are tracked. Empty means everyone. */
  trackRoleIds: roleIds,
  updatesChannelId: snowflake.nullable(),
  /** How game channels are sorted within their category. */
  channelOrder: z.enum(CHANNEL_ORDERS),
  quietDays: oneOf(QUIET_DAYS).nullable(),
  deleteArchivedAfterDays: oneOf(DELETE_ARCHIVED_AFTER_DAYS).nullable(),
  /** When `deleteArchivedAfterDays` was last changed. Written by {@link applySettingsPatch}. */
  deleteArchivedSetAt: z.string().datetime().nullable(),
  /** When counting started. Null until the bot records the invite. */
  trackingSince: z.string().datetime().nullable(),
  /** When an admin first switched the bot on. Tells a paused server from a new one. */
  switchedOnAt: z.string().datetime().nullable(),
};

/**
 * `guilds.settings` as the bot reads it: every key present, defaults filled in.
 *
 * A value this build can't read fails the whole record instead of falling back to its
 * default. The default for `trackRoleIds` is "everyone", so a fallback there would start
 * recording people the admin excluded.
 */
export const guildSettingsSchema = z.object({
  enabled: settingsFields.enabled.default(false),
  createMode: settingsFields.createMode.default('auto'),
  threshold: settingsFields.threshold.default(4),
  autoJoin: settingsFields.autoJoin.default(true),
  introText: settingsFields.introText.default(null),
  trackRoleIds: settingsFields.trackRoleIds.default([]),
  welcome: z
    .object({
      enabled: welcomeFields.enabled.default(false),
      ping: welcomeFields.ping.default(false),
      text: welcomeFields.text.default(DEFAULT_WELCOME_TEXT),
      roleIds: welcomeFields.roleIds.default([]),
    })
    .default({}),
  updatesChannelId: settingsFields.updatesChannelId.default(null),
  channelOrder: settingsFields.channelOrder.default('active'),
  quietDays: settingsFields.quietDays.default(60),
  deleteArchivedAfterDays: settingsFields.deleteArchivedAfterDays.default(null),
  deleteArchivedSetAt: settingsFields.deleteArchivedSetAt.default(null),
  trackingSince: settingsFields.trackingSince.default(null),
  switchedOnAt: settingsFields.switchedOnAt.default(null),
});

export type GuildSettings = z.infer<typeof guildSettingsSchema>;
export type WelcomeSettings = GuildSettings['welcome'];

/** Whether anyone who plays a game is added to its channel, unless they opted out. */
export const addsEveryone = (s: Pick<GuildSettings, 'autoJoin' | 'trackRoleIds'>): boolean =>
  s.autoJoin && s.trackRoleIds.length === 0;

/** The built-in introduction, which only promises adding where the server does it. */
export function defaultIntroText(s: Pick<GuildSettings, 'autoJoin' | 'trackRoleIds'>): string {
  const adding = addsEveryone(s) ? 'Anyone who plays it is added automatically. ' : '';
  return `# {game}\nWelcome to the **{game}** channel!\n\nThere are \`{num}\` players here.\n\n${adding}Have fun!`;
}

/** Reads stored settings. Throws a `ZodError` on a corrupt value, which quarantines the guild. */
export function parseGuildSettings(raw: unknown): GuildSettings {
  return guildSettingsSchema.parse(raw ?? {});
}

/**
 * A change to settings, from a form or the website. Unknown keys are refused, since here
 * they are a caller's mistake and not a newer build's data.
 */
export const guildSettingsPatchSchema = z
  .object({ ...settingsFields, welcome: z.object(welcomeFields).partial().strict() })
  .omit({ deleteArchivedSetAt: true })
  .partial()
  .strict();

export type GuildSettingsPatch = z.input<typeof guildSettingsPatchSchema>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Applies a change to the stored settings and returns the whole object to store.
 *
 * Keys this build doesn't know are kept, at the top level and inside `welcome`, so an
 * older instance never drops what a newer one wrote. Only the keys in the patch are
 * written: defaults stay out of the database, so a later change to one reaches every
 * server that never chose a value. Read and write must share a transaction.
 */
export function applySettingsPatch(
  stored: unknown,
  patch: GuildSettingsPatch,
  now: Date,
): Record<string, unknown> {
  const { welcome, ...changes } = guildSettingsPatchSchema.parse(patch);
  const base = isRecord(stored) ? stored : {};
  const before = parseGuildSettings(base);

  const next: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(changes)) {
    if (value !== undefined) next[key] = value;
  }
  if (welcome) {
    const merged: Record<string, unknown> = isRecord(base.welcome) ? { ...base.welcome } : {};
    for (const [key, value] of Object.entries(welcome)) {
      if (value !== undefined) merged[key] = value;
    }
    next.welcome = merged;
  }

  // Any change restarts the 30 days in which nothing is deleted.
  const deleteAfter = changes.deleteArchivedAfterDays;
  if (deleteAfter !== undefined && deleteAfter !== before.deleteArchivedAfterDays) {
    next.deleteArchivedSetAt = deleteAfter === null ? null : now.toISOString();
  }

  parseGuildSettings(next);
  return next;
}

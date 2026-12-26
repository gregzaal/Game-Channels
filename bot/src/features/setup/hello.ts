import {
  parseGuildSettings,
  type GuildRepository,
  type GuildSettingsReader,
  type Logger,
  type SettingsRepository,
} from '@game-channels/core';
import { ChannelType, PermissionFlagsBits, type Client, type Guild } from 'discord.js';
import type { MessageView } from '../../ui/components.js';
import { helloView } from '../../ui/views/setup.js';

export interface HelloDeps {
  client: Client;
  guilds: Pick<GuildRepository, 'claimOnce'>;
  settings: GuildSettingsReader;
  changes: Pick<SettingsRepository, 'change'>;
  sendMessage: (guildId: string, channelId: string, view: MessageView) => Promise<{ ok: boolean }>;
  docsUrl: string;
  logger: Logger;
  now?: () => Date;
}

/** An invite can happen while the bot is down. One older than this isn't news any more. */
const RECENT_MS = 24 * 60 * 60_000;

/**
 * Called whenever a server becomes available. Records when counting started, and greets a
 * server the bot was just added to, once ever.
 */
export async function greetServer(deps: HelloDeps, guildId: string): Promise<void> {
  const { client, settings, changes, guilds, logger } = deps;
  const now = deps.now?.() ?? new Date();
  const { trackingSince, enabled } = parseGuildSettings((await settings.ensure(guildId)).settings);
  if (trackingSince === null) {
    await changes.change(guildId, (current) =>
      current.trackingSince === null ? { trackingSince: now.toISOString() } : null,
    );
  }

  const guild = client.guilds.cache.get(guildId);
  if (!guild || enabled || now.getTime() - guild.joinedTimestamp > RECENT_MS) return;
  const channelId = helloChannel(guild);
  if (!channelId) {
    logger.info({ guildId }, 'no channel to say hello in');
    return;
  }
  // Claimed first, so that a failure can cost the card but never repeat it.
  if (!(await guilds.claimOnce(guildId, 'helloSentAt', now))) return;
  const { ok } = await deps.sendMessage(guildId, channelId, helloView({ docsUrl: deps.docsUrl }));
  if (!ok) logger.info({ guildId }, 'could not say hello');
}

/** Where Discord posts its own welcomes, or else the first text channel the bot can write in. */
export function helloChannel(guild: Guild): string | undefined {
  const me = guild.members.me;
  if (!me) return undefined;
  const text = [...guild.channels.cache.values()]
    .filter((c) => c.type === ChannelType.GuildText)
    .sort((a, b) => a.rawPosition - b.rawPosition);
  const first = text.filter((c) => c.id === guild.systemChannelId);
  return [...first, ...text].find((c) =>
    c.permissionsFor(me).has(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages),
  )?.id;
}

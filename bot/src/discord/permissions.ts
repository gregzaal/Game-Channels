import type { PermissionsBitField } from 'discord.js';
import { OAuth2Scopes } from 'discord.js';

/**
 * Everything the bot asks for when it is added. It holds some of these only because Discord
 * refuses to let a bot deny a permission it doesn't have itself. Never Administrator.
 */
export const INVITE_PERMISSIONS = 395405495376n;

/** What Discord's own settings call them, where the API's name reads differently. */
const NAMES: Record<string, string> = {
  ViewChannel: 'View Channels',
  SendMessagesInThreads: 'Send Messages in Threads',
};

/** The permissions the bot asks for and doesn't have, as Discord names them. */
export function missingPermissions(held: Readonly<PermissionsBitField>): string[] {
  return held
    .missing(INVITE_PERMISSIONS)
    .map((name) => NAMES[name] ?? name.replace(/(?<=[a-z])(?=[A-Z])/g, ' '));
}

export function inviteUrl(clientId: string): string {
  const query = new URLSearchParams({
    client_id: clientId,
    permissions: String(INVITE_PERMISSIONS),
    scope: `${OAuth2Scopes.Bot} ${OAuth2Scopes.ApplicationsCommands}`,
  });
  return `https://discord.com/oauth2/authorize?${query}`;
}

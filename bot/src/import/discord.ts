import { Client, type RESTOptions } from 'discord.js';
import { RestDiscordActions } from '../features/games/index.js';
import {
  unwrap,
  type Failure,
  type MemberRoles,
  type Result,
} from '../features/games/discordActions.js';
import type { ServerNow, Unseen } from './plan.js';

export { POWERS } from '../features/games/index.js';
export type { ChannelInfo, MemberRoles, RoleInfo } from '../features/games/discordActions.js';

/** What the importer asks Discord. It only reads. */
export type DiscordReader = Pick<
  RestDiscordActions,
  'identify' | 'serverName' | 'listChannels' | 'getChannel' | 'listRoles' | 'listMembers'
>;

/**
 * Reads over HTTP only. A second connection to the gateway with the same token would split
 * the events between the old bot and this.
 */
export function createReader(
  token: string,
  makeRequest?: RESTOptions['makeRequest'],
): DiscordReader {
  const client = new Client({ intents: [], ...(makeRequest ? { rest: { makeRequest } } : {}) });
  client.token = token;
  return new RestDiscordActions(client);
}

/** Everyone in the server, read once, 1,000 at a time. */
async function everyone(reader: DiscordReader, guildId: string): Promise<Result<MemberRoles[]>> {
  const members: MemberRoles[] = [];
  for (let after = '0'; ; ) {
    const page = await reader.listMembers(guildId, after);
    if (!page.ok) return page;
    members.push(...page.value);
    const last = page.value.at(-1);
    if (!last || page.value.length < 1_000) return { ok: true, value: members };
    after = last.userId;
  }
}

/**
 * Fails with `missing` or `forbidden` when the bot isn't in the server.
 *
 * Discord's list leaves out channels the bot can't see, so each of `wanted` that isn't in it
 * is asked for by its ID. Only "unknown channel" means that it is gone.
 */
export async function readServer(
  reader: DiscordReader,
  botId: string,
  guildId: string,
  wanted: readonly (string | null)[],
): Promise<{ ok: true; value: ServerNow } | { ok: false; failure: Failure }> {
  const name = await reader.serverName(guildId);
  if (!name.ok) return name;
  const members = unwrap(await everyone(reader, guildId));
  const roles = unwrap(await reader.listRoles(guildId));
  const listed = unwrap(await reader.listChannels(guildId));
  const channels = listed.filter((c) => !c.hidden);
  const unseen = new Map<string, Unseen>();
  const known = new Set(channels.map((c) => c.id));
  for (const id of new Set(wanted)) {
    if (id === null || known.has(id)) continue;
    const channel = await reader.getChannel(guildId, id).catch(() => null);
    if (channel?.ok && !channel.value.hidden) channels.push(channel.value);
    else if (channel?.ok || channel?.failure.kind === 'forbidden') unseen.set(id, 'hidden');
    else if (channel?.failure.kind !== 'missing') unseen.set(id, 'unclear');
  }
  return { ok: true, value: { name: name.value, botId, channels, unseen, roles, members } };
}

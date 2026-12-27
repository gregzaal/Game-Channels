import { snowflakeAt, snowflakeTime } from '@game-channels/core';
import type { GamesContext } from './context.js';
import { DiscordRefusedError } from './discordActions.js';
import { ServerUnavailableError } from './placement.js';

/** Of 100 messages each. */
export const WRITER_PAGES = 5;
const DAYS = 90;
const DAY_MS = 86_400_000;
const PAGE = 100;

export interface Written {
  userIds: string[];
  /** For the next page, or null when that was the last one. */
  before: string | null;
}

/**
 * Who wrote in a channel in the last 90 days, one page of messages at a time. Leaves out
 * bots, people who left the server or can't see the channel any more, and those who don't want
 * to be added to anything. So it has to be asked before the channel becomes private.
 *
 * Call it in a turn, and not after anything that must not happen twice.
 *
 * @param before from the last answer, or null to begin
 */
export async function peopleWhoWrote(
  ctx: GamesContext,
  guildId: string,
  channelId: string,
  before: string | null,
): Promise<Written> {
  const { discord, prefs } = ctx.deps;
  const now = ctx.now();
  const page = await discord.messagesBefore(guildId, channelId, before ?? snowflakeAt(now));
  if (!page.ok) {
    // It may not read the history there, which is no reason not to use the channel.
    if (page.failure.kind === 'forbidden' || page.failure.kind === 'missing') {
      return { userIds: [], before: null };
    }
    throw new DiscordRefusedError(page.failure);
  }
  // Without it nobody seems to see the channel, and all of them would lose it.
  if (!discord.cachedChannel(guildId, channelId)) throw new ServerUnavailableError();
  const from = now.getTime() - DAYS * DAY_MS;
  const lately = page.value.filter((m) => snowflakeTime(m.id).getTime() >= from);
  const authors = [...new Set(lately.flatMap((m) => (m.written ? m.authorId : [])))];
  const members = ctx.members(guildId, authors);
  const optedOut = (await prefs.optedOut([guildId])).get(guildId);
  return {
    userIds: authors.filter((id) => {
      const member = members.get(id);
      if (member?.bot !== false || optedOut?.has(id)) return false;
      return discord.canSee(guildId, channelId, id, member.roles);
    }),
    before: lately.length < PAGE ? null : lately.at(-1)!.id,
  };
}

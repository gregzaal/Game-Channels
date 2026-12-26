import type { GuildResourceRepository } from '@game-channels/core';
import type { DirectoryStore } from './types.js';

/** Keeps the directory's ids in `guild_resources`. */
export function directoryStore(
  resources: Pick<GuildResourceRepository, 'list' | 'put'>,
): DirectoryStore {
  const save = (
    guildId: string,
    kind: 'directory_channel' | 'directory_message',
    discordId: string,
    contentHash: string | null = null,
  ): Promise<void> => resources.put({ guildId, kind, ordinal: 0, discordId, contentHash });

  return {
    async get(guildId) {
      const [channel] = await resources.list(guildId, 'directory_channel');
      const [message] = await resources.list(guildId, 'directory_message');
      return {
        channelId: channel?.discordId,
        messageId: message?.discordId,
        contentHash: message?.contentHash ?? undefined,
        ...(channel && !channel.managed ? { unwanted: true } : {}),
      };
    },
    saveChannel: (guildId, channelId) => save(guildId, 'directory_channel', channelId),
    saveMessage: (guildId, messageId, hash) => save(guildId, 'directory_message', messageId, hash),
  };
}

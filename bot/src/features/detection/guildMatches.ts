import type { GuildMatch, GuildMatchReader } from '@game-channels/core';
import { PerGuild } from './perGuild.js';

/** `guild_game_matches` in memory. Call `invalidate` after writing one. */
export class GuildMatches extends PerGuild<ReadonlyMap<number, GuildMatch>> {
  constructor(reader: Pick<GuildMatchReader, 'load'>) {
    super((guildIds) => reader.load(guildIds), new Map());
  }
}

import { inArray } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { guildGameMatches } from '../db/schema.js';
import type { GuildMatch } from '../domain/matching.js';

/** Reads what one server does with catalogue games, keyed by `games.id`. */
export class GuildMatchReader {
  constructor(private readonly db: Database) {}

  /** A server without any rows is missing from the answer. */
  async load(guildIds: readonly string[]): Promise<Map<string, Map<number, GuildMatch>>> {
    const byGuild = new Map<string, Map<number, GuildMatch>>();
    if (guildIds.length === 0) return byGuild;
    const rows = await this.db
      .select()
      .from(guildGameMatches)
      .where(inArray(guildGameMatches.guildId, [...guildIds]));
    for (const { guildId, gameId, disposition, guildGameId } of rows) {
      const matches = byGuild.get(guildId) ?? new Map<number, GuildMatch>();
      matches.set(gameId, { disposition, guildGameId });
      byGuild.set(guildId, matches);
    }
    return byGuild;
  }
}

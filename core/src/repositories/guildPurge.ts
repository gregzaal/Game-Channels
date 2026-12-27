import { sql, type SQL } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { SETTINGS_INVALIDATE_CHANNEL } from '../db/notify.js';

/** How long the bot must have been gone, without a break, before a server is forgotten. */
export const SERVER_RETENTION_DAYS = 30;

/**
 * Every table with a `guild_id`, children before parents. A test compares this with the
 * schema, so a new table can't be forgotten.
 *
 * `alerts` rows name a server without such a column, and are deleted too. What stays holds
 * nothing about a person: `metrics_hourly` and `metrics_daily` (counts, some keyed by server
 * ID) and `ops_audit` (what operators and the bot did, deleted after a year).
 */
export const SERVER_TABLES = [
  'game_requests',
  'game_request_waits',
  'operations',
  'updates',
  'memberships',
  'member_prefs',
  'guild_game_matches',
  'channel_message_days',
  'channel_orders',
  'guild_games',
  'guild_resources',
  'play_activity',
  'guild_fleet_presence',
  'guilds',
] as const;

type Query = Pick<Database, 'execute'>;

/** Forgets servers that removed the bot. Nothing here touches Discord. */
export class GuildPurgeRepository {
  constructor(private readonly db: Database) {}

  /**
   * The servers that every fleet which has seen them left at or before `cutoff`, longest
   * gone first. A server with no record of a fleet is never one of them.
   */
  async removedSince(cutoff: Date): Promise<string[]> {
    const rows = await this.gone(this.db, cutoff, sql`true`);
    return rows.map((r) => r.guild_id);
  }

  /** How many servers there is anything about. */
  async countKnown(): Promise<number> {
    const result = await this.db.execute(sql`
      SELECT count(*)::int AS count FROM (
        SELECT guild_id FROM guilds UNION SELECT guild_id FROM guild_fleet_presence
      ) known`);
    return (result.rows[0] as { count: number }).count;
  }

  /**
   * Deletes everything about one server, if the bot is still recorded as gone once its rows
   * are locked. A return that is being written at that moment is waited for and wins.
   *
   * A blocked server keeps a bare row, so that removing the bot doesn't lift the block.
   * Returns the number of rows deleted, or null if the server was left alone.
   */
  async purge(guildId: string, cutoff: Date): Promise<number | null> {
    return this.db.transaction(async (tx) => {
      const locked = await tx.execute(
        sql`SELECT auth_status FROM guilds WHERE guild_id = ${guildId} FOR UPDATE`,
      );
      await tx.execute(
        sql`SELECT 1 FROM guild_fleet_presence WHERE guild_id = ${guildId} FOR UPDATE`,
      );
      // A new statement, so it sees whatever was committed while this waited for the locks.
      const still = await this.gone(tx, cutoff, sql`p.guild_id = ${guildId}`);
      if (still.length === 0) return null;

      let deleted = 0;
      for (const table of SERVER_TABLES) {
        const result = await tx.execute(
          sql`DELETE FROM ${sql.identifier(table)} WHERE guild_id = ${guildId}`,
        );
        deleted += result.rowCount ?? 0;
      }
      const alerts = await tx.execute(
        sql`DELETE FROM alerts WHERE target = ${guildId} OR details->>'guildId' = ${guildId}`,
      );
      deleted += alerts.rowCount ?? 0;

      if ((locked.rows[0] as { auth_status?: string } | undefined)?.auth_status === 'blocked') {
        await tx.execute(
          sql`INSERT INTO guilds (guild_id, auth_status) VALUES (${guildId}, 'blocked')`,
        );
      }
      // Sent on commit, so that no process goes on using cached settings.
      await tx.execute(sql`SELECT pg_notify(${SETTINGS_INVALIDATE_CHANNEL}, ${guildId})`);
      return deleted;
    });
  }

  private async gone(db: Query, cutoff: Date, only: SQL): Promise<{ guild_id: string }[]> {
    const result = await db.execute(sql`
      SELECT p.guild_id
        FROM guild_fleet_presence p
        LEFT JOIN guilds g ON g.guild_id = p.guild_id
       WHERE ${only}
       GROUP BY p.guild_id
      HAVING bool_and(p.removed_at IS NOT NULL AND p.removed_at <= ${cutoff})
         AND coalesce(max(g.bot_removed_at) <= ${cutoff}, true)
       ORDER BY max(p.removed_at), p.guild_id`);
    return result.rows as { guild_id: string }[];
  }
}

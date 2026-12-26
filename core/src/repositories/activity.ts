import { sql, type SQL } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { activityWindowStart } from '../domain/thresholds.js';

/** One person seen playing one game, with the UTC day and nothing more precise. */
export interface ActivityEntry {
  guildId: string;
  gameId: number;
  userId: string;
  day: string;
}

export interface MemberRef {
  guildId: string;
  userId: string;
}

const inGames = (ids: readonly number[]): SQL =>
  sql`game_id IN (SELECT value::bigint FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;

/** Who played what in the last 7 days. The only presence data that is stored. */
export class ActivityRepository {
  constructor(private readonly db: Database) {}

  /**
   * Stores a batch in one statement, and returns the entries that are new for their day.
   *
   * Opted-out people are left out here as well as in memory, so a choice made on another
   * instance or a moment ago still holds. `guild_games.last_played_on` moves along in the
   * same statement. Give each person and game at most once per batch.
   */
  async record(entries: readonly ActivityEntry[]): Promise<ActivityEntry[]> {
    if (entries.length === 0) return [];
    const input = JSON.stringify(
      entries.map((e) => ({ g: e.guildId, a: e.gameId, u: e.userId, d: e.day })),
    );
    const result = await this.db.execute<{ g: string; a: string; u: string; d: string }>(sql`
      WITH written AS (
        INSERT INTO play_activity (guild_id, game_id, user_id, last_seen_on)
        SELECT i.g, i.a, i.u, i.d
          FROM jsonb_to_recordset(${input}::jsonb) AS i(g text, a bigint, u text, d date)
         WHERE NOT EXISTS (
           SELECT 1 FROM member_prefs p
            WHERE p.guild_id = i.g AND p.user_id = i.u AND NOT p.auto_add)
        ON CONFLICT (guild_id, game_id, user_id) DO UPDATE
          SET last_seen_on = excluded.last_seen_on
          WHERE play_activity.last_seen_on < excluded.last_seen_on
        RETURNING guild_id, game_id, user_id, last_seen_on
      ), played AS (
        UPDATE guild_games gg SET last_played_on = latest.day
          FROM (
            SELECT m.guild_game_id AS id, max(w.last_seen_on) AS day
              FROM written w
              JOIN guild_game_matches m
                ON m.guild_id = w.guild_id AND m.game_id = w.game_id AND m.disposition = 'match'
             GROUP BY 1
          ) latest
         WHERE gg.id = latest.id
           AND (gg.last_played_on IS NULL OR gg.last_played_on < latest.day)
      )
      SELECT guild_id AS g, game_id::text AS a, user_id AS u, last_seen_on::text AS d FROM written
    `);
    return result.rows.map((r) => ({
      guildId: r.g,
      gameId: Number(r.a),
      userId: r.u,
      day: r.d,
    }));
  }

  /**
   * Different people who played any of these games within the window. Takes several
   * games because a server can send more than one to the same channel.
   */
  async countPlayers(guildId: string, gameIds: readonly number[], now: Date): Promise<number> {
    const result = await this.db.execute<{ n: string }>(sql`
      SELECT count(DISTINCT user_id)::text AS n FROM play_activity
       WHERE guild_id = ${guildId} AND ${inGames(gameIds)}
         AND last_seen_on >= ${activityWindowStart(now)}::date`);
    return Number(result.rows[0]?.n ?? 0);
  }

  /** The people {@link countPlayers} counts. */
  async playersOf(guildId: string, gameIds: readonly number[], now: Date): Promise<string[]> {
    const result = await this.db.execute<{ user_id: string }>(sql`
      SELECT DISTINCT user_id FROM play_activity
       WHERE guild_id = ${guildId} AND ${inGames(gameIds)}
         AND last_seen_on >= ${activityWindowStart(now)}::date
       ORDER BY user_id`);
    return result.rows.map((r) => r.user_id);
  }

  /** The last UTC day anyone played one of these games, if it is still stored. */
  async lastPlayed(guildId: string, gameIds: readonly number[]): Promise<string | null> {
    const result = await this.db.execute<{ day: string | null }>(sql`
      SELECT max(last_seen_on)::text AS day FROM play_activity
       WHERE guild_id = ${guildId} AND ${inGames(gameIds)}`);
    return result.rows[0]?.day ?? null;
  }

  /** For people who left a server. */
  async forget(members: readonly MemberRef[]): Promise<void> {
    if (members.length === 0) return;
    const input = JSON.stringify(members.map((m) => ({ g: m.guildId, u: m.userId })));
    await this.db.execute(sql`
      DELETE FROM play_activity p
       USING jsonb_to_recordset(${input}::jsonb) AS i(g text, u text)
       WHERE p.guild_id = i.g AND p.user_id = i.u`);
  }

  /** Everyone with something stored in a server. */
  async peopleIn(guildId: string): Promise<string[]> {
    const result = await this.db.execute<{ user_id: string }>(
      sql`SELECT DISTINCT user_id FROM play_activity WHERE guild_id = ${guildId}`,
    );
    return result.rows.map((r) => r.user_id);
  }

  /** Deletes what is past the window, and anything of a person who has opted out. */
  async purge(now: Date): Promise<number> {
    const result = await this.db.execute(sql`
      DELETE FROM play_activity p
       WHERE p.last_seen_on < ${activityWindowStart(now)}::date
          OR EXISTS (
            SELECT 1 FROM member_prefs m
             WHERE m.guild_id = p.guild_id AND m.user_id = p.user_id AND NOT m.auto_add)`);
    return result.rowCount ?? 0;
  }
}

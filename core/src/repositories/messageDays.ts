import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { channelMessageDays } from '../db/schema.js';
import { MAX_WRITERS, MESSAGE_DAYS } from '../domain/channelOrder.js';
import { utcDay } from '../domain/thresholds.js';

const DAY_MS = 86_400_000;

/** The first UTC day whose messages still count. */
export const messagesSince = (now: Date): string =>
  utcDay(new Date(now.getTime() - MESSAGE_DAYS * DAY_MS));

/** How many people wrote in each game's channel on each day. Never who. */
export class MessageDayRepository {
  constructor(private readonly db: Database) {}

  /** Replaces what is there about these days, so that counting twice changes nothing. */
  async save(
    guildId: string,
    guildGameId: number,
    days: ReadonlyMap<string, number>,
  ): Promise<void> {
    if (days.size === 0) return;
    const rows = [...days].map(([day, writers]) => ({
      guildId,
      guildGameId,
      day,
      writers: Math.min(MAX_WRITERS, writers),
    }));
    await this.db
      .insert(channelMessageDays)
      .values(rows)
      .onConflictDoUpdate({
        target: [channelMessageDays.guildGameId, channelMessageDays.day],
        set: { writers: sql`excluded.writers` },
      });
  }

  /** Per game, with how many days ago each day was. */
  async recent(
    guildId: string,
    now: Date,
  ): Promise<Map<number, { age: number; writers: number }[]>> {
    const rows = await this.db
      .select()
      .from(channelMessageDays)
      .where(
        and(
          eq(channelMessageDays.guildId, guildId),
          gte(channelMessageDays.day, messagesSince(now)),
        ),
      );
    const today = Date.parse(utcDay(now));
    const games = new Map<number, { age: number; writers: number }[]>();
    for (const { guildGameId, day, writers } of rows) {
      const days = games.get(guildGameId) ?? [];
      days.push({ age: Math.round((today - Date.parse(day)) / DAY_MS), writers });
      games.set(guildGameId, days);
    }
    return games;
  }

  async forget(guildGameIds: readonly number[]): Promise<void> {
    if (guildGameIds.length === 0) return;
    await this.db
      .delete(channelMessageDays)
      .where(inArray(channelMessageDays.guildGameId, [...guildGameIds]));
  }

  async purge(now: Date): Promise<number> {
    const result = await this.db
      .delete(channelMessageDays)
      .where(lt(channelMessageDays.day, messagesSince(now)));
    return result.rowCount ?? 0;
  }
}

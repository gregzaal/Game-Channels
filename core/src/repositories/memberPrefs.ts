import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { guilds, memberPrefs, playActivity } from '../db/schema.js';

/** Whether a person wants to be added automatically, per server. No row means yes. */
export class MemberPrefsRepository {
  constructor(private readonly db: Database) {}

  /** Who opted out in each server. A server where nobody did is missing from the answer. */
  async optedOut(guildIds: readonly string[]): Promise<Map<string, Set<string>>> {
    const byGuild = new Map<string, Set<string>>();
    if (guildIds.length === 0) return byGuild;
    const rows = await this.db
      .select({ guildId: memberPrefs.guildId, userId: memberPrefs.userId })
      .from(memberPrefs)
      .where(and(inArray(memberPrefs.guildId, [...guildIds]), eq(memberPrefs.autoAdd, false)));
    for (const { guildId, userId } of rows) {
      const people = byGuild.get(guildId) ?? new Set<string>();
      byGuild.set(guildId, people.add(userId));
    }
    return byGuild;
  }

  async isAutoAdd(guildId: string, userId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ autoAdd: memberPrefs.autoAdd })
      .from(memberPrefs)
      .where(and(eq(memberPrefs.guildId, guildId), eq(memberPrefs.userId, userId)));
    return row?.autoAdd ?? true;
  }

  /**
   * Turning it off also deletes what is stored about the person's games here. In the bot,
   * call `Detector.setAutoAdd` instead, which also clears what is still in memory.
   */
  async setAutoAdd(guildId: string, userId: string, autoAdd: boolean): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(guilds).values({ guildId }).onConflictDoNothing();
      await tx
        .insert(memberPrefs)
        .values({ guildId, userId, autoAdd })
        .onConflictDoUpdate({
          target: [memberPrefs.guildId, memberPrefs.userId],
          set: { autoAdd },
        });
      if (!autoAdd) {
        await tx
          .delete(playActivity)
          .where(and(eq(playActivity.guildId, guildId), eq(playActivity.userId, userId)));
      }
    });
  }
}

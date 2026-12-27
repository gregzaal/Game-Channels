import { and, eq, gte, inArray, ne, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  gameRequests,
  gameRequestWaits,
  guildGameMatches,
  guildGames,
  memberPrefs,
  memberships,
  playActivity,
} from '../db/schema.js';
import type { MembershipSource, MembershipState } from '../domain/gameTypes.js';
import { activityWindowStart } from '../domain/thresholds.js';

export type MembershipRecord = typeof memberships.$inferSelect;

/** Members, whatever Discord has been told so far. */
const IN: MembershipState[] = ['joining', 'joined'];

/**
 * Who is in which game.
 *
 * Every change to someone's access is written here first as `joining` or `leaving`, then
 * made in Discord, then settled. `settle` only touches rows still in the state it expects,
 * so a late answer can't undo what the person did since.
 */
export class MembershipRepository {
  constructor(private readonly db: Database) {}

  async get(
    guildId: string,
    userId: string,
    guildGameId: number,
  ): Promise<MembershipRecord | undefined> {
    const [row] = await this.db
      .select()
      .from(memberships)
      .where(
        and(
          eq(memberships.guildId, guildId),
          eq(memberships.userId, userId),
          eq(memberships.guildGameId, guildGameId),
        ),
      );
    return row;
  }

  async ofGame(guildGameId: number): Promise<MembershipRecord[]> {
    return this.db.select().from(memberships).where(eq(memberships.guildGameId, guildGameId));
  }

  async ofGames(guildGameIds: readonly number[]): Promise<MembershipRecord[]> {
    if (guildGameIds.length === 0) return [];
    return this.db
      .select()
      .from(memberships)
      .where(inArray(memberships.guildGameId, [...guildGameIds]));
  }

  /** The rows of some people, for some games. */
  async ofPeople(
    guildId: string,
    userIds: readonly string[],
    guildGameIds: readonly number[],
  ): Promise<MembershipRecord[]> {
    if (userIds.length === 0 || guildGameIds.length === 0) return [];
    return this.db
      .select()
      .from(memberships)
      .where(
        and(
          eq(memberships.guildId, guildId),
          inArray(memberships.userId, [...userIds]),
          inArray(memberships.guildGameId, [...guildGameIds]),
        ),
      );
  }

  async ofPerson(guildId: string, userId: string): Promise<MembershipRecord[]> {
    return this.db
      .select()
      .from(memberships)
      .where(and(eq(memberships.guildId, guildId), eq(memberships.userId, userId)));
  }

  async ofGuild(guildId: string): Promise<MembershipRecord[]> {
    return this.db.select().from(memberships).where(eq(memberships.guildId, guildId));
  }

  /** Games with people who are still to be added or removed. */
  async gamesWithWork(guildId: string): Promise<number[]> {
    const rows = await this.db
      .selectDistinct({ id: memberships.guildGameId })
      .from(memberships)
      .where(
        and(eq(memberships.guildId, guildId), inArray(memberships.state, ['joining', 'leaving'])),
      )
      .orderBy(memberships.guildGameId);
    return rows.map((r) => r.id);
  }

  /** Members of each game, for views and limits. */
  async counts(guildId: string): Promise<Map<number, number>> {
    const rows = await this.db
      .select({ id: memberships.guildGameId, count: sql<number>`count(*)::int` })
      .from(memberships)
      .where(and(eq(memberships.guildId, guildId), inArray(memberships.state, IN)))
      .groupBy(memberships.guildGameId);
    return new Map(rows.map((r) => [r.id, r.count]));
  }

  /**
   * Records intent, or a fact found in Discord. Overwrites whatever was there, except that
   * someone who had access to a channel before it was the game's stays `found`. Making the
   * channel open again goes by that.
   */
  async set(
    guildId: string,
    guildGameId: number,
    userIds: readonly string[],
    state: MembershipState,
    source?: MembershipSource,
  ): Promise<void> {
    if (userIds.length === 0) return;
    const now = new Date();
    await this.db
      .insert(memberships)
      .values(
        [...new Set(userIds)].map((userId) => ({
          guildId,
          userId,
          guildGameId,
          state,
          source: source ?? 'found',
          changedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [memberships.guildId, memberships.userId, memberships.guildGameId],
        set: {
          state,
          changedAt: now,
          ...(source === 'self'
            ? {
                source: sql`CASE WHEN ${memberships.source} = 'found' AND EXISTS (
                  SELECT 1 FROM guild_games g
                   WHERE g.id = ${memberships.guildGameId} AND g.hidden_from ? 'everyone')
                  THEN 'found' ELSE 'self' END`,
              }
            : source
              ? { source }
              : {}),
        },
      });
  }

  /** Adds people who have no row yet. Someone who left stays out. Returns who was added. */
  async addNew(
    guildId: string,
    guildGameId: number,
    userIds: readonly string[],
    source: MembershipSource,
  ): Promise<string[]> {
    if (userIds.length === 0) return [];
    const rows = await this.db
      .insert(memberships)
      .values(
        [...new Set(userIds)].map((userId) => ({
          guildId,
          userId,
          guildGameId,
          state: 'joining' as const,
          source,
        })),
      )
      .onConflictDoNothing()
      .returning({ userId: memberships.userId });
    return rows.map((r) => r.userId);
  }

  /** Records who has access before the game does anything. Someone who left stays out. */
  async addFound(
    guildId: string,
    guildGameId: number,
    userIds: readonly string[],
  ): Promise<string[]> {
    const added = await this.addNew(guildId, guildGameId, userIds, 'found');
    if (userIds.length > 0) {
      await this.db
        .update(memberships)
        .set({ source: 'found' })
        .where(
          and(
            eq(memberships.guildGameId, guildGameId),
            inArray(memberships.userId, [...userIds]),
            inArray(memberships.state, IN),
          ),
        );
    }
    return added;
  }

  /** Marks a change as made in Discord, for the rows still waiting for it. */
  async settle(
    guildGameId: number,
    userIds: readonly string[],
    from: 'joining' | 'leaving',
  ): Promise<void> {
    if (userIds.length === 0) return;
    await this.db
      .update(memberships)
      .set({ state: from === 'joining' ? 'joined' : 'left' })
      .where(
        and(
          eq(memberships.guildGameId, guildGameId),
          eq(memberships.state, from),
          inArray(memberships.userId, [...userIds]),
        ),
      );
  }

  /** Starts everyone's way in over, for a channel that is new or lost its permissions. */
  async reopen(guildGameId: number): Promise<void> {
    await this.db
      .update(memberships)
      .set({ state: 'joining' })
      .where(and(eq(memberships.guildGameId, guildGameId), eq(memberships.state, 'joined')));
  }

  /** Deletes rows of people who aren't in the server. */
  async forget(guildGameId: number, userIds: readonly string[]): Promise<void> {
    if (userIds.length === 0) return;
    await this.db
      .delete(memberships)
      .where(
        and(eq(memberships.guildGameId, guildGameId), inArray(memberships.userId, [...userIds])),
      );
  }

  /** Deletes rows that say someone left, for people who never chose to. */
  async forgetLeft(guildGameId: number, userIds: readonly string[]): Promise<void> {
    if (userIds.length === 0) return;
    await this.db
      .delete(memberships)
      .where(
        and(
          eq(memberships.guildGameId, guildGameId),
          eq(memberships.state, 'left'),
          inArray(memberships.userId, [...userIds]),
        ),
      );
  }

  /**
   * Deletes who played, joined and asked for what, for someone who left the server. Their
   * choice about automatic adding stays, so it holds if they return. So do the channels they
   * still have to be taken off.
   */
  async forgetPerson(guildId: string, userId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const theirs = (
        table:
          | typeof memberships
          | typeof playActivity
          | typeof gameRequests
          | typeof gameRequestWaits,
      ) => and(eq(table.guildId, guildId), eq(table.userId, userId));
      await tx
        .delete(memberships)
        .where(and(theirs(memberships), ne(memberships.state, 'leaving')));
      await tx.delete(playActivity).where(theirs(playActivity));
      await tx.delete(gameRequests).where(theirs(gameRequests));
      await tx.delete(gameRequestWaits).where(theirs(gameRequestWaits));
    });
  }

  /**
   * People who played a game within the last 7 days and have no row for it: not in it, never
   * left it, and never turned automatic adding off. For one game, or every active one.
   *
   * Says nothing about roles, bots, or whether they are still in the server.
   */
  async playersToAdd(
    guildId: string,
    now: Date,
    guildGameId?: number,
  ): Promise<{ guildGameId: number; userId: string }[]> {
    return this.db
      .selectDistinct({ guildGameId: guildGames.id, userId: playActivity.userId })
      .from(playActivity)
      .innerJoin(
        guildGameMatches,
        and(
          eq(guildGameMatches.guildId, playActivity.guildId),
          eq(guildGameMatches.gameId, playActivity.gameId),
        ),
      )
      .innerJoin(guildGames, eq(guildGames.id, guildGameMatches.guildGameId))
      .leftJoin(
        memberships,
        and(
          eq(memberships.guildId, playActivity.guildId),
          eq(memberships.guildGameId, guildGames.id),
          eq(memberships.userId, playActivity.userId),
        ),
      )
      .leftJoin(
        memberPrefs,
        and(
          eq(memberPrefs.guildId, playActivity.guildId),
          eq(memberPrefs.userId, playActivity.userId),
        ),
      )
      .where(
        and(
          eq(playActivity.guildId, guildId),
          gte(playActivity.lastSeenOn, activityWindowStart(now)),
          sql`${memberships.userId} IS NULL`,
          sql`${memberPrefs.autoAdd} IS NOT FALSE`,
          guildGameId === undefined
            ? eq(guildGames.state, 'active')
            : eq(guildGames.id, guildGameId),
        ),
      );
  }
}

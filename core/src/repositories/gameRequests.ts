import { and, asc, eq, gt, inArray, isNull, lt, notInArray, sql } from 'drizzle-orm';
import type { Database, Executor } from '../db/client.js';
import {
  gameRequests,
  gameRequestWaits,
  guildGameMatches,
  guildGames,
  memberships,
  updates,
} from '../db/schema.js';
import type { GuildGameState } from '../domain/gameTypes.js';
import type { UpdateRow } from './updates.js';

const DAY_MS = 86_400_000;
/** Requests that open a new card, per person and server in any 24 hours. */
export const REQUESTS_PER_DAY = 3;
/** Cards that members opened and nobody has answered, per server. */
export const OPEN_REQUEST_CARDS = 10;
/** The first "Not now" makes a person wait this long. Every further one doubles it. */
export const FIRST_WAIT_DAYS = 7;
export const REQUEST_KEEP_DAYS = 30;
/** Only so that the date has a year of four digits, which it is stored with. It is 5,000 years. */
const MAX_DOUBLINGS = 18;

const EVERYONE = 'everyone';
/** A game in one of these has no channel that works, and nothing is making one. */
const WITHOUT_CHANNEL: GuildGameState[] = ['archiving', 'archived', 'dormant', 'removed'];

interface Match {
  state: GuildGameState | null;
  place: string | null;
}
const hasChannel = (match: Match | undefined): boolean =>
  !!match?.state && !WITHOUT_CHANNEL.includes(match.state);

/** Why someone can't make a new request now. */
export type AskLimit = { result: 'limit'; until: Date } | { result: 'full' };

export type Asked =
  /** `left`: how many more they can make for now. */
  | { result: 'sent'; card: UpdateRow; left: number }
  /** Somebody asked before them, or the bot did. */
  | { result: 'joined'; card: UpdateRow }
  | { result: 'again' }
  /** Since they asked, or since anyone did. */
  | { result: 'wait' | 'later'; until: Date }
  | { result: 'never' }
  /** It has a channel, or is about to. */
  | { result: 'has_channel' }
  | AskLimit;

/**
 * Who asked for a channel for a game, and how long to wait after "Not now".
 *
 * Everything that has to be counted or decided happens in one transaction, and one at a time
 * per server, so that two people or two presses can't both be the last that is allowed.
 */
export class GameRequestRepository {
  constructor(private readonly db: Database) {}

  /** Records a request, on the game's open card or on a new one. */
  async ask(input: {
    guildId: string;
    userId: string;
    catalogueId: number;
    /** What the card is about, for `updates`. */
    subject: string;
    name: string;
    now: Date;
  }): Promise<Asked> {
    const { guildId, userId, catalogueId, subject, name, now } = input;
    return this.oneAtATime(guildId, async (tx) => {
      const [match] = await this.matchOf(tx, guildId, catalogueId);
      if (match && !match.state) return { result: 'never' };
      if (hasChannel(match)) return { result: 'has_channel' };
      // The admins had the bot leave its channel alone.
      if (match?.state === 'removed' && match.place) return { result: 'never' };

      const waits = await tx
        .select()
        .from(gameRequestWaits)
        .where(
          and(
            eq(gameRequestWaits.guildId, guildId),
            eq(gameRequestWaits.gameId, catalogueId),
            inArray(gameRequestWaits.userId, [EVERYONE, userId]),
          ),
        );
      if (waits.some((w) => w.until === null)) return { result: 'never' };
      const lasting = (who: string) => waits.find((w) => w.userId === who && w.until! > now)?.until;
      const own = lasting(userId);
      if (own) return { result: 'wait', until: own };
      const shared = lasting(EVERYONE);
      if (shared) return { result: 'later', until: shared };

      const [open] = await tx
        .select()
        .from(updates)
        .where(
          and(
            eq(updates.guildId, guildId),
            eq(updates.kind, 'create'),
            eq(updates.subject, subject),
            eq(updates.state, 'open'),
          ),
        );
      const request = { userId, guildId, gameId: catalogueId, createdAt: now };
      if (open) {
        const added = await tx
          .insert(gameRequests)
          .values({ ...request, updateId: open.id, opened: false })
          .onConflictDoNothing()
          .returning({ userId: gameRequests.userId });
        return added.length > 0 ? { result: 'joined', card: open } : { result: 'again' };
      }

      const { limit, left } = await this.room(tx, guildId, userId, now);
      if (limit) return limit;
      const [card] = await tx
        .insert(updates)
        .values({
          guildId,
          kind: 'create',
          subject,
          gameId: catalogueId,
          payload: { name, byMembers: true },
        })
        .returning();
      await tx.insert(gameRequests).values({ ...request, updateId: card!.id, opened: true });
      return { result: 'sent', card: card!, left: left - 1 };
    });
  }

  /** Whether someone has reached a limit for new requests. */
  async limitOf(guildId: string, userId: string, now: Date): Promise<AskLimit | undefined> {
    return (await this.room(this.db, guildId, userId, now)).limit;
  }

  private async room(
    db: Executor,
    guildId: string,
    userId: string,
    now: Date,
  ): Promise<{ left: number; limit?: AskLimit }> {
    const recent = await db
      .select({ at: gameRequests.createdAt })
      .from(gameRequests)
      .where(
        and(
          eq(gameRequests.guildId, guildId),
          eq(gameRequests.userId, userId),
          eq(gameRequests.opened, true),
          gt(gameRequests.createdAt, new Date(now.getTime() - DAY_MS)),
        ),
      )
      .orderBy(asc(gameRequests.createdAt));
    const left = REQUESTS_PER_DAY - recent.length;
    if (left <= 0) {
      const until = new Date(recent[recent.length - REQUESTS_PER_DAY]!.at.getTime() + DAY_MS);
      return { left, limit: { result: 'limit', until } };
    }
    const [cards] = await db
      .select({ count: sql<number>`count(DISTINCT ${gameRequests.updateId})::int` })
      .from(gameRequests)
      .where(and(eq(gameRequests.guildId, guildId), eq(gameRequests.state, 'open')));
    return cards!.count >= OPEN_REQUEST_CARDS ? { left, limit: { result: 'full' } } : { left };
  }

  /** Who is waiting for an answer on some cards, first come first. */
  async waitingOn(updateIds: readonly number[]): Promise<Map<number, string[]>> {
    const found = new Map<number, string[]>(updateIds.map((id) => [id, []]));
    if (updateIds.length === 0) return found;
    const rows = await this.db
      .select({ updateId: gameRequests.updateId, userId: gameRequests.userId })
      .from(gameRequests)
      .where(and(inArray(gameRequests.updateId, [...updateIds]), eq(gameRequests.state, 'open')))
      .orderBy(asc(gameRequests.createdAt), asc(gameRequests.userId));
    for (const row of rows) found.get(row.updateId)?.push(row.userId);
    return found;
  }

  /**
   * "Not now" and "Never": closes the card and starts the waits, together, so that neither a
   * second press nor a crash counts twice. Undefined when someone has answered already.
   */
  async refuse(input: {
    guildId: string;
    updateId: number;
    catalogueId: number;
    byUserId: string;
    /** For good. */
    never: boolean;
    /** Merged into what the card stores. */
    payload: Record<string, unknown>;
    snoozeUntil: Date | null;
    now: Date;
  }): Promise<{ userId: string; days: number }[] | undefined> {
    const { guildId, updateId, catalogueId: gameId, never, now } = input;
    return this.oneAtATime(guildId, async (tx) => {
      const refused = await tx
        .select({ userId: gameRequests.userId })
        .from(gameRequests)
        .where(and(eq(gameRequests.updateId, updateId), eq(gameRequests.state, 'open')))
        .orderBy(asc(gameRequests.createdAt), asc(gameRequests.userId));
      const more = { ...input.payload, asked: refused.length };
      const closed = await tx
        .update(updates)
        .set({
          state: 'dismissed',
          resolvedBy: input.byUserId,
          resolvedAt: now,
          snoozeUntil: input.snoozeUntil,
          payload: sql`${updates.payload} || ${JSON.stringify(more)}::jsonb`,
        })
        .where(and(eq(updates.id, updateId), eq(updates.state, 'open')))
        .returning({ id: updates.id });
      if (closed.length === 0) return undefined;
      await tx
        .update(gameRequests)
        .set({ state: 'refused' })
        .where(and(eq(gameRequests.updateId, updateId), eq(gameRequests.state, 'open')));

      const wait = async (userId: string, days: (refusals: number) => number | null) => {
        const mine = and(
          eq(gameRequestWaits.guildId, guildId),
          eq(gameRequestWaits.gameId, gameId),
          eq(gameRequestWaits.userId, userId),
        );
        const [before] = await tx.select().from(gameRequestWaits).where(mine);
        const refusals = (before?.refusals ?? 0) + 1;
        const length = days(refusals);
        const until = length === null ? null : new Date(now.getTime() + length * DAY_MS);
        const wasUntil = before?.until ?? null;
        await tx
          .insert(gameRequestWaits)
          .values({ guildId, gameId, userId, refusals, until, wasUntil })
          .onConflictDoUpdate({
            target: [gameRequestWaits.guildId, gameRequestWaits.gameId, gameRequestWaits.userId],
            set: { refusals, until, wasUntil },
          });
        return length ?? 0;
      };
      await wait(EVERYONE, () => (never ? null : 1));
      // A game that had a channel keeps its names. The wait is what stops it.
      if (never) {
        await tx
          .insert(guildGameMatches)
          .values({ guildId, gameId, guildGameId: null, disposition: 'never_suggest' })
          .onConflictDoNothing();
      }
      if (never) return refused.map(({ userId }) => ({ userId, days: 0 }));
      const waits: { userId: string; days: number }[] = [];
      for (const { userId } of refused) {
        const days = await wait(
          userId,
          (n) => FIRST_WAIT_DAYS * 2 ** Math.min(n - 1, MAX_DOUBLINGS),
        );
        waits.push({ userId, days });
      }
      return waits;
    });
  }

  /**
   * Takes {@link refuse} back: opens the card again, and gives everyone the wait they had.
   * Returns false and changes nothing when the game's newest card is another one, when it has
   * a channel by now, or when who asked is no longer on record.
   *
   * @param payload what the card stores from now on
   */
  async unrefuse(
    card: Pick<UpdateRow, 'id' | 'guildId' | 'kind' | 'subject'>,
    input: {
      catalogueId: number;
      never: boolean;
      asked: number;
      payload: Record<string, unknown>;
    },
  ): Promise<boolean> {
    const { id, guildId } = card;
    const { catalogueId: gameId, asked, payload } = input;
    return this.oneAtATime(guildId, async (tx) => {
      const [newest] = await tx
        .select({ id: sql<number>`max(${updates.id})::int` })
        .from(updates)
        .where(
          and(
            eq(updates.guildId, guildId),
            eq(updates.kind, card.kind),
            eq(updates.subject, card.subject),
          ),
        );
      if (newest?.id !== id) return false;
      if (hasChannel((await this.matchOf(tx, guildId, gameId))[0])) return false;
      const [state] = await tx
        .select({ state: updates.state })
        .from(updates)
        .where(eq(updates.id, id));
      if (state?.state !== 'dismissed') return false;
      const people = await tx
        .update(gameRequests)
        .set({ state: 'open' })
        .where(and(eq(gameRequests.updateId, id), eq(gameRequests.state, 'refused')))
        .returning({ userId: gameRequests.userId });
      if (asked > 0 && people.length === 0) return false;
      await tx
        .update(updates)
        .set({ state: 'open', resolvedBy: null, resolvedAt: null, snoozeUntil: null, payload })
        .where(eq(updates.id, id));

      const theirs = and(
        eq(gameRequestWaits.guildId, guildId),
        eq(gameRequestWaits.gameId, gameId),
        inArray(gameRequestWaits.userId, [EVERYONE, ...people.map((p) => p.userId)]),
      );
      await tx.delete(gameRequestWaits).where(and(theirs, eq(gameRequestWaits.refusals, 1)));
      await tx
        .update(gameRequestWaits)
        .set({
          refusals: sql`${gameRequestWaits.refusals} - 1`,
          until: sql`${gameRequestWaits.wasUntil}`,
          wasUntil: null,
        })
        .where(theirs);
      if (input.never) {
        await tx
          .delete(guildGameMatches)
          .where(
            and(
              eq(guildGameMatches.guildId, guildId),
              eq(guildGameMatches.gameId, gameId),
              eq(guildGameMatches.disposition, 'never_suggest'),
            ),
          );
      }
      return true;
    });
  }

  /**
   * The game gets a channel, or has one: everyone who asked for it is in it from now on, also
   * someone who left it before, and nobody has to wait any more. Discord is told later, as for
   * every `joining` row. Returns who was added.
   *
   * @param state `told` for those who won't be told that it is ready
   */
  async addAsked(
    guildId: string,
    guildGameId: number,
    state: 'added' | 'told' = 'added',
  ): Promise<string[]> {
    return this.oneAtATime(guildId, async (tx) => {
      const names = tx
        .select({ id: guildGameMatches.gameId })
        .from(guildGameMatches)
        .where(
          and(eq(guildGameMatches.guildId, guildId), eq(guildGameMatches.guildGameId, guildGameId)),
        );
      await tx
        .delete(gameRequestWaits)
        .where(and(eq(gameRequestWaits.guildId, guildId), inArray(gameRequestWaits.gameId, names)));
      const rows = await tx
        .update(gameRequests)
        .set({ state })
        .where(
          and(
            eq(gameRequests.guildId, guildId),
            eq(gameRequests.state, 'open'),
            inArray(gameRequests.gameId, names),
          ),
        )
        .returning({ userId: gameRequests.userId });
      const userIds = [...new Set(rows.map((r) => r.userId))];
      if (userIds.length === 0) return [];
      const changedAt = new Date();
      await tx
        .insert(memberships)
        .values(
          userIds.map((userId) => ({
            guildId,
            userId,
            guildGameId,
            state: 'joining' as const,
            source: 'self' as const,
            changedAt,
          })),
        )
        .onConflictDoUpdate({
          target: [memberships.guildId, memberships.userId, memberships.guildGameId],
          set: { state: 'joining', source: 'self', changedAt },
          setWhere: notInArray(memberships.state, ['joining', 'joined']),
        });
      return userIds;
    });
  }

  /**
   * Who asked, is in the channel now and is to be told that it is ready. Each person is
   * returned once and never again, so whoever tells them can't do it twice.
   */
  async takeToTell(guildId: string, guildGameId: number): Promise<string[]> {
    const rows = await this.db.execute<{ user_id: string }>(sql`
      WITH told AS (
        UPDATE game_requests r SET state = 'told'
          FROM guild_game_matches m
         WHERE r.guild_id = ${guildId} AND r.state = 'added'
           AND m.guild_id = r.guild_id AND m.game_id = r.game_id
           AND m.guild_game_id = ${guildGameId}
        RETURNING r.user_id, r.created_at)
      SELECT t.user_id FROM told t
        JOIN memberships i ON i.guild_id = ${guildId} AND i.user_id = t.user_id
         AND i.guild_game_id = ${guildGameId} AND i.state = 'joined'
       GROUP BY t.user_id ORDER BY min(t.created_at), t.user_id`);
    return rows.rows.map((r) => r.user_id);
  }

  /** Whether the admins decided against a channel for a game that had one before. */
  async isRefusedForGood(guildId: string, guildGameId: number): Promise<boolean> {
    const [row] = await this.db
      .select({ gameId: gameRequestWaits.gameId })
      .from(gameRequestWaits)
      .innerJoin(
        guildGameMatches,
        and(
          eq(guildGameMatches.guildId, gameRequestWaits.guildId),
          eq(guildGameMatches.gameId, gameRequestWaits.gameId),
        ),
      )
      .where(
        and(
          eq(gameRequestWaits.guildId, guildId),
          eq(gameRequestWaits.userId, EVERYONE),
          isNull(gameRequestWaits.until),
          eq(guildGameMatches.guildGameId, guildGameId),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  /** Deletes what is stored about someone. Returns the open cards that named them. */
  async forgetPerson(guildId: string, userId: string): Promise<number[]> {
    return this.db.transaction(async (tx) => {
      await tx
        .delete(gameRequestWaits)
        .where(and(eq(gameRequestWaits.guildId, guildId), eq(gameRequestWaits.userId, userId)));
      const rows = await tx
        .delete(gameRequests)
        .where(and(eq(gameRequests.guildId, guildId), eq(gameRequests.userId, userId)))
        .returning({ updateId: gameRequests.updateId, state: gameRequests.state });
      return rows.filter((r) => r.state === 'open').map((r) => r.updateId);
    });
  }

  /**
   * Some of the people who have asked for anything, others every day, to see whether they are
   * still in the server.
   */
  async somePeople(guildId: string, day: string, limit: number): Promise<string[]> {
    const rows = await this.db.execute<{ user_id: string }>(sql`
      SELECT user_id FROM (
        SELECT user_id FROM game_requests WHERE guild_id = ${guildId}
        UNION SELECT user_id FROM game_request_waits WHERE guild_id = ${guildId}) p
       WHERE user_id <> ${EVERYONE}
       ORDER BY md5(user_id || ${day}) LIMIT ${limit}`);
    return rows.rows.map((r) => r.user_id);
  }

  /** Deletes requests past their 30 days, in every server. */
  async purge(now: Date): Promise<number> {
    const before = new Date(now.getTime() - REQUEST_KEEP_DAYS * DAY_MS);
    const result = await this.db.delete(gameRequests).where(lt(gameRequests.createdAt, before));
    return result.rowCount ?? 0;
  }

  /** What a server made of a catalogue game. Without a state, it doesn't want a channel. */
  private matchOf(tx: Executor, guildId: string, gameId: number): Promise<Match[]> {
    return tx
      .select({
        state: guildGames.state,
        place: sql<string | null>`coalesce(${guildGames.channelId}, ${guildGames.threadId})`,
      })
      .from(guildGameMatches)
      .leftJoin(guildGames, eq(guildGames.id, guildGameMatches.guildGameId))
      .where(and(eq(guildGameMatches.guildId, guildId), eq(guildGameMatches.gameId, gameId)));
  }

  /** The same lock as for creating a game, so a request never slips in beside that. */
  private oneAtATime<T>(guildId: string, run: (tx: Executor) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${guildId}, 0))`);
      return run(tx);
    });
  }
}

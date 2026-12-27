import { and, eq, gte, inArray, ne, sql, isNotNull } from 'drizzle-orm';
import type { Database, Executor } from '../db/client.js';
import {
  gameNames,
  games,
  guildGameMatches,
  guildGames,
  memberships,
  operations,
  playActivity,
} from '../db/schema.js';
import type {
  GameKind,
  GuildGameSource,
  GuildGameState,
  MatchDisposition,
} from '../domain/gameTypes.js';
import type { MergePlan, MergeUndoPlan } from '../domain/merge.js';
import { gameSortKey } from '../domain/names.js';
import { activityWindowStart } from '../domain/thresholds.js';
import type { NewOperation, OperationRow } from './operations.js';

export type GuildGameRow = typeof guildGames.$inferSelect;
export type GuildGameChange = Partial<
  Omit<GuildGameRow, 'id' | 'guildId' | 'createdAt' | 'updatedAt'>
>;

export interface NewGuildGame {
  guildId: string;
  /** `games.id`. */
  catalogueId: number;
  /** A clean name, from `cleanGameName`. */
  name: string;
  source: GuildGameSource;
  /** Recorded in the same transaction, so a game never waits for work nobody knows about. */
  operation: (guildGameId: number) => Omit<NewOperation, 'guildId' | 'guildGameId'>;
}

export type CreatedGuildGame =
  | { created: true; game: GuildGameRow; operation: OperationRow }
  /** The server already has a game for this one, whatever state it is in. */
  | { created: false; game: GuildGameRow };

/** A transaction that has to be taken back without it being an error. */
class Rollback extends Error {}

/** A server's games, and which catalogue games lead to them. */
export class GuildGameRepository {
  constructor(private readonly db: Database) {}

  /**
   * Adds a game in state `creating`, its match, and the operation that makes its channel.
   *
   * The match's primary key is what stops two triggers from creating a game twice. A
   * server's "never suggest" or "ignore" is overwritten: callers check that first where it
   * matters, and an admin who adds the game by hand means it.
   */
  async create(input: NewGuildGame): Promise<CreatedGuildGame> {
    const { guildId, catalogueId, name, source } = input;
    return this.db.transaction(async (tx) => {
      // One creation at a time per server, so the check below can be trusted.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${guildId}, 0))`);
      const existing = await this.matching(guildId, catalogueId, tx);
      if (existing) return { created: false, game: existing };

      const [game] = await tx
        .insert(guildGames)
        .values({ guildId, name, sortKey: gameSortKey(name), source })
        .returning();
      await tx
        .insert(guildGameMatches)
        .values({ guildId, gameId: catalogueId, guildGameId: game!.id, disposition: 'match' })
        .onConflictDoUpdate({
          target: [guildGameMatches.guildId, guildGameMatches.gameId],
          set: { guildGameId: game!.id, disposition: 'match', openChannelId: null },
        });
      const [operation] = await tx
        .insert(operations)
        .values({ ...input.operation(game!.id), guildId, guildGameId: game!.id })
        .returning();
      return { created: true, game: game!, operation: operation! };
    });
  }

  async get(guildId: string, id: number): Promise<GuildGameRow | undefined> {
    const [row] = await this.db
      .select()
      .from(guildGames)
      .where(and(eq(guildGames.guildId, guildId), eq(guildGames.id, id)));
    return row;
  }

  async list(guildId: string, states?: readonly GuildGameState[]): Promise<GuildGameRow[]> {
    return this.db
      .select()
      .from(guildGames)
      .where(
        and(
          eq(guildGames.guildId, guildId),
          ...(states ? [inArray(guildGames.state, [...states])] : []),
        ),
      )
      .orderBy(guildGames.id);
  }

  /** The server's game that a catalogue game leads to. */
  async matching(
    guildId: string,
    catalogueId: number,
    db: Executor = this.db,
  ): Promise<GuildGameRow | undefined> {
    const [row] = await db
      .select({ game: guildGames })
      .from(guildGameMatches)
      .innerJoin(guildGames, eq(guildGames.id, guildGameMatches.guildGameId))
      .where(and(eq(guildGameMatches.guildId, guildId), eq(guildGameMatches.gameId, catalogueId)));
    return row?.game;
  }

  /** What a server decided about a catalogue game, or undefined when it never did. */
  async disposition(guildId: string, catalogueId: number): Promise<MatchDisposition | undefined> {
    const [row] = await this.db
      .select({ disposition: guildGameMatches.disposition })
      .from(guildGameMatches)
      .where(and(eq(guildGameMatches.guildId, guildId), eq(guildGameMatches.gameId, catalogueId)));
    return row?.disposition;
  }

  /** Different people who played each game within the last 7 days. */
  async weeklyPlayers(guildId: string, now: Date): Promise<Map<number, number>> {
    const rows = await this.db
      .select({
        id: guildGameMatches.guildGameId,
        players: sql<number>`count(DISTINCT ${playActivity.userId})::int`,
      })
      .from(playActivity)
      .innerJoin(
        guildGameMatches,
        and(
          eq(guildGameMatches.guildId, playActivity.guildId),
          eq(guildGameMatches.gameId, playActivity.gameId),
          eq(guildGameMatches.disposition, 'match'),
        ),
      )
      .where(
        and(
          eq(playActivity.guildId, guildId),
          gte(playActivity.lastSeenOn, activityWindowStart(now)),
        ),
      )
      .groupBy(guildGameMatches.guildGameId);
    return new Map(rows.flatMap((r) => (r.id === null ? [] : [[r.id, r.players] as const])));
  }

  async catalogue(ids: readonly number[]): Promise<Map<number, { name: string; kind: GameKind }>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({ id: games.id, name: games.name, kind: games.kind })
      .from(games)
      .where(inArray(games.id, [...ids]));
    return new Map(rows.map((r) => [r.id, { name: r.name, kind: r.kind }]));
  }

  async update(id: number, change: GuildGameChange): Promise<void> {
    await this.db
      .update(guildGames)
      .set({ ...change, updatedAt: new Date() })
      .where(eq(guildGames.id, id));
  }

  /** What the order of channels goes by, for many games at once. */
  async saveScores(scores: ReadonlyMap<number, number>): Promise<void> {
    if (scores.size === 0) return;
    const rows = [...scores].map(([id, score]) => ({ id, score }));
    await this.db.execute(sql`
      UPDATE guild_games g SET sort_score = s.score
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS s(id bigint, score float8)
       WHERE g.id = s.id`);
  }

  /**
   * Moves a game on to another state, together with the work that does it. Returns
   * undefined and changes nothing when the game has left `from` meanwhile, or when that
   * work was recorded before. Older work that would archive or restore it ends.
   */
  async transition(
    id: number,
    from: readonly GuildGameState[],
    change: GuildGameChange,
    work: readonly NewOperation[],
  ): Promise<GuildGameRow | undefined> {
    return this.atomically(async (tx) => {
      const [game] = await tx
        .update(guildGames)
        .set({ ...change, updatedAt: new Date() })
        .where(and(eq(guildGames.id, id), inArray(guildGames.state, [...from])))
        .returning();
      if (!game) throw new Rollback();
      await this.supersede(tx, id);
      await this.record(tx, work);
      return game;
    });
  }

  /** Ends work that was to archive or restore a game. It may have waited since long before. */
  private async supersede(tx: Executor, id: number): Promise<void> {
    await tx
      .update(operations)
      .set({ state: 'cancelled', lastError: 'something newer was chosen', updatedAt: new Date() })
      .where(
        and(
          eq(operations.guildGameId, id),
          eq(operations.state, 'running'),
          inArray(operations.kind, ['archive', 'remove_unused', 'restore']),
        ),
      );
  }

  private async atomically<T>(run: (tx: Executor) => Promise<T>): Promise<T | undefined> {
    try {
      return await this.db.transaction(run);
    } catch (err) {
      if (err instanceof Rollback) return undefined;
      throw err;
    }
  }

  private async record(tx: Executor, work: readonly NewOperation[]): Promise<void> {
    if (work.length === 0) return;
    const added = await tx
      .insert(operations)
      .values([...work])
      .onConflictDoNothing({ target: operations.idempotencyKey })
      .returning({ id: operations.id });
    if (added.length < work.length) throw new Rollback();
  }

  /** Every known name of these catalogue games, normalised. */
  async namesOf(ids: readonly number[]): Promise<{ gameId: number; name: string }[]> {
    if (ids.length === 0) return [];
    return this.db
      .select({ gameId: gameNames.gameId, name: gameNames.normName })
      .from(gameNames)
      .where(inArray(gameNames.gameId, [...ids]))
      .orderBy(gameNames.gameId, gameNames.normName);
  }

  /** Which catalogue games lead to each of a server's games, by name. */
  async matchesOf(
    guildId: string,
    guildGameId?: number,
  ): Promise<{ guildGameId: number; gameId: number; name: string }[]> {
    const rows = await this.db
      .select({
        guildGameId: guildGameMatches.guildGameId,
        gameId: guildGameMatches.gameId,
        name: games.name,
      })
      .from(guildGameMatches)
      .innerJoin(games, eq(games.id, guildGameMatches.gameId))
      .where(
        and(
          eq(guildGameMatches.guildId, guildId),
          eq(guildGameMatches.disposition, 'match'),
          guildGameId === undefined ? undefined : eq(guildGameMatches.guildGameId, guildGameId),
        ),
      )
      .orderBy(games.name, games.id);
    return rows.flatMap((r) =>
      r.guildGameId === null ? [] : [{ ...r, guildGameId: r.guildGameId }],
    );
  }

  /**
   * Changes a game and the catalogue games that lead to it. Returns false and changes
   * nothing when one of them leads to another game already.
   */
  async edit(
    guildId: string,
    id: number,
    change: GuildGameChange,
    catalogueIds: readonly number[],
  ): Promise<boolean> {
    const done = await this.atomically(async (tx) => {
      const wanted = [...new Set(catalogueIds)];
      const ofThis = and(
        eq(guildGameMatches.guildId, guildId),
        eq(guildGameMatches.guildGameId, id),
      );
      if (wanted.length > 0) {
        const [taken] = await tx
          .select({ id: guildGameMatches.gameId })
          .from(guildGameMatches)
          .where(
            and(
              eq(guildGameMatches.guildId, guildId),
              inArray(guildGameMatches.gameId, wanted),
              ne(guildGameMatches.guildGameId, id),
            ),
          )
          .limit(1);
        if (taken) throw new Rollback();
      }
      const now = await tx
        .select({ id: guildGameMatches.gameId })
        .from(guildGameMatches)
        .where(ofThis);
      const dropped = now.map((r) => r.id).filter((gameId) => !wanted.includes(gameId));
      if (dropped.length > 0) {
        await tx
          .delete(guildGameMatches)
          .where(and(ofThis, inArray(guildGameMatches.gameId, dropped)));
      }
      await this.match(tx, guildId, id, wanted);
      await tx
        .update(guildGames)
        .set({ ...change, updatedAt: new Date() })
        .where(eq(guildGames.id, id));
      return true;
    });
    return done ?? false;
  }

  private async match(
    tx: Executor,
    guildId: string,
    guildGameId: number,
    catalogueIds: readonly number[],
  ): Promise<void> {
    if (catalogueIds.length === 0) return;
    await tx
      .insert(guildGameMatches)
      .values(
        catalogueIds.map((gameId) => ({
          guildId,
          gameId,
          guildGameId,
          disposition: 'match' as const,
        })),
      )
      .onConflictDoUpdate({
        target: [guildGameMatches.guildId, guildGameMatches.gameId],
        set: { guildGameId, disposition: 'match', openChannelId: null },
      });
  }

  /** Lets a catalogue game without a channel lead to one of the server's games. */
  async addMatch(guildId: string, guildGameId: number, catalogueId: number): Promise<void> {
    await this.match(this.db, guildId, guildGameId, [catalogueId]);
  }

  /** What to do with a catalogue game that has no channel. Null forgets the decision. */
  async decide(
    guildId: string,
    catalogueId: number,
    disposition: 'never_suggest' | null,
  ): Promise<void> {
    if (disposition === null) {
      await this.db
        .delete(guildGameMatches)
        .where(
          and(eq(guildGameMatches.guildId, guildId), eq(guildGameMatches.gameId, catalogueId)),
        );
      return;
    }
    await this.db
      .insert(guildGameMatches)
      .values({ guildId, gameId: catalogueId, guildGameId: null, disposition })
      .onConflictDoUpdate({
        target: [guildGameMatches.guildId, guildGameMatches.gameId],
        set: { guildGameId: null, disposition, openChannelId: null },
      });
  }

  /**
   * A game gets no channel of the bot's, because it has this one, which the bot leaves alone.
   * One it had and lost is forgotten. Changes nothing and returns false when it has one now.
   */
  async leaveOpen(guildId: string, catalogueId: number, channelId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const old = await this.matching(guildId, catalogueId, tx);
      if (old && !['dormant', 'removed', 'blocked'].includes(old.state)) return false;
      if (old?.channelId || old?.threadId) return false;
      if (old) await this.leadTo(tx, old.id, channelId);
      const values = {
        guildGameId: null,
        disposition: 'never_suggest' as const,
        openChannelId: channelId,
      };
      await tx
        .insert(guildGameMatches)
        .values({ guildId, gameId: catalogueId, ...values })
        .onConflictDoUpdate({
          target: [guildGameMatches.guildId, guildGameMatches.gameId],
          set: values,
        });
      return true;
    });
  }

  /** Forgets a game, whose names lead to a channel that the bot leaves alone. */
  private async leadTo(tx: Executor, id: number, channelId: string): Promise<void> {
    await tx
      .update(guildGameMatches)
      .set({ disposition: 'never_suggest', guildGameId: null, openChannelId: channelId })
      .where(eq(guildGameMatches.guildGameId, id));
    await tx.delete(guildGames).where(eq(guildGames.id, id));
  }

  /** Forgets a game whose channel goes back to the server, and records the work that takes. */
  async giveBack(
    id: number,
    channelId: string,
    operation: typeof operations.$inferInsert,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.leadTo(tx, id, channelId);
      await tx.insert(operations).values(operation).onConflictDoNothing();
    });
  }

  /** Games whose channel the bot leaves alone. */
  async openChannels(
    guildId: string,
  ): Promise<{ catalogueId: number; name: string; channelId: string }[]> {
    const rows = await this.db
      .select({
        catalogueId: guildGameMatches.gameId,
        name: games.name,
        channelId: guildGameMatches.openChannelId,
      })
      .from(guildGameMatches)
      .innerJoin(games, eq(games.id, guildGameMatches.gameId))
      .where(and(eq(guildGameMatches.guildId, guildId), isNotNull(guildGameMatches.openChannelId)))
      .orderBy(games.name, games.id);
    return rows.flatMap((r) => (r.channelId === null ? [] : [{ ...r, channelId: r.channelId }]));
  }

  /**
   * Makes one game part of another: its catalogue games lead there from now on, and its
   * people are recorded there. The merged game changes as given.
   */
  async merge(input: {
    guildId: string;
    fromId: number;
    intoId: number;
    plan: MergePlan;
    change: GuildGameChange;
    /** Gets the catalogue games that moved, which Undo needs. */
    work: (moved: number[]) => NewOperation[];
  }): Promise<void> {
    const { guildId, fromId, intoId, plan } = input;
    await this.db.transaction(async (tx) => {
      const moved = await tx
        .update(guildGameMatches)
        .set({ guildGameId: intoId })
        .where(eq(guildGameMatches.guildGameId, fromId))
        .returning({ id: guildGameMatches.gameId });
      const rows = [
        ...plan.join.map((p) => ({ ...p, state: 'joining' as const })),
        ...plan.markLeft.map((p) => ({ ...p, state: 'left' as const })),
      ];
      if (rows.length > 0) {
        await tx
          .insert(memberships)
          .values(rows.map((r) => ({ ...r, guildId, guildGameId: intoId })))
          .onConflictDoNothing();
      }
      await tx.execute(sql`
        UPDATE guild_games i SET last_played_on = greatest(i.last_played_on, f.last_played_on)
          FROM guild_games f WHERE i.id = ${intoId} AND f.id = ${fromId}`);
      await tx
        .update(guildGames)
        .set({ ...input.change, updatedAt: new Date() })
        .where(eq(guildGames.id, fromId));
      await this.record(tx, input.work(moved.map((m) => m.id)));
    });
  }

  /**
   * Takes {@link merge} back. Its catalogue games return from wherever they lead by now,
   * except where that would leave a game without any. False, and nothing changes, when none
   * of them can.
   */
  async unmerge(input: {
    guildId: string;
    fromId: number;
    moved: readonly number[];
    /** Where its people went, and who to take off there again. */
    others: readonly ({ intoId: number } & MergeUndoPlan)[];
    change: GuildGameChange;
    work: readonly NewOperation[];
  }): Promise<boolean> {
    const { guildId, fromId, moved, others } = input;
    const done = await this.atomically(async (tx) => {
      const rows = await tx
        .select({ gameId: guildGameMatches.gameId, holder: guildGameMatches.guildGameId })
        .from(guildGameMatches)
        .where(eq(guildGameMatches.guildId, guildId));
      const holders = new Map(rows.map((r) => [r.gameId, r.holder]));
      const back = moved.filter((id) => {
        const holder = holders.get(id) ?? null;
        const isLast = [...holders.values()].filter((h) => h === holder).length === 1;
        if (holder !== null && holder !== fromId && isLast) return false;
        holders.set(id, fromId);
        return true;
      });
      if (moved.length > 0 && back.length === 0) throw new Rollback();
      await this.match(tx, guildId, fromId, back);
      for (const { intoId, removeAndForget, forget } of others) {
        const inThere = (ids: readonly string[]) =>
          and(eq(memberships.guildGameId, intoId), inArray(memberships.userId, [...ids]));
        if (removeAndForget.length > 0) {
          await tx.update(memberships).set({ state: 'leaving' }).where(inThere(removeAndForget));
        }
        if (forget.length > 0) await tx.delete(memberships).where(inThere(forget));
      }
      await tx
        .update(guildGames)
        .set({ ...input.change, updatedAt: new Date() })
        .where(eq(guildGames.id, fromId));
      await this.supersede(tx, fromId);
      await this.record(tx, input.work);
      return true;
    });
    return done ?? false;
  }

  /**
   * Starts deleting a game. From now on nothing leads to it, and its catalogue games stay
   * on record as unwanted, or it would return as soon as people played it.
   */
  async startDelete(id: number, work: NewOperation): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(guildGameMatches)
        .set({ disposition: 'never_suggest', guildGameId: null })
        .where(eq(guildGameMatches.guildGameId, id));
      await tx
        .update(guildGames)
        .set({ state: 'removed', updatedAt: new Date() })
        .where(eq(guildGames.id, id));
      await this.record(tx, [work]);
    });
  }

  /** Channels made without anyone asking since a moment, for the daily cap. */
  async countAutomaticSince(guildId: string, since: Date): Promise<number> {
    return this.db.$count(
      operations,
      and(
        eq(operations.guildId, guildId),
        eq(operations.kind, 'create'),
        gte(operations.createdAt, since),
        sql`${operations.payload} @> '{"auto": true}'::jsonb`,
      ),
    );
  }

  /**
   * Forgets a game with its memberships and matches. With `neverSuggest`, its catalogue
   * games stay on record as unwanted, or it would return as soon as people played it.
   */
  async remove(id: number, options: { neverSuggest?: boolean } = {}): Promise<void> {
    await this.db.transaction(async (tx) => {
      if (options.neverSuggest) {
        await tx
          .update(guildGameMatches)
          .set({ disposition: 'never_suggest', guildGameId: null })
          .where(eq(guildGameMatches.guildGameId, id));
      }
      await tx.delete(guildGames).where(eq(guildGames.id, id));
    });
  }
}

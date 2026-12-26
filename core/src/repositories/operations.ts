import { and, asc, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { operations } from '../db/schema.js';
import type { OperationKind, OperationState } from '../domain/gameTypes.js';

export type OperationRow = typeof operations.$inferSelect;

export interface NewOperation {
  guildId: string;
  kind: OperationKind;
  guildGameId?: number | null;
  /** The first step. */
  step: string;
  payload?: Record<string, unknown>;
  /** Names the occasion, not just the game, because finished rows stay for 30 days. */
  idempotencyKey: string;
  /** Operations run oldest first. Set it to put several from one moment in order. */
  createdAt?: Date;
}

/** Work in progress. See `operations` in the schema. */
export class OperationRepository {
  constructor(private readonly db: Database) {}

  /** Records operations in one transaction. Keys that exist already are skipped. */
  async add(input: readonly NewOperation[]): Promise<OperationRow[]> {
    if (input.length === 0) return [];
    return this.db
      .insert(operations)
      .values([...input])
      .onConflictDoNothing({ target: operations.idempotencyKey })
      .returning();
  }

  async get(id: string): Promise<OperationRow | undefined> {
    const [row] = await this.db.select().from(operations).where(eq(operations.id, id));
    return row;
  }

  /** Unfinished operations of a server, in the order they run. */
  async running(guildId: string): Promise<OperationRow[]> {
    return this.db
      .select()
      .from(operations)
      .where(and(eq(operations.guildId, guildId), eq(operations.state, 'running')))
      .orderBy(asc(operations.createdAt), asc(operations.id));
  }

  /** The newest operation of these kinds for a game, finished or not. */
  async latest(
    guildGameId: number,
    kinds: readonly OperationKind[],
  ): Promise<OperationRow | undefined> {
    const [row] = await this.db
      .select()
      .from(operations)
      .where(and(eq(operations.guildGameId, guildGameId), inArray(operations.kind, [...kinds])))
      .orderBy(desc(operations.createdAt), desc(operations.id))
      .limit(1);
    return row;
  }

  /**
   * Saves progress. A step that got this far has succeeded, so its attempts start over.
   * Does nothing to an operation that has ended.
   */
  async advance(id: string, step: string, payload: Record<string, unknown>): Promise<void> {
    await this.db
      .update(operations)
      .set({ step, payload, attempts: 0, lastError: null, updatedAt: new Date() })
      .where(and(eq(operations.id, id), eq(operations.state, 'running')));
  }

  /** Saves what is known in the middle of a step. */
  async savePayload(id: string, payload: Record<string, unknown>): Promise<void> {
    await this.db
      .update(operations)
      .set({ payload, updatedAt: new Date() })
      .where(eq(operations.id, id));
  }

  /** Counts a failed attempt and returns how many there have been at this step. */
  async recordFailure(id: string, error: string): Promise<number> {
    const [row] = await this.db
      .update(operations)
      .set({
        attempts: sql`${operations.attempts} + 1`,
        lastError: error,
        updatedAt: new Date(),
      })
      .where(eq(operations.id, id))
      .returning({ attempts: operations.attempts });
    return row?.attempts ?? 0;
  }

  /** Ends it. False if it had ended already, for example through another process. */
  async finish(
    id: string,
    state: Exclude<OperationState, 'running'>,
    options: { payload?: Record<string, unknown>; error?: string } = {},
  ): Promise<boolean> {
    const result = await this.db
      .update(operations)
      .set({
        state,
        ...(options.payload ? { payload: options.payload } : {}),
        ...(options.error === undefined ? {} : { lastError: options.error }),
        updatedAt: new Date(),
      })
      .where(and(eq(operations.id, id), eq(operations.state, 'running')));
    return (result.rowCount ?? 0) > 0;
  }

  /** States of the given operations, for counting how far a batch has come. */
  async states(ids: readonly string[]): Promise<Map<string, OperationState>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({ id: operations.id, state: operations.state })
      .from(operations)
      .where(inArray(operations.id, [...ids]));
    return new Map(rows.map((r) => [r.id, r.state]));
  }

  /** Deletes what a server finished before a moment. Returns how many rows went. */
  async deleteFinished(guildId: string, before: Date): Promise<number> {
    const rows = await this.db
      .delete(operations)
      .where(
        and(
          eq(operations.guildId, guildId),
          inArray(operations.state, ['done', 'failed', 'cancelled']),
          lt(operations.updatedAt, before),
        ),
      )
      .returning({ id: operations.id });
    return rows.length;
  }
}

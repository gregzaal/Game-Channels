import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { guildGameMatches, updates } from '../db/schema.js';
import type { UpdateKind, UpdateState } from '../domain/gameTypes.js';

export type UpdateRow = typeof updates.$inferSelect;

/** Cards and reports in the updates channel. A row exists even where no channel is set. */
export class UpdateRepository {
  constructor(private readonly db: Database) {}

  /**
   * Opens a card. `isNew` is false when the same one is open already, and then nothing
   * should be posted.
   */
  async open(input: {
    guildId: string;
    kind: UpdateKind;
    /** What it is about, such as `guild_game:7` or `missing_permissions`. */
    subject: string;
    gameId?: number | null;
    payload?: Record<string, unknown>;
  }): Promise<{ update: UpdateRow; isNew: boolean }> {
    const [added] = await this.db
      .insert(updates)
      .values({ ...input, payload: input.payload ?? {} })
      .onConflictDoNothing({
        target: [updates.guildId, updates.kind, updates.subject],
        where: sql`state = 'open'`,
      })
      .returning();
    if (added) return { update: added, isNew: true };
    const existing = await this.findOpen(input.guildId, input.kind, input.subject);
    // It was resolved between the two statements, so this one is new after all.
    return existing ? { update: existing, isNew: false } : this.open(input);
  }

  async get(guildId: string, id: number): Promise<UpdateRow | undefined> {
    const [row] = await this.db
      .select()
      .from(updates)
      .where(and(eq(updates.guildId, guildId), eq(updates.id, id)));
    return row;
  }

  async findOpen(
    guildId: string,
    kind: UpdateKind,
    subject: string,
  ): Promise<UpdateRow | undefined> {
    const [row] = await this.db
      .select()
      .from(updates)
      .where(
        and(
          eq(updates.guildId, guildId),
          eq(updates.kind, kind),
          eq(updates.subject, subject),
          eq(updates.state, 'open'),
        ),
      );
    return row;
  }

  /** Newest first. */
  async listOpen(guildId: string, kind?: UpdateKind): Promise<UpdateRow[]> {
    return this.db
      .select()
      .from(updates)
      .where(
        and(
          eq(updates.guildId, guildId),
          eq(updates.state, 'open'),
          ...(kind ? [eq(updates.kind, kind)] : []),
        ),
      )
      .orderBy(desc(updates.id));
  }

  /** Newest first, whatever their state. */
  async latest(guildId: string, kind: UpdateKind, limit: number): Promise<UpdateRow[]> {
    return this.db
      .select()
      .from(updates)
      .where(and(eq(updates.guildId, guildId), eq(updates.kind, kind)))
      .orderBy(desc(updates.id))
      .limit(limit);
  }

  /** The newest card about something, whatever its state. */
  async latestAbout(
    guildId: string,
    kind: UpdateKind,
    subject: string,
  ): Promise<UpdateRow | undefined> {
    const [row] = await this.db
      .select()
      .from(updates)
      .where(
        and(eq(updates.guildId, guildId), eq(updates.kind, kind), eq(updates.subject, subject)),
      )
      .orderBy(desc(updates.id))
      .limit(1);
    return row;
  }

  /** Cards that asked for a game's channel and are to say that it is there now. */
  async awaitingChannel(guildId: string, guildGameId: number): Promise<UpdateRow[]> {
    const names = this.db
      .select({ id: guildGameMatches.gameId })
      .from(guildGameMatches)
      .where(
        and(eq(guildGameMatches.guildId, guildId), eq(guildGameMatches.guildGameId, guildGameId)),
      );
    return this.db
      .select()
      .from(updates)
      .where(
        and(
          eq(updates.guildId, guildId),
          eq(updates.kind, 'create'),
          inArray(updates.gameId, names),
          sql`(state = 'open' OR (state = 'accepted' AND payload @> '{"pending": true}'::jsonb))`,
        ),
      )
      .orderBy(updates.id);
  }

  async savePayload(id: number, payload: Record<string, unknown>): Promise<void> {
    await this.db.update(updates).set({ payload }).where(eq(updates.id, id));
  }

  /** Opens an answered card again. Returns false when a newer one is open already. */
  async reopen(id: number): Promise<boolean> {
    const rows = await this.db
      .update(updates)
      .set({ state: 'open', resolvedBy: null, resolvedAt: null, snoozeUntil: null })
      .where(
        and(
          eq(updates.id, id),
          sql`NOT EXISTS (SELECT 1 FROM updates o WHERE o.guild_id = ${updates.guildId}
                AND o.kind = ${updates.kind} AND o.subject = ${updates.subject}
                AND o.state = 'open')`,
        ),
      )
      .returning({ id: updates.id });
    return rows.length > 0;
  }

  async setMessage(id: number, channelId: string, messageId: string): Promise<void> {
    await this.db.update(updates).set({ channelId, messageId }).where(eq(updates.id, id));
  }

  /** Its message was deleted, so that it can be posted again. */
  async forgetMessage(id: number): Promise<void> {
    await this.db
      .update(updates)
      .set({ channelId: null, messageId: null })
      .where(eq(updates.id, id));
  }

  /** Closes a card. Returns false when someone else already had. */
  async resolve(
    id: number,
    state: Exclude<UpdateState, 'open'>,
    resolvedBy: string | null = null,
    snoozeUntil: Date | null = null,
  ): Promise<boolean> {
    const rows = await this.db
      .update(updates)
      .set({ state, resolvedBy, snoozeUntil, resolvedAt: new Date() })
      .where(and(eq(updates.id, id), eq(updates.state, 'open')))
      .returning({ id: updates.id });
    return rows.length > 0;
  }
}

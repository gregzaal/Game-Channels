import { and, asc, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { guildResources } from '../db/schema.js';
import type { GuildResourceKind } from '../domain/gameTypes.js';

export type GuildResourceRow = typeof guildResources.$inferSelect;
export type NewGuildResource = typeof guildResources.$inferInsert;

/** What the bot made for itself in a server: categories and the directory. */
export class GuildResourceRepository {
  constructor(private readonly db: Database) {}

  async list(guildId: string, kind?: GuildResourceKind): Promise<GuildResourceRow[]> {
    return this.db
      .select()
      .from(guildResources)
      .where(
        and(eq(guildResources.guildId, guildId), ...(kind ? [eq(guildResources.kind, kind)] : [])),
      )
      .orderBy(asc(guildResources.kind), asc(guildResources.ordinal));
  }

  /** Adds it, or overwrites the given columns of the row with the same kind and ordinal. */
  async put(row: NewGuildResource): Promise<void> {
    await this.db
      .insert(guildResources)
      .values(row)
      .onConflictDoUpdate({
        target: [guildResources.guildId, guildResources.kind, guildResources.ordinal],
        set: row,
      });
  }

  async update(
    guildId: string,
    kind: GuildResourceKind,
    ordinal: number,
    change: Partial<
      Pick<GuildResourceRow, 'discordId' | 'name' | 'rangeStart' | 'managed' | 'contentHash'>
    >,
  ): Promise<void> {
    await this.db
      .update(guildResources)
      .set(change)
      .where(this.key(guildId, kind, ordinal));
  }

  async remove(guildId: string, kind: GuildResourceKind, ordinal = 0): Promise<void> {
    await this.db.delete(guildResources).where(this.key(guildId, kind, ordinal));
  }

  private key(guildId: string, kind: GuildResourceKind, ordinal: number) {
    return and(
      eq(guildResources.guildId, guildId),
      eq(guildResources.kind, kind),
      eq(guildResources.ordinal, ordinal),
    );
  }
}

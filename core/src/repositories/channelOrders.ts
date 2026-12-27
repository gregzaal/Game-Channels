import { and, eq, sql, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { channelOrders, guildResources, guilds, guildGames } from '../db/schema.js';

const positions = z.record(z.number());
const pin = z.object({
  channelId: z.string(),
  side: z.enum(['top', 'bottom']),
  gap: z.number().int().min(0),
  since: z.string(),
  other: z.boolean().optional(),
  tell: z.boolean().optional(),
  swapped: z.boolean().optional(),
});
const rowSchema = z.object({
  guildId: z.string(),
  categoryId: z.string(),
  known: positions,
  sorted: z.boolean(),
  pending: z.object({ from: positions, to: positions, at: z.string() }).nullable(),
  pins: z.array(pin),
  arrivals: z.array(z.string()),
  lastPinnedAt: z.date().nullable(),
  refusals: z.number(),
});

export type ChannelOrderRow = z.output<typeof rowSchema>;
export type ChannelOrderChange = Partial<Omit<ChannelOrderRow, 'guildId' | 'categoryId'>>;

/** What `guilds.metadata` holds about sorting. Stored, so never rename a key. */
const stateSchema = z.object({
  /** Null until an admin started it, or switched on a new server. */
  sortingSince: z.string().nullable().default(null),
  /** The last UTC day whose messages are counted. */
  messagesCountedThrough: z.string().nullable().default(null),
});
export type SortingState = z.output<typeof stateSchema>;
/** Category to channels in order, from right before the bot first sorted there. */
const BEFORE = 'orderBeforeSorting';

/** The order of channels in each category with games in it, and whether the bot may change it. */
export class ChannelOrderRepository {
  constructor(private readonly db: Database) {}

  async list(guildId: string): Promise<ChannelOrderRow[]> {
    const rows = await this.db
      .select()
      .from(channelOrders)
      .where(eq(channelOrders.guildId, guildId))
      .orderBy(channelOrders.categoryId);
    return rows.map((r) => rowSchema.parse(r));
  }

  async get(guildId: string, categoryId: string): Promise<ChannelOrderRow | undefined> {
    const [row] = await this.db.select().from(channelOrders).where(this.key(guildId, categoryId));
    return row && rowSchema.parse(row);
  }

  /** Adds the row, or changes the given columns of the one there is. */
  async save(guildId: string, categoryId: string, change: ChannelOrderChange): Promise<void> {
    await this.db
      .insert(channelOrders)
      .values({ known: {}, ...change, guildId, categoryId })
      .onConflictDoUpdate({
        target: [channelOrders.guildId, channelOrders.categoryId],
        set: { guildId, ...change },
      });
  }

  async remove(guildId: string, categoryId: string): Promise<void> {
    await this.db.delete(channelOrders).where(this.key(guildId, categoryId));
  }

  async state(guildId: string): Promise<SortingState> {
    const [row] = await this.db
      .select({ metadata: guilds.metadata })
      .from(guilds)
      .where(eq(guilds.guildId, guildId));
    return stateSchema.parse(row?.metadata ?? {});
  }

  /** Keeps the first time. */
  async start(guildId: string, at: Date): Promise<void> {
    await this.merge(guildId, { sortingSince: at.toISOString() }, 'sortingSince');
  }

  async countedThrough(guildId: string, day: string): Promise<void> {
    await this.merge(guildId, { messagesCountedThrough: day });
  }

  /** Keeps the order from before the first sort of a category, for putting it back by hand. */
  async keepOrderBefore(
    guildId: string,
    categoryId: string,
    order: readonly string[],
  ): Promise<void> {
    await this.db.execute(sql`
      UPDATE guilds
         SET metadata = metadata || jsonb_build_object(${BEFORE}::text,
               jsonb_build_object(${categoryId}::text, ${JSON.stringify(order)}::jsonb)
               || coalesce(metadata -> ${BEFORE}, '{}'::jsonb))
       WHERE guild_id = ${guildId}`);
  }

  /**
   * Makes one category the place for new games. The ones used until now stay as they are, and
   * belong to the server from then on. Null forgets them all, so that a new one is made.
   */
  async useForNewGames(
    guildId: string,
    category: { id: string; name: string } | null,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(guilds).values({ guildId }).onConflictDoNothing();
      const old = await tx
        .delete(guildResources)
        .where(and(eq(guildResources.guildId, guildId), eq(guildResources.kind, 'games_category')))
        .returning({ id: guildResources.discordId });
      // Their channels stay, which a version of the bot from before this could not tell.
      const left = old.flatMap((c) => (c.id && c.id !== category?.id ? [c.id] : []));
      if (left.length > 0) {
        await tx
          .update(guildGames)
          .set({ placedBy: 'person' })
          .where(and(eq(guildGames.guildId, guildId), inArray(guildGames.parentId, left)));
      }
      if (!category) return;
      await tx.insert(guildResources).values({
        guildId,
        kind: 'games_category',
        ordinal: 0,
        discordId: category.id,
        name: category.name,
        managed: false,
      });
    });
  }

  /** @param unless a key that, when it is there already, keeps everything as it is */
  private async merge(
    guildId: string,
    values: Record<string, unknown>,
    unless?: string,
  ): Promise<void> {
    await this.db.insert(guilds).values({ guildId }).onConflictDoNothing();
    await this.db.execute(sql`
      UPDATE guilds SET metadata = metadata || ${JSON.stringify(values)}::jsonb
       WHERE guild_id = ${guildId}
         AND ${unless === undefined ? sql`true` : sql`NOT jsonb_exists(metadata, ${unless})`}`);
  }

  private key(guildId: string, categoryId: string) {
    return and(eq(channelOrders.guildId, guildId), eq(channelOrders.categoryId, categoryId));
  }
}

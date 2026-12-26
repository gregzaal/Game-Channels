import { and, asc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { guilds, opsAudit } from '../db/schema.js';
import { AUTH_STATUSES, type AuthStatus, isEntitled } from '../domain/auth.js';
import { wellFormedJson } from '../domain/wellFormed.js';

/** zod schema validating a guild row read from the DB (boundary validation). */
export const guildRowSchema = z.object({
  guildId: z.string(),
  authStatus: z.enum(AUTH_STATUSES),
  authExpiresAt: z.date().nullable(),
  graceUntil: z.date().nullable(),
  /**
   * Null = the bot is in the guild. Set when it is removed, cleared on re-add.
   *
   * `.nullish()` rather than `.nullable()` on purpose: web and bot deploy
   * independently, so a build carrying this field can read rows before the
   * migration that adds the column has run. A missing key must degrade to
   * "unknown", not throw and blank the caller's entire guild list.
   */
  botRemovedAt: z.date().nullish(),
  /**
   * Denormalized guild identity. `.nullish()` for the same reason as
   * `botRemovedAt`: a build carrying these fields can read rows written before
   * the migration that adds the columns has run, and a missing key must degrade
   * to "unknown" rather than throw and blank the caller's whole list.
   */
  name: z.string().nullish(),
  iconHash: z.string().nullish(),
  ownerId: z.string().nullish(),
  /**
   * Guild locale signals for measuring localization demand (`preferred_locale`
   * from Discord, `first_command_locale` from the first command run in this
   * guild). `.nullish()` for the same rolling-deploy reason as the identity
   * columns above.
   */
  preferredLocale: z.string().nullish(),
  firstCommandLocale: z.string().nullish(),
  memberCount: z.number().int().nullable(),
  memberCountUpdatedAt: z.date().nullable(),
  settings: z.record(z.unknown()),
  metadata: z.record(z.unknown()),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export type GuildRow = z.infer<typeof guildRowSchema>;

export interface TransitionAuthInput {
  guildId: string;
  toStatus: AuthStatus;
  reason?: string;
  actor?: string;
  expiresAt?: Date | null;
  /**
   * Sets `authExpiresAt` ONLY when it is currently null — the DB-level
   * "trial window is set exactly once" invariant (the clock starts at FIRST add). Ignored when
   * `expiresAt` is also given.
   */
  expiresAtIfNull?: Date;
  /** New grace-window end. Omit to leave unchanged; null clears it. */
  graceUntil?: Date | null;
  /**
   * Return the row untouched when this transition would change nothing.
   *
   * **Opt-in, and it has to be.** Callers like an admin re-blocking an
   * already-blocked guild with an updated reason WANT a fresh audit row for a
   * deliberate no-op, so a short circuit here cannot be unconditional.
   *
   * The check runs inside this method's own transaction, after its
   * `SELECT ... FOR UPDATE`, so two concurrent callers cannot both write.
   */
  skipIfUnchanged?: boolean;
}

/** Whether two nullable instants differ. `null` and a date always differ. */
function instantsDiffer(a: Date | null, b: Date | null): boolean {
  if (a === null || b === null) return a !== b;
  return a.getTime() !== b.getTime();
}

/**
 * Repository for the `guilds` table and its auth-state audit log.
 *
 * Validation: rows are validated with zod at the boundary; a corrupt row throws
 * and quarantines to its guild rather than corrupting shared state.
 */
export class GuildRepository {
  constructor(private readonly db: Database) {}

  /** Ensures a guild row exists (idempotent). Returns the (validated) row. */
  async ensure(guildId: string): Promise<GuildRow> {
    const [row] = await this.db
      .insert(guilds)
      .values({ guildId })
      .onConflictDoNothing({ target: guilds.guildId })
      .returning();
    if (row) return guildRowSchema.parse(row);
    return this.getOrThrow(guildId);
  }

  async get(guildId: string): Promise<GuildRow | undefined> {
    const [row] = await this.db.select().from(guilds).where(eq(guilds.guildId, guildId)).limit(1);
    return row ? guildRowSchema.parse(row) : undefined;
  }

  /**
   * Records that the bot was removed from (or re-added to) a guild.
   *
   * The row itself is deliberately NOT deleted on removal: everything is kept for 30
   * days, so re-adding the bot restores the setup. The nightly purge reads this column.
   *
   * Idempotent, and a no-op for a guild we have never seen (nothing to mark).
   */
  async setBotPresence(guildId: string, removedAt: Date | null): Promise<void> {
    await this.db
      .update(guilds)
      .set({ botRemovedAt: removedAt, updatedAt: new Date() })
      .where(eq(guilds.guildId, guildId));
  }

  /**
   * Clears the removal marker for every guild the bot can currently see.
   *
   * The event-driven writer above cannot do this. `guildCreate` is guarded on
   * `client.isReady()`, and discord.js does not emit it for the initial guild
   * batch at all, so a guild that was re-added while the fleet was down keeps
   * `bot_removed_at` set, and the purge would delete a live server's data.
   *
   * Only ever clears, never sets: an instance owning a subset of shards sees a
   * subset of guilds, so "not in my cache" is not evidence of removal. Marking
   * removal stays with `guildDelete`, which is per-guild and unambiguous.
   *
   * Returns how many rows actually changed, so a boot that clears hundreds is
   * visible in the logs rather than inferred later from a support ticket.
   */
  async clearBotRemovedFor(guildIds: readonly string[]): Promise<number> {
    const ids = [...new Set(guildIds)];
    if (ids.length === 0) return 0;
    const cleared = await this.db
      .update(guilds)
      .set({ botRemovedAt: null, updatedAt: new Date() })
      .where(
        and(
          isNotNull(guilds.botRemovedAt),
          // A single JSON parameter rather than one bind per guild: `inArray`
          // expands to `IN ($1, $2, ...)` and walks into Postgres's 65535
          // parameter ceiling at cutover scale.
          sql`${guilds.guildId} = ANY(
            ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
          )`,
        ),
      )
      .returning({ guildId: guilds.guildId });
    return cleared.length;
  }

  /**
   * Upserts the denormalized guild identity (name / icon / owner) from a
   * gateway payload.
   *
   * Writes only when something actually changed. `GUILD_UPDATE` fires for every
   * kind of guild edit, most of which touch none of these three fields, and an
   * unconditional UPDATE would bump `updated_at` fleet-wide on every one of them
   * for no information gain.
   *
   * Creates the row if it is missing, so a guild the bot was already in when
   * this shipped gets its identity on the next gateway event rather than waiting
   * for a backfill.
   */
  async recordIdentity(
    guildId: string,
    identity: {
      name: string;
      iconHash: string | null;
      ownerId: string | null;
      preferredLocale?: string | null;
    },
  ): Promise<void> {
    const preferredLocale =
      identity.preferredLocale === undefined
        ? undefined
        : identity.preferredLocale?.trim().slice(0, 32) || null;
    const [current] = await this.db
      .select({
        name: guilds.name,
        iconHash: guilds.iconHash,
        ownerId: guilds.ownerId,
        preferredLocale: guilds.preferredLocale,
      })
      .from(guilds)
      .where(eq(guilds.guildId, guildId))
      .limit(1);

    if (
      current &&
      current.name === identity.name &&
      current.iconHash === identity.iconHash &&
      current.ownerId === identity.ownerId &&
      (preferredLocale === undefined || current.preferredLocale === preferredLocale)
    ) {
      return;
    }

    const patch = {
      name: identity.name,
      iconHash: identity.iconHash,
      ownerId: identity.ownerId,
      ...(preferredLocale !== undefined ? { preferredLocale } : {}),
    };

    await this.db
      .insert(guilds)
      .values({ guildId, ...patch })
      .onConflictDoUpdate({
        target: guilds.guildId,
        set: { ...patch, updatedAt: new Date() },
      });
  }

  /**
   * Stamps the Discord `interaction.locale` of the first slash command that ran
   * in this guild. Write-once: concurrent or later calls for a guild that
   * already has a value are a DB-side no-op (`WHERE first_command_locale IS NULL`).
   */
  async recordFirstCommandLocale(guildId: string, locale: string): Promise<void> {
    const trimmed = locale.trim().slice(0, 32);
    if (!trimmed) return;
    await this.db
      .insert(guilds)
      .values({ guildId, firstCommandLocale: trimmed })
      .onConflictDoUpdate({
        target: guilds.guildId,
        set: { firstCommandLocale: trimmed, updatedAt: new Date() },
        setWhere: isNull(guilds.firstCommandLocale),
      });
  }

  async getOrThrow(guildId: string): Promise<GuildRow> {
    const row = await this.get(guildId);
    if (!row) throw new Error(`Guild ${guildId} not found`);
    return row;
  }

  /** Fast entitlement gate. Unknown guilds default to a fresh `trial`. */
  async isEntitled(guildId: string, selfHosted: boolean): Promise<boolean> {
    const row = await this.get(guildId);
    const status: AuthStatus = row?.authStatus ?? 'trial';
    return isEntitled({ status, selfHosted });
  }

  /**
   * Keyset-paginated listing for jobs that visit every server: guilds ordered by
   * id, starting strictly after `afterGuildId`. Rows that fail validation are
   * skipped (quarantined) rather than aborting the whole sweep.
   */
  async listBatch(
    afterGuildId: string | undefined,
    limit: number,
  ): Promise<{ rows: GuildRow[]; lastGuildId: string | undefined }> {
    const rows = await this.db
      .select()
      .from(guilds)
      .where(afterGuildId !== undefined ? gt(guilds.guildId, afterGuildId) : undefined)
      .orderBy(asc(guilds.guildId))
      .limit(limit);
    const parsed: GuildRow[] = [];
    for (const row of rows) {
      const result = guildRowSchema.safeParse(row);
      if (result.success) parsed.push(result.data);
    }
    const last = rows[rows.length - 1];
    return { rows: parsed, lastGuildId: last ? (last.guildId as string) : undefined };
  }

  /**
   * Transitions a guild's auth state and appends an audit event in the SAME
   * transaction (atomic). Idempotent for a no-op transition to the same status.
   */
  async transitionAuth(input: TransitionAuthInput): Promise<GuildRow> {
    return this.db.transaction(async (tx) => {
      await tx.insert(guilds).values({ guildId: input.guildId }).onConflictDoNothing();
      const [current] = await tx
        .select()
        .from(guilds)
        .where(eq(guilds.guildId, input.guildId))
        .for('update');
      if (!current) throw new Error(`Guild ${input.guildId} not found`);

      const fromStatus = current.authStatus as AuthStatus;
      const setExpiresAt =
        input.expiresAt !== undefined
          ? { authExpiresAt: input.expiresAt }
          : input.expiresAtIfNull !== undefined && current.authExpiresAt === null
            ? { authExpiresAt: input.expiresAtIfNull }
            : {};

      /**
       * Nothing to do. Checked here rather than at the call site so the
       * comparison happens under the row lock taken above, which is what makes
       * it a real guard against a concurrent writer instead of another
       * read-then-write.
       *
       * Conservative on the expiry axis: an explicit `expiresAt` equal to what
       * is already stored still counts as a change and still writes. Erring
       * toward an extra audit row is the safe direction, and no caller passing
       * `skipIfUnchanged` passes an expiry at all.
       */
      if (input.skipIfUnchanged) {
        const graceSame =
          input.graceUntil === undefined || !instantsDiffer(current.graceUntil, input.graceUntil);
        const expiresSame = Object.keys(setExpiresAt).length === 0;
        if (fromStatus === input.toStatus && graceSame && expiresSame) {
          return guildRowSchema.parse(current);
        }
      }

      const [updated] = await tx
        .update(guilds)
        .set({
          authStatus: input.toStatus,
          ...setExpiresAt,
          ...(input.graceUntil !== undefined ? { graceUntil: input.graceUntil } : {}),
          updatedAt: new Date(),
        })
        .where(eq(guilds.guildId, input.guildId))
        .returning();

      // Recorded in the operational audit log, so auth changes, notably `blocked`
      // (the per-guild kill-switch), are visible with every other operator action.
      await tx.insert(opsAudit).values({
        actor: input.actor ?? 'system',
        action: `guild.auth.${input.toStatus}`,
        target: input.guildId,
        details: {
          from: fromStatus,
          to: input.toStatus,
          ...(input.reason ? { reason: input.reason } : {}),
        },
      });

      return guildRowSchema.parse(updated);
    });
  }

  /**
   * Merges partial settings into the guild's settings jsonb. The merge happens
   * **DB-side** (`settings || $patch`) in a single statement — so concurrent
   * writers (e.g. a future dashboard alongside the bot) can't clobber each other
   * the way a read-modify-write would. Shallow, like the previous JS spread:
   * top-level keys in the patch replace existing ones.
   *
   * Every settings write here passes the patch through `wellFormedJson`: settings carry
   * text people typed, which can hold
   * half of a surrogate pair, and Postgres refuses that in jsonb.
   */
  async updateSettings(guildId: string, patch: Record<string, unknown>): Promise<GuildRow> {
    await this.ensure(guildId);
    const [updated] = await this.db
      .update(guilds)
      .set({
        settings: sql`${guilds.settings} || ${JSON.stringify(wellFormedJson(patch))}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(guilds.guildId, guildId))
      .returning();
    return guildRowSchema.parse(updated);
  }

  /**
   * Writes only the keys the guild does not already have, in one statement.
   *
   * The operand order IS the policy: `patch || settings` lets the stored value
   * win every collision, which is {@link updateSettings}'s rule reversed and so
   * whoever wrote first wins. Doing
   * it DB-side rather than read-then-write is what makes it safe to run against
   * guilds a live fleet is serving: there is no window in which an admin's
   * `/setup` change can land between the read and the write and be lost.
   *
   * **This does not invalidate the settings cache, and neither does any other
   * write on this class.** A caller inside the bot runtime must go through
   * `SettingsCache.fillSettingsGaps`, which wraps this one exactly as it wraps
   * `updateSettings`; a caller outside it (a CLI has no notifier)
   * must broadcast `gc_settings_invalidate` itself, or every instance serves
   * the old values for up to the cache TTL.
   */
  async fillSettingsGaps(guildId: string, patch: Record<string, unknown>): Promise<GuildRow> {
    await this.ensure(guildId);
    const [updated] = await this.db
      .update(guilds)
      .set({
        settings: sql`${JSON.stringify(wellFormedJson(patch))}::jsonb || ${guilds.settings}`,
        updatedAt: new Date(),
      })
      .where(eq(guilds.guildId, guildId))
      .returning();
    return guildRowSchema.parse(updated);
  }

  /**
   * Read-modify-write on `settings`, under the row lock, with the decision
   * supplied by the caller.
   *
   * For a change that depends on what is already stored, or that reaches deeper than
   * a top-level `||`. The read and the write go in one transaction with `FOR UPDATE`.
   *
   * `decide` receives `undefined` when the guild had no row, which is how the
   * caller tells a new server from one with empty settings. The row is created either
   * way.
   */
  async mergeSettings<T>(
    guildId: string,
    decide: (
      existing: { authStatus: AuthStatus; settings: Record<string, unknown> } | undefined,
    ) => { patch: Record<string, unknown>; remove?: readonly string[]; result: T },
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(guilds)
        .values({ guildId })
        .onConflictDoNothing({ target: guilds.guildId })
        .returning();
      const [current] = await tx
        .select()
        .from(guilds)
        .where(eq(guilds.guildId, guildId))
        .for('update');
      if (!current) throw new Error(`Guild ${guildId} not found`);

      const { patch, remove, result } = decide(
        // A row this statement just inserted is not a pre-existing one, however
        // much it looks like one by the time the SELECT reads it.
        inserted
          ? undefined
          : {
              authStatus: current.authStatus as AuthStatus,
              settings: (current.settings ?? {}) as Record<string, unknown>,
            },
      );

      const removeKeys = remove ?? [];
      if (Object.keys(patch).length > 0 || removeKeys.length > 0) {
        /**
         * Concat cannot DELETE a key, and writing today's default in place of removing
         * the key would pin the guild to it forever.
         *
         * Applied after the concat, so a key in both is removed.
         */
        // One `- key` per key rather than `- text[]`: drizzle expands a JS array
        // into a tuple of placeholders, which Postgres reads as a record and
        // refuses to cast. The keys are few (at most the settings keys),
        // and each stays a bound parameter this way.
        let next = sql`${guilds.settings} || ${JSON.stringify(wellFormedJson(patch))}::jsonb`;
        for (const key of removeKeys) next = sql`(${next}) - ${key}::text`;
        await tx
          .update(guilds)
          .set({ settings: next, updatedAt: new Date() })
          .where(eq(guilds.guildId, guildId));
      }
      return result;
    });
  }

  /**
   * Marks something that must happen at most once per server. True for the first caller
   * only, so claim before doing it.
   */
  async claimOnce(guildId: string, key: string, at = new Date()): Promise<boolean> {
    const result = await this.db.execute(sql`
      UPDATE guilds SET metadata = metadata || jsonb_build_object(${key}::text, ${at.toISOString()}::text)
       WHERE guild_id = ${guildId} AND NOT jsonb_exists(metadata, ${key})`);
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Records the server's member count, for the member-reach metric and as a sizing
   * hint. Writes nothing when the count hasn't changed.
   */
  async recordMemberCount(guildId: string, count: number, at = new Date()): Promise<void> {
    await this.db
      .insert(guilds)
      .values({ guildId, memberCount: count, memberCountUpdatedAt: at })
      .onConflictDoUpdate({
        target: guilds.guildId,
        set: { memberCount: count, memberCountUpdatedAt: at, updatedAt: new Date() },
        setWhere: sql`${guilds.memberCount} IS DISTINCT FROM ${count}`,
      });
  }
}

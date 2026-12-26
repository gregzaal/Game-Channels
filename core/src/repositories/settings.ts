import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { SETTINGS_INVALIDATE_CHANNEL } from '../db/notify.js';
import { guilds } from '../db/schema.js';
import {
  applySettingsPatch,
  parseGuildSettings,
  type GuildSettings,
  type GuildSettingsPatch,
} from '../domain/settings.js';
import { wellFormedJson } from '../domain/wellFormed.js';

export interface SettingsChange {
  before: GuildSettings;
  after: GuildSettings;
}

/** A server's settings, as an admin chose them. */
export class SettingsRepository {
  /**
   * @param onChanged runs after a change is committed. The bot evicts its own cache here,
   *   because the NOTIFY may arrive after the admin's next click.
   */
  constructor(
    private readonly db: Database,
    private readonly onChanged: (guildId: string) => void = () => undefined,
  ) {}

  /**
   * The servers that only track people with certain roles, with those roles. Give a server
   * to look at just that one.
   */
  async trackedRoles(guildId?: string): Promise<Map<string, string[]>> {
    const rows = await this.db
      .select({ guildId: guilds.guildId, settings: guilds.settings })
      .from(guilds)
      .where(
        and(
          sql`jsonb_typeof(${guilds.settings} -> 'trackRoleIds') = 'array'`,
          sql`${guilds.settings} -> 'trackRoleIds' <> '[]'::jsonb`,
          guildId === undefined ? undefined : eq(guilds.guildId, guildId),
        ),
      );
    const roles = z.object({ trackRoleIds: z.array(z.string()) });
    return new Map(rows.map((r) => [r.guildId, roles.parse(r.settings).trackRoleIds]));
  }

  /**
   * The one way to change settings, for the bot and the website: validates, saves and
   * tells every bot. Throws a `ZodError` and changes nothing if the result isn't valid.
   *
   * A function gets the current settings under the row lock, and may return null to change
   * nothing.
   */
  async change(
    guildId: string,
    patch: GuildSettingsPatch | ((current: GuildSettings) => GuildSettingsPatch | null),
    now = new Date(),
  ): Promise<SettingsChange> {
    const { changed, ...result } = await this.db.transaction(async (tx) => {
      await tx.insert(guilds).values({ guildId }).onConflictDoNothing();
      const [row] = await tx
        .select({ settings: guilds.settings })
        .from(guilds)
        .where(eq(guilds.guildId, guildId))
        .for('update');
      const before = parseGuildSettings(row!.settings);
      const wanted = typeof patch === 'function' ? patch(before) : patch;
      if (!wanted) return { before, after: before, changed: false };
      const next = wellFormedJson(applySettingsPatch(row!.settings, wanted, now));
      await tx
        .update(guilds)
        .set({ settings: next, updatedAt: now })
        .where(eq(guilds.guildId, guildId));
      await tx.execute(sql`SELECT pg_notify(${SETTINGS_INVALIDATE_CHANNEL}, ${guildId})`);
      return { before, after: parseGuildSettings(next), changed: true };
    });
    if (changed) this.onChanged(guildId);
    return result;
  }
}

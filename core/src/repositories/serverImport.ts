import { eq, sql } from 'drizzle-orm';
import type { Database, Executor } from '../db/client.js';
import { SETTINGS_INVALIDATE_CHANNEL } from '../db/notify.js';
import { guildGameMatches, guildGames, guildResources, guilds, memberships } from '../db/schema.js';
import type { PlacedBy } from '../domain/gameTypes.js';
import { gameSortKey } from '../domain/names.js';
import {
  applySettingsPatch,
  parseGuildSettings,
  type GuildSettingsPatch,
} from '../domain/settings.js';

export interface ImportedGame {
  /** A clean name, from `cleanGameName`. */
  name: string;
  /** `games.id`. A catalogue game may lead to one game in a server. */
  catalogueIds: readonly number[];
  channel: { id: string; name: string; parentId: string | null };
  /** Null when people get in through entries of their own. */
  roleId: string | null;
  roleBy: PlacedBy;
  placedBy: PlacedBy;
  joined: readonly string[];
  left: readonly string[];
}

export interface ServerImport {
  guildId: string;
  settings: Pick<GuildSettingsPatch, 'enabled' | 'threshold' | 'updatesChannelId'>;
  games: readonly ImportedGame[];
  neverSuggest: readonly number[];
  /** The category the old bot made. */
  category: { id: string; name: string } | null;
  directoryChannelId: string | null;
}

export interface ImportState {
  /** When it was imported, or null. */
  importedAt: string | null;
  /** Whether the bot has games there already. */
  hasGames: boolean;
}

/** In `guilds.metadata`. Stored, so never change it. */
const MARK = 'importedAt';
const ROWS_PER_INSERT = 1_000;

/** Brings servers of the old Python bot into the database. */
export class ServerImportRepository {
  constructor(private readonly db: Database) {}

  async state(guildId: string, db: Executor = this.db): Promise<ImportState> {
    const [row] = await db
      .select({ metadata: guilds.metadata })
      .from(guilds)
      .where(eq(guilds.guildId, guildId));
    const at = (row?.metadata as Record<string, unknown> | undefined)?.[MARK];
    const [game] = await db
      .select({ id: guildGames.id })
      .from(guildGames)
      .where(eq(guildGames.guildId, guildId))
      .limit(1);
    return { importedAt: typeof at === 'string' ? at : null, hasGames: game !== undefined };
  }

  /**
   * Imports a server, once ever and all of it or nothing, so that it can be stopped and
   * repeated, and never undoes what people changed since. False when it did nothing because
   * the server was imported before or has games already.
   */
  async apply(input: ServerImport, now = new Date()): Promise<boolean> {
    const { guildId } = input;
    return this.db.transaction(async (tx) => {
      await tx.insert(guilds).values({ guildId }).onConflictDoNothing();
      const [row] = await tx
        .select({ settings: guilds.settings })
        .from(guilds)
        .where(eq(guilds.guildId, guildId))
        .for('update');
      const { importedAt, hasGames } = await this.state(guildId, tx);
      if (importedAt !== null || hasGames) return false;

      for (const game of input.games) await insertGame(tx, guildId, game);
      for (const gameId of input.neverSuggest) {
        await tx
          .insert(guildGameMatches)
          .values({ guildId, gameId, guildGameId: null, disposition: 'never_suggest' })
          .onConflictDoNothing();
      }
      const { category, directoryChannelId } = input;
      if (category) {
        // With the name it has, the bot takes it for its own, and may split it once it is full.
        await tx
          .insert(guildResources)
          .values({ guildId, kind: 'games_category', discordId: category.id, name: category.name })
          .onConflictDoNothing();
      }
      if (directoryChannelId) {
        await tx
          .insert(guildResources)
          .values({ guildId, kind: 'directory_channel', discordId: directoryChannelId })
          .onConflictDoNothing();
      }

      const before = parseGuildSettings(row!.settings);
      // Someone who went through `/setup` already has chosen.
      const chosen = before.enabled || before.switchedOnAt !== null;
      const settings = applySettingsPatch(
        row!.settings,
        {
          ...(chosen ? {} : { ...input.settings, switchedOnAt: now.toISOString() }),
          ...(before.trackingSince === null ? { trackingSince: now.toISOString() } : {}),
        },
        now,
      );
      await tx
        .update(guilds)
        .set({
          settings,
          metadata: sql`${guilds.metadata} || jsonb_build_object(${MARK}::text, ${now.toISOString()}::text)`,
          updatedAt: now,
        })
        .where(eq(guilds.guildId, guildId));
      await tx.execute(sql`SELECT pg_notify(${SETTINGS_INVALIDATE_CHANNEL}, ${guildId})`);
      return true;
    });
  }
}

async function insertGame(tx: Executor, guildId: string, game: ImportedGame): Promise<void> {
  const { name, channel, roleId, roleBy, placedBy } = game;
  const [row] = await tx
    .insert(guildGames)
    .values({
      guildId,
      name,
      sortKey: gameSortKey(name),
      state: 'active',
      accessMode: roleId === null ? 'direct' : 'role',
      channelId: channel.id,
      channelName: channel.name,
      parentId: channel.parentId,
      roleId,
      roleBy,
      placedBy,
      source: 'import',
    })
    .returning({ id: guildGames.id });
  const guildGameId = row!.id;
  if (game.catalogueIds.length > 0) {
    await tx.insert(guildGameMatches).values(
      game.catalogueIds.map((gameId) => ({
        guildId,
        gameId,
        guildGameId,
        disposition: 'match' as const,
      })),
    );
  }
  const people = [
    ...game.joined.map((userId) => ({ userId, state: 'joined' as const })),
    ...game.left.map((userId) => ({ userId, state: 'left' as const })),
  ].map((p) => ({ ...p, guildId, guildGameId, source: 'import' as const }));
  for (let i = 0; i < people.length; i += ROWS_PER_INSERT) {
    await tx.insert(memberships).values(people.slice(i, i + ROWS_PER_INSERT));
  }
}

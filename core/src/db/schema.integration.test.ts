import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startPostgres, type PgTestEnv } from '../test/pgContainer.js';
import type { Database } from './client.js';
import { runMigrations } from './migrate.js';
import {
  catalogueState,
  gameNames,
  games,
  guildGameMatches,
  guildGames,
  guildResources,
  guilds,
  memberPrefs,
  memberships,
  operations,
  playActivity,
  updates,
} from './schema.js';

const GUILD = '100000000000000001';
const USER = '200000000000000001';

describe('schema on a real Postgres', () => {
  let env: PgTestEnv;
  let db: Database;

  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
  });
  afterAll(async () => {
    await env?.stop();
  });

  beforeEach(async () => {
    await db.execute(
      sql`TRUNCATE guilds, games, play_activity, catalogue_state RESTART IDENTITY CASCADE`,
    );
    await db.insert(guilds).values({ guildId: GUILD });
  });

  async function addGame(name: string): Promise<{ gameId: number; guildGameId: number }> {
    const [game] = await db.insert(games).values({ name, source: 'observed' }).returning();
    const [guildGame] = await db
      .insert(guildGames)
      .values({ guildId: GUILD, name, sortKey: name, source: 'auto' })
      .returning();
    await db.insert(guildGameMatches).values({
      guildId: GUILD,
      gameId: game!.id,
      guildGameId: guildGame!.id,
      disposition: 'match',
    });
    return { gameId: game!.id, guildGameId: guildGame!.id };
  }

  it('applies on a clean database, and again without complaint', async () => {
    const result = await db.execute(
      sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    expect(result.rows.map((r) => r.table_name).sort()).toEqual([
      'alerts',
      'catalogue_state',
      'channel_message_days',
      'channel_orders',
      'game_app_ids',
      'game_names',
      'game_request_waits',
      'game_requests',
      'games',
      'guild_fleet_presence',
      'guild_game_matches',
      'guild_games',
      'guild_resources',
      'guilds',
      'identify_buckets',
      'job_runs',
      'member_prefs',
      'memberships',
      'metrics_daily',
      'metrics_hourly',
      'operations',
      'ops_audit',
      'play_activity',
      'runtime_flags',
      'shard_leases',
      'updates',
    ]);
    await expect(runMigrations(db)).resolves.toBeUndefined();
  });

  it('lets a catalogue game lead to one channel per server', async () => {
    const { gameId } = await addGame('Factorio');
    const [second] = await db
      .insert(guildGames)
      .values({ guildId: GUILD, name: 'Factorio', sortKey: 'factorio', source: 'auto' })
      .returning();
    await expect(
      db
        .insert(guildGameMatches)
        .values({ guildId: GUILD, gameId, guildGameId: second!.id, disposition: 'match' }),
    ).rejects.toThrow();
  });

  it('refuses a match that leads nowhere, and an ignore that leads somewhere', async () => {
    const { guildGameId } = await addGame('Factorio');
    const [other] = await db.insert(games).values({ name: 'Rust', source: 'seed' }).returning();
    const row = { guildId: GUILD, gameId: other!.id };
    await expect(
      db.insert(guildGameMatches).values({ ...row, disposition: 'match' }),
    ).rejects.toThrow();
    await expect(
      db.insert(guildGameMatches).values({ ...row, disposition: 'ignore', guildGameId }),
    ).rejects.toThrow();
    await db.insert(guildGameMatches).values({ ...row, disposition: 'ignore' });
  });

  it('keeps a catalogue game that a server still uses', async () => {
    const { gameId } = await addGame('Factorio');
    await expect(db.delete(games).where(eq(games.id, gameId))).rejects.toThrow();
  });

  it('allows any number of unranked games and one game per rank', async () => {
    await db.insert(games).values([
      { name: 'a', source: 'seed' },
      { name: 'b', source: 'seed' },
      { name: 'c', source: 'seed', commonRank: 1 },
    ]);
    await expect(
      db.insert(games).values({ name: 'd', source: 'seed', commonRank: 1 }),
    ).rejects.toThrow();
  });

  it('posts one open card per subject, also when it is about no game', async () => {
    const card = { guildId: GUILD, kind: 'problem', subject: 'missing_manage_roles' } as const;
    const [first] = await db.insert(updates).values(card).returning();
    await expect(db.insert(updates).values(card)).rejects.toThrow();
    await db.insert(updates).values({ ...card, subject: 'missing_manage_channels' });

    await db.update(updates).set({ state: 'dismissed' }).where(eq(updates.id, first!.id));
    await db.insert(updates).values(card);
  });

  it('runs an operation once per idempotency key', async () => {
    const op = {
      guildId: GUILD,
      kind: 'create',
      step: 'start',
      idempotencyKey: `create:${GUILD}:1`,
    } as const;
    const [row] = await db.insert(operations).values(op).returning();
    expect(row).toMatchObject({ state: 'running', attempts: 0, payload: {} });
    await expect(db.insert(operations).values(op)).rejects.toThrow();
  });

  it('holds a single catalogue state row', async () => {
    await db.insert(catalogueState).values({ seedVersion: 1 });
    await expect(db.insert(catalogueState).values({ id: 2 })).rejects.toThrow();
  });

  it('records a sighting for a server or game it has no row for', async () => {
    const row = { guildId: '9', gameId: 999, userId: USER, lastSeenOn: '2026-12-26' };
    await db.insert(playActivity).values(row);
    await db
      .insert(playActivity)
      .values({ ...row, lastSeenOn: '2026-12-27' })
      .onConflictDoUpdate({
        target: [playActivity.guildId, playActivity.gameId, playActivity.userId],
        set: { lastSeenOn: sql`excluded.last_seen_on` },
      });
    expect(await db.select().from(playActivity)).toEqual([{ ...row, lastSeenOn: '2026-12-27' }]);
  });

  it('removes everything of a server with its row, and leaves the catalogue', async () => {
    const { gameId, guildGameId } = await addGame('Factorio');
    await db.insert(gameNames).values({ normName: 'factorio', gameId, displayName: 'Factorio' });
    await db
      .insert(memberships)
      .values({ guildId: GUILD, userId: USER, guildGameId, state: 'joined', source: 'auto' });
    await db.insert(memberPrefs).values({ guildId: GUILD, userId: USER, autoAdd: false });
    await db
      .insert(guildResources)
      .values({ guildId: GUILD, kind: 'games_category', discordId: '300000000000000001' });

    await db.delete(guilds).where(eq(guilds.guildId, GUILD));

    for (const table of [guildGames, guildGameMatches, memberships, memberPrefs, guildResources]) {
      expect(await db.select().from(table)).toEqual([]);
    }
    expect(await db.select().from(games)).toHaveLength(1);
    expect(await db.select().from(gameNames)).toHaveLength(1);
  });
});

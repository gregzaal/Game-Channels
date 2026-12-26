import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startPostgres, type PgTestEnv } from '../test/pgContainer.js';
import { ActivityRepository } from './activity.js';
import { GuildRepository } from './guilds.js';
import { MemberPrefsRepository } from './memberPrefs.js';
import { SettingsRepository } from './settings.js';

const G = '100000000000000001';
const ROLE = '300000000000000001';
const now = new Date('2026-05-10T12:00:00Z');
const row = (userId: string, day: string, gameId = 1, guildId = G) => ({
  guildId,
  gameId,
  userId,
  day,
});

describe('activity, preferences and settings', () => {
  let env: PgTestEnv;
  let activity: ActivityRepository;
  let prefs: MemberPrefsRepository;
  beforeAll(async () => {
    env = await startPostgres();
    activity = new ActivityRepository(env.handle.db);
    prefs = new MemberPrefsRepository(env.handle.db);
  }, 180_000);
  afterAll(() => env?.stop());
  beforeEach(async () => {
    await env.handle.db.execute(sql`TRUNCATE play_activity, member_prefs, games, guilds CASCADE`);
  });

  it('returns only what is new for its day', async () => {
    expect(await activity.record([row('1', '2026-05-09')])).toHaveLength(1);
    expect(await activity.record([row('1', '2026-05-09')])).toEqual([]);
    expect(await activity.record([row('1', '2026-05-08')])).toEqual([]);
    expect(await activity.record([row('1', '2026-05-10')])).toEqual([row('1', '2026-05-10')]);
  });

  it('counts different people across several games, within 7 days', async () => {
    await activity.record([
      row('1', '2026-05-10'),
      row('1', '2026-05-10', 2),
      row('2', '2026-05-04', 2),
      row('3', '2026-05-03'),
      row('4', '2026-05-10', 9),
      row('5', '2026-05-10', 1, '100000000000000002'),
    ]);
    expect(await activity.countPlayers(G, [1, 2], now)).toBe(2);
    expect(await activity.playersOf(G, [1, 2], now)).toEqual(['1', '2']);
    expect(await activity.lastPlayed(G, [2])).toBe('2026-05-10');
    expect(await activity.countPlayers(G, [], now)).toBe(0);
  });

  it('moves the last played day of the channel the game goes to', async () => {
    const { db } = env.handle;
    await db.execute(sql`INSERT INTO guilds (guild_id) VALUES (${G})`);
    const game = await db.execute(
      sql`INSERT INTO games (name, kind, source) VALUES ('X', 'game', 'seed') RETURNING id`,
    );
    const gameId = Number(game.rows[0]!.id);
    const own = await db.execute(
      sql`INSERT INTO guild_games (guild_id, name, sort_key, state, source) VALUES (${G}, 'X', 'x', 'active', 'auto') RETURNING id`,
    );
    await db.execute(
      sql`INSERT INTO guild_game_matches (guild_id, game_id, guild_game_id, disposition) VALUES (${G}, ${gameId}, ${own.rows[0]!.id}, 'match')`,
    );
    await activity.record([row('1', '2026-05-10', gameId)]);
    const { rows } = await db.execute(sql`SELECT last_played_on::text AS day FROM guild_games`);
    expect(rows).toEqual([{ day: '2026-05-10' }]);
  });

  it('forgets an opted-out person and stores nothing more about them', async () => {
    await activity.record([row('1', '2026-05-10'), row('2', '2026-05-10')]);
    await prefs.setAutoAdd(G, '1', false);
    expect(await activity.peopleIn(G)).toEqual(['2']);
    expect(await activity.record([row('1', '2026-05-10')])).toEqual([]);
    expect(await prefs.optedOut([G])).toEqual(new Map([[G, new Set(['1'])]]));
    await prefs.setAutoAdd(G, '1', true);
    expect(await activity.record([row('1', '2026-05-10')])).toHaveLength(1);
  });

  it('purges what is older than the window, and nothing else', async () => {
    await activity.record([row('1', '2026-05-04'), row('2', '2026-05-03')]);
    expect(await activity.purge(now)).toBe(1);
    expect(await activity.peopleIn(G)).toEqual(['1']);
  });

  it('forgets people who left one server only', async () => {
    const other = '100000000000000002';
    await activity.record([row('1', '2026-05-10'), row('1', '2026-05-10', 1, other)]);
    await activity.forget([{ guildId: G, userId: '1' }]);
    expect(await activity.peopleIn(G)).toEqual([]);
    expect(await activity.peopleIn(other)).toEqual(['1']);
  });

  it('changes settings in one place, and refuses a bad value without saving any of it', async () => {
    const changed: string[] = [];
    const settings = new SettingsRepository(env.handle.db, (id) => changed.push(id));
    await settings.change(G, { threshold: 3, trackRoleIds: [ROLE] });
    const { before, after } = await settings.change(G, { welcome: { enabled: true } });
    expect(before.welcome.enabled).toBe(false);
    expect(after).toMatchObject({ threshold: 3, welcome: { enabled: true, ping: false } });
    await expect(settings.change(G, { autoJoin: false, threshold: 99 })).rejects.toThrow();
    const same = await settings.change(G, () => null);
    expect(same.after).toEqual(after);
    expect(changed).toEqual([G, G]);
    expect(await settings.trackedRoles()).toEqual(new Map([[G, [ROLE]]]));
    expect(await settings.trackedRoles('100000000000000002')).toEqual(new Map());
  });

  it('gives a one-time job to one caller', async () => {
    const guilds = new GuildRepository(env.handle.db);
    await guilds.ensure(G);
    const claims = await Promise.all([1, 2, 3].map(() => guilds.claimOnce(G, 'helloSentAt')));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });
});

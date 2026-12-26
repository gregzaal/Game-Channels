import {
  ActivityRepository,
  Catalogue,
  CatalogueRepository,
  GuildRepository,
  SettingsRepository,
} from '@game-channels/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemberDirectory } from '../../gateway/members.js';
import { PresenceReader } from '../../gateway/presence.js';
import { fakeLogger } from '../../runtime/testUtils.js';
import { startPostgres, type PgTestEnv } from '../../test/pgContainer.js';
import { createDetection, type Sighting } from './index.js';
import { NEW_NAMES_PER_DAY } from './sieve.js';

const G = '100000000000000001';
const ROLE = '300000000000000001';
const APP = '400000000000000001';
const MINUTE = 60_000;

describe('detection', () => {
  let env: PgTestEnv;
  beforeAll(async () => {
    env = await startPostgres();
  }, 180_000);
  afterAll(() => env?.stop());
  beforeEach(async () => {
    await env.handle.pool.query(
      'TRUNCATE games, play_activity, member_prefs, guild_game_matches, guilds CASCADE',
    );
  });

  async function setup(start = '2026-05-10T12:00:00Z') {
    const { db } = env.handle;
    let now = new Date(start);
    const settings = new SettingsRepository(db);
    const catalogue = new Catalogue({
      repo: new CatalogueRepository(db),
      notifier: { listen: async () => () => undefined, onReconnect: () => undefined },
      logger: fakeLogger(),
    });
    await catalogue.reload();
    const asked: string[][] = [];
    /** What Discord would answer to a member lookup. */
    const directory = new Map<string, { bot: boolean; roles: string[] }>();
    const members = new MemberDirectory({
      batchMs: 0,
      loadTrackedRoles: (id) => settings.trackedRoles(id),
      send: (_guildId, payload) => {
        const { nonce, user_ids: ids } = (payload as { d: { nonce: string; user_ids: string[] } })
          .d;
        asked.push(ids);
        const found = ids.flatMap((id) => {
          const m = directory.get(id);
          return m ? [{ user: { id, bot: m.bot }, roles: m.roles }] : [];
        });
        const d = { guild_id: G, nonce, chunk_index: 0, chunk_count: 1, members: found };
        queueMicrotask(() => members.handle({ t: 'GUILD_MEMBERS_CHUNK', d }));
      },
    });
    const presence = new PresenceReader();
    const { detector, matches } = createDetection({
      db,
      catalogue,
      settings: new GuildRepository(db),
      presence,
      members,
      roleIds: () => new Set([ROLE]),
      logger: fakeLogger(),
      now: () => now,
    });
    const sightings: Sighting[] = [];
    detector.onSighting((s) => sightings.push(s));

    const send = async (t: string, d: unknown) => {
      members.handle({ t, d });
      presence.handle({ t, d });
      await Promise.resolve();
    };
    const known = (id: string, roles: string[] = [], bot = false) => ({ user: { id, bot }, roles });
    return {
      detector,
      matches,
      members,
      settings,
      directory,
      asked,
      sightings,
      send,
      create: (...list: ReturnType<typeof known>[]) =>
        send('GUILD_CREATE', { id: G, members: list, presences: [] }),
      known,
      plays: (userId: string, ...names: string[]) =>
        send('PRESENCE_UPDATE', {
          guild_id: G,
          user: { id: userId },
          activities: names.map((name) => ({ type: 0, name })),
        }),
      pass: async (ms: number) => {
        now = new Date(now.getTime() + ms);
        await detector.round();
      },
      rows: async () => {
        const { rows } = await env.handle.pool.query(
          'SELECT user_id, g.name, last_seen_on::text AS day FROM play_activity p JOIN games g ON g.id = p.game_id ORDER BY 1, 2',
        );
        return rows.map((r: Record<string, string>) => `${r.user_id} ${r.name} ${r.day}`);
      },
      names: async () =>
        (await env.handle.pool.query('SELECT name FROM games ORDER BY 1')).rows.map(
          (r: { name: string }) => r.name,
        ),
    };
  }

  it('counts a game after a minute, once a day, and again after midnight', async () => {
    const t = await setup('2026-05-10T23:50:00Z');
    await t.create(t.known('1'));
    await t.plays('1', 'Hades');
    await t.pass(MINUTE - 1);
    expect(await t.rows()).toEqual([]);
    await t.pass(1);
    expect(await t.rows()).toEqual(['1 Hades 2026-05-10']);
    expect(t.sightings).toMatchObject([{ userId: '1', day: '2026-05-10', guildGameId: null }]);
    await t.plays('1');
    await t.plays('1', 'Hades');
    await t.pass(MINUTE);
    expect(t.sightings).toHaveLength(1);
    await t.pass(10 * MINUTE);
    expect(await t.rows()).toEqual(['1 Hades 2026-05-11']);
    expect(t.sightings).toHaveLength(2);
  });

  it('ignores a game closed within the minute, also when it is opened again', async () => {
    const t = await setup();
    await t.create(t.known('1'));
    await t.plays('1', 'Hades');
    await t.pass(MINUTE / 2);
    await t.plays('1');
    await t.plays('1', 'Hades');
    await t.pass(MINUTE / 2);
    expect(await t.rows()).toEqual([]);
    await t.pass(MINUTE / 2);
    expect(await t.rows()).toHaveLength(1);
  });

  it('asks Discord about someone unknown, once, and stores nothing about a bot', async () => {
    const t = await setup();
    t.directory.set('1', { bot: false, roles: [] });
    t.directory.set('2', { bot: true, roles: [] });
    await t.create();
    await t.plays('1', 'Hades');
    await t.plays('2', 'Bot Game');
    await t.pass(MINUTE);
    expect(await t.names()).toEqual([]);
    await vi.waitFor(async () => {
      await t.pass(5_000);
      expect(await t.rows()).toEqual(['1 Hades 2026-05-10']);
    });
    expect(await t.names()).toEqual(['Hades']);
    expect(t.asked).toEqual([['1', '2']]);
  });

  it('stores and names nothing for people without a tracked role', async () => {
    const t = await setup();
    await t.settings.change(G, { trackRoleIds: [ROLE] });
    await t.members.start();
    await t.create(t.known('1', [ROLE]), t.known('2'));
    await t.plays('1', 'Hades');
    await t.plays('2', 'Secret');
    await t.pass(MINUTE);
    expect(await t.rows()).toEqual(['1 Hades 2026-05-10']);
    expect(await t.names()).toEqual(['Hades']);

    // Given the role while playing, and the other one loses it.
    await t.send('GUILD_MEMBER_UPDATE', { guild_id: G, ...t.known('2', [ROLE]) });
    await t.send('GUILD_MEMBER_UPDATE', { guild_id: G, ...t.known('1') });
    await vi.waitFor(async () => {
      await t.pass(5_000);
      expect(await t.rows()).toEqual(['2 Secret 2026-05-10']);
    });
  });

  it('deletes what it has about people an admin stops tracking', async () => {
    const t = await setup();
    t.directory.set('1', { bot: false, roles: [ROLE] });
    t.directory.set('2', { bot: false, roles: [] });
    await t.create(t.known('1', [ROLE]), t.known('2'));
    await t.plays('1', 'Hades');
    await t.plays('2', 'Hades');
    await t.pass(MINUTE);
    expect(await t.rows()).toHaveLength(2);
    await t.settings.change(G, { trackRoleIds: [ROLE] });
    await t.members.refresh(G);
    await vi.waitFor(async () => {
      await t.pass(5_000);
      expect(await t.rows()).toEqual(['1 Hades 2026-05-10']);
    });
  });

  it('forgets someone who opts out or leaves, and counts them again if they return', async () => {
    const t = await setup();
    await t.create(t.known('1'), t.known('2'));
    await t.plays('1', 'Hades');
    await t.plays('2', 'Hades');
    await t.pass(MINUTE);
    await t.detector.setAutoAdd(G, '1', false);
    await t.send('GUILD_MEMBER_REMOVE', { guild_id: G, user: { id: '2' } });
    await t.plays('1', 'Celeste');
    await t.pass(MINUTE);
    expect(await t.rows()).toEqual([]);
    expect(await t.names()).toEqual(['Hades']);
    await t.detector.setAutoAdd(G, '1', true);
    await t.pass(5_000);
    expect(await t.rows()).toEqual(['1 Celeste 2026-05-10']);
  });

  it('keeps counting through a database failure, and writes on the way out', async () => {
    const t = await setup();
    await t.create(t.known('1'), t.known('2'));
    await t.plays('1', 'Hades');
    const record = vi
      .spyOn(ActivityRepository.prototype, 'record')
      .mockRejectedValueOnce(new Error('down'));
    await t.pass(MINUTE);
    expect(t.sightings).toEqual([]);
    await t.pass(5_000);
    expect(t.sightings).toHaveLength(1);
    record.mockRejectedValueOnce(new Error('down'));
    await t.plays('2', 'Hades');
    await t.pass(MINUTE);
    await t.detector.stop();
    expect(await t.rows()).toHaveLength(2);
    record.mockRestore();
  });

  it('does not let one person rename a game for everyone', async () => {
    const t = await setup();
    await t.create(t.known('1'), t.known('2'));
    const plays = (userId: string, name: string, applicationId?: string) =>
      t.send('PRESENCE_UPDATE', {
        guild_id: G,
        user: { id: userId },
        activities: [{ type: 0, name, application_id: applicationId }],
      });
    await plays('1', 'Sea of Thieves', APP);
    await t.pass(MINUTE);
    // Under the same id it counts for the known game, but only while the id is there.
    await plays('1', 'Sea of Stars', APP);
    await t.pass(MINUTE);
    expect(await t.names()).toEqual(['Sea of Thieves']);
    await plays('2', 'Sea of Stars');
    await t.pass(MINUTE);
    expect(await t.rows()).toEqual(['1 Sea of Thieves 2026-05-10', '2 Sea of Stars 2026-05-10']);
  });

  it('takes only so many made up names from one person a day', async () => {
    const t = await setup();
    await t.create(t.known('1'), t.known('2'));
    const made = Array.from({ length: 60 }, (_, i) => `Made up ${i}`);
    await t.plays('1', ...made);
    await t.pass(MINUTE);
    expect(await t.names()).toHaveLength(NEW_NAMES_PER_DAY);
    // Others can still add theirs, and known games still count for the first one.
    await t.plays('2', 'Real game');
    await t.pass(MINUTE);
    await t.plays('1', 'Real game');
    await t.pass(MINUTE);
    expect(await t.rows()).toContain('1 Real game 2026-05-10');
  });

  it('lists who is playing now without waiting or storing anyone', async () => {
    const t = await setup();
    t.directory.set('3', { bot: true, roles: [] });
    await t.create(t.known('1'), t.known('2'));
    await t.plays('1', 'Hades');
    await t.plays('2', 'Hades', 'Celeste');
    await t.plays('3', 'Hades');
    const now = await t.detector.playingNow(G);
    expect(now.map((p) => p.userId).sort()).toEqual(['1', '2', '2']);
    expect(await t.rows()).toEqual([]);
  });

  it('looks again at people already playing once a server matches their game differently', async () => {
    const t = await setup();
    await t.create(t.known('1'));
    const { db } = env.handle;
    await new GuildRepository(db).ensure(G);
    const [game] = await new CatalogueRepository(db).observe([
      { name: 'Hades', normName: 'hades', applicationId: null },
    ]);
    const id = game!.game.id;
    await env.handle.pool.query(
      `INSERT INTO guild_game_matches (guild_id, game_id, disposition) VALUES ($1, $2, 'ignore')`,
      [G, id],
    );
    await t.plays('1', 'Hades');
    await t.pass(MINUTE);
    expect(await t.rows()).toEqual([]);
    await env.handle.pool.query('DELETE FROM guild_game_matches');
    t.matches.invalidate(G);
    t.detector.recheck(G);
    await t.pass(5_000);
    expect(await t.rows()).toHaveLength(1);
  });
});

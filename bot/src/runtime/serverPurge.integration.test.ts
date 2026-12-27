import { EventEmitter } from 'node:events';
import {
  AlertRepository,
  GuildFleetPresenceRepository,
  GuildPurgeRepository,
  GuildRepository,
  JobRunRepository,
  RUNTIME_FLAGS,
  RuntimeFlagsRepository,
  SERVER_TABLES,
} from '@game-channels/core';
import type { Client } from 'discord.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerGuildLifecycle } from '../gateway/guildLifecycle.js';
import { startPostgres, type PgTestEnv } from '../test/pgContainer.js';
import { PURGE_BATCH, ServerPurge, type ServerPurgeDeps } from './serverPurge.js';
import { fakeLogger } from './testUtils.js';

const DAY = 24 * 60 * 60_000;
const NOW = new Date('2026-05-10T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);
const id = (n: number) => String(100000000000000000n + (BigInt(n) << 22n));
const USER = '200000000000000001';

describe('deleting removed servers', () => {
  let env: PgTestEnv;
  let guilds: GuildRepository;
  let presence: GuildFleetPresenceRepository;
  let servers: GuildPurgeRepository;
  let flags: RuntimeFlagsRepository;

  beforeAll(async () => {
    env = await startPostgres();
    const { db } = env.handle;
    guilds = new GuildRepository(db);
    presence = new GuildFleetPresenceRepository(db, 'prod');
    servers = new GuildPurgeRepository(db);
    flags = new RuntimeFlagsRepository(db, 'prod');
  }, 180_000);
  afterAll(() => env?.stop());
  beforeEach(async () => {
    await run(
      sql`TRUNCATE guilds, guild_fleet_presence, play_activity, games, alerts, job_runs, runtime_flags CASCADE`,
    );
  });

  /** Plain SQL, with `${...}` sent as parameters. */
  const sql = (parts: TemplateStringsArray, ...values: unknown[]) => ({
    text: parts.reduce((text, part, i) => `${text}$${i}${part}`),
    values,
  });
  const run = (query: ReturnType<typeof sql>) => env.handle.pool.query(query);

  /** A server with a setting, a game and somebody in it, removed that many days ago. */
  async function server(n: number, removedDaysAgo: number | null): Promise<string> {
    const guildId = id(n);
    await guilds.ensure(guildId);
    await guilds.updateSettings(guildId, { threshold: 7 });
    await presence.markPresent(guildId, daysAgo(100));
    if (removedDaysAgo !== null) {
      await presence.markRemoved(guildId, daysAgo(removedDaysAgo));
      await guilds.setBotPresence(guildId, daysAgo(removedDaysAgo));
    }
    return guildId;
  }

  const known = async (guildId: string) => (await guilds.get(guildId)) !== undefined;

  function purge(over: Partial<ServerPurgeDeps> = {}) {
    const report = vi.fn();
    const logger = { ...fakeLogger(), error: vi.fn() };
    const job = new ServerPurge({
      runs: new JobRunRepository(env.handle.db),
      servers,
      flags,
      heldShards: () => ({ owned: [0], total: 1 }),
      syncedAt: () => NOW.getTime(),
      isListed: () => false,
      report,
      instanceId: 'test',
      logger,
      now: () => NOW,
      ...over,
    });
    return { job, report, logger };
  }

  it('knows every table that has a server ID', async () => {
    const result = await run(
      sql`SELECT table_name FROM information_schema.columns
           WHERE table_schema = 'public' AND column_name = 'guild_id'`,
    );
    expect(result.rows.map((r) => r.table_name).sort()).toEqual([...SERVER_TABLES].sort());
  });

  it('keeps a server on the 29th day and deletes all of it on the 31st', async () => {
    const [early, late, here] = [await server(1, 29), await server(2, 31), await server(3, null)];
    const [game] = (
      await run(sql`INSERT INTO games (name, source) VALUES ('Factorio', 'seed') RETURNING id`)
    ).rows as { id: string }[];
    for (const g of [early, late, here]) {
      const [row] = (
        await run(sql`INSERT INTO guild_games (guild_id, name, sort_key, source)
                      VALUES (${g}, 'Factorio', 'factorio', 'auto') RETURNING id`)
      ).rows as { id: string }[];
      await run(sql`INSERT INTO guild_game_matches (guild_id, game_id, guild_game_id, disposition)
                    VALUES (${g}, ${game!.id}, ${row!.id}, 'match')`);
      await run(sql`INSERT INTO memberships (guild_id, user_id, guild_game_id, state, source)
                    VALUES (${g}, ${USER}, ${row!.id}, 'joined', 'auto')`);
      await run(
        sql`INSERT INTO member_prefs (guild_id, user_id, auto_add) VALUES (${g}, ${USER}, false)`,
      );
      await run(
        sql`INSERT INTO guild_resources (guild_id, kind, discord_id) VALUES (${g}, 'games_category', '1')`,
      );
      await run(sql`INSERT INTO play_activity VALUES (${g}, ${game!.id}, ${USER}, '2026-05-10')`);
      const [card] = (
        await run(
          sql`INSERT INTO updates (guild_id, kind, subject) VALUES (${g}, 'create', 'x') RETURNING id`,
        )
      ).rows as { id: string }[];
      await run(sql`INSERT INTO game_requests (update_id, user_id, guild_id, game_id, opened)
                    VALUES (${card!.id}, ${USER}, ${g}, ${game!.id}, true)`);
      await run(sql`INSERT INTO game_request_waits (guild_id, game_id, user_id, refusals)
                    VALUES (${g}, ${game!.id}, ${USER}, 1)`);
      await run(sql`INSERT INTO channel_message_days (guild_id, guild_game_id, day, writers)
                    VALUES (${g}, ${row!.id}, '2026-05-10', 2)`);
      await run(
        sql`INSERT INTO channel_orders (guild_id, category_id, known) VALUES (${g}, '1', '{}')`,
      );
      await run(sql`INSERT INTO operations (guild_id, kind, step, idempotency_key)
                    VALUES (${g}, 'create', 'start', ${g})`);
      await new AlertRepository(env.handle.db).raise({ key: 'x', target: g, message: 'x' });
    }
    const count = async (table: string, guildId: string) =>
      (
        await env.handle.pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE guild_id = $1`, [
          guildId,
        ])
      ).rows[0]!.n;

    const { job } = purge();
    await job.runOnce();

    for (const table of SERVER_TABLES) {
      expect([table, await count(table, late)]).toEqual([table, 0]);
      expect([table, await count(table, early)]).toEqual([table, 1]);
      expect([table, await count(table, here)]).toEqual([table, 1]);
    }
    const alerts = await run(sql`SELECT target FROM alerts ORDER BY target`);
    expect(alerts.rows.map((r) => r.target)).toEqual([early, here]);
    // Again, a day later: nothing left to do.
    expect(await servers.purge(late, daysAgo(30))).toBeNull();
  });

  it('needs every record of the server to say it was removed long enough ago', async () => {
    const returned = await server(1, 90);
    await presence.markPresent(returned);
    const eventOnly = await server(2, 90);
    await guilds.setBotPresence(eventOnly, daysAgo(1));
    const unrecorded = id(3);
    await guilds.ensure(unrecorded);
    await guilds.setBotPresence(unrecorded, daysAgo(90));
    const listOnly = await server(4, null);
    await presence.markRemoved(listOnly, daysAgo(31));

    expect(await servers.removedSince(daysAgo(30))).toEqual([listOnly]);
  });

  it('keeps everything for a server that returns while it is being deleted', async () => {
    const guildId = await server(1, 31);
    let back!: () => void;
    let written!: () => void;
    const commit = new Promise<void>((resolve) => (back = resolve));
    const locked = new Promise<void>((resolve) => (written = resolve));
    const returning = (async () => {
      const connection = await env.handle.pool.connect();
      try {
        await connection.query('BEGIN');
        await connection.query(
          'UPDATE guild_fleet_presence SET removed_at = NULL WHERE guild_id = $1',
          [guildId],
        );
        written();
        await commit;
        await connection.query('COMMIT');
      } finally {
        connection.release();
      }
    })();
    await locked;
    const purging = servers.purge(guildId, daysAgo(30));
    await new Promise((r) => setTimeout(r, 200));
    back();
    await returning;

    expect(await purging).toBeNull();
    expect((await guilds.get(guildId))?.settings).toEqual({ threshold: 7 });
  });

  it('keeps the block on a blocked server, and nothing else', async () => {
    const guildId = await server(1, 31);
    await run(sql`UPDATE guilds SET auth_status = 'blocked' WHERE guild_id = ${guildId}`);
    await purge().job.runOnce();
    expect(await guilds.get(guildId)).toMatchObject({ authStatus: 'blocked', settings: {} });
  });

  it.each([
    ['deletes nothing when 11 of 21 look removed', 11, 10, true],
    ['deletes when 10 of 10 look removed', 10, 0, false],
    ['deletes when 11 of 22 look removed', 11, 11, false],
  ])('%s', async (_, gone, staying, refused) => {
    for (let i = 0; i < gone; i++) await server(i, 31);
    for (let i = 0; i < staying; i++) await server(100 + i, null);
    const { job, report, logger } = purge();
    await job.runOnce();
    expect(await servers.countKnown()).toBe(refused ? gone + staying : staying);
    expect(report).toHaveBeenCalledTimes(refused ? 1 : 0);
    expect(logger.error).toHaveBeenCalledTimes(refused ? 1 : 0);
  });

  it('deletes a few at a time', async () => {
    for (let i = 0; i < PURGE_BATCH + 2; i++) await server(i, 31);
    for (let i = 0; i < PURGE_BATCH + 2; i++) await server(100 + i, null);
    await purge().job.runOnce();
    expect(await servers.removedSince(daysAgo(30))).toHaveLength(2);
  });

  it.each<[string, Partial<ServerPurgeDeps>]>([
    ['no shard is proven', { heldShards: () => null }],
    ['the server list was never compared', { syncedAt: () => null }],
    ['the comparison is old', { syncedAt: () => NOW.getTime() - 3 * 60 * 60_000 }],
    ['Discord still lists the server, say as unavailable', { isListed: () => true }],
    ['the server is on another shard', { heldShards: () => ({ owned: [0], total: 2 }) }],
  ])('deletes nothing when %s', async (_, over) => {
    // An odd shard number: with two shards this is shard 1.
    const guildId = await server(1, 31);
    await purge(over).job.runOnce();
    expect(await known(guildId)).toBe(true);
  });

  it.each([RUNTIME_FLAGS.SERVER_PURGE_DISABLED, RUNTIME_FLAGS.GLOBAL_PAUSE])(
    'is stopped by %s',
    async (flag) => {
      const guildId = await server(1, 31);
      await flags.set(flag, true, { actor: 'test' });
      await purge().job.runOnce();
      expect(await known(guildId)).toBe(true);
    },
  );

  it('runs once a day however many processes try', async () => {
    await server(1, 31);
    await purge().job.runOnce();
    const second = await server(2, 31);
    await purge({ instanceId: 'other' }).job.runOnce();
    expect(await known(second)).toBe(true);
  });

  it.each([
    ['as it was within 30 days', 29, { threshold: 7 }],
    ['fresh after 30 days', 31, {}],
  ])('gives a returning server its settings %s', async (_, away, settings) => {
    const guildId = await server(1, away);
    await purge().job.runOnce();

    const client = Object.assign(new EventEmitter(), {
      isReady: () => true,
      guilds: { cache: new Map() },
    });
    const ready = vi.fn();
    const dispose = registerGuildLifecycle({
      client: client as unknown as Client,
      guilds,
      presence,
      logger: fakeLogger(),
      heldShards: () => null,
      onGuildReady: ready,
    });
    client.emit('guildCreate', {
      id: guildId,
      available: true,
      name: 'Server',
      icon: null,
      ownerId: USER,
      preferredLocale: 'en-GB',
      memberCount: 5,
    });
    await vi.waitFor(() => expect(ready).toHaveBeenCalled());
    dispose();

    expect((await guilds.ensure(guildId)).settings).toEqual(settings);
    expect(await presence.isPresent(guildId)).toBe(true);
  });

  it('records no removal for a server that is unavailable when the bot starts', async () => {
    const [down, absent] = [await server(1, null), await server(2, null)];
    const client = Object.assign(new EventEmitter(), {
      isReady: () => true,
      guilds: { cache: new Map([[down, { id: down, available: false }]]) },
    });
    const synced = vi.fn();
    const dispose = registerGuildLifecycle({
      client: client as unknown as Client,
      guilds,
      presence,
      logger: fakeLogger(),
      heldShards: () => ({ owned: [0], total: 1 }),
      onSynced: synced,
    });
    client.emit('clientReady');
    await vi.waitFor(() => expect(synced).toHaveBeenCalled());
    dispose();

    expect(await presence.isPresent(down)).toBe(true);
    expect(await presence.isPresent(absent)).toBe(false);
  });
});

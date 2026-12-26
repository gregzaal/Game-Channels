import {
  createDatabase,
  runMigrations,
  SettingsRepository,
  ShardCountConflictError,
} from '@game-channels/core';
import { describe, expect, it } from 'vitest';
import { DISCORD_REQUESTS_PER_SECOND, RequestBudget } from './runtime/requestBudget.js';
import {
  Bot,
  boot,
  env,
  expire,
  MINUTE,
  plays,
  servers,
  shardOf,
  switchOn,
  useBots,
} from './test/bots.js';
import type { WiredApp } from './test/wiredApp.js';

/** Two bots with a server each, both switched on and with a game. */
async function both(): Promise<[Bot, Bot]> {
  const pair = await Promise.all([
    boot('a', new RequestBudget(2)),
    boot('b', new RequestBudget(2)),
  ]);
  for (const { app } of pair) {
    await switchOn(app);
    await plays(app, 'Factorio', 4);
  }
  return pair;
}
/** Everything Discord and the database hold about a server. */
async function everything(app: WiredApp): Promise<unknown> {
  const { guild, guildId } = app;
  const rows: Record<string, unknown> = {};
  for (const table of [
    'guilds',
    'guild_games',
    'memberships',
    'operations',
    'guild_resources',
    'updates',
    'guild_fleet_presence',
    'play_activity',
  ]) {
    const { rows: found } = await env.handle.pool.query(
      `SELECT to_jsonb(t) AS row FROM ${table} t WHERE guild_id = $1 ORDER BY to_jsonb(t)::text`,
      [guildId],
    );
    rows[table] = found;
  }
  return structuredClone({ channels: guild.channels, roles: guild.roles, rows });
}

describe('two processes with one database', () => {
  useBots();

  it('start at the same moment, and each serves its own servers', async () => {
    const fresh = `fresh_${Date.now()}`;
    await env.handle.pool.query(`CREATE DATABASE ${fresh}`);
    const url = env.connectionString.replace(/[^/]+$/, fresh);
    const handles = [0, 1].map(() => createDatabase({ connectionString: url, max: 3 }));
    await Promise.all(handles.map((h) => runMigrations(h.db)));
    await Promise.all(handles.map((h) => h.close()));

    const [a, b] = await both();
    expect([...a.leases.ownedShards, ...b.leases.ownedShards].sort()).toEqual([0, 1]);
    for (const { app } of [a, b]) {
      expect(app.names()).toEqual(['factorio', 'pick-your-games']);
      expect(app.viewers('factorio')).toEqual(app.people(4));
      expect(app.ended).toEqual(['create:ok']);
    }
    // Both send without waiting for each other, and still stay below the limit of the bot.
    await Promise.all([a, b].map(({ app }) => plays(app, 'Rust', 30, 100)));
    const sent = [a, b].flatMap(({ app }) => app.sentAt).sort((x, y) => x - y);
    const busiest = Math.max(
      ...sent.map((at) => sent.filter((s) => s >= at && s < at + 1_000).length),
    );
    expect(busiest).toBeLessThanOrEqual(DISCORD_REQUESTS_PER_SECOND);
    expect(a.app.viewers('rust')).toHaveLength(30);
    expect(b.app.viewers('rust')).toHaveLength(30);
  });

  it('leaves the other alone when one stops, and its successor goes on', async () => {
    const [a, b] = await both();
    const before = await everything(b.app);
    const requests = b.app.requests.length;
    await a.app.stop();
    const late = servers[shardOf(a.app.guildId)]!.person(50);
    a.app.play(late, 'Factorio');
    const c = await boot('c');
    expect(c.app.guildId).toBe(a.app.guildId);
    await c.app.advance(5 * MINUTE);
    expect(c.app.viewers('factorio')).toContain(late);
    expect(await everything(b.app)).toEqual(before);
    expect(b.app.requests).toHaveLength(requests);
    expect(b.lost).toEqual([]);
  });

  it('waits for the lease of one that died, and changes nothing until then', async () => {
    const [a, b] = await both();
    const before = [await everything(a.app), await everything(b.app)];
    const requests = b.app.requests.length;
    a.app.kill();
    let isUp = false;
    const booting = boot('c').then((c) => {
      isUp = true;
      return c;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(isUp).toBe(false);
    expect([await everything(a.app), await everything(b.app)]).toEqual(before);
    await expire('a');
    const c = await booting;
    expect(c.app.guildId).toBe(a.app.guildId);
    const late = c.app.person(50);
    c.app.play(late, 'Factorio');
    await c.app.advance(5 * MINUTE);
    expect(c.app.viewers('factorio')).toContain(late);
    expect(await everything(b.app)).toEqual(before[1]);
    expect(b.app.requests).toHaveLength(requests);
  });

  it('refuses a third one with another number of shards', async () => {
    const [a, b] = await both();
    const db = createDatabase({ connectionString: env.connectionString, max: 2 });
    const other = new Bot('c', db, 3);
    const refused = expect(other.leases.claimWithRetry()).rejects.toBeInstanceOf(
      ShardCountConflictError,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    await Promise.all([a.leases.heartbeatOnce(), b.leases.heartbeatOnce()]);
    await refused;
    await db.close();
    await Promise.all([a.leases.heartbeatOnce(), b.leases.heartbeatOnce()]);
    expect([...a.lost, ...b.lost]).toEqual([]);
  });

  it('answers a command once while two think they have the shard', async () => {
    const [a] = await both();
    await a.stall();
    const c = await boot('c');
    const answer = await c.app.command('setup');
    expect(answer.all()).toContain('Factorio');
    expect(answer.answers.length).toBeGreaterThan(0);
    expect(a.app.requests.at(-1)).not.toMatch(/interactions/);
    await a.leases.heartbeatOnce();
    expect(a.lost).toEqual([shardOf(a.app.guildId)]);
  });

  it('hears of settings and games that another process changes', async () => {
    const [a, b] = await both();
    const role = a.app.makesRole('members');
    const { guildId } = a.app;
    const [member] = a.app.people(1);
    a.app.setRoles(member!, [role]);
    await a.app.settle();
    const active = async (): Promise<unknown[]> =>
      (
        await env.handle.pool.query<{ user_id: string }>(
          'SELECT DISTINCT user_id FROM play_activity WHERE guild_id = $1 ORDER BY user_id',
          [guildId],
        )
      ).rows.map((r) => r.user_id);
    expect(await active()).toHaveLength(4);
    // The other process hears of this too, and can't see who has the role.
    await new SettingsRepository(b.db.db, () => undefined).change(guildId, {
      trackRoleIds: [role],
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await Promise.all([a.app.advance(MINUTE), b.app.advance(MINUTE)]);
    expect(await active()).toEqual([member]);
    const [guest, other] = a.app.people(2, 60);
    a.app.setRoles(other!, [role]);
    for (const each of [guest!, other!]) a.app.play(each, 'Factorio');
    await a.app.advance(5 * MINUTE);
    expect(a.app.viewers('factorio')).toContain(other);
    expect(a.app.viewers('factorio')).not.toContain(guest);

    const count = a.app.app.diagnostics().catalogueSize;
    await b.app.app.catalogueRepo.applySeed(
      { version: 99, games: [{ name: 'Portal', kind: 'game' }] },
      { overwrite: false },
    );
    await expect.poll(() => a.app.app.diagnostics().catalogueSize).not.toBe(count);
  });
});

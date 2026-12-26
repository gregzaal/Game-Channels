/**
 * Several bots with one database, each with one shard and the one server on it.
 */
import {
  createDatabase,
  DEFAULT_FLEET,
  RUNTIME_FLAGS,
  RuntimeFlagsRepository,
  ShardLeaseRepository,
  type DbHandle,
} from '@game-channels/core';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { RequestBudget } from '../runtime/requestBudget.js';
import { ShardLeaseManager } from '../runtime/shardLeaseManager.js';
import { fakeLogger } from '../runtime/testUtils.js';
import { ids } from '../ui/ids.js';
import { startPostgres, type PgTestEnv } from './pgContainer.js';
import { GUILD, WiredApp } from './wiredApp.js';

export const MINUTE = 60_000;
const TTL_MS = 30_000;
/** Limits that a handful of people reach. */
const SMALL = {
  [RUNTIME_FLAGS.ROLE_PROMOTE_AT]: 6,
  [RUNTIME_FLAGS.ROLE_DEMOTE_BELOW]: 4,
  [RUNTIME_FLAGS.DIRECT_PRESSURE_AT]: 8,
  [RUNTIME_FLAGS.DIRECT_MAX]: 12,
};

export const shardOf = (guildId: string): number => Number((BigInt(guildId) >> 22n) % 2n);
/** One server for each shard. */
const SERVERS = [GUILD, String(BigInt(GUILD) + (1n << 22n))].sort(
  (a, b) => shardOf(a) - shardOf(b),
);

const isChange = (request: string): boolean => !/^GET | \/(interactions|webhooks)\//.test(request);

/** One bot with one of the two shards, and connections of its own to the database. */
export class Bot {
  /** How far its clock is ahead, as after a stall. */
  private skew = 0;
  readonly lost: number[] = [];
  readonly leases: ShardLeaseManager;
  app!: WiredApp;

  constructor(
    readonly name: string,
    readonly db: DbHandle,
    totalShards = 2,
  ) {
    this.leases = new ShardLeaseManager({
      repo: new ShardLeaseRepository(db.db),
      logger: fakeLogger(),
      instanceId: name,
      totalShards,
      maxShards: 1,
      leaseTtlMs: TTL_MS,
      claimRetryIntervalMs: 20,
      now: () => Date.now() + this.skew,
      onLeaseLost: (shards) => this.lost.push(...shards),
    });
  }

  /** Its heartbeat failed for so long that the lease is over. */
  async stall(): Promise<void> {
    this.skew += TTL_MS + 1;
    await expire(this.name);
  }

  async end(): Promise<void> {
    if (this.app.isUp) await this.app.stop();
    if (this.app.killed) return;
    await this.db.close();
    // One that lost its lease logs what it was not allowed to do.
    if (this.skew === 0) expect(this.app.complaints, this.name).toEqual([]);
  }

  /** Every change it asked Discord for. */
  get changes(): string[] {
    return this.app.requests.filter(isChange);
  }
}

export let env: PgTestEnv;
let bots: Bot[];
/** By shard. The first process of each server, which has its people. */
export let servers: WiredApp[];
/** Starts a database for the file, and leaves nothing running after each test. */
export function useBots(): void {
  beforeAll(async () => {
    env = await startPostgres();
  });
  afterAll(() => env.stop());
  beforeEach(async () => {
    bots = [];
    servers = [];
    await env.handle.pool.query('DELETE FROM guilds; DELETE FROM play_activity');
    await env.handle.pool.query('DELETE FROM runtime_flags; DELETE FROM shard_leases');
    await env.handle.pool.query('DELETE FROM guild_fleet_presence');
  });
  afterEach(async () => {
    for (const bot of bots) await bot.end();
  });
}

export const expire = (name: string): Promise<unknown> =>
  env.handle.pool.query(
    "UPDATE shard_leases SET heartbeat_at = heartbeat_at - interval '31 seconds' WHERE instance_id = $1",
    [name],
  );

/** Starts a bot, which serves the server on whatever shard it gets. */
export async function boot(name: string, budget?: RequestBudget): Promise<Bot> {
  const db = createDatabase({ connectionString: env.connectionString, max: 5 });
  const bot = new Bot(name, db);
  const [shard] = await bot.leases.claimWithRetry();
  if (shard === undefined) throw new Error(`${name} got no shard`);
  const options = {
    shard: { id: shard, total: 2 },
    shards: bot.leases,
    ...(budget ? { budget } : {}),
    db,
  };
  const first = servers[shard];
  if (first) {
    bot.app = first.another(options);
    await bot.app.start();
  } else {
    bot.app = await WiredApp.create(env, { ...options, guildId: SERVERS[shard]!, keep: true });
    servers[shard] = bot.app;
  }
  bots.push(bot);
  return bot;
}

export async function switchOn(app: WiredApp): Promise<void> {
  const start = await app.command('setup');
  const preview = await app.press(ids.setup.preview(), start.message);
  await app.press(ids.setup.switchOn(), preview.message);
  await app.advance(2 * MINUTE);
}
export async function plays(
  app: WiredApp,
  game: string,
  count: number,
  from = 1,
): Promise<string[]> {
  const people = app.people(count, from);
  for (const each of people) app.play(each, game);
  await app.advance(5 * MINUTE);
  return people;
}

/** What should be the same however often the bot was interrupted. */
async function outcome(app: WiredApp): Promise<unknown> {
  const { guild, guildId } = app;
  const query = async (text: string): Promise<unknown[]> =>
    (await env.handle.pool.query(text, [guildId])).rows;
  return {
    channels: app.names().map((name) => ({
      name,
      viewers: app.viewers(name),
      messages: app.messages(name).length,
    })),
    categories: [...guild.channels.values()]
      .filter((c) => c.kind === 'category')
      .map((c) => c.name),
    roles: [...guild.roleInfo].map(([id, { name }]) => [name, [...guild.holders(id)].sort()]),
    games: await query(
      'SELECT name, state, access_mode FROM guild_games WHERE guild_id = $1 ORDER BY name',
    ),
    memberships: await query(
      `SELECT g.name, m.user_id, m.state FROM memberships m JOIN guild_games g ON g.id = m.guild_game_id
       WHERE m.guild_id = $1 ORDER BY g.name, m.user_id`,
    ),
    // A start looks at the categories again, and may record that it found nothing to move.
    operations: await query(
      `SELECT o.kind, o.state, g.name FROM operations o LEFT JOIN guild_games g ON g.id = o.guild_game_id
       WHERE o.guild_id = $1 AND o.kind <> 'split_category' ORDER BY o.kind, g.name`,
    ),
    updates: await query(
      'SELECT kind, state FROM updates WHERE guild_id = $1 ORDER BY kind, state',
    ),
  };
}
/** Requests that make something new each time they are sent. */
const made = (list: Bot[]): string[] =>
  list
    .flatMap((b) => b.changes)
    .filter((r) => r.startsWith('POST'))
    .map((r) => r.replace(/\d{5,}/g, 'ID'))
    .sort();

const manage = async (app: WiredApp, action: string): Promise<void> => {
  const panel = await app.command('managegame', { game: 'factorio' });
  const [button] = new RegExp(`gc:mg:${action}:\\d+`).exec(panel.all()) ?? [];
  await app.press(button!, panel.message);
  await app.advance(5 * MINUTE);
};
const operations = {
  create: (app: WiredApp) => plays(app, 'Rust', 4, 20),
  promote: async (app: WiredApp) => {
    const flags = new RuntimeFlagsRepository(env.handle.db, DEFAULT_FLEET);
    for (const [key, value] of Object.entries(SMALL)) await flags.set(key as never, value);
    await app.advance(MINUTE);
    await plays(app, 'Factorio', 4, 20);
  },
  archive: (app: WiredApp) => manage(app, 'archive'),
  restore: (app: WiredApp) => manage(app, 'restore'),
};
const ways = ['stops', 'dies', 'loses its lease'] as const;
/** Each of them runs the operation once for every change it makes. */
const LONG_MS = 300_000;

async function run(
  kind: keyof typeof operations,
  interrupt?: { at: number; how: (typeof ways)[number] },
): Promise<{ result: unknown; made: string[]; count: number; ended: string[] }> {
  for (const bot of bots) await bot.end();
  bots = [];
  servers = [];
  await env.handle.pool.query('DELETE FROM guilds; DELETE FROM play_activity');
  await env.handle.pool.query('DELETE FROM runtime_flags; DELETE FROM shard_leases');
  const a = await boot('a');
  await switchOn(a.app);
  if (kind !== 'create') await plays(a.app, 'Factorio', 4);
  if (kind === 'restore') await manage(a.app, 'archive');
  const { changes } = a;
  const ended = a.app.ended.length;
  let taken: Promise<unknown> | undefined;
  let atHandover = 0;
  if (interrupt) {
    let left = interrupt.at;
    a.app.each((request) => {
      if (!isChange(request) || --left !== 0) return;
      const stopped =
        interrupt.how === 'stops'
          ? a.app.stop()
          : interrupt.how === 'dies'
            ? (a.app.kill(), expire('a'))
            : a.stall();
      atHandover = a.changes.length;
      taken = stopped.then(() => boot('c'));
    });
  }
  await operations[kind](a.app);
  if (interrupt) {
    expect(taken, `request ${interrupt.at}`).toBeDefined();
    await taken;
    await servers[shardOf(a.app.guildId)]!.advance(15 * MINUTE);
    if (interrupt.how !== 'stops') {
      // The one on its way when it happened is the last.
      expect(a.changes.slice(atHandover)).toEqual([]);
    }
  }
  return {
    result: await outcome(a.app),
    made: made(bots),
    count: a.changes.length - changes.length,
    ended: bots
      .flatMap((b) => b.app.ended)
      .slice(ended)
      .filter((e) => !e.startsWith('split_category')),
  };
}

/** The shard changes hands at every change to Discord that one operation makes. */
export function handovers(kind: keyof typeof operations): void {
  useBots();
  it.each(ways)(
    `a ${kind} when the old one %s`,
    async (how) => {
      const undisturbed = await run(kind);
      expect(undisturbed.count).toBeGreaterThan(1);
      expect(undisturbed.ended).toContain(`${kind}:ok`);
      for (let at = 1; at <= undisturbed.count; at++) {
        const { result, made: sent, ended } = await run(kind, { at, how });
        const where = `${how} at change ${at} of ${undisturbed.count}`;
        expect(result, where).toEqual(undisturbed.result);
        expect(sent, where).toEqual(undisturbed.made);
        expect(ended, where).toEqual(undisturbed.ended);
      }
    },
    LONG_MS,
  );
}

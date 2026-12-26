/**
 * Runs detection against synthetic gateway events for 1,000,000 members and a real,
 * temporary Postgres, and prints what it costs. Needs Docker, and takes about 3 minutes:
 *
 *   pnpm --filter @game-channels/bot run load
 *
 * Counts parsing the JSON, reading it, detection and the database client. Leaves out
 * decompression, discord.js's own handling, and any work the games feature does with a
 * sighting. The number of events per second is an assumption: set EVENTS_PER_SECOND.
 */
/* eslint-disable no-console */
import {
  Catalogue,
  CatalogueRepository,
  createLogger,
  GuildRepository,
  readSeed,
  SettingsCache,
  type PgNotifier,
} from '@game-channels/core';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createDetection } from '../features/detection/index.js';
import { MemberDirectory } from '../gateway/members.js';
import { PresenceReader } from '../gateway/presence.js';
import { startPostgres } from './pgContainer.js';

const MEMBERS = 1_000_000;
const SERVERS = 5_000;
const ONLINE = 0.25;
const PLAYING = 0.05;
/** Seen playing on a given day, with 1.5 games each. */
const DAILY = 0.15;
/** First sightings per second at 3 times the average. */
const PEAK_STARTS = 7.8;
const EVENTS_PER_SECOND = Number(process.env.EVENTS_PER_SECOND ?? 1_000);
const WARM_UP_S = 65;
const MEASURED_S = 30;

const MB = 1024 * 1024;
const memory = (): { heap: number; rss: number } => {
  globalThis.gc?.();
  const { heapUsed, rss } = process.memoryUsage();
  return { heap: Math.round(heapUsed / MB), rss: Math.round(rss / MB) };
};
const pick = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const env = await startPostgres();
  const logger = createLogger({ level: 'warn' });
  let offset = 0;
  const now = () => new Date(Date.now() + offset);
  let dbMs = 0;
  let queries = 0;
  const query = env.handle.pool.query.bind(env.handle.pool);
  env.handle.pool.query = (async (...args: Parameters<typeof query>) => {
    const startedAt = performance.now();
    try {
      return await query(...args);
    } finally {
      dbMs += performance.now() - startedAt;
      queries += 1;
    }
  }) as unknown as typeof query;

  const notifier = {
    listen: async () => () => undefined,
    onReconnect: () => undefined,
  } as unknown as PgNotifier;
  const repo = new CatalogueRepository(env.handle.db);
  const seed = await readSeed();
  await repo.applySeed(seed, { overwrite: true });
  const catalogue = new Catalogue({ repo, notifier, logger });
  await catalogue.reload();
  const members = new MemberDirectory({
    send: () => {
      throw new Error('everyone should be known here');
    },
    loadTrackedRoles: async () => new Map(),
  });
  const presence = new PresenceReader();
  let rows = 0;
  let slowestMs = 0;
  const { detector } = createDetection({
    db: env.handle.db,
    catalogue,
    settings: new SettingsCache(new GuildRepository(env.handle.db), notifier),
    presence,
    members,
    roleIds: () => null,
    logger,
    onWritten: (written, ms) => {
      rows += written;
      slowestMs = Math.max(slowestMs, ms);
    },
    now,
  });
  const receive = (packet: string): void => {
    const parsed: unknown = JSON.parse(packet);
    members.handle(parsed);
    presence.handle(parsed);
  };

  // A few very large servers and a long tail, as in reality.
  const weights = Array.from({ length: SERVERS }, (_, i) => 1 / (i + 20));
  const sum = weights.reduce((a, b) => a + b, 0);
  const games = seed.games.filter((g) => g.kind === 'game').map((g) => g.name);
  const online: { guildId: string; userId: string }[] = [];
  const playing = new Map<string, string>();
  const activity = (name: string) => ({
    type: 0,
    name,
    details: 'In a match with some friends',
    state: 'Round 3 of 12',
    created_at: 1_700_000_000_000,
    timestamps: { start: 1_700_000_000_000 },
    assets: { large_image: '1234567890123456789', large_text: 'A map' },
  });
  const custom = { type: 4, name: 'Custom Status', state: 'busy', id: 'custom' };
  const update = (who: { guildId: string; userId: string }, game?: string): string =>
    JSON.stringify({
      op: 0,
      t: 'PRESENCE_UPDATE',
      d: {
        guild_id: who.guildId,
        user: { id: who.userId },
        status: pick(['online', 'idle', 'dnd']),
        client_status: { desktop: 'online' },
        activities: [...(Math.random() < 0.3 ? [custom] : []), ...(game ? [activity(game)] : [])],
      },
    });

  const empty = memory();
  let cpu = process.cpuUsage();
  let nextUser = 0;
  for (let i = 0; i < SERVERS; i += 1) {
    const guildId = String(100_000_000_000_000_000n + BigInt(i));
    const size = Math.round((MEMBERS * weights[i]!) / sum);
    const here: typeof online = [];
    const presences: unknown[] = [];
    for (let m = 0; m < Math.round(size * ONLINE); m += 1) {
      const userId = String(200_000_000_000_000_000n + BigInt((nextUser += 1)));
      here.push({ guildId, userId });
      const game = Math.random() < PLAYING / ONLINE ? pick(games) : undefined;
      if (game) playing.set(userId, game);
      presences.push({
        user: { id: userId },
        status: 'online',
        activities: game ? [activity(game)] : [],
      });
    }
    online.push(...here);
    receive(
      JSON.stringify({
        op: 0,
        t: 'GUILD_CREATE',
        d: {
          id: guildId,
          members: here.map(({ userId }) => ({
            user: { id: userId, username: 'someone', avatar: 'abcdef0123456789' },
            roles: ['300000000000000001', '300000000000000002'],
            joined_at: '2020-01-01T00:00:00Z',
          })),
          presences,
        },
      }),
    );
    if (i % 100 === 0) await sleep(0);
  }
  await sleep(0);
  let used = process.cpuUsage(cpu);
  console.log(`\nStart: ${online.length} online, ${playing.size} playing, ${SERVERS} servers`);
  console.log(`  CPU ${((used.user + used.system) / 1e6).toFixed(1)} s, including making the data`);

  offset += 61_000;
  dbMs = 0;
  let startedAt = performance.now();
  while (detector.stats.waiting > 0) await detector.round();
  console.log(
    `  first sightings: ${rows} rows in ${((performance.now() - startedAt) / 1000).toFixed(1)} s, slowest write ${Math.round(slowestMs)} ms`,
  );

  // The rest of a day, compressed: everyone else who plays, and everyone's second game.
  startedAt = performance.now();
  const wanted = MEMBERS * DAILY * 1.5;
  while (rows < wanted) {
    const batch = Array.from({ length: 5_000 }, () => pick(online));
    for (const who of batch) receive(update(who, pick(games)));
    await sleep(0);
    offset += 61_000;
    while (detector.stats.waiting > 0 || detector.stats.ready > 0) await detector.round();
    for (const who of batch) receive(update(who, playing.get(who.userId)));
    await sleep(0);
  }
  offset += 61_000;
  while (detector.stats.waiting > 0) await detector.round();
  const day = memory();
  console.log(`After a whole day: ${rows} rows, ${detector.stats.seenToday} people`);
  console.log(
    `  heap ${day.heap} MB (${day.heap - empty.heap} MB more than empty, including about ${Math.round((online.length * 100) / MB)} MB of this script's own), RSS ${day.rss} MB`,
  );

  const total = (WARM_UP_S + MEASURED_S) * EVENTS_PER_SECOND;
  const startEvery = EVENTS_PER_SECOND / PEAK_STARTS;
  const events: string[] = [];
  for (let i = 0; i < total; i += 1) {
    const who = pick(online);
    const starts = Math.floor(i / startEvery) !== Math.floor((i + 1) / startEvery);
    if (starts) playing.set(who.userId, `Load game ${i % 500}`);
    events.push(update(who, playing.get(who.userId)));
  }
  detector.start();
  const delay = monitorEventLoopDelay({ resolution: 10 });
  const loadStart = performance.now();
  let sent = 0;
  let measuring = false;
  while (sent < events.length) {
    const elapsed = (performance.now() - loadStart) / 1000;
    if (!measuring && elapsed >= WARM_UP_S) {
      measuring = true;
      cpu = process.cpuUsage();
      dbMs = queries = rows = slowestMs = 0;
      startedAt = performance.now();
      delay.enable();
    }
    const until = Math.min(events.length, Math.floor(elapsed * EVENTS_PER_SECOND));
    for (; sent < until; sent += 1) receive(events[sent]!);
    await sleep(10);
  }
  used = process.cpuUsage(cpu);
  const seconds = (performance.now() - startedAt) / 1000;
  delay.disable();
  console.log(`Peak load: ${EVENTS_PER_SECOND} events per second for ${seconds.toFixed(0)} s`);
  console.log(`  CPU ${((used.user + used.system) / 1e4 / seconds).toFixed(1)}% of one core`);
  console.log(
    `  ${rows} rows (${(rows / seconds).toFixed(1)} per second), ${queries} queries, ${Math.round(dbMs)} ms in the database, slowest write ${Math.round(slowestMs)} ms`,
  );
  console.log(
    `  event loop delay p99 ${(delay.percentile(99) / 1e6).toFixed(0)} ms, max ${(delay.max / 1e6).toFixed(0)} ms`,
  );
  const size = await query(
    "SELECT pg_size_pretty(pg_total_relation_size('play_activity')) AS size",
  );
  console.log(`  play_activity ${size.rows[0].size}`);
  await detector.stop();
  await env.stop();
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);

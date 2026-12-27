import v8 from 'node:v8';
import vm from 'node:vm';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import {
  channelSlug,
  compareSortKeys,
  DEFAULT_FLEET,
  gameSortKey,
  GuildResourceRepository,
  planOverwrites,
  RUNTIME_FLAGS,
  RuntimeFlagsRepository,
  utcDay,
  type RuntimeFlagKey,
} from '@game-channels/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { INVITE_PERMISSIONS } from './discord/permissions.js';
import { startPostgres, type PgTestEnv } from './test/pgContainer.js';
import { BOT, GUILD, WiredApp, type Screen } from './test/wiredApp.js';
import { ids } from './ui/ids.js';

const MINUTE = 60_000;
const GAMES = 480;
const PEOPLE = 5_000;
/** Playing when the bot starts. */
const PLAYING = 1_500;
const LATENCY_MS = 100;
/** Someone uses `/join` this often. Much more often and no phase would ever be over. */
const JOIN_EVERY_MS = 500;
/** A phase is timed for this long, and the rest of it runs without waiting for Discord. */
const TIMED_MS = process.env['SCALE'] === 'full' ? Infinity : 6_000;
/** How soon a member's `/join` is answered, whatever else goes on. */
const ANSWER_MS = { median: 1_000, worst: 2_000 };

const WORDS =
  'Anchor Battle Crystal Dragon Empire Forest Galaxy Hunter Island Jungle Kingdom Legend Mystic Nova Ocean Planet Quest River Shadow Tower Under Valley Winter Xeno Yonder Zombie'.split(
    ' ',
  );
const NAMES = Array.from(
  { length: GAMES },
  (_, i) => `${WORDS[i % 26]!} ${String(Math.floor(i / 26) + 1).padStart(2, '0')}`,
);
/** Fifteen large games with a role, one that is about to need one, and a long tail. */
const sizeOf = (i: number): number => {
  if (i < 15) return 400 - i * 18;
  return i === 15 ? 88 : Math.max(2, Math.round(70 - ((i - 15) * 68) / 300));
};

interface Phase {
  phase: string;
  routes: Record<string, number>;
  ms: number;
  requests: number;
  writes: number;
  /** Requests for members over the gateway. */
  lookups: number;
  queries: number;
  databaseMs: number;
  joins: number;
  /** Until something was shown, and until the answer. */
  ackP50: number;
  ackMax: number;
  doneP50: number;
  doneMax: number;
  /** The longest the process was busy with one thing. */
  blockedMs: number;
  /** What ran in the queue while the slowest `/join` waited. */
  slowest: string[];
}

/**
 * One server as large as Discord allows, on a Discord that takes 100 ms for every request.
 * Discord's rate limits are not part of it. Run it by
 * itself with `SCALE=1`, or `SCALE=full` to time every phase to its end.
 */
describe.skipIf(!process.env['SCALE'])('one very large server', () => {
  let env: PgTestEnv;
  let t: WiredApp;
  const phases: Phase[] = [];
  const queries = { count: 0, ms: 0 };
  const asked = new Map<string, { at: number; first?: number; last?: number; screen: Screen }>();
  let nextJoiner = 0;
  /** What people ask to join. */
  let joinable = NAMES.slice(15);
  let answers = /You are (already )?in/;

  beforeAll(async () => {
    env = await startPostgres();
    await countQueries(env);
  });
  beforeEach(() => {
    phases.length = 0;
  });
  // Also after a failure, because the numbers are what this test is for.
  afterEach(() => {
    /* eslint-disable no-console */
    console.table(phases.map(({ routes: _, slowest: __, ...rest }) => rest));
    for (const { phase, routes, slowest } of phases) console.log(phase, routes, slowest);
    /* eslint-enable no-console */
  });
  afterAll(() => env.stop());

  /** Does the work while people keep using `/join`, and notes what it took. */
  async function measure<T>(phase: string, work: () => Promise<T>): Promise<T> {
    const requests = t.requests.length;
    const { lookups } = t;
    asked.clear();
    Object.assign(queries, { count: 0, ms: 0 });
    const loop = monitorEventLoopDelay({ resolution: 5 });
    loop.enable();
    const started = performance.now();
    let result: T;
    const joining = setInterval(() => {
      // People who aren't in the game yet, spread over the games.
      const userId = personId(PEOPLE - (nextJoiner % 1_000));
      const game = joinable[(nextJoiner++ * 37) % joinable.length]!;
      const { token, screen } = t.sendCommand('join', { game }, userId);
      asked.set(token, { at: performance.now(), screen });
    }, JOIN_EVERY_MS);
    const hurry = setInterval(() => {
      if (performance.now() - started < TIMED_MS) return;
      clearInterval(joining);
      if ([...asked.values()].every((w) => w.last !== undefined)) t.latencyMs = 0;
    }, 50);
    try {
      result = await work();
    } finally {
      clearInterval(joining);
      clearInterval(hurry);
      t.latencyMs = LATENCY_MS;
    }
    const ms = performance.now() - started;
    await t.settle();
    loop.disable();
    const made = t.requests.slice(requests).filter((r) => !/ \/(interactions|webhooks)/.test(r));
    const waits = [...asked.values()];
    const ack = waits.map((w) => (w.first ?? Infinity) - w.at).sort((a, b) => a - b);
    const done = waits.map((w) => (w.last ?? Infinity) - w.at).sort((a, b) => a - b);
    const wait = (w: (typeof waits)[number]): number => (w.last ?? Infinity) - w.at;
    const [slowest] = waits.sort((a, b) => wait(b) - wait(a));
    const middle = (list: number[]): number => Math.round(list[list.length >> 1] ?? 0);
    const routes: Record<string, number> = {};
    for (const request of made) {
      const route = request.replace(/\d{15,}/g, ':id');
      routes[route] = (routes[route] ?? 0) + 1;
    }
    for (const { screen } of waits) expect(screen.text()).toMatch(answers);
    phases.push({
      phase,
      routes,
      ms: Math.round(ms),
      requests: made.length,
      writes: made.filter((r) => !r.startsWith('GET')).length,
      lookups: t.lookups - lookups,
      queries: queries.count,
      databaseMs: Math.round(queries.ms),
      joins: waits.length,
      ackP50: middle(ack),
      ackMax: Math.round(ack.at(-1) ?? 0),
      doneP50: middle(done),
      doneMax: Math.round(done.at(-1) ?? 0),
      blockedMs: Math.round(loop.max / 1e6),
      slowest: slowest
        ? t.turns
            .filter((turn) => turn.to > slowest.at && turn.from < (slowest.last ?? Infinity))
            .sort((a, b) => a.from - b.from)
            .map((turn) => `${turn.name} ${Math.round(turn.to - turn.from)} ms`)
        : [],
    });
    return result;
  }

  it('starts, checks everything and answers members in time', async () => {
    const games = NAMES.map((name) => ({ name, kind: 'game' as const }));
    t = await WiredApp.create(env, { seed: { version: 1, games } });
    await t.stop();
    await fill();
    await collect();
    const before = await collect();

    for (let i = 0; i < PLAYING; i++) {
      // One in twenty plays something they aren't in the channel of.
      const joined = gamesOf.get(personId(i + 1)) ?? [0];
      const game = i % 20 === 0 ? (i * 7) % GAMES : joined[i % joined.length]!;
      t.play(personId(i + 1), NAMES[game]!);
    }
    timeAnswers();
    t.latencyMs = LATENCY_MS;

    await measure('start-up', () => t.start());
    await measure('nothing else going on', () => new Promise((r) => setTimeout(r, 3_000)));
    await measure('people playing are counted', () => t.advance(2 * MINUTE));
    await measure('directory', () => t.advance(5 * MINUTE));
    await measure('pass with nothing to do', () => t.app.games.reconcile(GUILD, 'ready'));
    await measure('daily pass', () => t.app.games.reconcile(GUILD, 'daily'));
    const running = await collect();

    const me = { userId: personId(17) };
    let form!: Screen;
    await measure('picker opens', async () => {
      const directory = await t.command('games', {}, me);
      form = await t.press(ids.dir.choose(), directory.message, me);
    });
    expect(form.form().title).toBe('Choose your games');
    // Ten games of the first menu, and nothing given up.
    const [first] = (form.form().components as { component?: Menu }[]).flatMap(
      (c) => c.component ?? [],
    );
    const mine = first!.options.filter((o) => o.default).map((o) => o.value);
    const wanted = first!.options.filter((o) => !o.default).slice(0, 10);
    await measure('picker saves 10 games', () =>
      t.submit(form, { [first!.custom_id]: [...mine, ...wanted.map((o) => o.value)] }, me),
    );

    const setup = await measure('/setup', () => t.command('setup'));
    expect(setup.text()).toContain('Add a game');
    const managed = await measure('/managegame', () =>
      t.command('managegame', { game: NAMES[3]! }),
    );
    expect(managed.text()).toContain(NAMES[3]);

    await bulk();

    // What this test made up is what the bot would have made, or it would repair it.
    const joinOne = 'PUT /channels/:id/permissions/:id';
    // Nobody noted where the introductions are, so it looks for each of them, once.
    const look = 'GET /channels/:id/messages';
    const looked = t.requests.filter((r) => /^GET \/channels\/\d+\/messages/.test(r));
    expect(looked).toHaveLength(new Set(looked).size);
    // The games, and the channel to pick games in.
    expect(looked.length).toBeLessThanOrEqual(GAMES + 1);
    for (const { routes, joins } of [phases[0]!, phases[4]!]) {
      const {
        [joinOne]: added = 0,
        [look]: _looked,
        'PUT /applications/:id/commands': _commands,
        ...repairs
      } = routes;
      expect(repairs).toEqual({});
      expect(added).toBeLessThanOrEqual(joins);
    }

    const memory = {
      bot: running.heapUsed - before.heapUsed,
      processRss: running.rss,
      databaseRows: await rows(),
    };
    console.log(memory); // eslint-disable-line no-console -- see below
    judge();
    await t.stop();
    expect(t.complaints).toEqual([]);
  }, 1_800_000);

  it('answers members while it makes the first channels', async () => {
    const games = NAMES.map((name) => ({ name, kind: 'game' as const }));
    t = await WiredApp.create(env, {
      seed: { version: 1, games },
      prepare: () => gamesOf.clear(),
    });
    for (let i = 1; i <= PEOPLE; i++) t.person(i);
    // Forty people in each of 15 games.
    for (let i = 0; i < 600; i++) t.play(personId(i + 1), NAMES[i % 15]!);
    await t.advance(2 * MINUTE);
    const start = await t.command('setup');
    const preview = await t.press(ids.setup.preview(), start.message);
    timeAnswers();
    t.latencyMs = LATENCY_MS;
    joinable = NAMES.slice(0, 15);
    // Not before a channel is there.
    answers =
      /You are (already )?in|no games to join yet|No game here has that name|has no channel here yet/;
    await measure('switch-on', async () => {
      await t.press(ids.setup.switchOn(), preview.message);
      await t.advance(5 * MINUTE);
    });
    const { rows: made } = await env.handle.pool.query<{ state: string; n: number }>(
      'SELECT state, count(*)::int AS n FROM guild_games GROUP BY state',
    );
    expect(made).toEqual([{ state: 'active', n: 15 }]);
    judge();
    await t.stop();
    expect(t.complaints).toEqual([]);
  }, 900_000);

  function timeAnswers(): void {
    t.onAnswer = (token) => {
      const wait = asked.get(token);
      if (!wait) return;
      wait.first ??= performance.now();
      wait.last = performance.now();
    };
  }

  /** Everything that changes hundreds of people at once. */
  async function bulk(): Promise<void> {
    const reset = NAMES.slice(20, 40);
    await measure('repairs of 20 channels', async () => {
      for (const name of reset) t.resetsPermissions(channelSlug(name, 0));
      await t.app.games.reconcile(GUILD, 'ready');
      await t.advance(MINUTE);
    });
    for (const name of reset) {
      expect(t.viewers(channelSlug(name, 0)).length).toBeGreaterThan(50);
    }

    const roles = t.guild.roleInfo.size;
    await setFlags({ [RUNTIME_FLAGS.ROLE_PROMOTE_AT]: 85, [RUNTIME_FLAGS.ROLE_DEMOTE_BELOW]: 70 });
    await measure('promotion', pass);
    const promoted = t.guild.roleInfo.size;
    expect(promoted).toBeGreaterThan(roles);

    await setFlags({
      [RUNTIME_FLAGS.ROLE_PROMOTE_AT]: 200,
      // Close to the other one, or a game of 88 people keeps its role to avoid flapping.
      [RUNTIME_FLAGS.ROLE_DEMOTE_BELOW]: 199,
    });
    await measure('demotion', pass);
    expect(t.guild.roleInfo.size).toBeLessThan(promoted);

    // Games with a role, which nobody uses `/join` for here.
    const [from, large] = NAMES.slice(13, 15) as [string, string];
    const panel = await t.command('managegame', { game: large });
    const viewers = t.viewers(channelSlug(large, 0)).length;
    const archived = await measure('archive', async () => {
      const done = await t.press(button(panel, 'archive'), panel.message);
      await t.advance(5 * MINUTE);
      return done;
    });
    expect((await t.command('managegame', { game: large })).all()).toContain('gc:mg:restore');
    await measure('restore', async () => {
      await t.press(button(archived, 'undo'), archived.message);
      await t.advance(5 * MINUTE);
    });
    expect((await t.command('managegame', { game: large })).all()).toContain('gc:mg:archive');
    expect(t.viewers(channelSlug(large, 0))).toHaveLength(viewers);

    const other = await t.command('managegame', { game: from });
    const form = await t.press(button(other, 'merge'), other.message);
    const menus = (form.form().components as { component?: Menu }[]).flatMap(
      (c) => c.component ?? [],
    );
    // Only the hundred most active games are offered.
    const others = NAMES.slice(0, 13);
    const menu = menus.find((m) => m.options.some((o) => others.includes(o.label)))!;
    const { value, label: into } = menu.options.find((o) => others.includes(o.label))!;
    const both = new Set([from, into].flatMap((name) => t.viewers(channelSlug(name, 0))));
    await measure('merge', async () => {
      await t.submit(form, { [menu.custom_id]: [value] });
      await t.advance(5 * MINUTE);
    });
    expect(new Set(t.viewers(channelSlug(into, 0)))).toEqual(both);
  }

  async function pass(): Promise<void> {
    await t.app.games.reconcile(GUILD, 'ready');
    await t.advance(5 * MINUTE);
  }

  async function setFlags(values: Partial<Record<RuntimeFlagKey, unknown>>): Promise<void> {
    const flags = new RuntimeFlagsRepository(env.handle.db, DEFAULT_FLEET);
    for (const [key, value] of Object.entries(values)) await flags.set(key, value);
    await t.advance(10_000);
  }

  /** Which phases kept people waiting too long. */
  function judge(): void {
    for (const { phase, joins, doneP50, doneMax } of phases) {
      if (joins === 0) continue;
      expect.soft(doneP50, `${phase}, median`).toBeLessThan(ANSWER_MS.median);
      expect.soft(doneMax, `${phase}, worst`).toBeLessThan(ANSWER_MS.worst);
    }
  }

  /** Who is in which games, by index. */
  const gamesOf = new Map<string, number[]>();

  /** Every channel, role and row, as the bot would have made them. */
  async function fill(): Promise<void> {
    const { guild } = t;
    const { pool, db } = env.handle;
    for (let i = 1; i <= PEOPLE; i++) t.person(i);
    const resources = new GuildResourceRepository(db);
    const { rows: known } = await pool.query<{ id: string; name: string }>(
      'SELECT id, name FROM games',
    );
    const catalogue = new Map(known.map((g) => [g.name, Number(g.id)]));

    const sorted = NAMES.map((name, i) => ({ name, i, key: gameSortKey(name) })).sort((a, b) =>
      compareSortKeys(a.key, b.key),
    );
    const perCategory = 48;
    const categories = Array.from({ length: GAMES / perCategory }, (_, ordinal) => ({
      ordinal,
      name: ordinal === 0 ? 'Games' : `Games ${ordinal + 1}`,
    }));
    const parents: string[] = [];
    for (const { ordinal, name } of categories) {
      const { id } = guild.createChannel({
        kind: 'category',
        name,
        overwrites: [{ id: BOT, type: 1, allow: 1024n, deny: 0n }],
      });
      parents.push(id);
      await resources.put({
        guildId: GUILD,
        kind: 'games_category',
        ordinal,
        discordId: id,
        name,
      });
    }

    const made = [];
    const members = [];
    let next = 0;
    for (const [position, { name, i, key }] of sorted.entries()) {
      const people = Array.from({ length: sizeOf(i) }, () => personId((next++ % PEOPLE) + 1));
      for (const id of people) gamesOf.set(id, [...(gamesOf.get(id) ?? []), i]);
      const role = i < 15 ? guild.createRole(name) : null;
      if (role) for (const id of people) guild.holders(role).add(id);
      const parentId = parents[Math.floor(position / perCategory)]!;
      const channel = guild.createChannel({ kind: 'text', name: channelSlug(name, i), parentId });
      const plan = planOverwrites({
        guildId: GUILD,
        botId: BOT,
        botPermissions: INVITE_PERMISSIONS,
        current: [],
        change: role ? { showRole: role } : { show: people },
      });
      if (!plan.ok) throw new Error(plan.reason);
      guild.write(channel.id, plan.writes);
      made.push({
        n: i + 1,
        name,
        key,
        mode: role ? 'role' : 'direct',
        role,
        channel: channel.id,
        slug: channel.name,
        parent: parentId,
        game: catalogue.get(name),
      });
      for (const user of people) members.push({ n: i + 1, user });
    }
    const today = utcDay(t.now());
    await pool.query(
      `INSERT INTO guild_games (id, guild_id, name, sort_key, state, access_mode, channel_id,
         channel_name, parent_id, role_id, source, last_played_on)
       OVERRIDING SYSTEM VALUE
       SELECT n, $1, name, key, 'active', mode, channel, slug, parent, role, 'auto', $3
         FROM jsonb_to_recordset($2::jsonb) AS g(n bigint, name text, key text, mode text,
           channel text, slug text, parent text, role text)`,
      [GUILD, JSON.stringify(made), today],
    );
    await pool.query(
      `INSERT INTO guild_game_matches (guild_id, game_id, guild_game_id, disposition)
       SELECT $1, game, n, 'match' FROM jsonb_to_recordset($2::jsonb) AS g(n bigint, game bigint)`,
      [GUILD, JSON.stringify(made)],
    );
    await pool.query(
      `INSERT INTO memberships (guild_id, user_id, guild_game_id, state, source)
       SELECT $1, "user", n, 'joined', 'auto'
         FROM jsonb_to_recordset($2::jsonb) AS m(n bigint, "user" text)`,
      [GUILD, JSON.stringify(members)],
    );
    await pool.query('UPDATE guilds SET settings = settings || $1::jsonb WHERE guild_id = $2', [
      JSON.stringify({ enabled: true, switchedOnAt: t.now().toISOString() }),
      GUILD,
    ]);
    await pool.query('ANALYZE');
  }

  async function rows(): Promise<Record<string, number>> {
    const counted: Record<string, number> = {};
    for (const table of ['guild_games', 'memberships', 'play_activity']) {
      const { rows: found } = await env.handle.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table}`,
      );
      counted[table] = found[0]!.n;
    }
    return counted;
  }

  /** Counts every statement the bot sends, and how long each takes to come back. */
  async function countQueries({ handle }: PgTestEnv): Promise<void> {
    const client = await handle.pool.connect();
    const prototype = Object.getPrototypeOf(client) as {
      query: (...args: unknown[]) => unknown;
    };
    client.release();
    const { query } = prototype;
    prototype.query = function (...args: unknown[]): unknown {
      const at = performance.now();
      const end = (): void => {
        queries.count += 1;
        queries.ms += performance.now() - at;
      };
      const done = args.at(-1);
      if (typeof done === 'function') {
        args[args.length - 1] = (...answer: unknown[]): unknown => {
          end();
          return (done as (...a: unknown[]) => unknown)(...answer);
        };
        return query.apply(this, args);
      }
      const answer = query.apply(this, args);
      if (answer instanceof Promise) void answer.then(end, end);
      return answer;
    };
  }
});

interface Menu {
  custom_id: string;
  options: { value: string; label: string; default?: boolean }[];
}

function button(screen: Screen, action: string): string {
  const [id] = new RegExp(`gc:mg:${action}:\\d+`).exec(screen.all()) ?? [];
  if (!id) throw new Error(`no ${action} button in ${screen.all()}`);
  return id;
}

const personId = (n: number): string => `2000000000000${String(n).padStart(5, '0')}`;

/** What is in memory once everything unused is gone. */
async function collect(): Promise<NodeJS.MemoryUsage> {
  v8.setFlagsFromString('--expose_gc');
  const gc = vm.runInNewContext('gc') as () => void;
  for (let i = 0; i < 3; i++) {
    gc();
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return process.memoryUsage();
}

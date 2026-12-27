import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDatabase,
  DEFAULT_FLEET,
  PERMISSIONS,
  RUNTIME_FLAGS,
  RuntimeFlagsRepository,
  type CatalogueSeed,
} from '@game-channels/core';
import { INVITE_PERMISSIONS } from '../discord/permissions.js';
import { startPostgres, type PgTestEnv } from '../test/pgContainer.js';
import { BOT, GUILD, WiredApp } from '../test/wiredApp.js';
import { createReader } from './discord.js';
import { runImport } from './run.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const VIEW = PERMISSIONS.viewChannel;
const WITH_ADMINISTRATOR = INVITE_PERMISSIONS | PERMISSIONS.administrator;
const OTHER_BOT = '200000000000099999';
const SEED: CatalogueSeed = {
  version: 1,
  games: ['Celeste', 'Factorio', 'Rust'].map((name) => ({ name, kind: 'game' })),
};

let env: PgTestEnv;
let folder: string;
let t: WiredApp | undefined;
beforeAll(async () => {
  env = await startPostgres();
});
afterAll(() => env.stop());
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'old-guilds-'));
});
afterEach(async () => {
  if (t?.isUp) await t.stop();
  const complaints = t?.complaints ?? [];
  t = undefined;
  await env.handle.pool.query('DROP TRIGGER IF EXISTS stop_here ON memberships');
  await rm(folder, { recursive: true });
  expect(complaints).toEqual([]);
});

interface OldGame {
  name: string;
  people: string[];
  /** The old bot's category, unless a person put it elsewhere. */
  parentId?: string | null;
  roleName?: string;
  /** How long ago it was made and last used. */
  daysAgo?: number;
}

/** A server as the old bot leaves it, and its file. Nothing lets the bot itself in. */
class OldServer {
  readonly category: string;
  readonly list: string;
  readonly games: Record<
    string,
    { channel_id: string; role_id: string } & Record<string, unknown>
  > = {};
  settings: Record<string, unknown> = {};

  constructor(private readonly app: WiredApp) {
    const { guild } = app;
    guild.botPermissions = WITH_ADMINISTRATOR;
    this.category = guild.createChannel({ kind: 'category', name: '🎮 Games 🎮' }).id;
    this.list = guild.createChannel({
      kind: 'text',
      name: 'games-list…',
      parentId: this.category,
    }).id;
    guild.sendMessage(this.list, { content: 'This server has dedicated channels' });
  }

  add({ name, people, parentId = this.category, roleName, daysAgo = 0 }: OldGame): void {
    const { guild } = this.app;
    this.app['offset'] = -daysAgo * DAY;
    const role = guild.createRole(roleName ?? `Plays: ${name}`, { permissions: VIEW });
    // In the order in which the old bot asks for it.
    const { id } = guild.createChannel({ kind: 'text', name: name.toLowerCase(), parentId });
    guild.putOverwrite(id, { id: GUILD, type: 0, allow: 0n, deny: VIEW });
    guild.putOverwrite(id, { id: role, type: 0, allow: VIEW, deny: 0n });
    guild.sendMessage(id, { content: `This channel for **${name}** was just created` });
    for (const userId of people) {
      guild.grantRole(userId, role);
      guild.writes(id, userId);
    }
    this.app['offset'] = 0;
    this.games[name] = { channel_id: id, role_id: role, games: [name], users_who_left: [] };
  }

  async save(guildId = GUILD): Promise<void> {
    const text = JSON.stringify({
      enabled: true,
      playerthreshold: 4,
      requiredrole: '',
      admin_channel_id: 0,
      wrapper_category: this.category,
      instructions_channel: this.list,
      instructions_message: 1,
      aliases: {},
      blacklist: [],
      subcommunities: this.games,
      ...this.settings,
    });
    await writeFile(join(folder, `${guildId}.json`), text.replace(/"(\d{17,20})"(?!:)/g, '$1'));
  }
}

async function importNow(
  app: WiredApp,
  over: Partial<Parameters<typeof runImport>[0]> = {},
): Promise<{ ok: boolean; report: string }> {
  const said: string[] = [];
  const ok = await runImport({
    db: env.handle.db,
    reader: createReader('fake', app.makeRequest),
    folder,
    apply: false,
    leaveOutUnseen: false,
    overwriteSeed: false,
    seed: SEED,
    now: () => app.now(),
    print: (text) => said.push(text),
    ...over,
  });
  return { ok, report: said.join('\n') };
}

/** Everything that is stored about servers. */
async function stored(): Promise<unknown> {
  const { pool } = env.handle;
  const all: Record<string, unknown> = {};
  for (const table of [
    'guilds',
    'guild_games',
    'guild_game_matches',
    'memberships',
    'guild_resources',
  ]) {
    const { rows } = await pool.query(`SELECT * FROM ${table} ORDER BY 1, 2, 3`);
    all[table] = rows;
  }
  return all;
}

const flags = () => new RuntimeFlagsRepository(env.handle.db, DEFAULT_FLEET);

/** What changed something in Discord. */
const writes = (requests: readonly string[]): string[] =>
  requests.filter((r) => !r.startsWith('GET ') && !r.includes('/applications/'));

describe('importing', () => {
  it('only reads in a dry run, even where the bot never made its tables', async () => {
    t = await WiredApp.create(env, {
      seed: SEED,
      prepare: async (app) => {
        const old = new OldServer(app);
        old.add({ name: 'Rust', people: app.people(3) });
        await old.save();
      },
    });
    await t.stop();
    t.requests.length = 0;
    const before = await stored();
    await env.handle.pool.query('CREATE DATABASE empty');
    const connectionString = env.connectionString.replace(/[^/]+$/, 'empty');
    const empty = createDatabase({ connectionString });
    try {
      const { ok, report } = await importNow(t, { db: empty.db });
      expect(ok).toBe(true);
      expect(report).toContain('Dry run. Nothing was changed.');
      expect(report).toContain('1 game in the file: 1 imported, 0 not');
      expect(report).toContain('The hold is off');
      const { rows } = await empty.pool.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')`,
      );
      expect(rows).toEqual([]);
    } finally {
      await empty.close();
    }
    const again = await importNow(t);
    expect(again.report).toContain('Dry run. Nothing was changed.');
    expect(await stored()).toEqual(before);
    expect(t.requests.filter((r) => !r.startsWith('GET '))).toEqual([]);
  });

  it('puts the bot on hold when asked, and only with a server that it imports', async () => {
    const held = () => flags().getBool(RUNTIME_FLAGS.HOLD);
    await flags().set(RUNTIME_FLAGS.HOLD, false);
    await oldServer((old, app) => old.add({ name: 'Rust', people: app.people(2) }));
    const dry = await importNow(t!, { hold: true });
    expect(dry.report).toContain('The hold is on');
    expect(await held()).toBe(false);
    expect((await importNow(t!, { hold: true, apply: true })).ok).toBe(true);
    expect(await held()).toBe(true);
    await flags().set(RUNTIME_FLAGS.HOLD, false);
    await importNow(t!, { hold: true, apply: true });
    expect(await held()).toBe(false);
  });

  /** A server that the new bot never saw. */
  async function oldServer(setUp: (old: OldServer, app: WiredApp) => void): Promise<OldServer> {
    let old!: OldServer;
    t = await WiredApp.create(env, {
      seed: SEED,
      prepare: async (app) => {
        old = new OldServer(app);
        setUp(old, app);
        await old.save();
      },
    });
    await t.stop();
    await env.handle.pool.query('DELETE FROM guilds');
    t.requests.length = 0;
    return old;
  }

  it('changes nothing the second time, whatever people changed since', async () => {
    await oldServer((old, app) => {
      old.add({ name: 'Rust', people: app.people(3) });
      old.add({ name: 'Celeste', people: app.people(2) });
    });
    expect(await importNow(t!, { apply: true })).toMatchObject({ ok: true });
    const { pool } = env.handle;
    const { rows } = await pool.query(
      `SELECT g.name, m.user_id, m.state, m.source FROM memberships m
       JOIN guild_games g ON g.id = m.guild_game_id ORDER BY 1, 2`,
    );
    const [a, b, c] = t!.people(3);
    const joined = { state: 'joined', source: 'import' };
    expect(rows).toEqual([
      { name: 'Celeste', user_id: a, ...joined },
      { name: 'Celeste', user_id: b, ...joined },
      { name: 'Rust', user_id: a, ...joined },
      { name: 'Rust', user_id: b, ...joined },
      { name: 'Rust', user_id: c, ...joined },
    ]);

    // What the new bot's own features change.
    await pool.query(`UPDATE guilds SET settings = settings || '{"threshold": 9}'`);
    await pool.query(`UPDATE memberships SET state = 'left' WHERE user_id = $1`, [a]);
    await pool.query(`DELETE FROM guild_games WHERE name = 'Celeste'`);
    const changed = await stored();
    const again = await importNow(t!, { apply: true });
    expect(again.ok).toBe(true);
    expect(again.report).toContain('Nothing was changed now.');
    expect(await stored()).toEqual(changed);

    // Also when every game was removed.
    await pool.query('DELETE FROM guild_games');
    await importNow(t!, { apply: true });
    expect((await pool.query('SELECT 1 FROM guild_games')).rows).toEqual([]);
    expect(writes(t!.requests)).toEqual([]);
  });

  it('ends the same when it was stopped halfway', async () => {
    await oldServer((old, app) => {
      old.add({ name: 'Rust', people: app.people(3) });
      old.add({ name: 'Celeste', people: app.people(2, 7) });
    });
    const { pool } = env.handle;
    await pool.query(`CREATE OR REPLACE FUNCTION stop_here() RETURNS trigger AS
      $$ BEGIN RAISE EXCEPTION 'stopped'; END $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER stop_here BEFORE INSERT ON memberships FOR EACH ROW
      WHEN (NEW.user_id = '${t!.person(8)}') EXECUTE FUNCTION stop_here()`);
    const stopped = await importNow(t!, { apply: true });
    expect(stopped.ok).toBe(false);
    expect((await pool.query('SELECT 1 FROM guild_games')).rows).toEqual([]);

    await pool.query('DROP TRIGGER stop_here ON memberships');
    expect((await importNow(t!, { apply: true })).ok).toBe(true);
    const counts = await pool.query('SELECT count(*)::int AS n FROM memberships');
    expect(counts.rows).toEqual([{ n: 5 }]);
  });

  it('goes on with the other servers when one can not be imported', async () => {
    const old = await oldServer((o, app) => o.add({ name: 'Rust', people: app.people(3) }));
    await old.save('100000000000000000');
    await writeFile(join(folder, '100000000000000003.json'), '{"enabled": tr');
    await writeFile(join(folder, 'notes.json'), '{}');
    const { ok, report } = await importNow(t!, { apply: true });
    expect(ok).toBe(false);
    expect(report).toContain('The bot is not in this server any more');
    expect(report).toContain('not valid JSON');
    expect(report).toContain("The file's name is not a server ID.");
    expect(report).toContain('Imported.');
    const { rows } = await env.handle.pool.query('SELECT DISTINCT guild_id FROM guild_games');
    expect(rows).toEqual([{ guild_id: GUILD }]);
    const one = await importNow(t!, { guildId: '100000000000000009' });
    expect(one).toEqual({
      ok: false,
      report: `There is no file for 100000000000000009 in ${folder}.`,
    });
  });

  it('refuses a server with channels that it cannot see, unless they are to be left out', async () => {
    const old = await oldServer((o, app) => {
      o.add({ name: 'Rust', people: app.people(3) });
      o.add({ name: 'Celeste', people: app.people(2) });
      o.add({ name: 'Factorio', people: app.people(2) });
    });
    const { guild } = t!;
    // One lets the bot in, one doesn't, and one really is gone.
    guild.byHand(() => {
      guild.putOverwrite(old.games.Rust!.channel_id, { id: BOT, type: 1, allow: VIEW, deny: 0n });
      guild.channel(old.games.Factorio!.channel_id).humanMessages = 0;
      guild.deleteChannel(old.games.Factorio!.channel_id);
    });
    guild.botPermissions = INVITE_PERMISSIONS;
    for (const apply of [false, true]) {
      const { ok, report } = await importNow(t!, { apply });
      expect(ok).toBe(false);
      expect(report).toContain('To solve first');
      expect(report).toContain('Discord hides these from the bot (1): Celeste');
      expect(report).toContain('Factorio: Its channel is gone.');
      expect((await env.handle.pool.query('SELECT 1 FROM guild_games')).rows).toEqual([]);
    }
    expect((await importNow(t!, { apply: true, leaveOutUnseen: true })).ok).toBe(true);
    const { rows } = await env.handle.pool.query('SELECT name FROM guild_games');
    expect(rows).toEqual([{ name: 'Rust' }]);
  });

  it('does not take an outage for a deleted channel', async () => {
    await oldServer((o, app) => o.add({ name: 'Rust', people: app.people(3) }));
    const reader = createReader('fake', t!.makeRequest);
    const { ok, report } = await importNow(t!, {
      apply: true,
      reader: {
        identify: () => reader.identify(),
        serverName: (id) => reader.serverName(id),
        listRoles: (id) => reader.listRoles(id),
        listMembers: (id, after) => reader.listMembers(id, after),
        listChannels: () => Promise.resolve({ ok: true, value: [] }),
        getChannel: () => Promise.reject(new Error('503')),
      },
    });
    expect(ok).toBe(false);
    expect(report).toContain('Discord gave no clear answer about these');
    expect((await env.handle.pool.query('SELECT 1 FROM guild_games')).rows).toEqual([]);
  });
});

describe('the new bot in an imported server', () => {
  const PEOPLE = { rust: 5, celeste: 80, factorio: 3, own: 4, bare: 2, quiet: 2 };
  let old: OldServer;
  let team: string;
  let who: Record<keyof typeof PEOPLE, string[]>;
  const app = (): WiredApp => t!;

  /** Imported, and started on hold. */
  beforeEach(async () => {
    await env.handle.pool.query('DELETE FROM guilds; DELETE FROM play_activity');
    await flags().set(RUNTIME_FLAGS.HOLD, true);
    t = await WiredApp.create(env, {
      seed: SEED,
      keep: true,
      prepare: async (world) => {
        const { guild } = world;
        who = {
          rust: world.people(PEOPLE.rust, 1),
          celeste: world.people(PEOPLE.celeste, 1),
          factorio: world.people(PEOPLE.factorio, 101),
          own: world.people(PEOPLE.own, 111),
          bare: world.people(PEOPLE.bare, 121),
          quiet: world.people(PEOPLE.quiet, 131),
        };
        old = new OldServer(world);
        team = guild.createChannel({ kind: 'category', name: 'Team' }).id;
        old.add({ name: 'Rust', people: who.rust });
        old.add({ name: 'Celeste', people: who.celeste });
        old.add({ name: 'Factorio', people: who.factorio, parentId: team });
        old.add({ name: 'Own', people: who.own, roleName: 'Crew' });
        old.add({ name: 'Bare', people: who.bare });
        old.add({ name: 'Quiet', people: who.quiet, daysAgo: 100 });
        // Someone deleted a role, and let two people in by hand.
        guild.deleteRole(old.games.Bare!.role_id);
        for (const id of who.bare) {
          guild.putOverwrite(old.games.Bare!.channel_id, { id, type: 1, allow: VIEW, deny: 0n });
        }
        world.bots.add(OTHER_BOT);
        guild.people.add(OTHER_BOT);
        guild.grantRole(OTHER_BOT, old.games.Rust!.role_id);
        guild.requests = 0;
        await old.save();
        const { ok, report } = await importNow(world, { apply: true });
        expect(ok, report).toBe(true);
        expect(report).toContain('6 games in the file: 6 imported, 0 not');
        expect(report).toContain('The hold is on.');
        expect(report).toContain('The order of the others never changes');
        expect(report).toContain('Keep it for now: 6 channels without an entry');
        world.requests.length = 0;
      },
    });
    // A pass on the start, one each day, and time for everything that waits.
    await app().jump(2 * DAY);
    await app().app.games.reconcile(GUILD, 'daily');
    await app().advance(5 * MINUTE);
  }, 120_000);

  const channelOf = (name: string) => app().guild.channel(old.games[name]!.channel_id);
  const seenBy = (name: string): string[] =>
    [...app().guild.people].filter(
      (p) => p !== BOT && p !== OTHER_BOT && app().guild.canView(old.games[name]!.channel_id, p),
    );
  const same = (a: string[], b: string[]): void => expect([...a].sort()).toEqual([...b].sort());
  const everyChannelKeepsItsPeople = (): void => {
    same(seenBy('Rust'), who.rust);
    same(seenBy('Celeste'), who.celeste);
    same(seenBy('Factorio'), who.factorio);
    same(seenBy('Own'), who.own);
    same(seenBy('Bare'), who.bare);
    same(seenBy('Quiet'), who.quiet);
  };
  /** Every message of a game channel, which includes those of the old bot. */
  const messages = () =>
    Object.fromEntries(
      Object.keys(old.games).map((g) => [g, channelOf(g).messages.map((m) => m.id)]),
    );
  const letsBotIn = (name: string): boolean =>
    ((channelOf(name).overwrites.get(BOT)?.allow ?? 0n) & VIEW) !== 0n;
  const modes = async () => {
    const { rows } = await env.handle.pool.query<{ name: string; is: string }>(
      `SELECT name, access_mode || ' ' || state AS is FROM guild_games ORDER BY name`,
    );
    return Object.fromEntries(rows.map((r) => [r.name, r.is]));
  };
  const lift = async (): Promise<void> => {
    await flags().set(RUNTIME_FLAGS.HOLD, false);
    await app().advance(MINUTE);
    await app().app.games.reconcile(GUILD, 'daily');
    await app().jump(2 * DAY);
  };
  /** Who plays a game long enough to count, at once. */
  const plays = async (people: string[], game: string): Promise<void> => {
    for (const each of people) app().play(each, game);
    await app().advance(3 * MINUTE);
  };

  it('changes nothing on hold but the channel to pick games in', () => {
    const others = writes(app().requests).filter((r) => !r.includes(`/channels/${old.list}`));
    expect(others).toEqual([]);
    everyChannelKeepsItsPeople();
    expect(app().names()).toHaveLength(7);
  });

  it.each([
    ['with', WITH_ADMINISTRATOR],
    ['without', INVITE_PERMISSIONS],
  ])('lets people join and leave on hold, %s Administrator', async (_, permissions) => {
    app().setBotPermissions(permissions);
    await app().advance(MINUTE);
    app().requests.length = 0;
    const late = app().person(200);
    await plays([late], 'Rust');
    same(seenBy('Rust'), [...who.rust, late]);
    // By taking the role away, as an admin would.
    const gone = who.rust[0]!;
    const holders = app().guild.holders(old.games.Rust!.role_id);
    app().setRoles(
      gone,
      [...app().guild.roles].filter(([, h]) => h !== holders && h.has(gone)).map(([id]) => id),
    );
    await app().advance(MINUTE);
    const { rows } = await env.handle.pool.query(
      `SELECT m.state FROM memberships m JOIN guild_games g ON g.id = m.guild_game_id
       WHERE g.name = 'Rust' AND user_id = $1`,
      [gone],
    );
    expect(rows).toEqual([{ state: 'left' }]);
    const roles = `/guilds/${GUILD}/members/`;
    const others = writes(app().requests).filter(
      (r) => !r.includes(roles) && !r.includes(`/channels/${old.list}`),
    );
    expect(others).toEqual([]);
    expect(seenBy('Rust')).not.toContain(gone);
  });

  it('puts channels for new games last, and never changes the order of the others', async () => {
    const places = () =>
      [...app().guild.channels.values()].map(({ id, parentId, position }) => ({
        id,
        parentId,
        position,
      }));
    const inOrder = () =>
      app()
        .guild.childrenOf(old.category)
        .filter((c) => c.id !== old.list)
        .sort((a, b) => a.position - b.position)
        .map((c) => c.name);
    // As people may have arranged them.
    expect(inOrder()).toEqual(['rust', 'celeste', 'own', 'bare', 'quiet']);
    const before = places();
    app().requests.length = 0;
    await plays(app().people(4, 210), 'Another New');
    await app().advance(5 * MINUTE);
    await app().app.games.reconcile(GUILD, 'daily');
    await app().advance(5 * MINUTE);
    const made = app().channel('another-new');
    expect(made.parentId).toBe(old.category);
    expect(app().messages('another-new')).toHaveLength(1);
    expect(places().filter((c) => c.id !== made.id)).toEqual(before);
    expect(app().requests).not.toContain(`PATCH /guilds/${GUILD}/channels`);

    await lift();
    await plays(app().people(4, 220), 'Something New');
    await app().advance(5 * MINUTE);
    const names = ['rust', 'celeste', 'own', 'bare', 'quiet', 'another-new', 'something-new'];
    expect(inOrder()).toEqual(names);
    expect(app().requests).not.toContain(`PATCH /guilds/${GUILD}/channels`);
    expect(channelOf('Factorio').parentId).toBe(team);
  });

  it('does not count itself as a player when it gets or loses a role', async () => {
    const role = old.games.Rust!.role_id;
    for (const hold of [true, false]) {
      await flags().set(RUNTIME_FLAGS.HOLD, hold);
      app().guild.byHand(() => app().guild.grantRole(BOT, role));
      await app().advance(MINUTE);
      await app().app.games.reconcile(GUILD, 'daily');
      await app().advance(MINUTE);
      if (app().guild.roles.has(role)) {
        app().guild.byHand(() => app().guild.revokeRole(BOT, role));
        await app().advance(MINUTE);
      }
      const { rows } = await env.handle.pool.query(
        'SELECT 1 FROM memberships WHERE user_id = ANY($1)',
        [[BOT, OTHER_BOT]],
      );
      expect(rows).toEqual([]);
    }
  });

  it('takes everything over once the hold is lifted, and then needs no Administrator', async () => {
    const before = messages();
    app().requests.length = 0;
    await lift();

    expect(await modes()).toEqual({
      Bare: 'direct active',
      Celeste: 'role active',
      Factorio: 'direct active',
      Own: 'role active',
      // Nobody wrote in it for long, but the bot can't know yet whether anyone plays it.
      Quiet: 'direct active',
      Rust: 'direct active',
    });
    everyChannelKeepsItsPeople();
    // Nobody wrote anything in a channel that was there, and nothing was deleted.
    expect(messages()).toEqual(before);
    expect(app().requests.filter((r) => /^DELETE \/channels\/\d+(\/messages.*)?$/.test(r))).toEqual(
      [],
    );
    expect(channelOf('Factorio').parentId).toBe(team);
    expect(channelOf('Rust').parentId).toBe(old.category);
    // The roles the old bot made for small games are gone. The others stay.
    const { roles } = app().guild;
    expect(['Rust', 'Factorio', 'Quiet'].map((g) => roles.has(old.games[g]!.role_id))).toEqual([
      false,
      false,
      false,
    ]);
    expect(['Celeste', 'Own'].map((g) => roles.has(old.games[g]!.role_id))).toEqual([true, true]);
    for (const name of Object.keys(old.games)) expect(letsBotIn(name), name).toBe(true);

    const { report } = await importNow(app());
    expect(report).toContain('Imported on');
    expect(report).toContain('every channel has an entry that lets the bot in');
    expect(report).toContain('Administrator can be taken away.');

    app().setBotPermissions(INVITE_PERMISSIONS);
    await app().advance(MINUTE);
    await app().app.games.reconcile(GUILD, 'daily');
    await app().jump(DAY);
    everyChannelKeepsItsPeople();

    // Joining a game with a role and one without, and leaving.
    const late = app().person(300);
    await plays([late], 'Rust');
    await plays([late], 'Celeste');
    same(seenBy('Rust'), [...who.rust, late]);
    same(seenBy('Celeste'), [...who.celeste, late]);
    const { rows } = await env.handle.pool.query<{ id: string }>(
      `SELECT id FROM guild_games WHERE name = 'Rust'`,
    );
    await app().app.games.leave({ guildId: GUILD, userId: late }, Number(rows[0]!.id));
    await app().settle();
    same(seenBy('Rust'), who.rust);
    // A new channel gets its message.
    await plays(app().people(4, 310), 'Something New');
    await app().advance(5 * MINUTE);
    expect(app().messages('something-new')).toHaveLength(1);
    // Quiet channels get the full time, counted from the import, 5 days ago by now.
    await app().jump(50 * DAY);
    await app().app.games.reconcile(GUILD, 'daily');
    await app().advance(5 * MINUTE);
    expect(await modes()).toMatchObject({ Quiet: 'direct active', Factorio: 'direct active' });
    await app().jump(10 * DAY);
    await app().app.games.reconcile(GUILD, 'daily');
    await app().advance(5 * MINUTE);
    expect(await modes()).toMatchObject({ Quiet: 'direct archived', Factorio: 'direct archived' });
    same(seenBy('Factorio'), who.factorio);
    // One that was archived comes back.
    await plays(app().people(4, 320), 'Quiet');
    await app().advance(5 * MINUTE);
    expect((await modes()).Quiet).toBe('direct active');
  }, 120_000);
});

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_FLEET,
  RUNTIME_FLAGS,
  RuntimeFlagsRepository,
  SETTINGS_INVALIDATE_CHANNEL,
  type RuntimeFlagKey,
} from '@game-channels/core';
import { startPostgres, type PgTestEnv } from './test/pgContainer.js';
import { BOT, GUILD, WiredApp } from './test/wiredApp.js';
import { ids } from './ui/ids.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let env: PgTestEnv;
let t: WiredApp;
beforeAll(async () => {
  env = await startPostgres();
});
afterAll(() => env.stop());
beforeEach(async () => {
  t = await WiredApp.create(env);
});
afterEach(async () => {
  await t.stop();
  expect(t.complaints).toEqual([]);
});

/** Switches on without channels, with cards going to a channel only admins see. */
async function switchOn(patch: Record<string, unknown> = {}) {
  const updates = t.guild.byHand(() =>
    t.guild.createChannel({
      kind: 'text',
      name: 'updates',
      overwrites: [
        { id: BOT, type: 1, allow: 1024n | 2048n, deny: 0n },
        { id: GUILD, type: 0, allow: 0n, deny: 1024n },
      ],
    }),
  );
  await t.restart();
  const start = await t.command('setup');
  const preview = await t.press(ids.setup.preview(), start.message);
  await t.press(ids.setup.switchOn(), preview.message);
  const { pool } = env.handle;
  await pool.query('UPDATE guilds SET settings = settings || $1::jsonb WHERE guild_id = $2', [
    JSON.stringify({ updatesChannelId: updates.id, ...patch }),
    GUILD,
  ]);
  await pool.query('SELECT pg_notify($1, $2)', [SETTINGS_INVALIDATE_CHANNEL, GUILD]);
  await t.advance(2 * MINUTE);
  return start.message;
}
async function plays(name: string, from = 1): Promise<string[]> {
  const people = t.people(4, from);
  for (const each of people) t.play(each, name);
  await t.advance(2 * MINUTE);
  await t.advance(MINUTE);
  return people;
}
const button = (json: string, start: string): string => {
  const [id] = new RegExp(`${start}:\\d+`).exec(json) ?? [];
  if (!id) throw new Error(`no ${start} button in ${json}`);
  return id;
};
const cards = (): string => JSON.stringify(t.messages('updates'));
const open = (game: string) => t.command('managegame', { game });
async function setFlags(values: Partial<Record<RuntimeFlagKey, unknown>>): Promise<void> {
  const flags = new RuntimeFlagsRepository(env.handle.db, DEFAULT_FLEET);
  for (const [key, value] of Object.entries(values)) await flags.set(key, value);
  // The bot reads them again after a few seconds.
  await t.advance(MINUTE);
}
/** One server's daily pass, at whatever time it is. */
async function daily(): Promise<void> {
  await t.app.games.reconcile(GUILD, 'daily');
  await t.advance(5 * MINUTE);
}
/** What the bot has saved about someone in the only game there is. */
async function stateOf(userId: string): Promise<string | undefined> {
  const { rows } = await env.handle.pool.query<{ state: string }>(
    'SELECT state FROM memberships WHERE user_id = $1',
    [userId],
  );
  return rows[0]?.state;
}
const rolesByName = (name: string): string[] =>
  [...t.guild.roleInfo].filter(([, role]) => role.name === name).map(([id]) => id);

describe('managing games in the wired app', () => {
  it('archives a game with /managegame, brings it back, and offers both in /setup', async () => {
    await switchOn();
    const people = await plays('Factorio');
    const home = await t.command('setup');
    expect(home.all()).toContain(ids.setup.manage());
    expect(home.all()).toContain(ids.setup.purge());

    const panel = await t.command('managegame', { game: 'factorio' });
    expect(panel.text()).toContain('Factorio');
    const done = await t.press(button(panel.all(), 'gc:mg:archive'), panel.message);
    await t.advance(5 * MINUTE);
    expect(t.viewers('factorio')).toEqual(people);
    const archived = await t.command('managegame', { game: 'factorio' });
    expect(archived.all()).toContain('gc:mg:restore');

    await t.press(button(done.text(), 'gc:mg:undo'), done.message);
    await t.advance(5 * MINUTE);
    const back = await t.command('managegame', { game: 'factorio' });
    expect(back.all()).toContain('gc:mg:archive');
    expect(t.viewers('factorio')).toEqual(people);
  });

  it('asks first where that was chosen, and makes the channel once someone agrees', async () => {
    const message = await switchOn({ createMode: 'ask' });
    const people = await plays('Rust');
    expect(t.names()).not.toContain('rust');
    const stranger = { userId: t.person(60) };
    const create = button(cards(), 'gc:sug:create');
    expect((await t.press(create, message, stranger)).text()).toContain('permission');
    const agreed = await t.press(create, message);
    expect(agreed.text()).toContain('gc:sug:undo');
    await t.advance(5 * MINUTE);
    expect(t.viewers('rust')).toEqual(people);
  });

  it('removes a channel nobody wrote in after 60 days, and makes it again when asked', async () => {
    const message = await switchOn();
    const people = await plays('Factorio');
    for (const each of people) t.play(each, null);
    await t.jump(61 * DAY);
    await t.app.games.reconcile(GUILD, 'daily');
    await t.advance(5 * MINUTE);
    expect(t.names()).not.toContain('factorio');
    expect(cards()).toContain('went quiet');
    const report = await t.press(button(cards(), 'gc:quiet:undo'), message);
    expect(report.text()).toContain('Brought back (1)');
    await t.advance(5 * MINUTE);
    expect(t.names()).toContain('factorio');
  });

  it('merges a game into another one, and takes that back', async () => {
    await switchOn();
    const factorio = await plays('Factorio');
    const rust = await plays('Rust', 20);
    const panel = await open('rust');
    const form = await t.press(button(panel.all(), 'gc:mg:merge'), panel.message);
    const [into] = /"value":"(\d+)","label":"Factorio"|"label":"Factorio","value":"(\d+)"/
      .exec(JSON.stringify(form.form()))!
      .slice(1)
      .filter(Boolean);
    const merged = await t.submit(form, { into0: [into!] });
    expect(merged.text()).toContain('gc:mg:undo');
    await t.advance(5 * MINUTE);
    expect(t.viewers('factorio')).toEqual([...factorio, ...rust].sort());
    expect((await open('rust')).all()).toContain('gc:mg:restore');
    // Who plays Rust from now on goes to Factorio.
    const [late, later] = t.people(2, 40);
    t.play(late!, 'Rust');
    await t.advance(2 * MINUTE);
    expect(t.viewers('factorio')).toContain(late);

    await t.press(button(merged.text(), 'gc:mg:undo'), panel.message);
    await t.advance(5 * MINUTE);
    expect((await open('rust')).all()).toContain('gc:mg:archive');
    expect(t.viewers('rust')).toEqual(expect.arrayContaining(rust));
    for (const each of rust) expect(t.viewers('factorio')).not.toContain(each);
    t.play(later!, 'Rust');
    await t.advance(2 * MINUTE);
    expect(t.viewers('rust')).toContain(later);
    expect(t.viewers('factorio')).not.toContain(later);
  });

  it('deletes the old channel of a merge only when that was chosen', async () => {
    await switchOn();
    const factorio = await plays('Factorio');
    const rust = await plays('Rust', 20);
    const { id } = t.channel('rust');
    t.guild.writes(id, rust[0]!);
    t.guild.doomed.add(id);
    const panel = await open('rust');
    const form = await t.press(button(panel.all(), 'gc:mg:merge'), panel.message);
    const [, value] = /"value":"(\d+)"/.exec(JSON.stringify(form.form()))!;
    const merged = await t.submit(form, { into0: [value!], old: 'delete' });
    expect(merged.text()).not.toContain('gc:mg:undo');
    await t.advance(5 * MINUTE);
    expect(t.names()).not.toContain('rust');
    expect(t.viewers('factorio')).toEqual([...factorio, ...rust].sort());
  });

  it('edits the name, what is recognised, and the channel', async () => {
    await switchOn();
    const people = await plays('Factorio');
    const panel = await open('factorio');
    const edit = button(panel.all(), 'gc:mg:edit');
    const renamed = await t.submit(await t.press(edit, panel.message), {
      name: 'Belt Game',
      names: 'Factorio\nFactorio Demo',
    });
    expect(renamed.text()).toContain('Belt Game');
    await t.advance(5 * MINUTE);
    expect(t.names()).toContain('belt-game');
    const demo = t.person(30);
    t.play(demo, 'Factorio Demo');
    await t.advance(3 * MINUTE);
    expect(t.viewers('belt-game')).toContain(demo);

    const lounge = t.guild.byHand(() => t.guild.createChannel({ kind: 'text', name: 'lounge' }));
    await t.restart();
    const again = await t.press(edit, panel.message);
    // The form starts with what is saved.
    expect(JSON.stringify(again.form())).toContain('Factorio Demo');
    await t.submit(again, { channel: [lounge.id] });
    await t.advance(5 * MINUTE);
    expect(t.viewers('lounge')).toEqual([...people, demo].sort());
    // The old one is the server's now.
    expect(t.names()).toContain('belt-game');
  });

  it('deletes a game only after the box is ticked', async () => {
    await switchOn();
    const people = await plays('Factorio');
    const { id } = t.channel('factorio');
    t.guild.writes(id, people[0]!);
    const panel = await open('factorio');
    const form = await t.press(button(panel.all(), 'gc:mg:delete'), panel.message);
    expect((await t.submit(form)).text()).toContain('Tick the box');
    await t.advance(5 * MINUTE);
    expect(t.names()).toContain('factorio');

    t.guild.doomed.add(id);
    await t.submit(form, { sure: ['yes'] });
    await t.advance(5 * MINUTE);
    expect(t.names()).not.toContain('factorio');
    // Still being played does not make another.
    await plays('Factorio', 20);
    await daily();
    expect(t.names()).not.toContain('factorio');
    expect((await open('factorio')).text()).not.toContain('gc:mg:');
  });

  it('leaves an ignored game alone, until that is undone', async () => {
    await switchOn();
    const people = await plays('Factorio');
    const panel = await open('factorio');
    const ignored = await t.press(button(panel.all(), 'gc:mg:ignore'), panel.message);
    const late = t.person(30);
    t.play(late, 'Factorio');
    await t.advance(3 * MINUTE);
    await daily();
    expect(t.viewers('factorio')).toEqual(people);
    await t.press(button(ignored.text(), 'gc:mg:undo'), panel.message);
    await daily();
    expect(t.viewers('factorio')).toEqual([...people, late].sort());
  });

  it('announces old archives, keeps the one someone picks, and deletes the other', async () => {
    const message = await switchOn();
    const games = [
      ['Factorio', await plays('Factorio')],
      ['Rust', await plays('Rust', 20)],
    ] as const;
    for (const [name, people] of games) {
      const { id } = t.channel(name.toLowerCase());
      t.guild.writes(id, people[0]!);
      const panel = await open(name);
      await t.press(button(panel.all(), 'gc:mg:archive'), panel.message);
      await t.advance(5 * MINUTE);
      for (const each of people) t.play(each, null);
    }
    const form = await t.press(ids.setup.purge(), message);
    expect((await t.submit(form, { purge: ['365'] })).text()).toContain('after 1 year');

    await t.jump(334 * DAY);
    await daily();
    expect(cards()).not.toContain('gc:purge:keep');
    await t.jump(2 * DAY);
    await daily();
    const keep = button(cards(), 'gc:purge:keep');
    const [kept] = /"value":"(\d+)"[^}]*Factorio|"label":"Factorio"[^}]*"value":"(\d+)"/
      .exec(cards())!
      .slice(1)
      .filter(Boolean);
    const stranger = await t.press(keep, message, { values: [kept!], userId: t.person(60) });
    expect(stranger.text()).toContain('permission');
    const notice = await t.press(keep, message, { values: [kept!] });
    expect(notice.text()).toContain('Keeping (1)');

    await t.jump(28 * DAY);
    await daily();
    expect(t.names()).toEqual(expect.arrayContaining(['factorio', 'rust']));
    t.guild.doomed.add(t.channel('rust').id);
    await t.jump(3 * DAY);
    await daily();
    expect(t.names()).toContain('factorio');
    expect(t.names()).not.toContain('rust');
  });

  it('gives a game a role at the limit, renames it, and takes it away again', async () => {
    await switchOn();
    await setFlags({ [RUNTIME_FLAGS.ROLE_PROMOTE_AT]: 6, [RUNTIME_FLAGS.ROLE_DEMOTE_BELOW]: 4 });
    const people = await plays('Factorio');
    expect(rolesByName('Factorio')).toEqual([]);
    const more = t.people(3, 10);
    for (const each of more) t.play(each, 'Factorio');
    await t.advance(3 * MINUTE);
    await daily();
    const [role] = rolesByName('Factorio');
    const all = [...people, ...more].sort();
    expect([...t.guild.holders(role!)].sort()).toEqual(all);
    expect(t.viewers('factorio')).toEqual(all);
    expect(t.channel('factorio').overwrites.has(people[0]!)).toBe(false);
    // Someone who joins and leaves goes through the role.
    const late = t.person(20);
    await t.command('join', { game: 'factorio' }, { userId: late });
    expect(t.guild.holders(role!).has(late)).toBe(true);
    t.memberLeaves(late);
    await t.advance(MINUTE);

    const panel = await open('factorio');
    const form = await t.press(button(panel.all(), 'gc:mg:edit'), panel.message);
    await t.submit(form, { name: 'Belt Game' });
    await t.advance(5 * MINUTE);
    expect(rolesByName('Belt Game')).toEqual([role]);

    for (const each of [...more, people[0]!]) {
      t.play(each, null);
      t.memberLeaves(each);
    }
    await t.advance(3 * MINUTE);
    await daily();
    expect(rolesByName('Belt Game')).toEqual([]);
    expect(t.viewers('belt-game')).toEqual(people.slice(1));
  });

  it('opens a game as a thread without room for a channel, and gives it one later', async () => {
    await switchOn();
    await setFlags({ [RUNTIME_FLAGS.THREADS_FROM]: 2, [RUNTIME_FLAGS.CHANNELS_BELOW]: 1 });
    const people = await plays('Factorio');
    expect(t.names()).toEqual(['pick-your-games', 'updates']);
    const [thread] = [...t.guild.threads.values()];
    const inIt = (): string[] => [...thread!.members].filter((m) => people.includes(m)).sort();
    expect(thread).toMatchObject({ name: 'Factorio', isPrivate: true });
    expect(inIt()).toEqual(people);
    const [guest, leaver] = t.people(2, 10);
    await t.command('join', { game: 'factorio' }, { userId: guest! });
    await t.command('join', { game: 'factorio' }, { userId: leaver! });
    expect(thread!.members.has(guest!)).toBe(true);
    const asked = await t.command('leave', { game: 'factorio' }, { userId: leaver! });
    await t.press(button(asked.all(), 'gc:leave:yes'), asked.message, { userId: leaver! });
    expect(thread!.members.has(leaver!)).toBe(false);
    t.guild.writes(thread!.id, people[0]!);

    // Below the limit again.
    await setFlags({ [RUNTIME_FLAGS.THREADS_FROM]: 480, [RUNTIME_FLAGS.CHANNELS_BELOW]: 475 });
    await daily();
    expect(t.viewers('factorio')).toEqual([...people, guest].sort());
    // What was written there stays, with a link to the new channel.
    expect(t.guild.threads.has(thread!.id)).toBe(true);
    expect(JSON.stringify(thread!.messages[0]!.body)).toContain(t.channel('factorio').id);
    const late = t.person(30);
    await t.command('join', { game: 'factorio' }, { userId: late });
    expect(t.viewers('factorio')).toContain(late);
    expect(thread!.members.has(late)).toBe(false);
  });

  it('takes a role given or taken by hand as joining and leaving', async () => {
    await switchOn();
    await setFlags({ [RUNTIME_FLAGS.ROLE_PROMOTE_AT]: 4, [RUNTIME_FLAGS.ROLE_DEMOTE_BELOW]: 2 });
    const people = await plays('Factorio');
    await daily();
    const [role] = rolesByName('Factorio');
    const friend = t.person(30);
    t.guild.byHand(() => t.guild.grantRole(friend, role!));
    await t.advance(MINUTE);
    expect(await stateOf(friend)).toBe('joined');

    t.guild.byHand(() => t.guild.revokeRole(people[0]!, role!));
    await t.advance(MINUTE);
    expect(await stateOf(people[0]!)).toBe('left');
    // Still playing doesn't bring back someone who was taken out.
    await daily();
    expect(t.viewers('factorio')).toEqual([...people.slice(1), friend].sort());
  });

  it('takes someone added to a thread or removed by hand as joining and leaving', async () => {
    await switchOn();
    await setFlags({ [RUNTIME_FLAGS.THREADS_FROM]: 2, [RUNTIME_FLAGS.CHANNELS_BELOW]: 1 });
    const people = await plays('Factorio');
    const [thread] = [...t.guild.threads.values()];
    const friend = t.person(30);
    t.guild.byHand(() => t.guild.addToThread(thread!.id, friend));
    await t.advance(MINUTE);
    expect(await stateOf(friend)).toBe('joined');

    t.guild.byHand(() => t.guild.removeFromThread(thread!.id, people[0]!));
    await t.advance(MINUTE);
    expect(await stateOf(people[0]!)).toBe('left');
    await daily();
    expect(thread!.members.has(people[0]!)).toBe(false);
    expect(thread!.members.has(friend)).toBe(true);
  });

  it('lets members ask for a channel, and only admins make one', async () => {
    const message = await switchOn();
    const [a, b] = t.people(2, 40) as [string, string];
    // A grant for the command only means that they may ask.
    t.commandPermissions = [
      { id: t.commandId('addgame'), permissions: [{ id: a, type: 2, permission: true }] },
    ];
    const asA = { userId: a };
    const updates = t.channel('updates').id;
    const pick = await t.command('addgame', { game: 'Factorio', channel: updates }, asA);
    expect(pick.text()).toContain('Only admins can choose an existing channel');
    expect((await env.handle.pool.query('SELECT 1 FROM game_requests')).rowCount).toBe(0);

    const asks = await Promise.all([
      t.command('addgame', { game: 'Factorio' }, asA),
      t.command('addgame', { game: 'factorio' }, { userId: b }),
    ]);
    const said = asks.map((s) => s.text()).join();
    expect(said).toContain('The admins were asked');
    expect(said).toContain('has already been asked for');
    const create = button(cards(), 'gc:sug:create');
    for (const id of [
      create,
      ...['later', 'never', 'merge'].map((x) => create.replace('create', x)),
    ]) {
      expect((await t.press(id, message, asA)).text()).toContain('permission');
    }
    expect((await t.press(ids.setup.adopt(updates, 1), message, asA)).text()).toContain(
      'permission',
    );
    const form = await t.press(ids.setup.add(), message);
    const forged = await t.submit(form, { name: 'Factorio' }, asA);
    expect(forged.text()).toContain('permission');
    await t.advance(5 * MINUTE);
    expect(t.names()).not.toContain('factorio');

    await t.press(create, message);
    await t.advance(5 * MINUTE);
    expect(t.viewers('factorio')).toEqual([a, b].sort());
    expect(cards()).toContain('2 people who asked were added');
  });

  it('refuses a fourth request in a day, also after a restart', async () => {
    await switchOn();
    const from = { userId: t.person(40) };
    for (const game of ['Factorio', 'Rust', 'Zorblax']) {
      expect((await t.command('addgame', { game }, from)).text()).toContain(
        'The admins were asked',
      );
    }
    await t.restart();
    const fourth = await t.command('addgame', { game: 'Quuxgame' }, from);
    expect(fourth.text()).toContain('3 requests in the last 24 hours');
    const { rowCount } = await env.handle.pool.query("SELECT 1 FROM games WHERE name = 'Quuxgame'");
    expect(rowCount).toBe(0);
  });

  it('gives an admin a channel for a game that nobody plays', async () => {
    await switchOn();
    const made = await t.command('addgame', { game: 'Celeste' });
    await t.advance(5 * MINUTE);
    expect(t.names()).toContain('celeste');
    expect(made.all()).toContain('You are not in it');
    expect(made.all()).toContain('gc:dir:join');
  });
});

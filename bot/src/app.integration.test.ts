import { SETTINGS_INVALIDATE_CHANNEL } from '@game-channels/core';
import { MessageFlags } from 'discord.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startPostgres, type PgTestEnv } from './test/pgContainer.js';
import { GUILD, WiredApp } from './test/wiredApp.js';
import { ids } from './ui/ids.js';

const MINUTE = 60_000;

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

/** As the website does it: another process writes, and the bot hears of it. */
async function settings(patch: Record<string, unknown>): Promise<void> {
  await env.handle.pool.query(
    'UPDATE guilds SET settings = settings || $1::jsonb WHERE guild_id = $2',
    [JSON.stringify(patch), GUILD],
  );
  await env.handle.pool.query('SELECT pg_notify($1, $2)', [SETTINGS_INVALIDATE_CHANNEL, GUILD]);
  await t.settle();
}
async function gameId(name: string): Promise<number> {
  const { rows } = await env.handle.pool.query<{ id: number }>(
    'SELECT id FROM guild_games WHERE guild_id = $1 AND name = $2',
    [GUILD, name],
  );
  return rows[0]!.id;
}

/** Four people play Factorio, and an admin goes through `/setup`. */
async function switchOn(): Promise<string[]> {
  const players = t.people(4);
  for (const each of players) t.play(each, 'Factorio');
  await t.advance(2 * MINUTE);
  const start = await t.command('setup');
  const preview = await t.press(ids.setup.preview(), start.message);
  expect(preview.text()).toContain('Factorio');
  const done = await t.press(ids.setup.switchOn(), preview.message);
  await t.advance(MINUTE);
  expect(done.all()).toContain('0 of 1 done');
  expect(done.text()).toContain('Add a game');
  return players;
}

describe('the wired app', () => {
  it('goes from /setup to a channel with its players, and a directory', async () => {
    const players = await switchOn();
    expect(t.names()).toEqual(['factorio', 'pick-your-games']);
    expect(t.viewers('factorio')).toEqual(players);
    expect(JSON.stringify(t.messages('pick-your-games'))).toContain('Factorio');
    expect(t.app.diagnostics().games).toEqual({ serversWithWork: 0, retrying: 0 });
  });

  it('adds someone who starts playing, but not for a moment', async () => {
    const players = await switchOn();
    const [late, brief] = t.people(2, 10);
    t.play(late!, 'Factorio');
    t.play(brief!, 'Factorio');
    await t.advance(MINUTE / 2);
    t.play(brief!, null);
    await t.advance(MINUTE);
    expect(t.viewers('factorio')).toEqual([...players, late].sort());
  });

  it('makes a channel by itself once enough people play', async () => {
    await switchOn();
    const players = t.people(4, 20);
    for (const each of players) t.play(each, 'Rust');
    await t.advance(2 * MINUTE);
    await t.advance(MINUTE);
    expect(t.viewers('rust')).toEqual(players);
  });

  it('keeps someone out who left, after playing again and after a restart', async () => {
    const [first, ...others] = await switchOn();
    const from = { userId: first!, channelId: t.channel('factorio').id };
    const asked = await t.command('leave', {}, from);
    expect(asked.text()).toContain('Leave');
    expect(t.viewers('factorio')).toContain(first);
    const yes = ids.leave.yes(await gameId('Factorio'));
    expect((await t.press(yes, asked.message, from)).text()).toContain('You left');
    expect(t.viewers('factorio')).toEqual(others);

    t.play(first!, null);
    t.play(first!, 'Factorio');
    await t.advance(2 * MINUTE);
    expect(t.viewers('factorio')).toEqual(others);
    await t.restart();
    // The next day, when everyone still playing is counted again.
    await t.jump(25 * 60 * MINUTE);
    expect(t.viewers('factorio')).toEqual(others);

    const back = await t.command('join', { game: 'factorio' }, from);
    expect(back.text()).toContain('You are in');
    expect(t.viewers('factorio')).toContain(first);
  });

  it('lets someone leave, or stop being tracked, from the menu at the top of a channel', async () => {
    const [first, second, ...others] = await switchOn();
    const top = () => t.messages('factorio')[0]!;
    const channelId = t.channel('factorio').id;
    const leave = ids.leave.ask(await gameId('Factorio'));
    const asked = await t.press(leave, top(), { userId: first!, channelId });
    expect(asked.text()).toContain('Leave **Factorio**?');
    const stopped = await t.press(ids.my.stop(), top(), { userId: second!, channelId });
    expect(stopped.text()).toContain('is not tracked any more');
    expect(t.viewers('factorio')).toEqual([first, second, ...others]);
  });

  it('adds only people with the tracked role, also when they get it later', async () => {
    const role = t.guild.createRole();
    await t.restart();
    await switchOn();
    await settings({ trackRoleIds: [role] });
    const member = t.person(30, [role]);
    const guest = t.person(31);
    t.play(member, 'Factorio');
    t.play(guest, 'Factorio');
    await t.advance(2 * MINUTE);
    expect(t.viewers('factorio')).toContain(member);
    expect(t.viewers('factorio')).not.toContain(guest);
    t.setRoles(guest, [role]);
    await t.advance(2 * MINUTE);
    expect(t.viewers('factorio')).toContain(guest);
  });

  it('welcomes nobody, then quietly, then with a ping', async () => {
    await switchOn();
    t.play(t.person(40), 'Factorio');
    await t.advance(2 * MINUTE);
    await t.advance(3 * MINUTE);
    // Only the note the channel starts with.
    expect(t.messages('factorio')).toHaveLength(1);

    const card = await t.command('welcome-message');
    const on = await t.press(ids.setup.welcome(true), card.message);
    expect(on.text()).toContain('Preview');
    const quiet = t.person(41);
    t.play(quiet, 'Factorio');
    await t.advance(2 * MINUTE);
    await t.advance(3 * MINUTE);
    const [, first] = t.messages('factorio');
    expect(JSON.stringify(first)).toContain(
      `Hey <@${quiet}>! Welcome to the **Factorio** channel!`,
    );
    expect(Number(first!.flags) & MessageFlags.SuppressNotifications).not.toBe(0);

    await settings({ welcome: { enabled: true, ping: true } });
    const loud = t.person(42);
    t.play(loud, 'Factorio');
    await t.advance(2 * MINUTE);
    await t.advance(3 * MINUTE);
    expect(t.messages('factorio')).toHaveLength(3);
    const [, , second] = t.messages('factorio');
    expect(second!.allowed_mentions).toMatchObject({ users: [loud] });
    expect(Number(second!.flags) & MessageFlags.SuppressNotifications).toBe(0);
  });

  it('gives someone their channel back when they return to the server', async () => {
    const [first, ...others] = await switchOn();
    t.memberLeaves(first!);
    await t.advance(MINUTE);
    expect(t.viewers('factorio')).toEqual(others);
    t.memberReturns(first!);
    t.play(first!, 'Factorio');
    await t.advance(2 * MINUTE);
    expect(t.viewers('factorio')).toContain(first);
  });

  it('carries on with switching on after a restart in the middle', async () => {
    const [a, b] = [t.people(4), t.people(4, 20)];
    for (const each of a) t.play(each, 'Factorio');
    for (const each of b) t.play(each, 'Rust');
    await t.advance(2 * MINUTE);
    const start = await t.command('setup');
    const preview = await t.press(ids.setup.preview(), start.message);
    let stopped: Promise<void> | undefined;
    t.when(/^POST \/guilds\/\d+\/channels/, () => {
      stopped = t.stop();
    });
    await t.press(ids.setup.switchOn(), preview.message);
    expect(stopped).toBeDefined();
    await stopped;
    expect(t.names().length).toBeLessThan(2);
    await t.start();
    await t.advance(5 * MINUTE);
    expect(t.names()).toEqual(['factorio', 'pick-your-games', 'rust']);
    expect(t.viewers('factorio')).toEqual(a);
    expect(t.viewers('rust')).toEqual(b);
  });

  it('stops when paused, and catches up when resumed', async () => {
    await switchOn();
    const home = await t.command('setup');
    const paused = await t.press(ids.setup.pause(true), home.message);
    expect(paused.text()).toContain('Paused');
    const late = t.person(50);
    t.play(late, 'Factorio');
    await t.advance(2 * MINUTE);
    expect(t.viewers('factorio')).not.toContain(late);
    await t.press(ids.setup.pause(false), paused.message);
    await t.advance(2 * MINUTE);
    expect(t.viewers('factorio')).toContain(late);
  });

  it('asks about a directory that someone deleted, and makes it again', async () => {
    await switchOn();
    t.deletesChannel(t.channel('pick-your-games').id);
    await t.advance(5 * MINUTE);
    expect(t.names()).toEqual(['factorio']);
    const home = await t.command('setup');
    const [again] = /gc:problem:recreate:\d+/.exec(home.all()) ?? [];
    await t.press(again!, home.message);
    await t.advance(5 * MINUTE);
    expect(t.names()).toEqual(['factorio', 'pick-your-games']);
  });

  it('brings back a directory that an admin did without', async () => {
    await switchOn();
    const button = ids.setup.directory();
    expect((await t.command('setup')).all()).not.toContain(button);
    t.deletesChannel(t.channel('pick-your-games').id);
    await t.advance(5 * MINUTE);
    const asked = await t.command('setup');
    expect(asked.all()).not.toContain(button);
    const [stop] = /gc:problem:stop:\d+/.exec(asked.all()) ?? [];
    await t.press(stop!, asked.message);
    await t.advance(5 * MINUTE);
    // It stays away, also after a restart and the daily pass.
    await t.restart();
    await t.jump(25 * 60 * MINUTE);
    await t.app.games.reconcile(GUILD, 'daily');
    await t.advance(5 * MINUTE);
    expect(t.names()).toEqual(['factorio']);

    const home = await t.command('setup');
    expect(home.all()).toContain(button);
    const everyones = { ...home.message, flags: 1 << 15 };
    const refused = await t.press(button, everyones, { userId: t.person(60) });
    expect(refused.text()).toContain('permission');
    await t.advance(5 * MINUTE);
    expect(t.names()).toEqual(['factorio']);

    const pressed = await t.press(button, home.message);
    expect(pressed.text()).toContain('Add a game');
    expect((await t.command('setup')).all()).not.toContain(button);
    // Pressed again in another window.
    await t.press(button, home.message);
    await t.advance(5 * MINUTE);
    expect(t.names()).toEqual(['factorio', 'pick-your-games']);
    expect(t.messages('pick-your-games')).toHaveLength(1);
    expect(JSON.stringify(t.messages('pick-your-games'))).toContain('Factorio');
  });

  it('lets only admins press buttons that everyone can see', async () => {
    await switchOn();
    const home = await t.command('setup');
    const everyones = { ...home.message, flags: 1 << 15 };
    const stranger = t.person(60);
    const pressed = await t.press(ids.setup.pause(true), everyones, { userId: stranger });
    expect(pressed.text()).toContain('permission');
    expect((await t.command('setup')).text()).not.toContain('Paused');
  });
});

import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { SETTINGS_INVALIDATE_CHANNEL } from '@game-channels/core';
import { startPostgres, type PgTestEnv } from './test/pgContainer.js';
import { BOT, GUILD, WiredApp } from './test/wiredApp.js';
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

const names = ['Factorio', 'Rust', 'Terraria'];
const order = () => {
  const home = t.channel('factorio').parentId!;
  return t.guild.orderIn(home).map((c) => c.name);
};
async function plays(name: string, count: number, from: number) {
  for (const each of t.people(count, from)) t.play(each, name);
  await t.advance(3 * MINUTE);
}
async function switchOn() {
  const start = await t.command('setup');
  const preview = await t.press(ids.setup.preview(), start.message);
  await t.press(ids.setup.switchOn(), preview.message);
  await t.advance(MINUTE);
}
/** As it was before channels could be sorted. */
async function neverStarted() {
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
  const { pool } = env.handle;
  await pool.query(
    `UPDATE guilds SET metadata = metadata - 'sortingSince',
       settings = settings || $1::jsonb WHERE guild_id = $2`,
    [JSON.stringify({ updatesChannelId: updates.id }), GUILD],
  );
  await pool.query('SELECT pg_notify($1, $2)', [SETTINGS_INVALIDATE_CHANNEL, GUILD]);
  await t.advance(MINUTE);
}

it('is previewed, started and changed with the buttons', async () => {
  await switchOn();
  await neverStarted();
  for (const [i, name] of names.entries()) await plays(name, 4 + i, 1 + 10 * i);
  const before = order();
  expect(before).toEqual(['factorio', 'rust', 'terraria']);
  await t.app.games.reconcile(GUILD, 'daily');
  await t.advance(5 * MINUTE);
  expect(order()).toEqual(before);

  const cards = JSON.stringify(t.messages('updates'));
  expect(cards).toContain('Channels can be sorted now');
  const [press] = /gc:order:preview:\d+/.exec(cards)!;
  const stranger = { userId: t.person(60) };
  const home = await t.command('setup');
  expect((await t.press(press, home.message, stranger)).text()).toContain('permission');
  const preview = await t.press(press, home.message);
  expect(preview.text()).toContain(ids.order.begin('active'));
  expect(order()).toEqual(before);

  const factorio = t.channel('factorio').id;
  const kept = await t.press(ids.order.previewKeep('active'), preview.message, {
    values: [factorio],
  });
  expect(kept.text()).toContain('📌');
  const begun = await t.press(ids.order.begin('active'), kept.message);
  expect(begun.text()).toContain('sorted from now on');
  await t.advance(5 * MINUTE);
  expect(order()).toEqual(['factorio', 'terraria', 'rust']);
  expect(JSON.stringify(t.messages('updates'))).not.toContain('gc:order:preview');

  const setup = await t.command('setup');
  expect(setup.all()).toContain('1 channel is kept in place');
  const list = await t.press(ids.order.kept(), setup.message);
  const freed = await t.press(ids.order.free(), list.message, { values: [factorio] });
  expect(freed.text()).toContain(factorio);
  await t.advance(MINUTE);
  expect(order()).toEqual(['terraria', 'rust', 'factorio']);

  const form = await t.press(ids.order.change(), setup.message);
  await t.submit(form, { by: 'name' });
  await t.advance(MINUTE);
  expect(order()).toEqual(['factorio', 'rust', 'terraria']);

  const panel = await t.command('managegame', { game: 'rust' });
  const [keep] = /gc:mg:keep-place:\d+/.exec(panel.all())!;
  expect((await t.press(keep, panel.message)).text()).toContain('Kept in place by hand');
});

it('uses a category and a channel that were there', async () => {
  const [category, old] = t.guild.byHand(() => [
    t.guild.createChannel({ kind: 'category', name: 'Our games' }).id,
    t.guild.createChannel({ kind: 'text', name: 'rust' }).id,
  ]);
  await t.restart();
  for (const [i, name] of names.entries()) await plays(name, 4, 1 + 10 * i);
  t.guild.writes(old!, t.person(70));

  const start = await t.command('setup');
  const form = await t.press(ids.order.category(), start.message);
  await t.submit(form, { category: [category!] });
  const preview = await t.press(ids.setup.preview(), start.message);
  expect(preview.text()).toContain('Channels you already have');
  const [value] = new RegExp(`\\d+:${old!}:`).exec(preview.text())!;
  const ticked = await t.press(ids.setup.existing(), preview.message, { values: [value] });
  expect(ticked.text()).toContain('Switch on with 3 channels');
  await t.press(ids.setup.switchOn(), ticked.message);
  await t.advance(10 * MINUTE);

  expect(t.channel('factorio').parentId).toBe(category);
  expect(t.names().filter((n) => n === 'rust')).toHaveLength(1);
  expect(t.viewers('rust')).toEqual([...t.people(4, 11), t.person(70)].sort());

  const panel = await t.command('managegame', { game: 'rust' });
  const [reopen] = /gc:mg:reopen:\d+/.exec(panel.all())!;
  const ask = await t.press(reopen, panel.message);
  const [yes] = /gc:mg:reopen-yes:\d+/.exec(ask.text())!;
  await t.press(yes, ask.message);
  await t.advance(5 * MINUTE);
  expect(t.guild.canView(old!, t.person(99))).toBe(true);
  expect((await t.command('games')).text()).toContain(old);
});

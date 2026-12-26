import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ActivityRepository,
  PERMISSIONS,
  RUNTIME_FLAGS,
  utcDay,
  type Database,
} from '@game-channels/core';
import { outage } from '../../test/fakeDiscord.js';
import { startPostgres, type PgTestEnv } from '../../test/pgContainer.js';
import { everywhere, GUILD, World } from './testUtils.js';

const DAY = 24 * 60 * 60_000;
const ADMIN = '100000000000000009';
const REPORT = 'went quiet';

describe('quiet channels', () => {
  let env: PgTestEnv;
  let db: Database;
  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
  });
  afterAll(async () => env?.stop());

  /** Channels the bot made for games that four people played, today. */
  async function made(games = 1, settings = {}) {
    const names = Array.from({ length: games }, (_, i) => `Game ${i + 1}`);
    const world = await World.create(db, { games: names, settings });
    const cards = await world.updatesChannel();
    world.flags = { [RUNTIME_FLAGS.AUTO_CREATES_PER_DAY]: 500 };
    for (let id = 1; id <= games; id++) await world.plays(world.people(4), id);
    await world.advance(30 * 60_000);
    const channelIds: string[] = [];
    for (let id = 1; id <= games; id++) {
      const game = await world.game(id);
      expect(game.state).toBe('active');
      channelIds.push(game.channelId!);
    }
    return { world, cards, channelIds, channelId: channelIds[0]! };
  }

  /** Someone plays it, as detection records that. */
  const played = (world: World, gameId: number) =>
    new ActivityRepository(db).record([
      { guildId: GUILD, gameId, userId: world.person(50), day: utcDay(world.now()) },
    ]);
  const reports = (cards: () => string[]): string[] => cards().filter((c) => c.includes(REPORT));
  const exists = (world: World, id: string): boolean => world.guild.channels.has(id);
  const latestReport = async (world: World) =>
    (await world.repos.updates.latest(GUILD, 'quiet_report', 1))[0]!;

  it('removes a channel nobody ever wrote in, after the chosen number of days', async () => {
    const { world, cards, channelId } = await made();
    await world.advance(59 * DAY);
    await world.daily();
    expect(exists(world, channelId)).toBe(true);
    await world.advance(3 * DAY);
    await world.daily();
    expect(exists(world, channelId)).toBe(false);
    expect(await world.game()).toMatchObject({ state: 'dormant', channelId: null });
    expect(reports(cards)).toHaveLength(1);
    expect(cards()[0]).toContain('Removed (1)');
    expect(world.complaints).toEqual([]);

    // It comes back when enough people play it again.
    await world.plays(world.people(4, 20));
    await world.advance(5 * 60_000);
    expect((await world.game()).state).toBe('active');
  });

  it('archives a channel that people wrote in', async () => {
    const { world, cards, channelId } = await made();
    world.guild.writes(channelId, world.person(1));
    await world.advance(62 * DAY);
    await world.daily();
    expect(exists(world, channelId)).toBe(true);
    expect((await world.game()).state).toBe('archived');
    expect(cards()[0]).toContain('Archived (1)');
  });

  /** Each of these alone means that it can't be proven unused. */
  const doubts: [string, (world: World, id: string) => unknown][] = [
    ['someone wrote once', (w, id) => w.guild.writes(id, ADMIN)],
    [
      'someone wrote and deleted it',
      (w, id) => {
        w.guild.writes(id, ADMIN);
        w.guild.channel(id).messages.shift();
      },
    ],
    ['it has a thread', (w, id) => w.guild.createThread({ parentId: id, ownerId: ADMIN })],
    [
      'the bot wrote 100 messages',
      async (w, id) => {
        for (let i = 0; i < 100; i++) await w.discord.sendMessage(GUILD, id, {} as never);
      },
    ],
    ['the bot did not make it', (w) => w.repos.games.update(1, { source: 'adopted' })],
    ['it was imported', (w) => w.repos.games.update(1, { source: 'import' })],
    [
      'removing is switched off',
      (w) => (w.flags = { [RUNTIME_FLAGS.REMOVE_UNUSED_DISABLED]: true }),
    ],
  ];

  it.each(doubts)('never deletes a channel when %s', async (_, doubt) => {
    const { world, channelId } = await made();
    await world.guild.byHand(() => doubt(world, channelId));
    await world.advance(70 * DAY);
    await world.daily();
    await world.advance(DAY);
    await world.daily();
    expect(world.discord.calls('deleteChannel').map(([, id]) => id)).not.toContain(channelId);
    expect(exists(world, channelId)).toBe(true);
    expect((await world.game()).state).toBe('archived');
  });

  it.each(['recentMessages', 'threadsIn'])('never deletes while %s fails', async (method) => {
    const { world, channelId } = await made();
    await world.advance(62 * DAY);
    world.discord.fault = (m) => (m === method ? { when: 'before', error: outage() } : undefined);
    await world.daily();
    await world.advance(DAY);
    expect(world.discord.calls('deleteChannel').map(([, id]) => id)).not.toContain(channelId);
    expect(exists(world, channelId)).toBe(true);
  });

  it('keeps removals back when they are switched off at the last moment', async () => {
    const { world, channelId } = await made();
    await world.advance(62 * DAY);
    const read = world.discord.threadsIn.bind(world.discord);
    let asked = 0;
    world.discord.threadsIn = (...args) => {
      if (args[1] === channelId) {
        asked++;
        world.flags = { [RUNTIME_FLAGS.REMOVE_UNUSED_DISABLED]: true };
      }
      return read(...args);
    };
    await world.daily();
    expect(asked).toBeGreaterThan(0);
    expect(exists(world, channelId)).toBe(true);
  });

  it('leaves channels alone that were used lately, or that nobody may touch', async () => {
    const { world, cards, channelIds } = await made(5);
    await world.advance(30 * DAY);
    await played(world, 1);
    world.guild.writes(channelIds[1]!, ADMIN);
    await world.repos.games.update(3, {
      quietSnoozedUntil: new Date(world.now().getTime() + 60 * DAY),
    });
    // Unreadable, so nobody knows whether it is quiet.
    await world.advance(32 * DAY);
    world.discord.hidden.add(channelIds[3]!);
    await world.daily();
    for (const id of channelIds.slice(0, 4)) expect(exists(world, id)).toBe(true);
    expect((await world.game(1)).state).toBe('active');
    expect((await world.game(2)).state).toBe('active');
    expect((await world.game(3)).state).toBe('active');
    expect(['archiving', 'archived']).not.toContain((await world.game(4)).state);
    expect(exists(world, channelIds[4]!)).toBe(false);
    expect(reports(cards)).toHaveLength(1);
  });

  it('leaves a game alone whose players were counted before it had this channel', async () => {
    const { world, cards } = await made();
    await world.advance(62 * DAY);
    // As for a channel that was taken over today: `last_played_on` knows nothing yet.
    await world.plays(world.people(2, 60), 1, true);
    expect((await world.game()).lastPlayedOn).toBeNull();
    await world.daily();
    expect((await world.game()).state).toBe('active');
    expect(reports(cards)).toEqual([]);
  });

  it.each([
    ['the rule is off', { quietDays: null }, {}],
    ['the server is paused', { enabled: false }, {}],
    ['everything is paused', {}, { [RUNTIME_FLAGS.GLOBAL_PAUSE]: true }],
    ['on hold', {}, { [RUNTIME_FLAGS.HOLD]: true }],
  ])('does nothing while %s', async (_, settings, flags) => {
    const { world, cards, channelId } = await made();
    await world.settings.change(GUILD, settings);
    world.flags = flags;
    await world.advance(100 * DAY);
    await world.daily();
    expect(exists(world, channelId)).toBe(true);
    expect((await world.game()).state).toBe('active');
    expect(reports(cards)).toEqual([]);
  });

  it('does at most 25 a day, with one report a day', async () => {
    const { world, cards } = await made(30);
    await world.advance(62 * DAY);
    await world.daily();
    await world.advance(60 * 60_000);
    const count = async (state: 'dormant') => (await world.repos.games.list(GUILD, [state])).length;
    expect(await count('dormant')).toBe(25);
    expect(reports(cards)).toHaveLength(1);
    expect(cards()[0]).toContain('5 more to go');
    // The same day again, and after a restart.
    await world.games.reconcile(GUILD, 'daily');
    await world.restart();
    expect(await count('dormant')).toBe(25);
    expect(reports(cards)).toHaveLength(1);
    await world.advance(DAY);
    await world.daily();
    await world.advance(60 * 60_000);
    expect(await count('dormant')).toBe(30);
    expect(reports(cards)).toHaveLength(2);
  }, 60_000);

  it('brings back what someone picks, and later the rest, for good', async () => {
    const { world, channelIds } = await made(3);
    world.guild.writes(channelIds[0]!, world.person(1));
    await world.advance(62 * DAY);
    await world.daily();
    const { id } = await latestReport(world);

    const some = await world.act((g) => g.reportBack(GUILD, id, [1, 99]));
    expect(some).toMatchObject({ backIds: [1] });
    await world.advance(5 * 60_000);
    expect(await world.game(1)).toMatchObject({ state: 'active', channelId: channelIds[0] });
    expect((await world.game(2)).state).toBe('dormant');

    const all = await world.act((g) => g.reportBack(GUILD, id, 'all'));
    expect([...all!.backIds].sort()).toEqual([1, 2, 3]);
    // Pressed twice, it does nothing more.
    await world.act((g) => g.reportBack(GUILD, id, 'all'));
    await world.advance(10 * 60_000);
    for (const game of [1, 2, 3]) expect((await world.game(game)).state).toBe('active');
    expect(world.texts()).toHaveLength(4);

    await world.advance(200 * DAY);
    await world.daily();
    for (const game of [1, 2, 3]) expect((await world.game(game)).state).toBe('active');
  });

  it('leaves alone what an admin archived by hand after the report', async () => {
    const { world, channelIds } = await made(2);
    for (const id of channelIds) world.guild.writes(id, world.person(1));
    await world.advance(62 * DAY);
    await world.daily();
    const { id } = await latestReport(world);
    await world.act((g) => g.restore(GUILD, 1));
    await world.advance(10 * 60_000);
    await world.act((g) => g.archive(GUILD, 1));
    await world.advance(10 * 60_000);
    await world.act((g) => g.reportBack(GUILD, id, 'all'));
    await world.advance(10 * 60_000);
    expect((await world.game(1)).state).toBe('archived');
    expect((await world.game(2)).state).toBe('active');
  });

  it('does not go on with a removal that waited while an admin chose otherwise', async () => {
    const { world, channelId } = await made();
    await world.advance(62 * DAY);
    // On hold right after it was planned.
    const open = world.repos.updates.open.bind(world.repos.updates);
    world.repos.updates.open = async (...input) => {
      const result = await open(...input);
      world.flags = { [RUNTIME_FLAGS.HOLD]: true };
      return result;
    };
    await world.daily();
    world.repos.updates.open = open;
    expect((await world.game()).state).toBe('archiving');
    await world.act((g) => g.restore(GUILD, 1));
    await world.advance(10 * 60_000);
    await world.act((g) => g.archive(GUILD, 1));
    world.flags = {};
    await world.advance(10 * 60_000);
    expect(exists(world, channelId)).toBe(true);
    expect((await world.game()).state).toBe('archived');
  });

  it('knows no report of another server, and none that came to nothing', async () => {
    const { world } = await made();
    await world.advance(62 * DAY);
    await world.daily();
    const { id } = await latestReport(world);
    expect(await world.games.reportBack('100000000000000077', id, 'all')).toBeNull();
    expect(await world.games.reportBack(GUILD, id + 100, 'all')).toBeNull();
  });

  it('looks again right before it starts, and then says nothing about it', async () => {
    const { world, cards, channelId } = await made();
    await world.advance(62 * DAY);
    // After the plan and its report are recorded, before the work starts.
    const open = world.repos.updates.open.bind(world.repos.updates);
    world.repos.updates.open = (input) => {
      if (input.kind === 'quiet_report') world.guild.writes(channelId, ADMIN);
      return open(input);
    };
    await world.daily();
    expect((await world.game()).state).toBe('active');
    expect(reports(cards)).toEqual([]);
    expect((await latestReport(world)).state).toBe('expired');
  });

  it('does the whole day and reports it once, however it is interrupted', async () => {
    await everywhere(
      async () => {
        const { world, channelIds } = await made(2);
        world.guild.writes(channelIds[0]!, world.person(1));
        await world.advance(62 * DAY);
        return world;
      },
      (world) => world.daily(),
      async (world, at) => {
        await world.restart();
        await world.daily();
        await world.advance(60 * 60_000);
        expect((await world.game(1)).state, at).toBe('archived');
        expect((await world.game(2)).state, at).toBe('dormant');
        const { messages } = world.channel('updates');
        const found = messages.filter((m) => JSON.stringify(m.body).includes(REPORT));
        expect(found.length, at).toBe(1);
        expect(JSON.stringify(found[0]!.body), at).toContain('Archived (1)');
        expect(JSON.stringify(found[0]!.body), at).toContain('Removed (1)');
        expect(await world.repos.operations.running(GUILD), at).toEqual([]);
      },
      ['after'],
    );
  }, 600_000);

  it('never deletes a channel that someone writes in at any moment before it is locked', async () => {
    let wrote: string | undefined;
    await everywhere(
      async () => {
        const { world } = await made();
        await world.advance(62 * DAY);
        wrote = undefined;
        return world;
      },
      (world) => world.daily(),
      async (world, at) => {
        await world.advance(60 * 60_000);
        if (wrote) expect(exists(world, wrote), at).toBe(true);
        expect(world.complaints, at).toEqual([]);
      },
      ['before'],
      (world, n) =>
        world.during(n, () => {
          const channel = world.guild.channels.get(
            world.texts().find((c) => c.name === 'game-1')?.id ?? '',
          );
          if (!channel) return;
          const locked = (channel.overwrites.get(GUILD)?.deny ?? 0n) & PERMISSIONS.sendMessages;
          if (locked) return;
          world.guild.writes(channel.id, ADMIN);
          wrote = channel.id;
        }),
    );
  }, 600_000);
});

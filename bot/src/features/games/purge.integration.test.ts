import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RUNTIME_FLAGS, type Database } from '@game-channels/core';
import { DiscordAPIError } from 'discord.js';
import { outage } from '../../test/fakeDiscord.js';
import { startPostgres, type PgTestEnv } from '../../test/pgContainer.js';
import { everywhere, GUILD, World } from './testUtils.js';

const DAY = 24 * 60 * 60_000;
const ADMIN = '100000000000000009';
const NOTICE = 'will be deleted';
const forbidden = (): Error =>
  new DiscordAPIError({ code: 50013, message: 'no' }, 50013, 403, 'GET', 'https://x.test', {});

/**
 * The only code that deletes what people wrote without someone confirming it. The fake server
 * throws if a channel that people wrote in is deleted, unless a test says that it may be.
 */
describe('deleting old archives', () => {
  let env: PgTestEnv;
  let db: Database;
  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
  });
  afterAll(async () => env?.stop());

  const choose = (world: World, days: 365 | 730 | null) =>
    world.settings.change(GUILD, { deleteArchivedAfterDays: days }, world.now());

  /** An archive that people wrote in, in a server that has archives deleted after a year. */
  async function archived(options: { games?: number; channel?: boolean } = {}) {
    const { games = 1, channel = true } = options;
    const world = await World.create(db);
    const cards = channel ? await world.updatesChannel() : () => [];
    for (let id = 1; id <= games; id++) await world.plays(world.people(4), id);
    await world.advance(5 * 60_000);
    for (let id = 1; id <= games; id++) {
      world.guild.writes((await world.game(id)).channelId!, world.person(1));
      await world.act((g) => g.archive(GUILD, id, ADMIN));
      await world.advance(5 * 60_000);
      expect((await world.game(id)).state).toBe('archived');
    }
    await choose(world, 365);
    const { channelId } = await world.game();
    return { world, cards, channelId: channelId! };
  }

  /** The same, announced, on the day it is due. */
  async function due(options: { games?: number } = {}) {
    const setup = await archived(options);
    const { world, cards } = setup;
    await world.advance(336 * DAY);
    await world.daily();
    expect(cards()[0]).toContain(NOTICE);
    await world.advance(30 * DAY);
    const [notice] = await world.repos.updates.latest(GUILD, 'delete_notice', 1);
    return { ...setup, notice: notice! };
  }

  /** Channels the bot asked Discord to delete, whether or not that worked. */
  const deleted = (world: World): unknown[] =>
    world.discord.calls('deleteChannel').map(([, id]) => id);
  const exists = (world: World, id: string): boolean => world.guild.channels.has(id);

  it('announces an archive 30 days ahead, then deletes it', async () => {
    const { world, cards, channelId } = await archived();
    const before = cards().length;
    await world.advance(334 * DAY);
    await world.daily();
    expect(cards()).toHaveLength(before);

    await world.advance(2 * DAY);
    await world.daily();
    expect(cards()).toHaveLength(before + 1);
    // Announced once, however many days go by.
    await world.advance(15 * DAY);
    await world.daily();
    await world.advance(14 * DAY);
    await world.daily();
    expect(cards()).toHaveLength(before + 1);
    expect(exists(world, channelId)).toBe(true);

    world.guild.doomed.add(channelId);
    await world.advance(2 * DAY);
    await world.daily();
    expect(exists(world, channelId)).toBe(false);
    expect(cards()[0]).toContain('Old archives deleted');
    expect(await world.game()).toMatchObject({ state: 'removed', channelId: null });
    expect(world.complaints).toEqual([]);
  });

  it('does nothing in a server that never chose it', async () => {
    const { world, cards, channelId } = await archived();
    await choose(world, null);
    const before = cards().length;
    for (const days of [366, 31, 700]) {
      await world.advance(days * DAY);
      await world.daily();
    }
    expect(exists(world, channelId)).toBe(true);
    expect(cards()).toHaveLength(before);
  });

  it('deletes nothing that could not be announced', async () => {
    const { world, channelId } = await archived({ channel: false });
    for (const days of [340, 31, 31, 31]) {
      await world.advance(days * DAY);
      await world.daily();
    }
    expect(exists(world, channelId)).toBe(true);
    // Once there is a channel to say it in, the 30 days start.
    const cards = await world.updatesChannel();
    await world.daily();
    expect(cards()[0]).toContain(NOTICE);
    await world.advance(29 * DAY);
    await world.daily();
    expect(exists(world, channelId)).toBe(true);
    world.guild.doomed.add(channelId);
    await world.advance(2 * DAY);
    await world.daily();
    expect(exists(world, channelId)).toBe(false);
  });

  it('counts the 30 days from a message Discord accepted', async () => {
    const { world, cards, channelId } = await archived();
    const before = cards().length;
    await world.advance(336 * DAY);
    world.discord.fault = (m) =>
      m === 'sendMessage' ? { when: 'before', error: forbidden() } : undefined;
    await world.daily();
    world.discord.fault = () => undefined;
    await world.advance(31 * DAY);
    await world.daily();
    expect(cards()).toHaveLength(before + 1);
    expect(exists(world, channelId)).toBe(true);
  });

  it('starts the 30 days again after the setting was off, or changed', async () => {
    const { world, cards, channelId } = await due();
    await choose(world, null);
    await choose(world, 365);
    await world.daily();
    expect(exists(world, channelId)).toBe(true);
    expect(cards()[0]).toContain(NOTICE);
    await world.advance(29 * DAY);
    await world.daily();
    expect(exists(world, channelId)).toBe(true);
    await choose(world, 730);
    await world.advance(2 * DAY);
    await world.daily();
    expect(exists(world, channelId)).toBe(true);
  });

  it('keeps what someone chose to keep, and deletes the rest', async () => {
    const { world, cards, channelId, notice } = await due({ games: 2 });
    const other = (await world.game(2)).channelId!;
    const view = await world.act((g) => g.keepArchives(GUILD, notice.id, [1]));
    expect(view).toMatchObject({ keptIds: [1], deletedIds: [] });
    world.guild.doomed.add(other);
    await world.daily();
    expect(exists(world, channelId)).toBe(true);
    expect(exists(world, other)).toBe(false);
    expect(cards()[0]).toContain('Keeping (1)');
    // For good, not only for this notice.
    await world.advance(800 * DAY);
    await world.daily();
    await world.advance(31 * DAY);
    await world.daily();
    expect(exists(world, channelId)).toBe(true);
  });

  it('announces an archive anew after it was in use again', async () => {
    const { world, cards, channelId } = await due();
    await world.act((g) => g.restore(GUILD, 1, ADMIN));
    await world.advance(5 * 60_000);
    await world.act((g) => g.archive(GUILD, 1, ADMIN));
    await world.advance(5 * 60_000);
    const before = cards().length;
    await world.daily();
    await world.advance(300 * DAY);
    await world.daily();
    expect(exists(world, channelId)).toBe(true);
    expect(cards()).toHaveLength(before);
  });

  /** What people do in Discord. None of it goes through the bot. */
  const byHand: [string, (world: World, channelId: string) => void][] = [
    ['writes in it', (w, id) => void w.guild.writes(id, ADMIN)],
    [
      'writes in it and deletes that',
      (w, id) => {
        w.guild.writes(id, ADMIN);
        w.guild.channel(id).messages.shift();
      },
    ],
    [
      'opens a thread in it',
      (w, id) => void w.guild.createThread({ parentId: id, ownerId: ADMIN }),
    ],
    ['renames it', (w, id) => void w.guild.editChannel(id, { name: 'memories' })],
    ['moves it', (w, id) => void w.guild.editChannel(id, { parentId: null })],
    [
      'lets people write in it',
      (w, id) => {
        const all = w.guild.channel(id).overwrites;
        all.set(GUILD, { ...all.get(GUILD)!, deny: 1024n });
      },
    ],
  ];
  const act = (world: World, channelId: string, what: (typeof byHand)[number][1]): void => {
    // Without an event, so that only the deletion itself can notice.
    const { onChange } = world.guild;
    world.guild.onChange = () => undefined;
    world.guild.byHand(() => what(world, channelId));
    world.guild.onChange = onChange;
  };

  it.each(byHand)('leaves it when someone %s after the notice', async (_, what) => {
    const { world, channelId } = await due();
    world.guild.doomed.add(channelId);
    act(world, channelId, what);
    await world.daily();
    await world.advance(DAY);
    await world.daily();
    expect(exists(world, channelId)).toBe(true);
  });

  it.each(byHand)('leaves it when someone %s just before', async (_, what) => {
    const { world, channelId } = await due();
    world.guild.doomed.add(channelId);
    let looks = 0;
    // The operation looks at the channel first, and once more after everything else.
    world.discord.fault = (method) => {
      if (method === 'threadsIn') looks++;
      if (method === 'threadsIn' && looks === 1) act(world, channelId, what);
      return undefined;
    };
    await world.daily();
    expect(looks).toBeGreaterThan(0);
    expect(exists(world, channelId)).toBe(true);
  });

  /** What changes in the database or the flags while the operation is at its last look. */
  const decided: [string, (world: World, noticeId: number) => Promise<unknown>][] = [
    ['someone keeps it', (w, id) => w.games.keepArchives(GUILD, id, 'all')],
    ['someone restores it', (w) => w.games.restore(GUILD, 1, ADMIN)],
    ['the setting is switched off', (w) => choose(w, null)],
    [
      'the setting is switched off and on',
      async (w) => {
        await choose(w, null);
        await choose(w, 365);
      },
    ],
    ['the server is paused', (w) => w.settings.change(GUILD, { enabled: false })],
    ...[RUNTIME_FLAGS.DELETE_ARCHIVED_DISABLED, RUNTIME_FLAGS.HOLD, RUNTIME_FLAGS.GLOBAL_PAUSE].map(
      (flag): [string, (world: World) => Promise<unknown>] => [
        `${flag} is set`,
        async (w) => (w.flags = { [flag]: true }),
      ],
    ),
  ];

  it.each(decided)('leaves it when %s at the last moment', async (_, decide) => {
    const { world, channelId, notice } = await due();
    world.guild.doomed.add(channelId);
    const read = world.discord.recentMessages.bind(world.discord);
    let asked = 0;
    world.discord.recentMessages = async (...args) => {
      if (asked++ === 0) await decide(world, notice.id);
      return read(...args);
    };
    await world.daily();
    expect(asked).toBeGreaterThan(0);
    expect(exists(world, channelId)).toBe(true);
  });

  it.each(['getChannel', 'threadsIn', 'recentMessages'])(
    'deletes nothing while %s fails',
    async (method) => {
      const { world, channelId } = await due();
      world.guild.doomed.add(channelId);
      for (const error of [outage(), forbidden()]) {
        world.discord.fault = (m) => (m === method ? { when: 'before', error } : undefined);
        await world.daily();
        await world.advance(DAY);
        expect(deleted(world)).not.toContain(channelId);
      }
      expect(exists(world, channelId)).toBe(true);
    },
  );

  it.each([RUNTIME_FLAGS.DELETE_ARCHIVED_DISABLED, RUNTIME_FLAGS.HOLD, RUNTIME_FLAGS.GLOBAL_PAUSE])(
    'announces and deletes nothing while %s is set',
    async (flag) => {
      const { world, cards, channelId } = await archived();
      const before = cards().length;
      world.flags = { [flag]: true };
      await world.advance(400 * DAY);
      await world.daily();
      await world.advance(31 * DAY);
      await world.daily();
      expect(exists(world, channelId)).toBe(true);
      expect(cards()).toHaveLength(before);
    },
  );

  it('never touches a game that is in use', async () => {
    const { world, channelId } = await due();
    world.guild.doomed.add(channelId);
    await world.plays(world.people(4), 2);
    await world.advance(5 * 60_000);
    const used = (await world.game(2)).channelId!;
    await world.daily();
    expect(exists(world, used)).toBe(true);
    expect(exists(world, channelId)).toBe(false);
  });

  it('finishes a deletion however it is interrupted', async () => {
    await everywhere(
      async () => {
        const { world, channelId } = await due();
        world.guild.doomed.add(channelId);
        return world;
      },
      (world) => world.daily(),
      async (world, at) => {
        await world.restart();
        await world.advance(DAY);
        await world.daily();
        expect(
          world.texts().map((c) => c.name),
          at,
        ).toEqual(['updates']);
        expect(await world.game(), at).toMatchObject({ state: 'removed', channelId: null });
        expect(await world.repos.operations.running(GUILD), at).toEqual([]);
      },
      ['after'],
    );
  }, 600_000);

  it('gives a full 30 days however the notice is interrupted', async () => {
    await everywhere(
      async () => {
        const { world } = await archived();
        await world.advance(336 * DAY);
        return world;
      },
      (world) => world.daily(),
      async (world, at) => {
        const { channelId } = await world.game();
        await world.restart();
        await world.daily();
        const updates = world.channel('updates');
        const notices = updates.messages.filter((m) => JSON.stringify(m.body).includes(NOTICE));
        expect(notices.length, at).toBeGreaterThan(0);
        await world.advance(29 * DAY);
        await world.daily();
        // The fake server throws on this, but the bot would only log it.
        expect(deleted(world), at).not.toContain(channelId);
        expect(exists(world, channelId!), at).toBe(true);
      },
      ['after'],
    );
  }, 600_000);
});

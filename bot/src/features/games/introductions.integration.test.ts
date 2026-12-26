import { RUNTIME_FLAGS } from '@game-channels/core';
import { RateLimitError } from 'discord.js';
import { afterEach, describe, expect, it } from 'vitest';
import { crashWorlds, everywhere, goOn, GUILD, LONG, type World } from './testUtils.js';

const MINUTE = 60_000;
const NAMES = ['factorio', 'rust', 'celeste'];

const bodies = (world: World, name: string): string[] =>
  world.channel(name).messages.map((m) => JSON.stringify(m.body));
const edits = (world: World): number => world.discord.calls('editMessage').length;

async function reword(world: World, introText: string | null): Promise<void> {
  await world.settings.change(GUILD, { introText });
  world.games.updateIntroductions(GUILD);
  await world.games.settled();
}

describe('the message at the top of every channel', () => {
  const { create, withPlayers } = crashWorlds();
  let world: World;
  afterEach(() => world?.games.stop());

  it('is updated in every channel when its text changes, and only then', async () => {
    world = await withPlayers([4, 4, 4]);
    await world.act((g) => g.archive(GUILD, 3));
    await world.advance(MINUTE);
    await reword(world, 'Only {game}');
    expect(bodies(world, 'factorio')).toEqual([expect.stringContaining('Only Factorio')]);
    expect(bodies(world, 'rust')).toEqual([expect.stringContaining('Only Rust')]);
    expect(bodies(world, 'celeste')).toEqual([expect.stringContaining('Only Celeste')]);
    expect(edits(world)).toBe(3);
    // The bot knows which message it is.
    expect(world.discord.calls('findIntroduction')).toEqual([]);

    await reword(world, 'Only {game}');
    await world.daily();
    await world.restart();
    expect(edits(world)).toBe(3);

    await reword(world, null);
    expect(bodies(world, 'rust')).toEqual([expect.stringContaining('Welcome to the **Rust**')]);
    expect(world.complaints).toEqual([]);
  });

  it('stops saying that people are added automatically when they are not', async () => {
    world = await withPlayers([4]);
    expect(bodies(world, 'factorio')[0]).toContain('added automatically');
    await world.settings.change(GUILD, { autoJoin: false });
    world.games.updateIntroductions(GUILD);
    await world.games.settled();
    expect(bodies(world, 'factorio')[0]).not.toContain('added automatically');
  });

  it('keeps the number of players current, with one edit for people who come together', async () => {
    world = await withPlayers([4, 4]);
    expect(bodies(world, 'factorio')[0]).toContain('There are `4` players here.');
    const before = edits(world);
    await world.plays([world.person(9)]);
    await world.plays([world.person(10)]);
    await world.advance(16 * MINUTE);
    expect(bodies(world, 'factorio')[0]).toContain('There are `6` players here.');
    expect(edits(world)).toBe(before + 1);
    await world.act((g) => g.leave({ guildId: GUILD, userId: world.person(9) }, 1));
    await world.advance(16 * MINUTE);
    expect(bodies(world, 'factorio')[0]).toContain('There are `5` players here.');
    expect(edits(world)).toBe(before + 2);
    expect(bodies(world, 'rust')[0]).toContain('There are `4` players here.');
  });

  it('edits nothing for people who come and go where the text does not say how many', async () => {
    world = await withPlayers([4]);
    await reword(world, 'Only {game}');
    const before = edits(world);
    await world.plays([world.person(9)]);
    await world.advance(16 * MINUTE);
    expect(edits(world)).toBe(before);
  });

  it('follows a new name', async () => {
    world = await withPlayers([4]);
    await world.act((g) =>
      g.editGame(GUILD, 1, { name: 'Belts', matchNames: ['Factorio'], channelId: null }),
    );
    await world.games.settled();
    expect(bodies(world, 'belts')[0]).toContain('Welcome to the **Belts**');
  });

  it('finds a message from before the bot remembered it, and leaves welcomes alone', async () => {
    world = await withPlayers([4]);
    await world.settings.change(GUILD, { welcome: { enabled: true, text: 'Hey {user}' } });
    await world.plays([world.person(9)]);
    await world.advance(3 * MINUTE);
    expect(bodies(world, 'factorio')).toHaveLength(2);
    const [welcome] = bodies(world, 'factorio');
    expect(welcome).toContain('Hey');

    await world.repos.games.update(1, { introMessageId: null, introHash: null });
    await reword(world, 'New text');
    expect(bodies(world, 'factorio')).toEqual([welcome, expect.stringContaining('New text')]);

    // Without the message, the welcome must not be taken for it.
    world.channel('factorio').messages.pop();
    await world.repos.games.update(1, { introMessageId: null, introHash: null });
    await reword(world, 'Newer text');
    expect(bodies(world, 'factorio')).toEqual([welcome]);
  });

  it('does not post a message again that someone deleted', async () => {
    world = await withPlayers([4]);
    world.channel('factorio').messages.length = 0;
    await reword(world, 'One');
    await reword(world, 'Two');
    await world.daily();
    expect(bodies(world, 'factorio')).toEqual([]);
    expect(world.complaints).toEqual([]);
  });

  it('has plain buttons while menus are switched off', async () => {
    world = await withPlayers([4]);
    const menus = () => bodies(world, 'factorio')[0]!.includes('"type":25');
    expect(menus()).toBe(true);
    world.flags = { [RUNTIME_FLAGS.BASIC_COMPONENTS]: true };
    await world.advance(MINUTE);
    await world.daily();
    expect(menus()).toBe(false);
  });

  it('ends with the last text when it changes again at once', async () => {
    world = await withPlayers([4, 4, 4]);
    await world.settings.change(GUILD, { introText: 'First' });
    world.games.updateIntroductions(GUILD);
    await world.settings.change(GUILD, { introText: 'Second' });
    world.games.updateIntroductions(GUILD);
    await world.games.settled();
    for (const name of NAMES) {
      expect(bodies(world, name)).toEqual([expect.stringContaining('Second')]);
    }
  });

  it('carries on past a message that fails, and tries that one again', async () => {
    world = await withPlayers([4, 4, 4]);
    let faults = 1;
    world.discord.fault = (method) =>
      method === 'editMessage' && faults-- > 0
        ? { when: 'before', error: new Error('socket') }
        : undefined;
    await reword(world, 'Only {game}');
    const done = () => NAMES.filter((name) => bodies(world, name)[0]!.includes('Only'));
    expect(done()).toHaveLength(2);
    await world.advance(11 * MINUTE);
    expect(done()).toHaveLength(3);
  });

  const LIMITED = new RateLimitError({
    timeToReset: 600_000,
    limit: 5,
    method: 'PATCH',
    hash: '',
    url: '',
    route: '',
    majorParameter: '',
    global: false,
    retryAfter: 600_000,
    sublimitTimeout: 0,
    scope: 'user',
  });
  /** Edits in the first channels end like this. */
  const failing = (n: number, how: () => ReturnType<World['discord']['editMessage']>) => {
    const channels = NAMES.slice(0, n).map((name) => world.channel(name).id);
    const real = world.discord.editMessage.bind(world.discord);
    const tried = { count: 0, stop: () => void (world.discord.editMessage = real) };
    world.discord.editMessage = (guildId, channelId, ...rest) => {
      if (!channels.includes(channelId)) return real(guildId, channelId, ...rest);
      tried.count += 1;
      return how();
    };
    return tried;
  };

  it('updates the other channels while some were edited too often', async () => {
    const all = [...NAMES, 'terraria'];
    world = await create({ games: ['Factorio', 'Rust', 'Celeste', 'Terraria'] });
    for (const [i] of all.entries()) {
      await world.plays(world.people(4, 1 + 20 * i), i + 1);
      await world.games.settled();
    }
    await world.advance(MINUTE);
    const tried = failing(3, () => Promise.reject(LIMITED));
    await reword(world, 'Only {game}');
    expect(tried.count).toBe(3);
    expect(bodies(world, 'terraria')[0]).toContain('Only');
    tried.stop();
    await world.advance(11 * MINUTE);
    for (const name of all) expect(bodies(world, name)[0]).toContain('Only');
  });

  it('does not repeat a refused edit whenever someone joins, only after a change by an admin', async () => {
    world = await withPlayers([4]);
    const tried = failing(1, () =>
      Promise.resolve({ ok: false as const, failure: { kind: 'forbidden' as const } }),
    );
    for (let i = 0; i < 5; i++) {
      await world.plays([world.person(20 + i)]);
      await world.advance(16 * MINUTE);
    }
    expect(tried.count).toBe(1);
    await reword(world, 'Only {game}');
    expect(tried.count).toBe(2);
    tried.stop();
    await world.advance(25 * 60 * MINUTE);
    await world.daily();
    expect(bodies(world, 'factorio')[0]).toContain('Only');
  });

  it('looks for a deleted message once, not whenever someone joins', async () => {
    world = await withPlayers([4]);
    world.channel('factorio').messages.length = 0;
    for (let i = 0; i < 4; i++) {
      await world.plays([world.person(20 + i)]);
      await world.advance(16 * MINUTE);
    }
    expect(world.discord.calls('findIntroduction').length).toBeLessThanOrEqual(1);
    expect(bodies(world, 'factorio')).toEqual([]);
  });

  it('is not posted twice when a game is tracked again', async () => {
    world = await withPlayers([4]);
    await world.act((g) => g.ignore(GUILD, 1));
    await world.act((g) => g.addGame({ guildId: GUILD, catalogueId: 1, name: 'Factorio' }));
    await world.advance(16 * MINUTE);
    expect(bodies(world, 'factorio')).toHaveLength(1);
  });

  it('stops in the middle when changes to channels are held', async () => {
    world = await withPlayers([4, 4, 4]);
    const real = world.discord.editMessage.bind(world.discord);
    const now = world.now.bind(world);
    let edited = 0;
    world.discord.editMessage = async (...args) => {
      edited += 1;
      world.flags = { [RUNTIME_FLAGS.HOLD]: true };
      world.now = () => new Date(now().getTime() + MINUTE);
      return real(...args);
    };
    await reword(world, 'Only {game}');
    expect(edited).toBe(1);
  });

  it('tells the directory when an admin changes how people are added', async () => {
    world = await withPlayers([4]);
    let told = 0;
    world.games.onChanged(() => (told += 1));
    await world.settings.change(GUILD, { autoJoin: false });
    world.games.updateIntroductions(GUILD);
    expect(told).toBe(1);
  });

  it('waits while changes to channels are held, and catches up afterwards', async () => {
    world = await withPlayers([4], { [RUNTIME_FLAGS.HOLD]: true });
    await reword(world, 'Later');
    expect(edits(world)).toBe(0);
    world.flags = {};
    await world.advance(MINUTE);
    await world.daily();
    expect(bodies(world, 'factorio')[0]).toContain('Later');
  });

  it(
    'is updated in the end wherever the bot stops',
    async () => {
      const calls = await everywhere(
        () => withPlayers([4, 4]),
        (w) => reword(w, 'Only {game}'),
        async (w, at) => {
          // Killed before the setting was saved, so nothing had to change.
          const saved = (await w.readSettings()).introText !== null;
          await goOn(w);
          for (const name of ['factorio', 'rust']) {
            const text = saved ? 'Only' : 'Welcome to the';
            expect(bodies(w, name), at).toEqual([expect.stringContaining(text)]);
          }
        },
      );
      expect(calls).toBeGreaterThan(5);
    },
    LONG,
  );
});

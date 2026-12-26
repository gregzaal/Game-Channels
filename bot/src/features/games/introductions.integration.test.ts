import { RUNTIME_FLAGS } from '@game-channels/core';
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
  const { withPlayers } = crashWorlds();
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
    await world.advance(2 * MINUTE);
    expect(bodies(world, 'factorio')[0]).toContain('There are `6` players here.');
    expect(edits(world)).toBe(before + 1);
    await world.act((g) => g.leave({ guildId: GUILD, userId: world.person(9) }, 1));
    await world.advance(2 * MINUTE);
    expect(bodies(world, 'factorio')[0]).toContain('There are `5` players here.');
    expect(edits(world)).toBe(before + 2);
    expect(bodies(world, 'rust')[0]).toContain('There are `4` players here.');
  });

  it('edits nothing for people who come and go where the text does not say how many', async () => {
    world = await withPlayers([4]);
    await reword(world, 'Only {game}');
    const before = edits(world);
    await world.plays([world.person(9)]);
    await world.advance(2 * MINUTE);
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

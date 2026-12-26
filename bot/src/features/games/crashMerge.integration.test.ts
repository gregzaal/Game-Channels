import { describe, expect, it } from 'vitest';
import { crashWorlds, AFTER, LONG, goOn, expectHealthy, everywhere, GUILD } from './testUtils.js';

const HOUR = 60 * 60_000;

/** The bot is killed at every call it makes, and started again. The end is always the same. */
describe('stopping anywhere while an archive is undone or games are merged', () => {
  const { withPlayers, large } = crashWorlds();

  it(
    'while an archive is undone at every point',
    async () => {
      let undone: Promise<{ result: string }> | undefined;
      await everywhere(
        large,
        (world) => world.act((g) => g.archive(GUILD, 1)),
        async (world, at) => {
          const { result } = await undone!;
          await world.advance(HOUR);
          await world.daily();
          await expectHealthy(world, at);
          expect((await world.game()).state, at).toBe(result === 'undone' ? 'active' : 'archived');
          expect(world.viewers('factorio'), at).toEqual(world.people(7));
        },
        ['before'],
        (world, n) =>
          world.during(n, () => {
            undone = world.act((g) => g.undoManage(GUILD, 1));
          }),
      );
    },
    LONG,
  );

  it(
    'while two games are merged',
    async () => {
      await everywhere(
        () => withPlayers([4, 4]),
        (world) => world.act((g) => g.merge(GUILD, 1, 2, 'archive')),
        async (world, at) => {
          const recorded = (await world.game(1)).state !== 'active';
          await goOn(world);
          await expectHealthy(world, at);
          const both = [...world.people(4), ...world.people(4, 21)];
          expect(world.viewers('rust'), at).toEqual(recorded ? both : world.people(4, 21));
          expect((await world.game(1)).state, at).toBe(recorded ? 'archived' : 'active');
        },
        AFTER,
      );
    },
    LONG,
  );
});

import { describe, expect, it } from 'vitest';
import { crashWorlds, AFTER, LONG, goOn, expectHealthy, everywhere, GUILD } from './testUtils.js';

const MINUTE = 60_000;

/** The bot is killed at every call it makes, and started again. The end is always the same. */
describe('stopping anywhere while a game is archived or restored', () => {
  const { withPlayers, large } = crashWorlds();

  it(
    'while a game with a role is archived',
    async () => {
      await everywhere(
        large,
        (world) => world.act((g) => g.archive(GUILD, 1)),
        async (world, at) => {
          const recorded = (await world.game()).state !== 'active';
          await goOn(world);
          await expectHealthy(world, at);
          expect((await world.game()).state, at).toBe(recorded ? 'archived' : 'active');
          expect(world.viewers('factorio'), at).toEqual(world.people(7));
        },
        AFTER,
      );
    },
    LONG,
  );

  it(
    'while a game is restored',
    async () => {
      const calls = await everywhere(
        async () => {
          const world = await withPlayers([4, 4]);
          await world.act((g) => g.archive(GUILD, 1));
          await world.advance(MINUTE);
          return world;
        },
        (world) => world.act((g) => g.restore(GUILD, 1)),
        async (world, at) => {
          const recorded = (await world.game()).state !== 'archived';
          await goOn(world);
          await expectHealthy(world, at);
          expect((await world.game()).state, at).toBe(recorded ? 'active' : 'archived');
          expect(world.viewers('factorio'), at).toEqual(world.people(4));
          expect(world.categories().length, at).toBe(recorded ? 1 : 2);
        },
      );
      expect(calls).toBeGreaterThan(20);
    },
    LONG,
  );
});

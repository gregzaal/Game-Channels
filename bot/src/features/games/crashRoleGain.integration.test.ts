import { describe, expect, it } from 'vitest';
import { crashWorlds, AFTER, LONG, SMALL, goOn, expectHealthy, everywhere } from './testUtils.js';

const HOUR = 60 * 60_000;

/** The bot is killed at every call it makes, and started again. The end is always the same. */
describe('stopping anywhere while a game gets a role', () => {
  const { withPlayers } = crashWorlds();

  it(
    'while a game gets a role',
    async () => {
      const calls = await everywhere(
        () => withPlayers([4], SMALL),
        (world) => world.plays(world.people(3, 5)),
        async (world, at) => {
          await goOn(world);
          // A sighting that was never recorded comes again.
          await world.plays(world.people(3, 5));
          await world.advance(HOUR);
          await expectHealthy(world, at);
          expect((await world.game()).accessMode, at).toBe('role');
          expect(world.viewers('factorio'), at).toEqual(world.people(7));
        },
        AFTER,
      );
      expect(calls).toBeGreaterThan(40);
    },
    LONG,
  );

  it(
    'while a game gets a role, and people come and go at every point',
    async () => {
      let answers: Promise<{ result: string }[]> | undefined;
      await everywhere(
        () => withPlayers([4], SMALL),
        (world) => world.plays(world.people(4, 5)),
        async (world, at) => {
          const [left, joined] = await answers!;
          await world.advance(HOUR);
          await expectHealthy(world, at);
          const viewers = world.viewers('factorio');
          expect(viewers.includes(world.person(9)), at).toBe(joined!.result !== 'failed');
          if (left!.result === 'left') expect(viewers.includes(world.person(1)), at).toBe(false);
        },
        ['before'],
        (world, n) =>
          world.during(n, () => {
            answers = Promise.all([world.leave(world.person(1)), world.join(world.person(9))]);
          }),
      );
    },
    LONG,
  );
});

import { describe, expect, it } from 'vitest';
import { crashWorlds, AFTER, LONG, goOn, expectHealthy, everywhere, GUILD } from './testUtils.js';

const HOUR = 60 * 60_000;
const MINUTE = 60_000;

/** The bot is killed at every call it makes, and started again. The end is always the same. */
describe('stopping anywhere while a game gives up its role', () => {
  const { large } = crashWorlds();

  it(
    'while a game gives up its role',
    async () => {
      await everywhere(
        async () => {
          const world = await large();
          for (const id of world.people(4)) await world.leave(id);
          await world.advance(MINUTE);
          return world;
        },
        (world) => world.games.reconcile(GUILD, 'daily'),
        async (world, at) => {
          await goOn(world);
          await world.daily();
          await expectHealthy(world, at);
          expect(await world.game(), at).toMatchObject({ accessMode: 'direct', roleId: null });
          expect(world.viewers('factorio'), at).toEqual(world.people(3, 5));
        },
        AFTER,
      );
    },
    LONG,
  );

  it(
    'while a game gives up its role, and people come and go at every point',
    async () => {
      let answers: Promise<unknown> | undefined;
      await everywhere(
        async () => {
          const world = await large();
          for (const id of world.people(4)) await world.leave(id);
          await world.advance(MINUTE);
          return world;
        },
        (world) => world.games.reconcile(GUILD, 'daily'),
        async (world, at) => {
          await answers;
          await world.advance(HOUR);
          await expectHealthy(world, at);
          const viewers = world.viewers('factorio');
          expect(viewers, at).toContain(world.person(9));
          expect(viewers, at).not.toContain(world.person(5));
        },
        ['before'],
        (world, n) =>
          world.during(n, () => {
            answers = Promise.all([world.leave(world.person(5)), world.join(world.person(9))]);
          }),
      );
    },
    LONG,
  );
});

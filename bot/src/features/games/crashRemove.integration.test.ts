import { describe, expect, it } from 'vitest';
import { RUNTIME_FLAGS } from '@game-channels/core';
import { crashWorlds, AFTER, LONG, goOn, expectHealthy, everywhere, GUILD } from './testUtils.js';

const DAY = 24 * 60 * 60_000;
const MINUTE = 60_000;

/** The bot is killed at every call it makes, and started again. The end is always the same. */
describe('stopping anywhere while a merge is undone or a game goes', () => {
  const { withPlayers, large } = crashWorlds();

  it(
    'while a merge is undone',
    async () => {
      await everywhere(
        async () => {
          const world = await withPlayers([4, 4]);
          await world.act((g) => g.merge(GUILD, 1, 2, 'archive'));
          await world.advance(MINUTE);
          return world;
        },
        (world) => world.act((g) => g.undoManage(GUILD, 1)),
        async (world, at) => {
          const recorded = (await world.game(1)).state !== 'archived';
          await goOn(world);
          await expectHealthy(world, at);
          const both = [...world.people(4), ...world.people(4, 21)];
          expect(world.viewers('rust'), at).toEqual(recorded ? world.people(4, 21) : both);
          expect(world.viewers('factorio'), at).toEqual(world.people(4));
          // Nobody is kept out of a game that they never left themselves.
          const rows = await world.repos.memberships.ofGame(2);
          expect(
            rows.filter((r) => r.state === 'left'),
            at,
          ).toEqual([]);
        },
        AFTER,
      );
    },
    LONG,
  );

  it(
    'while a game with a role is deleted',
    async () => {
      await everywhere(
        large,
        (world) => world.act((g) => g.deleteGame(GUILD, 1)),
        async (world, at) => {
          const recorded = (await world.repos.games.get(GUILD, 1))?.state !== 'active';
          await goOn(world);
          await expectHealthy(world, at);
          expect(world.texts().length, at).toBe(recorded ? 0 : 1);
          expect(world.guild.channels.size, at).toBe(recorded ? 0 : 2);
        },
      );
    },
    LONG,
  );

  it(
    'while a channel that nobody used is removed',
    async () => {
      await everywhere(
        async () => {
          const world = await withPlayers([4, 4], { [RUNTIME_FLAGS.HOLD]: true });
          await world.settings.change(GUILD, { quietDays: 30 });
          await world.advance(40 * DAY);
          await world.plays(world.people(4, 21), 2);
          await world.games.settled();
          // What was read of the flags is kept for five seconds.
          world.flags = {};
          await world.advance(6000);
          return world;
        },
        (world) => world.games.reconcile(GUILD, 'daily'),
        async (world, at) => {
          await goOn(world);
          await world.daily();
          await expectHealthy(world, at);
          expect(await world.game(1), at).toMatchObject({ state: 'dormant', channelId: null });
          expect(
            world.texts().map((c) => c.name),
            at,
          ).toEqual(['rust']);
        },
        AFTER,
      );
    },
    LONG,
  );
});

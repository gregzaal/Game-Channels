import { describe, expect, it } from 'vitest';
import { RUNTIME_FLAGS } from '@game-channels/core';
import {
  crashWorlds,
  AFTER,
  LONG,
  SMALL,
  goOn,
  expectHealthy,
  everywhere,
  GUILD,
  type World,
} from './testUtils.js';

const HOUR = 60 * 60_000;
const MINUTE = 60_000;
const sorted = (ids: Iterable<string>): string[] => [...ids].sort();

/** The bot is killed at every call it makes, and started again. The end is always the same. */
describe('stopping anywhere with threads', () => {
  const { create } = crashWorlds();

  /** Four channels, which is all there may be. */
  const fullServer = async (): Promise<World> => {
    const world = await create();
    world.flags = {
      ...SMALL,
      [RUNTIME_FLAGS.THREADS_FROM]: 4,
      [RUNTIME_FLAGS.CHANNELS_BELOW]: 3,
    };
    await world.directory();
    world.publicChannels.add(
      world.guild.byHand(() => world.guild.createChannel({ kind: 'text', name: 'own' })).id,
    );
    await world.plays(world.people(4));
    await world.games.settled();
    world.leaks.length = 0;
    return world;
  };

  it(
    'while a thread is opened',
    async () => {
      await everywhere(
        async () => {
          const world = await fullServer();
          await world.plays(world.people(4, 21), 2, true);
          return world;
        },
        (world) => world.plays([world.person(21)], 2),
        async (world, at) => {
          await goOn(world);
          await world.plays([world.person(21)], 2);
          await world.advance(HOUR);
          await expectHealthy(world, at);
          expect(world.guild.threads.size, at).toBe(1);
          const [thread] = [...world.guild.threads.values()];
          expect(sorted(thread!.members), at).toEqual(world.people(4, 21));
          // Each join and leave stays visible in it, so there is one per person.
          expect(thread!.lines, at).toHaveLength(4);
          expect(thread!.messages, at).toHaveLength(1);
        },
      );
    },
    LONG,
  );

  it(
    'while a thread moves into a channel',
    async () => {
      await everywhere(
        async () => {
          const world = await fullServer();
          await world.plays(world.people(4, 21), 2);
          await world.advance(MINUTE);
          world.flags = {
            ...world.flags,
            [RUNTIME_FLAGS.THREADS_FROM]: 9,
            [RUNTIME_FLAGS.CHANNELS_BELOW]: 8,
          };
          await world.advance(MINUTE);
          return world;
        },
        (world) => world.games.reconcile(GUILD, 'daily'),
        async (world, at) => {
          await goOn(world);
          await world.daily();
          await expectHealthy(world, at);
          const game = await world.game(2);
          expect(game, at).toMatchObject({ accessMode: 'direct', state: 'active' });
          expect(world.viewers('rust'), at).toEqual(world.people(4, 21));
          const thread = world.guild.thread(game.threadId!);
          expect(thread, at).toMatchObject({ archived: true, locked: true });
          // The introduction and the link.
          expect(thread.messages, at).toHaveLength(2);
          expect(world.channel('rust').messages, at).toHaveLength(1);
        },
        AFTER,
      );
    },
    LONG,
  );
});

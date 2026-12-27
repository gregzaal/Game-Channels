import { describe, expect, it } from 'vitest';
import {
  AFTER,
  crashWorlds,
  everywhere,
  expectHealthy,
  goOn,
  GUILD,
  LONG,
  SMALL,
  type World,
} from './testUtils.js';

const MINUTE = 60_000;

/** The bot is killed at every call it makes, and started again. The end is always the same. */
describe('stopping anywhere while a channel that someone deleted is noticed', () => {
  const { create, large } = crashWorlds();

  const deleteByHand = (world: World, name = 'factorio'): void =>
    world.guild.byHand(() => world.guild.deleteChannel(world.channel(name).id));
  const card = async (world: World) => (await world.games.status(GUILD)).problems[0];
  const answer = async (world: World, choice: 'recreate' | 'stop') => {
    const { id } = (await world.repos.updates.findOpen(GUILD, 'problem', 'guild_game:1'))!;
    const input = { guildId: GUILD, updateId: id, choice, byUserId: '1' };
    return world.act((g) => g.resolveRemoved(input));
  };

  /** An archive has a role when too many people are  /** An archive has a role when too many people are in it to do without. */
  const archiveWithRole = async (by: 'quiet' | 'person' = 'person'): Promise<World> => {
    const world = await large();
    await world.repos.games.update(1, {
      state: 'archived',
      archivedAt: new Date(0),
      preArchive: { by, categoryId: null, overwrites: [] },
    });
    return world;
  };

  it(
    'asks about a game with a role',
    async () => {
      await everywhere(
        large,
        async (world) => {
          deleteByHand(world);
          await world.advance(MINUTE);
        },
        async (world, at) => {
          await goOn(world);
          expect((await world.game()).state, at).toBe('removed');
          expect((await card(world))?.text, at).toContain('was deleted');
          await expectHealthy(world, at);
          await answer(world, 'recreate');
          await goOn(world);
          expect(world.viewers('factorio'), at).toEqual(world.people(7));
          await expectHealthy(world, at);
        },
      );
    },
    LONG,
  );

  it(
    'takes the role of an archive along wherever the bot stops',
    async () => {
      await everywhere(
        () => archiveWithRole(),
        async (world) => {
          deleteByHand(world);
          await world.advance(MINUTE);
        },
        async (world, at) => {
          await goOn(world);
          expect(
            [...world.guild.roleInfo.values()].map((r) => r.name),
            at,
          ).not.toContain('Factorio');
          expect(await world.game(), at).toMatchObject({ state: 'removed', roleId: null });
          await expectHealthy(world, at);
        },
      );
    },
    LONG,
  );

  it(
    'can go at any moment while its game gets a role',
    async () => {
      await everywhere(
        async () => {
          const world = await create();
          world.flags = SMALL;
          await world.plays(world.people(5));
          await world.advance(MINUTE);
          return world;
        },
        async (world) => {
          await world.plays(world.people(2, 10));
          await world.advance(MINUTE);
        },
        async (world, at) => {
          await world.advance(MINUTE);
          await goOn(world);
          expect(world.texts(), at).toEqual([]);
          expect((await world.game()).state, at).toBe('removed');
          expect((await card(world))?.text, at).toContain('was deleted');
          expect(await world.repos.operations.running(GUILD), at).toEqual([]);
          await answer(world, 'recreate');
          await goOn(world);
          const people = [...world.people(5), ...world.people(2, 10)].sort();
          expect(world.viewers('factorio'), at).toEqual(people);
          await expectHealthy(world, at);
        },
        AFTER,
        (world, n) => world.during(n, () => deleteByHand(world)),
      );
    },
    LONG,
  );
});

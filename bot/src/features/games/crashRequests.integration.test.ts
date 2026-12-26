import { describe, expect, it } from 'vitest';
import { AFTER, crashWorlds, everywhere, goOn, GUILD, LONG, type World } from './testUtils.js';

const MINUTE = 60_000;
const ADMIN = '100000000000000009';

/** The bot is killed at every call it makes, and started again. The end is always the same. */
describe('stopping anywhere while a request is made or answered', () => {
  const { create } = crashWorlds();

  const ask = (world: World, id: number) =>
    world.act((g) =>
      g.ask({ guildId: GUILD, userId: world.person(id) }, { catalogueId: 1, name: 'Factorio' }),
    );
  const card = async (world: World) =>
    (await world.repos.updates.latestAbout(GUILD, 'create', 'game:1'))!;
  const answer = async (world: World, action: 'create' | 'later') => {
    const { id } = await card(world);
    return world.act((g) => g.resolveSuggestion(GUILD, id, { action }, ADMIN));
  };
  const cardText = (world: World): string => {
    const { messages } = world.channel('updates');
    expect(messages).toHaveLength(1);
    return JSON.stringify(messages[0]!.body);
  };
  const empty = async (): Promise<World> => {
    const world = await create();
    await world.updatesChannel();
    return world;
  };
  const twoAsked = async (): Promise<World> => {
    const world = await empty();
    await ask(world, 1);
    await ask(world, 2);
    return world;
  };
  /** Everyone who asked is in, and was told once or never. */
  const expectAdded = async (world: World, at: string, players: string[] = []): Promise<number> => {
    const people = world.people(2);
    expect(world.viewers('factorio'), at).toEqual([...people, ...players]);
    expect(await world.repos.operations.running(GUILD), at).toEqual([]);
    const pings = world
      .channel('factorio')
      .messages.map((m) => (m.body as { allowedMentions?: { users?: string[] } }).allowedMentions)
      .flatMap((m) => (m?.users?.length ? [m.users] : []));
    expect([[], [people]], at).toContainEqual(pings);
    expect((await card(world)).state, at).toBe('accepted');
    return pings.length;
  };

  it(
    'while someone asks',
    async () => {
      await everywhere(
        empty,
        (world) => ask(world, 1),
        async (world, at) => {
          await goOn(world);
          expect(['sent', 'again'], at).toContain((await ask(world, 1)).result);
          await world.advance(MINUTE);
          expect(cardText(world), at).toContain(`<@${world.person(1)}> asked for it`);
        },
      );
    },
    LONG,
  );

  it(
    'while an admin accepts',
    async () => {
      let told = 0;
      const calls = await everywhere(
        twoAsked,
        async (world) => {
          await answer(world, 'create');
          await world.advance(5 * MINUTE);
        },
        async (world, at) => {
          await goOn(world);
          // Stopped before it was recorded, the card can be pressed again.
          if ((await card(world)).state === 'open') await answer(world, 'create');
          await world.advance(5 * MINUTE);
          told += await expectAdded(world, at);
          expect(cardText(world), at).toMatch(
            // Without a name when it was stopped before the answer was saved.
            /created\*\*( by .*2 people who asked were|\. Everyone who asked was) added/,
          );
        },
        AFTER,
      );
      // Only a stop around the message itself may lose it.
      expect(told).toBeGreaterThanOrEqual(calls - 2);
    },
    LONG,
  );

  it(
    'while an archived game is brought back for them',
    async () => {
      const archived = async (): Promise<World> => {
        const world = await empty();
        await world.plays(world.people(4, 10));
        await world.advance(5 * MINUTE);
        await world.act((g) => g.archive(GUILD, 1));
        await world.advance(5 * MINUTE);
        await ask(world, 1);
        await ask(world, 2);
        return world;
      };
      await everywhere(
        archived,
        async (world) => {
          await answer(world, 'create');
          await world.advance(5 * MINUTE);
        },
        async (world, at) => {
          await goOn(world);
          if ((await card(world)).state === 'open') await answer(world, 'create');
          await world.advance(5 * MINUTE);
          expect((await world.game()).state, at).toBe('active');
          await expectAdded(world, at, world.people(4, 10));
        },
        AFTER,
      );
    },
    LONG,
  );

  it(
    'while enough people play it',
    async () => {
      await everywhere(
        twoAsked,
        async (world) => {
          await world.plays(world.people(4, 10));
          await world.advance(5 * MINUTE);
        },
        async (world, at) => {
          await goOn(world);
          await world.plays(world.people(4, 10));
          await world.advance(5 * MINUTE);
          await expectAdded(world, at, world.people(4, 10));
          expect(cardText(world), at).toContain('Everyone who asked was added.');
        },
        AFTER,
      );
    },
    LONG,
  );

  it(
    'while it is added to another game',
    async () => {
      const players = (world: World) => world.people(4, 10);
      const intoId = async (world: World) => (await world.repos.games.matching(GUILD, 2))!.id;
      const merge = async (world: World) => {
        const { id } = await card(world);
        const choice = { action: 'merge', intoId: await intoId(world) } as const;
        return world.act((g) => g.resolveSuggestion(GUILD, id, choice, ADMIN));
      };
      await everywhere(
        async () => {
          const world = await empty();
          await world.plays(players(world), 2);
          await world.advance(5 * MINUTE);
          await ask(world, 1);
          await ask(world, 2);
          return world;
        },
        merge,
        async (world, at) => {
          await goOn(world);
          if ((await card(world)).state === 'open') await merge(world);
          await world.advance(5 * MINUTE);
          expect(world.viewers('rust'), at).toEqual([...world.people(2), ...players(world)]);
          expect((await card(world)).state, at).toBe('accepted');
          expect(JSON.stringify(world.channel('rust').messages), at).not.toContain('asked for');
        },
        AFTER,
      );
    },
    LONG,
  );

  it(
    'while an admin says not now',
    async () => {
      await everywhere(
        twoAsked,
        (world) => answer(world, 'later'),
        async (world, at) => {
          await goOn(world);
          if ((await card(world)).state === 'open') await answer(world, 'later');
          expect((await ask(world, 1)).result, at).toBe('wait');
          const { id } = await card(world);
          await world.act((g) => g.undoSuggestion(GUILD, id, ADMIN));
          expect((await ask(world, 1)).result, at).toBe('again');
          // Counted once, so the next one is the first again.
          expect(await answer(world, 'later'), at).toMatchObject({
            refused: [{ days: 7 }, { days: 7 }],
          });
        },
      );
    },
    LONG,
  );
});

import { describe, expect, it } from 'vitest';
import { outage } from '../../test/fakeDiscord.js';
import {
  crashWorlds,
  LONG,
  seenAgain,
  expectTidy,
  everywhere,
  GUILD,
  type World,
} from './testUtils.js';

const HOUR = 60 * 60_000;
const WHEN = ['before', 'after'] as const;

/** The bot is killed at every call it makes, and started again. The end is always the same. */
describe('stopping anywhere while a channel is made or people come and go', () => {
  const { fourPlayers } = crashWorlds();

  const running = async (): Promise<World> => {
    const world = await fourPlayers();
    await seenAgain(world);
    await world.advance(HOUR);
    return world;
  };

  it(
    'while a channel is created',
    async () => {
      const calls = await everywhere(fourPlayers, seenAgain, async (world, at) => {
        await world.restart();
        // A crash before anything was recorded leaves the next sighting to start it.
        await seenAgain(world);
        await world.advance(HOUR);
        await expectTidy(world, at, ['factorio']);
        expect(world.viewers('factorio'), at).toEqual(world.people(4));
        expect(world.categories().length, at).toBe(1);
      });
      expect(calls).toBeGreaterThan(30);
    },
    LONG,
  );

  it(
    'while a channel is created, and people come and go as it resumes',
    async () => {
      await everywhere(fourPlayers, seenAgain, async (world, at) => {
        const [first, , third] = world.people(4);
        const late = world.person(9);
        world.games.stop();
        world.start();
        const leaving = world.leave(first!);
        world.guild.people.delete(third!);
        world.games.onGuildReady(GUILD);
        world.games.onMemberLeft(GUILD, third!);
        const joining = world.join(late);
        await seenAgain(world);
        const [left, joined] = await Promise.all([leaving, joining]);
        await world.advance(HOUR);
        if ((await world.repos.games.list(GUILD)).length === 0) {
          // Nothing was recorded yet, and three players aren't enough.
          await expectTidy(world, at, []);
          return;
        }
        await expectTidy(world, at, ['factorio']);
        const viewers = world.viewers('factorio');
        expect(viewers.includes(late), at).toBe(
          joined.result === 'joined' || joined.result === 'soon',
        );
        // Someone who was never in it had nothing to leave.
        if (left.result === 'left') expect(viewers.includes(first!), at).toBe(false);
        expect(
          world.guild.overwritesOf(world.channel('factorio').id).map((o) => o.id),
        ).not.toContain(third);
      });
    },
    LONG,
  );

  it(
    'without a crash, and people come and go at every point',
    async () => {
      let answers: Promise<{ result: string }[]>;
      await everywhere(
        fourPlayers,
        seenAgain,
        async (world, at) => {
          const [left, joined] = await answers;
          await world.advance(HOUR);
          await expectTidy(world, at, ['factorio']);
          const viewers = world.viewers('factorio');
          expect(viewers.includes(world.person(9)), at).toBe(joined!.result !== 'unknown_game');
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

  it(
    'while Discord fails once, before or after doing what was asked',
    async () => {
      const rehearsal = await fourPlayers();
      await seenAgain(rehearsal);
      await rehearsal.games.settled();
      const calls = rehearsal.discord.log.length;
      expect(calls).toBe(3);
      for (let n = 1; n <= calls; n++) {
        for (const when of WHEN) {
          const world = await fourPlayers();
          world.discord.fault = (_, i) => (i === n ? { when, error: outage() } : undefined);
          await seenAgain(world);
          await world.advance(HOUR);
          const at = `${when} request ${n}`;
          await expectTidy(world, at, ['factorio']);
          expect(world.viewers('factorio'), at).toEqual(world.people(4));
          expect(world.categories().length, at).toBe(1);
          expect(world.leaks, at).toEqual([]);
          world.games.stop();
        }
      }
    },
    LONG,
  );

  it(
    'while someone joins or leaves',
    async () => {
      for (const action of ['join', 'leave'] as const) {
        await everywhere(
          running,
          (world) => world[action](world.person(action === 'join' ? 9 : 1)),
          async (world, at) => {
            const id = world.person(action === 'join' ? 9 : 1);
            const wanted = await world.state(id);
            await world.restart();
            await world.advance(HOUR);
            await expectTidy(world, at, ['factorio']);
            const sees = world.viewers('factorio').includes(id);
            // What was recorded before the crash is what happens.
            expect(sees, at).toBe(wanted === 'joining' || wanted === 'joined');
          },
        );
      }
    },
    LONG,
  );

  it(
    'while someone leaves the server',
    async () => {
      await everywhere(
        running,
        async (world) => {
          world.guild.people.delete('200000000000000001');
          world.games.onMemberLeft(GUILD, '200000000000000001');
        },
        async (world, at) => {
          const id = '200000000000000001';
          world.guild.people.delete(id);
          await world.restart();
          // At the latest the daily pass notices.
          await world.games.reconcile(GUILD, 'daily');
          await world.advance(HOUR);
          const { channels } = world.guild;
          const factorio = [...channels.values()].find((c) => c.name === 'factorio')!;
          expect(factorio.overwrites.has(id), at).toBe(false);
          expect(await world.repos.memberships.ofPerson(GUILD, id), at).toEqual([]);
        },
      );
    },
    LONG,
  );
});

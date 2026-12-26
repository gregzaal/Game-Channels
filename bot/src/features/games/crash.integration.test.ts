import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gameSortKey, type Database } from '@game-channels/core';
import { outage } from '../../test/fakeDiscord.js';
import { startPostgres, type PgTestEnv } from '../../test/pgContainer.js';
import { GUILD, World } from './testUtils.js';

const HOUR = 60 * 60_000;
const WHEN = ['before', 'after'] as const;
/** For the long ones. After one call is the same moment as before the next. */
const AFTER = ['after'] as const;

/**
 * The bot is killed at every single call it makes to the database or to Discord, before the
 * call and after it, and started again. The end is always the same.
 */
describe('stopping anywhere', () => {
  let env: PgTestEnv;
  let db: Database;
  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
  });
  afterAll(async () => env?.stop());

  /** Runs `check` for every call that `act` makes until nothing is left to interrupt. */
  async function everywhere(
    prepare: () => Promise<World>,
    act: (world: World) => Promise<unknown>,
    check: (world: World, at: string) => Promise<void>,
    modes: readonly ('before' | 'after')[] = WHEN,
    interrupt: (world: World, n: number, when: 'before' | 'after') => void = (w, n, when) =>
      w.crash(n, when),
  ): Promise<number> {
    const rehearsal = await prepare();
    const start = rehearsal.callCount;
    await act(rehearsal);
    await rehearsal.games.settled();
    const calls = rehearsal.callCount - start;
    rehearsal.games.stop();
    expect(rehearsal.complaints).toEqual([]);
    for (let n = 1; n <= calls; n++) {
      for (const when of modes) {
        const world = await prepare();
        interrupt(world, n, when);
        await act(world).catch(() => undefined);
        await world.games.settled();
        const at = `${when} call ${n} of ${calls}`;
        await check(world, at);
        expect(world.leaks, at).toEqual([]);
        world.games.stop();
        await world.games.settled();
      }
    }
    return calls;
  }

  /** What must hold however it was interrupted. */
  async function expectTidy(world: World, at: string, names: string[]): Promise<void> {
    expect(
      world
        .texts()
        .map((c) => c.name)
        .sort(),
      at,
    ).toEqual(names);
    const games = await world.repos.games.list(GUILD);
    expect(
      games.map((g) => g.state).filter((s) => s !== 'active'),
      at,
    ).toEqual([]);
    expect(new Set(games.map((g) => g.channelId)), at).toEqual(
      new Set(world.texts().map((c) => c.id)),
    );
    expect(await world.repos.operations.running(GUILD), at).toEqual([]);
    for (const channel of world.texts()) {
      expect(channel.messages.length, `${at}: introductions in ${channel.name}`).toBe(1);
      const game = games.find((g) => g.channelId === channel.id)!;
      const rows = await world.repos.memberships.ofGame(game.id);
      expect(
        rows.filter((m) => m.state === 'joining' || m.state === 'leaving'),
        at,
      ).toEqual([]);
      expect(world.viewers(channel.name), at).toEqual(
        rows
          .filter((m) => m.state === 'joined')
          .map((m) => m.userId)
          .sort(),
      );
    }
  }

  const fourPlayers = async (): Promise<World> => {
    const world = await World.create(db);
    await world.plays(world.people(4), 1, true);
    return world;
  };
  const seenAgain = (world: World): Promise<void> => world.plays([world.person(1)]);

  it('while a channel is created', async () => {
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
  }, 600_000);

  it('while a channel is created, and people come and go as it resumes', async () => {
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
      expect(world.guild.overwritesOf(world.channel('factorio').id).map((o) => o.id)).not.toContain(
        third,
      );
    });
  }, 600_000);

  it('without a crash, and people come and go at every point', async () => {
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
  }, 600_000);

  it('while Discord fails once, before or after doing what was asked', async () => {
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
  }, 600_000);

  it('while an admin switches the bot on', async () => {
    const prepare = async (): Promise<World> => {
      const world = await World.create(db, { settings: { enabled: false, switchedOnAt: null } });
      await world.plays(world.people(2), 1, true);
      await world.plays(world.people(1), 2, true);
      return world;
    };
    const press = (world: World) =>
      world.act((g) => g.switchOn({ guildId: GUILD, catalogueIds: [1, 2, 3] }));
    await everywhere(
      prepare,
      press,
      async (world, at) => {
        await world.restart();
        // Whoever got an error presses it again.
        await press(world);
        await world.advance(HOUR);
        await expectTidy(world, at, ['celeste', 'factorio', 'rust']);
        expect(world.viewers('factorio'), at).toEqual(world.people(2));
        expect(world.viewers('rust'), at).toEqual(world.people(1));
        expect(world.categories().length, at).toBe(1);
      },
      AFTER,
    );
  }, 600_000);

  /** A server whose category is full: 44 channels of a person and 6 games of the bot. */
  const fullCategory = async (): Promise<World> => {
    const names = ['Ab', 'Dota', 'Go', 'Kart', 'Pong', 'Zork'];
    const world = await World.create(db, { games: ['Myst', ...names] });
    const { guild, repos } = world;
    const category = guild.createChannel({ kind: 'category', name: 'Games' });
    await repos.resources.put({
      guildId: GUILD,
      kind: 'games_category',
      ordinal: 0,
      discordId: category.id,
      name: 'Games',
      rangeStart: null,
    });
    for (let i = 0; i < 44; i++) {
      const own = guild.createChannel({ kind: 'text', name: `own-${i}`, parentId: category.id });
      world.publicChannels.add(own.id);
    }
    for (const [i, name] of names.entries()) {
      const result = await repos.games.create({
        guildId: GUILD,
        catalogueId: i + 2,
        name,
        source: 'auto',
        operation: () => ({ kind: 'create', step: 'x', idempotencyKey: name }),
      });
      if (!result.created) throw new Error('exists');
      await repos.operations.finish(result.operation.id, 'done');
      const channel = guild.createChannel({
        kind: 'text',
        name: name.toLowerCase(),
        parentId: category.id,
        overwrites: [
          { id: guild.botId, type: 1, allow: 1024n, deny: 0n },
          { id: GUILD, type: 0, allow: 0n, deny: 1024n },
        ],
      });
      channel.messages.push({ id: '1', authorId: guild.botId, body: null });
      await repos.games.update(result.game.id, {
        state: 'active',
        channelId: channel.id,
        channelName: channel.name,
        parentId: category.id,
        sortKey: gameSortKey(name),
      });
    }
    await world.plays(world.people(4), 1, true);
    world.leaks.length = 0;
    await world.advance(5_000);
    return world;
  };

  it('while a full category splits', async () => {
    const calls = await everywhere(
      fullCategory,
      seenAgain,
      async (world, at) => {
        await world.restart();
        await seenAgain(world);
        await world.advance(HOUR);
        const own = new Set([...world.publicChannels]);
        for (const id of own) world.guild.channels.delete(id);
        await expectTidy(world, at, ['ab', 'dota', 'go', 'kart', 'myst', 'pong', 'zork']);
        expect(world.categories().length, at).toBe(2);
        const games = await world.repos.games.list(GUILD);
        expect(
          games.every((g) => g.placedBy === 'bot'),
          at,
        ).toBe(true);
        // Names in the first category come before those in the second.
        const [low, high] = world.categories().map((c) =>
          world.guild
            .childrenOf(c.id)
            .map((x) => x.name)
            .sort(),
        );
        expect([...low!, ...high!], at).toEqual([...low!, ...high!].sort());
        expect(high!.length, at).toBeGreaterThan(0);
      },
      AFTER,
    );
    expect(calls).toBeGreaterThan(40);
  }, 600_000);

  const running = async (): Promise<World> => {
    const world = await fourPlayers();
    await seenAgain(world);
    await world.advance(HOUR);
    return world;
  };

  it('while someone joins or leaves', async () => {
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
  }, 600_000);

  it('while someone leaves the server', async () => {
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
  }, 600_000);
});

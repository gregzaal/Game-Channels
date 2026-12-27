import { describe, expect, it } from 'vitest';
import { gameSortKey } from '@game-channels/core';
import {
  crashWorlds,
  AFTER,
  LONG,
  seenAgain,
  expectTidy,
  everywhere,
  GUILD,
  type World,
} from './testUtils.js';

const HOUR = 60 * 60_000;

/** The bot is killed at every call it makes, and started again. The end is always the same. */
describe('stopping anywhere while many channels are made or moved', () => {
  const { create } = crashWorlds();

  /** A server whose category is full: 44 channels of a person and 6 games of the bot. */
  const fullCategory = async (): Promise<World> => {
    const names = ['Ab', 'Dota', 'Go', 'Kart', 'Pong', 'Zork'];
    const world = await create({ games: ['Myst', ...names] });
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

  it(
    'while an admin switches the bot on',
    async () => {
      const prepare = async (): Promise<World> => {
        const world = await create({ settings: { enabled: false, switchedOnAt: null } });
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
    },
    LONG,
  );

  it(
    'while a full category gets another beside it',
    async () => {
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
          // Only the new one is in the other category. Nothing that was there has moved.
          const [full, other] = world.categories().map((c) =>
            world.guild
              .childrenOf(c.id)
              .sort((a, b) => a.position - b.position)
              .map((x) => x.name),
          );
          expect(full, at).toEqual(['ab', 'dota', 'go', 'kart', 'pong', 'zork']);
          expect(other, at).toEqual(['myst']);
        },
        AFTER,
      );
      expect(calls).toBeGreaterThan(5);
    },
    LONG,
  );
});

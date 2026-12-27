import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RUNTIME_FLAGS, type Database } from '@game-channels/core';
import { startPostgres, type PgTestEnv } from '../../test/pgContainer.js';
import { expectHealthy, GUILD, World } from './testUtils.js';

const HOUR = 3_600_000;
/** Every limit within reach of a few games and people. */
const LIMITS = {
  [RUNTIME_FLAGS.ROLE_PROMOTE_AT]: 6,
  [RUNTIME_FLAGS.ROLE_DEMOTE_BELOW]: 4,
  [RUNTIME_FLAGS.DIRECT_PRESSURE_AT]: 8,
  [RUNTIME_FLAGS.DIRECT_MAX]: 14,
  // Room for two roles.
  [RUNTIME_FLAGS.ROLE_RESERVE]: 248,
  [RUNTIME_FLAGS.THREADS_FROM]: 10,
  [RUNTIME_FLAGS.CHANNELS_BELOW]: 9,
  [RUNTIME_FLAGS.CATEGORY_SIZE]: 3,
  [RUNTIME_FLAGS.AUTO_CREATES_PER_DAY]: 100,
};
const GAMES = [
  'Ark',
  'Braid',
  'Celeste',
  'Dota',
  'Elden Ring',
  'Factorio',
  'Gris',
  'Hades',
  'Inside',
];
const PEOPLE = 16;

/** The same numbers for the same seed, so a failure can be repeated. */
const numbers = (seed: number) => {
  let state = seed;
  return (below: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
};

describe('months in a small server, with every limit within reach', () => {
  let env: PgTestEnv;
  let db: Database;
  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
  });
  afterAll(async () => env?.stop());

  // Seeds that get to all of it: roles, a second category, a channel made again and one moved by hand.
  it.each([6, 7, 8, 10, 11, 14, 15, 16, 24])(
    'ends well, whatever happens (%i)',
    async (seed) => {
      const world = await World.create(db, { games: GAMES });
      world.flags = LIMITS;
      await world.directory();
      const next = numbers(seed);
      const mine = world.guild.byHand(() =>
        world.guild.createChannel({ kind: 'category', name: 'Mine' }),
      );
      const seen = { moved: 0, recreated: 0, role: 0, thread: 0, archived: 0, categories: 0 };
      const history: string[] = [];
      let made = 0;
      const theirs = (name: string) => {
        const { length } = world.leaks;
        const channel = world.guild.byHand(() =>
          world.guild.createChannel({ kind: 'text', name: `${name}-${++made}`, overwrites: [] }),
        );
        world.publicChannels.add(channel.id);
        world.leaks.length = length;
        return channel;
      };
      const own = theirs('own').id;
      world.guild.byHand(() => world.guild.editChannel(own, { parentId: mine.id }));
      const theirRole = (holder: string): string =>
        world.guild.byHand(() => {
          const role = world.guild.createRole(`Crew ${++made}`);
          world.guild.grantRole(holder, role);
          return role;
        });
      const step = async (): Promise<void> => {
        const game = 1 + next(GAMES.length);
        const who = world.person(1 + next(PEOPLE));
        const rows = await world.repos.games.list(GUILD);
        const some = rows[next(rows.length || 1)];
        const what = next(25);
        history.push(`${what}:${game}:${some?.id}`);
        if (what < 7 || !some) {
          return world.plays(world.people(2 + next(7), 1 + next(PEOPLE - 8)), game);
        }
        if (what < 9) return void (await world.join(who, some.id));
        if (what < 12) return void (await world.leave(who, some.id));
        if (what === 12) return void (await world.act((g) => g.archive(GUILD, some.id)));
        if (what === 13) return void (await world.act((g) => g.restore(GUILD, some.id)));
        if (what === 14) return void (await world.act((g) => g.undoManage(GUILD, some.id)));
        if (what === 15) {
          const into = rows[next(rows.length)]!;
          return void (await world.act((g) => g.merge(GUILD, some.id, into.id, 'archive')));
        }
        if (what === 16) return void (await world.act((g) => g.deleteGame(GUILD, some.id)));
        if (what === 17 && some.roleId && world.guild.roleInfo.has(some.roleId)) {
          return world.guild.byHand(() => world.guild.deleteRole(some.roleId!));
        }
        if (what === 18) return world.daily();
        if (what === 19) {
          // A channel, a role or both that a person made.
          const channel = next(3) > 0 ? theirs('club') : undefined;
          const roleId = !channel || next(2) === 0 ? theirRole(who) : undefined;
          return void (await world.act((g) =>
            g.addGame({
              guildId: GUILD,
              catalogueId: game,
              name: GAMES[game - 1]!,
              byUserId: who,
              ...(channel ? { channelId: channel.id } : {}),
              ...(roleId ? { roleId } : {}),
            }),
          ));
        }
        if (what === 20 || what === 21) {
          const matchNames = (await world.repos.games.matchesOf(GUILD, some.id)).map((m) => m.name);
          const change =
            what === 20
              ? { name: `${some.name.slice(0, 12)}!`, channelId: null }
              : { name: some.name, channelId: theirs('lounge').id };
          const old = some.channelId;
          // The old one belongs to the server from then on.
          if (change.channelId && old) world.publicChannels.add(old);
          return void (await world.act((g) =>
            g.editGame(GUILD, some.id, { ...change, matchNames }),
          ));
        }
        if (what === 22) {
          const into = rows[next(rows.length)]!;
          return void (await world.act((g) => g.merge(GUILD, some.id, into.id, 'delete')));
        }
        const place = some.channelId ?? some.threadId;
        if (
          what === 23 &&
          place &&
          (world.guild.channels.has(place) || world.guild.threads.has(place))
        ) {
          return world.guild.byHand(() => world.guild.deleteChannel(place));
        }
        if (what === 24 && some.channelId && world.guild.channels.has(some.channelId)) {
          // Into any category with room, also the one for archives, or out of all of them.
          const ids = world.categories().map((c) => c.id);
          const homes = [null, ...ids.filter((id) => world.guild.childrenOf(id).length < 3)];
          const parentId = homes[next(homes.length)]!;
          seen.moved += 1;
          return world.guild.byHand(() => {
            world.guild.editChannel(some.channelId!, { parentId });
          });
        }
        return world.advance(HOUR);
      };
      for (let i = 0; i < 90; i++) {
        // Every fifth step, the bot dies somewhere in it.
        if (next(5) === 0) world.crash(1 + next(60), next(2) === 0 ? 'before' : 'after');
        await step().catch(() => undefined);
        // Often the next thing happens while the last is still under way.
        if (next(3) > 0) await world.games.settled();
        if (world.died) await world.restart();
        const rows = await world.repos.games.list(GUILD);
        for (const g of rows) {
          if (g.accessMode === 'role') seen.role += 1;
          if (g.accessMode === 'thread') seen.thread += 1;
          if (g.state === 'archived') seen.archived += 1;
        }
        seen.categories = Math.max(seen.categories, world.categories().length);
      }
      const twoDays = async () => {
        for (let i = 0; i < 4; i++) {
          await world.advance(12 * HOUR);
          await world.daily();
        }
      };
      await world.restart();
      await twoDays();
      // Whoever deleted a channel by hand wants it back after all.
      for (const { id } of await world.repos.games.list(GUILD, ['removed'])) {
        const card = await world.repos.updates.findOpen(GUILD, 'problem', `guild_game:${id}`);
        if (!card) continue;
        const input = { guildId: GUILD, updateId: card.id, byUserId: world.person(1) };
        await world.act((g) => g.resolveRemoved({ ...input, choice: 'recreate' }));
        seen.recreated += 1;
      }
      await twoDays();
      const at = `seed ${seed}: ${history.join(' ')}`;
      await expectHealthy(world, at);
      expect(world.leaks, at).toEqual([]);
      for (const c of world.categories()) {
        expect(world.guild.childrenOf(c.id).length, at).toBeLessThanOrEqual(3);
      }
      // Otherwise this run says nothing about them.
      expect(seen.role, at).toBeGreaterThan(0);
      expect(seen.categories, at).toBeGreaterThan(2);
      expect(seen.recreated, at).toBeGreaterThan(0);
      expect(seen.moved, at).toBeGreaterThan(0);
      world.games.stop();
    },
    300_000,
  );
});

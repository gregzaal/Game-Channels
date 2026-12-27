import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PERMISSIONS, READ_ONLY, RUNTIME_FLAGS, type Database } from '@game-channels/core';
import { startPostgres, type PgTestEnv } from '../../test/pgContainer.js';
import { GUILD, World } from './testUtils.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const VIEW = PERMISSIONS.viewChannel;
const REFUSED = { ok: false, failure: { kind: 'forbidden' } } as const;

describe('managing a game', () => {
  let env: PgTestEnv;
  let db: Database;
  let world: World;
  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
  });
  afterAll(async () => env?.stop());

  /** Factorio with four players, and Rust with four others. */
  const start = async (flags: Record<string, unknown> = {}) => {
    world = await World.create(db);
    world.flags = flags;
    const [factorio, rust] = [world.people(4), world.people(4, 11)];
    await world.plays(factorio, 1);
    await world.plays(rust, 2);
    await world.games.settled();
    expect(world.complaints).toEqual([]);
    return { factorio, rust };
  };
  const act = async <T>(action: Parameters<World['act']>[0]): Promise<T> => {
    const result = (await world.act(action)) as T;
    await world.games.settled();
    return result;
  };
  const canWrite = (name: string): boolean => {
    const everyone = world.channel(name).overwrites.get(GUILD)!;
    return (everyone.deny & PERMISSIONS.sendMessages) === 0n;
  };
  const home = (name: string) =>
    world.categories().find((c) => c.id === world.channel(name).parentId)?.name;
  const settled = async (): Promise<void> => {
    expect(world.complaints).toEqual([]);
    expect(world.leaks).toEqual([]);
    expect(await world.repos.operations.running(GUILD)).toEqual([]);
  };

  describe('archiving', () => {
    it('makes the channel read-only and moves it, and everyone can still read it', async () => {
      const { factorio } = await start();
      expect(await act((g) => g.archive(GUILD, 1))).toEqual({ result: 'done', name: 'Factorio' });
      const game = await world.game();
      expect(game).toMatchObject({ state: 'archived', accessMode: 'direct' });
      expect(game.archivedAt).not.toBeNull();
      expect(home('factorio')).toBe('Archived games');
      expect(home('rust')).toBe('Games');
      expect(canWrite('factorio')).toBe(false);
      expect(world.viewers('factorio')).toEqual(factorio);
      expect(await act((g) => g.archive(GUILD, 1))).toEqual({
        result: 'already',
        name: 'Factorio',
      });
      await settled();
      // Nothing about an archive looks like damage or like work to do.
      const before = world.discord.log.length;
      await world.restart();
      await world.daily();
      const after = world.discord.log.slice(before).map((c) => c.method);
      expect(after).toEqual(['listChannels']);
    });

    it('lets people join, to read it, and leave', async () => {
      const { factorio } = await start();
      await act((g) => g.archive(GUILD, 1));
      const late = world.person(30);
      expect(await world.join(late)).toMatchObject({ result: 'joined' });
      await world.leave(factorio[0]!);
      expect(world.viewers('factorio')).toEqual([...factorio.slice(1), late].sort());
      expect(canWrite('factorio')).toBe(false);
      await settled();
    });

    it('does not bring back by itself what a person archived', async () => {
      const { factorio } = await start();
      await act((g) => g.archive(GUILD, 1));
      await world.plays([...factorio, ...world.people(4, 30)]);
      await world.daily();
      expect((await world.game()).state).toBe('archived');
    });

    it('comes back as it was', async () => {
      const { factorio } = await start();
      const { guild } = world;
      const { id, parentId } = world.channel('factorio');
      const mods = guild.createRole('Mods');
      guild.byHand(() =>
        guild.putOverwrite(id, { id: mods, type: 0, allow: VIEW | 2048n, deny: 0n }),
      );
      const everyone = guild.channel(id).overwrites.get(GUILD)!;
      guild.byHand(() =>
        guild.putOverwrite(id, { ...everyone, deny: everyone.deny | PERMISSIONS.addReactions }),
      );
      await world.advance(MINUTE);
      const before = guild.overwritesOf(id);
      await act((g) => g.archive(GUILD, 1));
      // Nothing about people, who may leave the server while it is archived.
      expect(JSON.stringify((await world.game()).preArchive)).not.toContain(factorio[0]);
      expect(await act((g) => g.restore(GUILD, 1))).toEqual({ result: 'done', name: 'Factorio' });
      const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
      expect(guild.overwritesOf(id).sort(byId)).toEqual(before.sort(byId));
      expect(guild.channel(id).parentId).toBe(parentId);
      expect(world.viewers('factorio')).toEqual(factorio);
      expect(await world.game()).toMatchObject({ state: 'active', preArchive: null });
      // The archive has no other channel.
      expect(world.categories().map((c) => c.name)).toEqual(['Games']);
      expect((await world.game()).quietSnoozedUntil!.getTime()).toBeGreaterThan(
        world.now().getTime() + 29 * DAY,
      );
      await settled();
    });

    it('gives up its role, and gets another when it returns', async () => {
      const flags = {
        [RUNTIME_FLAGS.ROLE_PROMOTE_AT]: 5,
        [RUNTIME_FLAGS.ROLE_DEMOTE_BELOW]: 3,
      };
      await start(flags);
      await world.plays(world.people(3, 5));
      await world.games.settled();
      const { roleId } = await world.game();
      expect(roleId).not.toBeNull();
      const people = world.viewers('factorio');
      await act((g) => g.archive(GUILD, 1));
      expect(world.guild.roles.has(roleId!)).toBe(false);
      expect(await world.game()).toMatchObject({ accessMode: 'direct', roleId: null });
      expect(world.viewers('factorio')).toEqual(people);
      await act((g) => g.restore(GUILD, 1));
      await world.daily();
      expect((await world.game()).accessMode).toBe('role');
      expect(world.viewers('factorio')).toEqual(people);
      await settled();
    });

    describe('from a category a person chose', () => {
      const byHand = <T>(change: () => T): T => world.guild.byHand(change);
      const move = async (parentId: string | null): Promise<void> => {
        byHand(() => world.guild.editChannel(world.channel('factorio').id, { parentId }));
        await world.advance(MINUTE);
      };
      /** Factorio stands in a category of their own. */
      const startInMine = async (flags: Record<string, unknown> = {}): Promise<string> => {
        await start(flags);
        const { id } = byHand(() => world.guild.createChannel({ kind: 'category', name: 'Mine' }));
        await move(id);
        expect(await world.game()).toMatchObject({ placedBy: 'person', parentId: id });
        return id;
      };

      it('goes to the archive, and back to where it was', async () => {
        const mine = await startInMine();
        await act((g) => g.archive(GUILD, 1));
        expect(home('factorio')).toBe('Archived games');
        expect(canWrite('factorio')).toBe(false);
        const before = world.discord.log.length;
        await world.restart();
        await world.daily();
        expect(world.discord.log.slice(before).map((c) => c.method)).toEqual(['listChannels']);
        await act((g) => g.restore(GUILD, 1));
        expect(world.channel('factorio').parentId).toBe(mine);
        expect(canWrite('factorio')).toBe(true);
        expect(await world.game()).toMatchObject({ placedBy: 'person', parentId: mine });
        // It isn't a one-off.
        await act((g) => g.archive(GUILD, 1));
        expect(home('factorio')).toBe('Archived games');
        await act((g) => g.restore(GUILD, 1));
        expect(world.channel('factorio').parentId).toBe(mine);
        await settled();
      });

      it('goes and returns by itself, as people stop and start playing', async () => {
        const mine = await startInMine();
        // One that nobody ever wrote in is deleted instead.
        byHand(() => world.guild.writes(world.channel('factorio').id, world.person(1)));
        await world.advance(91 * DAY);
        await world.daily();
        await world.games.settled();
        expect(home('factorio')).toBe('Archived games');
        await world.plays(world.people(4), 1);
        await world.daily();
        await world.games.settled();
        expect(world.channel('factorio').parentId).toBe(mine);
        expect(await world.game()).toMatchObject({ state: 'active', placedBy: 'person' });
      });

      it('goes back to having no category at all', async () => {
        await start();
        await move(null);
        await act((g) => g.archive(GUILD, 1));
        expect(home('factorio')).toBe('Archived games');
        await act((g) => g.restore(GUILD, 1));
        expect(world.channel('factorio').parentId).toBeNull();
        await settled();
      });

      it.each(['deleted', 'full'])('goes to Games when it is %s by then', async (why) => {
        const mine = await startInMine({ [RUNTIME_FLAGS.CATEGORY_SIZE]: 2 });
        await act((g) => g.archive(GUILD, 1));
        const hidden = [
          { id: GUILD, type: 0 as const, allow: 0n, deny: VIEW },
          { id: world.guild.botId, type: 1 as const, allow: VIEW, deny: 0n },
        ];
        byHand(() => {
          if (why === 'deleted') return world.guild.deleteChannel(mine);
          for (const name of ['a', 'b'])
            world.guild.createChannel({ kind: 'text', name, parentId: mine, overwrites: hidden });
        });
        await world.advance(MINUTE);
        await act((g) => g.restore(GUILD, 1));
        expect(home('factorio')).toBe('Games');
        expect(await world.game()).toMatchObject({ state: 'active', placedBy: 'bot' });
        await settled();
      });

      it('goes to Games when Discord refuses the way back', async () => {
        const mine = await startInMine();
        await act((g) => g.archive(GUILD, 1));
        const { discord } = world;
        const edit = discord.editChannel.bind(discord);
        discord.editChannel = (guildId, id, change, reason) =>
          change.parentId === mine ? Promise.resolve(REFUSED) : edit(guildId, id, change, reason);
        await act((g) => g.restore(GUILD, 1));
        expect(home('factorio')).toBe('Games');
        await settled();
      });

      it('stays where a person moved it since', async () => {
        await startInMine();
        await act((g) => g.archive(GUILD, 1));
        const other = byHand(() => world.guild.createChannel({ kind: 'category', name: 'Other' }));
        await move(other.id);
        await act((g) => g.restore(GUILD, 1));
        expect(world.channel('factorio').parentId).toBe(other.id);
        expect(canWrite('factorio')).toBe(true);
        await settled();
      });

      it('returns although its archive was renamed and the category deleted', async () => {
        const mine = await startInMine();
        await act((g) => g.archive(GUILD, 1));
        const { id, parentId } = world.channel('factorio');
        byHand(() => world.guild.editChannel(id, { name: 'old-factory' }));
        await world.advance(MINUTE);
        byHand(() => world.guild.deleteChannel(parentId!));
        await world.advance(MINUTE);
        await act((g) => g.restore(GUILD, 1));
        expect(world.guild.channel(id).parentId).toBe(mine);
        await settled();
      });

      it('keeps the name a person gave the channel', async () => {
        await startInMine();
        await act((g) => g.archive(GUILD, 1));
        await act((g) =>
          g.editGame(GUILD, 1, { name: 'The Factory', matchNames: [], channelId: null }),
        );
        expect(world.texts().map((c) => c.name)).toContain('factorio');
      });
    });

    it('opens another category when the archive is full', async () => {
      world = await World.create(db, { games: ['Ark', 'Braid', 'Celeste', 'Dota'] });
      world.flags = { [RUNTIME_FLAGS.CATEGORY_SIZE]: 2 };
      for (let i = 1; i <= 4; i++) await world.plays(world.people(4), i);
      await world.advance(MINUTE);
      for (let i = 1; i <= 4; i++) await act((g) => g.archive(GUILD, i));
      const archives = world.categories().filter((c) => c.name.startsWith('Archived'));
      expect(archives.length).toBeGreaterThan(1);
      // The one for games in use is empty, and gone.
      expect(world.categories()).toHaveLength(archives.length);
      const names = archives.map((c) => world.guild.childrenOf(c.id).map((x) => x.name));
      expect(names.flat().sort()).toEqual(['ark', 'braid', 'celeste', 'dota']);
      for (const n of names) expect([1, 2]).toContain(n.length);
      await settled();
    });

    it('stays without a new category in a server that has no room', async () => {
      await start({ [RUNTIME_FLAGS.THREADS_FROM]: 3, [RUNTIME_FLAGS.CHANNELS_BELOW]: 2 });
      const before = world.channel('factorio').parentId;
      await act((g) => g.archive(GUILD, 1));
      expect(world.channel('factorio').parentId).toBe(before);
      expect((await world.game()).state).toBe('archived');
      expect(canWrite('factorio')).toBe(false);
    });

    it('needs nothing from a channel that was deleted', async () => {
      await start();
      await act((g) => g.archive(GUILD, 1));
      world.guild.byHand(() => world.guild.deleteChannel(world.channel('factorio').id));
      await world.advance(MINUTE);
      expect(await world.game()).toMatchObject({ state: 'removed', channelId: null });
      expect((await world.games.status(GUILD)).problems).toEqual([]);
    });

    it('says so when Discord does not allow it, and keeps the game as it was', async () => {
      const { factorio } = await start();
      const { discord } = world;
      discord.editChannel = () => Promise.resolve(REFUSED);
      discord.putOverwrite = () => Promise.resolve(REFUSED);
      await act((g) => g.archive(GUILD, 1));
      expect((await world.game()).state).toBe('active');
      expect(canWrite('factorio')).toBe(true);
      expect(world.viewers('factorio')).toEqual(factorio);
      const [problem] = (await world.games.status(GUILD)).problems;
      expect(problem!.text).toContain('could not be archived');
    });
  });

  describe('merging', () => {
    it('moves the people and the name, and archives the old channel', async () => {
      const { factorio, rust } = await start();
      const both = factorio[0]!;
      await world.join(both, 2);
      await world.leave(factorio[1]!, 1);
      const result = await act((g) => g.merge(GUILD, 1, 2, 'archive'));
      expect(result).toMatchObject({
        result: 'merged',
        moved: 2,
        fromName: 'Factorio',
        intoName: 'Rust',
      });
      expect(world.viewers('rust')).toEqual([...rust, both, factorio[2], factorio[3]].sort());
      // Who had left the one has left the other.
      expect(await world.state(factorio[1]!, 2)).toBe('left');
      expect((await world.game(1)).state).toBe('archived');
      expect(home('factorio')).toBe('Archived games');
      // From now on, whoever plays it goes into the other.
      const late = world.person(40);
      await world.plays([late], 1);
      await world.games.settled();
      expect(world.viewers('rust')).toContain(late);
      await settled();
    });

    it('can be undone, once', async () => {
      const { factorio, rust } = await start();
      const chose = factorio[0]!;
      await act((g) => g.merge(GUILD, 1, 2, 'archive'));
      // Someone made up their own mind since.
      await world.leave(chose, 2);
      expect(await act((g) => g.undoManage(GUILD, 1))).toEqual({
        result: 'undone',
        name: 'Factorio',
      });
      expect(world.viewers('rust')).toEqual(rust);
      expect(world.viewers('factorio')).toEqual(factorio);
      expect(await world.state(chose, 2)).toBe('left');
      expect(await world.state(factorio[1]!, 2)).toBeUndefined();
      expect(await world.game(1)).toMatchObject({ state: 'active' });
      expect(await act((g) => g.undoManage(GUILD, 1))).toMatchObject({ result: 'too_late' });
      const late = world.person(40);
      await world.plays([late], 1);
      await world.games.settled();
      expect(world.viewers('factorio')).toContain(late);
      await settled();
    });

    it('can delete the old channel instead', async () => {
      const { factorio, rust } = await start();
      const id = world.channel('factorio').id;
      world.guild.byHand(() => world.guild.writes(id, factorio[0]!));
      // An admin confirmed that its messages go.
      world.guild.doomed.add(id);
      await act((g) => g.merge(GUILD, 1, 2, 'delete'));
      expect(world.texts().map((c) => c.name)).toEqual(['rust']);
      expect(world.viewers('rust')).toEqual([...factorio, ...rust].sort());
      expect(await world.repos.games.get(GUILD, 1)).toBeUndefined();
      expect(await act((g) => g.undoManage(GUILD, 1))).toMatchObject({ result: 'too_late' });
      await settled();
    });

    it('needs two games, and one that is in use', async () => {
      await start();
      await act((g) => g.archive(GUILD, 2));
      expect(await act((g) => g.merge(GUILD, 1, 1, 'archive'))).toEqual({
        result: 'unknown_game',
      });
      expect(await act((g) => g.merge(GUILD, 1, 2, 'archive'))).toEqual({
        result: 'unknown_game',
      });
    });
  });

  describe('deleting and ignoring', () => {
    it('deletes the channel, and does not make another when people play', async () => {
      const { factorio } = await start();
      const id = world.channel('factorio').id;
      world.guild.byHand(() => world.guild.writes(id, factorio[0]!));
      world.guild.doomed.add(id);
      expect(await act((g) => g.deleteGame(GUILD, 1))).toEqual({
        result: 'deleted',
        channelName: 'factorio',
      });
      expect(world.texts().map((c) => c.name)).toEqual(['rust']);
      await world.plays(factorio);
      await world.daily();
      expect(world.texts().map((c) => c.name)).toEqual(['rust']);
      expect(await act((g) => g.deleteGame(GUILD, 1))).toEqual({ result: 'unknown_game' });
      await settled();
    });

    it('leaves the channel of an ignored game alone, until that is undone', async () => {
      const { factorio } = await start();
      const id = world.channel('factorio').id;
      await act((g) => g.ignore(GUILD, 1));
      const entries = world.guild.overwritesOf(id).length;
      await world.plays(world.people(4, 30));
      world.guild.byHand(() => world.guild.deleteOverwrite(id, factorio[0]!));
      await world.daily();
      expect(world.guild.overwritesOf(id)).toHaveLength(entries - 1);
      expect(world.texts()).toHaveLength(2);
      expect((await world.games.games(GUILD)).map((g) => g.name)).toEqual(['Rust']);
      expect(await act((g) => g.undoManage(GUILD, 1))).toMatchObject({ result: 'undone' });
      expect((await world.game()).state).toBe('active');
      // What an admin did meanwhile counts.
      await world.daily();
      expect(world.viewers('factorio')).not.toContain(factorio[0]);
      expect(world.viewers('factorio')).toContain(world.person(30));
    });

    it('takes the ignored channel back with /addgame', async () => {
      await start();
      const id = world.channel('factorio').id;
      await act((g) => g.archive(GUILD, 1));
      await act((g) => g.ignore(GUILD, 1));
      await act((g) => g.addGame({ guildId: GUILD, catalogueId: 1, name: 'Factorio' }));
      expect(await world.game()).toMatchObject({ state: 'active', channelId: id });
      expect(canWrite('factorio')).toBe(true);
      expect(world.texts()).toHaveLength(2);
      await settled();
    });
  });

  describe('undo', () => {
    it('takes back an archive and a restore, and never the undo itself', async () => {
      await start();
      const undo = () => act<{ result: string }>((g) => g.undoManage(GUILD, 1));
      expect(await undo()).toMatchObject({ result: 'too_late' });
      await act((g) => g.archive(GUILD, 1));
      expect(await undo()).toMatchObject({ result: 'undone' });
      expect((await world.game()).state).toBe('active');
      expect(await undo()).toMatchObject({ result: 'too_late' });
      expect((await world.game()).state).toBe('active');
      await world.advance(MINUTE);
      await act((g) => g.archive(GUILD, 1));
      await world.advance(MINUTE);
      await act((g) => g.restore(GUILD, 1));
      expect(await undo()).toMatchObject({ result: 'undone' });
      expect((await world.game()).state).toBe('archived');
      await settled();
    });

    it('works while the archive is still under way', async () => {
      const { factorio } = await start();
      const [, undone] = await Promise.all([
        world.act((g) => g.archive(GUILD, 1)),
        world.act((g) => g.undoManage(GUILD, 1)),
      ]);
      await world.games.settled();
      expect(undone).toMatchObject({ result: 'undone' });
      expect((await world.game()).state).toBe('active');
      expect(canWrite('factorio')).toBe(true);
      expect(world.viewers('factorio')).toEqual(factorio);
      expect(world.categories().map((c) => c.name)).toEqual(['Games']);
      await settled();
    });
  });

  describe('editing', () => {
    const edit = (change: { name?: string; matchNames?: string[]; channelId?: string | null }) =>
      act((g) =>
        g.editGame(GUILD, 1, {
          name: 'Factorio',
          matchNames: ['Factorio'],
          channelId: null,
          ...change,
        }),
      );

    it('does what an admin asks while a new channel has to wait', async () => {
      await start();
      world.mayCreate = false;
      const input = { guildId: GUILD, catalogueId: 3, name: 'Celeste', byUserId: world.person(60) };
      expect((await world.act((g) => g.addGame(input))).result).toBe('started');
      await world.act((g) => g.archive(GUILD, 1));
      await world.advance(MINUTE);
      expect((await world.game(1)).state).toBe('archived');
      expect((await world.game(3)).state).toBe('creating');
      world.mayCreate = true;
      await world.advance(5 * MINUTE);
      expect((await world.game(3)).state).toBe('active');
    });

    it.each(['before', 'after'] as const)(
      'still knows the channel for its own when a rename has no answer (%s)',
      async (when) => {
        await start();
        world.discord.fault = (method) =>
          method === 'editChannel' ? { when, error: new Error('timed out') } : undefined;
        expect(await edit({ name: 'Belt Game' })).toBe('ok');
        world.discord.fault = () => undefined;
        await world.daily();
        const channelName = when === 'after' ? 'belt-game' : 'factorio';
        expect(await world.game()).toMatchObject({ placedBy: 'bot', channelName });
      },
    );

    it('renames the game and its channel', async () => {
      await start();
      // Without any name to go by, nobody would be recognised.
      expect(await edit({ name: 'Factorio Space Age', matchNames: [] })).toBe('ok');
      const detail = await world.games.gameDetail(GUILD, 1);
      expect(detail!.matchNames).toEqual(['Factorio Space Age']);
      expect(
        world
          .texts()
          .map((c) => c.name)
          .sort(),
      ).toEqual(['factorio-space-age', 'rust']);
      const game = await world.game();
      expect(game).toMatchObject({ name: 'Factorio Space Age', placedBy: 'bot' });
      await world.advance(MINUTE);
      expect((await world.game()).placedBy).toBe('bot');
      expect(await edit({ name: 'rust' })).toBe('name_taken');
      await settled();
    });

    it('recognises the names an admin chose, and no others', async () => {
      await start();
      expect(await edit({ matchNames: ['Celeste', 'Factorio Demo Build'] })).toBe('ok');
      const [one, two] = world.people(2, 40);
      await world.plays([one!], 3);
      await world.plays([two!], 1);
      await world.games.settled();
      const viewers = world.guild.channel((await world.game()).channelId!).overwrites;
      expect(viewers.has(one!)).toBe(true);
      expect(viewers.has(two!)).toBe(false);
      // Its old name is a game of its own now, which enough people play.
      expect((await world.games.games(GUILD)).map((g) => g.name)).toHaveLength(3);
      expect(await edit({ matchNames: ['Rust'] })).toBe('name_taken');
      const detail = await world.games.gameDetail(GUILD, 1);
      expect(detail!.matchNames.sort()).toEqual(['Celeste', 'Factorio Demo Build']);
    });

    it('moves the game to another channel, and leaves the old one', async () => {
      const { factorio } = await start();
      const old = world.channel('factorio').id;
      const { id } = world.guild.byHand(() =>
        world.guild.createChannel({ kind: 'text', name: 'chosen' }),
      );
      world.leaks.length = 0;
      expect(await edit({ channelId: world.channel('rust').id })).toBe('channel_unusable');
      expect(await edit({ channelId: id })).toBe('ok');
      expect(await world.game()).toMatchObject({ state: 'active', channelId: id });
      expect(world.viewers('chosen')).toEqual(factorio);
      expect(world.guild.channels.has(old)).toBe(true);
      await settled();
    });

    it('does not mind that Discord refuses the new name of the channel', async () => {
      await start();
      world.discord.editChannel = () => Promise.resolve(REFUSED);
      expect(await edit({ name: 'Other Name' })).toBe('ok');
      await world.advance(MINUTE);
      expect(await world.game()).toMatchObject({ name: 'Other Name', placedBy: 'bot' });
    });
  });

  it('describes a game, and what it may belong to', async () => {
    world = await World.create(db, {
      games: ['Total War', 'Total War Launcher', 'Doom 2', 'Doom'],
    });
    await world.plays(world.people(5), 1);
    for (const game of [2, 3, 4]) await world.plays(world.people(4), game);
    await world.games.settled();
    const detail = await world.games.gameDetail(GUILD, 2);
    expect(detail).toMatchObject({
      name: 'Total War Launcher',
      channelName: 'total-war-launcher',
      archived: false,
      thread: false,
      roleId: null,
      members: 4,
      week: 4,
      launcherOf: { name: 'Total War' },
    });
    expect(await world.games.gameDetail(GUILD, 4)).not.toHaveProperty('launcherOf');
    expect(await world.games.gameDetail(GUILD, 99)).toBeNull();
    await act((g) => g.archive(GUILD, 1));
    expect((await world.games.listGames(GUILD)).map((g) => [g.id, g.archived])).toContainEqual([
      1,
      true,
    ]);
  });

  it('keeps everything as it is on hold, and catches up after it', async () => {
    await start();
    world.flags = { [RUNTIME_FLAGS.HOLD]: true };
    await world.advance(MINUTE);
    await act((g) => g.archive(GUILD, 1));
    await world.daily();
    expect(canWrite('factorio')).toBe(true);
    expect(home('factorio')).toBe('Games');
    const late = world.person(30);
    expect(await world.join(late, 2)).toMatchObject({ result: 'joined' });
    world.flags = {};
    await world.advance(2 * MINUTE);
    expect((await world.game()).state).toBe('archived');
    expect(READ_ONLY & world.channel('factorio').overwrites.get(GUILD)!.deny).toBe(READ_ONLY);
    await settled();
  });

  it('makes the directory again after an admin did without it', async () => {
    await start();
    const id = await world.directory();
    await world.games.directoryMissing(GUILD);
    const [card] = (await world.games.status(GUILD)).problems;
    await act((g) =>
      g.resolveRemoved({ guildId: GUILD, updateId: card!.updateId, choice: 'stop', byUserId: id }),
    );
    expect(await world.games.isDirectoryOff(GUILD)).toBe(true);
    await act((g) => g.bringBackDirectory(GUILD));
    expect(await world.games.isDirectoryOff(GUILD)).toBe(false);
    expect(await world.repos.resources.list(GUILD, 'directory_channel')).toEqual([]);
  });
});

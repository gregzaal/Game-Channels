import { describe, expect, it } from 'vitest';
import { crashWorlds, expectHealthy, goOn, GUILD, SMALL, type World } from './testUtils.js';

const MINUTE = 60_000;

/** Admins delete channels in Discord, and not only through the bot. */
describe('a channel that someone deletes', () => {
  const { large, withPlayers } = crashWorlds();

  const deleteByHand = (world: World, name = 'factorio'): void =>
    world.guild.byHand(() => world.guild.deleteChannel(world.channel(name).id));
  const card = async (world: World) => (await world.games.status(GUILD)).problems[0];
  const answer = async (world: World, choice: 'recreate' | 'stop') => {
    const { id } = (await world.repos.updates.findOpen(GUILD, 'problem', 'guild_game:1'))!;
    const input = { guildId: GUILD, updateId: id, choice, byUserId: '1' };
    return world.act((g) => g.resolveRemoved(input));
  };

  /** An archive has a role when too many people are in it to do without. */
  const archiveWithRole = async (by: 'quiet' | 'person' = 'person'): Promise<World> => {
    const world = await large();
    await world.repos.games.update(1, {
      state: 'archived',
      archivedAt: new Date(0),
      preArchive: { by, categoryId: null, overwrites: [] },
    });
    return world;
  };

  it('keeps its role until someone answers, and then everyone is back in at once', async () => {
    const world = await large();
    const people = world.viewers('factorio');
    const { roleId } = await world.game();
    deleteByHand(world);
    await world.advance(MINUTE);
    expect(await world.game()).toMatchObject({ state: 'removed', channelId: null, roleId });
    expect((await card(world))!.text).toContain('was deleted. Make a new one');
    await goOn(world);
    await expectHealthy(world, 'deleted');

    await answer(world, 'recreate');
    await world.advance(MINUTE);
    expect(world.viewers('factorio')).toEqual(people);
    expect(await world.game()).toMatchObject({ state: 'active', accessMode: 'role', roleId });
    expect(world.complaints).toEqual([]);
    await expectHealthy(world, 'made again');
  });

  it('leaves nothing behind when it is not wanted any more', async () => {
    const world = await large();
    const { roleId } = await world.game();
    deleteByHand(world);
    await world.advance(MINUTE);
    expect(await answer(world, 'stop')).toMatchObject({ result: 'stopped' });
    await goOn(world);
    expect(await world.repos.games.get(GUILD, 1)).toBeUndefined();
    expect(world.guild.roles.has(roleId!)).toBe(false);
    expect(world.guild.channels.size).toBe(0);
    await expectHealthy(world, 'stopped');
  });

  it.each([
    ['person', 'removed'],
    ['quiet', 'dormant'],
  ] as const)('takes the role of an archive along (%s)', async (by, state) => {
    const world = await archiveWithRole(by);
    const { roleId } = await world.game();
    deleteByHand(world);
    await world.advance(MINUTE);
    expect(world.guild.roles.has(roleId!)).toBe(false);
    expect(await world.game()).toMatchObject({ state, channelId: null, roleId: null });
    expect(await card(world)).toBeUndefined();
    expect(world.complaints).toEqual([]);
    await goOn(world);
    await expectHealthy(world, 'archive');
  });

  it('keeps the role of an archive that a person made, or that another channel goes by', async () => {
    const theirs = await archiveWithRole();
    await theirs.repos.games.update(1, { roleBy: 'person' });
    const { roleId } = await theirs.game();
    deleteByHand(theirs);
    await theirs.advance(MINUTE);
    await goOn(theirs);
    expect(theirs.guild.roles.has(roleId!)).toBe(true);
    expect((await theirs.game()).state).toBe('removed');

    const shared = await archiveWithRole();
    const role = (await shared.game()).roleId!;
    shared.guild.byHand(() => {
      const { id } = shared.guild.createChannel({
        kind: 'text',
        name: 'factorio-help',
        overwrites: [{ id: role, type: 0, allow: 1024n, deny: 0n }],
      });
      shared.publicChannels.add(id);
    });
    deleteByHand(shared);
    await shared.advance(MINUTE);
    await goOn(shared);
    expect(shared.guild.roles.has(role)).toBe(true);
    expect((await shared.game()).state).toBe('removed');
  });

  it('says only that the channel is gone when its role went with it', async () => {
    const world = await large();
    const cards = await world.updatesChannel();
    const { roleId } = await world.game();
    const before = cards().length;
    world.guild.byHand(() => {
      world.guild.deleteChannel(world.channel('factorio').id);
      world.guild.deleteRole(roleId!);
    });
    await world.advance(MINUTE);
    expect(cards().join()).not.toContain('role for');
    expect(cards()).toHaveLength(before + 1);
    expect((await card(world))!.text).toContain('The channel for **Factorio** was deleted');
    const people = world.people(7);
    await answer(world, 'recreate');
    await goOn(world);
    expect(world.viewers('factorio')).toEqual(people);
    expect(await world.repos.operations.running(GUILD)).toEqual([]);
  });

  it('is noticed after a restart, and touches no other game', async () => {
    const world = await withPlayers([7, 7], SMALL);
    const rust = world.viewers('rust');
    world.games.stop();
    await world.games.settled();
    // The bot is not there to hear of it.
    world.guild.deleteChannel(world.channel('factorio').id);
    await world.restart();
    await world.advance(MINUTE);
    expect((await world.game()).state).toBe('removed');
    expect(await world.game(2)).toMatchObject({ state: 'active', accessMode: 'role' });
    expect(world.viewers('rust')).toEqual(rust);
    await expectHealthy(world, 'restarted');
  });

  it('tries again when Discord does not answer', async () => {
    const world = await archiveWithRole();
    const { roleId } = await world.game();
    const { deleteRole } = world.discord;
    world.discord.deleteRole = () => Promise.reject(new Error('503'));
    deleteByHand(world);
    await world.advance(MINUTE);
    expect(await world.game()).toMatchObject({ state: 'removed', roleId });
    world.discord.deleteRole = deleteRole;
    await world.daily();
    expect(world.guild.roles.has(roleId!)).toBe(false);
    expect((await world.game()).roleId).toBeNull();
  });

  it.each(['active', 'archived'])(
    'can be added again after nobody managed it (%s)',
    async (was) => {
      const world = await withPlayers([4]);
      if (was === 'archived') await world.act((g) => g.archive(GUILD, 1));
      await world.advance(MINUTE);
      await world.act((g) => g.ignore(GUILD, 1));
      deleteByHand(world);
      await world.advance(MINUTE);
      await world.act((g) => g.addGame({ guildId: GUILD, catalogueId: 1, name: 'Factorio' }));
      await goOn(world);
      expect((await world.game()).state).toBe('active');
      expect(world.viewers('factorio')).toEqual(world.people(4));
      expect(world.complaints).toEqual([]);
      await expectHealthy(world, was);
    },
  );

  it('makes way for a role that an admin chooses instead', async () => {
    const world = await large();
    const { roleId } = await world.game();
    deleteByHand(world);
    await world.advance(MINUTE);
    const own = world.guild.byHand(() => world.guild.createRole('Crew'));
    const input = { guildId: GUILD, catalogueId: 1, name: 'Factorio', roleId: own };
    await world.act((g) => g.addGame(input));
    await goOn(world);
    expect(await world.game()).toMatchObject({ state: 'active', roleId: own, roleBy: 'person' });
    expect(world.guild.roles.has(roleId!)).toBe(false);
    expect(world.viewers('factorio')).toEqual(world.people(7));
    await expectHealthy(world, 'own role');
  });

  it('gets a new channel, and not one that was left to the server', async () => {
    const world = await withPlayers([4]);
    const old = world.channel('factorio').id;
    const lounge = world.guild.byHand(() =>
      world.guild.createChannel({ kind: 'text', name: 'lounge', overwrites: [] }),
    );
    world.publicChannels.add(old);
    const change = { name: 'Factorio', channelId: lounge.id, matchNames: ['Factorio'] };
    expect(await world.act((g) => g.editGame(GUILD, 1, change))).toBe('ok');
    await world.advance(MINUTE);
    deleteByHand(world, 'lounge');
    await world.advance(MINUTE);
    await answer(world, 'recreate');
    await goOn(world);
    const { state, channelId } = await world.game();
    expect(state).toBe('active');
    expect([old, lounge.id]).not.toContain(channelId);
    await expectHealthy(world, 'new channel');
  });

  it('can not undo an archive or a merge once the old channel is gone', async () => {
    const world = await withPlayers([4, 4]);
    await world.act((g) => g.merge(GUILD, 1, 2, 'archive'));
    await world.advance(MINUTE);
    const both = world.viewers('rust');
    deleteByHand(world);
    await world.advance(MINUTE);
    await world.act((g) => g.undoManage(GUILD, 1));
    await goOn(world);
    expect((await world.game()).state).toBe('removed');
    expect(world.viewers('rust')).toEqual(both);
    expect(world.complaints).toEqual([]);
    await expectHealthy(world, 'merged');
  });
});

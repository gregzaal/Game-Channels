import { describe, expect, it } from 'vitest';
import { crashWorlds, expectHealthy, GUILD, SMALL, type World } from './testUtils.js';

const HOUR = 3_600_000;

describe('roles that are not only for one channel of the bot', () => {
  const { withPlayers, create } = crashWorlds();

  /** A channel that everyone sees until the bot takes it over. */
  const byHand = (world: World, name: string) => {
    const channel = world.guild.byHand(() =>
      world.guild.createChannel({ kind: 'text', name, overwrites: [] }),
    );
    world.publicChannels.add(channel.id);
    return channel;
  };
  const later = async (world: World): Promise<void> => {
    await world.advance(HOUR);
    await world.daily();
  };

  it('uses a channel together with a role', async () => {
    const world = await create();
    const players = world.people(3);
    const [member, stranger] = world.people(2, 50) as [string, string];
    await world.plays(players);
    const roleId = world.guild.byHand(() => world.guild.createRole('Crew'));
    world.guild.byHand(() => world.guild.grantRole(member, roleId));
    const club = byHand(world, 'club');
    const calls = world.discord.log.length;
    const added = await world.act((g) =>
      g.addGame({
        guildId: GUILD,
        catalogueId: 1,
        name: 'Factorio',
        channelId: club.id,
        roleId,
        byUserId: world.person(60),
      }),
    );
    expect(added.result).toBe('started');
    await world.games.settled();
    // It used to go on for ever, as soon as anyone played the game.
    expect(world.discord.log.length - calls).toBeLessThan(60);
    expect(world.viewers('club')).toEqual([...players, member].sort());
    expect(world.viewers('club')).not.toContain(stranger);
    expect(await world.game()).toMatchObject({ state: 'active', accessMode: 'role', roleId });
  });

  it('leaves the old channel its role when a game moves to another', async () => {
    const world = await withPlayers([7], SMALL);
    const people = world.viewers('factorio');
    const { roleId } = await world.game();
    const other = byHand(world, 'other');
    const old = world.channel('factorio').id;
    const edit = { name: 'Factorio', matchNames: ['Factorio'], channelId: other.id };
    expect(await world.act((g) => g.editGame(GUILD, 1, edit))).toBe('ok');
    world.publicChannels.add(old);
    await later(world);
    expect(world.viewers('other')).toEqual(people);
    expect(world.viewers('factorio')).toEqual(people);
    for (const p of people.slice(2)) await world.leave(p);
    await later(world);
    await world.daily();
    // Too small for a role now. The other channel would go dark without it.
    expect(await world.game()).toMatchObject({ accessMode: 'direct', roleId: null });
    expect(world.guild.roles.has(roleId!)).toBe(true);
    expect(world.viewers('other')).toEqual(people.slice(0, 2));
    expect(world.viewers('factorio')).toEqual(people.slice(0, 2));
    // Nor does deleting the game take it away.
    await world.act((g) => g.deleteGame(GUILD, 1));
    await later(world);
    expect(world.viewers('factorio')).toEqual(people.slice(0, 2));
  });

  it('does not delete a role that an admin also uses elsewhere', async () => {
    const world = await withPlayers([7], SMALL);
    const { roleId } = await world.game();
    const lounge = byHand(world, 'lounge');
    world.guild.byHand(() =>
      world.guild.putOverwrite(lounge.id, { id: roleId!, type: 0, allow: 1024n, deny: 0n }),
    );
    await world.act((g) => g.deleteGame(GUILD, 1));
    await later(world);
    expect(world.texts().map((c) => c.name)).toEqual(['lounge']);
    expect(world.guild.roles.has(roleId!)).toBe(true);
  });

  it.each(['before', 'after'] as const)(
    'never takes the role of a person for its own (%s)',
    async (when) => {
      const world = await withPlayers([4], SMALL);
      const fan = world.person(90);
      const theirs = world.guild.byHand(() => world.guild.createRole('Factorio'));
      world.guild.byHand(() => world.guild.grantRole(fan, theirs));
      await world.games.settled();
      let once = true;
      world.discord.fault = (method) => {
        if (method !== 'createRole' || !once) return undefined;
        once = false;
        return { when, error: Object.assign(new Error('500'), { name: 'AbortError' }) };
      };
      await world.plays(world.people(7));
      await later(world);
      const game = await world.game();
      expect(game).toMatchObject({ accessMode: 'role', roleBy: 'bot' });
      expect(game.roleId).not.toBe(theirs);
      expect(world.guild.roleInfo.get(game.roleId!)!.name).toBe('Factorio');
      // Its own from the first try, not a second one.
      expect(world.guild.roleInfo.size).toBe(2);
      expect(world.viewers('factorio')).not.toContain(fan);
    },
  );

  it('makes another when someone was given the one it lost sight of', async () => {
    const world = await withPlayers([4], SMALL);
    const fan = world.person(90);
    let once = true;
    let lost: string | undefined;
    world.discord.fault = (method) => {
      if (method !== 'createRole' || !once) return undefined;
      once = false;
      setTimeout(() => {
        [lost] = [...world.guild.roleInfo.keys()];
        world.guild.byHand(() => world.guild.grantRole(fan, lost!));
      });
      return { when: 'after', error: Object.assign(new Error('500'), { name: 'AbortError' }) };
    };
    await world.plays(world.people(7));
    await later(world);
    expect(lost).toBeDefined();
    expect(await world.game()).toMatchObject({ accessMode: 'role' });
    expect((await world.game()).roleId).not.toBe(lost);
    expect(world.viewers('factorio')).not.toContain(fan);
  });

  it('is healthy after a role game was adopted twice', async () => {
    const world = await withPlayers([7], SMALL);
    const first = world.channel('factorio').id;
    const other = byHand(world, 'other');
    const move = (channelId: string) =>
      world.act((g) =>
        g.editGame(GUILD, 1, { name: 'Factorio', matchNames: ['Factorio'], channelId }),
      );
    await move(other.id);
    world.publicChannels.add(first);
    await later(world);
    expect(await move(first)).toBe('ok');
    await later(world);
    expect(world.viewers('factorio')).toHaveLength(7);
    await expectHealthy(world, 'back again');
  });
});

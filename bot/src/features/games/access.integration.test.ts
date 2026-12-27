import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PERMISSIONS, RUNTIME_FLAGS, type Database } from '@game-channels/core';
import { startPostgres, type PgTestEnv } from '../../test/pgContainer.js';
import { BOT, GUILD, World } from './testUtils.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Limits that a handful of people reach. */
const SMALL = {
  [RUNTIME_FLAGS.ROLE_PROMOTE_AT]: 6,
  [RUNTIME_FLAGS.ROLE_DEMOTE_BELOW]: 4,
  [RUNTIME_FLAGS.DIRECT_PRESSURE_AT]: 8,
  [RUNTIME_FLAGS.DIRECT_MAX]: 12,
};

/** The same, but no game here is large enough for a role. */
const NO_NEED = {
  ...SMALL,
  [RUNTIME_FLAGS.ROLE_PROMOTE_AT]: 12,
  [RUNTIME_FLAGS.DIRECT_PRESSURE_AT]: 12,
};

describe('ways into a game', () => {
  let env: PgTestEnv;
  let db: Database;
  let world: World;
  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
  });
  afterAll(async () => env?.stop());

  const start = async (players: number, flags: Record<string, unknown> = SMALL) => {
    world = await World.create(db);
    world.flags = flags;
    const people = world.people(players);
    await world.plays(people);
    await world.games.settled();
    expect(world.complaints).toEqual([]);
    return people;
  };
  /** Only the bot, `@everyone`, and the role. */
  const entries = (name = 'factorio') => world.channel(name).overwrites.size;
  const everythingIsSettled = async (gameId = 1): Promise<void> => {
    const rows = await world.repos.memberships.ofGame(gameId);
    expect(rows.filter((r) => r.state === 'joining' || r.state === 'leaving')).toEqual([]);
    expect(await world.repos.operations.running(GUILD)).toEqual([]);
    expect(world.leaks).toEqual([]);
  };

  describe('roles', () => {
    it('gives a game a role when it grows, and everyone keeps their access', async () => {
      const people = await start(4);
      const updates = await world.updatesChannel();
      expect(entries()).toBe(6);
      const more = world.people(3, 10);
      await world.plays(more);
      await world.games.settled();
      expect(world.complaints).toEqual([]);
      expect(await world.game()).toMatchObject({ accessMode: 'role', roleBy: 'bot' });
      expect(entries()).toBe(3);
      expect(world.viewers('factorio')).toEqual([...people, ...more].sort());
      expect(updates()[0]).toContain('has 7 players, so it now has its own role');
      await everythingIsSettled();

      // From now on, people come and go through the role.
      const [late] = world.people(1, 20);
      expect(await world.join(late!)).toMatchObject({ result: 'joined' });
      expect(await world.leave(people[0]!)).toMatchObject({ result: 'left' });
      expect(entries()).toBe(3);
      expect(world.viewers('factorio')).toEqual([...people.slice(1), ...more, late!].sort());
      expect(world.guild.roles.get((await world.game()).roleId!)!.size).toBe(7);
    });

    it('takes the role away again when the game has shrunk well below that', async () => {
      const people = await start(7);
      const { roleId } = await world.game();
      expect(roleId).not.toBeNull();
      for (const id of people.slice(0, 3)) await world.leave(id);
      await world.daily();
      // Four is below six, and not below four.
      expect((await world.game()).accessMode).toBe('role');
      await world.leave(people[3]!);
      await world.daily();
      expect(await world.game()).toMatchObject({ accessMode: 'direct', roleId: null });
      expect(world.guild.roles.has(roleId!)).toBe(false);
      expect(world.viewers('factorio')).toEqual(people.slice(4));
      expect(world.complaints).toEqual([]);
      await everythingIsSettled();
    });

    it('counts what admins do to the role by hand', async () => {
      const people = await start(7);
      const { roleId } = await world.game();
      const [added] = world.people(1, 30);
      world.guild.byHand(() => {
        world.guild.grantRole(added!, roleId!);
        world.guild.revokeRole(people[0]!, roleId!);
      });
      await world.advance(MINUTE);
      expect(await world.state(added!)).toBe('joined');
      expect(await world.state(people[0]!)).toBe('left');
      // Someone who was taken off stays off, although they still play.
      await world.plays([people[0]!]);
      await world.games.settled();
      expect(world.viewers('factorio')).not.toContain(people[0]);
    });

    it('notices at the daily pass what it missed while it was offline', async () => {
      const people = await start(7);
      const { roleId } = await world.game();
      world.guild.roles.get(roleId!)!.delete(people[0]!);
      await world.daily();
      expect(await world.state(people[0]!)).toBe('left');
    });

    it('lets everyone back in directly when an admin deletes the role', async () => {
      const people = await start(7);
      const updates = await world.updatesChannel();
      const { roleId } = await world.game();
      world.flags = NO_NEED;
      await world.advance(MINUTE);
      world.guild.byHand(() => world.guild.deleteRole(roleId!));
      expect(world.viewers('factorio')).toEqual([]);
      await world.advance(MINUTE);
      expect(world.viewers('factorio')).toEqual(people);
      expect(await world.game()).toMatchObject({ accessMode: 'direct', roleId: null });
      expect(updates()[0]).toContain('was deleted');
      await everythingIsSettled();
    });

    it('does without a role that an admin moved above its own', async () => {
      const people = await start(7);
      const { roleId } = await world.game();
      world.flags = NO_NEED;
      world.guild.roleInfo.get(roleId!)!.position = 2000;
      const [late] = world.people(1, 20);
      expect(await world.join(late!)).toMatchObject({ result: 'failed' });
      await world.advance(10 * MINUTE);
      expect(world.viewers('factorio')).toEqual([...people, late!].sort());
      expect(await world.game()).toMatchObject({ accessMode: 'direct', roleId: null });
      // It may not delete that role, so it leaves it.
      expect(world.guild.roles.has(roleId!)).toBe(true);
      await everythingIsSettled();
    });

    it('hands a role over to a larger game when none is free', async () => {
      await start(7);
      while (world.guild.roles.size < 225) world.guild.byHand(() => world.guild.createRole('own'));
      await world.plays(world.people(7, 50), 2);
      await world.games.settled();
      expect((await world.game(2)).accessMode).toBe('direct');
      expect((await world.game(1)).accessMode).toBe('role');
      await world.plays(world.people(2, 60), 2);
      await world.games.settled();
      await world.advance(MINUTE);
      expect((await world.game(2)).accessMode).toBe('role');
      expect((await world.game(1)).accessMode).toBe('direct');
      expect(world.viewers('factorio')).toHaveLength(7);
      expect(world.viewers('rust')).toHaveLength(9);
      expect(world.guild.roles.size).toBe(225);
      expect(world.complaints).toEqual([]);
    });

    it('stops adding people by itself at the limit, and still lets them join', async () => {
      world = await World.create(db);
      world.flags = SMALL;
      while (world.guild.roles.size < 225) world.guild.createRole('own');
      await world.plays(world.people(10));
      await world.games.settled();
      expect(world.viewers('factorio')).toHaveLength(10);
      const [auto, asks] = world.people(2, 30);
      await world.plays([auto!]);
      await world.games.settled();
      expect(world.viewers('factorio')).not.toContain(auto);
      const status = await world.games.status(GUILD);
      expect(status.problems.map((p) => p.text)[0]).toContain('has reached the most people');
      expect(await world.join(asks!)).toMatchObject({ result: 'joined' });
      // A role that becomes free solves it.
      const own = [...world.guild.roleInfo].find(([, r]) => r.name === 'own')![0];
      world.guild.byHand(() => world.guild.deleteRole(own));
      await world.daily();
      expect((await world.game()).accessMode).toBe('role');
      expect((await world.games.status(GUILD)).problems).toEqual([]);
      await world.daily();
      expect(world.viewers('factorio')).toHaveLength(12);
    });

    it('uses a role that an admin chose, and never deletes it', async () => {
      world = await World.create(db);
      world.flags = SMALL;
      const { guild } = world;
      const holders = world.people(3, 40);
      const roleId = guild.createRole('Factorio fans');
      for (const id of holders) guild.grantRole(id, roleId);
      const added = await world.act((g) =>
        g.addGame({ guildId: GUILD, catalogueId: 1, name: 'Factorio', roleId }),
      );
      expect(added).toMatchObject({ result: 'started' });
      await world.games.settled();
      expect(world.complaints).toEqual([]);
      expect(await world.game()).toMatchObject({ accessMode: 'role', roleId, roleBy: 'person' });
      expect(world.viewers('factorio')).toEqual(holders);
      expect(await world.state(holders[0]!)).toBe('joined');
      expect(world.discord.calls('grantRole')).toEqual([]);
      const [player] = world.people(1);
      await world.plays([player!]);
      await world.games.settled();
      expect(guild.roles.get(roleId)).toContain(player);
      // Small enough for no role at all, but this one isn't the bot's to take.
      await world.daily();
      expect((await world.game()).roleId).toBe(roleId);
      await world.act((g) => g.deleteGame(GUILD, 1));
      await world.games.settled();
      expect(world.texts()).toEqual([]);
      expect(guild.roles.has(roleId)).toBe(true);
    });

    it('refuses roles that would give away too much', async () => {
      await start(4);
      const { guild } = world;
      const check = (roleId: string) => world.games.checkRole(GUILD, roleId);
      const make = (info: object) => guild.createRole('x', info);
      expect(await check(make({}))).toEqual({ result: 'ok' });
      for (const [roleId, why] of [
        [GUILD, 'Everyone has that role'],
        ['123456789012345678', 'cannot be found'],
        [make({ managed: true }), 'belongs to a bot'],
        [make({ position: 1000 }), "above the bot's own role"],
        [make({ permissions: 1n << 13n }), 'can moderate'],
        [make({ permissions: PERMISSIONS.administrator }), 'can moderate'],
      ] as const) {
        expect(await check(roleId), why).toMatchObject({ reason: expect.stringContaining(why) });
      }
      const tracked = make({});
      await world.settings.change(GUILD, { trackRoleIds: [tracked] });
      expect(await check(tracked)).toMatchObject({ result: 'role_unusable' });
    });

    it('refuses channels that have to stay as visible as they are', async () => {
      await start(4);
      const home = await world.directory();
      await world.updatesChannel();
      const { special } = world.discord;
      const make = () => world.guild.createChannel({ kind: 'text', name: 'own' }).id;
      const check = (id: string) => world.games.checkChannel(GUILD, id);
      const own = make();
      world.publicChannels.add(own);
      expect(await check(own)).toEqual({ result: 'ok' });
      for (const key of ['rules', 'system', 'publicUpdates', 'safetyAlerts'] as const) {
        special[key] = own;
        const answer = await check(own);
        expect(answer, key).toMatchObject({ result: 'channel_protected' });
        special[key] = null;
      }
      expect(await check(home)).toMatchObject({ result: 'channel_protected' });
      const { updatesChannelId } = await world.readSettings();
      expect(await check(updatesChannelId!)).toMatchObject({ result: 'channel_protected' });
      expect(await check(world.channel('factorio').id)).toEqual({ result: 'channel_unusable' });
      expect(await check(world.categories()[0]!.id)).toEqual({ result: 'channel_unusable' });
    });
  });

  describe('threads', () => {
    const FULL = { [RUNTIME_FLAGS.THREADS_FROM]: 4, [RUNTIME_FLAGS.CHANNELS_BELOW]: 3 };
    /** Directory, updates, category and one game: four channels, so the next is a thread. */
    const overflow = async (flags: Record<string, unknown> = FULL) => {
      world = await World.create(db);
      world.flags = { ...SMALL, ...flags };
      const home = await world.directory();
      const updates = await world.updatesChannel();
      await world.plays(world.people(4));
      await world.games.settled();
      const players = world.people(4, 10);
      await world.plays(players, 2);
      await world.games.settled();
      expect(world.complaints).toEqual([]);
      return { home, updates, players };
    };
    const thread = () => [...world.guild.threads.values()][0]!;

    it('opens a private thread when the server is nearly full', async () => {
      const { home, updates, players } = await overflow();
      expect(world.texts().map((c) => c.name)).toEqual(['pick-your-games', 'updates', 'factorio']);
      expect(world.guild.threads.size).toBe(1);
      expect(thread()).toMatchObject({ name: 'Rust', parentId: home, isPrivate: true });
      expect([...thread().members].sort()).toEqual(players);
      expect(thread().messages).toHaveLength(1);
      expect(await world.game(2)).toMatchObject({ accessMode: 'thread', channelId: null });
      expect(updates()[0]).toContain('opened as a private thread for 4 people');
      const everyone = world.guild.channel(home).overwrites.get(GUILD)!;
      expect(everyone.deny & PERMISSIONS.sendMessagesInThreads).toBe(0n);
      expect(everyone.deny & PERMISSIONS.sendMessages).not.toBe(0n);
      expect(everyone.deny & PERMISSIONS.createPrivateThreads).not.toBe(0n);
      const summary = await world.games.game(GUILD, 2);
      expect(summary).toMatchObject({ thread: true, channelId: thread().id });
    });

    it('updates the message at the top of a thread once it is open', async () => {
      await overflow();
      const said = () => JSON.stringify(thread().messages.map((m) => m.body));
      thread().archived = true;
      await world.settings.change(GUILD, { introText: 'New {game}' });
      world.games.updateIntroductions(GUILD);
      await world.games.settled();
      expect(said()).not.toContain('New Rust');
      expect(thread().archived).toBe(true);
      expect(world.discord.calls('getThread')).toEqual([]);
      thread().archived = false;
      await world.daily();
      expect(said()).toContain('New Rust');
      expect(world.complaints).toEqual([]);
    });

    it('lets people join and leave it, with one line each', async () => {
      const { players } = await overflow();
      const [late] = world.people(1, 30);
      expect(await world.join(late!, 2)).toMatchObject({
        result: 'joined',
        game: { thread: true, channelId: thread().id },
      });
      await world.join(late!, 2);
      await world.leave(players[0]!, 2);
      await world.plays(players, 2);
      await world.daily();
      const { lines } = thread();
      expect(lines.slice(0, 4).sort()).toEqual(players.map((id) => `+${id}`));
      expect(lines.slice(4)).toEqual([`+${late}`, `-${players[0]}`]);
    });

    it('notices who left the thread, or was added, by hand', async () => {
      const { players } = await overflow();
      const [added] = world.people(1, 30);
      world.guild.byHand(() => {
        world.guild.removeFromThread(thread().id, players[0]!);
        world.guild.addToThread(thread().id, added!);
      });
      await world.advance(MINUTE);
      expect(await world.state(players[0]!, 2)).toBe('left');
      expect(await world.state(added!, 2)).toBe('joined');
    });

    it('asks what to do when someone deletes the thread', async () => {
      await overflow();
      world.guild.byHand(() => world.guild.deleteChannel(thread().id));
      await world.advance(MINUTE);
      expect(await world.game(2)).toMatchObject({ state: 'removed', threadId: null });
      const [problem] = (await world.games.status(GUILD)).problems;
      expect(problem).toMatchObject({ choices: 'removed' });
      expect(problem!.text).toContain('thread for **Rust** was deleted');
    });

    it('moves the busiest one to a channel when there is room, and links to it', async () => {
      const { players, updates } = await overflow();
      await world.plays(world.people(5, 50), 3);
      await world.games.settled();
      const [rust, celeste] = [...world.guild.threads.values()];
      expect(celeste!.name).toBe('Celeste');
      await world.daily();
      expect(world.guild.threads.size).toBe(2);
      // Someone deletes a channel of their own.
      world.flags = {
        ...world.flags,
        [RUNTIME_FLAGS.THREADS_FROM]: 6,
        [RUNTIME_FLAGS.CHANNELS_BELOW]: 5,
      };
      await world.daily();
      expect(world.complaints).toEqual([]);
      expect(world.viewers('celeste')).toEqual(world.people(5, 50));
      expect(await world.game(3)).toMatchObject({
        accessMode: 'direct',
        threadId: celeste!.id,
        state: 'active',
      });
      expect(celeste).toMatchObject({ archived: true, locked: true });
      expect(JSON.stringify(celeste!.messages[0]!.body)).toContain(world.channel('celeste').id);
      expect(updates().join()).toContain('has its own channel now');
      // Nobody is taken out of the old one, which would leave a line for each.
      expect(celeste!.lines).toHaveLength(5);
      expect([...rust!.members].sort()).toEqual(players);
      expect(await world.games.game(GUILD, 3)).toMatchObject({ thread: false });
      await everythingIsSettled(3);
    });

    it("counts the holders of an admin's role as players once it has a channel", async () => {
      await overflow();
      const [holder] = world.people(1, 40);
      const roleId = world.guild.byHand(() => {
        const role = world.guild.createRole('Crew');
        world.guild.grantRole(holder!, role);
        return role;
      });
      const game = { guildId: GUILD, catalogueId: 3, name: 'Celeste', roleId };
      await world.act((g) => g.addGame(game));
      await world.games.settled();
      expect(await world.game(3)).toMatchObject({ accessMode: 'thread', roleId });
      world.flags = {
        ...world.flags,
        [RUNTIME_FLAGS.THREADS_FROM]: 7,
        [RUNTIME_FLAGS.CHANNELS_BELOW]: 6,
      };
      await world.daily();
      expect(await world.game(3)).toMatchObject({ accessMode: 'role', roleId });
      expect(await world.state(holder!, 3)).toBe('joined');
      await everythingIsSettled(3);
    });

    it('says what it needs when it can not use threads', async () => {
      world = await World.create(db);
      world.flags = {
        ...SMALL,
        [RUNTIME_FLAGS.THREADS_FROM]: 1,
        [RUNTIME_FLAGS.CHANNELS_BELOW]: 0,
      };
      await world.plays(world.people(4));
      await world.games.settled();
      expect((await world.game()).state).toBe('blocked');
      expect((await world.games.status(GUILD)).problems[0]!.text).toContain('that channel is gone');
      await world.directory();
      world.guild.botPermissions &= ~PERMISSIONS.manageThreads;
      await world.advance(DAY);
      await world.daily();
      expect((await world.games.status(GUILD)).problems).toHaveLength(1);
      world.guild.botPermissions |= PERMISSIONS.manageThreads;
      await world.advance(DAY);
      await world.daily();
      expect((await world.game()).accessMode).toBe('thread');
      expect((await world.games.status(GUILD)).problems).toEqual([]);
    });

    it('archives and restores a thread', async () => {
      await overflow();
      expect(await world.act((g) => g.archive(GUILD, 2))).toEqual({ result: 'done', name: 'Rust' });
      await world.games.settled();
      expect(thread()).toMatchObject({ archived: true, locked: true });
      expect((await world.game(2)).state).toBe('archived');
      await world.act((g) => g.restore(GUILD, 2));
      await world.games.settled();
      expect(thread()).toMatchObject({ archived: false, locked: false });
      expect((await world.game(2)).state).toBe('active');
      expect(world.complaints).toEqual([]);
    });
  });

  it('converts and moves nothing on hold, and still adds and removes people', async () => {
    const people = await start(4);
    world.flags = { ...SMALL, [RUNTIME_FLAGS.HOLD]: true, [RUNTIME_FLAGS.CATEGORY_SIZE]: 2 };
    await world.advance(MINUTE);
    await world.plays(world.people(4, 10));
    await world.games.settled();
    await world.leave(people[0]!);
    await world.daily();
    expect(await world.game()).toMatchObject({ accessMode: 'direct', roleId: null });
    expect(world.viewers('factorio')).toHaveLength(7);
    await world.plays(world.people(4, 20), 2);
    await world.games.settled();
    expect(world.viewers('rust')).toHaveLength(4);
    // The category is full now.
    await world.plays(world.people(4, 30), 3);
    await world.games.settled();
    expect((await world.game(3)).state).toBe('blocked');
    expect((await world.games.status(GUILD)).problems[0]!.text).toContain('is full');
    expect(world.categories()).toHaveLength(1);
    world.flags = { ...world.flags, [RUNTIME_FLAGS.HOLD]: false };
    await world.advance(DAY);
    await world.daily();
    await world.daily();
    expect(world.viewers('celeste')).toHaveLength(4);
    expect(world.categories()).toHaveLength(2);
    expect((await world.game()).accessMode).toBe('role');
    expect(world.guild.canView(world.channel('factorio').id, BOT)).toBe(true);
  });
});

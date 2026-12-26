import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RUNTIME_FLAGS, utcDay, type Database } from '@game-channels/core';
import { outage } from '../../test/fakeDiscord.js';
import { startPostgres, type PgTestEnv } from '../../test/pgContainer.js';
import { GUILD, World } from './testUtils.js';

const MINUTE = 60_000;
const VIEW = 1n << 10n;
const SEND = 1n << 11n;
const names = (n: number) =>
  Array.from({ length: n }, (_, i) => `Game ${String(i).padStart(3, '0')}`);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What one server's trouble, an outage or bad timing must not do. */
describe('games when things go wrong', () => {
  let env: PgTestEnv;
  let db: Database;
  let world: World;
  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
  });
  afterAll(async () => env?.stop());

  const withGames = async (n: number): Promise<void> => {
    world = await World.create(db, { games: names(n) });
    for (let game = 1; game <= n; game++) await world.plays(world.people(4), game);
    await world.advance(5 * MINUTE);
    expect(world.texts()).toHaveLength(n);
  };
  /** Someone nobody knows is on a channel, so the bot has to ask who it is. */
  const addStranger = (channelId: string) =>
    world.guild.putOverwrite(channelId, {
      id: world.person(50),
      type: 1,
      allow: VIEW,
      deny: 0n,
    });

  describe('an outage', () => {
    it('does not keep members out when lookups fail', async () => {
      await withGames(8);
      for (const c of world.texts()) addStranger(c.id);
      world.lookupFails = true;
      await world.games.reconcile(GUILD, 'ready');
      expect(await world.join(world.person(60))).toMatchObject({ result: 'joined' });
      expect(world.dispatcher.trippedCount()).toBe(0);
      // It carries on by itself.
      world.lookupFails = false;
      await world.advance(11 * MINUTE);
      expect(await world.state(world.person(50))).toBe('joined');
    });

    it('does not keep members out when channels can not be read', async () => {
      await withGames(8);
      for (const c of world.texts()) c.name = `x${c.name}`;
      world.discord.fault = (m) =>
        m === 'getChannel' ? { when: 'before', error: outage() } : undefined;
      const before = world.discord.log.length;
      await world.games.reconcile(GUILD, 'ready');
      // One attempt says enough.
      expect(world.discord.log.length - before).toBe(1);
      expect(await world.join(world.person(60))).toMatchObject({ result: 'joined' });
      world.discord.fault = () => undefined;
      await world.advance(11 * MINUTE);
      expect((await world.game()).channelName).toMatch(/^xgame/);
    });

    it('does not keep members waiting while a lookup takes long', async () => {
      await withGames(1);
      addStranger(world.texts()[0]!.id);
      world.lookupHangs = true;
      void world.games.reconcile(GUILD, 'ready');
      await pause(300);
      expect(world.lookups).toBeGreaterThan(0);
      const joined = world.join(world.person(60)).then((r) => r.result);
      expect(await Promise.race([joined, pause(3_000)])).toBe('joined');
    });

    it('in one server does not keep the others from being looked at', async () => {
      await withGames(1);
      addStranger(world.texts()[0]!.id);
      world.lookupHangs = true;
      for (let i = 0; i < 8; i++) void world.games.reconcile(GUILD, 'resumed');
      await pause(300);
      const other = world.games.reconcile('900000000000000009', 'ready').then(() => 'done');
      expect(await Promise.race([other, pause(3_000)])).toBe('done');
    });
  });

  it('runs one more pass for however many were asked for meanwhile', async () => {
    await withGames(1);
    const days: string[] = [];
    world.games.onDaily((id) => days.push(id));
    const reasons = ['ready', 'resumed', 'daily', 'ready', 'resumed'] as const;
    await Promise.all(reasons.map((r) => world.games.reconcile(GUILD, r)));
    expect(days).toEqual([GUILD]);
  });

  it('does not keep members out once the database is back', async () => {
    await withGames(1);
    const { games, memberships } = world.repos;
    const real = [games.list, memberships.get] as const;
    const away = (): Promise<never> =>
      Promise.reject(new Error('Connection terminated unexpectedly'));
    Object.assign(games, { list: away });
    Object.assign(memberships, { get: away });
    for (const p of world.people(8, 30)) await world.plays([p]);
    for (let i = 0; i < 6; i++) await world.join(world.person(60)).catch(() => undefined);
    await world.games.settled();
    Object.assign(games, { list: real[0] });
    Object.assign(memberships, { get: real[1] });
    expect(await world.join(world.person(60))).toMatchObject({ result: 'joined' });
  });

  it.each(['archiving', 'restoring', 'creating'] as const)(
    'ends an operation nobody can read, and goes on with the next (%s)',
    async (state) => {
      await withGames(2);
      world.flags = { [RUNTIME_FLAGS.HOLD]: true };
      await world.advance(MINUTE);
      const kind = { archiving: 'archive', restoring: 'restore', creating: 'create' } as const;
      await world.repos.games.update(1, { state });
      await world.repos.operations.add([
        {
          guildId: GUILD,
          guildGameId: 1,
          kind: kind[state],
          step: 'begin',
          payload: { by: 'nonsense', at: 'x' },
          idempotencyKey: 'broken',
          createdAt: new Date(0),
        },
      ]);
      await world.act((g) => g.archive(GUILD, 2));
      world.flags = {};
      await world.advance(10 * MINUTE);
      expect(await world.repos.operations.running(GUILD)).toEqual([]);
      expect((await world.game(2)).state).toBe('archived');
      expect((await world.games.status(GUILD)).problems).toHaveLength(1);
      expect(world.alerts).toEqual(['operation.failed']);
      await world.advance(24 * 60 * MINUTE);
      await world.daily();
      // One that was archived stays so, and an admin can try again.
      const ends = state === 'restoring' ? 'archived' : 'active';
      expect((await world.game(1)).state).toBe(ends);
      expect(world.viewers('game-000')).toHaveLength(4);
    },
  );

  describe('someone who comes back to the server', () => {
    /** They leave, come back and act, all while something long is under way. */
    const returns = async <T>(userId: string, act: () => Promise<T>): Promise<T> => {
      let free = (): void => undefined;
      const long = new Promise<void>((resolve) => (free = resolve));
      void world.dispatcher.dispatch(GUILD, 'long', () => long);
      world.guild.people.delete(userId);
      world.games.onMemberLeft(GUILD, userId);
      world.guild.people.add(userId);
      await pause(20);
      const answer = act();
      free();
      const done = await answer;
      await world.advance(MINUTE);
      await world.daily();
      return done;
    };

    it('gets what they join before their leaving was looked at, and nothing else', async () => {
      await withGames(3);
      const p = world.person(1);
      expect(await returns(p, () => world.join(p, 1))).toMatchObject({ result: 'joined' });
      expect(world.viewers('game-000')).toContain(p);
      expect(world.viewers('game-001')).not.toContain(p);
      expect(world.viewers('game-002')).not.toContain(p);
    });

    it('stays out of what they leave then, although they play it', async () => {
      await withGames(1);
      const p = world.person(1);
      await returns(p, () => world.leave(p, 1));
      await world.plays([p]);
      await world.advance(MINUTE);
      expect(world.viewers('game-000')).not.toContain(p);
    });

    it('keeps a request they make then', async () => {
      world = await World.create(db, { games: names(1) });
      await world.updatesChannel();
      const p = world.person(1);
      const asked = await returns(p, () =>
        world.act((g) => g.ask({ guildId: GUILD, userId: p }, { catalogueId: 1, name: 'x' })),
      );
      expect(asked).toMatchObject({ result: 'sent' });
      expect(await world.repos.requests.somePeople(GUILD, utcDay(world.now()), 10)).toEqual([p]);
    });

    it('is taken off although the database was away when they left', async () => {
      await withGames(1);
      const p = world.person(1);
      const { memberships } = world.repos;
      const real = memberships.ofPerson;
      Object.assign(memberships, {
        ofPerson: () => Promise.reject(new Error('Connection terminated unexpectedly')),
      });
      world.games.onMemberLeft(GUILD, p);
      await world.games.settled();
      Object.assign(memberships, { ofPerson: real });
      await world.advance(2 * MINUTE);
      expect(world.viewers('game-000')).not.toContain(p);
    });

    it('keeps what they joined, although taking them off had failed', async () => {
      await withGames(1);
      const [name, who] = [world.texts()[0]!.name, world.person(1)];
      let failures = 1;
      world.discord.fault = (m) =>
        m === 'deleteOverwrite' && failures-- > 0 ? { when: 'before', error: outage() } : undefined;
      world.guild.people.delete(who);
      world.games.onMemberLeft(GUILD, who);
      await world.games.settled();
      world.guild.people.add(who);
      expect(await world.join(who)).toMatchObject({ result: 'joined' });
      await world.advance(2 * MINUTE);
      expect(await world.state(who)).toBe('joined');
      expect(world.viewers(name)).toContain(who);
    });

    it('is taken off in the end if they do not', async () => {
      await withGames(1);
      const who = world.person(1);
      let failures = 1;
      world.discord.fault = (m) =>
        m === 'deleteOverwrite' && failures-- > 0 ? { when: 'before', error: outage() } : undefined;
      world.games.onMemberLeft(GUILD, who);
      await world.games.settled();
      expect(await world.state(who)).toBe('leaving');
      await world.advance(2 * MINUTE);
      expect(await world.state(who)).toBeUndefined();
      expect(world.viewers(world.texts()[0]!.name)).not.toContain(who);
    });

    it('keeps what they joined while the daily check was under way', async () => {
      await withGames(1);
      const who = world.person(1);
      world.guild.people.delete(who);
      world.afterLookup = async () => {
        world.afterLookup = undefined;
        world.guild.people.add(who);
        await world.act((g) => g.leave({ guildId: GUILD, userId: who }, 1));
        await world.join(who);
      };
      await world.daily();
      expect(await world.state(who)).toBe('joined');
    });
  });

  describe('a channel that a person made', () => {
    const ownChannel = (kind: 'text' | 'category' = 'text', name = 'old') => {
      const { id } = world.guild.byHand(() => world.guild.createChannel({ kind, name }));
      world.publicChannels.add(id);
      return id;
    };
    const adopt = (channelId: string) =>
      world.act((g) => g.addGame({ guildId: GUILD, catalogueId: 1, name: 'Factorio', channelId }));

    it('is hidden from roles, other bots and people outside the game', async () => {
      world = await World.create(db);
      const { guild } = world;
      const id = ownChannel();
      const roles = Array.from({ length: 12 }, (_, i) => guild.createRole(`Role ${i}`));
      const [holder, member, bot] = [world.person(70), world.person(71), world.person(72)];
      world.bots.add(bot);
      guild.grantRole(holder, roles[0]!);
      for (const role of roles) {
        guild.putOverwrite(id, { id: role, type: 0, allow: VIEW | SEND, deny: 0n });
      }
      guild.putOverwrite(id, { id: member, type: 1, allow: VIEW, deny: 0n });
      guild.putOverwrite(id, { id: bot, type: 1, allow: VIEW, deny: 0n });
      expect(await adopt(id)).toMatchObject({ result: 'started' });
      await world.advance(5 * MINUTE);
      expect(world.complaints).toEqual([]);
      const game = await world.game();
      expect(game).toMatchObject({ state: 'active', channelId: id });
      for (const outsider of [holder, bot]) expect(guild.canView(id, outsider)).toBe(false);
      expect(guild.canView(id, member)).toBe(true);
      expect(await world.state(member)).toBe('joined');
      // Everything else their entries said is still there, and so is what was taken.
      for (const role of roles) {
        expect(guild.channel(id).overwrites.get(role)).toMatchObject({ allow: SEND, deny: 0n });
      }
      expect(game.hiddenFrom?.bots).toEqual([bot]);
      expect([...(game.hiddenFrom?.roles ?? [])].sort()).toEqual([...roles].sort());
    });

    it('is hidden again from the roles of its category after a permission sync', async () => {
      await withGames(1);
      const { guild } = world;
      const channel = world.texts()[0]!;
      const role = guild.createRole('Members');
      const holder = world.person(70);
      guild.grantRole(holder, role);
      guild.byHand(() => {
        const entry = { id: role, type: 0, allow: VIEW, deny: 0n } as const;
        guild.putOverwrite(channel.parentId!, entry);
        guild.editChannel(channel.id, {
          overwrites: guild.overwritesOf(channel.parentId!),
        });
      });
      expect(guild.canView(channel.id, holder)).toBe(true);
      await world.advance(MINUTE);
      expect(guild.canView(channel.id, holder)).toBe(false);
      expect(world.viewers(channel.name)).toEqual(world.people(4));
    });

    it('is used for a game whose channel is still being made', async () => {
      world = await World.create(db);
      const id = ownChannel();
      world.discord.fault = (m) =>
        m === 'createChannel' ? { when: 'before', error: outage() } : undefined;
      await world.plays(world.people(4));
      await world.games.settled();
      expect((await world.game()).state).toBe('creating');
      expect(await adopt(id)).toMatchObject({ result: 'started' });
      world.discord.fault = () => undefined;
      await world.advance(20 * MINUTE);
      expect(await world.game()).toMatchObject({ state: 'active', channelId: id });
    });

    it('is not taken over because it has the name of one the bot failed to make', async () => {
      world = await World.create(db);
      let mine = '';
      world.discord.fault = (m) => {
        if (m !== 'createChannel' || mine) return undefined;
        mine = ownChannel('category', 'Games');
        return { when: 'before', error: outage() };
      };
      await world.plays(world.people(4));
      await world.advance(20 * MINUTE);
      expect(world.texts()).toHaveLength(1);
      expect(world.texts()[0]!.parentId).not.toBe(mine);
    });
  });

  it('lets others in between when someone chooses many games', async () => {
    await withGames(10);
    const order: string[] = [];
    const real = world.discord.putOverwrite.bind(world.discord);
    const [many, one] = [world.person(60), world.person(61)];
    world.discord.putOverwrite = (guildId, channelId, entry, reason) => {
      order.push(entry.id === many ? 'many' : 'one');
      return real(guildId, channelId, entry, reason);
    };
    const all = (await world.repos.games.list(GUILD)).map((g) => g.id);
    const chosen = world.act((g) =>
      g.choose({ guildId: GUILD, userId: many }, { join: all, leave: [] }),
    );
    const [result] = await Promise.all([chosen, world.join(one)]);
    expect(result.joined).toHaveLength(10);
    await world.games.settled();
    expect(order.filter((who) => who === 'many')).toHaveLength(10);
    expect(order.indexOf('one')).toBeLessThan(6);
    await world.act((g) => g.choose({ guildId: GUILD, userId: many }, { join: [], leave: all }));
    await world.games.settled();
    for (const { name } of world.texts()) expect(world.viewers(name)).not.toContain(many);
  });

  it('lets others in between when many games are played at once', async () => {
    await withGames(10);
    const order: string[] = [];
    const real = world.discord.putOverwrite.bind(world.discord);
    const [player, one] = [world.person(60), world.person(61)];
    world.discord.putOverwrite = (guildId, channelId, entry, reason) => {
      order.push(entry.id === player ? 'player' : 'one');
      return real(guildId, channelId, entry, reason);
    };
    const seen = Array.from({ length: 10 }, (_, i) => world.plays([player], i + 1));
    await Promise.all(seen);
    // On a busy machine some are over by now, which says nothing about how long this one waits.
    const before = order.length;
    await world.join(one);
    await world.games.settled();
    expect(order.filter((who) => who === 'player')).toHaveLength(10);
    expect(order.indexOf('one') - before).toBeLessThan(4);
  });

  it('asks only for games with something left to do', async () => {
    await withGames(5);
    const waiting = world.person(60);
    await world.repos.memberships.set(GUILD, 3, [waiting], 'joining', 'self');
    const asked: number[] = [];
    const real = world.repos.memberships.ofGame.bind(world.repos.memberships);
    world.repos.memberships.ofGame = (id) => {
      asked.push(id);
      return real(id);
    };
    await world.games.reconcile(GUILD, 'ready');
    await world.games.settled();
    expect(new Set(asked)).toEqual(new Set([3]));
    expect(await world.state(waiting, 3)).toBe('joined');
  });

  it('lets others in between when someone who was in many games leaves the server', async () => {
    await withGames(10);
    const [gone, one] = [world.person(60), world.person(61)];
    for (let i = 1; i <= 10; i++) await world.join(gone, i);
    const order: string[] = [];
    const { putOverwrite, deleteOverwrite } = world.discord;
    world.discord.putOverwrite = (...args) => {
      order.push('one');
      return putOverwrite.apply(world.discord, args);
    };
    world.discord.deleteOverwrite = (...args) => {
      order.push('gone');
      return deleteOverwrite.apply(world.discord, args);
    };
    world.guild.people.delete(gone);
    world.games.onMemberLeft(GUILD, gone);
    await Promise.resolve();
    await world.join(one);
    await world.games.settled();
    expect(order.filter((who) => who === 'gone')).toHaveLength(10);
    expect(order.indexOf('one')).toBeLessThan(6);
    expect(await world.repos.memberships.ofPerson(GUILD, gone)).toEqual([]);
    for (const c of world.texts()) expect(c.overwrites.has(gone)).toBe(false);
  });

  it('waits for a limit of Discord without keeping others waiting', async () => {
    await withGames(1);
    const people = [70, 71, 72, 73, 74, 75].map((id) => world.person(id));
    const one = world.person(61);
    await world.repos.memberships.set(GUILD, 1, people, 'joining', 'self');
    world.flags = {
      [RUNTIME_FLAGS.ROLE_PROMOTE_AT]: 5,
      [RUNTIME_FLAGS.ROLE_DEMOTE_BELOW]: 2,
    };
    await world.advance(MINUTE);
    const real = world.discord.grantRole.bind(world.discord);
    let answered = false;
    const during: boolean[] = [];
    world.discord.grantRole = async (...args) => {
      const result = await real(...args);
      // Used up with each one, for longer than a join takes.
      world.discord.cooldown = 300;
      setTimeout(() => (world.discord.cooldown = 0), 250);
      during.push(answered);
      return result;
    };
    const pass = world.games.reconcile(GUILD, 'daily');
    while (during.length === 0) await new Promise((r) => setTimeout(r, 5));
    const at = Date.now();
    const joined = world.join(one).then((result) => {
      answered = true;
      return result;
    });
    expect((await joined).result).toBe('joined');
    expect(Date.now() - at).toBeLessThan(250);
    await pass;
    await world.games.settled();
    expect(during.length).toBeGreaterThan(5);
    expect(during.at(-1)).toBe(true);
    expect((await world.game()).accessMode).toBe('role');
    expect(world.viewers('game-000')).toEqual(expect.arrayContaining([...people, one]));
  });

  describe('a large server', () => {
    /** Calls to the database and to Discord until everything is quiet. */
    const callsOf = async (act: () => void): Promise<number> => {
      const before = world.callCount;
      act();
      await world.advance(5_000);
      return world.callCount - before;
    };

    /** Games with a channel each, as the bot would have made them. */
    const withChannels = async (n: number): Promise<string[]> => {
      world = await World.create(db, { games: names(n) });
      const { guild, repos } = world;
      const channels: string[] = [];
      for (const [i, name] of names(n).entries()) {
        const made = await repos.games.create({
          guildId: GUILD,
          catalogueId: i + 1,
          name,
          source: 'auto',
          operation: () => ({ kind: 'create', step: 'x', idempotencyKey: name }),
        });
        if (!made.created) throw new Error('exists');
        await repos.operations.finish(made.operation.id, 'done');
        const channel = guild.createChannel({
          kind: 'text',
          name: `game-${i}`,
          overwrites: [
            { id: guild.botId, type: 1, allow: VIEW, deny: 0n },
            { id: GUILD, type: 0, allow: 0n, deny: VIEW },
          ],
        });
        await repos.games.update(made.game.id, {
          state: 'active',
          channelId: channel.id,
          channelName: channel.name,
        });
        channels.push(channel.id);
      }
      return channels;
    };

    it('compares the roles of everyone without a query for each', async () => {
      const [channelId] = await withChannels(1);
      const { guild, repos } = world;
      const role = guild.createRole('Game');
      guild.putOverwrite(channelId!, { id: role, type: 0, allow: VIEW, deny: 0n });
      await repos.games.update(1, { accessMode: 'role', roleId: role });
      const people = world.people(2_000);
      await repos.memberships.set(GUILD, 1, people, 'joined', 'auto');
      for (const id of people) guild.holders(role).add(id);
      await world.advance(5_000);

      const tell = (ids: string[]) => (): void => {
        for (const id of ids) world.games.onRolesEvent(GUILD, id, [role]);
      };
      const few = await callsOf(tell(people.slice(0, 20)));
      const all = await callsOf(tell(people));
      expect(few).toBeGreaterThan(0);
      // A thousand in a turn, and two turns.
      expect(all).toBe(2 * few);

      // Someone in the last turn who lost the role is still found.
      const last = people.at(-1)!;
      guild.revokeRole(last, role);
      tell(people.slice(0, -1))();
      world.games.onRolesEvent(GUILD, last, []);
      await world.advance(5_000);
      expect(await world.state(last)).toBe('left');
      expect(await world.state(people[0]!)).toBe('joined');
    });

    it('reads nobody without a game that has a role', async () => {
      await withChannels(1);
      await world.advance(5_000);
      const people = world.people(2_000);
      const tell = (ids: string[]) => (): void => {
        for (const id of ids) world.games.onRolesEvent(GUILD, id, []);
      };
      const one = await callsOf(tell(people.slice(0, 1)));
      expect(await callsOf(tell(people))).toBe(one);
    });

    it('looks at changed channels without a query for each', async () => {
      const channels = await withChannels(200);
      const tell = (ids: string[]) => (): void => {
        for (const id of ids) world.games.onChannelEvent(GUILD, id);
      };
      const few = await callsOf(tell(channels.slice(0, 2)));
      expect(few).toBeGreaterThan(0);
      expect(await callsOf(tell(channels))).toBe(few);
    });
  });
});

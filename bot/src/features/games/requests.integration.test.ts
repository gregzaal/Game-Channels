import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '@game-channels/core';
import { startPostgres, type PgTestEnv } from '../../test/pgContainer.js';
import { GUILD, World } from './testUtils.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ADMIN = '100000000000000009';

/** Asking for a channel with `/addgame`, and what the admins' answers do. */
describe('requests from members', () => {
  let env: PgTestEnv;
  let db: Database;
  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
  });
  afterAll(async () => env?.stop());

  const NAMES = ['Factorio', 'Rust', 'Celeste', 'Hades', 'Doom'];
  async function server(settings: Parameters<typeof World.create>[1] = {}) {
    const world = await World.create(db, { games: NAMES, ...settings });
    const updates = await world.updatesChannel();
    const [a, b, c] = world.people(3) as [string, string, string];
    const ask = (userId: string, catalogueId = 1) =>
      world.act((g) =>
        g.ask({ guildId: GUILD, userId }, { catalogueId, name: NAMES[catalogueId - 1]! }),
      );
    const card = async (catalogueId = 1) =>
      (await world.repos.updates.latestAbout(GUILD, 'create', `game:${catalogueId}`))!;
    const answer = async (
      choice: Parameters<World['games']['resolveSuggestion']>[2],
      catalogueId = 1,
    ) => {
      const { id } = await card(catalogueId);
      return world.act((g) => g.resolveSuggestion(GUILD, id, choice, ADMIN));
    };
    const undo = async () => {
      const { id } = await card();
      return world.act((g) => g.undoSuggestion(GUILD, id, ADMIN));
    };
    /** Each message in a game's channel that pings someone, as who it pings. */
    const pings = (name: string) =>
      world
        .channel(name)
        .messages.map((m) => (m.body as { allowedMentions?: { users?: string[] } }).allowedMentions)
        .flatMap((m) => (m?.users?.length ? [m.users] : []));
    return { world, updates, a, b, c, ask, card, answer, undo, pings };
  }

  it('makes the channel once an admin agrees, with everyone who asked, told once', async () => {
    const { world, updates, a, b, ask, answer, undo, pings } = await server();
    expect(await ask(a)).toEqual({ result: 'sent', left: 2 });
    expect(await ask(b)).toEqual({ result: 'joined' });
    expect(await ask(b)).toEqual({ result: 'again' });
    expect(updates()).toHaveLength(1);
    expect(updates()[0]).toContain(`<@${a}> and <@${b}> asked for it. Nobody played it`);
    expect(world.texts()).toHaveLength(1);

    expect(await answer({ action: 'create' })).toMatchObject({ result: 'started', asked: 2 });
    await world.advance(5 * MINUTE);
    expect(world.viewers('factorio')).toEqual([a, b]);
    expect(pings('factorio')).toEqual([[a, b]]);
    expect(updates()[0]).toContain(`by <@${ADMIN}>. 2 people who asked were added.`);
    expect(await undo()).toEqual({ result: 'too_late' });
    await world.restart();
    await world.daily();
    expect(pings('factorio')).toHaveLength(1);
    expect(await ask(a)).toMatchObject({ result: 'in' });
    expect(await ask(world.person(9))).toMatchObject({ result: 'exists' });
    await expectChannels(world, ['factorio']);
    expect(world.complaints).toEqual([]);
  });

  const expectChannels = async (world: World, names: string[]) => {
    expect(
      world
        .texts()
        .map((c) => c.name)
        .filter((n) => n !== 'updates')
        .sort(),
    ).toEqual(names);
    expect(await world.repos.operations.running(GUILD)).toEqual([]);
  };

  it('adds a name to the card the bot opened itself', async () => {
    const { world, updates, ask } = await server({ settings: { createMode: 'ask' } });
    await world.plays(world.people(4, 10));
    await world.advance(5 * MINUTE);
    expect(updates()[0]).toContain('Make a channel for');
    expect(await ask(world.person(1))).toEqual({ result: 'joined' });
    expect(updates()).toHaveLength(1);
    expect(updates()[0]).toContain('asked for it. 4 different people played it this week.');
  });

  it('adds who joined the request while an admin accepted it', async () => {
    const { world, a, b, ask, answer, pings } = await server();
    await ask(a);
    const [accepted, late] = await Promise.all([answer({ action: 'create' }), ask(b)]);
    expect(accepted).toMatchObject({ result: 'started' });
    expect(['joined', 'making']).toContain(late.result);
    await world.advance(5 * MINUTE);
    expect(world.viewers('factorio')).toEqual([a, b]);
    expect(pings('factorio').flat()).toContain(a);
  });

  it('lets in who asks while the channel is being made', async () => {
    const { world, a, b, ask, answer } = await server();
    await ask(a);
    const { id } = await world.act(async (g) => {
      const card = (await world.repos.updates.latestAbout(GUILD, 'create', 'game:1'))!;
      await g.resolveSuggestion(GUILD, card.id, { action: 'create' }, ADMIN);
      const who = { guildId: GUILD, userId: b };
      expect(await g.ask(who, { catalogueId: 1, name: 'Factorio' })).toEqual({ result: 'making' });
      return card;
    });
    expect(await answer({ action: 'later' })).toEqual({ result: 'already_resolved' });
    expect(id).toBeGreaterThan(0);
    await world.advance(5 * MINUTE);
    expect(world.viewers('factorio')).toEqual([a, b]);
  });

  it('counts as accepted when enough people play it, or an admin adds it', async () => {
    const { world, updates, a, b, ask, card, pings } = await server();
    await ask(a);
    const players = world.people(4, 10);
    await world.plays(players);
    await world.advance(5 * MINUTE);
    expect(world.viewers('factorio')).toEqual([a, ...players]);
    expect(pings('factorio')).toEqual([[a]]);
    expect(await card()).toMatchObject({ state: 'accepted', resolvedBy: null });
    expect(updates()[0]).toContain('created**. Everyone who asked was added.');

    await ask(b, 2);
    const done = new Promise((onDone) => {
      void world.act((g) =>
        g.addGame({ guildId: GUILD, catalogueId: 2, name: 'Rust', byUserId: b, onDone }),
      );
    });
    await world.advance(5 * MINUTE);
    expect(await done).toMatchObject({ ok: true, isIn: true });
    expect(pings('rust')).toEqual([[b]]);
    expect(updates()[0]).toContain(`by <@${b}>. 1 person who asked was added.`);
  });

  it('makes one channel when the threshold is reached as an admin accepts', async () => {
    const { world, a, ask, answer, pings } = await server();
    await ask(a);
    await Promise.all([world.plays(world.people(4, 10)), answer({ action: 'create' })]);
    await world.advance(5 * MINUTE);
    await expectChannels(world, ['factorio']);
    expect(pings('factorio')).toEqual([[a]]);
  });

  it('lets people wait after "not now", but not the game', async () => {
    const { world, updates, a, b, ask, answer, undo } = await server();
    await ask(a);
    expect(await answer({ action: 'later' })).toMatchObject({
      result: 'later',
      refused: [{ userId: a, days: 7 }],
      returnsAt: 4,
    });
    expect(await ask(a)).toMatchObject({ result: 'wait' });
    expect(await ask(b)).toMatchObject({ result: 'later' });
    expect(await undo()).toEqual({ result: 'undone' });
    expect(await ask(b)).toEqual({ result: 'joined' });
    await answer({ action: 'later' });
    await world.advance(7 * DAY);
    expect((await ask(a)).result).toBe('sent');
    expect(await answer({ action: 'later' })).toMatchObject({ refused: [{ days: 14 }] });
    expect(updates()).toHaveLength(2);
    const players = world.people(4, 10);
    await world.plays(players);
    await world.advance(5 * MINUTE);
    // Nobody is waiting on an open card, so only those who play it are in.
    expect(world.viewers('factorio')).toEqual(players);
  });

  it('never makes or asks for a game after "never", until that is undone', async () => {
    const { world, a, b, ask, answer, undo } = await server();
    await ask(a);
    expect(await answer({ action: 'never' })).toMatchObject({ result: 'never', asked: 1 });
    expect(await ask(b)).toEqual({ result: 'never' });
    await world.plays(world.people(5, 10));
    await world.advance(5 * MINUTE);
    await world.daily();
    expect(world.texts()).toHaveLength(1);
    expect(await undo()).toEqual({ result: 'undone' });
    expect(await ask(b)).toEqual({ result: 'joined' });
  });

  describe('for an archived game', () => {
    async function archived() {
      const all = await server();
      const { world } = all;
      const players = world.people(4, 10);
      await world.plays(players);
      await world.advance(5 * MINUTE);
      await world.act((g) => g.archive(GUILD, 1));
      await world.advance(5 * MINUTE);
      return { ...all, players };
    }

    it('brings the channel back with who asked, and tells only them', async () => {
      const { world, updates, players, a, ask, answer, pings } = await archived();
      const { channelId } = await world.game();
      expect(await ask(a)).toEqual({ result: 'archived', left: 2 });
      expect(updates()[0]).toContain('Bring back the channel for Factorio?');
      expect(await answer({ action: 'create' })).toMatchObject({ restored: true });
      await world.advance(5 * MINUTE);
      expect(await world.game()).toMatchObject({ state: 'active', channelId });
      expect(world.viewers('factorio')).toEqual([a, ...players]);
      expect(pings('factorio')).toEqual([[a]]);
      expect(updates()[0]).toContain('restored** by');
    });

    it('is brought back at once by an admin', async () => {
      const { world, players } = await archived();
      const result = await world.act((g) =>
        g.addGame({ guildId: GUILD, catalogueId: 1, name: 'Factorio', byUserId: ADMIN }),
      );
      expect(result).toMatchObject({ result: 'started', restoring: true });
      await world.advance(5 * MINUTE);
      expect((await world.game()).state).toBe('active');
      expect(world.viewers('factorio')).toEqual(players);
    });

    it('keeps the archive on "never", also when it is undone', async () => {
      const { world, a, ask, answer, undo } = await archived();
      await ask(a);
      await answer({ action: 'never' });
      await world.advance(40 * DAY);
      await world.plays(world.people(6, 10));
      await world.advance(5 * MINUTE);
      expect((await world.game()).state).toBe('archived');
      expect(await undo()).toEqual({ result: 'undone' });
      expect((await world.repos.games.matching(GUILD, 1))?.id).toBe(1);
    });
  });

  it('adds who asked to the game it is merged into, without a mention or an undo', async () => {
    const { world, updates, a, b, ask, answer, undo, pings } = await server();
    const players = world.people(4, 10);
    await world.plays(players, 2);
    await world.advance(5 * MINUTE);
    await ask(a);
    await ask(b);
    const { id } = (await world.repos.games.matching(GUILD, 2))!;
    expect(await answer({ action: 'merge', intoId: id })).toMatchObject({ asked: 2 });
    await world.advance(5 * MINUTE);
    expect(world.viewers('rust')).toEqual([a, b, ...players]);
    expect(pings('rust')).toEqual([]);
    expect(await undo()).toEqual({ result: 'too_late' });
    expect(updates()).toHaveLength(1);
    expect(await ask(a)).toMatchObject({ result: 'in' });
  });

  it('forgets who leaves, and closes a card nobody waits on', async () => {
    const { world, updates, a, b, ask, card } = await server();
    await ask(a);
    await ask(b);
    const leave = async (userId: string) => {
      world.guild.people.delete(userId);
      world.games.onMemberLeft(GUILD, userId);
      await world.advance(MINUTE);
    };
    await leave(a);
    expect(updates()[0]).not.toContain(a);
    expect(updates()[0]).toContain(b);
    // This one leaves while the bot is away.
    world.guild.people.delete(b);
    await world.restart();
    await world.advance(5 * MINUTE);
    await world.daily();
    expect(await card()).toMatchObject({ state: 'expired' });
    expect(updates()[0]).toContain('Nobody is waiting for a channel for');
    expect(updates()[0]).not.toContain(b);
    expect(world.texts()).toHaveLength(1);
  });

  it('answers nobody before the server was switched on', async () => {
    const { world, a, ask, card } = await server();
    await world.settings.change(GUILD, { enabled: false });
    expect(await ask(a)).toMatchObject({ result: 'sent' });
    await world.settings.change(GUILD, { switchedOnAt: null });
    expect(await ask(a, 2)).toEqual({ result: 'off' });
    expect(await card(2)).toBeUndefined();
  });

  it('keeps requests until there is a channel for the cards, then posts one per turn', async () => {
    const world = await World.create(db, { games: NAMES });
    const [a] = world.people(1) as [string];
    for (const [i, name] of ['Factorio', 'Rust', 'Celeste'].entries()) {
      const game = { catalogueId: i + 1, name };
      expect((await world.act((g) => g.ask({ guildId: GUILD, userId: a }, game))).result).toBe(
        'sent',
      );
    }
    expect((await world.games.status(GUILD)).unpostedRequests.sort()).toEqual([
      'Celeste',
      'Factorio',
      'Rust',
    ]);
    const updates = await world.updatesChannel();
    const labels: string[] = [];
    const dispatch = world.dispatcher.dispatch.bind(world.dispatcher);
    const posted = new Map<string, number>();
    world.dispatcher.dispatch = ((guildId: string, label: string, task: () => unknown, o: never) =>
      dispatch(
        guildId,
        label,
        async () => {
          const before = updates().length;
          const result = await task();
          const n = updates().length - before;
          if (n > 0) posted.set(`${labels.push(label)} ${label}`, n);
          return result;
        },
        o,
      )) as never;
    await world.daily();
    expect(updates()).toHaveLength(3);
    expect([...posted.values()]).toEqual([1, 1, 1]);
    expect((await world.games.status(GUILD)).unpostedRequests).toEqual([]);
  });

  it('is healthy after all of it at once', async () => {
    const { world, a, b, c, ask, answer } = await server();
    await Promise.all([ask(a), ask(b), ask(c), ask(a, 2), ask(b, 2), ask(c, 3)]);
    await Promise.all([
      answer({ action: 'create' }, 1),
      answer({ action: 'create' }, 2),
      answer({ action: 'later' }, 3),
      world.plays(world.people(4, 10), 2),
    ]);
    await world.advance(10 * MINUTE);
    await expectChannels(world, ['factorio', 'rust']);
    expect(world.viewers('factorio')).toEqual([a, b, c]);
    expect(world.complaints).toEqual([]);
  });
});

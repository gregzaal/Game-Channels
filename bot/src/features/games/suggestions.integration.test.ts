import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '@game-channels/core';
import { startPostgres, type PgTestEnv } from '../../test/pgContainer.js';
import { everywhere, GUILD, World } from './testUtils.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ADMIN = '100000000000000009';
const CARD = 'Make a channel for';

describe('suggestions', () => {
  let env: PgTestEnv;
  let db: Database;
  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
  });
  afterAll(async () => env?.stop());

  /** A server that asks first. */
  async function asking() {
    const world = await World.create(db, { settings: { createMode: 'ask' } });
    const updates = await world.updatesChannel();
    const cards = (): string[] => updates().filter((c) => c.includes(CARD));
    return { world, cards, updates };
  }

  const latest = async (world: World, catalogueId = 1) =>
    (await world.repos.updates.latestAbout(GUILD, 'create', `game:${catalogueId}`))!;

  /** With a card for Factorio. */
  async function asked() {
    const setup = await asking();
    await setup.world.plays(setup.world.people(4));
    await setup.world.advance(5 * MINUTE);
    const card = await latest(setup.world);
    const answer = (choice: Parameters<World['games']['resolveSuggestion']>[2], id = card.id) =>
      setup.world.act((g) => g.resolveSuggestion(GUILD, id, choice, ADMIN));
    const undo = () => setup.world.act((g) => g.undoSuggestion(GUILD, card.id, ADMIN));
    return { ...setup, card, answer, undo };
  }

  it('asks once per game, and makes nothing by itself', async () => {
    const { world, cards } = await asked();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toContain('Factorio');
    expect(cards()[0]).toContain('4 different people');
    await world.plays(world.people(3, 10));
    await world.advance(5 * MINUTE);
    await world.restart();
    await world.daily();
    await world.plays(world.people(1, 20));
    await world.advance(5 * MINUTE);
    expect(cards()).toHaveLength(1);
    await world.plays(world.people(4), 2);
    await world.advance(5 * MINUTE);
    expect(cards()).toHaveLength(2);
    expect(await world.repos.games.list(GUILD)).toEqual([]);
    expect(world.texts()).toHaveLength(1);
    expect(world.complaints).toEqual([]);
  });

  it('does not ask below the threshold', async () => {
    const { world, cards } = await asking();
    await world.plays(world.people(3));
    await world.advance(5 * MINUTE);
    expect(cards()).toEqual([]);
  });

  it('posts a card once there is a channel for it', async () => {
    const world = await World.create(db, { settings: { createMode: 'ask' } });
    await world.plays(world.people(4));
    await world.advance(5 * MINUTE);
    expect((await latest(world)).state).toBe('open');
    const updates = await world.updatesChannel();
    await world.daily();
    await world.daily();
    expect(updates().filter((c) => c.includes(CARD))).toHaveLength(1);
  });

  it('makes the channel, with the people who play it', async () => {
    const { world, answer } = await asked();
    expect(await answer({ action: 'create' })).toMatchObject({ result: 'started', gameId: 1 });
    expect(await answer({ action: 'create' })).toEqual({ result: 'already_resolved' });
    await world.advance(5 * MINUTE);
    expect(await world.game()).toMatchObject({ state: 'active', source: 'suggested' });
    expect(world.viewers('factorio')).toEqual(expect.arrayContaining(world.people(4)));
    expect(await latest(world)).toMatchObject({ state: 'accepted', resolvedBy: ADMIN });
  });

  it('waits 30 days after "not now"', async () => {
    const { world, cards, answer } = await asked();
    expect(await answer({ action: 'later' })).toMatchObject({ result: 'later', askAgainAt: 8 });
    await world.advance(29 * DAY);
    await world.plays(world.people(4, 10));
    await world.advance(5 * MINUTE);
    expect(cards()).toHaveLength(1);
    await world.advance(DAY);
    await world.plays(world.people(1, 20));
    await world.advance(5 * MINUTE);
    expect(cards()).toHaveLength(2);
  });

  it('asks earlier when twice as many people play', async () => {
    const { world, cards, answer } = await asked();
    await answer({ action: 'later' });
    await world.plays(world.people(3, 10));
    await world.advance(5 * MINUTE);
    expect(cards()).toHaveLength(1);
    await world.plays(world.people(1, 20));
    await world.advance(5 * MINUTE);
    expect(cards()).toHaveLength(2);
  });

  it('never asks again after "never", unless that is undone', async () => {
    const { world, cards, answer, undo } = await asked();
    expect(await answer({ action: 'never' })).toMatchObject({ result: 'never' });
    await world.advance(100 * DAY);
    await world.plays(world.people(10, 10));
    await world.advance(5 * MINUTE);
    await world.daily();
    expect(cards()).toHaveLength(1);
    expect(await undo()).toEqual({ result: 'undone' });
    expect((await latest(world)).state).toBe('open');
    expect(await answer({ action: 'create' })).toMatchObject({ result: 'started' });
  });

  it('adds it to another game, and can take that back', async () => {
    const { world, answer, undo } = await asked();
    await world.act((g) => g.resolveSuggestion(GUILD, 9999, { action: 'later' }, ADMIN));
    await world.settings.change(GUILD, { createMode: 'auto' });
    await world.plays(world.people(4, 30), 2);
    await world.advance(5 * MINUTE);
    expect((await world.game(1)).name).toBe('Rust');
    expect(await answer({ action: 'merge', intoId: 77 })).toMatchObject({ result: 'failed' });
    expect(await answer({ action: 'merge', intoId: 1 })).toMatchObject({
      result: 'merged',
      intoName: 'Rust',
    });
    expect(world.viewers('rust')).toEqual(expect.arrayContaining(world.people(4)));
    expect((await world.repos.games.matching(GUILD, 1))?.id).toBe(1);
    expect(await undo()).toEqual({ result: 'undone' });
    expect(await world.repos.games.matching(GUILD, 1)).toBeUndefined();
  });

  it('removes the channel again on undo, while nobody has used it', async () => {
    const { world, cards, answer, undo } = await asked();
    await answer({ action: 'create' });
    await world.advance(5 * MINUTE);
    expect(await undo()).toEqual({ result: 'undone' });
    await world.advance(5 * MINUTE);
    expect(world.texts().map((c) => c.name)).toEqual(['updates']);
    expect(await world.repos.games.list(GUILD)).toEqual([]);
    expect((await latest(world)).state).toBe('open');
    // People still play it, and the card is there already.
    await world.plays(world.people(4, 10));
    await world.advance(5 * MINUTE);
    expect(cards()).toHaveLength(1);
    expect(await answer({ action: 'create' })).toMatchObject({ result: 'started' });
    await world.advance(5 * MINUTE);
    expect(
      world
        .texts()
        .map((c) => c.name)
        .sort(),
    ).toEqual(['factorio', 'updates']);
  });

  it('undoes it before the channel exists', async () => {
    const { world, answer, card } = await asked();
    await world.act(async (g) => {
      await g.resolveSuggestion(GUILD, card.id, { action: 'create' }, ADMIN);
      expect(await g.undoSuggestion(GUILD, card.id, ADMIN)).toEqual({ result: 'undone' });
    });
    await world.advance(5 * MINUTE);
    expect(world.texts().map((c) => c.name)).toEqual(['updates']);
    expect(await answer({ action: 'later' })).toMatchObject({ result: 'later' });
  });

  it('does not undo a channel that someone wrote in', async () => {
    const { world, answer, undo } = await asked();
    await answer({ action: 'create' });
    await world.advance(5 * MINUTE);
    world.guild.writes((await world.game()).channelId!, world.person(1));
    expect(await undo()).toEqual({ result: 'too_late' });
    await world.advance(5 * MINUTE);
    expect((await world.game()).state).toBe('active');
  });

  it('keeps a channel that someone writes in just after undo', async () => {
    const { world, updates, answer, undo } = await asked();
    await answer({ action: 'create' });
    await world.advance(5 * MINUTE);
    const { channelId } = await world.game();
    const archive = world.repos.games.transition.bind(world.repos.games);
    world.repos.games.transition = (...args) => {
      world.repos.games.transition = archive;
      world.guild.writes(channelId!, world.person(1));
      return archive(...args);
    };
    await undo();
    await world.advance(10 * MINUTE);
    expect(await world.game()).toMatchObject({ state: 'active', channelId });
    expect((await latest(world)).state).toBe('accepted');
    expect(updates()[0]).toContain('stays, because someone has used it');
  });

  it('has nothing to ask once the game got a channel in another way', async () => {
    const { world, updates, answer, undo } = await asked();
    await answer({ action: 'later' });
    await undo();
    await world.act((g) => g.addGame({ guildId: GUILD, catalogueId: 1, name: 'Factorio' }));
    await world.advance(5 * MINUTE);
    expect((await latest(world)).state).toBe('accepted');
    expect(updates()[0]).toContain('It is getting a channel');
    // The answer from before does not make it a question again.
    expect(await undo()).toEqual({ result: 'too_late' });
    expect((await world.game()).state).toBe('active');
  });

  it('knows no card of another server', async () => {
    const { world, card } = await asked();
    const other = '100000000000000077';
    expect(await world.games.suggestion(other, card.id)).toBeNull();
    expect(
      await world.games.resolveSuggestion(other, card.id, { action: 'create' }, ADMIN),
    ).toEqual({ result: 'already_resolved' });
    expect(await world.games.undoSuggestion(other, card.id, ADMIN)).toEqual({ result: 'too_late' });
  });

  it('asks once, however it is interrupted', async () => {
    await everywhere(
      async () => (await asking()).world,
      async (world) => {
        await world.plays(world.people(4));
        await world.advance(5 * MINUTE);
      },
      async (world, at) => {
        await world.restart();
        await world.plays(world.people(1, 9));
        await world.advance(5 * MINUTE);
        await world.daily();
        const { messages } = world.channel('updates');
        const found = messages.filter((m) => JSON.stringify(m.body).includes(CARD));
        expect(found.length, at).toBe(1);
        expect((await latest(world)).state, at).toBe('open');
      },
    );
  }, 600_000);

  it('can be answered again when the answer is interrupted, and makes one channel', async () => {
    let id = 0;
    const press = (world: World) =>
      world.act((g) => g.resolveSuggestion(GUILD, id, { action: 'create' }, ADMIN));
    await everywhere(
      async () => {
        const { world, card } = await asked();
        ({ id } = card);
        return world;
      },
      press,
      async (world, at) => {
        await world.restart();
        await press(world);
        await world.advance(10 * MINUTE);
        expect(
          world
            .texts()
            .map((c) => c.name)
            .sort(),
          at,
        ).toEqual(['factorio', 'updates']);
        expect((await latest(world)).state, at).toBe('accepted');
        expect((await world.game()).state, at).toBe('active');
      },
    );
  }, 600_000);

  it('undoes it completely or not at all, however it is interrupted', async () => {
    let id = 0;
    const undo = (world: World) => world.act((g) => g.undoSuggestion(GUILD, id, ADMIN));
    await everywhere(
      async () => {
        const { world, card, answer } = await asked();
        ({ id } = card);
        await answer({ action: 'create' });
        await world.advance(5 * MINUTE);
        return world;
      },
      undo,
      async (world, at) => {
        await world.restart();
        await world.advance(10 * MINUTE);
        const [game] = await world.repos.games.list(GUILD);
        const names = world
          .texts()
          .map((c) => c.name)
          .sort();
        expect(names, at).toEqual(game ? ['factorio', 'updates'] : ['updates']);
        expect((await latest(world)).state, at).toBe(game ? 'accepted' : 'open');
      },
    );
  }, 600_000);
});

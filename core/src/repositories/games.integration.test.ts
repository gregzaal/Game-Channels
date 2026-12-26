import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import { games, guildGameMatches, guilds, memberPrefs, playActivity } from '../db/schema.js';
import { startPostgres, type PgTestEnv } from '../test/pgContainer.js';
import { GuildGameRepository } from './guildGames.js';
import { GuildResourceRepository } from './guildResources.js';
import { MembershipRepository } from './memberships.js';
import { OperationRepository } from './operations.js';
import { UpdateRepository } from './updates.js';

const GUILD = '100000000000000001';
const OTHER = '100000000000000002';
const NOW = new Date('2026-12-26T12:00:00.000Z');

describe('the repositories behind the games feature', () => {
  let env: PgTestEnv;
  let db: Database;
  let repo: GuildGameRepository;
  let members: MembershipRepository;
  let ops: OperationRepository;

  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
    repo = new GuildGameRepository(db);
    members = new MembershipRepository(db);
    ops = new OperationRepository(db);
  });
  afterAll(async () => env?.stop());

  beforeEach(async () => {
    await db.execute(sql`TRUNCATE guilds, games, play_activity RESTART IDENTITY CASCADE`);
    await db.insert(guilds).values([{ guildId: GUILD }, { guildId: OTHER }]);
    await db.insert(games).values([
      { name: 'Factorio', source: 'seed' },
      { name: 'Rust', source: 'seed' },
    ]);
  });

  const create = (catalogueId = 1, guildId = GUILD, name = 'Factorio') =>
    repo.create({
      guildId,
      catalogueId,
      name,
      source: 'auto',
      operation: (id) => ({
        kind: 'create',
        step: 'prepare',
        payload: { auto: true },
        idempotencyKey: `create:${id}`,
      }),
    });

  describe('GuildGameRepository', () => {
    it('records a game, its match and its operation together', async () => {
      const result = await create();
      if (!result.created) throw new Error('unexpected');
      expect(result.game).toMatchObject({ state: 'creating', sortKey: 'factorio' });
      expect(result.operation).toMatchObject({ guildGameId: result.game.id, state: 'running' });
      expect((await repo.matching(GUILD, 1))?.id).toBe(result.game.id);
      expect(await repo.matching(OTHER, 1)).toBeUndefined();
    });

    it('creates a game once, however many ask at the same moment', async () => {
      const results = await Promise.all(Array.from({ length: 8 }, () => create()));
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(new Set(results.map((r) => r.game.id)).size).toBe(1);
      expect(await ops.running(GUILD)).toHaveLength(1);
    });

    it('leaves nothing behind when part of it fails', async () => {
      await create();
      const clash = repo.create({
        guildId: GUILD,
        catalogueId: 2,
        name: 'Rust',
        source: 'auto',
        operation: () => ({ kind: 'create', step: 'prepare', idempotencyKey: 'create:1' }),
      });
      await expect(clash).rejects.toThrow();
      expect(await repo.list(GUILD)).toHaveLength(1);
      expect(await repo.matching(GUILD, 2)).toBeUndefined();
    });

    it('replaces an earlier refusal when a game is added after all', async () => {
      await db
        .insert(guildGameMatches)
        .values({ guildId: GUILD, gameId: 1, disposition: 'never_suggest' });
      expect(await repo.disposition(GUILD, 1)).toBe('never_suggest');
      await create();
      expect(await repo.disposition(GUILD, 1)).toBe('match');
    });

    it('can remember that a removed game is unwanted', async () => {
      const { game } = await create();
      await members.set(GUILD, game.id, ['5'], 'joined', 'auto');
      await repo.remove(game.id, { neverSuggest: true });
      expect(await repo.get(GUILD, game.id)).toBeUndefined();
      expect(await members.ofGuild(GUILD)).toEqual([]);
      expect(await repo.disposition(GUILD, 1)).toBe('never_suggest');

      const again = await create();
      await repo.remove(again.game.id);
      expect(await repo.disposition(GUILD, 1)).toBeUndefined();
    });

    it("counts today's automatic games, and this week's players", async () => {
      const { game } = await create();
      const today = new Date(Date.now() - 60_000);
      expect(await repo.countAutomaticSince(GUILD, today)).toBe(1);
      expect(await repo.countAutomaticSince(OTHER, today)).toBe(0);
      const row = (userId: string, lastSeenOn: string) => ({
        guildId: GUILD,
        gameId: 1,
        userId,
        lastSeenOn,
      });
      await db
        .insert(playActivity)
        .values([row('5', '2026-12-26'), row('6', '2026-12-20'), row('7', '2026-12-19')]);
      expect(await repo.weeklyPlayers(GUILD, NOW)).toEqual(new Map([[game.id, 2]]));
    });
  });

  describe('MembershipRepository', () => {
    it('settles only what is still waiting', async () => {
      const { game } = await create();
      await members.set(GUILD, game.id, ['5', '6'], 'joining', 'auto');
      // Someone leaves while Discord is answering.
      await members.set(GUILD, game.id, ['6'], 'leaving');
      await members.settle(game.id, ['5', '6'], 'joining');
      const states = async () =>
        Object.fromEntries((await members.ofGame(game.id)).map((m) => [m.userId, m.state]));
      expect(await states()).toEqual({ 5: 'joined', 6: 'leaving' });
      expect((await members.counts(GUILD)).get(game.id)).toBe(1);
      await members.settle(game.id, ['5', '6'], 'leaving');
      expect(await states()).toEqual({ 5: 'joined', 6: 'left' });
      // The way they came in is kept.
      expect((await members.get(GUILD, '6', game.id))?.source).toBe('auto');
    });

    it('never adds someone who left', async () => {
      const { game } = await create();
      await members.set(GUILD, game.id, ['5'], 'left', 'self');
      expect(await members.addNew(GUILD, game.id, ['5', '6', '6'], 'auto')).toEqual(['6']);
      expect((await members.get(GUILD, '5', game.id))?.state).toBe('left');
    });

    it('finds players who should be added, and nobody else', async () => {
      const { game } = await create();
      const row = (userId: string, over: object = {}) => ({
        guildId: GUILD,
        gameId: 1,
        userId,
        lastSeenOn: '2026-12-25',
        ...over,
      });
      await db
        .insert(playActivity)
        .values([
          row('5'),
          row('6'),
          row('7'),
          row('8', { lastSeenOn: '2026-12-01' }),
          row('9', { gameId: 2 }),
          row('10', { guildId: OTHER }),
        ]);
      await members.set(GUILD, game.id, ['6'], 'left', 'self');
      await db.insert(memberPrefs).values({ guildId: GUILD, userId: '7', autoAdd: false });
      const expected = [{ guildGameId: game.id, userId: '5' }];
      expect(await members.playersToAdd(GUILD, NOW, game.id)).toEqual(expected);
      expect(await members.playersToAdd(GUILD, NOW)).toEqual([]);
      await repo.update(game.id, { state: 'active' });
      expect(await members.playersToAdd(GUILD, NOW)).toEqual(expected);
    });

    it("forgets a person's games here, and keeps their choice and other servers", async () => {
      const { game } = await create();
      const other = await create(1, OTHER);
      await members.set(GUILD, game.id, ['5'], 'joined', 'auto');
      await members.set(OTHER, other.game.id, ['5'], 'joined', 'auto');
      await db.insert(memberPrefs).values({ guildId: GUILD, userId: '5', autoAdd: false });
      await members.forgetPerson(GUILD, '5');
      expect(await members.ofPerson(GUILD, '5')).toEqual([]);
      expect(await members.ofPerson(OTHER, '5')).toHaveLength(1);
      expect(await db.select().from(memberPrefs)).toHaveLength(1);
    });
  });

  describe('OperationRepository', () => {
    const op = (key: string, createdAt: Date) => ({
      guildId: GUILD,
      kind: 'switch_on' as const,
      step: 'start',
      idempotencyKey: key,
      createdAt,
    });

    it('runs them oldest first and skips a key it has seen', async () => {
      const [late, early] = [new Date(2000), new Date(1000)];
      expect(await ops.add([op('b', late), op('a', early)])).toHaveLength(2);
      expect(await ops.add([op('b', early)])).toEqual([]);
      expect((await ops.running(GUILD)).map((o) => o.idempotencyKey)).toEqual(['a', 'b']);
      expect(await ops.running(OTHER)).toEqual([]);
    });

    it('counts attempts per step, and stops listing what is finished', async () => {
      const [row] = await ops.add([op('a', new Date())]);
      expect(await ops.recordFailure(row!.id, 'no')).toBe(1);
      expect(await ops.recordFailure(row!.id, 'no')).toBe(2);
      await ops.advance(row!.id, 'next', { at: 1 });
      expect(await ops.get(row!.id)).toMatchObject({
        step: 'next',
        payload: { at: 1 },
        attempts: 0,
        lastError: null,
      });
      await ops.finish(row!.id, 'done');
      expect(await ops.running(GUILD)).toEqual([]);
      expect(await ops.states([row!.id])).toEqual(new Map([[row!.id, 'done']]));
      expect(await ops.deleteFinished(GUILD, new Date(Date.now() - 60_000))).toBe(0);
      expect(await ops.deleteFinished(GUILD, new Date(Date.now() + 60_000))).toBe(1);
    });
  });

  it('GuildResourceRepository keeps one row per kind and ordinal', async () => {
    const resources = new GuildResourceRepository(db);
    const category = { guildId: GUILD, kind: 'games_category' as const, ordinal: 1 };
    await resources.put({ ...category, discordId: '7', rangeStart: 'm' });
    await resources.put({ ...category, discordId: '8' });
    expect(await resources.list(GUILD)).toMatchObject([{ discordId: '8', rangeStart: 'm' }]);
    await resources.update(GUILD, 'games_category', 1, { rangeStart: null, managed: false });
    expect(await resources.list(GUILD, 'games_category')).toMatchObject([
      { rangeStart: null, managed: false },
    ]);
    await resources.remove(GUILD, 'games_category', 1);
    expect(await resources.list(GUILD)).toEqual([]);
  });

  it('UpdateRepository opens a card once until it is resolved', async () => {
    const cards = new UpdateRepository(db);
    const card = { guildId: GUILD, kind: 'problem' as const, subject: 'guild_game:7' };
    const opened = await Promise.all([cards.open(card), cards.open(card), cards.open(card)]);
    expect(opened.filter((o) => o.isNew)).toHaveLength(1);
    const { id } = opened[0]!.update;
    await cards.setMessage(id, '1', '2');
    expect(await cards.listOpen(GUILD)).toMatchObject([{ id, messageId: '2' }]);
    expect(await cards.resolve(id, 'accepted', '5')).toBe(true);
    expect(await cards.resolve(id, 'dismissed', '6')).toBe(false);
    expect((await cards.get(GUILD, id))?.resolvedBy).toBe('5');
    expect((await cards.open(card)).isNew).toBe(true);
  });
});

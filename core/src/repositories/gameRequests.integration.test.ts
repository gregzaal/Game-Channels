import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import { gameRequests, gameRequestWaits, games, guilds, updates } from '../db/schema.js';
import { startPostgres, type PgTestEnv } from '../test/pgContainer.js';
import { CatalogueRepository } from './catalogue.js';
import {
  GameRequestRepository,
  OPEN_REQUEST_CARDS,
  REQUEST_KEEP_DAYS,
  REQUESTS_PER_DAY,
} from './gameRequests.js';
import { GuildGameRepository } from './guildGames.js';
import { MembershipRepository } from './memberships.js';
import { UpdateRepository } from './updates.js';

const GUILD = '100000000000000001';
const ADMIN = '100000000000000009';
const NOW = new Date('2026-12-26T12:00:00.000Z');
const DAY = 86_400_000;
const after = (days: number): Date => new Date(NOW.getTime() + days * DAY);
const [A, B] = ['a', 'b'] as const;

describe('GameRequestRepository', () => {
  let env: PgTestEnv;
  let db: Database;
  let repo: GameRequestRepository;
  let guildGames: GuildGameRepository;
  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
    repo = new GameRequestRepository(db);
    guildGames = new GuildGameRepository(db);
  });
  afterAll(async () => env?.stop());
  beforeEach(async () => {
    await db.execute(sql`TRUNCATE guilds, games, play_activity RESTART IDENTITY CASCADE`);
    await db.insert(guilds).values({ guildId: GUILD });
    await db
      .insert(games)
      .values(
        Array.from({ length: 20 }, (_, i) => ({ name: `Game ${i + 1}`, source: 'seed' as const })),
      );
  });

  const ask = (userId: string, catalogueId = 1, now = NOW) =>
    repo.ask({
      guildId: GUILD,
      userId,
      catalogueId,
      subject: `game:${catalogueId}`,
      name: `Game ${catalogueId}`,
      now,
    });
  const newest = async () =>
    (await new UpdateRepository(db).latestAbout(GUILD, 'create', 'game:1'))!;
  const refuse = async (now = NOW, never = false) =>
    repo.refuse({
      guildId: GUILD,
      updateId: (await newest()).id,
      catalogueId: 1,
      byUserId: ADMIN,
      never,
      payload: { action: never ? 'never' : 'later' },
      snoozeUntil: null,
      now,
    });
  const unrefuse = async (never = false) => {
    const card = await newest();
    const { asked } = card.payload as { asked: number };
    return repo.unrefuse(card, { catalogueId: 1, never, asked, payload: { name: 'Game 1' } });
  };
  const create = (catalogueId = 1) =>
    guildGames.create({
      guildId: GUILD,
      catalogueId,
      name: 'Game',
      source: 'manual',
      operation: (id) => ({
        kind: 'create',
        step: 'prepare',
        payload: {},
        idempotencyKey: `create:${id}`,
      }),
    });

  it('opens one card, however many ask at the same moment', async () => {
    const asked = await Promise.all(Array.from({ length: 8 }, (_, i) => ask(`u${i}`)));
    expect(asked.filter((a) => a.result === 'sent')).toHaveLength(1);
    expect(asked.filter((a) => a.result === 'joined')).toHaveLength(7);
    expect(await db.select().from(updates)).toHaveLength(1);
    const { id } = await newest();
    expect((await repo.waitingOn([id])).get(id)).toHaveLength(8);
    expect(await ask('u0')).toEqual({ result: 'again' });
  });

  it('allows three in 24 hours, also when the last is used twice at once', async () => {
    expect(await ask(A, 1)).toMatchObject({ result: 'sent', left: 2 });
    expect(await ask(A, 2, new Date(NOW.getTime() + 1000))).toMatchObject({ left: 1 });
    const both = await Promise.all([ask(A, 3), ask(A, 4)]);
    expect(both.map((a) => a.result).sort()).toEqual(['limit', 'sent']);
    expect(await repo.limitOf(GUILD, A, NOW)).toEqual({ result: 'limit', until: after(1) });
    // Adding a name to someone else's request is free.
    await ask(B, 5);
    expect((await ask(A, 5)).result).toBe('joined');
    expect((await ask(A, 6, new Date(after(1).getTime() - 1))).result).toBe('limit');
    expect((await ask(A, 6, after(1))).result).toBe('sent');
    expect(REQUESTS_PER_DAY).toBe(3);
  });

  it('keeps to a number of open requests per server, also at the same moment', async () => {
    const asked = await Promise.all(
      Array.from({ length: OPEN_REQUEST_CARDS + 4 }, (_, i) => ask(`u${i}`, i + 1)),
    );
    expect(asked.filter((a) => a.result === 'sent')).toHaveLength(OPEN_REQUEST_CARDS);
    expect(asked.filter((a) => a.result === 'full')).toHaveLength(4);
  });

  it('waits a day for everyone, and 7 days doubling for each who asked', async () => {
    let now = NOW;
    for (const days of [7, 14, 28, 56]) {
      expect((await ask(A, 1, now)).result).toBe('sent');
      expect(await refuse(now)).toEqual([{ userId: A, days }]);
      const at = (d: number) => new Date(now.getTime() + d * DAY);
      expect(await ask(B, 1, now)).toEqual({ result: 'later', until: at(1) });
      expect(await ask(A, 1, at(1))).toEqual({ result: 'wait', until: at(days) });
      now = at(days);
    }
    expect((await ask(B, 1, now)).result).toBe('sent');
  });

  it('never runs out of dates', async () => {
    await ask(A);
    await refuse();
    await db.update(gameRequestWaits).set({ refusals: 500, until: NOW });
    expect((await ask(A)).result).toBe('sent');
    await refuse();
    expect((await ask(A)).result).toBe('wait');
  });

  it('counts one answer when two admins press at once', async () => {
    await ask(A);
    const answers = await Promise.all([refuse(), refuse()]);
    expect(answers.filter(Boolean)).toEqual([[{ userId: A, days: 7 }]]);
    expect((await db.select().from(gameRequestWaits)).map((w) => w.refusals)).toEqual([1, 1]);
  });

  it('gives back the earlier wait on undo, once', async () => {
    await ask(A);
    await refuse();
    await ask(A, 1, after(7));
    const before = await db.select().from(gameRequestWaits).where(eq(gameRequestWaits.userId, A));
    await refuse(after(7));
    expect(await unrefuse()).toBe(true);
    const [wait] = await db.select().from(gameRequestWaits).where(eq(gameRequestWaits.userId, A));
    expect(wait).toMatchObject({ refusals: 1, until: before[0]!.until });
    expect(await ask(A, 1, after(7))).toEqual({ result: 'again' });
    expect(await unrefuse()).toBe(false);
    // And the wait goes on from there.
    expect(await refuse(after(7))).toEqual([{ userId: A, days: 14 }]);
  });

  it('does not undo what a newer card or a channel has overtaken', async () => {
    await ask(A);
    await refuse();
    const old = await newest();
    await create();
    expect(await unrefuse()).toBe(false);
    await db.execute(sql`DELETE FROM guild_games`);
    await ask(B, 1, after(1));
    const again = { catalogueId: 1, never: false, asked: 1, payload: {} };
    expect(await repo.unrefuse(old, again)).toBe(false);
  });

  it('takes no requests after "never", until that is undone', async () => {
    await ask(A);
    await refuse(NOW, true);
    expect(await ask(B, 1, after(1000))).toEqual({ result: 'never' });
    expect(await unrefuse(true)).toBe(true);
    expect(await ask(B)).toMatchObject({ result: 'joined' });
  });

  it('adds everyone who asked, ends the waits, and names each to be told once', async () => {
    await ask(A);
    await refuse();
    await ask(B, 1, after(1));
    const made = await create();
    expect((await ask('c', 1, after(1))).result).toBe('has_channel');
    const id = made.game.id;
    expect(await repo.addAsked(GUILD, id)).toEqual([B]);
    expect(await repo.addAsked(GUILD, id)).toEqual([]);
    expect(await db.select().from(gameRequestWaits)).toEqual([]);
    // Nobody is told before they are in it.
    const members = new MembershipRepository(db);
    expect(await members.get(GUILD, B, id)).toMatchObject({ state: 'joining', source: 'self' });
    await members.set(GUILD, id, [B], 'joined');
    const told = await Promise.all([repo.takeToTell(GUILD, id), repo.takeToTell(GUILD, id)]);
    expect(told.flat()).toEqual([B]);
  });

  it('forgets someone who left, and what is a month old', async () => {
    await ask(A);
    await ask(B);
    const { id } = await newest();
    await refuse();
    await unrefuse();
    await db.update(gameRequestWaits).set({ until: NOW });
    expect(await repo.somePeople(GUILD, '2026-12-26', 10)).toEqual(expect.arrayContaining([A, B]));
    expect(await repo.forgetPerson(GUILD, A)).toEqual([id]);
    expect(await repo.somePeople(GUILD, '2026-12-26', 10)).toEqual([B]);
    expect(await repo.purge(after(REQUEST_KEEP_DAYS))).toBe(0);
    expect(await repo.purge(after(REQUEST_KEEP_DAYS + 1))).toBe(1);
    await ask(A);
    await refuse();
    await new MembershipRepository(db).forgetPerson(GUILD, A);
    expect(await db.select().from(gameRequests)).toEqual([]);
    const left = await db.select().from(gameRequestWaits);
    expect(left.map((w) => w.userId)).toEqual(['everyone']);
  });

  it('keeps a name that is only in the catalogue because someone asked for it', async () => {
    const catalogue = new CatalogueRepository(db);
    await catalogue.observe([{ name: 'Zorblax', normName: 'zorblax', applicationId: null }]);
    const { rows } = await db.execute<{ id: number }>(
      sql`SELECT id FROM games WHERE name = 'Zorblax'`,
    );
    await ask(A, rows[0]!.id);
    await db.execute(sql`UPDATE games SET created_at = '2020-01-01'`);
    await catalogue.deleteUnusedObserved(NOW);
    const { rows: still } = await db.execute(sql`SELECT id FROM games WHERE name = 'Zorblax'`);
    expect(still).toHaveLength(1);
  });
});

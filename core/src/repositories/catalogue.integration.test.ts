import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Catalogue } from '../catalogue/catalogue.js';
import {
  formatSeed,
  readSeed,
  catalogueSeedSchema,
  type CatalogueSeed,
} from '../catalogue/seed.js';
import { PgNotifier } from '../db/notify.js';
import { createLogger } from '../logger.js';
import { startPostgres, type PgTestEnv } from '../test/pgContainer.js';
import { CatalogueRepository } from './catalogue.js';

const logger = createLogger({ level: 'silent' });
const seed = (version: number, games: CatalogueSeed['games']): CatalogueSeed => ({
  version,
  games,
});
const observed = (name: string, applicationId: string | null = null) => ({
  name,
  normName: name.toLowerCase(),
  applicationId,
});
const APP = '100000000000000001';

describe('CatalogueRepository', () => {
  let env: PgTestEnv;
  let repo: CatalogueRepository;
  beforeAll(async () => {
    env = await startPostgres();
    repo = new CatalogueRepository(env.handle.db);
  }, 180_000);
  afterAll(() => env?.stop());
  beforeEach(async () => {
    await env.handle.db.execute(
      sql`TRUNCATE games, game_names, game_app_ids, catalogue_state, guild_game_matches, play_activity, guilds, ops_audit CASCADE`,
    );
  });
  const names = async () => (await repo.load()).games.map((g) => g.name).sort();
  const idOf = async (name: string) => (await repo.load()).games.find((g) => g.name === name)!.id;

  it('applies the released seed once', async () => {
    const released = await readSeed();
    expect(await repo.applySeed(released, { overwrite: false })).toMatchObject({ applied: true });
    expect(await repo.applySeed(released, { overwrite: true })).toMatchObject({ applied: false });
    const { games, common } = await repo.load();
    expect(games).toHaveLength(released.games.length);
    expect(common).toHaveLength(released.games.filter((g) => g.commonRank).length);
  });

  it('creates one game when many sources see a new name at once', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => repo.observe([observed('New Game', APP)])),
    );
    expect(new Set(results.map(([k]) => k!.game.id)).size).toBe(1);
    expect(await names()).toEqual(['New Game']);
  });

  it('finds games by what people type, apps last, and never a name nobody has looked at', async () => {
    const games: CatalogueSeed['games'] = [
      { name: 'Counter-Strike 2', kind: 'game', commonRank: 1, names: ['CS2'] },
      { name: 'Factorio', kind: 'game' },
      { name: 'Factory Planner', kind: 'app' },
    ];
    await repo.applySeed(seed(1, games), { overwrite: false });
    await repo.observe([observed('Factorio Secret Server')]);
    const notifier = new PgNotifier(env.connectionString, logger);
    await notifier.connect();
    const catalogue = new Catalogue({ repo, notifier, logger });
    await catalogue.start();
    try {
      const found = (typed: string) => catalogue.search(typed, 25).map((g) => g.name);
      expect(found('')).toEqual(['Counter-Strike 2']);
      expect(found('cs2')).toEqual(['Counter-Strike 2']);
      expect(found('fact')).toEqual(['Factorio', 'Factory Planner']);
      expect(catalogue.search('fact', 1)).toHaveLength(1);
    } finally {
      catalogue.stop();
      await notifier.close();
    }
  });

  it('keeps an owner edit on a hosted release, and overwrites it on a self-hosted one', async () => {
    await repo.applySeed(seed(1, [{ name: 'Tool', kind: 'game', commonRank: 1 }]), {
      overwrite: false,
    });
    await repo.put({ name: 'Tool', kind: 'app' }, 'cli:test');
    await repo.put({ name: 'Mine', kind: 'game' }, 'cli:test');
    await repo.setCommon(['Mine'], 'cli:test');

    const next = seed(2, [
      { name: 'Tool', kind: 'game', commonRank: 1 },
      { name: 'Added', kind: 'game', commonRank: 2 },
    ]);
    await repo.applySeed(next, { overwrite: false });
    let now = await repo.load();
    expect(now.games.find((g) => g.name === 'Tool')?.kind).toBe('app');
    expect(now.common.map((g) => g.name)).toEqual(['Mine']);
    expect(await names()).toEqual(['Added', 'Mine', 'Tool']);

    await repo.applySeed({ ...next, version: 3 }, { overwrite: true });
    now = await repo.load();
    expect(now.games.find((g) => g.name === 'Tool')?.kind).toBe('game');
    expect(now.common.map((g) => g.name)).toEqual(['Tool', 'Added']);
  });

  it("moves an observed game's channel and activity to the game a release says it is", async () => {
    const [seen] = await repo.observe([observed('Lunar Client')]);
    const { db } = env.handle;
    await db.execute(sql`INSERT INTO guilds (guild_id) VALUES ('1')`);
    await db.execute(
      sql`INSERT INTO guild_game_matches (guild_id, game_id, disposition) VALUES ('1', ${seen!.game.id}, 'ignore')`,
    );
    await db.execute(
      sql`INSERT INTO play_activity VALUES ('1', ${seen!.game.id}, '2', '2026-01-01')`,
    );
    await repo.applySeed(seed(1, [{ name: 'Minecraft', kind: 'game', names: ['Lunar Client'] }]), {
      overwrite: false,
    });
    const id = await idOf('Minecraft');
    expect(await names()).toEqual(['Minecraft']);
    for (const table of ['guild_game_matches', 'play_activity']) {
      const { rows } = await db.execute(sql`SELECT game_id FROM ${sql.identifier(table)}`);
      expect(rows.map((r) => Number(r.game_id))).toEqual([id]);
    }
  });

  it('refuses edits that would take a name from another game', async () => {
    await repo.put({ name: 'One', kind: 'game', names: ['Uno'] }, 'cli:test');
    await expect(
      repo.put({ name: 'Two', kind: 'game', names: ['Uno'] }, 'cli:test'),
    ).rejects.toThrow('Uno already means One.');
    await expect(repo.setCommon(['One', 'Uno'], 'cli:test')).rejects.toThrow('twice');
    await expect(repo.setCommon(['Nope'], 'cli:test')).rejects.toThrow('Not in the catalogue');
    expect(await names()).toEqual(['One']);
  });

  it('exports a seed that gives the same catalogue back', async () => {
    const before = seed(1, [
      { name: 'B', kind: 'game', commonRank: 1, names: ['Bee'], applicationIds: [APP] },
      { name: 'A', kind: 'app' },
    ]);
    await repo.applySeed(before, { overwrite: false });
    await repo.observe([observed('Seen Once')]);
    const exported = await repo.exportSeed(2, ['B', 'A']);
    expect(exported).toEqual({ ...before, version: 2 });
    expect(catalogueSeedSchema.parse(JSON.parse(formatSeed(exported)))).toEqual(exported);
  });

  it('deletes only observed names that are old and unused', async () => {
    const [old, used] = await repo.observe([observed('Old'), observed('Used')]);
    await repo.observe([observed('Fresh')]);
    const { db } = env.handle;
    await db.execute(
      sql`UPDATE games SET created_at = now() - interval '9 days' WHERE id IN (${old!.game.id}, ${used!.game.id})`,
    );
    await db.execute(
      sql`INSERT INTO play_activity VALUES ('1', ${used!.game.id}, '2', '2026-01-01')`,
    );
    expect(await repo.deleteUnusedObserved(new Date())).toBe(1);
    expect(await names()).toEqual(['Fresh', 'Used']);
  });

  it('tells a running bot about an edit, and records who made it', async () => {
    const notifier = new PgNotifier(env.connectionString, logger);
    await notifier.connect();
    const catalogue = new Catalogue({ repo, notifier, logger });
    await catalogue.start();
    try {
      expect(catalogue.byName('hades ii')).toBeUndefined();
      await repo.put({ name: 'Hades II', kind: 'game' }, 'cli:test');
      await vi.waitFor(() => expect(catalogue.byName('hades ii')?.name).toBe('Hades II'));
      const { rows } = await env.handle.db.execute(sql`SELECT actor, action FROM ops_audit`);
      expect(rows).toEqual([{ actor: 'cli:test', action: 'catalogue.add' }]);

      // `catalogue set-common` in the CLI.
      await repo.setCommon(['Hades II'], 'cli:test');
      await vi.waitFor(() => expect(catalogue.common.map((g) => g.name)).toEqual(['Hades II']));
    } finally {
      catalogue.stop();
      await notifier.close();
    }
  });
});

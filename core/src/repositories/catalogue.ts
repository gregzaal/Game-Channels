import { eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { MAX_COMMON_GAMES, type CatalogueSeed, type SeedGame } from '../catalogue/seed.js';
import type { Database } from '../db/client.js';
import { CATALOGUE_CHANGED_CHANNEL } from '../db/notify.js';
import { catalogueState, gameAppIds, gameNames, games, opsAudit } from '../db/schema.js';
import type { GameKind } from '../domain/gameTypes.js';
import type { CatalogueGame, Learned, NewCatalogueGame } from '../domain/matching.js';
import { cleanGameName, normaliseGameName } from '../domain/names.js';
import { ACTIVITY_DAYS } from '../domain/thresholds.js';

/** Serialises every catalogue write, so two sources of one name can't both create it. */
const CATALOGUE_ADVISORY_LOCK = 0x5a7c_0005;

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

export interface CommonGame {
  gameId: number;
  name: string;
  rank: number;
}

export interface CatalogueSnapshot {
  games: CatalogueGame[];
  names: { normName: string; gameId: number }[];
  applicationIds: { applicationId: string; gameId: number }[];
  common: CommonGame[];
}

/** A name with the game it means, after {@link CatalogueRepository.observe}. */
export interface KnownName {
  normName: string;
  game: CatalogueGame;
  /** The application id now stored for the game, if one came with the name. */
  applicationId: string | null;
}

/** An edit that can't be made as asked. Its message is for the person who asked. */
export class CatalogueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogueError';
  }
}

export interface CatalogueEntry {
  name: string;
  kind: 'game' | 'app';
  names?: readonly string[] | undefined;
  applicationIds?: readonly string[] | undefined;
}

/** Cleans a name the way a name from Discord is cleaned, so that the two compare equal. */
function clean(raw: string): { display: string; norm: string } {
  const display = cleanGameName(raw);
  const norm = display === null ? '' : normaliseGameName(display);
  if (display === null || norm === '') throw new CatalogueError(`"${raw}" is not a usable name.`);
  return { display, norm };
}

/**
 * The global catalogue of games and apps.
 *
 * What the bot sees by itself goes through {@link observe} and {@link learn}, which tell
 * nobody: another instance finds the row when it needs it. Every edit a person makes, and
 * every seed, goes through {@link edit}, which writes the audit row and tells all bots to
 * reload, in the same transaction.
 */
export class CatalogueRepository {
  constructor(private readonly db: Database) {}

  async load(): Promise<CatalogueSnapshot> {
    return this.db.transaction(
      async (tx) => {
        const all = await tx
          .select({ id: games.id, name: games.name, kind: games.kind, rank: games.commonRank })
          .from(games);
        const names = await tx
          .select({ normName: gameNames.normName, gameId: gameNames.gameId })
          .from(gameNames);
        const applicationIds = await tx.select().from(gameAppIds);
        return {
          games: all.map(({ id, name, kind }) => ({ id, name, kind })),
          names,
          applicationIds,
          common: all
            .flatMap(({ id, name, rank }) => (rank === null ? [] : [{ gameId: id, name, rank }]))
            .sort((a, b) => a.rank - b.rank),
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  /**
   * Finds or creates a game for each name. When two sources report a new name at once, one
   * creates it and the other gets the same game back.
   */
  async observe(items: readonly NewCatalogueGame[]): Promise<KnownName[]> {
    const wanted = new Map(items.map((item) => [item.normName, item]));
    if (wanted.size === 0) return [];
    return this.db.transaction(async (tx) => {
      await lock(tx);
      const found = await owners(tx, [...wanted.keys()]);
      const known: KnownName[] = [];
      for (const [normName, item] of wanted) {
        const existing = found.get(normName);
        if (existing) {
          known.push({ normName, game: existing, applicationId: null });
          continue;
        }
        const id = await create(tx, item.name, 'unknown', 'observed');
        await tx.insert(gameNames).values({ normName, gameId: id, displayName: item.name });
        let applicationId: string | null = null;
        if (item.applicationId) {
          const added = await tx
            .insert(gameAppIds)
            .values({ applicationId: item.applicationId, gameId: id })
            .onConflictDoNothing()
            .returning();
          if (added.length > 0) applicationId = item.applicationId;
        }
        known.push({ normName, game: { id, name: item.name, kind: 'unknown' }, applicationId });
      }
      return known;
    });
  }

  /** Stores further application ids of known games. Never changes what one already means. */
  async learn(items: readonly Learned[]): Promise<void> {
    if (items.length === 0) return;
    await this.db.transaction(async (tx) => {
      await lock(tx);
      for (const { gameId, applicationId } of items) {
        await tx.execute(sql`
          INSERT INTO game_app_ids (application_id, game_id)
          SELECT ${applicationId}, ${gameId}::bigint
           WHERE EXISTS (SELECT 1 FROM games WHERE id = ${gameId})
          ON CONFLICT DO NOTHING`);
      }
    });
  }

  /** Replaces the list of common games, first one first. */
  async setCommon(names: readonly string[], actor: string): Promise<CommonGame[]> {
    if (names.length > MAX_COMMON_GAMES) {
      throw new CatalogueError(`At most ${MAX_COMMON_GAMES} games can be common.`);
    }
    return this.edit(actor, 'catalogue.set_common', async (tx) => {
      const wanted = names.map(clean);
      const found = await owners(
        tx,
        wanted.map((w) => w.norm),
      );
      const missing = wanted.filter((w) => !found.has(w.norm)).map((w) => w.display);
      if (missing.length > 0) {
        throw new CatalogueError(`Not in the catalogue: ${missing.join(', ')}. Add them first.`);
      }
      const chosen = wanted.map((w) => found.get(w.norm)!);
      const app = chosen.find((g) => g.kind === 'app');
      if (app) throw new CatalogueError(`${app.name} is on the ignore list.`);
      const twice = chosen.find((g, i) => chosen.findIndex((o) => o.id === g.id) !== i);
      if (twice) throw new CatalogueError(`${twice.name} is on the list twice.`);

      await setRanks(tx, new Map(chosen.map((g, i) => [g.id, i + 1])));
      const common = chosen.map((g, i) => ({ gameId: g.id, name: g.name, rank: i + 1 }));
      return { result: common, details: { games: common.map((g) => g.name) } };
    });
  }

  /**
   * Adds a game or an app, or changes the one with that name. With `kind: 'app'` this is
   * how a name gets ignored everywhere.
   */
  async put(entry: CatalogueEntry, actor: string): Promise<CatalogueGame> {
    const action = entry.kind === 'app' ? 'catalogue.ignore' : 'catalogue.add';
    return this.edit(actor, action, async (tx) => {
      const id = await store(tx, entry, { source: 'admin', overwrite: true, strict: true });
      const [row] = await tx.select().from(games).where(eq(games.id, id));
      return {
        result: { id, name: row!.name, kind: row!.kind },
        details: { game: row!.name, kind: entry.kind, names: entry.names ?? [] },
      };
    });
  }

  /**
   * Applies a release's seed, once per version.
   *
   * With `overwrite`, the seed wins: self-hosted bots get the list as it was released.
   * Without it, only what is missing is added, so a deploy never undoes the owner's edits.
   * Entries the bot made up by itself from a name it saw are not edits, and give way.
   */
  async applySeed(
    seed: CatalogueSeed,
    options: { overwrite: boolean },
  ): Promise<{ applied: boolean; previous: number }> {
    const current = await this.seedVersion();
    if (current >= seed.version) return { applied: false, previous: current };

    return this.edit<{ applied: boolean; previous: number }>(
      'seed',
      'catalogue.seed',
      async (tx) => {
        const previous = await storedVersion(tx);
        if (previous >= seed.version) {
          return { result: { applied: false, previous }, details: null };
        }
        const ids = new Map<SeedGame, number>();
        for (const game of seed.games) {
          ids.set(game, await store(tx, game, { source: 'seed', ...options, strict: false }));
        }
        const [anyCommon] = await tx
          .select({ id: games.id })
          .from(games)
          .where(isNotNull(games.commonRank))
          .limit(1);
        if (options.overwrite || !anyCommon) {
          const ranked = seed.games.flatMap((g) =>
            g.commonRank === undefined ? [] : [[ids.get(g)!, g.commonRank] as const],
          );
          await setRanks(tx, new Map(ranked));
        }
        await tx
          .insert(catalogueState)
          .values({ id: 1, seedVersion: seed.version })
          .onConflictDoUpdate({
            target: catalogueState.id,
            set: { seedVersion: seed.version, updatedAt: new Date() },
          });
        return {
          result: { applied: true, previous },
          details: { version: seed.version, previous, overwrite: options.overwrite },
        };
      },
    );
  }

  /** The catalogue as a seed, in the given order, without what the bot only observed. */
  async exportSeed(version: number, order: readonly string[] = []): Promise<CatalogueSeed> {
    const rows = await this.db.select().from(games).where(ne(games.source, 'observed'));
    const names = await this.db.select().from(gameNames);
    const appIds = await this.db.select().from(gameAppIds);
    const position = new Map(order.map((name, i) => [normaliseGameName(name), i]));
    const place = (name: string): number => position.get(normaliseGameName(name)) ?? order.length;

    const sorted = [...rows].sort(
      (a, b) => place(a.name) - place(b.name) || (a.name < b.name ? -1 : 1),
    );
    return {
      version,
      games: sorted.map((row) => {
        const others = names
          .filter((n) => n.gameId === row.id && n.normName !== normaliseGameName(row.name))
          .map((n) => n.displayName)
          .sort();
        const ids = appIds
          .filter((a) => a.gameId === row.id)
          .map((a) => a.applicationId)
          .sort();
        return {
          name: row.name,
          kind: row.kind === 'app' ? 'app' : 'game',
          ...(row.commonRank === null ? {} : { commonRank: row.commonRank }),
          ...(others.length > 0 ? { names: others } : {}),
          ...(ids.length > 0 ? { applicationIds: ids } : {}),
        };
      }),
    };
  }

  seedVersion(): Promise<number> {
    return storedVersion(this.db);
  }

  /**
   * Deletes names the bot saw once and nothing uses. Anyone can make a program report
   * any name, so without this the catalogue would only ever grow.
   */
  async deleteUnusedObserved(now: Date): Promise<number> {
    const before = new Date(now.getTime() - ACTIVITY_DAYS * 86_400_000);
    return this.db.transaction(async (tx) => {
      await lock(tx);
      const result = await tx.execute(sql`
        DELETE FROM games g
         WHERE g.source = 'observed' AND g.common_rank IS NULL
           AND g.created_at < ${before.toISOString()}::timestamptz
           AND NOT EXISTS (SELECT 1 FROM guild_game_matches m WHERE m.game_id = g.id)
           AND NOT EXISTS (SELECT 1 FROM updates u WHERE u.game_id = g.id AND u.state = 'open')
           AND NOT EXISTS (SELECT 1 FROM game_requests r WHERE r.game_id = g.id)
           AND NOT EXISTS (SELECT 1 FROM game_request_waits w WHERE w.game_id = g.id)
           AND g.id NOT IN (SELECT game_id FROM play_activity)
      `);
      const deleted = result.rowCount ?? 0;
      if (deleted > 0) await notifyChanged(tx);
      return deleted;
    });
  }

  /** The one way to edit: the change, its audit row and the message to every bot. */
  private edit<T>(
    actor: string,
    action: string,
    change: (tx: Tx) => Promise<{ result: T; details: Record<string, unknown> | null }>,
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      await lock(tx);
      const { result, details } = await change(tx);
      if (details) {
        await tx.insert(opsAudit).values({ actor, action, target: 'catalogue', details });
        await notifyChanged(tx);
      }
      return result;
    });
  }
}

const lock = (tx: Tx): Promise<unknown> =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(${CATALOGUE_ADVISORY_LOCK}, 0)`);

/** Postgres sends it when the transaction commits, and not at all if it fails. */
const notifyChanged = (tx: Tx): Promise<unknown> =>
  tx.execute(sql`SELECT pg_notify(${CATALOGUE_CHANGED_CHANNEL}, '')`);

async function storedVersion(db: Database | Tx): Promise<number> {
  const [row] = await db.select().from(catalogueState);
  return row?.seedVersion ?? 0;
}

type OwnedGame = CatalogueGame & { source: (typeof games.$inferSelect)['source'] };

const ownedColumns = { id: games.id, name: games.name, kind: games.kind, source: games.source };

/** Which game each of these normalised names means now. */
async function owners(tx: Tx, normNames: readonly string[]): Promise<Map<string, OwnedGame>> {
  if (normNames.length === 0) return new Map();
  const rows = await tx
    .select({ normName: gameNames.normName, ...ownedColumns })
    .from(gameNames)
    .innerJoin(games, eq(games.id, gameNames.gameId))
    .where(inArray(gameNames.normName, [...normNames]));
  return new Map(rows.map(({ normName, ...game }) => [normName, game]));
}

async function appIdOwners(tx: Tx, ids: readonly string[]): Promise<Map<string, OwnedGame>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ applicationId: gameAppIds.applicationId, ...ownedColumns })
    .from(gameAppIds)
    .innerJoin(games, eq(games.id, gameAppIds.gameId))
    .where(inArray(gameAppIds.applicationId, [...ids]));
  return new Map(rows.map(({ applicationId, ...game }) => [applicationId, game]));
}

async function create(
  tx: Tx,
  name: string,
  kind: GameKind,
  source: OwnedGame['source'],
): Promise<number> {
  const [row] = await tx.insert(games).values({ name, kind, source }).returning({ id: games.id });
  return row!.id;
}

/** Cleared first, because two games can't share a rank even for a moment. */
async function setRanks(tx: Tx, ranks: ReadonlyMap<number, number>): Promise<void> {
  await tx
    .update(games)
    .set({ commonRank: null, updatedAt: new Date() })
    .where(isNotNull(games.commonRank));
  for (const [id, rank] of ranks) {
    await tx.update(games).set({ commonRank: rank, updatedAt: new Date() }).where(eq(games.id, id));
  }
}

interface StoreOptions {
  source: 'seed' | 'admin';
  /** Change what is there. Otherwise only add, and only take from observed entries. */
  overwrite: boolean;
  /** Refuse to take a name from another edited entry, instead of moving it. */
  strict: boolean;
}

/** Adds or updates one entry with all its names and ids. Returns its game. */
async function store(tx: Tx, entry: CatalogueEntry, options: StoreOptions): Promise<number> {
  const primary = clean(entry.name);
  const names = new Map((entry.names ?? []).map(clean).map((n) => [n.norm, n.display]));
  names.set(primary.norm, primary.display);
  const applicationIds = [...new Set(entry.applicationIds ?? [])];
  const nameOwners = await owners(tx, [...names.keys()]);
  const idOwners = await appIdOwners(tx, applicationIds);

  const own = nameOwners.get(primary.norm);
  let target: OwnedGame | undefined;
  if (own && normaliseGameName(own.name) === primary.norm) {
    target = own;
  } else if (own && own.source !== 'observed' && options.strict) {
    throw new CatalogueError(`${primary.display} already means ${own.name}.`);
  } else if (own && own.source !== 'observed' && !options.overwrite) {
    // Someone decided that this name means another game. Leave all of it alone.
    return own.id;
  } else if (!own && !options.strict) {
    // The game under its old name, when a release renames one.
    target = [...nameOwners.values(), ...idOwners.values()].find((g) => g.source === 'seed');
  }

  const id = target?.id ?? (await create(tx, primary.display, entry.kind, options.source));
  if (target && (options.overwrite || target.source === 'observed')) {
    await tx
      .update(games)
      .set({
        name: primary.display,
        kind: entry.kind,
        source: options.source,
        ...(entry.kind === 'app' ? { commonRank: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(games.id, id));
  }

  const lost = new Set<number>();
  /** Whether this entry may have something `owner` holds now. */
  const mayTake = (owner: OwnedGame | undefined, what: string): boolean => {
    if (!owner) return true;
    if (owner.id === id) return false;
    if (owner.source !== 'observed') {
      if (options.strict) throw new CatalogueError(`${what} already means ${owner.name}.`);
      if (!options.overwrite) return false;
    }
    lost.add(owner.id);
    return true;
  };
  for (const [normName, displayName] of names) {
    if (!mayTake(nameOwners.get(normName), displayName)) continue;
    await tx
      .insert(gameNames)
      .values({ normName, gameId: id, displayName })
      .onConflictDoUpdate({ target: gameNames.normName, set: { gameId: id, displayName } });
  }
  for (const applicationId of applicationIds) {
    if (!mayTake(idOwners.get(applicationId), applicationId)) continue;
    await tx
      .insert(gameAppIds)
      .values({ applicationId, gameId: id })
      .onConflictDoUpdate({ target: gameAppIds.applicationId, set: { gameId: id } });
  }
  for (const old of lost) await absorbIfNameless(tx, old, id);
  return id;
}

/**
 * Moves everything about a game that lost its last name to the game that took it. A server
 * with a channel for "Lunar Client" keeps that channel when a release says the name means
 * Minecraft, unless it has a Minecraft channel already.
 */
async function absorbIfNameless(tx: Tx, from: number, to: number): Promise<void> {
  const [name] = await tx.select().from(gameNames).where(eq(gameNames.gameId, from)).limit(1);
  if (name) return;
  await tx.execute(sql`
    UPDATE guild_game_matches m SET game_id = ${to}
     WHERE m.game_id = ${from} AND NOT EXISTS (
       SELECT 1 FROM guild_game_matches o WHERE o.guild_id = m.guild_id AND o.game_id = ${to})`);
  await tx.execute(sql`DELETE FROM guild_game_matches WHERE game_id = ${from}`);
  await tx.execute(sql`
    INSERT INTO play_activity (guild_id, game_id, user_id, last_seen_on)
    SELECT guild_id, ${to}::bigint, user_id, last_seen_on FROM play_activity WHERE game_id = ${from}
    ON CONFLICT (guild_id, game_id, user_id) DO UPDATE
      SET last_seen_on = greatest(play_activity.last_seen_on, excluded.last_seen_on)`);
  await tx.execute(sql`DELETE FROM play_activity WHERE game_id = ${from}`);
  // The card of a game is found by its subject, and only one may be open.
  await tx.execute(sql`
    UPDATE updates u SET game_id = ${to}, subject = CASE
        WHEN u.subject = ${`game:${from}`} AND NOT (u.state = 'open' AND EXISTS (
          SELECT 1 FROM updates o WHERE o.guild_id = u.guild_id AND o.kind = u.kind
             AND o.subject = ${`game:${to}`} AND o.state = 'open'))
        THEN ${`game:${to}`} ELSE u.subject END
     WHERE u.game_id = ${from}`);
  await tx.execute(sql`UPDATE game_requests SET game_id = ${to} WHERE game_id = ${from}`);
  await tx.execute(sql`
    INSERT INTO game_request_waits (guild_id, game_id, user_id, refusals, until, was_until)
    SELECT guild_id, ${to}::bigint, user_id, refusals, until, was_until
      FROM game_request_waits WHERE game_id = ${from}
    ON CONFLICT DO NOTHING`);
  await tx.execute(sql`DELETE FROM game_request_waits WHERE game_id = ${from}`);
  await tx.update(gameAppIds).set({ gameId: to }).where(eq(gameAppIds.gameId, from));
  await tx.delete(games).where(eq(games.id, from));
}

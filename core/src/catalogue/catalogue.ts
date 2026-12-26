import { CATALOGUE_CHANGED_CHANNEL, type PgNotifier } from '../db/notify.js';
import type {
  CatalogueGame,
  CatalogueLookup,
  Learned,
  NewCatalogueGame,
} from '../domain/matching.js';
import { nameMatch, searchKey } from '../domain/searchNames.js';
import type { Logger } from '../logger.js';
import type { CatalogueRepository, CommonGame } from '../repositories/catalogue.js';

const RELOAD_EVERY_MS = 60 * 60_000;

/**
 * The catalogue in memory, for looking up what every presence event names.
 *
 * Reloaded when someone edits it, when the notifier reconnects, and hourly in case a
 * message was missed. An entry another instance added in between is simply not found, and
 * {@link observe} then returns the existing one.
 */
export class Catalogue implements CatalogueLookup {
  private games = new Map<number, CatalogueGame>();
  private names = new Map<string, number>();
  private applicationIds = new Map<string, number>();
  private commonGames: readonly CommonGame[] = [];
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private unlisten: (() => void) | undefined;
  private running: Promise<void> | undefined;
  private again = false;

  constructor(
    private readonly deps: {
      repo: Pick<CatalogueRepository, 'load' | 'observe' | 'learn'>;
      notifier: Pick<PgNotifier, 'listen' | 'onReconnect'>;
      logger: Logger;
    },
  ) {}

  /** Listens before the first load, so no edit falls between the two. */
  async start(): Promise<void> {
    this.unlisten = await this.deps.notifier.listen(CATALOGUE_CHANGED_CHANNEL, () =>
      this.refresh(),
    );
    this.deps.notifier.onReconnect(() => this.refresh());
    await this.reload();
    this.timer = setInterval(() => this.refresh(), RELOAD_EVERY_MS);
    this.timer.unref();
  }

  stop(): void {
    this.unlisten?.();
    clearInterval(this.timer);
  }

  byName(normName: string): CatalogueGame | undefined {
    return this.gameFor(this.names.get(normName));
  }

  byApplicationId(applicationId: string): CatalogueGame | undefined {
    return this.gameFor(this.applicationIds.get(applicationId));
  }

  get(gameId: number): CatalogueGame | undefined {
    return this.games.get(gameId);
  }

  /** The common games, first one first. */
  get common(): readonly CommonGame[] {
    return this.commonGames;
  }

  get size(): number {
    return this.games.size;
  }

  /**
   * Games and apps whose name or other names fit what someone typed, best first and apps
   * last. Leaves out names that were only observed: they may come from another server, and
   * nobody has looked at them.
   */
  search(typed: string, limit: number): CatalogueGame[] {
    const query = searchKey(typed);
    if (!query) {
      return this.commonGames.slice(0, limit).flatMap((g) => this.games.get(g.gameId) ?? []);
    }
    const best = new Map<number, number>();
    for (const [name, id] of this.names) {
      const kind = this.games.get(id)?.kind;
      if (kind !== 'game' && kind !== 'app') continue;
      const match = nameMatch(query, searchKey(name));
      if (match === null) continue;
      const score = match + (kind === 'app' ? 100 : 0);
      if (score < (best.get(id) ?? Infinity)) best.set(id, score);
    }
    return [...best]
      .sort((a, b) => a[1] - b[1])
      .slice(0, limit)
      .map(([id]) => this.games.get(id)!);
  }

  /** Called after every reload. A game id from before it may be gone. */
  onReload(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Makes these names known, creating what the database doesn't have. */
  async observe(items: readonly NewCatalogueGame[]): Promise<void> {
    for (const { normName, game, applicationId } of await this.deps.repo.observe(items)) {
      this.games.set(game.id, { id: game.id, name: game.name, kind: game.kind });
      this.names.set(normName, game.id);
      if (applicationId) this.applicationIds.set(applicationId, game.id);
    }
  }

  async learn(items: readonly Learned[]): Promise<void> {
    if (items.length === 0) return;
    await this.deps.repo.learn(items);
    for (const item of items) {
      const map = item.kind === 'name' ? this.names : this.applicationIds;
      const key = item.kind === 'name' ? item.normName : item.applicationId;
      if (!map.has(key)) map.set(key, item.gameId);
    }
  }

  /** Reloads now. Calls during a reload share one more, which sees everything they saw. */
  reload(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.loadOnce();
        } while (this.again);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  private refresh(): void {
    this.reload().catch((err: unknown) =>
      this.deps.logger.warn({ err }, 'could not reload the catalogue, keeping the last one'),
    );
  }

  private async loadOnce(): Promise<void> {
    const next = await this.deps.repo.load();
    this.games = new Map(next.games.map((g) => [g.id, g]));
    this.names = new Map(next.names.map((n) => [n.normName, n.gameId]));
    this.applicationIds = new Map(next.applicationIds.map((a) => [a.applicationId, a.gameId]));
    this.commonGames = next.common;
    for (const listener of this.listeners) listener();
  }

  private gameFor(id: number | undefined): CatalogueGame | undefined {
    return id === undefined ? undefined : this.games.get(id);
  }
}

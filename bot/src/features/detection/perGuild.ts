/**
 * Something the database holds per server, kept in memory once it has been needed. Loads
 * many servers with one query, because after a start all of them are needed at once.
 */
export class PerGuild<T> {
  private readonly loaded = new Map<string, T>();
  /** Changes with every invalidation, so that a load already under way isn't kept. */
  private version = 0;

  constructor(
    private readonly load: (guildIds: readonly string[]) => Promise<ReadonlyMap<string, T>>,
    /** For a server with nothing stored. */
    private readonly empty: T,
  ) {}

  /** What each server has. */
  async get(guildIds: Iterable<string>): Promise<Map<string, T>> {
    const wanted = [...new Set(guildIds)];
    const missing = wanted.filter((id) => !this.loaded.has(id));
    const version = this.version;
    const fresh = missing.length > 0 ? await this.load(missing) : new Map<string, T>();
    const result = new Map<string, T>();
    for (const id of wanted) {
      const value = fresh.get(id) ?? this.loaded.get(id) ?? this.empty;
      result.set(id, value);
      if (version === this.version) this.loaded.set(id, value);
    }
    return result;
  }

  /** Call after writing. */
  invalidate(guildId: string): void {
    this.version += 1;
    this.loaded.delete(guildId);
  }

  clear(): void {
    this.version += 1;
    this.loaded.clear();
  }
}

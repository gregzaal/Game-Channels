import { RUNTIME_FLAGS, type Logger, type RuntimeFlagsRepository } from '@game-channels/core';

export interface CreateGateDecision {
  allowed: boolean;
  /** Why creation was refused, for the log. Never shown to a member. */
  reason?: string;
}

/** Asked before every channel create, so an operator can stop them all at once. */
export interface CreationGate {
  allowCreate(guildId: string): Promise<CreateGateDecision>;
}

export interface RuntimeCreationGateOptions {
  flags: RuntimeFlagsRepository;
  logger: Logger;
  /**
   * Whether this instance can still prove it holds the shard lease.
   *
   * Discord delivers the same event to every open session for a shard, so once a
   * peer has claimed this instance's shard both would create a channel for the same
   * game. Absent means ownership is never in doubt, which for one instance holding
   * every shard is true.
   */
  leasesProven?: () => boolean;
  /** Sliding throttle window (ms). Defaults to 60s (limit is "per minute"). */
  windowMs?: number;
  /** How long to cache the flag snapshot to avoid a DB read per create (ms). */
  flagCacheMs?: number;
}

/**
 * The live creation gate backing the runtime control plane. Denies creation when
 * `global.pause` is set, and enforces `create.rate_limit_per_min` as a per-guild
 * sliding window. Flag reads are cached briefly so a burst doesn't hammer Postgres;
 * the throttle window is kept in memory per guild.
 *
 * Per-guild isolation: one guild hitting its throttle never affects another.
 */
export class RuntimeCreationGate implements CreationGate {
  private readonly windowMs: number;
  private readonly flagCacheMs: number;
  private readonly events = new Map<string, number[]>();
  private flagCache: { at: number; paused: boolean; limit: number } | undefined;

  constructor(private readonly opts: RuntimeCreationGateOptions) {
    this.windowMs = opts.windowMs ?? 60_000;
    this.flagCacheMs = opts.flagCacheMs ?? 2_000;
  }

  async allowCreate(guildId: string): Promise<CreateGateDecision> {
    /**
     * Checked first, before the flag read, because it needs no I/O and creating a
     * channel this instance may not own is the worst outcome this gate prevents.
     */
    if (this.opts.leasesProven && !this.opts.leasesProven()) {
      return { allowed: false, reason: 'shard lease could not be refreshed' };
    }

    const { paused, limit } = await this.readFlags();
    if (paused) return { allowed: false, reason: 'global pause' };
    if (limit <= 0) return { allowed: true };

    const now = performance.now();
    const recent = (this.events.get(guildId) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= limit) {
      this.events.set(guildId, recent);
      return { allowed: false, reason: `throttled (${limit}/min)` };
    }
    recent.push(now);
    this.events.set(guildId, recent);
    return { allowed: true };
  }

  private async readFlags(): Promise<{ paused: boolean; limit: number }> {
    const now = performance.now();
    if (this.flagCache && now - this.flagCache.at < this.flagCacheMs) return this.flagCache;
    const all = await this.opts.flags.getAll();
    const rawLimit = all[RUNTIME_FLAGS.CREATE_RATE_LIMIT];
    this.flagCache = {
      at: now,
      paused: all[RUNTIME_FLAGS.GLOBAL_PAUSE] === true,
      limit: typeof rawLimit === 'number' && rawLimit > 0 ? rawLimit : 0,
    };
    return this.flagCache;
  }
}

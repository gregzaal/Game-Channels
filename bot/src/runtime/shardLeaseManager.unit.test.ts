import { describe, expect, it, vi } from 'vitest';
import { ShardCountConflictError, type ShardLeaseRepository } from '@game-channels/core';
import { ShardLeaseManager } from './shardLeaseManager.js';
import { fakeLogger } from './testUtils.js';

const noop = async (): Promise<void> => {};

function fakeRepo(overrides: Partial<ShardLeaseRepository> = {}): ShardLeaseRepository {
  const repo = {
    claimAvailable: vi.fn(async () => [0, 1, 2]),
    heartbeat: vi.fn(async () => [0, 1, 2]),
    releaseAll: vi.fn(async () => 3),
    ...overrides,
  };
  return repo as unknown as ShardLeaseRepository;
}

describe('ShardLeaseManager', () => {
  it('claims available shards and tracks ownership', async () => {
    const repo = fakeRepo();
    const mgr = new ShardLeaseManager({
      repo,
      logger: fakeLogger(),
      instanceId: 'i1',
      totalShards: 3,
    });
    const claimed = await mgr.claim();
    expect(claimed).toEqual([0, 1, 2]);
    expect(mgr.ownedShards).toEqual([0, 1, 2]);
  });

  it('passes its per-instance cap to the repo (fleet distribution)', async () => {
    const repo = fakeRepo({ claimAvailable: vi.fn(async () => [0, 1]) });
    const mgr = new ShardLeaseManager({
      repo,
      logger: fakeLogger(),
      instanceId: 'i1',
      totalShards: 6,
      maxShards: 2,
    });
    await mgr.claim();
    expect(repo.claimAvailable).toHaveBeenCalledWith('i1', 6, expect.any(Number), 2);
  });

  it('claimWithRetry retries while making progress until it reaches the cap', async () => {
    let call = 0;
    const repo = fakeRepo({
      claimAvailable: vi.fn(async () => {
        call += 1;
        return call === 1 ? [] : call === 2 ? [0] : [0, 1];
      }),
    });
    const mgr = new ShardLeaseManager({
      repo,
      logger: fakeLogger(),
      instanceId: 'i1',
      totalShards: 2,
      maxShards: 2,
      sleep: noop,
    });
    const claimed = await mgr.claimWithRetry();
    expect(claimed).toEqual([0, 1]);
    expect(repo.claimAvailable).toHaveBeenCalledTimes(3);
  });

  it('claimWithRetry stops early once a pass frees nothing more (has its share)', async () => {
    const repo = fakeRepo({ claimAvailable: vi.fn(async () => [0]) });
    const mgr = new ShardLeaseManager({
      repo,
      logger: fakeLogger(),
      instanceId: 'i1',
      totalShards: 2,
      maxShards: 2,
      sleep: noop,
    });
    const claimed = await mgr.claimWithRetry();
    expect(claimed).toEqual([0]);
    // initial claim + one no-progress retry, then break.
    expect(repo.claimAvailable).toHaveBeenCalledTimes(2);
  });

  it('heartbeatOnce reacts to a lost lease (orchestrator-driven failover)', async () => {
    const onLeaseLost = vi.fn();
    const repo = fakeRepo({
      claimAvailable: vi.fn(async () => [0, 1, 2]),
      heartbeat: vi.fn(async () => [0, 2]), // shard 1 was stolen
    });
    const mgr = new ShardLeaseManager({
      repo,
      logger: fakeLogger(),
      instanceId: 'i1',
      totalShards: 3,
      onLeaseLost,
    });
    await mgr.claim();
    await mgr.heartbeatOnce();
    expect(onLeaseLost).toHaveBeenCalledWith([1]);
    expect(mgr.ownedShards).toEqual([0, 2]);
  });

  /**
   * An unfiltered heartbeat re-adopts every
   * row bearing this instance id, including a shard it no longer serves after
   * a config change between restarts. Filtering by the currently-owned set is
   * what lets that stale row age out and become reclaimable by the peer that's
   * actually supposed to hold it.
   */
  it('heartbeatOnce passes only the currently-owned shard ids to the repo', async () => {
    const repo = fakeRepo({
      claimAvailable: vi.fn(async () => [0, 2]),
      heartbeat: vi.fn(async () => [0, 2]),
    });
    const mgr = new ShardLeaseManager({
      repo,
      logger: fakeLogger(),
      instanceId: 'i1',
      totalShards: 3,
    });
    await mgr.claim();
    await mgr.heartbeatOnce();
    expect(repo.heartbeat).toHaveBeenCalledWith('i1', [0, 2]);
  });

  it('ownsGuild resolves the Discord shard formula against currently owned shards', async () => {
    const repo = fakeRepo({ claimAvailable: vi.fn(async () => [1]) });
    const mgr = new ShardLeaseManager({
      repo,
      logger: fakeLogger(),
      instanceId: 'i1',
      totalShards: 2,
    });
    await mgr.claim(); // owns [1]
    // Made-up IDs. (419430400004194311n >> 22n) % 2n === 1n
    expect(mgr.ownsGuild('419430400004194311')).toBe(true);
    // (419430400000000000n >> 22n) % 2n === 0n
    expect(mgr.ownsGuild('419430400000000000')).toBe(false);
  });

  it('heartbeatOnce does not fire the loss handler when nothing was lost', async () => {
    const onLeaseLost = vi.fn();
    const repo = fakeRepo();
    const mgr = new ShardLeaseManager({
      repo,
      logger: fakeLogger(),
      instanceId: 'i1',
      totalShards: 3,
      onLeaseLost,
    });
    await mgr.claim();
    await mgr.heartbeatOnce();
    expect(onLeaseLost).not.toHaveBeenCalled();
    expect(mgr.ownedShards).toEqual([0, 1, 2]);
  });

  it('heartbeatOnce swallows repo errors', async () => {
    const failing = fakeRepo({
      heartbeat: vi.fn(async () => Promise.reject(new Error('db down'))),
    });
    const mgr = new ShardLeaseManager({
      repo: failing,
      logger: fakeLogger(),
      instanceId: 'i1',
      totalShards: 1,
    });
    await expect(mgr.heartbeatOnce()).resolves.toBeUndefined();
  });

  it('releaseAll clears ownership and stops the heartbeat timer', async () => {
    const repo = fakeRepo();
    const cleared: unknown[] = [];
    const mgr = new ShardLeaseManager({
      repo,
      logger: fakeLogger(),
      instanceId: 'i1',
      totalShards: 3,
      setInterval: ((fn: () => void) => {
        void fn;
        return 123 as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval,
      clearInterval: ((handle: unknown) => {
        cleared.push(handle);
      }) as typeof clearInterval,
    });
    await mgr.claim();
    mgr.startHeartbeat();
    await mgr.releaseAll();
    expect(mgr.ownedShards).toEqual([]);
    expect(repo.releaseAll).toHaveBeenCalledWith('i1');
    expect(cleared).toContain(123);
  });
  /**
   * An alert alone does not stop an instance from serving an expired lease.
   *
   * A heartbeat that fails leaves the lease row ageing past its 30s TTL while
   * this instance keeps its gateway session. A booting peer then legitimately
   * claims the same shard and TWO instances serve one guild: duplicate rooms,
   * duplicate renames, and the only trace a log line on a fleet running at info.
   */
  describe('standing aside when ownership cannot be proven', () => {
    const managerWithClock = (repo: ShardLeaseRepository, report = vi.fn()) =>
      new ShardLeaseManager({
        repo,
        logger: fakeLogger(),
        instanceId: 'i1',
        totalShards: 4,
        leaseTtlMs: 30_000,
        report,
      });

    it('serves immediately after a claim, before any heartbeat has landed', async () => {
      const mgr = managerWithClock(fakeRepo({ claimAvailable: vi.fn(async () => [0]) }));
      await mgr.claim();
      // The claim is itself proof, or a fresh machine would refuse to serve for
      // its whole first heartbeat interval.
      expect(mgr.leasesProven()).toBe(true);
      expect(mgr.ownsGuild('0')).toBe(true);
    });

    it('stops claiming ownership once the lease is older than its TTL', async () => {
      const mgr = managerWithClock(fakeRepo({ claimAvailable: vi.fn(async () => [0]) }));
      await mgr.claim();
      expect(mgr.leasesProven(31_000)).toBe(false);
    });

    /**
     * The whole point: everything scoped by shard ownership declines on its own
     * rather than each caller needing to know about heartbeats.
     */
    it('makes ownsGuild false while unproven, so scoped work stops', async () => {
      const repo = fakeRepo({
        claimAvailable: vi.fn(async () => [0]),
        heartbeat: vi.fn(async () => {
          throw new Error('connection terminated unexpectedly');
        }),
      });
      const mgr = managerWithClock(repo);
      await mgr.claim();
      // Age the claim past the TTL, then let a beat fail.
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
      try {
        await mgr.heartbeatOnce();
        expect(mgr.leasesProven()).toBe(false);
        expect(mgr.ownsGuild('0')).toBe(false);
      } finally {
        vi.restoreAllMocks();
      }
    });

    /**
     * The `report` hook was added for exactly this condition and then never
     * called from the catch, so the one failure that leads to two instances
     * serving one shard produced no alert from the component that detects it.
     */
    it('reports standing aside, once per episode rather than once per beat', async () => {
      const report = vi.fn();
      const repo = fakeRepo({
        claimAvailable: vi.fn(async () => [0]),
        heartbeat: vi.fn(async () => {
          throw new Error('pool exhausted');
        }),
      });
      const mgr = managerWithClock(repo, report);
      await mgr.claim();
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
      try {
        await mgr.heartbeatOnce();
        await mgr.heartbeatOnce();
        await mgr.heartbeatOnce();
        const standAside = report.mock.calls.filter((c) => c[0] === 'shard.lease_unproven');
        expect(standAside).toHaveLength(1);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it('serves again, and says so, once a heartbeat lands', async () => {
      const report = vi.fn();
      let fail = true;
      const repo = fakeRepo({
        claimAvailable: vi.fn(async () => [0]),
        heartbeat: vi.fn(async () => {
          if (fail) throw new Error('down');
          return [0];
        }),
      });
      const mgr = managerWithClock(repo, report);
      await mgr.claim();
      const base = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(base + 31_000);
      try {
        await mgr.heartbeatOnce();
        expect(mgr.ownsGuild('0')).toBe(false);

        fail = false;
        await mgr.heartbeatOnce();
        expect(mgr.leasesProven()).toBe(true);
        expect(mgr.ownsGuild('0')).toBe(true);
        expect(report.mock.calls.some((c) => c[0] === 'shard.lease_recovered')).toBe(true);
      } finally {
        vi.restoreAllMocks();
      }
    });

    /**
     * **A leading beat, because the claim's own proof lasts exactly one TTL.**
     *
     * `startHeartbeat` used to schedule a bare `setInterval`, so the first
     * refresh landed a full interval after it was called, and it used to be
     * called after `client.login()` resolved. A boot whose gateway connect took
     * longer than the 30s TTL therefore spent the rest of its boot unable to
     * prove ownership it genuinely held: `/health` down as the grace period
     * ends, and every ownership-scoped path declining.
     */
    it('beats once immediately, rather than waiting out the first interval', async () => {
      const repo = fakeRepo({ claimAvailable: vi.fn(async () => [0]) });
      const mgr = new ShardLeaseManager({
        repo,
        logger: fakeLogger(),
        instanceId: 'i1',
        totalShards: 4,
        setInterval: ((fn: () => void) => {
          void fn;
          return 1 as unknown as ReturnType<typeof setInterval>;
        }) as typeof setInterval,
      });
      await mgr.claim();
      mgr.startHeartbeat();
      await Promise.resolve();
      await Promise.resolve();
      expect(repo.heartbeat).toHaveBeenCalledTimes(1);
    });

    /**
     * **The quiet half, and the one this deployment has actually had.**
     *
     * A beat that never settles (a pool client that never checks out, a socket
     * the network blackholed) rejects nothing, so the catch never runs. The
     * stand-aside is decided by AGE but used to be reported only from a
     * rejection, so in the hung case `ownsGuild` went false and `/health`
     * reported leases down with no alert at all from the component that detected
     * it. `watchChecks.ts` documents the same split at `HEARTBEAT_STALE_MS`.
     */
    it('reports standing aside when a beat HANGS rather than fails', async () => {
      const report = vi.fn();
      let tick = (): void => {};
      const repo = fakeRepo({
        claimAvailable: vi.fn(async () => [0]),
        // Never settles, so nothing is ever thrown or returned.
        heartbeat: vi.fn(() => new Promise<number[]>(() => {})),
      });
      const mgr = new ShardLeaseManager({
        repo,
        logger: fakeLogger(),
        instanceId: 'i1',
        totalShards: 4,
        leaseTtlMs: 30_000,
        report,
        setInterval: ((fn: () => void) => {
          tick = fn;
          return 1 as unknown as ReturnType<typeof setInterval>;
        }) as typeof setInterval,
      });
      await mgr.claim();
      mgr.startHeartbeat();

      const base = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(base + 31_000);
      try {
        tick();
        expect(mgr.leasesProven()).toBe(false);
        expect(report.mock.calls.filter((c) => c[0] === 'shard.lease_unproven')).toHaveLength(1);
      } finally {
        vi.restoreAllMocks();
      }
    });

    /**
     * The database row's expiry is computed when the statement executes, so
     * measuring our proof from when the answer got back would assert ownership
     * for longer than any peer considers the lease alive. The error is the round
     * trip, which is exactly the quantity that grows in an incident.
     */
    it('measures the proof from before the query, not after it', async () => {
      const base = 1_000_000;
      const spy = vi.spyOn(Date, 'now');
      try {
        // Claim at `base`, the beat starts at `base`, and its answer arrives
        // 5s later.
        spy.mockReturnValue(base);
        const repo = fakeRepo({
          claimAvailable: vi.fn(async () => [0]),
          heartbeat: vi.fn(async () => {
            spy.mockReturnValue(base + 5_000);
            return [0];
          }),
        });
        const mgr = new ShardLeaseManager({
          repo,
          logger: fakeLogger(),
          instanceId: 'i1',
          totalShards: 4,
          leaseTtlMs: 30_000,
        });
        await mgr.claim();
        await mgr.heartbeatOnce();
        // 30s after the query STARTED is expired. Stamping on return would have
        // left five more seconds of proof than the row has.
        expect(mgr.leasesProven(25_001)).toBe(false);
        expect(mgr.leasesProven(24_000)).toBe(true);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it('is unproven when it owns nothing at all', () => {
      const mgr = managerWithClock(fakeRepo());
      expect(mgr.leasesProven()).toBe(false);
    });
  });

  describe('when a clock misbehaves', () => {
    const setUp = async (heartbeat: () => Promise<number[]> = async () => [0]) => {
      const clock = { now: 1_000_000_000, steady: 0 };
      const onLeaseLost = vi.fn();
      const beat = vi.fn(heartbeat);
      const mgr = new ShardLeaseManager({
        repo: fakeRepo({ claimAvailable: vi.fn(async () => [0]), heartbeat: beat }),
        logger: fakeLogger(),
        instanceId: 'i1',
        totalShards: 1,
        now: () => clock.now,
        steady: () => clock.steady,
        onLeaseLost,
      });
      await mgr.claim();
      await mgr.heartbeatOnce();
      const pass = (ms: number): void => {
        clock.now += ms;
        clock.steady += ms;
      };
      return { mgr, clock, beat, pass, onLeaseLost };
    };

    it('does not trust a lease for longer because the time was set back', async () => {
      const { mgr, clock, beat, pass } = await setUp();
      clock.now -= 3_600_000;
      beat.mockRejectedValue(new Error('away'));
      pass(15_000);
      await mgr.heartbeatOnce();
      expect(mgr.mayChange()).toBe(true);
      pass(1);
      expect(mgr.mayChange()).toBe(false);
      pass(15_000);
      expect(mgr.leasesProven()).toBe(false);
    });

    it('counts from the newest heartbeat after the time was set back', async () => {
      const { mgr, clock, pass } = await setUp();
      clock.now -= 3_600_000;
      await mgr.heartbeatOnce();
      // Set right again, which looks like an hour without a heartbeat until the next one.
      clock.now += 3_600_000;
      expect(mgr.mayChange()).toBe(false);
      await mgr.heartbeatOnce();
      pass(5_000);
      expect(mgr.mayChange()).toBe(true);
    });

    it('changes nothing after a sleep until a heartbeat, or at all if the shard is gone', async () => {
      const { mgr, clock, beat, onLeaseLost } = await setUp();
      // The steady clock stood still, as on Linux.
      clock.now += 8 * 3_600_000;
      expect(mgr.mayChange()).toBe(false);
      await mgr.heartbeatOnce();
      expect(mgr.mayChange()).toBe(true);
      clock.now += 8 * 3_600_000;
      beat.mockResolvedValue([]);
      await mgr.heartbeatOnce();
      expect(mgr.mayChange()).toBe(false);
      expect(onLeaseLost).toHaveBeenCalledWith([0]);
    });
  });

  describe('changes', () => {
    it('stop a request before the lease ends, and for good once it is lost', async () => {
      let now = 1_000_000;
      const heartbeat = vi.fn(async () => [0, 1]);
      const repo = fakeRepo({ claimAvailable: vi.fn(async () => [0, 1]), heartbeat });
      const mgr = new ShardLeaseManager({
        repo,
        logger: fakeLogger(),
        instanceId: 'i1',
        totalShards: 4,
        now: () => now,
      });
      expect(mgr.mayChange()).toBe(false);
      await mgr.claim();
      now += 15_000;
      expect(mgr.mayChange()).toBe(true);
      now += 1;
      // The lease has 15 seconds left, which a request may take.
      expect([mgr.mayChange(), mgr.leasesProven()]).toEqual([false, true]);
      await mgr.heartbeatOnce();
      expect(mgr.mayChange()).toBe(true);

      heartbeat.mockResolvedValue([0]);
      await mgr.heartbeatOnce();
      await mgr.heartbeatOnce();
      expect(mgr.mayChange()).toBe(false);
      expect([mgr.servesGuild('0'), mgr.servesGuild(String(1n << 22n))]).toEqual([true, false]);
    });
  });

  describe('another shard count', () => {
    const conflict = (seenAt: number) => new ShardCountConflictError(3, 2, new Date(seenAt));
    const manager = (repo: ShardLeaseRepository) =>
      new ShardLeaseManager({
        repo,
        logger: fakeLogger(),
        instanceId: 'i1',
        totalShards: 3,
        sleep: noop,
      });

    it('is refused as soon as the bot that uses it shows a sign of life', async () => {
      const claimAvailable = vi
        .fn<() => Promise<number[]>>()
        .mockRejectedValueOnce(conflict(1))
        .mockRejectedValueOnce(conflict(1))
        .mockRejectedValue(conflict(2));
      await expect(manager(fakeRepo({ claimAvailable })).claimWithRetry()).rejects.toThrow(
        /TOTAL_SHARDS is 3 here, but .* uses 2/,
      );
      expect(claimAvailable).toHaveBeenCalledTimes(3);
    });

    it('only delays the start when that bot is gone', async () => {
      const claimAvailable = vi
        .fn<() => Promise<number[]>>()
        .mockRejectedValueOnce(conflict(1))
        .mockRejectedValueOnce(conflict(1))
        .mockResolvedValue([0, 1, 2]);
      expect(await manager(fakeRepo({ claimAvailable })).claimWithRetry()).toEqual([0, 1, 2]);
    });
  });
});

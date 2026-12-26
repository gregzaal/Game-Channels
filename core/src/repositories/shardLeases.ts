import { and, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { DEFAULT_FLEET, fleetAdvisoryKey, type Fleet } from '../domain/fleets.js';
import { identifyBuckets, shardLeases } from '../db/schema.js';

export type ShardLease = typeof shardLeases.$inferSelect;

/** A stable advisory-lock key namespace for serializing shard identifies. */
export const IDENTIFY_ADVISORY_LOCK = 0x5a7c_0001;

/** Serializes claims, so that two processes never both find the shard count free to choose. */
export const CLAIM_ADVISORY_LOCK = 0x5a7c_0006;

type Executor = Pick<Database, 'select' | 'insert' | 'update' | 'delete' | 'execute'>;

/**
 * The database's clock, for everything that processes on several computers compare. Theirs may
 * differ, or be set back.
 */
const NOW = sql<Date>`clock_timestamp()`;
const ago = (ms: number) => sql<Date>`clock_timestamp() - ${ms}::float8 * interval '1 ms'`;

/** Another process runs with a different number of shards. */
export class ShardCountConflictError extends Error {
  constructor(
    readonly configured: number,
    readonly running: number,
    /** The latest sign of life of any such process. */
    readonly lastSeen: Date,
  ) {
    super(
      `TOTAL_SHARDS is ${configured} here, but a bot that is running on this database uses ` +
        `${running}. The number decides which servers belong to which shard, so all of them ` +
        'need the same one. Stop every bot, then start them all with the new number.',
    );
    this.name = 'ShardCountConflictError';
  }
}

/**
 * Repository for shard ownership leases. A lease is a heartbeated row; an
 * expired heartbeat (dead instance) is re-claimable by another instance.
 *
 * Coordination uses native Postgres primitives — advisory locks (to serialize
 * identifies and respect Discord `max_concurrency`) and atomic conditional
 * UPDATEs (so two instances never both claim the same shard).
 *
 * **Everything here is fleet-scoped**. Two live bots
 * shard independently, so shard 0 exists once per fleet and the two must never
 * contend for it. The identify throttle is scoped for a sharper reason:
 * Discord's `max_concurrency` is per APPLICATION, so a shared throttle would
 * make one fleet delay the other's identifies while computing the wrong spacing
 * for both.
 *
 * `fleet` defaults to `prod`, so self-host and every existing caller are
 * unchanged — a self-host is the only fleet in its own database.
 */
export class ShardLeaseRepository {
  constructor(
    private readonly db: Database,
    private readonly fleet: Fleet = DEFAULT_FLEET,
  ) {}

  /** Ensures lease rows exist for shards `0..totalShards-1` (idempotent). */
  async ensureRows(totalShards: number, db: Executor = this.db): Promise<void> {
    if (totalShards <= 0) return;
    const values = Array.from({ length: totalShards }, (_, shardId) => ({
      fleet: this.fleet,
      shardId,
      totalShards,
    }));
    await db
      .insert(shardLeases)
      .values(values)
      .onConflictDoNothing({
        // Composite: shard 0 is a different row per fleet.
        target: [shardLeases.fleet, shardLeases.shardId],
      });
  }

  /**
   * Attempts to claim a single shard for `instanceId`. Succeeds if the shard is
   * unclaimed, already owned by this instance, or its lease has expired (older
   * than `leaseTtlMs`). Returns the lease if claimed, else `undefined`.
   */
  async claim(
    shardId: number,
    instanceId: string,
    totalShards: number,
    leaseTtlMs: number,
    db: Executor = this.db,
  ): Promise<ShardLease | undefined> {
    /**
     * Take over only if unowned, owned by us, or the lease has expired.
     *
     * Deliberately NOT scoped by fleet: the conflict target is
     * `(fleet, shard_id)`, so the row this condition guards is already this
     * fleet's row. Adding a fleet predicate here would make the disjunction
     * always true and let any instance steal a live lease from a healthy peer.
     */
    const takeover = or(
      isNull(shardLeases.instanceId),
      eq(shardLeases.instanceId, instanceId),
      lt(shardLeases.heartbeatAt, ago(leaseTtlMs)),
    );
    if (!takeover) throw new Error('failed to build takeover condition');
    const [row] = await db
      .insert(shardLeases)
      .values({
        fleet: this.fleet,
        shardId,
        totalShards,
        instanceId,
        heartbeatAt: NOW,
        claimedAt: NOW,
      })
      .onConflictDoUpdate({
        target: [shardLeases.fleet, shardLeases.shardId],
        set: {
          instanceId,
          totalShards,
          heartbeatAt: NOW,
          claimedAt: NOW,
          updatedAt: NOW,
        },
        setWhere: takeover,
      })
      .returning();
    // A returning() row means our values won (we now own it).
    return row && row.instanceId === instanceId ? row : undefined;
  }

  /**
   * Claims shards available to this instance (unowned/expired/already-ours), up to
   * `maxShards`, and returns the set now owned. Iterates low→high so the fleet packs
   * deterministically: the first instance takes `0..cap-1`, the next `cap..2cap-1`,
   * and so on. With the default cap (`totalShards`) a single instance claims all
   * shards — the self-host behaviour.
   *
   * Throws {@link ShardCountConflictError}, and changes nothing, while another instance
   * holds a live lease under a different `totalShards`. Leases left over from another
   * count are cleared here, so no row looks claimed that nobody will ever visit, and an
   * instance that was only stalled finds out at its next heartbeat.
   */
  async claimAvailable(
    instanceId: string,
    totalShards: number,
    leaseTtlMs: number,
    maxShards: number = totalShards,
  ): Promise<number[]> {
    return this.db.transaction(async (tx) => {
      const lockKey = fleetAdvisoryKey(CLAIM_ADVISORY_LOCK, this.fleet, 0);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockKey})`);
      await this.settleShardCount(tx, instanceId, totalShards, leaseTtlMs);
      await this.ensureRows(totalShards, tx);
      const claimed: number[] = [];
      for (let shardId = 0; shardId < totalShards && claimed.length < maxShards; shardId++) {
        const lease = await this.claim(shardId, instanceId, totalShards, leaseTtlMs, tx);
        if (lease) claimed.push(shardId);
      }
      return claimed;
    });
  }

  private async settleShardCount(
    tx: Executor,
    instanceId: string,
    totalShards: number,
    leaseTtlMs: number,
  ): Promise<void> {
    const others = and(eq(shardLeases.fleet, this.fleet), ne(shardLeases.totalShards, totalShards));
    const live = await tx
      .select({ totalShards: shardLeases.totalShards, heartbeatAt: shardLeases.heartbeatAt })
      .from(shardLeases)
      .where(
        and(
          others,
          isNotNull(shardLeases.instanceId),
          ne(shardLeases.instanceId, instanceId),
          gte(shardLeases.heartbeatAt, ago(leaseTtlMs)),
        ),
      )
      .orderBy(shardLeases.heartbeatAt);
    const latest = live.at(-1);
    if (latest?.heartbeatAt) {
      throw new ShardCountConflictError(totalShards, latest.totalShards, latest.heartbeatAt);
    }
    await tx.delete(shardLeases).where(and(others, gte(shardLeases.shardId, totalShards)));
    await tx
      .update(shardLeases)
      .set({
        totalShards,
        instanceId: null,
        heartbeatAt: null,
        claimedAt: null,
        updatedAt: new Date(),
      })
      .where(others);
  }

  /**
   * Refreshes the heartbeat for `shardIds` currently owned by `instanceId` and
   * returns the shard ids still owned. A returned set smaller than what the caller
   * believed it owned means a lease was lost (expired under a stall, or stolen) —
   * the caller must stop serving those shards.
   *
   * `shardIds` is required, deliberately — not "defaults to every row this
   * instance owns". An instance that shrank its claim (a config change between
   * restarts, e.g. Step A's `[0,1]` down to a Step B `[0]`) can still hold a
   * stale row for a shard it no longer serves if its own drain wasn't clean; an
   * unfiltered heartbeat would refresh that row forever, so the peer that is
   * supposed to own that shard can never claim it. Filtering by the caller's own believed-owned set
   * is what makes
   * that row age out and become reclaimable instead.
   */
  async heartbeat(instanceId: string, shardIds: number[]): Promise<number[]> {
    const updated = await this.db
      .update(shardLeases)
      .set({ heartbeatAt: NOW, updatedAt: NOW })
      .where(
        and(
          eq(shardLeases.fleet, this.fleet),
          eq(shardLeases.instanceId, instanceId),
          inArray(shardLeases.shardId, shardIds),
        ),
      )
      .returning({ shardId: shardLeases.shardId });
    return updated.map((r) => r.shardId).sort((a, b) => a - b);
  }

  /** Releases a shard if (and only if) this instance still owns it. */
  async release(shardId: number, instanceId: string): Promise<boolean> {
    const now = new Date();
    const released = await this.db
      .update(shardLeases)
      .set({ instanceId: null, heartbeatAt: null, claimedAt: null, updatedAt: now })
      .where(
        and(
          eq(shardLeases.fleet, this.fleet),
          eq(shardLeases.shardId, shardId),
          eq(shardLeases.instanceId, instanceId),
        ),
      )
      .returning({ shardId: shardLeases.shardId });
    return released.length > 0;
  }

  /** Releases all shards owned by this instance (graceful drain). */
  async releaseAll(instanceId: string): Promise<number> {
    const now = new Date();
    const released = await this.db
      .update(shardLeases)
      .set({ instanceId: null, heartbeatAt: null, claimedAt: null, updatedAt: now })
      .where(and(eq(shardLeases.fleet, this.fleet), eq(shardLeases.instanceId, instanceId)))
      .returning({ shardId: shardLeases.shardId });
    return released.length;
  }

  async list(): Promise<ShardLease[]> {
    return this.db
      .select()
      .from(shardLeases)
      .where(eq(shardLeases.fleet, this.fleet))
      .orderBy(shardLeases.shardId);
  }

  /**
   * Reserves an identify slot for `bucket`, enforcing ≥`spacingMs` between
   * identifies in the same `max_concurrency` bucket across the whole fleet.
   * Serialized via the identify advisory lock (keyed per bucket, held only for
   * this short check then released at commit). Returns `{ ok: true }` when the
   * caller may identify now, or `{ ok: false, waitMs }` with how long until the
   * bucket frees. The durable timestamp enforces spacing for same-instance *and*
   * cross-instance identifies alike (a held lock would not — advisory locks are
   * re-entrant within a session).
   */
  async reserveIdentify(
    bucket: number,
    spacingMs: number,
  ): Promise<{ ok: boolean; waitMs: number }> {
    return this.db.transaction(async (tx) => {
      /**
       * Fleet-namespaced. An advisory lock key is a bare integer scoped only by
       * database, so without this the two fleets would serialize each other's
       * identifies — which is not merely wasteful, it is wrong: `max_concurrency`
       * is per application, so the spacing computed under a shared lock is
       * incorrect for both. The single 64-bit form is used because the two-int
       * form's second slot is already spent on the bucket.
       */
      const lockKey = fleetAdvisoryKey(IDENTIFY_ADVISORY_LOCK, this.fleet, bucket);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockKey})`);
      const [row] = await tx
        .select({
          elapsed: sql<
            number | null
          >`(extract(epoch FROM clock_timestamp() - ${identifyBuckets.lastIdentifyAt}) * 1000)::float8`,
        })
        .from(identifyBuckets)
        .where(and(eq(identifyBuckets.fleet, this.fleet), eq(identifyBuckets.bucket, bucket)));
      const elapsed = row?.elapsed ?? Infinity;
      if (elapsed >= 0 && elapsed < spacingMs) {
        return { ok: false, waitMs: spacingMs - elapsed };
      }
      // Below zero, the clock was set back. One more wait, from the time it shows now.
      const ok = elapsed >= 0;
      await tx
        .insert(identifyBuckets)
        .values({ fleet: this.fleet, bucket, lastIdentifyAt: NOW, updatedAt: NOW })
        .onConflictDoUpdate({
          target: [identifyBuckets.fleet, identifyBuckets.bucket],
          set: { lastIdentifyAt: NOW, updatedAt: NOW },
        });
      return ok ? { ok, waitMs: 0 } : { ok, waitMs: spacingMs };
    });
  }
}

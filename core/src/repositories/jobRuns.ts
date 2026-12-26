import { sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { jobRuns } from '../db/schema.js';

/**
 * Advisory-lock namespace for cluster-singleton background jobs. Sibling of
 * `IDENTIFY_ADVISORY_LOCK` (0x5a7c_0001); the second lock key is a per-job
 * discriminator.
 */
export const JOB_ADVISORY_LOCK = 0x5a7c_0002;

/**
 * Cluster-wide reservation gate for shared jobs.
 *
 * A transaction-scoped advisory lock serializes reservations, and
 * `job_runs` permits one winner per spacing window. The lock is released
 * before the work starts; it is not a mutex for the full run.
 */
export class JobRunRepository {
  constructor(private readonly db: Database) {}

  /**
   * Tries to reserve a run of `job`. Returns `{ ok: true }` when this caller
   * should run it now (the durable timestamp was advanced), or `{ ok: false,
   * waitMs }` when a run happened within `spacingMs` already.
   */
  async reserveRun(
    job: string,
    spacingMs: number,
    instanceId: string,
    /**
     * Which sub-key of the namespace to serialize on.
     *
     * The lock is held only for the length of THIS reservation, not for the
     * length of the work: `pg_advisory_xact_lock` is taken inside the
     * transaction below, which commits before `reserveRun` returns, and callers
     * then do the work unlocked. So two jobs sharing a slot serialize only
     * while reserving, and the thing actually preventing two concurrent passes
     * of the same job is the durable spacing in `job_runs`, which is per
     * `job`. A pass that outlives its own spacing window overlaps the next one.
     * Distinct jobs still take distinct slots so a slow reservation cannot
     * delay an unrelated job's.
     */
    lockSlot = 0,
  ): Promise<{ ok: boolean; waitMs: number }> {
    return this.db.transaction(async (tx) => {
      // Serialize cluster-wide per job. Lock key: (namespace, slot); released
      // automatically at commit.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${JOB_ADVISORY_LOCK}, ${lockSlot})`);

      const result = await tx.execute(sql`SELECT last_run_at FROM job_runs WHERE job = ${job}`);
      const lastRaw = (result.rows[0] as { last_run_at?: string | Date } | undefined)?.last_run_at;
      const last = lastRaw ? new Date(lastRaw).getTime() : 0;
      const now = Date.now();
      if (last !== 0 && now - last < spacingMs) {
        return { ok: false, waitMs: spacingMs - (now - last) };
      }

      await tx
        .insert(jobRuns)
        .values({ job, lastRunAt: new Date(now), lastRunBy: instanceId })
        .onConflictDoUpdate({
          target: jobRuns.job,
          set: { lastRunAt: new Date(now), lastRunBy: instanceId, updatedAt: new Date() },
        });
      return { ok: true, waitMs: 0 };
    });
  }
}

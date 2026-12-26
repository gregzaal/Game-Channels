import {
  RUNTIME_FLAGS,
  SERVER_RETENTION_DAYS,
  type GuildPurgeRepository,
  type JobRunRepository,
  type Logger,
  type RuntimeFlagsRepository,
} from '@game-channels/core';

const JOB = 'guild.purge';
/** Metrics hold slot 1, and the activity purge slot 2. */
const JOB_SLOT = 3;
/** Daily. A little under, so that the hourly try doesn't drift later each day. */
const SPACING_MS = 23 * 60 * 60_000;
const TRY_EVERY_MS = 60 * 60_000;
const FIRST_TRY_MS = 5 * 60_000;
/** The server list is compared hourly. An older comparison proves nothing. */
const SYNC_FRESH_MS = 2 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export const PURGE_BATCH = 25;
/** More than this many, and also more than half of all servers, looks like a mistake. */
export const PURGE_SUSPICIOUS_ABOVE = 10;

export interface ServerPurgeDeps {
  runs: Pick<JobRunRepository, 'reserveRun'>;
  servers: Pick<GuildPurgeRepository, 'removedSince' | 'countKnown' | 'purge'>;
  flags: Pick<RuntimeFlagsRepository, 'getBool'>;
  /** As for the server list: null when this process can't prove it holds any shard. */
  heldShards: () => { owned: readonly number[]; total: number } | null;
  /** When this process last compared its server list with the database, if it ever did. */
  syncedAt: () => number | null;
  /** Whether Discord lists the server to this process, available or not. */
  isListed: (guildId: string) => boolean;
  report: (kind: string, message: string, context: Record<string, unknown>) => void;
  instanceId: string;
  logger: Logger;
  now?: () => Date;
}

/**
 * Deletes what is stored about servers that removed the bot 30 days ago or more.
 *
 * Each process deletes only servers on its own shards, after its own look at the server
 * list, because no other process can know whether one of them has come back.
 */
export class ServerPurge {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ServerPurgeDeps) {}

  start(delayMs = FIRST_TRY_MS): void {
    this.timer = setTimeout(() => {
      this.running = this.runOnce();
      this.start(TRY_EVERY_MS);
    }, delayMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    await this.running;
  }

  /** Does nothing if it ran for these shards within the last day. Never rejects. */
  async runOnce(): Promise<void> {
    const { runs, servers, flags, logger, instanceId } = this.deps;
    try {
      // A flag that can't be read stops the run, by throwing.
      if (await flags.getBool(RUNTIME_FLAGS.SERVER_PURGE_DISABLED)) return;
      if (await flags.getBool(RUNTIME_FLAGS.GLOBAL_PAUSE)) return;
      const now = this.deps.now?.() ?? new Date();
      const shards = this.deps.heldShards();
      const synced = this.deps.syncedAt();
      if (!shards || synced === null || now.getTime() - synced > SYNC_FRESH_MS) return;
      const job = `${JOB}:${[...shards.owned].sort((a, b) => a - b).join(',')}`;
      if (!(await runs.reserveRun(job, SPACING_MS, instanceId, JOB_SLOT)).ok) return;

      const cutoff = new Date(now.getTime() - SERVER_RETENTION_DAYS * DAY_MS);
      const gone = await servers.removedSince(cutoff);
      if (gone.length === 0) return;
      const known = await servers.countKnown();
      if (gone.length > PURGE_SUSPICIOUS_ABOVE && gone.length > known / 2) {
        const context = { qualifying: gone.length, known };
        logger.error(context, 'too many servers look removed, deleted nothing');
        this.deps.report(
          'purge.too_many_servers',
          'More than half of all servers look removed, so nothing was deleted. Check the server list.',
          context,
        );
        return;
      }

      const mine = gone.filter(
        (id) =>
          shards.owned.includes(Number((BigInt(id) >> 22n) % BigInt(shards.total))) &&
          !this.deps.isListed(id),
      );
      let deleted = 0;
      let rows = 0;
      let failed = 0;
      for (const guildId of mine.slice(0, PURGE_BATCH)) {
        try {
          const count = await servers.purge(guildId, cutoff);
          if (count === null) continue;
          deleted += 1;
          rows += count;
        } catch (err) {
          failed += 1;
          logger.error({ err, guildId }, 'could not delete a removed server');
        }
      }
      logger.info(
        { servers: deleted, rows, failed, waiting: mine.length - deleted - failed },
        'deleted removed servers',
      );
    } catch (err) {
      logger.error({ err }, 'deleting removed servers failed');
    }
  }
}

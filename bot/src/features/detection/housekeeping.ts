import type {
  ActivityRepository,
  CatalogueRepository,
  GameRequestRepository,
  MessageDayRepository,
  JobRunRepository,
  Logger,
} from '@game-channels/core';

const JOB = 'activity.purge';
/** Metrics hold slot 1. */
const JOB_SLOT = 2;
/** More often than nightly, so that nothing outlives its 7 days by much. */
const SPACING_MS = 6 * 60 * 60_000;
const TRY_EVERY_MS = 60 * 60_000;
const FIRST_TRY_MS = 60_000;

/**
 * Deletes activity past its 7 days, requests past their 30, message counts past their 28, and catalogue names nothing refers to any more. One
 * instance does it, however many are running.
 */
export class Housekeeping {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: {
      runs: Pick<JobRunRepository, 'reserveRun'>;
      activity: Pick<ActivityRepository, 'purge'>;
      requests: Pick<GameRequestRepository, 'purge'>;
      messageDays: Pick<MessageDayRepository, 'purge'>;
      catalogue: Pick<CatalogueRepository, 'deleteUnusedObserved'>;
      instanceId: string;
      logger: Logger;
      now?: () => Date;
    },
  ) {}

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

  /** Does nothing if it ran within the last 6 hours. Never rejects. */
  async runOnce(): Promise<void> {
    const { runs, activity, requests, messageDays, catalogue, instanceId, logger } = this.deps;
    try {
      if (!(await runs.reserveRun(JOB, SPACING_MS, instanceId, JOB_SLOT)).ok) return;
      const now = this.deps.now?.() ?? new Date();
      const rows = await activity.purge(now);
      const asked = await requests.purge(now);
      const days = await messageDays.purge(now);
      const names = await catalogue.deleteUnusedObserved(now);
      if (rows > 0 || asked > 0 || names > 0) {
        logger.info({ rows, requests: asked, messageDays: days, names }, 'deleted old activity');
      }
    } catch (err) {
      logger.error({ err }, 'deleting old activity failed');
    }
  }
}

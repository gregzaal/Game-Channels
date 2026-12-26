import type { Logger } from '@game-channels/core';
import { BackgroundHaltedError } from './backgroundGate.js';
import { isDatabaseAway } from './databaseAway.js';
import { NotServingError } from './leaseGuard.js';
import { CircuitBreaker, type CircuitBreakerOptions } from './circuitBreaker.js';

export type Task<T> = () => Promise<T>;

interface QueuedTask {
  readonly name: string;
  readonly urgent: boolean;
  readonly run: () => Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

export interface GuildQueueOptions {
  guildId: string;
  logger: Logger;
  circuit?: CircuitBreakerOptions;
  /** Called when the queue goes idle (drained empty), so the owner can evict it. */
  onIdle?: () => void;
  /**
   * Called with any error that reached this per-guild boundary, for telemetry.
   *
   * The boundary is the only place that sees every isolated failure, which makes
   * it the only honest place to count them. Must not throw: it is invoked from
   * the failure path, and an error there would replace a contained fault with an
   * uncontained one.
   */
  onTaskFailure?: (err: unknown) => void;
  /**
   * How long one task may run before the queue gives up waiting for it.
   *
   * A function rather than a number when the caller wants the runtime flag
   * (`queue.task_timeout_ms`) to take effect without a restart; it is read once
   * per task, so a change applies to the next task rather than a running one.
   * **Zero or less disables the timeout**, restoring the unbounded wait this
   * exists to prevent. See {@link DEFAULT_TASK_TIMEOUT_MS}.
   */
  taskTimeoutMs?: number | (() => number);
  /**
   * Called when a task is abandoned for running too long, with enough to act on:
   * the guild is in {@link GuildQueue.guildId}, the task name and its age are
   * the only evidence of what was stuck.
   */
  onTaskTimeout?: (task: string, ranForMs: number) => void;
  /** Injectable clock, so the age in a snapshot is testable. */
  now?: () => number;
}

/**
 * How long one task may hold the queue before it is abandoned.
 *
 * **A queue with no timeout is a queue one bad task can kill forever.** A head task that never
 * settles leaves every later task for that guild waiting behind it, with no error and no
 * recovery short of a restart.
 *
 * **Abandoning is not cancelling.** The work keeps running and may still complete while the
 * next task for the same guild starts, so a false abandonment can cause exactly the double
 * acting this queue exists to prevent, such as a channel created twice. That is why the limit
 * is well clear of legitimate work: a large server's setup is a long run of rate-limited calls.
 *
 * `queue.task_timeout_ms` overrides this live, and 0 disables it.
 */
export const DEFAULT_TASK_TIMEOUT_MS = 10 * 60_000;

const URGENT_IN_A_ROW = 10;

/**
 * A serial, ordered, fault-isolated work queue for a single guild (actor-style).
 *
 * Guarantees:
 * - **Ordering:** tasks run one at a time, FIFO, per guild. Urgent ones go ahead of the others
 *   that wait, so that a person waits for one task and not for a backlog. After ten urgent
 *   ones in a row, one of the others gets its turn, or a busy guild's own work would never end.
 * - **Fault isolation:** a thrown task error rejects only that task's promise,
 *   is logged with guild context, and never crashes the process or blocks the
 *   next task.
 * - **Circuit-breaking:** repeated failures trip a per-guild breaker; while open,
 *   newly processed tasks fail fast until cooldown.
 */
export class GuildQueue {
  readonly guildId: string;
  private readonly logger: Logger;
  private readonly breaker: CircuitBreaker;
  private readonly tasks: QueuedTask[] = [];
  private readonly onIdle: (() => void) | undefined;
  private readonly onTaskFailure: ((err: unknown) => void) | undefined;
  private urgentInARow = 0;
  private running = false;
  private inFlight = 0;
  private draining = false;
  /** What is running right now, and since when. Null while idle. */
  private current: { name: string; startedAt: number } | null = null;
  private readonly taskTimeoutMs: () => number;
  private readonly onTaskTimeout: ((task: string, ranForMs: number) => void) | undefined;
  private readonly now: () => number;

  constructor(options: GuildQueueOptions) {
    this.guildId = options.guildId;
    this.logger = options.logger.child({ guildId: options.guildId });
    this.breaker = new CircuitBreaker(options.circuit);
    this.onIdle = options.onIdle;
    this.onTaskFailure = options.onTaskFailure;
    const configured = options.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
    this.taskTimeoutMs = typeof configured === 'function' ? configured : (): number => configured;
    this.onTaskTimeout = options.onTaskTimeout;
    this.now = options.now ?? (() => performance.now());
  }

  /**
   * The task holding the queue, and how long it has held it.
   *
   * Exposed because depth alone cannot tell a busy guild from a stuck one: both
   * read as a large number, and only one of them is an incident.
   */
  get inFlightTask(): { name: string; ranForMs: number } | null {
    if (!this.current) return null;
    return { name: this.current.name, ranForMs: this.now() - this.current.startedAt };
  }

  get depth(): number {
    return this.tasks.length + this.inFlight;
  }

  get circuitState() {
    return this.breaker.getState();
  }

  /** Whether dropping this queue would forget failures its breaker is counting. */
  get hasFailures(): boolean {
    return !this.breaker.isPristine;
  }

  get isIdle(): boolean {
    return this.inFlight === 0 && this.tasks.length === 0;
  }

  /**
   * Enqueues a task and returns a promise for its result. Rejections are
   * isolated to the returned promise.
   */
  enqueue<T>(name: string, run: Task<T>, options: { urgent?: boolean } = {}): Promise<T> {
    if (this.draining) {
      return Promise.reject(new Error(`Queue for guild ${this.guildId} is draining`));
    }
    return new Promise<T>((resolve, reject) => {
      const urgent = options.urgent ?? false;
      const behind = urgent ? this.tasks.findIndex((t) => !t.urgent) : -1;
      this.tasks.splice(behind === -1 ? this.tasks.length : behind, 0, {
        name,
        urgent,
        run: run as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      void this.pump();
    });
  }

  /** Stops accepting new work and resolves once the in-flight queue empties. */
  async drain(): Promise<void> {
    this.draining = true;
    while (!this.isIdle) {
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      let task: QueuedTask | undefined;
      while ((task = this.next())) {
        await this.runTask(task);
      }
    } finally {
      this.running = false;
      // Drained empty: let the owner evict this queue so the per-guild map doesn't
      // grow without bound across every guild ever seen.
      if (this.isIdle) this.onIdle?.();
    }
  }

  private next(): QueuedTask | undefined {
    const other =
      this.urgentInARow >= URGENT_IN_A_ROW ? this.tasks.findIndex((t) => !t.urgent) : -1;
    const [task] = this.tasks.splice(Math.max(0, other), 1);
    this.urgentInARow = task?.urgent ? this.urgentInARow + 1 : 0;
    return task;
  }

  private async runTask(task: QueuedTask): Promise<void> {
    this.inFlight = 1;
    try {
      this.breaker.assertCanProceed();
    } catch (err) {
      this.inFlight = 0;
      this.logger.warn({ task: task.name, err }, 'task rejected by circuit breaker');
      this.reportFailure(err);
      task.reject(err);
      return;
    }

    const startedAt = this.now();
    this.current = { name: task.name, startedAt };
    const timeoutMs = this.taskTimeoutMs();
    /**
     * Raced, never awaited bare.
     *
     * A bare `await task.run()` lets a task that never settles park this loop, and every later task for the guild waits
     * behind it until the process restarts. The timer is unref'd so a pending
     * race can never be the reason the process stays alive.
     *
     * Zero or less is the kill switch (`queue.task_timeout_ms`), and it restores
     * the original unbounded wait deliberately: an operator turning this off is
     * choosing the stall over the double-acting, which is a choice worth having
     * when a guard misfires, but it is the outage this class was fixed to stop.
     */
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = Symbol('task-timeout');
    const expiry = new Promise<typeof timedOut>((resolve) => {
      if (timeoutMs <= 0) return;
      timer = setTimeout(() => resolve(timedOut), timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    });

    try {
      const result = await Promise.race([task.run(), expiry]);
      if (result === timedOut) {
        const ranForMs = this.now() - startedAt;
        /**
         * Counted as a failure, so a guild whose tasks all hang trips its own
         * breaker rather than timing out once per task forever. The abandoned
         * work may still be running; nothing here can cancel it, which is
         * exactly why this is loud.
         */
        this.breaker.onFailure();
        this.inFlight = 0;
        this.current = null;
        /**
         * Deliberately says nothing about tasks or milliseconds: this message
         * is rendered verbatim to whoever ran the command (`describeError`), so
         * an admin running `/import` on a stalled guild would otherwise be shown
         * an internal task slug. The task name and duration are in the log line
         * below and in the `queue.task_timeout` report, which are where an
         * operator looks.
         */
        const err = new Error('That took too long to finish and was stopped, please try again');
        this.logger.error(
          { task: task.name, ranForMs, circuit: this.breaker.getState() },
          'task abandoned after timeout, queue continuing',
        );
        this.reportTimeout(task.name, ranForMs);
        this.reportFailure(err);
        task.reject(err);
        return;
      }
      this.breaker.onSuccess();
      // Clear in-flight before settling so awaiters observe an idle queue.
      this.inFlight = 0;
      this.current = null;
      task.resolve(result);
    } catch (err) {
      // What stops the whole process says nothing about this guild.
      const everywhere =
        err instanceof BackgroundHaltedError ||
        err instanceof NotServingError ||
        isDatabaseAway(err);
      if (!everywhere) this.breaker.onFailure();
      this.inFlight = 0;
      this.current = null;
      this.logger.error(
        { task: task.name, err, circuit: this.breaker.getState() },
        'task failed (isolated)',
      );
      this.reportFailure(err);
      task.reject(err);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Hands a timeout to its hook, guarded exactly as {@link reportFailure} is. */
  private reportTimeout(task: string, ranForMs: number): void {
    try {
      this.onTaskTimeout?.(task, ranForMs);
    } catch (hookErr) {
      this.logger.debug({ err: hookErr }, 'task-timeout hook threw');
    }
  }

  /**
   * Hands a contained failure to the telemetry hook, guarded.
   *
   * Guarded because this runs inside the fault-isolation boundary: a throw from a
   * metrics counter here would escape the very catch that exists to keep one
   * guild's problem inside that guild.
   */
  private reportFailure(err: unknown): void {
    try {
      this.onTaskFailure?.(err);
    } catch (hookErr) {
      this.logger.debug({ err: hookErr }, 'task-failure hook threw');
    }
  }
}

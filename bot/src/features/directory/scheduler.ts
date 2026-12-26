/**
 * Decides when each server's directory is rewritten: 30 seconds after the last change, at
 * most once a minute, and never losing a change. Pending changes are not saved. After a
 * restart, touching every server is enough, since an unchanged directory costs no edit.
 */
import type { Logger } from '@game-channels/core';
import type { PublishOptions, PublishResult } from './publisher.js';

export const QUIET_MS = 30_000;
export const MIN_GAP_MS = 60_000;
/** A server that never goes quiet is still updated. */
export const MAX_WAIT_MS = 5 * 60_000;
const MAX_RETRY_MS = 15 * 60_000;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface SchedulerDeps {
  publish(guildId: string, options: PublishOptions): Promise<PublishResult>;
  /** The server's queue, as `GuildDispatcher.dispatch`. */
  dispatch(guildId: string, name: string, task: () => Promise<void>): Promise<void>;
  logger: Logger;
  clock?: Clock;
}

interface Pending {
  since: number;
  last: number;
  verify: boolean;
}

interface Server {
  pending?: Pending | undefined;
  timer?: unknown;
  busy: boolean;
  editedAt?: number;
  failures: number;
  retryAt: number;
}

export class DirectoryScheduler {
  private readonly servers = new Map<string, Server>();
  private readonly clock: Clock;
  private stopped = false;

  constructor(private readonly deps: SchedulerDeps) {
    this.clock = deps.clock ?? systemClock;
  }

  /** Something the directory shows may have changed. Returns at once. */
  touch(guildId: string, options: PublishOptions = {}): void {
    if (this.stopped) return;
    let server = this.servers.get(guildId);
    if (!server) {
      server = { busy: false, failures: 0, retryAt: 0 };
      this.servers.set(guildId, server);
    }
    const now = this.clock.now();
    server.pending = {
      since: server.pending?.since ?? now,
      last: now,
      verify: (options.verify ?? false) || (server.pending?.verify ?? false),
    };
    this.arm(guildId, server);
  }

  /** The bot has left the server. */
  forget(guildId: string): void {
    const server = this.servers.get(guildId);
    if (server) this.clock.clearTimeout(server.timer);
    this.servers.delete(guildId);
  }

  /** Starts nothing more. A publish already queued finishes with the queue's own drain. */
  stop(): void {
    this.stopped = true;
    for (const server of this.servers.values()) this.clock.clearTimeout(server.timer);
  }

  private arm(guildId: string, server: Server): void {
    this.clock.clearTimeout(server.timer);
    const { pending } = server;
    if (!pending || server.busy || this.stopped) return;
    const at = Math.max(
      Math.min(pending.last + QUIET_MS, pending.since + MAX_WAIT_MS),
      server.editedAt === undefined ? 0 : server.editedAt + MIN_GAP_MS,
      server.retryAt,
    );
    server.timer = this.clock.setTimeout(
      () => void this.run(guildId, server),
      Math.max(0, at - this.clock.now()),
    );
  }

  private async run(guildId: string, server: Server): Promise<void> {
    server.busy = true;
    let taken: Pending | undefined;
    let failed: { err: unknown } | undefined;
    try {
      await this.deps.dispatch(guildId, 'directory:publish', async () => {
        // Taken here, so that changes made while waiting in the queue are included.
        taken = server.pending;
        server.pending = undefined;
        if (!taken) return;
        // Caught here, so that the directory can't trip the server's circuit breaker and
        // hold up joins.
        try {
          const result = await this.deps.publish(guildId, { verify: taken.verify });
          if (result === 'sent' || result === 'edited') server.editedAt = this.clock.now();
        } catch (err) {
          failed = { err };
        }
      });
    } catch (err) {
      failed = { err };
    }

    if (failed) {
      this.deps.logger.warn(
        { err: failed.err, guildId },
        'could not update the directory, will retry',
      );
      server.failures += 1;
      server.retryAt =
        this.clock.now() + Math.min(MAX_RETRY_MS, MIN_GAP_MS * 2 ** (server.failures - 1));
      // The queue may have refused the task, in which case nothing was taken.
      if (taken) {
        server.pending = {
          since: taken.since,
          last: server.pending?.last ?? taken.last,
          verify: taken.verify || (server.pending?.verify ?? false),
        };
      }
    } else {
      server.failures = 0;
      server.retryAt = 0;
    }
    server.busy = false;
    this.arm(guildId, server);
  }
}

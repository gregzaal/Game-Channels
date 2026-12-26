import type { Config, Logger, PgNotifier, SettingsCache } from '@game-channels/core';
import type { Client } from 'discord.js';
import type { GuildDispatcher } from './dispatcher.js';
import type { ShardLeaseManager } from './shardLeaseManager.js';
import type { HealthServer } from '../ops/health.js';
import type { AlertScheduler } from './alertScheduler.js';
import type { BackupScheduler } from './backupScheduler.js';
import type { MetricsCollector } from './metricsCollector.js';

export interface ShutdownDeps {
  logger: Logger;
  config: Config;
  leaseManager: ShardLeaseManager;
  dispatcher: GuildDispatcher;
  health: HealthServer;
  client: Client;
  settingsCache: SettingsCache;
  notifier: PgNotifier;
  dbPingTimer: ReturnType<typeof setInterval>;
  /**
   * Stops every feature's own timers and listeners, in the order given, before the
   * queues drain. Awaited one at a time, so a job in progress reaches a clean stop.
   */
  disposers: (() => void | Promise<void>)[];
  /** Undefined unless backup storage is configured. */
  backupScheduler: BackupScheduler | undefined;
  /** Always present: the watcher runs on self-host too. */
  alertScheduler: AlertScheduler;
  /**
   * Stopped early in the drain. A holder rather than the instance itself,
   * because the drain handler has to exist before the supervisor is built (the
   * supervisor's whole action is to call this handler).
   */
  gatewaySupervisor?: { stop: () => void } | undefined;
  /**
   * Ends any in-flight gateway login retry. Optional so a test harness and the
   * self-host path need not supply one.
   */
  stopGatewayLogin?: (() => void) | undefined;
  /** The invalid-request counter's window timer. */
  invalidRequests?: { stop: () => void } | undefined;
  /** The event-loop histogram, stopped after the final metrics flush has read it. */
  eventLoopDelay?: { stop: () => void } | undefined;
  /** Always present: the collector runs on self-host too. */
  metricsCollector: MetricsCollector;
  closeDb: () => Promise<void>;
}

/**
 * The graceful-drain sequence, ordered so in-flight work finishes before the
 * resources it depends on go away: stop new work (timers and listeners) →
 * finish in-flight per-guild queues → destroy the gateway → release shard
 * leases → tear down settings cache/notifier, health server, and finally the
 * DB pool.
 *
 * Pure (no `process.exit`) so the ordering is unit-testable; {@link installShutdown}
 * wraps it with the exit.
 */
export async function gracefulDrain(deps: ShutdownDeps): Promise<void> {
  /**
   * The watcher stops FIRST, before anything is torn down.
   *
   * Everything below this line makes the instance look unhealthy on purpose:
   * the gateway goes away, leases are released, the pool closes. A watcher
   * still evaluating during that would confirm `gateway.down`, post a critical
   * to the admin channel and withhold the watchdog ping, so every routine
   * deploy would page someone about a machine that is shutting down exactly as
   * designed.
   */
  await deps.alertScheduler.stop();
  deps.invalidRequests?.stop();
  /**
   * Stopped with the watcher, and for a sharper version of the same reason.
   *
   * `client.destroy()` below makes the gateway genuinely down, so a supervisor
   * still ticking during a slow drain confirms it, posts "Gateway confirmed
   * down, instance is restarting" about a machine that is already shutting down
   * on purpose, and writes an `instance.self_restart` row that spends the real
   * hourly allowance the next boot has to respect.
   */
  deps.gatewaySupervisor?.stop();
  /**
   * Stopped here for a third version of the same reason: `client.destroy()`
   * below tears the gateway down on purpose, and a login retry landing after it
   * would spawn and identify every shard again on a client with no listeners,
   * while `releaseAll()` is handing those shards to a replacement.
   */
  deps.stopGatewayLogin?.();
  clearInterval(deps.dbPingTimer);
  // Awaited, not aborted: a half-uploaded object with no manifest is worse than
  // a slower deploy, and the next boot could not tell it from a good one.
  await deps.backupScheduler?.stop();
  for (const dispose of deps.disposers) await dispose();
  deps.client.removeAllListeners();
  await deps.dispatcher.drainAll();
  /**
   * After the queues drain, so work finished during the drain is counted, and
   * well before the pool closes. Without this final flush every instance would
   * silently discard up to a flush interval of counters on every release, which
   * is a systematic downward bias on exactly the metrics nothing can recover, not
   * a random one.
   */
  await deps.metricsCollector.stop();
  deps.eventLoopDelay?.stop();
  /**
   * The gateway is destroyed BEFORE leases are released, not after.
   *
   * Releasing first frees the shard ids in the database while this process
   * still holds their live WebSocket sessions, and a booting peer retries its
   * claim every 2s — a window where a replacement
   * could legitimately claim a shard this instance is still actively serving.
   * Destroying first closes those sessions before the rows go free, so
   * nothing is ever claimable while still live here. Confirmed safe to
   * reorder: nothing between here and `releaseAll` reads from Discord, and
   * `client.destroy()` doesn't touch shard leases.
   */
  await deps.client.destroy();
  await deps.leaseManager.releaseAll();
  await deps.settingsCache.stop();
  await deps.notifier.close();
  await deps.health.stop();
  await deps.closeDb();
}

/**
 * How long a self-initiated drain may take before the process exits regardless.
 *
 * An orchestrator bounds a stop it asked for by killing the process after a grace
 * period. It doesn't bound one this process started itself (a lost lease or a dead
 * gateway), and both await work with no timeout of its own: an in-flight dump,
 * `dispatcher.drainAll()`, and `client.destroy()` on the very WebSocket that wedged.
 */
export const SELF_DRAIN_DEADLINE_MS = 30_000;

/**
 * How a drain was asked for. `selfInitiated` marks a drain this process started
 * for a reason of its own that exits 0: it gets the same
 * deadline as the non-zero self-initiated drains, and keeps its exit code even
 * when the drain fails, because that process must not be restarted.
 */
export interface DrainRequest {
  selfInitiated?: boolean;
}

export type ShutdownHandler = (reason: string, exitCode: number, request?: DrainRequest) => void;

/**
 * Installs the graceful-drain handler on SIGINT/SIGTERM (a deploy, exit 0) and
 * returns it so callers can trigger a drain themselves: losing a lease drains, then
 * exits non-zero so the orchestrator restarts us into a clean claim. Re-entrant calls
 * are ignored.
 */
export function installShutdown(deps: ShutdownDeps): ShutdownHandler {
  let shuttingDown = false;
  const handler = (reason: string, exitCode = 0, request: DrainRequest = {}): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    deps.logger.info({ reason, exitCode }, 'shutting down (graceful drain)');
    const selfInitiated = exitCode !== 0 || request.selfInitiated === true;
    /**
     * Armed only for a drain this process started itself. A SIGTERM drain is bounded
     * by whoever sent the signal, and may be given longer than this.
     */
    let deadline: ReturnType<typeof setTimeout> | undefined;
    if (selfInitiated) {
      deadline = setTimeout(() => {
        deps.logger.error(
          { reason, deadlineMs: SELF_DRAIN_DEADLINE_MS },
          'drain did not finish in time, exiting anyway',
        );
        process.exit(exitCode);
      }, SELF_DRAIN_DEADLINE_MS);
      /**
       * Deliberately NOT unref'd. This timer is the exit guarantee, and an
       * unref'd one would let the process fall out of the event loop instead:
       * a hung drain whose other handles are all unref'd exits 0, which an
       * `on-failure` restart policy does not restart. The wrong exit code on a failover
       * path is the one outcome worse than a slow one.
       */
    }
    // Cleared once the drain settles: the exit below is the guarantee from there.
    void gracefulDrain(deps).then(
      () => {
        clearTimeout(deadline);
        deps.logger.info('shutdown complete');
        process.exit(exitCode);
      },
      (err: unknown) => {
        clearTimeout(deadline);
        deps.logger.error({ err }, 'error during shutdown');
        process.exit(request.selfInitiated === true ? exitCode : 1);
      },
    );
  };
  process.once('SIGINT', () => handler('SIGINT', 0));
  process.once('SIGTERM', () => handler('SIGTERM', 0));
  return handler;
}

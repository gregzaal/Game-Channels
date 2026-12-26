import { Status, type Client } from 'discord.js';
import type { SubsystemStatus } from '../ops/health.js';
import type { WatchCheck, WatchProblem } from './alertScheduler.js';

/**
 * The conditions the in-process watcher evaluates.
 *
 * Built here rather than inline in `index.ts` so each one is a small pure-ish
 * function over injected readers, and so the list of things we actually watch
 * is readable in one place.
 *
 * These read in-process state (gateway status, dispatcher queues, breaker states),
 * none of which reaches a table, so nothing outside this process can evaluate them.
 */

export interface WatchCheckDeps {
  client: Client;
  /** Live queue and breaker state, per guild. */
  snapshot: () => {
    guildId: string;
    depth: number;
    circuitState: string;
    /** The task holding the queue and its age, when one is running. */
    task?: string;
    taskRanForMs?: number;
  }[];
  /** The `/health` view of the database, refreshed by the 15s ping. */
  dbStatus: () => SubsystemStatus;
  /**
   * The `/health` view of the gateway -- the same `createGatewayHealth` closure
   * `/health` and `GatewaySupervisor` read, never a second derivation.
   *
   * Needed for one case the shard loop below cannot answer: a process that has
   * NEVER reached ready. `readyAt` is null, so "not connected yet" is
   * indistinguishable from "connected and fine" to a check that only knows
   * about shards it has seen ready once. That closure owns the deadline which
   * turns a boot into a failure, and sharing it is what keeps the alert, the
   * health endpoint and the self-restart from disagreeing about one fact.
   */
  gatewayStatus: () => SubsystemStatus;
  /** Lease heartbeat health, from `ShardLeaseManager`. */
  heartbeat: () => { lastOkAt: number | null; consecutiveFailures: number };
  selfHosted: boolean;
  /**
   * How many shards this fleet runs, and how many Discord currently recommends.
   *
   * Undefined until the first gateway poll lands, which is why the check below
   * treats absence as "nothing to say" rather than as a problem.
   */
  shardHeadroom?: () => { running: number; recommended: number } | undefined;
  /**
   * Heap in use against the ceiling V8 will not grow past.
   *
   * Injected rather than read here so the check is testable without allocating
   * a gigabyte.
   */
  heapUsage?: () => { usedBytes: number; limitBytes: number } | undefined;
  /** Injectable clock, for the trip hold-down and the heartbeat age test. */
  now?: () => number;
}

/**
 * Heap fraction at which the machine is worth a warning.
 *
 * 85%: V8 is collecting hard by then and the trend is what matters, not the
 * instant. Below this a healthy fleet would warn on every ordinary peak.
 */
const MEMORY_WARN_FRACTION = 0.85;

/**
 * Ratio of Discord's recommended shard count to this fleet's, at which the shard
 * wall is worth a warning. See the `shard.headroom` check for why this is a ratio
 * rather than a comparison.
 */
const SHARD_HEADROOM_RATIO = 1.75;

/**
 * Consecutive lease heartbeat failures before this is worth waking someone.
 *
 * The heartbeat runs every 10s against a 30s TTL, so two failures means 20s
 * since the row was last touched and one more failure loses the lease to a
 * booting peer. Alerting at two is the last moment the warning is still ahead
 * of the event rather than a description of it.
 */
const HEARTBEAT_FAILURE_THRESHOLD = 2;

/**
 * How long since the last SUCCESSFUL beat before the heartbeat is presumed hung.
 *
 * Three and a half intervals, against a 30s lease TTL. A beat that never
 * settles is invisible to the failure counter, so this is the only test that
 * catches it.
 */
const HEARTBEAT_STALE_MS = 35_000;

/**
 * Per-guild queue depth that means work is not draining.
 *
 * Generous on purpose. A reconcile-on-READY legitimately enqueues a burst, and
 * this fires only after it has stayed high for three consecutive minutes, so a
 * busy guild catching up never trips it.
 */
const QUEUE_DEPTH_THRESHOLD = 100;

/**
 * How long a guild stays reported as tripped after its breaker was last
 * actually seen `open`.
 *
 * A hold-down rather than a straight state read, because the breaker's state is
 * a poor polling target and reading it naively is wrong in both directions.
 *
 * `CircuitBreaker.peekState()` returns `half-open` for as long as the cooldown
 * has elapsed, and only a dispatched task ever promotes or closes it, while
 * `GuildDispatcher.maybeEvict` refuses to drop a queue whose breaker is not
 * closed. So a guild that trips once at 02:00 and then goes quiet reports
 * `half-open` **forever**. Alerting on "not closed" would open a row that can
 * never resolve, whose `last_seen_at` is re-stamped every tick so it never ages
 * out either, on a fleet where tripped breakers are common. One permanent alert
 * per guild that ever had a bad night.
 *
 * Alerting on `open` alone has the opposite problem: a guild that is genuinely
 * broken oscillates open, half-open, open as each trial fails, so a 60s poll
 * samples it either way and the alert flaps.
 *
 * Holding a sighting of `open` for five minutes fixes both. It cannot latch,
 * because nothing re-arms it once the guild stops tripping, and it cannot flap,
 * because the hold outlasts the 30s cooldown cycle.
 */
const TRIP_HOLD_MS = 5 * 60_000;

export function buildWatchChecks(deps: WatchCheckDeps): WatchCheck[] {
  const now = deps.now ?? Date.now;
  /** Guilds seen `open` recently, and when. Bounded by {@link TRIP_HOLD_MS}. */
  const trippedAt = new Map<string, { at: number; depth: number }>();
  /**
   * Whether the gateway has ever finished connecting in this process.
   *
   * `AlertScheduler.start()` fires its first tick immediately after
   * `client.login`, and READY can land tens of seconds
   * later. Without this, the boot itself is an observation of "gateway not
   * connected", and two in a row posts a critical and withholds the watchdog
   * ping on a routine deploy.
   */
  let hasBeenReady = false;

  const checks: WatchCheck[] = [
    {
      /**
       * A DIFFERENT key from the 15s health ping's `db.ping`, and the
       * separation is not cosmetic.
       *
       * Sharing one key looked tidy and was broken three ways. Both writers hit
       * the same partial unique index, so there is one row: the timer's raise
       * overwrote `details` without an `instance` stamp, which made the row
       * permanently unresolvable by this check; it overwrote `severity` back to
       * `warn` fifteen seconds after every escalation, so the severity
       * flickered on a 15s cycle; and the two
       * observations were genuinely different claims sharing one message.
       *
       * They are different claims: `db.ping` means one query failed just now,
       * `db.unreachable` means the condition was still true a minute later.
       */
      key: 'db.unreachable',
      severity: 'critical',
      audience: 'both',
      confirmations: 2,
      run: () => {
        // `unknown` is not `down`. At boot, and after a reader throws, we have
        // no evidence either way, and guessing "broken" would page on startup.
        if (deps.dbStatus() !== 'down') return [];
        return [{ message: 'Database is unreachable from this instance' }];
      },
    },
    {
      /**
       * **`client.ws.status` is latched**, and the per-shard loop is what
       * makes this correct rather than the manager's aggregate: discord.js
       * writes `ws.status` exactly twice, `Idle` at construction and `Ready` in
       * `checkShardsReady`, and never resets it on a disconnect. A stuck-true
       * `isReady()` therefore always falls through to the shard loop, which
       * does track `Disconnected` and `Resuming`. Do not simplify this to trust
       * `ws.status`.
       */
      key: 'gateway.down',
      severity: 'critical',
      audience: 'both',
      confirmations: 2,
      run: () => {
        if (deps.client.readyAt !== null) hasBeenReady = true;
        /**
         * Not connected YET is not the same as disconnected, and only one of
         * the two is worth waking someone for -- until "yet" has lasted longer
         * than any boot takes, which `gatewayStatus` decides and nothing here
         * second-guesses.
         *
         * **Without this branch a machine that never connects raises nothing.**
         * Boot no longer blocks on the gateway (`gatewayLogin.ts`), so a
         * process whose first connect fails now stays alive with its leases
         * claimed and its shards serving nobody.
         */
        if (!hasBeenReady) {
          if (deps.gatewayStatus() !== 'down') return [];
          return [
            {
              message: 'Gateway has never connected since this instance started',
              details: { shards: deps.client.ws.shards.size },
            },
          ];
        }
        if (!deps.client.isReady()) {
          return [
            {
              message: 'Gateway is not connected',
              details: { status: Status[deps.client.ws.status] ?? deps.client.ws.status },
            },
          ];
        }
        return [...deps.client.ws.shards.entries()]
          .filter(([, shard]) => shard.status !== Status.Ready)
          .map(([shardId, shard]) => ({
            target: String(shardId),
            message: `Shard ${shardId} is not ready`,
            details: { status: Status[shard.status] ?? shard.status },
          }));
      },
    },
    {
      /**
       * Name the affected guild so an operator can find the tripped breaker.
       * An aggregate count on `/diagnostics` cannot identify where to act.
       *
       * `warn`, so it never suppresses the watchdog ping. One guild in trouble
       * is exactly the case per-guild isolation exists to contain, and
       * declaring the whole instance dead over it would invert that.
       *
       * See {@link TRIP_HOLD_MS} for why this watches for sightings of `open`
       * rather than reading the current state.
       */
      key: 'circuit.tripped',
      severity: 'warn',
      audience: 'both',
      run: () => {
        const at = now();
        for (const q of deps.snapshot()) {
          if (q.circuitState === 'open') trippedAt.set(q.guildId, { at, depth: q.depth });
        }
        const problems: WatchProblem[] = [];
        for (const [guildId, seen] of trippedAt) {
          if (at - seen.at > TRIP_HOLD_MS) {
            // Deleted, not kept: this map must stay bounded by guilds that
            // tripped recently, never by guilds that ever tripped.
            trippedAt.delete(guildId);
            continue;
          }
          problems.push({
            target: guildId,
            message: `Circuit breaker tripped for guild ${guildId}`,
            details: { depth: seen.depth, lastTrippedAt: new Date(seen.at).toISOString() },
          });
        }
        return problems;
      },
    },
    {
      key: 'queue.backlog',
      severity: 'warn',
      audience: 'both',
      confirmations: 3,
      /**
       * Names the task holding the queue, not just the depth.
       *
       * "1,081 tasks queued and not draining" is a symptom, not a cause. A backlog is almost always one task that stopped
       * settling, so the alert is worth nothing without its name and its age.
       */
      run: () =>
        deps
          .snapshot()
          .filter((q) => q.depth >= QUEUE_DEPTH_THRESHOLD)
          .map((q) => {
            /**
             * Seconds, not minutes. A task cannot outlive the queue's own
             * timeout, so in whole minutes every backlog this check can see
             * renders as the same small number, and anything under thirty
             * seconds renders as `0m`.
             */
            const held =
              q.task !== undefined
                ? `, held by \`${q.task}\` for ${Math.round((q.taskRanForMs ?? 0) / 1_000)}s`
                : '';
            return {
              target: q.guildId,
              message: `Guild ${q.guildId} has ${q.depth} tasks queued and not draining${held}`,
              details: {
                depth: q.depth,
                circuitState: q.circuitState,
                ...(q.task !== undefined ? { task: q.task, taskRanForMs: q.taskRanForMs } : {}),
              },
            };
          }),
    },
  ];

  /**
   * Lease health is meaningless to a self-hoster: one instance, one claim, and
   * nothing to lose a shard to. Adding it there would be a permanently
   * irrelevant alert in the only channel they have.
   */
  if (!deps.selfHosted) {
    checks.push({
      /**
       * Discord recommends more shards than this fleet runs.
       *
       * **The one wall in this system that arrives on someone else's schedule.**
       * `recommended_shards` grows with the install base, and when it passes what
       * a fleet runs, Discord starts refusing identifies with 4011 and the fleet
       * cannot connect at all. It is not gradual and there is no degraded mode.
       *
       * `warn`, deliberately, so it never suppresses the watchdog ping: this is
       * weeks of notice, not an outage, and waking someone at 3am for it would
       * teach them to ignore the channel. It resolves itself the moment
       * `TOTAL_SHARDS` catches up.
       */
      /**
       * Heap approaching the ceiling V8 will not grow past.
       *
       * V8 collects harder as it approaches `--max-old-space-size` instead of the
       * container being killed, so the number climbs visibly first.
       *
       * `warn`, so it never withholds the watchdog ping. The answer is a bigger
       * machine, which is a purchase and a deploy, not a 3am action, and paging
       * for something with weeks of notice teaches people to ignore the channel.
       */
      key: 'memory.headroom',
      severity: 'warn',
      audience: 'hosted',
      confirmations: 3,
      run: () => {
        const heap = deps.heapUsage?.();
        if (!heap || heap.limitBytes <= 0) return [];
        const used = heap.usedBytes / heap.limitBytes;
        if (used < MEMORY_WARN_FRACTION) return [];
        const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);
        return [
          {
            message:
              `Heap is at ${Math.round(used * 100)}% of its limit ` +
              `(${mb(heap.usedBytes)}MB of ${mb(heap.limitBytes)}MB). ` +
              'Memory grows with the size and number of servers.',
            details: { usedMb: mb(heap.usedBytes), limitMb: mb(heap.limitBytes) },
          },
        ];
      },
    });

    checks.push({
      key: 'shard.headroom',
      severity: 'warn',
      audience: 'hosted',
      confirmations: 2,
      run: () => {
        const headroom = deps.shardHeadroom?.();
        if (!headroom || headroom.running <= 0) return [];
        /**
         * A RATIO, not "recommended exceeds running", and the difference is the
         * whole usefulness of this check.
         *
         * `recommended_shards` is Discord's advisory sizing at roughly a thousand
         * guilds per shard, so a fleet is normally under it and nothing is wrong. A
         * bare comparison would announce itself on every deploy.
         *
         * The wall being approached is Discord's hard ceiling of one shard per
         * **2,500** guilds, past which a shard cannot connect at all. Since the
         * recommendation tracks guild count, `recommended / running` estimates
         * guilds per shard in thousands, so 1.75 is roughly 70% of that ceiling:
         * genuine notice, with a whole deploy cycle of room to act.
         */
        const ratio = headroom.recommended / headroom.running;
        if (ratio < SHARD_HEADROOM_RATIO) return [];
        return [
          {
            message:
              `This fleet runs ${headroom.running} shards and Discord now recommends ` +
              `${headroom.recommended}, which puts it near an estimated ` +
              `${Math.round(ratio * 1000)} guilds per shard against a hard ceiling of 2,500. ` +
              'Raising TOTAL_SHARDS needs a full fleet stop-and-start, so plan it rather than react to it.',
            details: {
              running: headroom.running,
              recommended: headroom.recommended,
              estimatedGuildsPerShard: Math.round(ratio * 1000),
            },
          },
        ];
      },
    });

    checks.push({
      key: 'shard.heartbeat',
      severity: 'critical',
      audience: 'hosted',
      /**
       * Two ticks, because two failed beats is a 20s transient. The 30s TTL is
       * already gone by the time a 60s watcher sees anything, so confirming
       * costs nothing you still had, and without it a blip costs a critical, a
       * withheld watchdog ping and a recovery message.
       */
      confirmations: 2,
      run: () => {
        const { lastOkAt, consecutiveFailures } = deps.heartbeat();
        /**
         * Two different failures, and only one of them throws.
         *
         * `consecutiveFailures` counts beats that REJECTED. A beat that never
         * settles at all (pool exhaustion, or a socket the network
         * blackholed) increments nothing, so the counter sits at zero while
         * the lease quietly expires. Age is the only thing that sees that.
         */
        const staleMs = lastOkAt === null ? 0 : now() - lastOkAt;
        const hung = staleMs > HEARTBEAT_STALE_MS;
        if (consecutiveFailures < HEARTBEAT_FAILURE_THRESHOLD && !hung) return [];
        return [
          {
            message: hung
              ? `Shard lease heartbeat has not completed for ${Math.round(staleMs / 1000)}s`
              : `Shard lease heartbeat has failed ${consecutiveFailures} times in a row`,
            details: {
              consecutiveFailures,
              lastOkAt: lastOkAt ? new Date(lastOkAt).toISOString() : null,
              hung,
            },
          },
        ];
      },
    });
  }

  return checks;
}

/**
 * Canonical keys for the DB-backed runtime control plane (`runtime_flags`).
 *
 * These are the no-deploy levers an operator can toggle live; every change is
 * recorded in `ops_audit` by {@link RuntimeFlagsRepository.set}. Defined in `core`
 * so the bot and any other tooling agree on names.
 */
export const RUNTIME_FLAGS = {
  /** Master kill-switch: when true, no channel automation or reconcile acts. */
  GLOBAL_PAUSE: 'global.pause',
  /** Disable only the daily reconcile pass (reconcile on ready still runs). */
  SWEEP_DISABLED: 'sweep.disabled',
  /**
   * Hold: people are added and removed, channels are created and commands answer,
   * but nothing is converted to or from a role, archived, removed, split, sorted, deleted or
   * moved from a thread. Such work that a person asks for waits until it is over.
   */
  HOLD: 'lifecycle.hold',
  /** Stops removing unused channels, one of the two paths that can delete. */
  REMOVE_UNUSED_DISABLED: 'lifecycle.remove_unused_disabled',
  /** Stops deleting old archives, the other one, even where a server opted in. */
  DELETE_ARCHIVED_DISABLED: 'lifecycle.delete_archived_disabled',
  /** Stops changing the order of channels. Moves by people are still noticed. */
  SORT_DISABLED: 'sort.disabled',
  /** Stops deleting what is stored about servers that removed the bot. */
  SERVER_PURGE_DISABLED: 'servers.purge_disabled',
  /** Per-guild throttle: max channel creates per minute (number; <=0 = unlimited). */
  CREATE_RATE_LIMIT: 'create.rate_limit_per_min',
  /**
   * How long one per-guild task may run before its queue gives up waiting for it,
   * in milliseconds. Unset uses `DEFAULT_TASK_TIMEOUT_MS`. 0 disables the timeout,
   * and then one task that never settles stops that server until a restart.
   */
  QUEUE_TASK_TIMEOUT_MS: 'queue.task_timeout_ms',
  /** Render without Collapsible and Overflow Menu, for clients that show them badly. */
  BASIC_COMPONENTS: 'ui.basic_components',

  // -- How Discord's limits are handled. Defaults in LIMIT_FLAG_DEFAULTS. -----
  /** Members at which a game moves from direct access to a role. */
  ROLE_PROMOTE_AT: 'limits.role_promote_at',
  /** Members below which a role game goes back to direct access. */
  ROLE_DEMOTE_BELOW: 'limits.role_demote_below',
  /** Roles always left free for the server's own use. */
  ROLE_RESERVE: 'limits.role_reserve',
  /** Direct members at which a game takes the slot of the smallest role game. */
  DIRECT_PRESSURE_AT: 'limits.direct_pressure_at',
  /** Overwrites on one channel at which automatic joins stop. */
  DIRECT_MAX: 'limits.direct_max',
  /** Channels in the server from which new games open as private threads. */
  THREADS_FROM: 'limits.threads_from',
  /** Channels in the server below which thread games move back to channels. */
  CHANNELS_BELOW: 'limits.channels_below',
  /** Automatic creations per server per day. */
  AUTO_CREATES_PER_DAY: 'limits.auto_creates_per_day',
  /** Channels in one of the bot's categories before it splits. Lower it to test a split. */
  CATEGORY_SIZE: 'limits.category_size',

  // -- Backups ----------------------------------
  /** Kill-switch for scheduled backups. Sibling of `sweep.disabled`. */
  BACKUP_DISABLED: 'backup.disabled',
  /**
   * ISO timestamp of the last successful backup, written by the scheduler. In the
   * database rather than in a process, so the schedule survives a restart.
   */
  BACKUP_LAST_COMPLETED_AT: 'backup.last_completed_at',
  /** Summary of the last successful run (object key, size, duration). */
  BACKUP_LAST_RESULT: 'backup.last_result',
  /** Message from the last failure, cleared on the next success. */
  BACKUP_LAST_ERROR: 'backup.last_error',
  /**
   * Kill-switch for the weekly restore drill. Separate from `backup.disabled`, so an
   * operator can stop the check's download cost without stopping the backups.
   */
  BACKUP_DRILL_DISABLED: 'backup.drill_disabled',
  /** ISO timestamp of the last drill that ran, pass or fail. */
  BACKUP_LAST_DRILL_AT: 'backup.last_drill_at',
  /** Summary of the last drill: what was checked, and anything wrong with it. */
  BACKUP_LAST_DRILL_RESULT: 'backup.last_drill_result',

  // -- Metrics and alerting ---------------------
  /** Kill-switch for the metrics collector. `global.pause` stops it too. */
  METRICS_DISABLED: 'metrics.disabled',
  /**
   * Kill-switch for the in-process watcher: no condition evaluation, no alert rows,
   * no watchdog ping. An external heartbeat monitor therefore goes red a few minutes
   * later, which is correct: the thing that reports health has been switched off.
   */
  ALERTS_DISABLED: 'alerts.disabled',
  /**
   * Kill-switch for `GatewaySupervisor`: an instance whose gateway is confirmed dead
   * reports it and waits for a person instead of restarting itself.
   */
  GATEWAY_SELF_RESTART_DISABLED: 'gateway.self_restart_disabled',
} as const;

/** Used when a `limits.*` flag isn't set. Kept next to the keys so all readers agree. */
export const LIMIT_FLAG_DEFAULTS = {
  rolePromoteAt: 90,
  roleDemoteBelow: 70,
  roleReserve: 25,
  directPressureAt: 800,
  directMax: 900,
  threadsFrom: 480,
  channelsBelow: 475,
  autoCreatesPerDay: 10,
  categorySize: 50,
} as const;

export type RuntimeFlagKey = (typeof RUNTIME_FLAGS)[keyof typeof RUNTIME_FLAGS];

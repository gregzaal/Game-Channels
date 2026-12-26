/**
 * The metric store's vocabulary.
 *
 * Two narrow tables (`metrics_hourly`, `metrics_daily`) hold every operational
 * time series, and this module is the only place that says what a metric *means*.
 * Narrow and generic beats wide and typed: a new metric is a new string here, not
 * a migration.
 *
 * That is not the same as "any string works". Every write resolves its
 * definition, because two properties of a series cannot be inferred from a row:
 * how concurrent writers combine (`writeOperator`) and how 24 hourly rows become
 * one daily row (`rollupOperator`). A typo'd name with no definition would
 * silently become a parallel series nobody charts and the rollup could not
 * summarise, so an unknown name is an error rather than a new metric.
 */

import { DEFAULT_FLEET, type Fleet } from './fleets.js';

/**
 * How a metric aggregates. Declared per metric because these differ and getting
 * one wrong produces a chart that is confidently wrong rather than obviously
 * broken.
 *
 * | kind | within one bucket | hourly -> daily |
 * | --- | --- | --- |
 * | `gauge` | last value wins | last value in the day |
 * | `counter` | running total (monotonic) | sum |
 * | `peak` | max | max |
 * | `cumulative` | monotonic total | last value |
 */
export const METRIC_KINDS = ['gauge', 'counter', 'peak', 'cumulative'] as const;

export type MetricKind = (typeof METRIC_KINDS)[number];

/**
 * Who a metric row is about.
 *
 * - `fleet` — a fact about one bot's own operation, such as channels created. Summing across fleets is meaningful, and so is filtering.
 * - `shared` — a fact about the servers, derived from tables that have no
 *   fleet column at all (`guilds`, `guild_games`). A server
 *   counts once whichever bot it is running, so these are written **once** cluster-wide.
 *
 * The distinction has to be in the row, not in a convention, because the failure
 * mode is silent: two fleets each writing `guilds.installed = 1004` and a reader
 * summing them reports 2008 installs. Shared rows carry
 * {@link METRIC_SHARED_SCOPE} in the fleet column so that sum is impossible by
 * construction.
 */
export type MetricScope = 'fleet' | 'shared';

/**
 * The fleet-column value for a shared-scope row.
 *
 * `ops_audit.fleet` solves the same problem by being nullable - a web-console
 * action originates outside any fleet, and recording one would be a lie. This
 * column cannot be: it is part of the primary key, and Postgres primary keys are
 * NOT NULL. (A unique index over a nullable column is not a substitute: NULLs
 * compare distinct by default, so the idempotent upsert would insert a second
 * row instead of updating the first, and `NULLS NOT DISTINCT` needs Postgres 15+
 * which is not something a self-hoster's database is guaranteed to be.)
 *
 * So the column is plain `text` holding a {@link Fleet} or this sentinel, and
 * deliberately **not** the `FLEETS` enum. Widening `Fleet` itself to carry
 * `'shared'` would leak a non-fleet into `shard_leases`, `runtime_flags` and
 * `fleetOrdinal`, whose ordinals are baked into live advisory-lock keys.
 */
export const METRIC_SHARED_SCOPE = 'shared';

/** What a metric row's fleet column may hold. */
export type MetricFleet = Fleet | typeof METRIC_SHARED_SCOPE;

/**
 * Which table a metric lives in.
 *
 * **Cardinality discipline**: fleet-wide metrics are hourly, per-guild
 * metrics are **daily only**. At 10k guilds an hourly per-guild metric is 240k
 * rows a day and the table stops being cheap. A metric whose `key` is a guild id
 * must declare `daily`, and {@link metricDefinition} is what makes that a
 * checkable property rather than a note in a document.
 */
export type MetricResolution = 'hourly' | 'daily';

export interface MetricDefinition {
  kind: MetricKind;
  scope: MetricScope;
  /** Defaults to `hourly`. `daily` skips the hourly table entirely. */
  resolution?: MetricResolution;
  /** What the `key` dimension holds, or null when the metric has no dimension. */
  dimension: string | null;
  /** One line, for the operator console's own tooltips and for humans here. */
  describe: string;
}

/**
 * Every metric the collector writes.
 *
 * Adding one is a code change and not a migration, which is the point of the
 * narrow schema. Removing one needs no migration either: old rows keep their
 * name and simply stop being written, so history survives a rename as two
 * series rather than as a gap.
 */
export const METRICS = {
  /** Guilds the bot is in, by the shared removal marker. */
  GUILDS_INSTALLED: 'guilds.installed',
  /** Guilds per auth status: the entitlement distribution. */
  GUILDS_STATUS: 'guilds.status',
  /** Sum of the latest member-count sample across installed guilds. */
  GUILDS_MEMBER_REACH: 'guilds.member_reach',
  /** People with access to a game channel, counted once per game. */
  MEMBERSHIPS_JOINED: 'memberships.joined',
  /** Active games with a channel or thread, sampled hourly. Daily value is the peak sample. */
  CHANNELS_TRACKED: 'channels.tracked',
  /** Game channels created. */
  CHANNELS_CREATED: 'channels.created',
  /** Game channels created per guild, per day. */
  CHANNELS_CREATED_BY_GUILD: 'channels.created.by_guild',
  /** Game channels archived. */
  CHANNELS_ARCHIVED: 'channels.archived',
  /** Game channels deleted, by the bot or by a person. */
  CHANNELS_DELETED: 'channels.deleted',
  /** People added to a game, by how it happened. */
  MEMBERS_JOINED: 'members.joined',
  /** People who left a game. */
  MEMBERS_LEFT: 'members.left',
  /** Presence updates received. Most change nothing. */
  PRESENCE_EVENTS: 'presence.events',
  /** Times someone was seen starting a game. Holds no person or game. */
  PLAY_SIGHTINGS: 'play.sightings',
  /** Most people seen playing at once, per instance. */
  PLAYING_PEAK: 'play.playing_peak',
  /** Rows written to `play_activity`: one person, one game, one day. */
  ACTIVITY_WRITES: 'activity.writes',
  /** Slowest write of a batch of activity, in milliseconds. */
  ACTIVITY_FLUSH_PEAK_MS: 'activity.flush_peak_ms',
  /** Members asked for over the gateway, because their roles or bot flag weren't known. */
  MEMBERS_LOOKED_UP: 'members.looked_up',
  /** Games and apps in the catalogue, sampled hourly. */
  CATALOGUE_SIZE: 'catalogue.size',
  /** Directory messages edited. */
  DIRECTORY_EDITS: 'directory.edits',
  /** Longer pieces of work that ended, such as making a channel. */
  OPERATIONS_ENDED: 'operations.ended',
  /** Discord REST responses of 401, 403 or 429. */
  INVALID_REQUESTS: 'rest.invalid_requests',
  /** Guilds this fleet's bot is actually in (`guild_fleet_presence`). */
  GUILDS_PRESENT: 'guilds.present',
  /** Slash commands invoked, keyed by command name. */
  COMMANDS_INVOKED: 'commands.invoked',
  /** Slash commands invoked, keyed by the invoking user's Discord locale. */
  COMMANDS_LOCALE: 'commands.locale',
  /** Handled errors, keyed by coarse category. */
  ERRORS: 'errors',
  /** Deepest total dispatcher queue depth seen in the bucket. */
  QUEUE_DEPTH_PEAK: 'queue.depth.peak',
  /** Most guilds with a tripped circuit-breaker seen in the bucket. */
  CIRCUITS_TRIPPED_PEAK: 'circuits.tripped.peak',
  /** Highest resident set size seen in the bucket, keyed by instance. */
  PROCESS_RSS_PEAK: 'process.rss_peak',
  /** Highest gateway heartbeat round trip seen in the bucket, keyed by instance. */
  GATEWAY_PING_PEAK: 'gateway.ping_peak',
  /** Worst per-flush p99 event-loop delay seen in the bucket, keyed by instance. */
  EVENT_LOOP_DELAY_P99_PEAK: 'process.event_loop_delay_p99_peak',
  /** Shards Discord currently recommends for this application. */
  GATEWAY_RECOMMENDED_SHARDS: 'gateway.recommended_shards',
  /** Shards this application may identify in parallel per 5s window. */
  GATEWAY_MAX_CONCURRENCY: 'gateway.max_concurrency',
  /** Identify sessions consumed out of the daily allowance. A peak. */
  GATEWAY_SESSION_USED: 'gateway.session_used',
  /** The daily identify allowance itself, so `used` has a denominator. */
  GATEWAY_SESSION_TOTAL: 'gateway.session_total',
} as const;

export type MetricName = (typeof METRICS)[keyof typeof METRICS];

const DEFINITIONS: Record<MetricName, MetricDefinition> = {
  [METRICS.GUILDS_INSTALLED]: {
    kind: 'gauge',
    scope: 'shared',
    dimension: null,
    describe: 'Guilds with no removal marker on the shared row.',
  },
  [METRICS.GUILDS_STATUS]: {
    kind: 'gauge',
    scope: 'shared',
    dimension: 'auth status',
    describe: 'Installed guilds per auth status.',
  },
  [METRICS.GUILDS_MEMBER_REACH]: {
    kind: 'gauge',
    scope: 'shared',
    dimension: null,
    describe: 'Sum of the latest member-count sample across installed guilds.',
  },
  [METRICS.MEMBERSHIPS_JOINED]: {
    kind: 'gauge',
    scope: 'shared',
    dimension: null,
    describe: 'People with access to a game channel, counted once per game.',
  },
  [METRICS.CHANNELS_TRACKED]: {
    kind: 'peak',
    scope: 'shared',
    dimension: null,
    describe:
      'Active games with a channel or thread, sampled hourly. Daily value is the peak sample.',
  },
  [METRICS.CHANNELS_CREATED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Game channels created.',
  },
  [METRICS.CHANNELS_CREATED_BY_GUILD]: {
    kind: 'counter',
    scope: 'fleet',
    resolution: 'daily',
    dimension: 'guild id',
    describe: 'Game channels created per guild, per day.',
  },
  [METRICS.CHANNELS_ARCHIVED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Game channels archived.',
  },
  [METRICS.CHANNELS_DELETED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Game channels deleted, by the bot or by a person.',
  },
  [METRICS.MEMBERS_JOINED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: 'source',
    describe: 'People added to a game, by how it happened.',
  },
  [METRICS.MEMBERS_LEFT]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'People who left a game.',
  },
  [METRICS.PRESENCE_EVENTS]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Presence updates received. Most change nothing.',
  },
  [METRICS.PLAY_SIGHTINGS]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Times someone was seen starting a game. Holds no person or game.',
  },
  [METRICS.PLAYING_PEAK]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: 'instance id',
    describe: 'Most people seen playing at once, per instance.',
  },
  [METRICS.ACTIVITY_WRITES]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Activity rows written: one person, one game, one day.',
  },
  [METRICS.ACTIVITY_FLUSH_PEAK_MS]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: 'instance id',
    describe: 'Slowest write of a batch of activity in the bucket, in milliseconds.',
  },
  [METRICS.MEMBERS_LOOKED_UP]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: "Members asked for over the gateway, because their roles or bot flag weren't known.",
  },
  [METRICS.CATALOGUE_SIZE]: {
    kind: 'gauge',
    scope: 'shared',
    dimension: null,
    describe: 'Games and apps in the catalogue.',
  },
  [METRICS.DIRECTORY_EDITS]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Directory messages edited.',
  },
  [METRICS.OPERATIONS_ENDED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: 'kind and outcome',
    describe: 'Longer pieces of work that ended, such as making a channel.',
  },
  [METRICS.INVALID_REQUESTS]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: null,
    describe: 'Discord REST responses of 401, 403 or 429.',
  },
  [METRICS.GUILDS_PRESENT]: {
    kind: 'gauge',
    scope: 'fleet',
    dimension: null,
    describe: "Guilds this fleet's bot is present in.",
  },
  [METRICS.COMMANDS_INVOKED]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: 'command name',
    describe: 'Slash commands invoked. The one product metric nothing else can recover.',
  },
  [METRICS.COMMANDS_LOCALE]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: 'discord locale',
    describe: 'Slash commands invoked per Discord client locale, for localization sizing.',
  },
  [METRICS.ERRORS]: {
    kind: 'counter',
    scope: 'fleet',
    dimension: 'error category',
    describe: 'Handled errors by coarse category.',
  },
  [METRICS.QUEUE_DEPTH_PEAK]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: null,
    describe: 'Deepest total dispatcher queue depth in the bucket.',
  },
  [METRICS.CIRCUITS_TRIPPED_PEAK]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: null,
    describe: 'Most guilds with a tripped circuit-breaker in the bucket.',
  },
  /**
   * The per-process peaks are keyed by INSTANCE, not left to the `instance` column.
   * The daily rollup and `readSeries` sum across instances before summarising, which
   * is right for a share of a total and wrong for a number each process has its own of.
   */
  [METRICS.PROCESS_RSS_PEAK]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: 'instance id',
    describe: 'Peak resident set size in bytes, per instance.',
  },
  [METRICS.GATEWAY_PING_PEAK]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: 'instance id',
    describe:
      "Highest gateway heartbeat round trip of the instance's slowest shard, in milliseconds.",
  },
  [METRICS.EVENT_LOOP_DELAY_P99_PEAK]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: 'instance id',
    describe:
      'Worst p99 event-loop delay in milliseconds over any five-minute window, per instance.',
  },
  /**
   * The gateway block holds facts about the Discord APPLICATION, not a process. Written
   * straight through `writePoints` with an empty `instance`, so every instance polling
   * the same answer writes the same row. Not in `DERIVED_METRICS`: the gauge sweep would
   * delete these rows, and it can't produce replacements.
   */
  [METRICS.GATEWAY_RECOMMENDED_SHARDS]: {
    kind: 'gauge',
    scope: 'fleet',
    dimension: null,
    describe: 'Shards Discord recommends for this application.',
  },
  [METRICS.GATEWAY_MAX_CONCURRENCY]: {
    kind: 'gauge',
    scope: 'fleet',
    dimension: null,
    describe: 'Shards that may identify in parallel per 5s window.',
  },
  /**
   * `used`, not `remaining`, and a peak: a gauge's day is its last hourly sample, which
   * lands after the daily reset and would hide a restart loop.
   */
  [METRICS.GATEWAY_SESSION_USED]: {
    kind: 'peak',
    scope: 'fleet',
    dimension: null,
    describe: 'Identify sessions consumed out of the daily allowance. Peak in the bucket.',
  },
  [METRICS.GATEWAY_SESSION_TOTAL]: {
    kind: 'gauge',
    scope: 'fleet',
    dimension: null,
    describe: 'The daily identify allowance, so used has a denominator.',
  },
};

/** Every defined metric name, for tooling that enumerates them. */
export const METRIC_NAMES = Object.keys(DEFINITIONS) as MetricName[];

/**
 * The definition for a metric name, or a throw.
 *
 * Throwing rather than defaulting is deliberate: a default kind would make a
 * typo look like a working metric right up to the point where its daily rollup
 * summarises it with the wrong operator, months later, in a chart.
 */
export function metricDefinition(name: string): MetricDefinition {
  const definition = DEFINITIONS[name as MetricName];
  if (!definition) throw new Error(`unknown metric: ${name}`);
  return definition;
}

/** Where a metric's rows live. */
export function metricResolution(name: string): MetricResolution {
  return metricDefinition(name).resolution ?? 'hourly';
}

/**
 * The fleet-column value a metric's rows carry.
 *
 * Shared metrics ignore the writing fleet entirely, which is what stops the
 * cluster singleton stamping `prod` on a fact it computed while running as another fleet.
 */
export function metricFleet(name: string, writer: Fleet = DEFAULT_FLEET): MetricFleet {
  return metricDefinition(name).scope === 'shared' ? METRIC_SHARED_SCOPE : writer;
}

/**
 * How two writes to the *same* row combine.
 *
 * Every write is an upsert on the full primary key, and the key includes the
 * writing instance precisely so this can be idempotent (golden rule 1 applied to
 * telemetry): each instance owns its own row per bucket and rewrites its own
 * running total, so a retried flush lands on the same number instead of doubling
 * it. Readers sum across instances.
 *
 * `greatest` for counters is the second half of that: an instance restarting
 * mid-bucket loses its in-memory accumulator, and a bare overwrite would replace
 * the pre-restart total with a smaller post-restart one, erasing counts that had
 * already been flushed. `greatest` makes a restart able to stall a counter but
 * never to walk it backwards. The collector also re-reads its own row on boot,
 * so in practice it resumes rather than stalls.
 */
export function writeOperator(kind: MetricKind): 'overwrite' | 'greatest' {
  return kind === 'gauge' ? 'overwrite' : 'greatest';
}

/**
 * The SQL aggregate that collapses a metric's hourly rows into its daily value.
 *
 * The kind decides it, and getting it wrong is how a chart becomes confidently
 * wrong rather than obviously broken: summing a gauge inflates it 24x, and taking
 * the last value of a counter reports one hour as a day. There is deliberately no
 * TypeScript twin of this reduction - one existed briefly, called by nothing but
 * its own test, which is a second implementation free to drift from the SQL that
 * actually runs. `metrics.integration.test.ts` pins each kind against real
 * Postgres instead.
 */
export function rollupAggregate(kind: MetricKind): 'sum' | 'max' | 'last' {
  switch (kind) {
    case 'counter':
      return 'sum';
    case 'peak':
      return 'max';
    case 'gauge':
    case 'cumulative':
      return 'last';
  }
}

/** UTC hour bucket for a moment. */
export function hourBucket(at: Date): Date {
  const bucket = new Date(at.getTime());
  bucket.setUTCMinutes(0, 0, 0);
  return bucket;
}

/** UTC day bucket for a moment. */
export function dayBucket(at: Date): Date {
  const bucket = new Date(at.getTime());
  bucket.setUTCHours(0, 0, 0, 0);
  return bucket;
}

/**
 * How long hourly rows are kept. Daily rows are kept forever, which is what
 * cohort charts need.
 *
 * The per-guild metrics are the ones to watch: `metrics_daily` grows by one row per
 * active guild per day for each, and nothing prunes it.
 *
 * Retention defaults to 90 days. Reassess storage cost before extending it or
 * adding per-guild metrics: retained rows grow with both duration and cardinality.
 */
export const METRICS_HOURLY_RETENTION_DAYS = 90;

/**
 * How stale the newest hourly bucket may be before the collector counts as
 * broken.
 *
 * A collector dying quietly is a dangerous failure mode, because every chart
 * downstream can read zero and look
 * like a real answer. Two buckets of slack absorbs a deploy and a missed tick;
 * past that, the reader must render staleness instead of a shape.
 */
export const METRICS_STALE_AFTER_MS = 2 * 60 * 60 * 1000;

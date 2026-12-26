import v8 from 'node:v8';
import {
  AlertRepository,
  ConfigError,
  createDatabase,
  createLogger,
  DEFAULT_FLEET,
  GuildFleetPresenceRepository,
  GuildRepository,
  JobRunRepository,
  loadConfig,
  METRICS,
  MetricsRepository,
  OpsAuditRepository,
  PgNotifier,
  probeForManifest,
  runMigrations,
  RUNTIME_FLAGS,
  RuntimeFlagsRepository,
  SettingsCache,
  shardCapFor,
  ShardLeaseRepository,
  type Logger,
} from '@game-channels/core';
import { DefaultRestOptions, Events, REST } from 'discord.js';
import { pingFeature } from './features/ping/index.js';
import { buildGatewayClient } from './gateway/client.js';
import { createGatewayHealth } from './gateway/gatewayHealth.js';
import { fetchGatewayLimits } from './gateway/gatewayLimits.js';
import { registerGuildLifecycle } from './gateway/guildLifecycle.js';
import { PresenceReader } from './gateway/presence.js';
import { registerCommands } from './interactions/registerCommands.js';
import { InteractionRouter } from './interactions/router.js';
import { categorizeError } from './ops/describeError.js';
import {
  AdminChannelReporter,
  NullErrorReporter,
  PersistentErrorReporter,
  RecordingErrorReporter,
  type ErrorReporter,
} from './ops/errorReporter.js';
import { HealthServer, type HealthReport, type SubsystemStatus } from './ops/health.js';
import { AlertScheduler } from './runtime/alertScheduler.js';
import { BackgroundGate } from './runtime/backgroundGate.js';
import { BackupScheduler } from './runtime/backupScheduler.js';
import { GuildDispatcher } from './runtime/dispatcher.js';
import { EventLoopDelay } from './runtime/eventLoopDelay.js';
import { connectGateway } from './runtime/gatewayLogin.js';
import { GatewaySupervisor } from './runtime/gatewaySupervisor.js';
import { DEFAULT_TASK_TIMEOUT_MS } from './runtime/guildQueue.js';
import { PgIdentifyThrottler } from './runtime/identifyThrottler.js';
import { runIdle } from './runtime/idle.js';
import { InvalidRequestCounter } from './runtime/invalidRequests.js';
import { MetricsCollector, type GatewayLimits } from './runtime/metricsCollector.js';
import { ShardLeaseManager } from './runtime/shardLeaseManager.js';
import { installShutdown, type ShutdownHandler } from './runtime/shutdown.js';
import { buildWatchChecks } from './runtime/watchChecks.js';
import { COMMIT, VERSION } from './version.js';

/**
 * The bot's entry point. One binary serves both the hosted bot and a self-hosted one, and
 * only the configuration differs. A single instance claims every shard.
 *
 * Several parts point at each other, so a few are held in objects that are filled in once
 * the other side exists. Anything that needs one earlier does without it.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const fleet = config.fleet ?? DEFAULT_FLEET;
  const logger = createLogger({
    level: config.logLevel,
    pretty: config.nodeEnv === 'development',
    base: { instanceId: config.instanceId, version: VERSION, commit: COMMIT },
  });
  logger.info({ selfHosted: config.selfHosted, totalShards: config.totalShards }, 'starting bot');
  installProcessGuards(logger);

  const {
    db,
    pool,
    close: closeDb,
  } = createDatabase({
    connectionString: config.databaseUrl,
    applicationName: `game-channels-bot-${fleet}`,
    onPoolError: (err) => logger.warn({ err }, 'idle database client errored, pool discarded it'),
  });

  let dbStatus: SubsystemStatus = 'unknown';
  await migrateWithRetry(() => runMigrations(db), logger);
  dbStatus = 'up';

  // ---- Repositories and late-bound parts --------------------------------------------------

  const flags = new RuntimeFlagsRepository(db, fleet);
  const opsAudit = new OpsAuditRepository(db, fleet);
  const guildsRepo = new GuildRepository(db);
  const presenceRepo = new GuildFleetPresenceRepository(db, fleet);
  const leaseRepo = new ShardLeaseRepository(db, fleet);

  const late: {
    /** Set once the drain can run. Until then, stopping early means exiting. */
    shutdown?: ShutdownHandler;
    /** Set once a Discord client exists to post with. */
    report?: ErrorReporter;
    metrics?: MetricsCollector;
  } = {};
  const report = (kind: string, message: string, context: Record<string, unknown>): void =>
    late.report?.report(kind, message, context);
  const requestExit = (reason: string): void =>
    late.shutdown ? late.shutdown(reason, 1) : process.exit(1);

  // ---- Shards -----------------------------------------------------------------------------

  const leaseManager = new ShardLeaseManager({
    repo: leaseRepo,
    logger,
    instanceId: config.instanceId,
    totalShards: config.totalShards,
    maxShards: shardCapFor(config.totalShards, config.expectedInstances),
    // Exits non-zero, so that the orchestrator restarts this instance into a clean claim.
    onLeaseLost: (lost) => {
      logger.error({ lost }, 'shard lease lost, draining for a clean claim on restart');
      requestExit('lease-loss');
    },
    report,
  });
  const claimed = await leaseManager.claimWithRetry();
  if (claimed.length === 0) {
    // discord.js can't run with no shards, so a spare instance waits without a client.
    await runIdle({ config, logger, leaseManager, pool, closeDb });
    return;
  }
  // Straight after the claim: a lease lasts 30 seconds, and logging in can take longer.
  leaseManager.startHeartbeat();

  // ---- Discord ----------------------------------------------------------------------------

  const backgroundGate = new BackgroundGate({
    logger,
    report,
    onInvalid: () => late.metrics?.increment(METRICS.INVALID_REQUESTS),
  });
  const makeRequest = backgroundGate.wrap(DefaultRestOptions.makeRequest);
  /** For the one call made before there is a client. */
  const bootRest = new REST({ makeRequest }).setToken(config.discordToken);

  /** Timed, because the supervisor must not trust an old reading during an incident. */
  let gatewayLimits: (GatewayLimits & { observedAt: number }) | undefined;
  const pollGateway = async (rest: REST): Promise<GatewayLimits | undefined> => {
    try {
      const limits = await fetchGatewayLimits(rest);
      gatewayLimits = { ...limits, observedAt: Date.now() };
      return limits;
    } catch (err) {
      logger.warn({ err }, 'could not read the gateway limits');
      return undefined;
    }
  };
  // One identify at a time is always allowed, so that is the fallback.
  const maxConcurrency = (await pollGateway(bootRest))?.maxConcurrency ?? 1;
  const identifyThrottler = new PgIdentifyThrottler({ repo: leaseRepo, maxConcurrency, logger });

  const client = buildGatewayClient({
    totalShards: config.totalShards,
    shardIds: leaseManager.ownedShards,
    buildIdentifyThrottler: () => identifyThrottler,
    makeRequest,
  });
  const gatewayPingMs = (): number => Math.max(-1, ...client.ws.shards.map((s) => s.ping));
  const gatewayStatus = createGatewayHealth({
    readyAt: () => client.readyAt,
    shardStatuses: () => [...client.ws.shards.values()].map((shard) => shard.status),
  });

  const invalidRequests = new InvalidRequestCounter({ logger });
  invalidRequests.attach(client.rest);
  invalidRequests.start();

  // ---- Errors and alerts --------------------------------------------------------------------

  // Hosted, a problem is both stored and posted. Self-hosted, nothing reads the stored rows,
  // so it is only posted.
  const adminChannel = config.adminChannelId
    ? new AdminChannelReporter({
        client,
        channelId: config.adminChannelId,
        logger,
        fleet,
        instanceId: config.instanceId,
      })
    : undefined;
  const channelReporter: ErrorReporter = adminChannel ?? new NullErrorReporter();
  const alerts = config.selfHosted ? undefined : new AlertRepository(db, fleet);
  late.report = !alerts
    ? channelReporter
    : adminChannel
      ? new RecordingErrorReporter({
          alerts,
          channel: adminChannel,
          logger,
          instanceId: config.instanceId,
        })
      : new PersistentErrorReporter({ alerts, logger });

  // ---- Per-server work --------------------------------------------------------------------

  const dispatcher = new GuildDispatcher({
    logger,
    taskTimeoutMs: taskTimeoutReader(flags),
    onTaskFailure: (err) => late.metrics?.increment(METRICS.ERRORS, categorizeError(err)),
    onTaskTimeout: (guildId, task, ranForMs) =>
      report(
        'queue.task_timeout',
        'A guild task ran too long and was abandoned so its queue could continue',
        { guildId, task, ranForSeconds: Math.round(ranForMs / 1_000) },
      ),
  });

  const notifier = new PgNotifier(config.databaseUrl, logger);
  await notifier.connect();
  const settingsCache = new SettingsCache(guildsRepo, notifier);
  await settingsCache.start();

  const presence = new PresenceReader({
    onPresenceEvent: () => late.metrics?.increment(METRICS.PRESENCE_EVENTS),
    onListenerError: (err) => logger.error({ err }, 'a presence listener failed'),
  });
  presence.onChange(({ source, started }) => {
    // A sync repeats what may have been counted before the reconnect.
    if (source === 'update' && started.length > 0) {
      late.metrics?.increment(METRICS.PLAY_SIGHTINGS, '', started.length);
    }
  });

  const router = new InteractionRouter({
    dispatcher,
    logger,
    isAllowed: async (guildId) => (await settingsCache.ensure(guildId)).authStatus !== 'blocked',
    onCommand: (name, locale) => {
      late.metrics?.increment(METRICS.COMMANDS_INVOKED, name);
      late.metrics?.increment(METRICS.COMMANDS_LOCALE, locale);
    },
  });
  router.register(pingFeature({ gatewayPingMs }));

  // All of these before login: the first servers arrive while it is still in progress.
  const disposers = [
    router.attach(client),
    registerGuildLifecycle({
      client,
      guilds: guildsRepo,
      presence: presenceRepo,
      logger,
      holdsEveryShard: () =>
        leaseManager.ownedShards.length >= config.totalShards && leaseManager.leasesProven(),
    }),
    presence.attach(client),
  ];

  client.once(Events.ClientReady, () => {
    logger.info({ shards: leaseManager.ownedShards }, 'gateway ready');
    // Here rather than at boot, because Discord may be down then. Only one instance
    // registers, or an old one restarting mid-deploy could undo a new one.
    if (!leaseManager.ownedShards.includes(0)) return;
    registerCommands({
      rest: client.rest,
      clientId: config.clientId,
      commands: router.definitions,
      testGuildId: config.testGuildId,
      logger,
    }).catch((err: unknown) => {
      logger.error({ err }, 'command registration failed');
      report('commands.register', 'Registering the commands failed', { error: err });
    });
  });
  client.on(Events.Error, (err) => {
    logger.error({ err }, 'gateway error');
    report('gateway.error', 'Gateway error', { error: err });
  });
  client.on(Events.ShardDisconnect, (event, shardId) =>
    logger.warn({ shardId, code: event.code }, 'shard disconnected'),
  );
  client.on(Events.ShardReady, (shardId) => logger.info({ shardId }, 'shard ready'));
  client.on(Events.ShardResume, (shardId, replayed) =>
    logger.info({ shardId, replayed }, 'shard resumed'),
  );

  // ---- Backups, metrics and watching --------------------------------------------------------

  const backupScheduler = config.backup
    ? new BackupScheduler({
        pool,
        fleet,
        flags,
        opsAudit,
        logger: logger.child({ component: 'backup' }),
        config: {
          databaseUrl: config.databaseUrl,
          instanceId: config.instanceId,
          nodeEnv: config.nodeEnv,
          backup: config.backup,
        },
        appVersion: VERSION,
        commit: COMMIT,
        report,
        probe: () => probeForManifest(db),
      })
    : undefined;

  const eventLoopDelay = new EventLoopDelay();
  const metricsCollector = new MetricsCollector({
    metrics: new MetricsRepository(db),
    opsAudit,
    runs: new JobRunRepository(db),
    flags,
    fleet,
    instanceId: config.instanceId,
    logger: logger.child({ component: 'metrics' }),
    sample: () => {
      late.metrics?.observePeak(METRICS.PLAYING_PEAK, presence.stats.playing, config.instanceId);
      return { queueDepth: dispatcher.totalDepth(), trippedCircuits: dispatcher.trippedCount() };
    },
    readGatewayPing: gatewayPingMs,
    eventLoopDelay,
    report,
    pollGateway: () => pollGateway(client.rest),
  });
  // Before anything is counted: it reloads this hour's totals, which can't be merged later.
  await metricsCollector.hydrate();
  late.metrics = metricsCollector;

  const alertScheduler = new AlertScheduler({
    alerts,
    flags,
    logger: logger.child({ component: 'watcher' }),
    notify: (kind, message, context) => channelReporter.report(kind, message, context),
    ...(adminChannel ? { deliver: (content: string) => adminChannel.sendDirect(content) } : {}),
    instanceId: config.instanceId,
    ...(config.adminMention ? { mention: config.adminMention } : {}),
    checks: buildWatchChecks({
      client,
      snapshot: () => dispatcher.snapshot(),
      dbStatus: () => dbStatus,
      gatewayStatus,
      heartbeat: () => leaseManager.heartbeatHealth,
      shardHeadroom: () =>
        gatewayLimits
          ? { running: config.totalShards, recommended: gatewayLimits.recommendedShards }
          : undefined,
      heapUsage: () => {
        const stats = v8.getHeapStatistics();
        return { usedBytes: stats.used_heap_size, limitBytes: stats.heap_size_limit };
      },
      selfHosted: config.selfHosted,
    }),
    watchdogPingUrl: config.watchdogPingUrl,
  });

  const gatewaySupervisor = new GatewaySupervisor({
    gatewayStatus,
    leasesProven: () => leaseManager.leasesProven(),
    sessionBudget: () =>
      gatewayLimits
        ? {
            used: gatewayLimits.sessionUsed,
            total: gatewayLimits.sessionTotal,
            observedAt: gatewayLimits.observedAt,
          }
        : undefined,
    opsAudit,
    flags,
    instanceId: config.instanceId,
    requestRestart: requestExit,
    report,
    logger,
  });

  // ---- Health -----------------------------------------------------------------------------

  const health = new HealthServer({
    port: config.httpPort,
    logger,
    diagnosticsToken: config.diagnosticsToken,
    health: (): HealthReport => {
      const gateway = gatewayStatus();
      const leases = leaseManager.ownedShards.length > 0 && leaseManager.leasesProven();
      return {
        status: dbStatus === 'up' && leases && gateway !== 'down' ? 'up' : 'down',
        subsystems: { gateway, leases: leases ? 'up' : 'down', db: dbStatus },
        version: VERSION,
        commit: COMMIT,
        instanceId: config.instanceId,
      };
    },
    diagnostics: async () => {
      const runtimeFlags = await flags.getAll().catch((): Record<string, unknown> => ({}));
      return {
        instanceId: config.instanceId,
        version: VERSION,
        commit: COMMIT,
        claimedShards: leaseManager.ownedShards,
        totalShards: config.totalShards,
        expectedInstances: config.expectedInstances,
        queueDepth: dispatcher.totalDepth(),
        trippedCircuits: dispatcher.trippedCount(),
        queues: dispatcher.snapshot(),
        recentErrors: [],
        paused: runtimeFlags[RUNTIME_FLAGS.GLOBAL_PAUSE] === true,
        runtimeFlags,
        backup: backupScheduler ? { ...backupScheduler.stats } : { enabled: false },
        metrics: metricsCollector.stats,
        alerts: alertScheduler.stats,
        gatewaySupervisor: gatewaySupervisor.stats,
        presence: { ...presence.stats },
        invalidRequests: { ...invalidRequests.stats },
        backgroundRequests: { ...backgroundGate.stats },
      };
    },
  });
  await health.start();
  // Before login, because a shard that never connects is what it is there for.
  gatewaySupervisor.start();

  const dbPingTimer = setInterval(() => {
    pool.query('SELECT 1').then(
      () => {
        dbStatus = 'up';
      },
      (err: unknown) => {
        dbStatus = 'down';
        logger.warn({ err }, 'db health ping failed');
        report('db.ping', 'Database health ping failed', { error: err });
      },
    );
  }, 15_000);
  dbPingTimer.unref();

  // ---- Connect ----------------------------------------------------------------------------

  const gatewayRetries = new AbortController();
  const gateway = await connectGateway({
    login: () => client.login(config.discordToken),
    hasConnected: () => client.isReady(),
    // A failed login destroys the client, and discord.js never clears the flag that says so.
    beforeAttempt: () => {
      (client.ws as unknown as { destroyed: boolean }).destroyed = false;
    },
    signal: gatewayRetries.signal,
    logger,
    report,
  });
  logger.info({ claimedShards: claimed, gateway }, 'bot started');

  late.shutdown = installShutdown({
    logger,
    config,
    leaseManager,
    dispatcher,
    health,
    client,
    settingsCache,
    notifier,
    dbPingTimer,
    disposers,
    backupScheduler,
    metricsCollector,
    alertScheduler,
    gatewaySupervisor,
    invalidRequests,
    eventLoopDelay,
    stopGatewayLogin: () => gatewayRetries.abort(),
    closeDb,
  });

  // After the drain exists, because it is what stops these cleanly.
  if (backupScheduler) {
    await backupScheduler.hydrate();
    backupScheduler.start();
  }
  metricsCollector.start();
  eventLoopDelay.start();
  alertScheduler.start();
}

/**
 * Retries for two minutes, which rides out a database restart without using up the
 * orchestrator's restarts. A migration that is really broken still fails the deploy.
 */
async function migrateWithRetry(migrate: () => Promise<void>, logger: Logger): Promise<void> {
  const giveUpAt = Date.now() + 2 * 60_000;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await migrate();
      logger.info({ attempt }, 'migrations applied');
      return;
    } catch (err) {
      if (Date.now() >= giveUpAt) throw err;
      const waitMs = Math.min(15_000, 2_000 * attempt);
      logger.warn({ err, attempt, waitMs }, 'migrations failed, retrying');
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

/**
 * The queue's time limit, which `queue.task_timeout_ms` can change without a restart.
 *
 * Called before every task, so it answers from memory and refreshes in the background. A
 * failed read keeps the last value.
 */
function taskTimeoutReader(flags: RuntimeFlagsRepository): () => number {
  let ms = DEFAULT_TASK_TIMEOUT_MS;
  let readAt = 0;
  return () => {
    if (Date.now() - readAt >= 60_000) {
      readAt = Date.now();
      flags.get(RUNTIME_FLAGS.QUEUE_TASK_TIMEOUT_MS).then(
        (raw) => {
          ms = typeof raw === 'number' && raw >= 0 ? raw : DEFAULT_TASK_TIMEOUT_MS;
        },
        () => undefined,
      );
    }
    return ms;
  };
}

/**
 * For what no handler caught. A stray rejection is logged and the bot stays up. After an
 * uncaught exception nothing can be trusted, so the process exits and is restarted.
 */
function installProcessGuards(logger: Logger): void {
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandled promise rejection');
  });
  process.on('uncaughtException', (err) => {
    logger.error({ err }, 'uncaught exception, exiting');
    process.exit(1);
  });
}

main().catch((err: unknown) => {
  // A configuration mistake needs its message, not a stack trace.
  // eslint-disable-next-line no-console
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
});

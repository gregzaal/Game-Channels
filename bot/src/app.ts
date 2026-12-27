import {
  addsEveryone,
  GuildPurgeRepository,
  JobRunRepository,
  ActivityRepository,
  Catalogue,
  CatalogueRepository,
  GuildMatchReader,
  GuildResourceRepository,
  MemberPrefsRepository,
  METRICS,
  parseGuildSettings,
  readSeed,
  RUNTIME_FLAGS,
  SETTINGS_INVALIDATE_CHANNEL,
  SettingsRepository,
  type CatalogueSeed,
  type Database,
  type GuildFleetPresenceRepository,
  type GuildRepository,
  type Logger,
  type MetricName,
  type PgNotifier,
  type RuntimeFlagsRepository,
  type SettingsCache,
} from '@game-channels/core';
import { Events, type Client } from 'discord.js';
import { createDetection } from './features/detection/index.js';
import { createDirectory, directoryStore } from './features/directory/index.js';
import type { Schedule } from './features/games/context.js';
import { createGames, RestDiscordActions } from './features/games/index.js';
import { inviteFeature } from './features/invite/index.js';
import { createManage, MANAGING } from './features/manage/index.js';
import { memberFeatures } from './features/members/index.js';
import { orderFeatures } from './features/order/index.js';
import { pingFeature } from './features/ping/index.js';
import { setupHome } from './features/setup/dashboard.js';
import { greetServer } from './features/setup/hello.js';
import { setupFeatures } from './features/setup/index.js';
import { registerGuildLifecycle } from './gateway/guildLifecycle.js';
import { MemberDirectory } from './gateway/members.js';
import { PresenceReader } from './gateway/presence.js';
import { readCommandIds, registerCommands } from './interactions/registerCommands.js';
import { InteractionRouter } from './interactions/router.js';
import { RuntimeCreationGate } from './runtime/creationGate.js';
import { ServerPurge } from './runtime/serverPurge.js';
import type { GuildDispatcher } from './runtime/dispatcher.js';
import { NotServingError } from './runtime/leaseGuard.js';
import type { ShardHolder } from './runtime/shardLeaseManager.js';

export interface AppDeps {
  client: Client;
  db: Database;
  dispatcher: GuildDispatcher;
  settingsCache: SettingsCache;
  notifier: PgNotifier;
  flags: RuntimeFlagsRepository;
  guilds: GuildRepository;
  fleetPresence: GuildFleetPresenceRepository;
  config: {
    clientId: string;
    testGuildId?: string | undefined;
    selfHosted: boolean;
    instanceId: string;
    docsUrl: string;
    supportUrl: string;
    privacyUrl: string;
  };
  gatewayPingMs: () => number;
  shards: ShardHolder;
  /** `RequestBudget.room`. */
  room?: (guildId: string) => Promise<() => void>;
  count: (metric: MetricName, key?: string, by?: number) => void;
  peak: (metric: MetricName, value: number) => void;
  report: (kind: string, message: string, context: Record<string, unknown>) => void;
  logger: Logger;
  /** For tests. */
  seed?: CatalogueSeed;
  now?: () => Date;
  schedule?: Schedule;
  lookupBatchMs?: number;
}

/**
 * Everything the bot does in servers, connected: detection, games, the directory and the
 * interactions. What keeps the process itself running is in `index.ts`.
 *
 * Call it before login, because the first servers arrive while that is still in progress.
 */
export async function createApp(deps: AppDeps) {
  const { client, db, dispatcher, settingsCache, notifier, flags, config, count, logger } = deps;
  const { shards } = deps;
  const clock = {
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.schedule ? { schedule: deps.schedule } : {}),
  };
  const settingsRepo = new SettingsRepository(db, (guildId) => settingsCache.evict(guildId));

  /** A turn of background work, once there is room for its requests. */
  const dispatch = async <T>(guildId: string, name: string, task: () => Promise<T>): Promise<T> => {
    const done = await deps.room?.(guildId);
    try {
      const turn = await dispatcher.dispatch(guildId, name, async () =>
        // The turn may have waited long enough for the shard to change hands.
        shards.mayChange() ? { value: await task() } : null,
      );
      // Not thrown in the queue, which would report it as a failure of the server.
      if (!turn) throw new NotServingError();
      return turn.value;
    } finally {
      done?.();
    }
  };

  // ---- What Discord says ------------------------------------------------------------------

  const catalogueRepo = new CatalogueRepository(db);
  // Hosted, the owner edits the live list, and a release must not undo that.
  const seeded = await catalogueRepo.applySeed(deps.seed ?? (await readSeed()), {
    overwrite: config.selfHosted,
  });
  if (seeded.applied) logger.info(seeded, 'catalogue updated from this release');
  const catalogue = new Catalogue({ repo: catalogueRepo, notifier, logger });
  await catalogue.start();

  const presence = new PresenceReader({
    onPresenceEvent: () => count(METRICS.PRESENCE_EVENTS),
    onListenerError: (err) => logger.error({ err }, 'a presence listener failed'),
  });
  presence.onChange(({ source, started }) => {
    // A sync repeats what may have been counted before the reconnect.
    if (source === 'update' && started.length > 0) {
      count(METRICS.PLAY_SIGHTINGS, '', started.length);
    }
  });

  const members = new MemberDirectory({
    send: (guildId, payload) => {
      const guild = client.guilds.cache.get(guildId);
      if (!guild) throw new Error('The server is not connected');
      guild.shard.send(payload);
    },
    loadTrackedRoles: (guildId) => settingsRepo.trackedRoles(guildId),
    serves: (guildId) => shards.servesGuild(guildId),
    onLookup: (people) => count(METRICS.MEMBERS_LOOKED_UP, '', people),
    ...(deps.lookupBatchMs === undefined ? {} : { batchMs: deps.lookupBatchMs }),
  });
  await members.start();
  const refreshTrackedRoles = (guildId?: string): void =>
    void members.refresh(guildId).catch((err: unknown) => {
      logger.error({ err, guildId }, 'could not read which roles are tracked');
    });
  await notifier.listen(SETTINGS_INVALIDATE_CHANNEL, refreshTrackedRoles);
  notifier.onReconnect(() => refreshTrackedRoles());

  const { detector, matches } = createDetection({
    db,
    catalogue,
    settings: settingsCache,
    presence,
    members,
    roleIds: (guildId) => {
      const roles = client.guilds.cache.get(guildId)?.roles.cache;
      return roles?.size ? new Set(roles.keys()) : null;
    },
    logger: logger.child({ component: 'detection' }),
    mayChange: () => shards.mayChange(),
    onWritten: (rows, ms) => {
      count(METRICS.ACTIVITY_WRITES, '', rows);
      deps.peak(METRICS.ACTIVITY_FLUSH_PEAK_MS, ms);
    },
    ...(deps.now ? { now: deps.now } : {}),
  });

  // ---- Games and the directory --------------------------------------------------------------

  const discord = new RestDiscordActions(client);
  const prefs = new MemberPrefsRepository(db);
  const games = createGames({
    db,
    guildIds: () => client.guilds.cache.keys(),
    activity: new ActivityRepository(db),
    settings: settingsCache,
    changeSettings: settingsRepo,
    prefs: {
      optedOut: (guildIds) => prefs.optedOut(guildIds),
      isAutoAdd: (guildId, userId) => prefs.isAutoAdd(guildId, userId),
      // The detector's, which forgets what it has in memory first.
      setAutoAdd: (guildId, userId, on) => detector.setAutoAdd(guildId, userId, on),
    },
    flags,
    discord,
    lookup: (guildId, userIds) => members.lookup(guildId, userIds),
    gate: new RuntimeCreationGate({ flags, logger, leasesProven: () => shards.leasesProven() }),
    dispatcher: { dispatch },
    mayChange: () => shards.mayChange(),
    report: deps.report,
    onMatchesChanged: (guildId) => matches.invalidate(guildId),
    logger: logger.child({ component: 'games' }),
    onOperation: (kind, ok) => {
      count(METRICS.OPERATIONS_ENDED, `${kind}:${ok ? 'ok' : 'failed'}`);
      if (kind === 'create' && ok) count(METRICS.CHANNELS_CREATED);
    },
    ...clock,
  });
  detector.onSighting((sighting) => games.onSighting(sighting));
  members.onLeft((guildId, userId) => games.onMemberLeft(guildId, userId));

  const plain = flagReader(flags, RUNTIME_FLAGS.BASIC_COMPONENTS);
  const store = directoryStore(new GuildResourceRepository(db));
  const directory = createDirectory({
    service: games,
    store,
    discord,
    onChannelMissing: (guildId) => games.directoryMissing(guildId),
    addsEveryone: async (guildId) =>
      addsEveryone(parseGuildSettings((await settingsCache.ensure(guildId)).settings)),
    dispatch,
    privacyUrl: config.privacyUrl,
    plain,
    logger: logger.child({ component: 'directory' }),
    onEdited: () => count(METRICS.DIRECTORY_EDITS),
    ...(deps.now ? { now: () => deps.now!().getTime() } : {}),
    ...(deps.now && deps.schedule ? { clock: directoryClock(deps.now, deps.schedule) } : {}),
  });
  games.onDaily((guildId) => directory.scheduler.touch(guildId, { verify: true }));

  // ---- Interactions -------------------------------------------------------------------------

  let commandIds = new Map<string, string>();
  const matchReader = new GuildMatchReader(db);
  const dashboard = {
    settings: settingsCache,
    games,
    ignored: async (guildId: string) =>
      [...((await matchReader.load([guildId])).get(guildId) ?? [])].flatMap(
        ([gameId, { disposition }]) =>
          disposition === 'ignore' || disposition === 'never_suggest'
            ? (catalogue.get(gameId)?.name ?? [])
            : [],
      ),
    links: { docsUrl: config.docsUrl, supportUrl: config.supportUrl },
    managing: MANAGING,
    plain,
  };
  const manage = createManage({
    service: games,
    settings: {
      get: async (guildId) => parseGuildSettings((await settingsCache.ensure(guildId)).settings),
      change: (guildId, patch) => settingsRepo.change(guildId, patch),
    },
    dashboard: (guildId) => setupHome(dashboard, guildId, 'space'),
    plain,
    source: {
      commandId: (name) => commandIds.get(name),
      fetch: (guildId) => discord.commandPermissions(guildId),
    },
    managing: MANAGING,
  });
  const { setup, welcome } = setupFeatures({
    ...dashboard,
    changes: settingsRepo,
    catalogue,
    presence,
    detector,
    permissions: manage.permissions,
  });
  const memberParts = memberFeatures({
    service: games,
    permissions: manage.permissions,
    directoryChannelId: async (guildId) => {
      const { channelId, unwanted } = await store.get(guildId);
      return unwanted ? undefined : channelId;
    },
    privacyUrl: config.privacyUrl,
    ...(deps.now ? { now: () => deps.now!().getTime() } : {}),
  });

  const router = new InteractionRouter({
    dispatcher,
    logger,
    isServing: () => shards.mayChange(),
    isAllowed: async (guildId) => (await settingsCache.ensure(guildId)).authStatus !== 'blocked',
    onCommand: (name, locale) => {
      count(METRICS.COMMANDS_INVOKED, name);
      count(METRICS.COMMANDS_LOCALE, locale);
    },
  });
  for (const feature of [
    pingFeature({ gatewayPingMs: deps.gatewayPingMs }),
    inviteFeature({ clientId: config.clientId }),
    {
      ...setup,
      buttons: { ...setup.buttons, ...manage.setup.buttons },
      selects: { ...setup.selects, ...manage.setup.selects },
      modals: { ...setup.modals, ...manage.setup.modals },
    },
    welcome,
    ...manage.features,
    ...orderFeatures({
      service: games,
      permissions: manage.permissions,
      home: (guildId) => setupHome(dashboard, guildId),
    }),
    ...directory.features,
    ...memberParts.features,
  ]) {
    router.register(feature);
  }

  // ---- Connecting it --------------------------------------------------------------------------

  const onGuildReady = (guildId: string): void => {
    games.onGuildReady(guildId);
    directory.scheduler.touch(guildId, { verify: true });
    dispatcher
      .dispatch(guildId, 'greet', () =>
        greetServer(
          {
            client,
            guilds: deps.guilds,
            settings: settingsCache,
            changes: settingsRepo,
            sendMessage: (...args) => discord.sendMessage(...args),
            docsUrl: config.docsUrl,
            logger,
            ...(deps.now ? { now: deps.now } : {}),
          },
          guildId,
        ),
      )
      .catch((err: unknown) => logger.warn({ err, guildId }, 'could not greet a server'));
  };

  let idsTimer: ReturnType<typeof setTimeout> | undefined;
  /** The process that registers them may not be that far yet, so this asks until all are there. */
  const readIds = (target: Parameters<typeof readCommandIds>[0]): void => {
    const ask = async (): Promise<boolean> => {
      commandIds = await readCommandIds(target);
      return router.definitions.every((d) => commandIds.has(d.name));
    };
    ask()
      .catch((err: unknown) => logger.warn({ err }, 'could not read the command list'))
      .then((complete) => {
        if (complete === true || stopped) return;
        idsTimer = setTimeout(() => readIds(target), 60_000);
        idsTimer.unref();
      });
  };
  let stopped = false;
  const onReady = (): void => {
    const target = {
      rest: client.rest,
      clientId: config.clientId,
      testGuildId: config.testGuildId,
    };
    // Here rather than at boot, because Discord may be down then.
    // One process registers them, or an old one restarting mid-deploy could undo it.
    if (!shards.ownedShards.includes(0)) return readIds(target);
    const ids = registerCommands({ ...target, commands: router.definitions, logger });
    ids.then(
      (found) => (commandIds = found),
      (err: unknown) => {
        logger.error({ err }, 'command registration failed');
        deps.report('commands.register', 'Registering the commands failed', { error: err });
      },
    );
  };
  const onChannelDelete = (channel: { id: string; guildId?: string | null }): void => {
    const { guildId } = channel;
    if (!guildId) return;
    directory
      .onChannelDelete(guildId, channel.id)
      .catch((err: unknown) => logger.warn({ err, guildId }, 'could not check the directory'));
  };
  const onGuildDelete = (guild: { id: string }): void => directory.scheduler.forget(guild.id);
  const onPermissions = ({ guildId }: { guildId: string }): void =>
    manage.permissions.invalidate(guildId);
  client.once(Events.ClientReady, onReady);
  client.on(Events.ChannelDelete, onChannelDelete);
  client.on(Events.GuildDelete, onGuildDelete);
  client.on(Events.ApplicationCommandPermissionsUpdate, onPermissions);

  const heldShards = () =>
    shards.leasesProven() ? { owned: shards.ownedShards, total: shards.totalShards } : null;
  let syncedAt: number | null = null;
  const serverPurge = new ServerPurge({
    runs: new JobRunRepository(db),
    servers: new GuildPurgeRepository(db),
    flags,
    heldShards,
    syncedAt: () => syncedAt,
    isListed: (guildId) => client.guilds.cache.has(guildId),
    report: deps.report,
    instanceId: config.instanceId,
    logger: logger.child({ component: 'purge' }),
  });
  serverPurge.start();

  /** Nothing new comes in after the first of these, and the last ones end what is under way. */
  const disposers: (() => void | Promise<void>)[] = [
    router.attach(client),
    registerGuildLifecycle({
      client,
      guilds: deps.guilds,
      presence: deps.fleetPresence,
      logger,
      heldShards,
      onGuildReady,
      onSynced: () => (syncedAt = Date.now()),
    }),
    // The members before the presences, which need to know who is a bot.
    members.attach(client),
    presence.attach(client),
    () => {
      stopped = true;
      clearTimeout(idsTimer);
      client.off(Events.ClientReady, onReady);
      client.off(Events.ChannelDelete, onChannelDelete);
      client.off(Events.GuildDelete, onGuildDelete);
      client.off(Events.ApplicationCommandPermissionsUpdate, onPermissions);
    },
    // Before the games stop, because its last write can still announce someone.
    () => detector.stop(),
    () => directory.stop(),
    () => memberParts.stop(),
    games.attach(client),
    () => catalogue.stop(),
    () => serverPurge.stop(),
  ];
  detector.start();

  return {
    disposers,
    catalogueRepo,
    presence,
    detector,
    games,
    diagnostics: () => ({
      presence: { ...presence.stats },
      detection: detector.stats,
      games: games.stats,
      catalogueSize: catalogue.size,
    }),
  };
}

export type App = Awaited<ReturnType<typeof createApp>>;

/** Reads an on or off flag, at most once a minute. A failed read keeps the last answer. */
function flagReader(flags: RuntimeFlagsRepository, key: string): () => Promise<boolean> {
  let on = false;
  let readAt = 0;
  return async () => {
    if (Date.now() - readAt >= 60_000) {
      readAt = Date.now();
      on = await flags.get(key).then(
        (raw) => raw === true,
        () => on,
      );
    }
    return on;
  };
}

const directoryClock = (now: () => Date, schedule: Schedule) => ({
  now: () => now().getTime(),
  setTimeout: (fn: () => void, ms: number): unknown => schedule(ms, fn),
  clearTimeout: (cancel: unknown): void => (cancel as (() => void) | undefined)?.(),
});

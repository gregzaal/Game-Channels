import {
  ActivityType,
  Client,
  GatewayIntentBits,
  Options,
  type ClientOptions,
  type RESTOptions,
} from 'discord.js';

/** Shown under the bot's name. A custom status renders `state`, and `name` is required. */
const STATUS_TEXT = 'Channels for the games you play · /setup';

export interface GatewayOptions {
  /** Total shard count; shard ids are derived per Discord's formula. */
  totalShards: number;
  /** Specific shard ids this instance owns (from the lease manager). */
  shardIds: number[];
  /**
   * Cluster-wide identify throttler factory (see {@link PgIdentifyThrottler}).
   * Wired into `@discordjs/ws` so identifies are serialized across instances and
   * respect Discord's `max_concurrency`. Omitted → discord.js's per-process default.
   */
  buildIdentifyThrottler?: NonNullable<ClientOptions['ws']>['buildIdentifyThrottler'];
  /** How REST requests are sent, so `BackgroundGate` sees every one of them. */
  makeRequest?: RESTOptions['makeRequest'];
}

/**
 * Builds a discord.js client that holds servers, channels and roles, and nobody else.
 *
 * Presence is read from raw gateway events (`presence.ts`), which keeps only who is playing
 * what. With no user cache and no `Partials.User`, discord.js drops each presence update as
 * soon as it arrives. The bot's own member stays cached, because permission checks need it.
 */
export function buildGatewayClient(options: GatewayOptions): Client {
  const clientOptions: ClientOptions = {
    shards: options.shardIds,
    shardCount: options.totalShards,
    presence: {
      status: 'online',
      activities: [{ type: ActivityType.Custom, name: STATUS_TEXT, state: STATUS_TEXT }],
    },
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildPresences,
    ],
    // A message pings only the people its sender names.
    allowedMentions: { parse: [] },
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 0,
      ReactionManager: 0,
      PresenceManager: 0,
      ThreadManager: 0,
      ThreadMemberManager: 0,
      VoiceStateManager: 0,
      GuildMemberManager: { maxSize: 0, keepOverLimit: (m) => m.id === m.client.user?.id },
      UserManager: { maxSize: 0, keepOverLimit: (u) => u.id === u.client.user?.id },
    }),
    sweepers: Options.DefaultSweeperSettings,
    // Every 401, 403 and 429 becomes an `invalidRequestWarning` event, which
    // `runtime/invalidRequests.ts` counts. The default (0) emits nothing at all.
    rest: {
      invalidRequestWarningInterval: 1,
      ...(options.makeRequest ? { makeRequest: options.makeRequest } : {}),
    },
    ...(options.buildIdentifyThrottler
      ? { ws: { buildIdentifyThrottler: options.buildIdentifyThrottler } }
      : {}),
  };
  return new Client(clientOptions);
}

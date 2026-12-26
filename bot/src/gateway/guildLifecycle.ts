import type { GuildFleetPresenceRepository, GuildRepository, Logger } from '@game-channels/core';
import { Events, type Client, type Guild } from 'discord.js';

const SYNC_INTERVAL_MS = 60 * 60_000;

/** Why a server needs a look: the bot started, the server came back, or the bot was invited. */
export type GuildReadyReason = 'start' | 'available' | 'joined';

export interface GuildLifecycleDeps {
  client: Client;
  guilds: GuildRepository;
  presence: GuildFleetPresenceRepository;
  logger: Logger;
  /**
   * The shards this instance can prove it holds. A server on one of them that it can't see is
   * gone, and nothing follows for any other. Null when it can't prove anything.
   */
  heldShards: () => { owned: readonly number[]; total: number } | null;
  /**
   * Called once a server's channels and roles are cached and its details have been written
   * to the database. This is where reconciling belongs. Must not throw.
   */
  onGuildReady?: (guildId: string, reason: GuildReadyReason) => void;
  /** Called after the whole server list was compared with the database. */
  onSynced?: () => void;
}

/**
 * Keeps the database's record of which servers the bot is in, and says when one is ready
 * to work on.
 *
 * discord.js emits `guildCreate` only for a server it has never seen. One that returns after
 * a reconnect or an outage gets `guildAvailable`, so both are needed. Both are ignored until
 * the client is ready, because the ready handler covers everything that arrived before it.
 */
export function registerGuildLifecycle(deps: GuildLifecycleDeps): () => void {
  const { client, guilds, presence, logger } = deps;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;

  const attempt = async (
    what: string,
    guildId: string,
    fn: () => Promise<unknown>,
  ): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      logger.warn({ err, guildId }, `failed to ${what}`);
    }
  };

  /** Copies what the operator console shows. Skips an outage, which has blank values. */
  const record = async (guild: Guild): Promise<void> => {
    if (!guild.available) return;
    await attempt('record the server', guild.id, () =>
      guilds.recordIdentity(guild.id, {
        name: guild.name,
        iconHash: guild.icon,
        ownerId: guild.ownerId,
        preferredLocale: guild.preferredLocale || null,
      }),
    );
    await attempt('record the member count', guild.id, () =>
      guilds.recordMemberCount(guild.id, guild.memberCount),
    );
  };

  const arrived = async (guild: Guild, reason: GuildReadyReason): Promise<void> => {
    if (!guild.available) return;
    // First, because the 30-day purge locks this row before it deletes anything.
    await attempt('record fleet presence', guild.id, () => presence.markPresent(guild.id));
    await record(guild);
    await attempt('clear the removal marker', guild.id, () =>
      guilds.setBotPresence(guild.id, null),
    );
    if (!stopped) deps.onGuildReady?.(guild.id, reason);
  };

  const onCreate = (guild: Guild): void => {
    if (!client.isReady()) return;
    logger.info({ guildId: guild.id }, 'added to a server');
    void arrived(guild, 'joined');
  };
  const onAvailable = (guild: Guild): void => {
    if (client.isReady()) void arrived(guild, 'available');
  };
  const onUpdate = (_before: Guild, after: Guild): void => void record(after);

  /** Deletes nothing. The 30-day purge reads the date written here. */
  const onDelete = (guild: Guild): void => {
    const removedAt = new Date();
    logger.info({ guildId: guild.id }, 'removed from a server');
    void attempt('record the removal', guild.id, () => guilds.setBotPresence(guild.id, removedAt));
    void attempt('record the fleet removal', guild.id, () =>
      presence.markRemoved(guild.id, removedAt),
    );
  };

  /**
   * The events above can be missed: a removal while the process was down is never sent
   * again. So the whole list is compared at the start and every hour.
   */
  const sync = async (): Promise<void> => {
    const ids = [...client.guilds.cache.keys()];
    const shards = deps.heldShards();
    const result = shards
      ? await presence.reconcilePresence(ids, shards)
      : await presence.markManyPresent(ids);
    const cleared = await guilds.clearBotRemovedFor(ids);
    if (result.added > 0 || result.removed > 0 || cleared > 0) {
      logger.info({ ...result, cleared }, 'server list reconciled');
    }
    if (shards) deps.onSynced?.();
  };
  const trySync = (): Promise<void> =>
    sync().catch((err: unknown) => logger.error({ err }, 'server list reconcile failed'));

  const onReady = (): void => {
    timer = setInterval(() => void trySync(), SYNC_INTERVAL_MS);
    timer.unref();
    void (async () => {
      await trySync();
      // One at a time: nobody is waiting, and the pool is busy at this moment.
      for (const guild of [...client.guilds.cache.values()]) {
        if (stopped) return;
        if (!guild.available) continue;
        await record(guild);
        deps.onGuildReady?.(guild.id, 'start');
      }
    })();
  };

  client.once(Events.ClientReady, onReady);
  client.on(Events.GuildCreate, onCreate);
  client.on(Events.GuildAvailable, onAvailable);
  client.on(Events.GuildUpdate, onUpdate);
  client.on(Events.GuildDelete, onDelete);
  return () => {
    stopped = true;
    if (timer) clearInterval(timer);
    client.off(Events.ClientReady, onReady);
    client.off(Events.GuildCreate, onCreate);
    client.off(Events.GuildAvailable, onAvailable);
    client.off(Events.GuildUpdate, onUpdate);
    client.off(Events.GuildDelete, onDelete);
  };
}

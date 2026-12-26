/**
 * The directory in #pick-your-games, the game picker and "My games".
 *
 * To wire it up: register `features` with the router, call `scheduler.touch(id, { verify:
 * true })` for each server when it becomes available and on the daily pass, call
 * `onChannelDelete` for deleted channels, and `stop` before the queues drain.
 */
import type { Logger } from '@game-channels/core';
import type { GamesService } from '../games/service.js';
import { directoryFeatures, type HandlerService } from './handlers.js';
import { DirectoryPublisher, type PublisherDeps } from './publisher.js';
import { DirectoryScheduler, type Clock } from './scheduler.js';

export type { PublisherDeps, PublishOptions, PublishResult } from './publisher.js';
export { DirectoryScheduler, type Clock } from './scheduler.js';
export { directoryStore } from './store.js';
export type * from './types.js';

export interface DirectoryDeps extends Omit<PublisherDeps, 'loadDirectory'> {
  service: HandlerService & Pick<GamesService, 'status' | 'onChanged'>;
  /** `GuildDispatcher.dispatch`. */
  dispatch(guildId: string, name: string, task: () => Promise<void>): Promise<void>;
  privacyUrl: string;
  logger: Logger;
  clock?: Clock;
  /** The message was posted or edited. For metrics. */
  onEdited?: () => void;
}

export function createDirectory(deps: DirectoryDeps) {
  const { service, store } = deps;
  const publisher = new DirectoryPublisher({
    ...deps,
    loadDirectory: async (guildId) => {
      const { state } = await service.status(guildId);
      // A paused server keeps its directory up to date, but doesn't get a new one.
      if (state === 'new') return null;
      const { channelId, unwanted } = await store.get(guildId);
      if (unwanted || (state === 'paused' && !channelId)) return null;
      return service.games(guildId);
    },
  });
  const scheduler = new DirectoryScheduler({
    publish: async (guildId, options) => {
      const result = await publisher.publish(guildId, options);
      if (result === 'sent' || result === 'edited') deps.onEdited?.();
      return result;
    },
    dispatch: (guildId, name, task) => deps.dispatch(guildId, name, task),
    logger: deps.logger,
    ...(deps.clock ? { clock: deps.clock } : {}),
  });
  const unsubscribe = service.onChanged((guildId) => scheduler.touch(guildId));

  return {
    features: directoryFeatures(deps),
    scheduler,
    async onChannelDelete(guildId: string, channelId: string): Promise<void> {
      if ((await store.get(guildId)).channelId !== channelId) return;
      scheduler.touch(guildId, { verify: true });
    },
    stop(): void {
      unsubscribe();
      scheduler.stop();
    },
  };
}

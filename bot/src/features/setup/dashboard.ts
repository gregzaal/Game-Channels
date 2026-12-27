import { parseGuildSettings, type GuildSettingsReader } from '@game-channels/core';
import { UserFacingError } from '../../interactions/router.js';
import type { MessageView } from '../../ui/components.js';
import { dashboardView, setupStartView, type Links } from '../../ui/views/setup.js';
import { ServerUnavailableError } from '../games/placement.js';
import type { GamesService } from '../games/service.js';
import type { OrderService } from '../order/index.js';

export interface DashboardDeps {
  settings: GuildSettingsReader;
  games: Pick<GamesService, 'status' | 'games' | 'space'> &
    Pick<OrderService, 'orderInfo' | 'categoryForNewGames'> & {
      /** Whether an admin chose to do without the channel people pick their games in. */
      isDirectoryOff(guildId: string): Promise<boolean>;
    };
  /** Names of what the server decided never gets a channel. */
  ignored: (guildId: string) => Promise<string[]>;
  links: Links;
  /** See `manage/ready.ts`. */
  managing: boolean;
  /** True to leave out components older Discord apps can't show. */
  plain?: () => Promise<boolean>;
}

/** What `/setup` shows now: the first steps, or the dashboard once it was switched on. */
export async function setupHome(
  deps: DashboardDeps,
  guildId: string,
  open?: 'space',
): Promise<MessageView> {
  const { games, links, managing } = deps;
  const settings = parseGuildSettings((await deps.settings.ensure(guildId)).settings);
  const options = { plain: (await deps.plain?.()) ?? false };
  const { state, missingPermissions, creating, unpostedRequests } = await games.status(guildId);
  const newGames = await games.categoryForNewGames(guildId);
  if (state === 'new') {
    return setupStartView({ settings, links, missingPermissions, newGames }, options);
  }

  const [active, order, ignored, directoryOff, space] = await Promise.all([
    games.games(guildId),
    games.orderInfo(guildId),
    deps.ignored(guildId),
    games.isDirectoryOff(guildId),
    games.space(guildId).catch((err: unknown) => {
      if (!(err instanceof ServerUnavailableError)) throw err;
      throw new UserFacingError(
        'Discord has not sent the details of this server yet. Try again in a minute.',
      );
    }),
  ]);
  return dashboardView(
    {
      settings,
      links,
      paused: state === 'paused',
      games: active.flatMap(({ channelId, ...game }) =>
        channelId === null ? [] : [{ ...game, channelId }],
      ),
      space,
      order: { started: order.started, kept: order.kept, newGames },
      ignored,
      missingPermissions,
      creating,
      unpostedRequests,
      directoryOff,
      managing,
      ...(open ? { open } : {}),
    },
    options,
  );
}

import { isWelcomed, type GuildGameRow } from '@game-channels/core';
import { welcomeView } from '../../ui/views/members.js';
import type { GamesContext } from './context.js';

const BATCH_MS = 2 * 60_000;

/**
 * Welcome messages for people the bot added by itself. Everyone who arrives in a channel
 * within two minutes shares one message.
 *
 * Kept in memory only: a restart loses at most two minutes of welcomes, and never sends one
 * twice.
 */
export class Welcome {
  private readonly waiting = new Map<number, Set<string>>();

  constructor(private readonly ctx: GamesContext) {}

  /** People who were just added to a game for the first time, by playing it. */
  add(game: Pick<GuildGameRow, 'id' | 'guildId' | 'state'>, userIds: readonly string[]): void {
    if (userIds.length === 0) return;
    const waiting = this.waiting.get(game.id);
    if (waiting) {
      for (const id of userIds) waiting.add(id);
      return;
    }
    this.waiting.set(game.id, new Set(userIds));
    this.ctx.later(BATCH_MS, () => {
      const people = [...(this.waiting.get(game.id) ?? [])];
      this.waiting.delete(game.id);
      void this.ctx.track(this.send(game.guildId, game.id, people)).catch((err: unknown) => {
        this.ctx.deps.logger.warn({ err, guildId: game.guildId }, 'could not send a welcome');
      });
    });
  }

  /** Everything is read again here, so turning the message off also stops what is waiting. */
  private async send(guildId: string, gameId: number, userIds: string[]): Promise<void> {
    const { games, memberships, discord } = this.ctx.deps;
    const { welcome, enabled } = await this.ctx.settings(guildId);
    if (!welcome.enabled || !enabled || (await this.ctx.policy()).paused) return;
    // Outside the queue, because Discord may take seconds to answer.
    const roles = welcome.roleIds.length > 0 ? await this.ctx.lookup(guildId, userIds) : null;
    await this.ctx.run(guildId, 'welcome', async () => {
      const game = await games.get(guildId, gameId);
      // Its channel is still waiting its turn.
      if (game?.state === 'creating') this.add(game, userIds);
      if (game?.state !== 'active' || !game.channelId) return;
      const inIt = new Set(
        (await memberships.ofGame(gameId)).filter((m) => m.state === 'joined').map((m) => m.userId),
      );
      const people = userIds.filter(
        (id) => inIt.has(id) && isWelcomed(welcome, roles?.get(id)?.roles ?? []),
      );
      if (people.length === 0) return;
      const { text, ping } = welcome;
      const view = welcomeView({ game, userIds: people, text, ping });
      await discord.sendMessage(guildId, game.channelId, view);
    });
  }
}

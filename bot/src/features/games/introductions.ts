import { createHash } from 'node:crypto';
import { defaultIntroText, type GuildGameRow, type GuildSettings } from '@game-channels/core';
import type { MessageView, RenderOptions } from '../../ui/components.js';
import { introView } from '../../ui/views/members.js';
import { placeOf } from './access.js';
import type { GamesContext } from './context.js';

const RETRY_MS = 10 * 60_000;
/** People come and go often, and one edit can show all of it. */
const GATHER_MS = 60_000;
/** After this many failures the rest waits as well, because Discord is probably away. */
const MAX_FAILED = 3;

export interface Introduction {
  view: MessageView;
  /** Changes with anything that people can see of it. */
  hash: string;
}

export function introductionOf(
  game: Pick<GuildGameRow, 'id' | 'name' | 'accessMode'>,
  settings: Pick<GuildSettings, 'introText' | 'autoJoin' | 'trackRoleIds'>,
  players: number,
  options: RenderOptions,
): Introduction {
  const view = introView(
    {
      game: { id: game.id, name: game.name, thread: game.accessMode === 'thread' },
      players,
      text: settings.introText ?? defaultIntroText(settings),
    },
    options,
  );
  const shown = JSON.stringify(view.components.map((c) => c.toJSON()));
  return { view, hash: createHash('sha256').update(shown).digest('hex').slice(0, 16) };
}

/**
 * Keeps the message at the top of every channel the same as what the server's settings say
 * now. Each game remembers which message it is and what it last said, so nothing is edited
 * twice, and a run that was interrupted goes on with the next pass.
 *
 * A message that someone deleted is not posted again.
 */
export class Introductions {
  /** Servers being updated, and whether to start over when done. */
  private readonly running = new Map<string, boolean>();
  private readonly retrying = new Set<string>();
  private readonly gathering = new Set<string>();
  /** The servers whose turn comes in the background, one after another. */
  private line: Promise<void> = Promise.resolve();

  constructor(private readonly ctx: GamesContext) {}

  /** For the regular pass. A new version of the bot may change the message in every server. */
  async catchUp(guildId: string): Promise<void> {
    if ((await this.outdated(guildId)).length === 0) return;
    this.line = this.ctx.track(this.line.then(() => this.update(guildId)));
  }

  /** Something changed that a message may show, such as the number of players. */
  soon(guildId: string): void {
    if (this.gathering.has(guildId)) return;
    this.gathering.add(guildId);
    this.ctx.later(GATHER_MS, () => {
      this.gathering.delete(guildId);
      void this.ctx.track(this.update(guildId));
    });
  }

  /**
   * Updates every message that is out of date, each in a turn of its own so that members
   * don't wait. Never throws. Don't wait for it inside the server's queue.
   */
  async update(guildId: string): Promise<void> {
    if (this.running.has(guildId)) {
      // The settings may have changed after some of them were done.
      this.running.set(guildId, true);
      return;
    }
    this.running.set(guildId, false);
    const { ctx } = this;
    const all = (await ctx.run(guildId, 'channel messages', () => this.outdated(guildId))) ?? [];
    let failed = 0;
    for (const gameId of all) {
      const done = await ctx.run(guildId, 'a channel message', async () => {
        await this.updateOne(guildId, gameId);
        return true;
      });
      if (!done) failed += 1;
      if (failed >= MAX_FAILED) break;
    }
    if (failed > 0) this.retry(guildId);
    const again = this.running.get(guildId);
    this.running.delete(guildId);
    if (again) await this.update(guildId);
  }

  private retry(guildId: string): void {
    if (this.retrying.has(guildId)) return;
    this.retrying.add(guildId);
    this.ctx.later(RETRY_MS, () => {
      this.retrying.delete(guildId);
      void this.ctx.track(this.update(guildId));
    });
  }

  private async outdated(guildId: string): Promise<number[]> {
    const policy = await this.ctx.policy();
    if (policy.paused || policy.hold) return [];
    const { games, memberships } = this.ctx.deps;
    const settings = await this.ctx.settings(guildId);
    const players = await memberships.counts(guildId);
    return (await games.list(guildId, ['active', 'archived']))
      .filter((g) =>
        this.isOutdated(g, introductionOf(g, settings, players.get(g.id) ?? 0, policy)),
      )
      .map((g) => g.id);
  }

  private isOutdated(game: GuildGameRow, { hash }: Introduction): boolean {
    // Nothing in a closed thread can be edited. It is looked at again once it is open.
    if (game.accessMode === 'thread' && game.state === 'archived') return false;
    return placeOf(game) !== null && game.introHash !== hash;
  }

  private async updateOne(guildId: string, gameId: number): Promise<void> {
    const { discord, games, memberships, logger } = this.ctx.deps;
    const game = await games.get(guildId, gameId);
    if (!game || (game.state !== 'active' && game.state !== 'archived')) return;
    const settings = await this.ctx.settings(guildId);
    const players = (await memberships.counts(guildId)).get(gameId) ?? 0;
    const { view, hash } = introductionOf(game, settings, players, await this.ctx.policy());
    if (!this.isOutdated(game, { view, hash })) return;
    const place = placeOf(game)!;
    if (game.accessMode === 'thread') {
      // Discord closes a thread that nobody writes in. Opening it would show it to everyone.
      const thread = await discord.getThread(guildId, place);
      if (!thread.ok || thread.value.archived) return;
    }
    let messageId = game.introMessageId;
    if (!messageId) {
      const found = await discord.findIntroduction(guildId, place, gameId);
      if (!found.ok) return;
      messageId = found.value?.messageId ?? null;
    }
    if (messageId) {
      const edited = await discord.editMessage(guildId, place, messageId, view);
      if (!edited.ok && edited.failure.kind !== 'missing') {
        const { failure } = edited;
        logger.info({ guildId, gameId, failure }, 'could not update a channel message');
        return;
      }
      if (!edited.ok) messageId = null;
    }
    await games.update(gameId, { introMessageId: messageId, introHash: hash });
  }
}

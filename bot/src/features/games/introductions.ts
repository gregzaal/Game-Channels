import { createHash } from 'node:crypto';
import { DiscordAPIError, RateLimitError } from 'discord.js';
import { defaultIntroText, type GuildGameRow, type GuildSettings } from '@game-channels/core';
import type { MessageView, RenderOptions } from '../../ui/components.js';
import { introView } from '../../ui/views/members.js';
import { placeOf } from './access.js';
import type { GamesContext } from './context.js';

const RETRY_MS = 10 * 60_000;
/**
 * People come and go often, and one edit can show all of it. Discord limits how often a
 * message that is older than an hour can be edited, and doesn't say how often that is.
 */
const GATHER_MS = 15 * 60_000;
/** How long a message is left alone that can't be edited, unless an admin changes something. */
const LEAVE_ALONE_MS = 24 * 60 * 60_000;
/** After this many failures the rest waits as well, because Discord is probably away. */
const MAX_FAILED = 3;

const tooManyEdits = (err: unknown): boolean =>
  err instanceof RateLimitError ||
  // 30046: too many edits of a message that is older than an hour.
  (err instanceof DiscordAPIError && (err.status === 429 || Number(err.code) === 30046));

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
  /** Per game: until when its message is left alone. */
  private readonly leftAlone = new Map<string, Map<number, number>>();
  /** The servers whose turn comes in the background, one after another. */
  private line: Promise<void> = Promise.resolve();

  constructor(private readonly ctx: GamesContext) {}

  /** For the regular pass. A new version of the bot may change the message in every server. */
  async catchUp(guildId: string): Promise<void> {
    if ((await this.outdated(guildId)).length === 0) return;
    this.line = this.ctx.track(this.line.then(() => this.run(guildId)));
  }

  /** Something changed that a message may show, such as the number of players. */
  soon(guildId: string): void {
    if (this.gathering.has(guildId)) return;
    this.gathering.add(guildId);
    this.ctx.later(GATHER_MS, () => {
      this.gathering.delete(guildId);
      void this.ctx.track(this.run(guildId));
    });
  }

  /** After an admin's change. Tries every message, also those that could not be edited before. */
  update(guildId: string): Promise<void> {
    this.leftAlone.delete(guildId);
    return this.run(guildId);
  }

  /**
   * Updates every message that is out of date, each in a turn of its own so that members
   * don't wait. Never throws. Don't wait for it inside the server's queue.
   */
  private async run(guildId: string): Promise<void> {
    if (this.running.has(guildId)) {
      // The settings may have changed after some of them were done.
      this.running.set(guildId, true);
      return;
    }
    this.running.set(guildId, false);
    const { ctx } = this;
    const all = (await ctx.run(guildId, 'channel messages', () => this.outdated(guildId))) ?? [];
    let failed = 0;
    let limited = false;
    for (const gameId of all) {
      const done = await ctx.run(guildId, 'a channel message', async () => {
        try {
          await this.updateOne(guildId, gameId);
        } catch (err) {
          if (!tooManyEdits(err)) throw err;
          // Only this message has to wait.
          this.leaveAlone(guildId, gameId, RETRY_MS);
          limited = true;
        }
        return true;
      });
      if (!done) failed += 1;
      if (failed >= MAX_FAILED) break;
    }
    if (failed > 0 || limited) this.retry(guildId);
    const again = this.running.get(guildId);
    this.running.delete(guildId);
    if (again) await this.run(guildId);
  }

  private retry(guildId: string): void {
    if (this.retrying.has(guildId)) return;
    this.retrying.add(guildId);
    this.ctx.later(RETRY_MS, () => {
      this.retrying.delete(guildId);
      void this.ctx.track(this.run(guildId));
    });
  }

  private leaveAlone(guildId: string, gameId: number, ms: number): void {
    const games = this.leftAlone.get(guildId) ?? new Map<number, number>();
    this.leftAlone.set(guildId, games.set(gameId, this.ctx.now().getTime() + ms));
  }

  private async outdated(guildId: string): Promise<number[]> {
    const policy = await this.ctx.policy();
    if (policy.paused || policy.hold) return [];
    const { discord, games, memberships } = this.ctx.deps;
    const settings = await this.ctx.settings(guildId);
    const players = await memberships.counts(guildId);
    const now = this.ctx.now().getTime();
    const leftAlone = this.leftAlone.get(guildId);
    const all = (await games.list(guildId, ['active', 'archived']))
      .filter((g) => (leftAlone?.get(g.id) ?? 0) <= now)
      .filter((g) =>
        this.isOutdated(g, introductionOf(g, settings, players.get(g.id) ?? 0, policy)),
      );
    if (!all.some((g) => g.accessMode === 'thread')) return all.map((g) => g.id);
    // One request for all of them, because most threads of quiet games are closed.
    const active = await discord.activeThreads(guildId);
    const open = active.ok ? new Set(active.value.map((t) => t.id)) : null;
    return all
      .filter((g) => g.accessMode !== 'thread' || !open || open.has(g.threadId!))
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
    const policy = await this.ctx.policy();
    if (policy.paused || policy.hold) return;
    const { view, hash } = introductionOf(game, settings, players, policy);
    if (!this.isOutdated(game, { view, hash })) return;
    const leaveAlone = (): void => this.leaveAlone(guildId, gameId, LEAVE_ALONE_MS);
    const place = placeOf(game)!;
    if (game.accessMode === 'thread') {
      // Discord closes a thread that nobody writes in. Opening it would show it to everyone.
      const thread = await discord.getThread(guildId, place);
      if (!thread.ok || thread.value.archived) return;
    }
    let messageId = game.introMessageId;
    if (!messageId) {
      const found = await discord.findIntroduction(guildId, place, gameId);
      if (!found.ok) return leaveAlone();
      messageId = found.value?.messageId ?? null;
    }
    if (messageId) {
      const edited = await discord.editMessage(guildId, place, messageId, view);
      if (!edited.ok && edited.failure.kind !== 'missing') {
        const { failure } = edited;
        logger.info({ guildId, gameId, failure }, 'could not update a channel message');
        return leaveAlone();
      }
      if (!edited.ok) messageId = null;
    }
    // Someone deleted it. Looking for it whenever a number changes would find nothing.
    if (!messageId) leaveAlone();
    await games.update(gameId, { introMessageId: messageId, introHash: hash });
  }
}

import type { GuildGameRow, UpdateRow, UpdateState } from '@game-channels/core';
import type { MessageView } from '../../ui/components.js';
import { noteView, problemView } from '../../ui/views/updates.js';
import type { GamesContext } from './context.js';

/** What a card is about. Stored, so never change one. */
export const subjects = {
  /** The bot lacks permissions in the whole server. */
  permissions: 'permissions',
  /** A game's channel: it was deleted, couldn't be made, or is hidden from the bot. */
  game: (gameId: number) => `guild_game:${gameId}`,
  /** No more people fit in a game's channel. */
  full: (gameId: number) => `full:${gameId}`,
  /** The server has no room for more channels. */
  space: 'space',
  /** The channel people pick games in was deleted. */
  directory: 'directory',
  /** Discord keeps refusing to sort a category. */
  order: (categoryId: string) => `order:${categoryId}`,
};

export interface ProblemInput {
  guildId: string;
  subject: string;
  text: string;
  choices?: 'removed';
}

/** What a problem card says, from its stored payload. */
export function problemOf({ payload }: UpdateRow): Pick<ProblemInput, 'text' | 'choices'> {
  const { text, choices } = payload as { text?: unknown; choices?: unknown };
  return {
    text: typeof text === 'string' ? text : '',
    ...(choices === 'removed' ? { choices } : {}),
  };
}

/**
 * Cards and notes in the updates channel. Each problem posts one card, however often it is
 * found again, and is listed in `/setup` even when no updates channel is set.
 *
 * Failing to post never fails the work that wanted to say something.
 */
export class Cards {
  constructor(private readonly ctx: GamesContext) {}

  async problem({ guildId, subject, text, choices }: ProblemInput): Promise<void> {
    const { update } = await this.ctx.deps.updates.open({
      guildId,
      kind: 'problem',
      subject,
      payload: { text, ...(choices ? { choices } : {}) },
    });
    await this.post(update);
  }

  /** No more people fit. */
  full(game: Pick<GuildGameRow, 'id' | 'guildId' | 'channelId' | 'threadId'>): Promise<void> {
    return this.problem({
      guildId: game.guildId,
      subject: subjects.full(game.id),
      text: `<#${game.channelId ?? game.threadId}> has reached the most people who are added automatically. Others can still join it themselves.`,
    });
  }

  /**
   * Posts a card or report, once. Returns whether it is there.
   *
   * @param mark something in the message, to find one that was sent just before a crash
   */
  async postOnce(card: UpdateRow, view: MessageView, mark: string): Promise<boolean> {
    if (card.messageId) return true;
    const { discord, updates } = this.ctx.deps;
    const { guildId } = card;
    const { updatesChannelId } = await this.ctx.settings(guildId);
    if (!updatesChannelId) return false;
    const payload = card.payload as Record<string, unknown>;
    let messageId: string | undefined;
    let found = false;
    if (payload['tried'] === updatesChannelId) {
      const earlier = await discord.findMessage(guildId, updatesChannelId, mark);
      if (!earlier.ok) return false;
      messageId = earlier.value?.messageId;
      found = messageId !== undefined;
    } else {
      await updates.savePayload(card.id, { ...payload, tried: updatesChannelId });
    }
    if (!messageId) {
      const sent = await discord.sendMessage(guildId, updatesChannelId, view);
      if (!sent.ok) return false;
      ({ messageId } = sent.value);
    }
    await updates.setMessage(card.id, updatesChannelId, messageId);
    // Something may have changed since it was sent.
    if (found) await this.redraw({ ...card, channelId: updatesChannelId, messageId }, view);
    return true;
  }

  /** Shows a card as it now is. */
  async redraw(card: UpdateRow, view: MessageView): Promise<void> {
    const { guildId, channelId, messageId } = card;
    if (!channelId || !messageId) return;
    await this.quietly(guildId, () =>
      this.ctx.deps.discord.editMessage(guildId, channelId, messageId, view),
    );
  }

  /** The problem is gone. Without one open, does nothing. */
  async solved(guildId: string, subject: string): Promise<void> {
    const card = await this.ctx.deps.updates.findOpen(guildId, 'problem', subject);
    if (card) await this.close(card, 'accepted', null, 'This is sorted out now.');
  }

  async close(
    card: UpdateRow,
    state: Exclude<UpdateState, 'open'>,
    byUserId: string | null,
    text: string,
  ): Promise<void> {
    await this.ctx.deps.updates.resolve(card.id, state, byUserId);
    const { channelId, messageId } = card;
    if (!channelId || !messageId) return;
    await this.quietly(card.guildId, () =>
      this.ctx.deps.discord.editMessage(card.guildId, channelId, messageId, noteView({ text })),
    );
  }

  /** Something the bot did, with nothing to answer. */
  async note(guildId: string, view: MessageView): Promise<void> {
    const { updatesChannelId } = await this.ctx.settings(guildId);
    if (!updatesChannelId) return;
    await this.quietly(guildId, () =>
      this.ctx.deps.discord.sendMessage(guildId, updatesChannelId, view),
    );
  }

  /**
   * Posts an open card that never got a message, for example because no channel was set. One
   * in each turn, as long as it works.
   */
  async postMissing(guildId: string): Promise<void> {
    const cards = await this.ctx.deps.updates.listOpen(guildId, 'problem');
    const next = cards.find((card) => !card.messageId && problemOf(card).text);
    if (next && (await this.post(next))) {
      void this.ctx.run(guildId, 'missing problems', () => this.postMissing(guildId));
    }
  }

  /** Returns whether it was posted now. */
  private async post(card: UpdateRow): Promise<boolean> {
    if (card.messageId) return false;
    const { updatesChannelId } = await this.ctx.settings(card.guildId);
    const problem = problemOf(card);
    if (!updatesChannelId || !problem.text) return false;
    const view = problemView({ updateId: card.id, ...problem });
    const sent = await this.quietly(card.guildId, () =>
      this.ctx.deps.discord.sendMessage(card.guildId, updatesChannelId, view),
    );
    if (!sent?.ok) return false;
    await this.ctx.deps.updates.setMessage(card.id, updatesChannelId, sent.value.messageId);
    return true;
  }

  private async quietly<T extends { ok: boolean }>(
    guildId: string,
    send: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      const result = await send();
      if (!result.ok)
        this.ctx.deps.logger.info({ guildId }, 'could not post in the updates channel');
      return result;
    } catch (err) {
      this.ctx.deps.logger.warn({ err, guildId }, 'could not post in the updates channel');
      return undefined;
    }
  }
}

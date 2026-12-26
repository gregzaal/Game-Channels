import type { GuildGameRow, UpdateRow } from '@game-channels/core';
import { ids } from '../../ui/ids.js';
import { suggestView } from '../../ui/views/updates.js';
import type { Cards } from './cards.js';
import type { GamesContext } from './context.js';
import { markOf } from './discordActions.js';
import { UNUSED_CHECK_MESSAGES } from '@game-channels/core';
import { z } from 'zod';
import type { Lifecycle } from './lifecycle.js';
import { placeOf } from './access.js';
import type { Players } from './players.js';
import type { SuggestionResult } from '../manage/types.js';

const DAY_MS = 86_400_000;
/** "Not now" lasts this long, unless many more people start playing. */
const LATER_DAYS = 30;

const payloadSchema = z
  .object({
    name: z.string().default(''),
    /** What someone answered. */
    action: z.enum(['create', 'later', 'never', 'merge']).optional(),
    /** After "not now": asks again earlier once this many people play it in a week. */
    askAgainAt: z.number().optional(),
    /** The game that "create" made. */
    guildGameId: z.number().optional(),
  })
  .passthrough();

const subjectOf = (catalogueId: number): string => `game:${catalogueId}`;
const catalogueIdOf = (card: UpdateRow): number =>
  Number(/^game:(\d+)$/.exec(card.subject)?.[1] ?? 0);

/** The cards that ask an admin first, for servers that chose that. */
export class Suggestions {
  constructor(
    private readonly ctx: GamesContext,
    private readonly cards: Cards,
    private readonly lifecycle: Lifecycle,
    private readonly players: Pick<Players, 'create' | 'add'>,
  ) {}

  /** What `decideThreshold` wants to know. */
  async stateOf(
    guildId: string,
    catalogueId: number,
    players: number,
  ): Promise<{ open: boolean; snoozedUntil: Date | null }> {
    const card = await this.ctx.deps.updates.latestAbout(guildId, 'create', subjectOf(catalogueId));
    if (!card) return { open: false, snoozedUntil: null };
    const { askAgainAt } = payloadSchema.parse(card.payload);
    const many = askAgainAt !== undefined && players >= askAgainAt;
    return { open: card.state === 'open', snoozedUntil: many ? null : card.snoozeUntil };
  }

  async suggest(guildId: string, catalogueId: number, name: string): Promise<void> {
    const { update } = await this.ctx.deps.updates.open({
      guildId,
      kind: 'create',
      subject: subjectOf(catalogueId),
      gameId: catalogueId,
      payload: { name },
    });
    await this.post(update);
  }

  /** Posts cards that never got a message, for example because no channel was set. */
  async postMissing(guildId: string): Promise<void> {
    for (const card of await this.ctx.deps.updates.listOpen(guildId, 'create')) {
      if (!card.messageId) await this.post(card);
    }
  }

  private async post(card: UpdateRow): Promise<void> {
    const { name } = payloadSchema.parse(card.payload);
    const week = await this.week(card);
    const view = suggestView({ updateId: card.id, name, week });
    await this.cards.postOnce(card, view, markOf(ids.sug.create(card.id)));
  }

  private week(card: UpdateRow): Promise<number> {
    const { activity } = this.ctx.deps;
    return activity.countPlayers(card.guildId, [catalogueIdOf(card)], this.ctx.now());
  }

  /** The game got a channel in another way, so there is nothing to ask any more. */
  async settled(guildId: string, catalogueId: number): Promise<void> {
    const card = await this.ctx.deps.updates.findOpen(guildId, 'create', subjectOf(catalogueId));
    if (card) await this.cards.close(card, 'accepted', null, 'It is getting a channel.');
  }

  async read(
    guildId: string,
    updateId: number,
  ): Promise<{ name: string; week: number; open: boolean } | null> {
    const card = await this.ctx.deps.updates.get(guildId, updateId);
    if (card?.kind !== 'create') return null;
    const { name } = payloadSchema.parse(card.payload);
    return { name, week: await this.week(card), open: card.state === 'open' };
  }

  async resolve(
    guildId: string,
    updateId: number,
    choice: { action: 'create' | 'later' | 'never' } | { action: 'merge'; intoId: number },
    byUserId: string,
  ): Promise<SuggestionResult> {
    const { games, memberships, updates, onMatchesChanged } = this.ctx.deps;
    const card = await updates.get(guildId, updateId);
    if (card?.kind !== 'create' || card.state !== 'open') return { result: 'already_resolved' };
    const catalogueId = catalogueIdOf(card);
    const payload = payloadSchema.parse(card.payload);
    const { name } = payload;
    /** What is done comes first, so that stopping in between leaves a card to press again. */
    const answer = async (
      state: 'accepted' | 'dismissed',
      more: Partial<typeof payload> = {},
      until: Date | null = null,
    ): Promise<void> => {
      await updates.savePayload(card.id, { ...payload, ...more, action: choice.action });
      await updates.resolve(card.id, state, byUserId, until);
    };

    switch (choice.action) {
      case 'create': {
        const { game } = await this.players.create({
          guildId,
          catalogueId,
          name,
          source: 'suggested',
        });
        await answer('accepted', { guildGameId: game.id });
        return { result: 'started', gameId: game.id, name };
      }
      case 'later': {
        const askAgainAt = Math.max(1, await this.week(card)) * 2;
        const until = new Date(this.ctx.now().getTime() + LATER_DAYS * DAY_MS);
        await answer('dismissed', { askAgainAt }, until);
        return { result: 'later', name, askAgainAt };
      }
      case 'never':
        await games.decide(guildId, catalogueId, 'never_suggest');
        onMatchesChanged(guildId);
        await answer('dismissed');
        return { result: 'never', name };
      case 'merge': {
        const into = await games.get(guildId, choice.intoId);
        if (into?.state !== 'active') return { result: 'failed', name };
        await games.addMatch(guildId, into.id, catalogueId);
        onMatchesChanged(guildId);
        await answer('accepted');
        const seen = await memberships.playersToAdd(guildId, this.ctx.now(), into.id);
        await this.players.add(
          into,
          seen.map((p) => p.userId),
        );
        return { result: 'merged', name, intoName: into.name };
      }
    }
  }

  async undo(guildId: string, updateId: number): Promise<'undone' | 'too_late'> {
    const { games, updates, onMatchesChanged } = this.ctx.deps;
    const card = await updates.get(guildId, updateId);
    if (card?.kind !== 'create' || card.state === 'open') return 'too_late';
    const { action, guildGameId, ...asked } = payloadSchema.parse(card.payload);
    if (!action) return 'too_late';
    if (action === 'create') {
      const game = guildGameId ? await games.get(guildId, guildGameId) : undefined;
      if (game && !(await this.takeBack(game, updateId))) return 'too_late';
    } else if (action !== 'later') {
      await games.decide(guildId, catalogueIdOf(card), null);
      onMatchesChanged(guildId);
    }
    if (!(await updates.reopen(updateId))) return 'too_late';
    // Otherwise a second undo could take back an answer that doesn't count any more.
    await updates.savePayload(updateId, { ...asked, askAgainAt: undefined });
    return 'undone';
  }

  /** Removes the channel a suggestion made, unless anyone has used it. */
  private async takeBack(game: GuildGameRow, updateId: number): Promise<boolean> {
    const { discord, games, operations, onMatchesChanged } = this.ctx.deps;
    const { guildId } = game;
    if (game.state === 'creating' && !placeOf(game)) {
      const running = (await operations.running(guildId)).find((o) => o.guildGameId === game.id);
      const step = running?.step ?? '';
      // From this step on, a channel may exist that nobody has recorded.
      if (['channel', 'thread'].includes(step)) return false;
      await games.remove(game.id);
      onMatchesChanged(guildId);
      return true;
    }
    if (game.state !== 'active' || !game.channelId) return false;
    // Looked at again after the channel is locked. This is for a true answer now.
    const messages = await discord.recentMessages(guildId, game.channelId, UNUSED_CHECK_MESSAGES);
    const used = !messages.ok || messages.value.some((m) => m.authorId !== discord.botId);
    if (used) return false;
    return this.lifecycle.archive(game, {
      kind: 'remove_unused',
      by: 'person',
      payload: { undoOf: updateId },
    });
  }
}

import {
  UNUSED_CHECK_MESSAGES,
  utcDay,
  type GuildGameRow,
  type GuildGameSource,
  type UpdateRow,
} from '@game-channels/core';
import { z } from 'zod';
import { ids } from '../../ui/ids.js';
import { readyView, requestCopy, requestView, type RequestInput } from '../../ui/views/requests.js';
import { noteView } from '../../ui/views/updates.js';
import type { ManageService, SuggestionResult } from '../manage/types.js';
import { placeOf } from './access.js';
import type { Cards } from './cards.js';
import type { GamesContext } from './context.js';
import { markOf } from './discordActions.js';
import { preArchiveOf, type Lifecycle } from './lifecycle.js';
import type { Players } from './players.js';
import type { AskResult, Person } from './service.js';

const DAY_MS = 86_400_000;
/** "Not now" lasts this long, unless many more people start playing. */
const LATER_DAYS = 30;
/** People looked up in a daily pass to see whether they are still in the server. */
const CHECKED_PER_DAY = 100;

const payloadSchema = z
  .object({
    name: z.string().default(''),
    /** What someone answered. */
    action: z.enum(['create', 'later', 'never', 'merge']).optional(),
    /** After "not now": asks again earlier once this many people play it in a week. */
    askAgainAt: z.number().optional(),
    /** The game that "create" made. */
    guildGameId: z.number().optional(),
    /** Opened by a member's request, so without any it has nothing to ask. */
    byMembers: z.boolean().optional(),
    /** How many people had asked when it was answered. */
    asked: z.number().default(0),
    /** Its message is to say when the channel is there. */
    pending: z.boolean().optional(),
  })
  .passthrough();

const subjectOf = (catalogueId: number): string => `game:${catalogueId}`;
/** The subject may name a game that has become part of another one in the catalogue. */
const catalogueIdOf = (card: UpdateRow): number =>
  card.gameId ?? Number(/^game:(\d+)$/.exec(card.subject)?.[1] ?? 0);

export interface MakeInput {
  guildId: string;
  catalogueId: number;
  name: string;
  source: GuildGameSource;
}
/** `ready`: it has a channel already. */
export type Made = { game: GuildGameRow; how: 'making' | 'restoring' | 'ready' };

export interface SuggestionsDeps {
  ctx: GamesContext;
  cards: Cards;
  lifecycle: Lifecycle;
  players: Pick<Players, 'add' | 'settleNow'>;
  /** Gives a game a channel, whatever became of it before. */
  make: (input: MakeInput) => Promise<Made>;
  /** Makes an archived game part of another. */
  mergeArchived: (from: GuildGameRow, into: GuildGameRow) => ReturnType<ManageService['merge']>;
}

/**
 * The cards that ask an admin whether a game should get a channel, either because enough
 * people play it or because members asked. A game has one open card at most.
 */
export class Suggestions {
  private readonly ctx: GamesContext;
  private readonly cards: Cards;

  constructor(private readonly d: SuggestionsDeps) {
    this.ctx = d.ctx;
    this.cards = d.cards;
  }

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

  // -- Requests from members ------------------------------------------------------------------

  /** For a game without a channel. `has_channel` when it got one just now. */
  async ask(
    { guildId, userId }: Person,
    catalogueId: number,
    name: string,
  ): Promise<Exclude<AskResult, { result: 'exists' | 'in' | 'making' | 'off' }> | 'has_channel'> {
    const { games, requests } = this.ctx.deps;
    const asked = await requests.ask({
      guildId,
      userId,
      catalogueId,
      subject: subjectOf(catalogueId),
      name,
      now: this.ctx.now(),
    });
    if (asked.result === 'has_channel') return asked.result;
    if (asked.result !== 'sent' && asked.result !== 'joined') return asked;
    // The request is recorded, and the card follows if this doesn't work.
    await this.show(asked.card);
    if (asked.result === 'joined') return { result: 'joined' };
    const archived = isArchive(await games.matching(guildId, catalogueId));
    return { result: archived ? 'archived' : 'sent', left: asked.left };
  }

  /** Posts a card, or brings its message up to date. */
  private async show(card: UpdateRow): Promise<boolean> {
    if (!card.messageId) return this.post(card);
    await this.cards.redraw(card, requestView(await this.input(card), await this.ctx.policy()));
    return true;
  }

  /** Names of games that members asked for on cards that couldn't be posted yet. */
  async unposted(guildId: string): Promise<string[]> {
    const cards = (await this.ctx.deps.updates.listOpen(guildId, 'create')).filter(
      (c) => !c.messageId,
    );
    const waiting = await this.ctx.deps.requests.waitingOn(cards.map((c) => c.id));
    return cards
      .filter((c) => waiting.get(c.id)!.length > 0)
      .map((c) => payloadSchema.parse(c.payload).name);
  }

  /** Someone left the server. Their name disappears from the cards, one in each turn. */
  async someoneLeft(guildId: string, userId: string): Promise<void> {
    for (const id of await this.ctx.deps.requests.forgetPerson(guildId, userId)) {
      void this.ctx.run(guildId, 'a request is gone', async () => {
        const card = await this.ctx.deps.updates.get(guildId, id);
        if (card?.state !== 'open') return;
        if (!(await this.lapse(card)) && card.messageId) await this.show(card);
      });
    }
  }

  /** Finds people who left the server while the bot wasn't there to see it. */
  async forgetGone(guildId: string): Promise<void> {
    const now = this.ctx.now();
    const { requests } = this.ctx.deps;
    const some = await requests.somePeople(guildId, utcDay(now), CHECKED_PER_DAY);
    const people = this.ctx.members(guildId, some);
    const lately = new Date(now.getTime() - 60_000);
    for (const id of some) {
      if (people.get(id) !== null || this.ctx.wasHereSince(guildId, id, lately)) continue;
      await this.someoneLeft(guildId, id);
    }
  }

  /** Closes a card that members opened once none of them is waiting any more. */
  private async lapse(card: UpdateRow): Promise<boolean> {
    const { byMembers, name } = payloadSchema.parse(card.payload);
    if (!byMembers || (await this.waiting(card)).length > 0) return false;
    const { games, operations } = this.ctx.deps;
    const game = await games.matching(card.guildId, catalogueIdOf(card));
    if (game?.state === 'creating' || game?.state === 'restoring') return false;
    if (game?.state === 'active') {
      // They were added, and an answer was cut short. A running operation closes it itself.
      const running = await operations.running(card.guildId);
      if (running.some((o) => o.guildGameId === game.id)) return false;
      const text = requestCopy.settled(name, placeOf(game) ?? '');
      await this.cards.close(card, 'accepted', null, text);
      return true;
    }
    await this.cards.close(card, 'expired', null, requestCopy.lapsed(name));
    return true;
  }

  private async waiting(card: UpdateRow): Promise<string[]> {
    return (await this.ctx.deps.requests.waitingOn([card.id])).get(card.id) ?? [];
  }

  /**
   * The channel is there, and everyone who asked for it is in it: tells them once, and lets
   * the cards say so. Those who can't be told now never are, because a second ping is worse.
   */
  async ready(game: GuildGameRow, restored: boolean): Promise<void> {
    const { discord, logger, requests, updates } = this.ctx.deps;
    const { guildId } = game;
    const place = placeOf(game);
    if (!place) return;
    const people = await requests.takeToTell(guildId, game.id);
    if (people.length > 0) {
      const sent = await discord.sendMessage(guildId, place, readyView(game.name, people));
      if (!sent.ok) {
        logger.warn(
          { guildId, gameId: game.id, failure: sent.failure },
          'could not tell who asked',
        );
      }
    }
    for (const card of await updates.awaitingChannel(guildId, game.id)) {
      const payload = payloadSchema.parse(card.payload);
      const open = card.state === 'open';
      // Kept until the message says so, or stopping here would leave it as it is.
      if (open) await updates.savePayload(card.id, { ...payload, pending: true });
      const asked = open && payload.byMembers ? 1 : payload.asked;
      const text = requestCopy.ready(place, restored, card.resolvedBy, asked);
      await updates.resolve(card.id, 'accepted');
      await this.cards.redraw(card, noteView({ text, manageGameId: game.id }));
      await updates.savePayload(card.id, { ...payload, pending: undefined });
    }
  }

  // -- The cards ------------------------------------------------------------------------------

  /**
   * Posts a card that never got a message, for example because no channel was set, or closes
   * one that has nothing to ask any more. One in each turn, as long as it works.
   */
  async postMissing(guildId: string): Promise<void> {
    const cards = await this.ctx.deps.updates.listOpen(guildId, 'create');
    const waiting = await this.ctx.deps.requests.waitingOn(cards.map((c) => c.id));
    const again = (): void =>
      void this.ctx.run(guildId, 'missing cards', () => this.postMissing(guildId));
    const isEmpty = (card: UpdateRow): boolean =>
      payloadSchema.parse(card.payload).byMembers === true && waiting.get(card.id)!.length === 0;
    for (const card of cards.filter(isEmpty)) if (await this.lapse(card)) return again();
    const next = cards.find((c) => !c.messageId && !isEmpty(c));
    if (next && (await this.post(next))) again();
  }

  private async post(card: UpdateRow): Promise<boolean> {
    const view = requestView(await this.input(card), await this.ctx.policy());
    return this.cards.postOnce(card, view, markOf(ids.sug.create(card.id)));
  }

  private async input(card: UpdateRow): Promise<RequestInput> {
    const { name } = payloadSchema.parse(card.payload);
    const game = await this.ctx.deps.games.matching(card.guildId, catalogueIdOf(card));
    return {
      updateId: card.id,
      name,
      week: await this.week(card),
      asked: await this.waiting(card),
      archived: isArchive(game),
    };
  }

  private week(card: UpdateRow): Promise<number> {
    const { activity } = this.ctx.deps;
    return activity.countPlayers(card.guildId, [catalogueIdOf(card)], this.ctx.now());
  }

  /** The game gets a channel in another way, so there is nothing to ask any more. */
  async settled(
    guildId: string,
    catalogueId: number,
    by: { userId?: string; restored?: boolean } = {},
  ): Promise<void> {
    const { updates } = this.ctx.deps;
    const card = await updates.findOpen(guildId, 'create', subjectOf(catalogueId));
    if (!card) return;
    const payload = payloadSchema.parse(card.payload);
    const asked = (await this.waiting(card)).length;
    if (asked === 0 && !payload.byMembers) {
      return this.cards.close(card, 'accepted', null, 'It is getting a channel.');
    }
    // Which counts as accepting the request.
    await updates.savePayload(card.id, { ...payload, asked, pending: true });
    const userId = by.userId ?? null;
    await updates.resolve(card.id, 'accepted', userId);
    const text = requestCopy.making(payload.name, by.restored ?? false, userId);
    await this.cards.redraw(card, noteView({ text }));
  }

  async read(
    guildId: string,
    updateId: number,
  ): Promise<(RequestInput & { open: boolean }) | null> {
    const card = await this.ctx.deps.updates.get(guildId, updateId);
    if (card?.kind !== 'create') return null;
    return { ...(await this.input(card)), open: card.state === 'open' };
  }

  async resolve(
    guildId: string,
    updateId: number,
    choice: { action: 'create' | 'later' | 'never' } | { action: 'merge'; intoId: number },
    byUserId: string,
  ): Promise<SuggestionResult> {
    const { games, memberships, requests, updates, onMatchesChanged } = this.ctx.deps;
    const card = await updates.get(guildId, updateId);
    if (card?.kind !== 'create' || card.state !== 'open') return { result: 'already_resolved' };
    const catalogueId = catalogueIdOf(card);
    const payload = payloadSchema.parse(card.payload);
    const { name } = payload;
    // A try that was cut short may have added them already.
    const asked = Math.max((await this.waiting(card)).length, payload.asked);
    /** What is done comes first, so that stopping in between leaves a card to press again. */
    const accept = async (more: Partial<typeof payload>): Promise<void> => {
      await updates.savePayload(card.id, { ...payload, asked, ...more, action: choice.action });
      await updates.resolve(card.id, 'accepted', byUserId);
    };
    /** Together with the waits it starts. */
    const refuse = (more: Record<string, unknown>, snoozeUntil: Date | null) =>
      requests.refuse({
        guildId,
        updateId,
        catalogueId,
        byUserId,
        never: choice.action === 'never',
        payload: { ...more, action: choice.action },
        snoozeUntil,
        now: this.ctx.now(),
      });

    switch (choice.action) {
      case 'create': {
        const { game, how } = await this.d.make({
          guildId,
          catalogueId,
          name,
          source: 'suggested',
        });
        const restored = how === 'restoring';
        await accept({ guildGameId: game.id, ...(asked > 0 ? { pending: true } : {}) });
        const started = { result: 'started', gameId: game.id, name, asked, restored } as const;
        if (how !== 'ready') return started;
        await requests.addAsked(guildId, game.id);
        await this.d.players.settleNow(game);
        await this.ready(game, false);
        return { ...started, channelId: placeOf(game) ?? '' };
      }
      case 'later': {
        const askAgainAt = Math.max(1, await this.week(card)) * 2;
        const until = new Date(this.ctx.now().getTime() + LATER_DAYS * DAY_MS);
        const refused = await refuse({ askAgainAt }, until);
        if (!refused) return { result: 'already_resolved' };
        const returnsAt = await this.returnsAt(guildId, catalogueId);
        return { result: 'later', name, askAgainAt, refused, returnsAt };
      }
      case 'never': {
        const refused = await refuse({}, null);
        if (!refused) return { result: 'already_resolved' };
        onMatchesChanged(guildId);
        return { result: 'never', name, asked: refused.length };
      }
      case 'merge': {
        const into = await games.get(guildId, choice.intoId);
        const from = await games.matching(guildId, catalogueId);
        if (into?.state !== 'active') return { result: 'failed', name };
        if (asked > 0) await updates.savePayload(card.id, { ...payload, asked });
        if (from && isArchive(from)) {
          const merged = await this.d.mergeArchived(from, into);
          if (merged.result === 'no_room') return { ...merged, name };
          if (merged.result !== 'merged') return { result: 'failed', name };
        } else if (from?.id !== into.id) {
          await games.addMatch(guildId, into.id, catalogueId);
          onMatchesChanged(guildId);
        }
        await requests.addAsked(guildId, into.id, 'told');
        await accept({});
        const seen = await memberships.playersToAdd(guildId, this.ctx.now(), into.id);
        await this.d.players.add(
          into,
          seen.map((p) => p.userId),
        );
        if (asked > 0) await this.d.players.settleNow(into);
        const { id, name: intoName } = into;
        return {
          result: 'merged',
          name,
          intoName,
          intoId: id,
          channelId: placeOf(into) ?? '',
          asked,
        };
      }
    }
  }

  /** How many players give the game a channel by itself after "Not now". Null if none do. */
  private async returnsAt(guildId: string, catalogueId: number): Promise<number | null> {
    const { games } = this.ctx.deps;
    const { enabled, createMode, threshold } = await this.ctx.settings(guildId);
    if (!enabled) return null;
    const game = await games.matching(guildId, catalogueId);
    if (game?.state === 'dormant') return threshold;
    if (game) return isArchive(game) && preArchiveOf(game)?.by === 'quiet' ? threshold : null;
    const known = (await games.catalogue([catalogueId])).get(catalogueId);
    return createMode === 'auto' && known?.kind !== 'app' ? threshold : null;
  }

  async undo(guildId: string, updateId: number): Promise<'undone' | 'too_late'> {
    const { games, requests, updates, onMatchesChanged } = this.ctx.deps;
    const card = await updates.get(guildId, updateId);
    if (card?.kind !== 'create' || card.state === 'open') return 'too_late';
    const { action, guildGameId, asked, ...rest } = payloadSchema.parse(card.payload);
    if (!action) return 'too_late';
    // Otherwise a second undo could take back an answer that doesn't count any more.
    const payload = { ...rest, askAgainAt: undefined };
    if (action === 'later' || action === 'never') {
      const never = action === 'never';
      const catalogueId = catalogueIdOf(card);
      const undone = await requests.unrefuse(card, { catalogueId, never, asked, payload });
      if (undone && never) onMatchesChanged(guildId);
      return undone ? 'undone' : 'too_late';
    }
    // People were added because of it, and told.
    if (asked > 0) return 'too_late';
    if (action === 'create') {
      const game = guildGameId ? await games.get(guildId, guildGameId) : undefined;
      if (game && !(await this.takeBack(game, updateId))) return 'too_late';
    } else {
      await games.decide(guildId, catalogueIdOf(card), null);
      onMatchesChanged(guildId);
    }
    if (!(await updates.reopen(updateId))) return 'too_late';
    await updates.savePayload(updateId, payload);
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
    return this.d.lifecycle.archive(game, {
      kind: 'remove_unused',
      by: 'person',
      payload: { undoOf: updateId },
    });
  }
}

const isArchive = (game: GuildGameRow | undefined): boolean =>
  game?.state === 'archived' || game?.state === 'archiving';

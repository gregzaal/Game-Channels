import {
  MEMBERSHIP_SOURCES,
  planQuiet,
  planRestoreAccess,
  preArchiveSchema,
  proveUnused,
  READ_ONLY,
  serialisePreArchive,
  settableBits,
  UNUSED_CHECK_MESSAGES,
  type GuildGameChange,
  type GuildGameRow,
  type NewOperation,
  type OperationRow,
  type OverwriteChange,
  type PreArchive,
} from '@game-channels/core';
import { z } from 'zod';
import { mdName } from '../../ui/text.js';
import { noteCopy, noteView } from '../../ui/views/updates.js';
import { hasRoleAccess, placeOf, type AccessWriter } from './access.js';
import { subjects, type Cards } from './cards.js';
import type { GamesContext } from './context.js';
import { MAX_REPLANS, planSchema } from './createChannel.js';
import { DiscordRefusedError, type ChannelInfo, type Failure } from './discordActions.js';
import type { OperationEngine, OperationRunner, StepResult } from './engine.js';
import type { PermissionCheck } from './permissions.js';
import type { Placement } from './placement.js';
import type { Players } from './players.js';
import type { Suggestions } from './suggestions.js';
import { deleteRole, roleProgressSchema, type RoleWork } from './roles.js';
import type { Threads } from './threads.js';

const GATE_MS = 15_000;

/** What every game that lost its channel has in common. */
export const WITHOUT_CHANNEL = {
  channelId: null,
  channelName: null,
  parentId: null,
  threadId: null,
  accessMode: 'direct',
  preArchive: null,
  archivedAt: null,
  keepArchive: false,
  placedBy: 'bot',
  introMessageId: null,
  introHash: null,
  // Or the next channel could be made as open as this one was.
  hiddenFrom: null,
} satisfies GuildGameChange;

export function preArchiveOf(game: Pick<GuildGameRow, 'preArchive'>): PreArchive | null {
  const parsed = preArchiveSchema.safeParse(game.preArchive);
  return parsed.success ? parsed.data : null;
}

/**
 * What an archived game becomes when its channel is gone. One that only went quiet comes
 * back when people play it again. One that a person archived doesn't.
 */
export const stateWithoutArchive = (game: GuildGameRow): 'dormant' | 'removed' =>
  preArchiveOf(game)?.by === 'quiet' ? 'dormant' : 'removed';

/** Whether `@everyone` is kept from writing in a channel in every way the bot can. */
export function isReadOnly(guildId: string, channel: ChannelInfo, botPermissions: bigint): boolean {
  const bits = READ_ONLY & settableBits(botPermissions);
  const everyone = channel.overwrites.find((o) => o.id === guildId);
  return bits !== 0n && ((everyone?.deny ?? 0n) & bits) === bits;
}

type GameKey = Pick<GuildGameRow, 'id' | 'guildId'>;

/** Records that a game goes to the archive, or comes back. Each together with its work. */
export class Lifecycle {
  constructor(
    private readonly ctx: GamesContext,
    private readonly engine: OperationEngine,
  ) {}

  /** Returns false when the game isn't active any more, or this was recorded before. */
  archive(
    game: GameKey,
    input: {
      kind?: 'archive' | 'remove_unused';
      by: 'quiet' | 'person';
      key?: string;
      payload?: Record<string, unknown>;
    },
  ): Promise<boolean> {
    const { kind = 'archive', by, key, payload } = input;
    const op = this.operation(game, kind, 'begin', { by, ...payload }, key);
    return this.go(game, ['active', 'restoring'], { state: 'archiving' }, [op]);
  }

  /** Also stops an archive that is still under way. */
  restore(
    game: GameKey,
    input: {
      by: 'auto' | 'person';
      week?: number;
      change?: GuildGameChange;
      payload?: Record<string, unknown>;
    },
  ): Promise<boolean> {
    const { change, payload, ...rest } = input;
    const op = this.operation(game, 'restore', 'open', { ...rest, ...payload });
    return this.go(game, ['archived', 'archiving'], { ...change, state: 'restoring' }, [op]);
  }

  /** From now on nothing leads to the game. Its channel and role go next. */
  async startDelete(game: GameKey): Promise<void> {
    const { games, onMatchesChanged } = this.ctx.deps;
    const op = this.operation(game, 'delete', 'delete', {}, `delete:${game.id}`);
    await games.startDelete(game.id, op);
    onMatchesChanged(game.guildId);
    this.ctx.changed(game.guildId);
    this.engine.wake(game.guildId);
  }

  operation(
    { id, guildId }: GameKey,
    kind: NewOperation['kind'],
    step: string,
    payload: Record<string, unknown>,
    key?: string,
  ): NewOperation {
    const createdAt = this.ctx.now();
    const idempotencyKey = key ?? `${kind}:${id}:${createdAt.toISOString()}`;
    return { guildId, guildGameId: id, kind, step, payload, idempotencyKey, createdAt };
  }

  private async go(
    { id, guildId }: GameKey,
    from: readonly GuildGameRow['state'][],
    change: GuildGameChange,
    work: readonly NewOperation[],
  ): Promise<boolean> {
    if (!(await this.ctx.deps.games.transition(id, from, change, work))) return false;
    this.ctx.changed(guildId);
    this.engine.wake(guildId);
    return true;
  }
}

const roomSchema = z.object({
  plan: planSchema.optional(),
  at: z.number().default(0),
  tried: z.boolean().default(false),
  replans: z.number().default(0),
  /** It stays in the category it is in. */
  stay: z.boolean().default(false),
});
type Room = z.output<typeof roomSchema>;

export interface LifecycleDeps {
  ctx: GamesContext;
  cards: Cards;
  permissions: PermissionCheck;
  access: AccessWriter;
  placement: Placement;
  archives: Placement;
  roles: RoleWork;
  threads: Threads;
  players: Players;
  lifecycle: Lifecycle;
  suggestions: Suggestions;
  onGone: (game: GuildGameRow) => Promise<void>;
}

/** What archiving and restoring have in common: finding the channel a category. */
abstract class Mover implements OperationRunner {
  constructor(protected readonly d: LifecycleDeps) {}

  abstract run(op: OperationRow): Promise<StepResult>;
  abstract onFailed(op: OperationRow, reason: string): Promise<void>;

  protected gameOf(op: OperationRow): Promise<GuildGameRow | undefined> {
    const { games } = this.d.ctx.deps;
    return op.guildGameId === null
      ? Promise.resolve(undefined)
      : games.get(op.guildId, op.guildGameId);
  }

  protected async notReady(guildId: string): Promise<StepResult | null> {
    const hold = await this.d.permissions.hold(guildId);
    if (hold) return hold;
    return this.d.ctx.deps.discord.cachedChannels(guildId)
      ? null
      : { kind: 'wait', reason: 'server unavailable', ms: GATE_MS };
  }

  /** One turn of making room. Undefined when there is nothing left to do for it. */
  protected async makeRoom(
    op: OperationRow,
    game: GuildGameRow,
    placement: Placement,
    room: Room,
    save: (change: Partial<Room>) => Promise<void>,
  ): Promise<Partial<Room> | undefined> {
    if (room.stay) return undefined;
    if (!room.plan) {
      const layout = await placement.read(game.guildId);
      const { ordinal, steps, onHold, noRoom } = await placement.plan(layout);
      if (onHold || noRoom) return { stay: true };
      return { plan: { ordinal, steps }, at: 0, tried: false };
    }
    const step = room.plan.steps[room.at];
    if (!step) return undefined;
    if (!room.tried) await save({ tried: true });
    const result = await placement.run(game.guildId, step, op.createdAt, room.tried);
    if (result.ok) return { at: room.at + 1, tried: false };
    if (result.failure.kind !== 'limit') throw new DiscordRefusedError(result.failure);
    return this.replan(room);
  }

  /** After Discord refused the move. A full category is worth another look. */
  protected afterMove(room: Room, failure: Failure): Partial<Room> {
    const full = failure.kind === 'limit' && failure.limit === 'category';
    return full ? this.replan(room) : { stay: true };
  }

  private replan(room: Room): Partial<Room> {
    if (room.replans >= MAX_REPLANS) return { stay: true };
    return { plan: undefined, at: 0, tried: false, replans: room.replans + 1 } as Partial<Room>;
  }

  protected async categoryFor(
    game: GuildGameRow,
    placement: Placement,
    { plan, stay }: Room,
  ): Promise<string | undefined> {
    return stay || !plan ? undefined : placement.categoryId(game.guildId, plan.ordinal);
  }
}

/** What Undo in /managegame goes by. Kept, because saving a step replaces the payload. */
const undoFields = {
  undo: z.boolean().optional(),
  merged: z.boolean().optional(),
};

const archiveSchema = roomSchema.extend({
  ...undoFields,
  /** `quiet` is the rule. `person` includes a merge. */
  by: z.enum(['quiet', 'person']),
  role: roleProgressSchema.optional(),
  /** Its channel can't be proven unused, so it is archived like any other. */
  keep: z.boolean().default(false),
  /** Nobody can write in the channel any more. */
  locked: z.boolean().default(false),
  /** Undo of the suggestion that made the channel. Unless it is unused, it comes back. */
  undoOf: z.number().optional(),
});
type ArchivePayload = z.output<typeof archiveSchema>;

/**
 * `archive` and `remove_unused`: `begin`, `demote` for a game with a role of the bot's,
 * `save`, then `lock` and `prove` for a channel that may be unused, then `room`, `close` and
 * `after`.
 *
 * Locking comes before every look at what is in the channel, so nobody can write between
 * the look and what follows from it. A proven channel is deleted in the same turn.
 */
export class ArchiveChannel extends Mover {
  async run(op: OperationRow): Promise<StepResult> {
    const { ctx, roles, access, archives } = this.d;
    const { games, discord, operations } = ctx.deps;
    const game = await this.gameOf(op);
    if (!game) return { kind: 'cancelled', reason: 'the game is gone' };
    const payload = archiveSchema.parse(op.payload);
    // Also when it stopped between saving `archived` and saving the next step.
    if (game.state === 'archived') return this.after(game, payload);
    if (game.state !== 'archiving') return { kind: 'cancelled', reason: `it is ${game.state}` };
    const wait = await this.notReady(op.guildId);
    if (wait) return wait;
    const next = (step: string, change: Partial<ArchivePayload> = {}): StepResult => ({
      kind: 'next',
      step,
      payload: { ...payload, ...change },
    });

    switch (op.step) {
      case 'begin': {
        if (payload.by === 'quiet' && !(await this.stillQuiet(game))) {
          await games.update(game.id, { state: 'active' });
          ctx.changed(op.guildId);
          return { kind: 'cancelled', reason: 'it is not quiet any more' };
        }
        if (game.accessMode === 'thread') return this.closeThread(game, payload);
        return next(hasRoleAccess(game) && game.roleBy === 'bot' ? 'demote' : 'save');
      }
      case 'demote': {
        const turn = await roles.demote(game, payload.role ?? roleProgressSchema.parse({}));
        if (turn.kind === 'more') return next('demote', { role: turn.progress });
        if (turn.kind === 'gone') return this.lost(game, payload);
        // An archive this large keeps its role.
        return next('save', { keep: payload.keep || turn.kind === 'too_many' });
      }
      case 'save': {
        const fresh = await discord.getChannel(game.guildId, game.channelId!);
        if (!fresh.ok && fresh.failure.kind === 'missing') return this.lost(game, payload);
        if (!fresh.ok || fresh.value.hidden) return { kind: 'failed', reason: 'forbidden' };
        await this.save(game, payload.by, fresh.value);
        return next(op.kind === 'remove_unused' && !payload.keep ? 'lock' : 'room');
      }
      case 'lock': {
        const result = await access.write(game, { lock: true }, { reason: 'Quiet for a while' });
        if (!result.ok) return this.refused(game, payload, result.failure);
        return result.more ? next('lock') : next('prove', { locked: true });
      }
      case 'prove': {
        const verdict = await this.look(game);
        if (verdict === 'gone') return this.lost(game, payload);
        if (verdict !== 'unused') {
          if (payload.undoOf === undefined) return next('room', { keep: true });
          await this.keepSuggested(game, payload.undoOf);
          return { kind: 'cancelled', reason: verdict };
        }
        const deleted = await discord.deleteChannel(game.guildId, game.channelId!, 'Never used');
        if (!deleted.ok) return this.refused(game, payload, deleted.failure);
        return this.lost(game, payload);
      }
      case 'room': {
        const room = await this.makeRoom(op, game, archives, payload, (change) =>
          operations.savePayload(op.id, { ...payload, ...change }),
        );
        return room ? next('room', room) : next('close');
      }
      case 'close': {
        const parentId = await this.categoryFor(game, archives, payload);
        const result = await access.write(
          game,
          { lock: true },
          { reason: 'Archived', ...(parentId ? { parentId } : {}) },
        );
        if (!result.ok) {
          // It may be the move that Discord refuses, and the lock is what matters.
          return parentId && result.failure.kind !== 'missing'
            ? next('room', this.afterMove(payload, result.failure))
            : this.refused(game, payload, result.failure);
        }
        if (result.more) return next('close');
        await games.update(game.id, {
          state: 'archived',
          archivedAt: ctx.now(),
          // Where it is from now on is the bot's choice, and `save` kept whose it was.
          ...(parentId ? { parentId, placedBy: 'bot' } : {}),
        });
        return next('after');
      }
      default:
        return { kind: 'failed', reason: `unknown step ${op.step}` };
    }
  }

  /** Keeps how the channel was, unless an archive that was cut short kept that already. */
  private async save(
    game: GuildGameRow,
    by: ArchivePayload['by'],
    channel: ChannelInfo | null,
  ): Promise<void> {
    const before = preArchiveOf(game);
    await this.d.ctx.deps.games.update(game.id, {
      preArchive: serialisePreArchive({
        by,
        categoryId: before ? before.categoryId : (channel?.parentId ?? null),
        placedBy: before ? before.placedBy : game.placedBy,
        // Restoring needs no other, and those of people would outlive their stay in the server.
        overwrites: (before ?? channel)?.overwrites.filter((o) => o.id === game.guildId) ?? [],
      }),
    });
  }

  /** Hours may have passed since it was planned. */
  private async stillQuiet(game: GuildGameRow): Promise<boolean> {
    const { ctx } = this.d;
    const { enabled, quietDays } = await ctx.settings(game.guildId);
    if (!enabled || !game.channelId) return false;
    const fresh = await ctx.deps.discord.getChannel(game.guildId, game.channelId);
    // Someone deleted it, which `save` finds as well.
    if (!fresh.ok) return fresh.failure.kind === 'missing';
    const { actions } = planQuiet(
      [
        {
          ...game,
          guildGameId: game.id,
          state: 'active',
          channelId: game.channelId,
          lastMessageId: fresh.value.lastMessageId,
        },
      ],
      { quietDays, doneToday: 0, now: ctx.now() },
    );
    return actions.length > 0;
  }

  /**
   * `unused`, `gone`, or why it can't be deleted. Reads everything after the lock, and
   * whatever can't be read counts as used.
   */
  private async look(game: GuildGameRow): Promise<string> {
    const { ctx } = this.d;
    const { discord } = ctx.deps;
    const { guildId } = game;
    const channelId = game.channelId!;
    const fresh = await discord.getChannel(guildId, channelId);
    if (!fresh.ok && fresh.failure.kind === 'missing') return 'gone';
    if (!fresh.ok || fresh.value.hidden) return 'read_failed';
    const messages = await discord.recentMessages(guildId, channelId, UNUSED_CHECK_MESSAGES);
    const threads = await discord.threadsIn(guildId, channelId);
    const verdict = proveUnused({
      source: game.source,
      botId: discord.botId,
      readOnlyFirst: isReadOnly(guildId, fresh.value, discord.botPermissions(guildId) ?? 0n),
      lastMessageId: fresh.value.lastMessageId,
      messages: messages.ok ? messages.value : null,
      threads: threads.ok ? threads.value.length : null,
    });
    if (!verdict.unused) return verdict.reason;
    // The very last thing before it is deleted.
    const { keepUnused, hold, paused } = await ctx.freshPolicy();
    return keepUnused || hold || paused ? 'switched_off' : 'unused';
  }

  /** Undo came too late: someone used the channel in the last moment. */
  private async keepSuggested(game: GuildGameRow, updateId: number): Promise<void> {
    const { ctx, cards, lifecycle } = this.d;
    const card = await ctx.deps.updates.get(game.guildId, updateId);
    if (card?.state === 'open') {
      const text = `<#${placeOf(game)}> stays, because someone has used it. /managegame can archive or delete it.`;
      await cards.close(card, 'accepted', null, text);
    }
    await lifecycle.restore(game, { by: 'person' });
  }

  /** The channel doesn't exist any more, whoever deleted it. */
  private async lost(game: GuildGameRow, payload: ArchivePayload): Promise<StepResult> {
    const { ctx, placement } = this.d;
    const { games, updates, onMatchesChanged } = ctx.deps;
    if (payload.undoOf === undefined) {
      const state = payload.by === 'quiet' ? 'dormant' : 'removed';
      await games.update(game.id, { ...WITHOUT_CHANNEL, state });
      await dropRole(ctx, game);
    } else {
      await updates.reopen(payload.undoOf);
      await games.remove(game.id);
      onMatchesChanged(game.guildId);
    }
    ctx.changed(game.guildId);
    await placement.tidy(game.guildId);
    return { kind: 'done' };
  }

  private async closeThread(game: GuildGameRow, payload: ArchivePayload): Promise<StepResult> {
    const { ctx, threads } = this.d;
    await this.save(game, payload.by, null);
    const closed = await threads.close(game.guildId, game.threadId!, 'Archived');
    if (!closed.ok) return this.refused(game, payload, closed.failure);
    await ctx.deps.games.update(game.id, { state: 'archived', archivedAt: ctx.now() });
    return { kind: 'next', step: 'after', payload: { ...payload, stay: true } };
  }

  private async after(game: GuildGameRow, payload: ArchivePayload): Promise<StepResult> {
    const { ctx, cards, placement, archives } = this.d;
    const { guildId } = game;
    await cards.solved(guildId, subjects.full(game.id));
    if (payload.plan && !payload.stay) {
      const placed = await archives.place(guildId, game.channelId!);
      if (!placed.ok) {
        ctx.deps.logger.warn({ guildId, failure: placed.failure }, 'could not put a channel last');
      }
    }
    await placement.tidy(guildId);
    ctx.changed(guildId);
    return { kind: 'done' };
  }

  private async refused(
    game: GuildGameRow,
    payload: ArchivePayload,
    failure: Failure,
  ): Promise<StepResult> {
    if (failure.kind === 'missing') return this.lost(game, payload);
    return { kind: 'failed', reason: failure.kind };
  }

  async onFailed(op: OperationRow, reason: string): Promise<void> {
    const { ctx, cards } = this.d;
    const { games } = ctx.deps;
    const game = await this.gameOf(op);
    if (game?.state !== 'archiving') return;
    if (happened(op, 'locked')) {
      // Nobody can write in it, so it is an archive that only stands in the wrong place.
      await games.update(game.id, { state: 'archived', archivedAt: ctx.now() });
    } else {
      await cards.problem({
        guildId: op.guildId,
        subject: subjects.game(game.id),
        text: `<#${placeOf(game)}> could not be archived. ${advice(reason, 'archive')}`,
      });
      await games.update(game.id, { state: 'active', preArchive: null });
    }
    ctx.changed(op.guildId);
  }
}

/** What a payload says happened. It may be one that nobody can read. */
const happened = (op: OperationRow, what: string): boolean =>
  (op.payload as Record<string, unknown> | null)?.[what] === true;

const advice = (reason: string, again: string): string =>
  reason === 'forbidden'
    ? `Give the bot **Manage Channels** and **Manage Permissions** there, then ${again} it again with /managegame.`
    : `Discord refused it. You can ${again} it again with /managegame.`;

const restoreSchema = roomSchema.extend({
  ...undoFields,
  /** `auto` when enough people played it again. */
  by: z.enum(['auto', 'person']),
  week: z.number().default(0),
  /**
   * The category it came from, where null is none at all. Null as a whole when it can't go
   * back there, and missing until that is known.
   */
  home: z.object({ id: z.string().nullable() }).nullable().optional(),
  /** People can use the channel again. */
  opened: z.boolean().default(false),
});
type RestorePayload = z.output<typeof restoreSchema>;

/**
 * `restore`: `open`, `room`, `move`, `after`, and `asked` and `ready` for those who asked for
 * it. People can write again before it moves. It goes back where it came from, and like a new
 * channel when that category is gone or full.
 */
export class RestoreChannel extends Mover {
  async run(op: OperationRow): Promise<StepResult> {
    const { ctx, access, placement, threads } = this.d;
    const game = await this.gameOf(op);
    if (!game) return { kind: 'cancelled', reason: 'the game is gone' };
    const payload = restoreSchema.parse(op.payload);
    if (op.step === 'asked' && game.state === 'active') return this.asked(game, payload);
    if (op.step === 'ready') {
      if (game.state === 'active') await this.d.suggestions.ready(game, true);
      return { kind: 'done' };
    }
    // Also when it stopped between saving `active` and saving the next step.
    if (game.state === 'active') return this.after(game, payload);
    if (game.state !== 'restoring') return { kind: 'cancelled', reason: `it is ${game.state}` };
    const wait = await this.notReady(op.guildId);
    if (wait) return wait;
    const next = (step: string, change: Partial<RestorePayload> = {}): StepResult => ({
      kind: 'next',
      step,
      payload: { ...payload, ...change },
    });
    const reason = 'Back from the archive';

    switch (op.step) {
      case 'open': {
        await ctx.deps.requests.addAsked(op.guildId, game.id);
        if (game.accessMode === 'thread') {
          const opened = await threads.reopen(op.guildId, game.threadId!, reason);
          if (!opened.ok) return this.refused(game, opened.failure);
          return this.finish(game, { ...payload, stay: true });
        }
        const change = await this.reopening(game);
        if (!change.ok) return this.refused(game, change.failure);
        const result = await access.write(game, change.value, { reason });
        if (!result.ok) return this.refused(game, result.failure);
        return result.more ? next('open') : next('room', { opened: true });
      }
      case 'room': {
        // The channel stays in the archive until the hold is over. People can use it there.
        const stay = payload.stay || (await ctx.policy()).hold;
        if (!stay && payload.home === undefined) return next('room', await this.findHome(game));
        if (!stay && payload.home) return next('move');
        const room = await this.makeRoom(op, game, placement, { ...payload, stay }, (change) =>
          ctx.deps.operations.savePayload(op.id, { ...payload, ...change }),
        );
        return room ? next('room', room) : next('move', { stay });
      }
      case 'move': {
        const { home, stay } = payload;
        const back = !stay && home ? home : null;
        const parentId = back ? back.id : await this.categoryFor(game, placement, payload);
        if (parentId === undefined) return this.finish(game, payload);
        const result = await access.write(game, {}, { parentId, reason });
        if (!result.ok) {
          if (result.failure.kind === 'missing') return this.refused(game, result.failure);
          return next('room', back ? { home: null } : this.afterMove(payload, result.failure));
        }
        if (result.more) return next('move');
        const byPerson = game.placedBy === 'person' || preArchiveOf(game)?.placedBy === 'person';
        const placedBy = back && byPerson ? 'person' : 'bot';
        return this.finish({ ...game, parentId, placedBy }, payload);
      }
      default:
        return { kind: 'failed', reason: `unknown step ${op.step}` };
    }
  }

  /** Where it came from. Whatever isn't in the archive has a place already, and stays there. */
  private async findHome(game: GuildGameRow): Promise<Pick<RestorePayload, 'home' | 'stay'>> {
    const { ctx, archives } = this.d;
    const { discord } = ctx.deps;
    const { guildId } = game;
    const { channels, resources } = await archives.read(guildId);
    const isArchive = (id: string | null) => resources.some((r) => r.discordId === id);
    // Fresh, because the cache may not know yet that the bot has just moved it.
    const channel = await discord.getChannel(guildId, game.channelId!);
    const now = channel.ok ? channel.value.parentId : game.parentId;
    // Without any category, the one for archives was deleted, unless a person chose that.
    const isChosen = now !== null || (game.placedBy === 'person' && game.parentId === null);
    if (!isArchive(now) && isChosen) {
      return { home: null, stay: true };
    }
    const none = { home: null, stay: false };
    const saved = preArchiveOf(game);
    if (!saved || isArchive(saved.categoryId)) return none;
    const { categoryId } = saved;
    if (categoryId === null) {
      return saved.placedBy === 'person' ? { home: { id: null }, stay: false } : none;
    }
    const category = await discord.getChannel(guildId, categoryId);
    if (!category.ok || category.value.hidden) return none;
    const inIt = channels.filter((c) => c.parentId === categoryId).length;
    const { limits } = await ctx.policy();
    return inIt < limits.categorySize ? { home: { id: categoryId }, stay: false } : none;
  }

  /** Gives back what archiving took. Whoever was let in by hand meanwhile stays. */
  private async reopening(
    game: GuildGameRow,
  ): Promise<{ ok: true; value: OverwriteChange } | { ok: false; failure: Failure }> {
    const { ctx, access } = this.d;
    const { discord, memberships } = ctx.deps;
    const fresh = await discord.getChannel(game.guildId, game.channelId!);
    if (!fresh.ok) return fresh;
    if (fresh.value.hidden) return { ok: false, failure: { kind: 'forbidden' } };
    const own = access.ownEntries(fresh.value.overwrites);
    const known = new Set((await memberships.ofGame(game.id)).map((r) => r.userId));
    const strangers = [...own].filter((id) => !known.has(id));
    if (strangers.length > 0) {
      const people = ctx.members(game.guildId, strangers);
      const found = strangers.filter((id) => people.get(id)?.bot === false);
      await memberships.set(game.guildId, game.id, found, 'joined', 'found');
      for (const id of strangers) if (people.get(id)?.bot) own.delete(id);
    }
    const saved = preArchiveOf(game);
    const change = planRestoreAccess({
      saved,
      members: (await memberships.ofGame(game.id))
        .filter((r) => r.state === 'joining' || r.state === 'joined')
        .map((r) => r.userId),
      ownEntries: own,
      roleId: hasRoleAccess(game) ? game.roleId : null,
    });
    // Nothing saved means that archiving stopped before it took anything.
    if (!saved) delete change.unlock;
    return { ok: true, value: change };
  }

  private async finish(game: GuildGameRow, payload: RestorePayload): Promise<StepResult> {
    await this.reopened(game);
    return { kind: 'next', step: 'after', payload };
  }

  private async reopened(game: GuildGameRow): Promise<void> {
    await this.d.ctx.deps.games.update(game.id, {
      state: 'active',
      parentId: game.parentId,
      placedBy: game.placedBy,
      preArchive: null,
      archivedAt: null,
      keepArchive: false,
    });
  }

  private async after(game: GuildGameRow, payload: RestorePayload): Promise<StepResult> {
    const { ctx, cards, placement, archives, players } = this.d;
    const { memberships, logger } = ctx.deps;
    const { guildId } = game;
    if ((payload.plan || payload.home) && !payload.stay) {
      const placed = await placement.place(guildId, game.channelId!);
      if (!placed.ok) logger.warn({ guildId, failure: placed.failure }, 'could not put it last');
    }
    await archives.tidy(guildId);
    await cards.solved(guildId, subjects.game(game.id));
    const seen = await memberships.playersToAdd(guildId, ctx.now(), game.id);
    await players.add(
      game,
      seen.map((p) => p.userId),
    );
    if (payload.by === 'auto') {
      const text = noteCopy.back(placeOf(game) ?? '', payload.week);
      await cards.note(guildId, noteView({ text, manageGameId: game.id }));
    }
    ctx.changed(guildId);
    return { kind: 'next', step: 'asked', payload };
  }

  /** They have to be in it before they are told, a few in each turn. */
  private async asked(game: GuildGameRow, payload: RestorePayload): Promise<StepResult> {
    const { ctx, access, cards } = this.d;
    await ctx.deps.requests.addAsked(game.guildId, game.id);
    const result = await access.sync(game);
    if (!result.ok) {
      if (result.failure.kind === 'missing') return this.refused(game, result.failure);
      if (result.failure.kind !== 'limit') throw new DiscordRefusedError(result.failure);
      await cards.full(game);
    }
    ctx.changed(game.guildId);
    const more = result.ok && result.more;
    return { kind: 'next', step: more ? 'asked' : 'ready', payload };
  }

  private async refused(game: GuildGameRow, failure: Failure): Promise<StepResult> {
    if (failure.kind !== 'missing') return { kind: 'failed', reason: failure.kind };
    await this.d.onGone(game);
    return { kind: 'cancelled', reason: 'the channel was deleted' };
  }

  async onFailed(op: OperationRow, reason: string): Promise<void> {
    const { ctx, cards } = this.d;
    const game = await this.gameOf(op);
    if (game?.state !== 'restoring') return;
    if (happened(op, 'opened')) {
      // People can use it, and only its place is wrong. The daily pass moves it.
      await this.reopened(game);
    } else {
      await cards.problem({
        guildId: op.guildId,
        subject: subjects.game(game.id),
        text: `<#${placeOf(game)}> could not be brought back. ${advice(reason, 'restore')}`,
      });
      const archivedAt = game.archivedAt ?? ctx.now();
      await ctx.deps.games.update(game.id, { state: 'archived', archivedAt });
    }
    ctx.changed(op.guildId);
  }
}

/** `delete`: the channel, the bot's role for it, and then the record. A person confirmed it. */
export class DeleteGame implements OperationRunner {
  constructor(
    private readonly d: Pick<LifecycleDeps, 'ctx' | 'cards' | 'placement' | 'archives'>,
  ) {}

  private gameOf(op: OperationRow): Promise<GuildGameRow | undefined> {
    return op.guildGameId === null
      ? Promise.resolve(undefined)
      : this.d.ctx.deps.games.get(op.guildId, op.guildGameId);
  }

  async run(op: OperationRow): Promise<StepResult> {
    const { ctx, placement, archives } = this.d;
    const { games, discord } = ctx.deps;
    const { guildId } = op;
    const game = await this.gameOf(op);
    // Someone added it again meanwhile, so they want it.
    if (game?.state !== 'removed') return { kind: 'cancelled', reason: 'it is not to be deleted' };
    const place = placeOf(game);
    if (place) {
      const result = await discord.deleteChannel(guildId, place, 'Deleted by an admin');
      if (!result.ok && result.failure.kind !== 'missing') {
        return { kind: 'failed', reason: result.failure.kind };
      }
    }
    await deleteRole(ctx, game);
    await games.remove(game.id);
    ctx.changed(guildId);
    if (discord.cachedChannels(guildId)) {
      for (const area of [placement, archives]) await area.tidy(guildId);
    }
    return { kind: 'done' };
  }

  async onFailed(op: OperationRow): Promise<void> {
    const { ctx, cards } = this.d;
    const game = await this.gameOf(op);
    if (game?.state !== 'removed') return;
    const text = `<#${placeOf(game)}> could not be deleted, so please delete it yourself. It is not managed any more.`;
    await cards.note(op.guildId, noteView({ text }));
    await ctx.deps.games.remove(game.id);
    ctx.changed(op.guildId);
  }
}

/**
 * Deletes the role of a game that lost its channel for good, which has to be saved already.
 * The regular pass tries again when this doesn't get to its end.
 */
export async function dropRole(ctx: GamesContext, game: GuildGameRow): Promise<void> {
  if (!game.roleId || game.roleBy !== 'bot') return;
  // On hold, the old bot could still need it.
  if (game.source === 'import' && (await ctx.policy()).hold) return;
  await deleteRole(ctx, game);
  await ctx.deps.games.update(game.id, { roleId: null });
}

const people = z.array(z.object({ userId: z.string(), source: z.enum(MEMBERSHIP_SOURCES) }));
export const mergeSchema = z.object({
  intoId: z.number(),
  /** Catalogue games that moved with it. */
  moved: z.array(z.number()).default([]),
  plan: z.object({ join: people, markLeft: people }).default({ join: [], markLeft: [] }),
  /** The merge archived it, so Undo brings it back. */
  archived: z.boolean().default(false),
  /** What becomes of its channel. */
  old: z.enum(['archive', 'delete']).default('archive'),
  undone: z.boolean().default(false),
  /** People to forget once they are off the other game again. */
  forget: z.array(z.string()).default([]),
});

/**
 * `merge`: lets the people of one game into the other. `undo` takes them out again.
 *
 * The merged channel is only deleted when all of them are in. Otherwise it is archived.
 */
export class MergeGames implements OperationRunner {
  constructor(
    private readonly d: Pick<
      LifecycleDeps,
      'ctx' | 'cards' | 'permissions' | 'access' | 'lifecycle'
    >,
  ) {}

  async run(op: OperationRow): Promise<StepResult> {
    const { ctx, access, cards, permissions } = this.d;
    const { games, memberships } = ctx.deps;
    const payload = mergeSchema.parse(op.payload);
    const into = await games.get(op.guildId, payload.intoId);
    if (!into || !['active', 'archived'].includes(into.state)) {
      await this.keep(op);
      return { kind: 'cancelled', reason: 'the other game has no channel' };
    }
    const hold = await permissions.hold(op.guildId);
    if (hold) return hold;
    const result = await access.sync(into);
    if (result.ok && result.more) return { kind: 'next', step: op.step, payload };
    if (!result.ok) {
      if (result.failure.kind !== 'limit') throw new DiscordRefusedError(result.failure);
      // Whoever still waits is tried again once a day.
      await cards.full(into);
    }
    if (op.step === 'undo') await memberships.forgetLeft(into.id, payload.forget);
    else await this.close(op, into);
    ctx.changed(op.guildId);
    return { kind: 'done' };
  }

  /** What becomes of the merged channel, once everyone who fits is in the other one. */
  private async close(op: OperationRow, into: GuildGameRow): Promise<void> {
    const { ctx, cards, lifecycle } = this.d;
    const { games, memberships } = ctx.deps;
    const { plan, old } = mergeSchema.parse(op.payload);
    const from = op.guildGameId && (await games.get(op.guildId, op.guildGameId));
    if (!from || from.state === 'removed') return;
    const moved = new Set(plan.join.map((p) => p.userId));
    const left = (await memberships.ofGame(into.id))
      .filter((r) => r.state === 'joining' && moved.has(r.userId))
      .map((r) => r.userId);
    if (left.length === 0) {
      if (old === 'delete') await lifecycle.startDelete(from);
      return;
    }
    await this.keep(op);
    const text = noteCopy.leftBehind(placeOf(into) ?? '', placeOf(from) ?? '', left, old);
    await cards.note(op.guildId, noteView({ text, manageGameId: into.id }));
  }

  /** Archives a channel that was to be deleted, because someone may have nothing else. */
  private async keep(op: OperationRow): Promise<void> {
    const { ctx, lifecycle } = this.d;
    if ((op.payload as { old?: unknown } | null)?.old !== 'delete') return;
    const from = op.guildGameId && (await ctx.deps.games.get(op.guildId, op.guildGameId));
    if (from) await lifecycle.archive(from, { by: 'person', payload: { merged: true } });
  }

  /** The people are recorded, so the reconciler goes on by itself. */
  async onFailed(op: OperationRow, reason: string): Promise<void> {
    if (op.step !== 'undo') await this.keep(op);
    this.d.ctx.deps.logger.error({ guildId: op.guildId, reason }, 'could not finish a merge');
  }
}

/** For cards about a game with or without a channel. */
export const nameOf = (game: GuildGameRow): string =>
  placeOf(game) ? `<#${placeOf(game)}>` : `**${mdName(game.name)}**`;

import {
  DELETE_NOTICE_DAYS,
  planArchiveDeletion,
  shouldSuggestArchiveDeletion,
  snowflakeTime,
  type ArchivedGame,
  type GuildGameRow,
  type GuildSettings,
  type OperationRow,
  type UpdateRow,
} from '@game-channels/core';
import { z } from 'zod';
import { ids } from '../../ui/ids.js';
import {
  deleteNoticeView,
  NOTICE_GAMES,
  noteView,
  type DeleteNoticeInput,
} from '../../ui/views/updates.js';
import type { Cards } from './cards.js';
import type { GamesContext } from './context.js';
import { markOf } from './discordActions.js';
import type { OperationEngine, OperationRunner, StepResult } from './engine.js';
import { isReadOnly, stateWithoutArchive, WITHOUT_CHANNEL } from './lifecycle.js';
import type { PermissionCheck } from './permissions.js';
import type { Placement } from './placement.js';
import { deleteRole } from './roles.js';

const DAY_MS = 86_400_000;
/** Far more than can matter: each names up to 25 games, and there is one a day at most. */
const NOTICES = 200;

const noticeSchema = z
  .object({
    deleteOn: z.string().datetime(),
    games: z.array(z.object({ id: z.number(), name: z.string(), channelId: z.string() })),
  })
  .passthrough();

/** An archive with a channel. The only thing this file ever deletes. */
type Archive = GuildGameRow & { channelId: string; archivedAt: Date };
const isArchive = (g: GuildGameRow | undefined): g is Archive =>
  g?.state === 'archived' &&
  g.channelId !== null &&
  g.archivedAt !== null &&
  g.accessMode !== 'thread';

/**
 * Deletes old archives where a server chose that. This is the only thing in the bot that
 * deletes what people wrote without a person confirming each channel, so:
 *
 * - An archive has to be named in a notice that was really posted, at least 30 days before,
 *   since it was archived and since the setting was last changed.
 * - Everything is read again right before each deletion, the runtime flag and the setting
 *   last. Whatever can't be read, or is in any way different from how the archive was left,
 *   means that it stays.
 * - Keep, restoring it, writing in it, moving it and renaming it each keep it.
 */
export class Purge implements OperationRunner {
  constructor(
    private readonly d: {
      ctx: GamesContext;
      engine: OperationEngine;
      cards: Cards;
      permissions: PermissionCheck;
      archives: Placement;
    },
  ) {}

  /** The setting as it is in the database now. Null while nothing may be deleted. */
  private async allowed(
    guildId: string,
  ): Promise<{ afterDays: number; setAt: Date; settings: GuildSettings } | null> {
    const { ctx } = this.d;
    const { keepArchives, hold, paused } = await ctx.freshPolicy();
    if (keepArchives || hold || paused) return null;
    const { before: settings } = await ctx.deps.changeSettings.change(guildId, () => null);
    const { enabled, deleteArchivedAfterDays, deleteArchivedSetAt } = settings;
    if (!enabled || deleteArchivedAfterDays === null || !deleteArchivedSetAt) return null;
    return { afterDays: deleteArchivedAfterDays, setAt: new Date(deleteArchivedSetAt), settings };
  }

  /** When an archive was last announced, as it is now. */
  private noticeOf(game: Archive, notices: readonly UpdateRow[]): UpdateRow | undefined {
    return notices.find((notice) => {
      if (notice.kind !== 'delete_notice' || notice.state !== 'info' || !notice.messageId) {
        return false;
      }
      const payload = noticeSchema.safeParse(notice.payload);
      return (
        payload.success &&
        payload.data.games.some((g) => g.id === game.id && g.channelId === game.channelId) &&
        // The message's own time. Nobody can have seen it before that.
        snowflakeTime(notice.messageId) > game.archivedAt
      );
    });
  }

  private view(game: Archive, notice: UpdateRow | undefined): ArchivedGame {
    return {
      guildGameId: game.id,
      archivedAt: game.archivedAt,
      noticedAt: notice?.messageId ? snowflakeTime(notice.messageId) : null,
      kept: game.keepArchive,
    };
  }

  async daily(guildId: string): Promise<void> {
    const { ctx, engine } = this.d;
    const { games, operations, updates } = ctx.deps;
    const now = ctx.now();
    // One that couldn't be posted announces nothing, and is planned anew.
    for (const unposted of await updates.listOpen(guildId, 'delete_notice')) {
      await updates.resolve(unposted.id, 'expired');
    }
    const allowed = await this.allowed(guildId);
    if (!allowed) return;
    const archives = (await games.list(guildId, ['archived'])).filter(isArchive);
    if (archives.length === 0) return;
    const notices = await updates.latest(guildId, 'delete_notice', NOTICES);
    const noticed = new Map(archives.map((g) => [g.id, this.noticeOf(g, notices)]));
    const plan = planArchiveDeletion(
      archives.map((g) => this.view(g, noticed.get(g.id))),
      { ...allowed, now },
    );

    const due = plan.delete.slice(0, NOTICE_GAMES).map((id) => ({
      guildId,
      guildGameId: id,
      kind: 'delete_archived' as const,
      step: 'delete',
      payload: { noticeId: noticed.get(id)!.id },
      // Once per notice and day: one that was put off may be tried on another day.
      idempotencyKey: `delete_archived:${id}:${now.toISOString().slice(0, 10)}`,
      createdAt: now,
    }));
    if ((await operations.add(due)).length > 0) engine.wake(guildId);

    const announce = new Set(plan.notice.slice(0, NOTICE_GAMES));
    if (announce.size > 0) {
      await this.announce(
        guildId,
        archives.filter((g) => announce.has(g.id)),
      );
    }
  }

  private async announce(guildId: string, archives: Archive[]): Promise<void> {
    const { ctx, cards } = this.d;
    const { updates } = ctx.deps;
    const now = ctx.now();
    const payload = {
      // The daily pass right after the 30 days are over.
      deleteOn: new Date(now.getTime() + (DELETE_NOTICE_DAYS + 1) * DAY_MS).toISOString(),
      games: archives.map(({ id, name, channelId }) => ({ id, name, channelId })),
    };
    const { update } = await updates.open({
      guildId,
      kind: 'delete_notice',
      subject: `archives:${now.toISOString()}`,
      payload,
    });
    const view = deleteNoticeView({ updateId: update.id, ...(await this.read(update)) });
    const posted = await cards.postOnce(update, view, markOf(ids.purge.keepAll(update.id)));
    await updates.resolve(update.id, posted ? 'info' : 'expired');
  }

  /** `delete_archived`, all in one turn. Any answer but `null` from {@link refuse} ends it. */
  async run(op: OperationRow): Promise<StepResult> {
    const { ctx, archives, permissions } = this.d;
    const { discord, games, updates } = ctx.deps;
    const { guildId } = op;
    const { noticeId } = op.payload as { noticeId?: unknown };
    const notice = await updates.get(guildId, Number(noticeId));
    const game = op.guildGameId === null ? undefined : await games.get(guildId, op.guildGameId);
    if (!notice || !isArchive(game)) return { kind: 'cancelled', reason: 'it is no archive' };
    const hold = await permissions.hold(guildId);
    if (hold) return hold;

    const found = await discord.getChannel(guildId, game.channelId);
    const gone = !found.ok && found.failure.kind === 'missing';
    if (!gone) {
      const why = await this.refuse(guildId, game, notice);
      if (why) return { kind: 'cancelled', reason: why };
      const deleted = await discord.deleteChannel(guildId, game.channelId, 'Old archive');
      if (!deleted.ok) return { kind: 'failed', reason: deleted.failure.kind };
    }
    await deleteRole(ctx, game);
    await games.update(game.id, {
      ...WITHOUT_CHANNEL,
      state: stateWithoutArchive(game),
      ...(game.roleBy === 'bot' ? { roleId: null } : {}),
    });
    ctx.changed(guildId);
    await this.d.cards.redraw(
      notice,
      deleteNoticeView({ updateId: notice.id, ...(await this.read(notice)) }),
    );
    if (discord.cachedChannels(guildId)) await archives.tidy(guildId);
    return { kind: 'done' };
  }

  /** Why an archive must not be deleted now, or null. */
  private async refuse(
    guildId: string,
    before: Archive,
    notice: UpdateRow,
  ): Promise<string | null> {
    const { ctx } = this.d;
    const { discord, games, updates } = ctx.deps;
    const { channelId, archivedAt } = before;

    // First what takes Discord a moment to answer.
    const threads = await discord.threadsIn(guildId, channelId);
    if (!threads.ok) return 'its threads can not be read';
    const messages = await discord.recentMessages(guildId, channelId, 1);
    if (!messages.ok) return 'its messages can not be read';
    const fresh = await discord.getChannel(guildId, channelId);
    if (!fresh.ok || fresh.value.hidden) return 'the channel can not be read';
    const channel = fresh.value;
    if (channel.kind !== 'text') return 'it is not a text channel';
    if (!isReadOnly(guildId, channel, discord.botPermissions(guildId) ?? 0n)) {
      return 'it is not read-only any more';
    }
    if (channel.parentId !== before.parentId) return 'someone moved it';
    if (before.channelName !== null && channel.name !== before.channelName) {
      return 'someone renamed it';
    }
    const written = [
      channel.lastMessageId,
      ...messages.value.map((m) => m.id),
      ...threads.value.flatMap((t) => [t.id, t.lastMessageId]),
    ];
    if (written.some((id) => id !== null && snowflakeTime(id) > archivedAt)) {
      return 'someone wrote in it since';
    }

    // Then what people decided, as it stands in the database at this moment.
    const game = await games.get(guildId, before.id);
    if (!isArchive(game) || game.channelId !== channelId) return 'it is no archive any more';
    if (game.keepArchive) return 'someone keeps it';
    if (game.archivedAt.getTime() !== archivedAt.getTime()) return 'it was archived again';
    const posted = await updates.get(guildId, notice.id);
    const valid = posted && this.noticeOf(game, [posted]);
    if (!valid) return 'it was never announced';
    const allowed = await this.allowed(guildId);
    if (!allowed) return 'deleting is switched off';
    const plan = planArchiveDeletion([this.view(game, valid)], { ...allowed, now: ctx.now() });
    return plan.delete.includes(game.id) ? null : 'it is not due';
  }

  async onFailed(op: OperationRow, reason: string): Promise<void> {
    this.d.ctx.deps.logger.warn(
      { guildId: op.guildId, gameId: op.guildGameId, reason },
      'could not delete an old archive',
    );
  }

  /** A notice as it now stands. */
  private async read(notice: UpdateRow): Promise<Omit<DeleteNoticeInput, 'updateId'>> {
    const { ctx } = this.d;
    const { guildId, messageId } = notice;
    const { games: listed, deleteOn } = noticeSchema.parse(notice.payload);
    const games = new Map((await ctx.deps.games.list(guildId)).map((g) => [g.id, g]));
    const { deleteArchivedAfterDays, deleteArchivedSetAt } = await ctx.settings(guildId);
    const changedSince =
      messageId !== null &&
      deleteArchivedSetAt !== null &&
      new Date(deleteArchivedSetAt) > snowflakeTime(messageId);
    return {
      deleteOn: new Date(deleteOn),
      games: listed.map(({ id, name }) => ({ id, name })),
      deletedIds: listed.filter((g) => games.get(g.id)?.channelId !== g.channelId).map((g) => g.id),
      keptIds: listed
        .filter((g) => {
          const game = games.get(g.id);
          return game?.keepArchive === true || game?.state !== 'archived';
        })
        .map((g) => g.id),
      off: deleteArchivedAfterDays === null || changedSince,
    };
  }

  async keep(
    guildId: string,
    updateId: number,
    gameIds: number[] | 'all',
  ): Promise<Omit<DeleteNoticeInput, 'updateId'> | null> {
    const { games, updates } = this.d.ctx.deps;
    const notice = await updates.get(guildId, updateId);
    const payload = noticeSchema.safeParse(notice?.payload);
    if (notice?.kind !== 'delete_notice' || !payload.success) return null;
    for (const { id, channelId } of payload.data.games) {
      if (gameIds !== 'all' && !gameIds.includes(id)) continue;
      const game = await games.get(guildId, id);
      if (isArchive(game) && game.channelId === channelId) {
        await games.update(id, { keepArchive: true });
      }
    }
    return this.read(notice);
  }

  /** Once ever: says that archives fill the server, and where to have them deleted. */
  async suggest(guildId: string): Promise<void> {
    const { ctx, cards } = this.d;
    const { discord, games, updates } = ctx.deps;
    const { enabled, updatesChannelId, deleteArchivedAfterDays } = await ctx.settings(guildId);
    const { paused, hold, limits } = await ctx.policy();
    const channels = discord.cachedChannels(guildId)?.length ?? 0;
    if (!enabled || !updatesChannelId || paused || hold) return;
    const all = await games.list(guildId);
    const archived = all.filter((g) => g.state === 'archived').length;
    const active = all.filter((g) => g.state === 'active').length;
    if (
      !shouldSuggestArchiveDeletion({
        channels,
        archived,
        active,
        deleteArchivedAfterDays,
        limits,
      })
    ) {
      return;
    }
    if (await updates.latestAbout(guildId, 'space', 'archives')) return;
    const { update } = await updates.open({ guildId, kind: 'space', subject: 'archives' });
    const text = `This server uses ${channels} of the 500 channels Discord allows, and ${archived} of them are archived games. Archives can be deleted once they are old enough, always with a notice 30 days before. You choose that in **/setup**, under **Space**.\n-# This message only comes once.`;
    await updates.resolve(update.id, 'info');
    await cards.note(guildId, noteView({ text }));
  }
}

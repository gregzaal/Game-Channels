import {
  planQuiet,
  utcDay,
  type GuildGameRow,
  type OperationRow,
  type UpdateRow,
} from '@game-channels/core';
import { z } from 'zod';
import { ids } from '../../ui/ids.js';
import { quietReportView, type QuietReportInput } from '../../ui/views/updates.js';
import type { Cards } from './cards.js';
import type { GamesContext } from './context.js';
import { markOf } from './discordActions.js';
import type { OperationEngine, StepResult } from './engine.js';
import { preArchiveOf, type Lifecycle } from './lifecycle.js';
import type { Players } from './players.js';

/** Someone brought it back from a report, which promises that it stays. */
const FOREVER = new Date('2999-01-01T00:00:00.000Z');

const itemSchema = z.object({
  id: z.number(),
  name: z.string(),
  idleDays: z.number(),
  kind: z.enum(['archive', 'remove_unused']),
  /** What came of it. Without this, the game was left alone after all. */
  became: z.enum(['archived', 'removed']).optional(),
});
const reportSchema = z
  .object({
    days: z.number(),
    items: z.array(itemSchema),
    remaining: z.number().default(0),
  })
  .passthrough();

const subjectOf = (day: string): string => `quiet:${day}`;
const isAway = (game: GuildGameRow | undefined): boolean =>
  game !== undefined && ['archiving', 'archived', 'dormant'].includes(game.state);

/**
 * Archives what nobody uses, at most 25 a day, and says so in one report a day.
 *
 * The report is recorded before anything else, with everything it will do. So a day that is
 * interrupted goes on as planned, and its report is still about the whole day.
 */
export class Quiet {
  constructor(
    private readonly ctx: GamesContext,
    private readonly engine: OperationEngine,
    private readonly cards: Cards,
    private readonly lifecycle: Lifecycle,
    private readonly players: Pick<Players, 'restart'>,
  ) {}

  /** Goes on with a day that was interrupted. */
  async resume(guildId: string): Promise<void> {
    if (await this.mayNot()) return;
    for (const report of await this.ctx.deps.updates.listOpen(guildId, 'quiet_report')) {
      await this.start(report);
    }
  }

  private async mayNot(): Promise<boolean> {
    const { paused, hold } = await this.ctx.policy();
    return paused || hold;
  }

  async daily(guildId: string): Promise<void> {
    const { discord, games, updates } = this.ctx.deps;
    const { enabled, quietDays } = await this.ctx.settings(guildId);
    if (!enabled || quietDays === null || (await this.mayNot())) return;
    const now = this.ctx.now();
    const subject = subjectOf(utcDay(now));
    if (await updates.latestAbout(guildId, 'quiet_report', subject)) return;

    // `lastPlayedOn` misses whoever played before the game had this channel.
    const played = await games.weeklyPlayers(guildId, now);
    const active = (await games.list(guildId, ['active'])).filter((g) => !played.has(g.id));
    if (active.length === 0) return;
    // Most days no channel is old enough, whatever was written in it.
    const oldest = planQuiet(
      active.flatMap((g) =>
        g.channelId
          ? [{ ...g, guildGameId: g.id, channelId: g.channelId, lastMessageId: null }]
          : [],
      ),
      { quietDays, doneToday: 0, now },
    );
    if (oldest.actions.length === 0) return;
    // The cache doesn't follow the last message.
    const list = await discord.listChannels(guildId);
    if (!list.ok) return;
    const channels = new Map(list.value.map((c) => [c.id, c]));
    const { actions, remaining } = planQuiet(
      active.flatMap((g) => {
        if (!g.channelId) return [];
        const channel = channels.get(g.channelId);
        const lastMessageId = !channel || channel.hidden ? undefined : channel.lastMessageId;
        return [{ ...g, guildGameId: g.id, channelId: g.channelId, lastMessageId }];
      }),
      { quietDays, doneToday: 0, now },
    );
    if (actions.length === 0) return;
    const { keepUnused } = await this.ctx.policy();
    const names = new Map(active.map((g) => [g.id, g.name]));
    const { update } = await updates.open({
      guildId,
      kind: 'quiet_report',
      subject,
      payload: {
        days: quietDays,
        remaining,
        items: actions.map((a) => ({
          id: a.guildGameId,
          name: names.get(a.guildGameId) ?? '',
          idleDays: a.idleDays,
          kind: a.action === 'check_unused' && !keepUnused ? 'remove_unused' : 'archive',
        })),
      },
    });
    await this.start(update);
  }

  /** Records the work of a report, as far as that hasn't happened. */
  private async start(report: UpdateRow): Promise<void> {
    const { operations } = this.ctx.deps;
    const { guildId, id: reportId } = report;
    for (const { id, kind } of reportSchema.parse(report.payload).items) {
      const key = `quiet:${reportId}:${id}`;
      await this.lifecycle.archive({ id, guildId }, { kind, by: 'quiet', key });
    }
    await operations.add([
      {
        guildId,
        kind: 'archive',
        step: 'report',
        payload: { reportId },
        idempotencyKey: `quiet_report:${reportId}`,
        createdAt: new Date(this.ctx.now().getTime() + 1),
      },
    ]);
    this.engine.wake(guildId);
  }

  /** The operation after all of a day's others. */
  async report(op: OperationRow): Promise<StepResult> {
    const { games, updates } = this.ctx.deps;
    const { guildId } = op;
    const { reportId } = op.payload as { reportId?: unknown };
    const card = await updates.get(guildId, Number(reportId));
    if (card?.state !== 'open') return { kind: 'done' };
    const payload = reportSchema.parse(card.payload);
    const states = new Map((await games.list(guildId)).map((g) => [g.id, g.state]));
    const items = payload.items.map((item) => {
      if (item.became) return item;
      const state = states.get(item.id);
      if (state === 'archived') return { ...item, became: 'archived' as const };
      return state === 'dormant' ? { ...item, became: 'removed' as const } : item;
    });
    if (!items.some((i) => i.became)) {
      await updates.resolve(card.id, 'expired');
      return { kind: 'done' };
    }
    await updates.savePayload(card.id, { ...payload, items });
    const now = { ...card, payload: { ...payload, items } };
    const view = quietReportView({ updateId: card.id, ...(await this.view(now)) });
    await this.cards.postOnce(now, view, markOf(ids.quiet.undo(card.id)));
    await updates.resolve(card.id, 'info');
    return { kind: 'done' };
  }

  private async view(card: UpdateRow): Promise<Omit<QuietReportInput, 'updateId'>> {
    const { days, items, remaining } = reportSchema.parse(card.payload);
    const games = new Map((await this.ctx.deps.games.list(card.guildId)).map((g) => [g.id, g]));
    const became = (what: 'archived' | 'removed') =>
      items
        .filter((i) => i.became === what)
        .map(({ id, name, idleDays }) => ({ id, name, idleDays }));
    return {
      days,
      archived: became('archived'),
      removed: became('removed'),
      backIds: items.filter((i) => i.became && !isAway(games.get(i.id))).map((i) => i.id),
      more: remaining,
    };
  }

  /** Brings games back, and leaves them alone from now on. Null when there is no report. */
  async back(
    guildId: string,
    updateId: number,
    gameIds: number[] | 'all',
  ): Promise<Omit<QuietReportInput, 'updateId'> | null> {
    const { games, updates } = this.ctx.deps;
    const card = await updates.get(guildId, updateId);
    if (card?.kind !== 'quiet_report' || card.state === 'expired') return null;
    const { items } = reportSchema.parse(card.payload);
    for (const { id, became } of items) {
      if (!became || (gameIds !== 'all' && !gameIds.includes(id))) continue;
      const game = await games.get(guildId, id);
      if (!game || !isAway(game)) continue;
      // A person archived it since, so it isn't this report's any more.
      if (game.state !== 'dormant' && preArchiveOf(game)?.by !== 'quiet') continue;
      const change = { quietSnoozedUntil: FOREVER };
      if (game.state === 'dormant') {
        await games.update(id, change);
        await this.players.restart(game, `back:${updateId}`);
      } else {
        await this.lifecycle.restore(game, { by: 'person', change });
      }
    }
    return this.view(card);
  }
}

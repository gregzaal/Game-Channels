import {
  channelSlug,
  cleanGameName,
  gameSortKey,
  hasRoomForMember,
  looksLikeSameGame,
  normaliseGameName,
  planMerge,
  planMergeUndo,
  roleName,
  type CatalogueRepository,
  type GuildGameRow,
} from '@game-channels/core';
import { z } from 'zod';
import type { Done, GameDetail, ManagedGame, ManageService } from '../manage/types.js';
import { placeOf, type AccessWriter } from './access.js';
import type { GamesContext } from './context.js';
import type { OperationEngine } from './engine.js';
import { mergeSchema, WITHOUT_CHANNEL, type Lifecycle } from './lifecycle.js';
import type { Players } from './players.js';
import type { ChannelCheck, GameRef } from './service.js';

const DAY_MS = 86_400_000;
/** What the bot manages: everything with a channel or thread. */
const MANAGED: GuildGameRow['state'][] = ['active', 'archiving', 'archived', 'restoring'];
const lastSchema = z.object({
  by: z.string().optional(),
  /** It was itself an undo. */
  undo: z.boolean().default(false),
  /** Part of a merge. */
  merged: z.boolean().default(false),
});
const UNKNOWN = { result: 'unknown_game' } as const;

type Catalogue = Pick<CatalogueRepository, 'observe'>;

/** What admins do with one game at a time. */
export class Manager implements Pick<
  ManageService,
  | 'listGames'
  | 'gameDetail'
  | 'editGame'
  | 'merge'
  | 'archive'
  | 'restore'
  | 'ignore'
  | 'deleteGame'
  | 'undoManage'
> {
  constructor(
    private readonly d: {
      ctx: GamesContext;
      engine: OperationEngine;
      access: AccessWriter;
      lifecycle: Lifecycle;
      players: Players;
      catalogue: Catalogue;
      refOf: (game: GuildGameRow) => GameRef;
      checkChannel: (guildId: string, channelId: string) => Promise<ChannelCheck>;
    },
  ) {}

  private get repos() {
    return this.d.ctx.deps;
  }

  private async managed(guildId: string, gameId: number): Promise<GuildGameRow | undefined> {
    const game = await this.repos.games.get(guildId, gameId);
    return game && MANAGED.includes(game.state) ? game : undefined;
  }

  async listGames(guildId: string): Promise<ManagedGame[]> {
    const { games } = this.repos;
    const week = await games.weeklyPlayers(guildId, this.d.ctx.now());
    return (await games.list(guildId, MANAGED)).map((g) => ({
      id: g.id,
      name: g.name,
      archived: g.state === 'archived' || g.state === 'archiving',
      week: week.get(g.id) ?? 0,
    }));
  }

  async gameDetail(guildId: string, gameId: number): Promise<GameDetail | null> {
    const { discord, games, memberships } = this.repos;
    const game = await this.managed(guildId, gameId);
    if (!game) return null;
    const all = await this.listGames(guildId);
    const { archived, week } = all.find((g) => g.id === gameId) ?? { archived: false, week: 0 };
    const larger = all
      .filter((g) => g.id !== gameId && !g.archived && g.week > week)
      .filter((g) => looksLikeSameGame(game.name, g.name))
      .sort((a, b) => b.week - a.week)[0];
    const channel = discord.cachedChannels(guildId)?.find((c) => c.id === game.channelId);
    return {
      id: game.id,
      name: game.name,
      channelId: placeOf(game) ?? '',
      channelName: (channel?.hidden ? undefined : channel?.name) ?? game.channelName ?? game.name,
      archived,
      thread: game.accessMode === 'thread',
      roleId: game.accessMode === 'thread' ? null : game.roleId,
      members: (await memberships.counts(guildId)).get(gameId) ?? 0,
      week,
      matchNames: (await games.matchesOf(guildId, gameId)).map((m) => m.name),
      ...(larger ? { launcherOf: { name: larger.name } } : {}),
    };
  }

  async editGame(
    guildId: string,
    gameId: number,
    change: { name: string; matchNames: string[]; channelId: string | null },
  ): Promise<'ok' | 'unknown_game' | 'channel_unusable' | 'name_taken'> {
    const { ctx, catalogue, players } = this.d;
    const { discord, games, logger, onMatchesChanged } = this.repos;
    const game = await this.managed(guildId, gameId);
    if (!game) return 'unknown_game';
    const name = cleanGameName(change.name) ?? game.name;
    const others = (await games.list(guildId, MANAGED)).filter((g) => g.id !== gameId);
    if (others.some((g) => normaliseGameName(g.name) === normaliseGameName(name))) {
      return 'name_taken';
    }
    const { channelId } = change;
    const moves = channelId !== null && channelId !== placeOf(game);
    if (moves) {
      const check = await this.d.checkChannel(guildId, channelId);
      if (check.result !== 'ok' || game.state !== 'active') return 'channel_unusable';
    }

    // Without any name, nobody would ever be recognised as playing it.
    const wanted = change.matchNames.length > 0 ? change.matchNames : [name];
    const names = new Map(
      wanted.flatMap((n) => {
        const clean = cleanGameName(n);
        const normName = clean === null ? '' : normaliseGameName(clean);
        return clean === null || normName === '' ? [] : [[normName, clean] as const];
      }),
    );
    const known = await catalogue.observe(
      [...names].map(([normName, n]) => ({ name: n, normName, applicationId: null })),
    );
    const saved = await games.edit(
      guildId,
      gameId,
      { name, sortKey: gameSortKey(name) },
      known.map((k) => k.game.id),
    );
    if (!saved) return 'name_taken';
    onMatchesChanged(guildId);
    ctx.changed(guildId);

    if (moves) {
      // The old channel is left to the server, as it is.
      await games.update(gameId, { ...WITHOUT_CHANNEL, state: 'creating' });
      await players.restart({ ...game, channelId: null }, `moved:${ctx.now().toISOString()}`, {
        adoptChannelId: channelId,
      });
      return 'ok';
    }
    if (name === game.name) return 'ok';
    // Discord allows two renames in ten minutes. The name here counts, so a refusal is fine.
    const quietly = async (rename: () => Promise<{ ok: boolean }>): Promise<boolean> => {
      try {
        return (await rename()).ok;
      } catch (err) {
        logger.info({ err, guildId, gameId }, 'could not rename something of a game');
        return false;
      }
    };
    const slug = channelSlug(name, gameId);
    if (game.accessMode === 'thread') {
      await quietly(() => discord.editThread(guildId, game.threadId!, { name }, 'Renamed'));
    } else if (game.channelId && game.placedBy === 'bot' && slug !== game.channelName) {
      const { channelId: id } = game;
      // Saved first, so that it never looks like a person's rename.
      await games.update(gameId, { channelName: slug });
      if (!(await quietly(() => discord.editChannel(guildId, id, { name: slug }, 'Renamed')))) {
        await games.update(gameId, { channelName: game.channelName });
      }
    }
    if (game.roleId && game.roleBy === 'bot') {
      const { roleId } = game;
      await quietly(() => discord.renameRole(guildId, roleId, roleName(name), 'Renamed'));
    }
    return 'ok';
  }

  async archive(guildId: string, gameId: number): Promise<Done> {
    const game = await this.managed(guildId, gameId);
    if (!game) return UNKNOWN;
    const { name } = game;
    if (game.state === 'archived' || game.state === 'archiving') {
      return { result: 'already', name };
    }
    // Snoozed for the sake of a rule that has nothing to do any more.
    await this.repos.games.update(gameId, { quietSnoozedUntil: null });
    await this.d.lifecycle.archive(game, { by: 'person' });
    return { result: 'done', name };
  }

  async restore(guildId: string, gameId: number): Promise<Done> {
    const game = await this.managed(guildId, gameId);
    if (!game) return UNKNOWN;
    const { name } = game;
    if (game.state === 'active' || game.state === 'restoring') return { result: 'already', name };
    const { quietDays } = await this.d.ctx.settings(guildId);
    // Nobody has used it for that long already, so the rule would archive it again tomorrow.
    const until = new Date(this.d.ctx.now().getTime() + (quietDays ?? 30) * DAY_MS);
    await this.d.lifecycle.restore(game, { by: 'person', change: { quietSnoozedUntil: until } });
    return { result: 'done', name };
  }

  /** The channel stays as it is, and the bot doesn't touch it any more. */
  async ignore(guildId: string, gameId: number): Promise<Done> {
    const { games, onMatchesChanged } = this.repos;
    const game = await games.get(guildId, gameId);
    if (game?.state === 'removed') return { result: 'already', name: game.name };
    if (game?.state !== 'active' && game?.state !== 'archived') return UNKNOWN;
    await games.update(gameId, { state: 'removed' });
    onMatchesChanged(guildId);
    this.d.ctx.changed(guildId);
    return { result: 'done', name: game.name };
  }

  async deleteGame(
    guildId: string,
    gameId: number,
  ): Promise<{ result: 'deleted'; channelName: string } | { result: 'unknown_game' }> {
    const game = await this.managed(guildId, gameId);
    if (!game) return UNKNOWN;
    const channelName = game.channelName ?? game.name;
    await this.startDelete(game);
    return { result: 'deleted', channelName };
  }

  /** From now on nothing leads to the game. Its channel and role go next. */
  async startDelete(game: GuildGameRow): Promise<void> {
    const { ctx, engine, lifecycle } = this.d;
    const { games, onMatchesChanged } = this.repos;
    const op = lifecycle.operation(game, 'delete', 'delete', {}, `delete:${game.id}`);
    await games.startDelete(game.id, op);
    onMatchesChanged(game.guildId);
    ctx.changed(game.guildId);
    engine.wake(game.guildId);
  }

  async merge(
    guildId: string,
    fromId: number,
    intoId: number,
    old: 'archive' | 'delete',
  ): ReturnType<ManageService['merge']> {
    const { ctx, access, engine, lifecycle, refOf } = this.d;
    const { games, memberships, onMatchesChanged } = this.repos;
    const from = await games.get(guildId, fromId);
    const into = await games.get(guildId, intoId);
    const mergeable = from?.state === 'active' || from?.state === 'archived';
    if (!mergeable || into?.state !== 'active' || fromId === intoId) return UNKNOWN;

    const plan = planMerge(await memberships.ofGame(fromId), await memberships.ofGame(intoId));
    const { limits } = await ctx.policy();
    const entries = access.entries(into);
    if (into.accessMode === 'direct') {
      plan.join = plan.join.filter((_, i) => hasRoomForMember(entries + i, 'auto', limits));
    }
    const archives = old === 'archive' && from.state === 'active';
    await games.merge({
      guildId,
      fromId,
      intoId,
      plan,
      change: old === 'delete' ? { state: 'removed' } : archives ? { state: 'archiving' } : {},
      work: (moved) => {
        const payload = { intoId, moved, plan, archived: archives };
        const work = [lifecycle.operation(from, 'merge', 'sync', payload)];
        if (old === 'delete') {
          work.push(lifecycle.operation(from, 'delete', 'delete', {}, `delete:${fromId}`));
        } else if (archives) {
          work.push(lifecycle.operation(from, 'archive', 'begin', { by: 'person', merged: true }));
        }
        // Oldest first: people get into the new channel before the old one closes.
        return work.map((op, i) => ({
          ...op,
          createdAt: new Date(ctx.now().getTime() + i),
        }));
      },
    });
    onMatchesChanged(guildId);
    ctx.changed(guildId);
    engine.wake(guildId);
    return {
      result: 'merged',
      into: refOf(into),
      moved: plan.join.length,
      fromName: from.name,
      intoName: into.name,
    };
  }

  /** Takes back the last thing an admin did to a game, as long as that is possible. */
  async undoManage(
    guildId: string,
    gameId: number,
  ): Promise<{ result: 'undone' | 'too_late'; name: string }> {
    const { games, operations, onMatchesChanged } = this.repos;
    const { lifecycle } = this.d;
    const game = await games.get(guildId, gameId);
    if (!game) return { result: 'too_late', name: '' };
    const { name } = game;
    const answer = (ok: boolean) => ({ result: ok ? 'undone' : 'too_late', name }) as const;

    if (game.state === 'removed') {
      // Still leading to a channel, it was only ignored.
      const matches = await games.matchesOf(guildId, gameId);
      if (!placeOf(game) || matches.length === 0) return answer(false);
      await games.update(gameId, { state: game.archivedAt ? 'archived' : 'active' });
      onMatchesChanged(guildId);
      this.d.ctx.changed(guildId);
      return answer(true);
    }
    const last = await operations.latest(gameId, ['archive', 'restore', 'merge']);
    if (!last) return answer(false);
    const { by, undo, merged } = lastSchema.parse(last.payload);
    const isArchive = game.state === 'archived' || game.state === 'archiving';
    if (isArchive && (merged || last.kind === 'merge')) {
      const merge = await operations.latest(gameId, ['merge']);
      if (!merge || mergeSchema.parse(merge.payload).undone) return answer(false);
      return answer(await this.undoMerge(game, merge));
    }
    // An undo is not undone, or a second press would take back the first.
    if (by !== 'person' || undo) return answer(false);
    const back = { by: 'person', payload: { undo: true } } as const;
    if (last.kind === 'archive' && isArchive) return answer(await lifecycle.restore(game, back));
    const isBack = game.state === 'active' || game.state === 'restoring';
    return answer(last.kind === 'restore' && isBack && (await lifecycle.archive(game, back)));
  }

  private async undoMerge(
    from: GuildGameRow,
    merge: { id: string; payload: unknown },
  ): Promise<boolean> {
    const { ctx, engine, lifecycle } = this.d;
    const { games, memberships, onMatchesChanged } = this.repos;
    const { guildId } = from;
    const { intoId, moved, plan, archived } = mergeSchema.parse(merge.payload);
    const { removeAndForget, forget } = planMergeUndo(plan, await memberships.ofGame(intoId));
    const work = [
      lifecycle.operation(from, 'merge', 'undo', {
        intoId,
        forget: removeAndForget,
        undone: true,
      }),
    ];
    if (archived) {
      work.push(lifecycle.operation(from, 'restore', 'open', { by: 'person', undo: true }));
    }
    await games.unmerge({
      fromId: from.id,
      intoId,
      moved,
      remove: removeAndForget,
      forget,
      change: archived ? { state: 'restoring' } : {},
      work,
    });
    onMatchesChanged(guildId);
    ctx.changed(guildId);
    engine.wake(guildId);
    return true;
  }
}

import {
  channelSlug,
  cleanGameName,
  DISCORD_LIMITS,
  gameSortKey,
  looksLikeSameGame,
  normaliseGameName,
  planMerge,
  planMergeUndo,
  roleName,
  type CatalogueRepository,
  type GuildGameChange,
  type GuildGameRow,
  type MergeUndoPlan,
  type OperationRow,
} from '@game-channels/core';
import { z } from 'zod';
import type { Done, GameDetail, ManagedGame, ManageService } from '../manage/types.js';
import { placeOf, type AccessWriter } from './access.js';
import type { GamesContext } from './context.js';
import type { OperationEngine } from './engine.js';
import { mergeSchema, preArchiveOf, WITHOUT_CHANNEL, type Lifecycle } from './lifecycle.js';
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

/** In the archive it is the bot that placed the channel, and only the record says who did before. */
const isPersons = (game: GuildGameRow): boolean =>
  game.placedBy === 'person' || preArchiveOf(game)?.placedBy === 'person';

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
      /** Whether a channel's place in the list is kept or sorted. */
      placeIn: (guildId: string, channelId: string) => Promise<GameDetail['place']>;
      canReopen: (game: GuildGameRow) => boolean;
      /** A game's name is in the message at the top of its channel. */
      onRenamed: (guildId: string) => void;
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
    const channel = discord.cachedChannel(guildId, game.channelId);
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
      place: archived || !game.channelId ? null : await this.d.placeIn(guildId, game.channelId),
      canReopen: this.d.canReopen(game),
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
    this.d.onRenamed(guildId);
    // Discord allows two renames in ten minutes. The name here counts, so a refusal is fine.
    const quietly = async (
      rename: () => Promise<{ ok: boolean }>,
    ): Promise<'done' | 'refused' | 'unknown'> => {
      try {
        return (await rename()).ok ? 'done' : 'refused';
      } catch (err) {
        logger.info({ err, guildId, gameId }, 'could not rename something of a game');
        return 'unknown';
      }
    };
    const slug = channelSlug(name, gameId);
    if (game.accessMode === 'thread') {
      await quietly(() => discord.editThread(guildId, game.threadId!, { name }, 'Renamed'));
    } else if (game.channelId && !isPersons(game) && slug !== game.channelName) {
      const { channelId: id } = game;
      // Saved first, so that it never looks like a person's rename.
      await games.update(gameId, { channelName: slug });
      const result = await quietly(() =>
        discord.editChannel(guildId, id, { name: slug }, 'Renamed'),
      );
      if (result !== 'done') {
        const channelName = result === 'refused' ? game.channelName : null;
        await games.update(gameId, { channelName });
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
    const change = { quietSnoozedUntil: until };
    // After a merge its names lead to the other game, and nobody would be recognised here.
    const isMerged = (await this.repos.games.matchesOf(guildId, gameId)).length === 0;
    if (!isMerged || (await this.undoMerge(game, 'restore', change)) !== true) {
      await this.d.lifecycle.restore(game, { by: 'person', change });
    }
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
    await this.d.lifecycle.startDelete(game);
    return { result: 'deleted', channelName };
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

    const there = await memberships.ofGame(intoId);
    const plan = planMerge(await memberships.ofGame(fromId), there);
    const { limits } = await ctx.policy();
    let room = Infinity;
    if (into.accessMode === 'direct') room = limits.directMax - access.entries(into);
    if (into.accessMode === 'thread') {
      room = DISCORD_LIMITS.threadMembers - there.filter((r) => r.state !== 'left').length;
    }
    if (plan.join.length > room) {
      const people = plan.join.length;
      return { result: 'no_room', into: refOf(into), people, room: Math.max(0, room) };
    }
    const archives = old === 'archive' && from.state === 'active';
    await games.merge({
      guildId,
      fromId,
      intoId,
      plan,
      change: archives ? { state: 'archiving' } : {},
      work: (moved) => {
        // It is only deleted at the end of this, and only when everyone has moved.
        const payload = { intoId, moved, plan, archived: archives, old };
        const work = [lifecycle.operation(from, 'merge', 'sync', payload)];
        if (archives) {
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
  async undoManage(guildId: string, gameId: number): ReturnType<ManageService['undoManage']> {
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
    // Active when Discord refused to archive it. Its names still lead to the other game.
    const refused = game.state === 'active' && last.kind === 'archive' && merged;
    if (refused || (isArchive && (merged || last.kind === 'merge'))) {
      const result = await this.undoMerge(game, 'undo');
      if (result !== 'names_gone') return answer(result);
      return { result: 'too_late', name, why: 'names_gone' };
    }
    // An undo is not undone, or a second press would take back the first.
    if (by !== 'person' || undo) return answer(false);
    const back = { by: 'person', payload: { undo: true } } as const;
    if (last.kind === 'archive' && isArchive) return answer(await lifecycle.restore(game, back));
    const isBack = game.state === 'active' || game.state === 'restoring';
    return answer(last.kind === 'restore' && isBack && (await lifecycle.archive(game, back)));
  }

  /**
   * Takes back the last merge of a game, also when the other game was merged on since.
   *
   * @param how `restore` brings back the channel and names, and leaves everyone in both games
   * @returns false when there is nothing to take back, and `names_gone` when what the game
   *   was recognised by can't come back. Nothing has changed then.
   */
  private async undoMerge(
    from: GuildGameRow,
    how: 'undo' | 'restore',
    change: GuildGameChange = {},
  ): Promise<boolean | 'names_gone'> {
    const { ctx, engine, lifecycle } = this.d;
    const { games, onMatchesChanged, operations } = this.repos;
    const { guildId, id: fromId } = from;
    const merge = await operations.latest(fromId, ['merge']);
    if (!merge) return false;
    const { intoId, moved, archived, undone } = mergeSchema.parse(merge.payload);
    if (undone) return false;
    const others =
      how === 'undo'
        ? await this.cameWith(from, merge)
        : [{ intoId, removeAndForget: [], forget: [] }];
    const at = ctx.now().toISOString();
    const work = others.map((o) => {
      const payload = { intoId: o.intoId, forget: o.removeAndForget, undone: true };
      const key = `unmerge:${fromId}:${o.intoId}:${at}`;
      return lifecycle.operation(from, 'merge', 'undo', payload, key);
    });
    const opens = from.state !== 'active' && (how === 'restore' || archived);
    if (opens) {
      const payload = { by: 'person', ...(how === 'undo' ? { undo: true } : {}) };
      work.push(lifecycle.operation(from, 'restore', 'open', payload));
    }
    const done = await games.unmerge({
      guildId,
      fromId,
      moved,
      others,
      change: { ...change, ...(opens ? { state: 'restoring' } : {}) },
      work,
    });
    if (!done) return 'names_gone';
    onMatchesChanged(guildId);
    ctx.changed(guildId);
    engine.wake(guildId);
    return true;
  }

  /** Who is in the other game only because of a merge, and in every game that one went into. */
  private async cameWith(
    from: GuildGameRow,
    merge: OperationRow,
  ): Promise<({ intoId: number } & MergeUndoPlan)[]> {
    const { memberships, operations } = this.repos;
    const found: ({ intoId: number } & MergeUndoPlan)[] = [];
    const seen = new Set([from.id]);
    let { intoId, plan } = mergeSchema.parse(merge.payload);
    for (;;) {
      seen.add(intoId);
      const undo = planMergeUndo(plan, await memberships.ofGame(intoId));
      found.push({ intoId, ...undo });
      const next = await operations.latest(intoId, ['merge']);
      if (!next || next.createdAt <= merge.createdAt) return found;
      const further = mergeSchema.parse(next.payload);
      if (further.undone || seen.has(further.intoId)) return found;
      const came = new Set([...undo.removeAndForget, ...undo.forget]);
      const those = (p: { userId: string }) => came.has(p.userId);
      intoId = further.intoId;
      plan = {
        join: further.plan.join.filter(those),
        markLeft: further.plan.markLeft.filter(those),
      };
    }
  }
}

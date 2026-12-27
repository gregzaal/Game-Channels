import { randomUUID } from 'node:crypto';
import {
  freeRoleSlots,
  PERMISSIONS,
  planDemotion,
  planPromotion,
  planRoleBudget,
  roleName,
  type GuildGameRow,
  type OperationRow,
  type RoleBudgetGame,
} from '@game-channels/core';
import { z } from 'zod';
import { noteCopy, noteView } from '../../ui/views/updates.js';
import { mdName } from '../../ui/text.js';
import { type AccessWriter } from './access.js';
import { subjects, type Cards } from './cards.js';
import type { GamesContext } from './context.js';
import { DiscordRefusedError, type ChannelInfo, type Failure } from './discordActions.js';
import type { OperationEngine, OperationRunner, StepResult } from './engine.js';
import type { PermissionCheck } from './permissions.js';

/** What a change to or from a role has to remember. Saved with its operation. */
export const roleProgressSchema = z.object({
  /** People who got the role in this operation. */
  granted: z.array(z.string()).default([]),
  /** Everyone up to this id was looked at for the role. */
  holdersUpTo: z.string().default('0'),
  holdersRecorded: z.boolean().default(false),
  /**
   * What the role is called until it is saved. Nobody else would call one that, so a role
   * by that name is what an earlier try made.
   */
  mark: z.string().nullable().default(null),
});
export type RoleProgress = z.output<typeof roleProgressSchema>;

export type RoleTurn =
  /** Call it again in another turn, with this. */
  | { kind: 'more'; progress: RoleProgress }
  | { kind: 'done' }
  /** Discord has no room for another role. The game is direct again. */
  | { kind: 'no_role' }
  /** The bot may not give this role to anyone, for example because it is above its own. */
  | { kind: 'refused' }
  /** Too many people for entries of their own. It keeps its role. */
  | { kind: 'too_many' }
  | { kind: 'gone' };

const PAGE_END = 'end';
const MANY = 'For a game with many players';

/**
 * Moves a game's people between entries of their own and a role, one step per turn. Every
 * turn looks at what is there and plans from that, so it can stop anywhere, and people can
 * come and go meanwhile.
 */
export class RoleWork {
  constructor(
    private readonly ctx: GamesContext,
    private readonly access: AccessWriter,
    private readonly cards: Cards,
  ) {}

  private async look(game: GuildGameRow): Promise<ChannelInfo | null> {
    if (!game.channelId) return null;
    const fresh = await this.ctx.deps.discord.getChannel(game.guildId, game.channelId);
    if (fresh.ok && !fresh.value.hidden) return fresh.value;
    const failure: Failure = fresh.ok ? { kind: 'forbidden' } : fresh.failure;
    if (failure.kind === 'missing') return null;
    throw new DiscordRefusedError(failure);
  }

  /** @param save keeps progress in the middle of a turn */
  async promote(
    game: GuildGameRow,
    progress: RoleProgress,
    save: (progress: RoleProgress) => Promise<void>,
  ): Promise<RoleTurn> {
    const { discord, games, memberships } = this.ctx.deps;
    const { guildId, roleId } = game;
    const channel = await this.look(game);
    if (!channel) return { kind: 'gone' };
    if (roleId && progress.mark !== null) return this.name(game, roleId, progress);
    const rows = (await memberships.ofGame(game.id)).filter(
      (r) => r.state === 'joining' || r.state === 'joined',
    );
    // Someone who left and came back since may be waiting for the role again.
    const waiting = new Set(rows.filter((r) => r.state === 'joining').map((r) => r.userId));
    const steps = planPromotion({
      mode: game.accessMode,
      roleId,
      roleOnChannel: isOn(channel, roleId),
      members: rows.map((r) => r.userId),
      granted: new Set(progress.granted.filter((id) => !waiting.has(id))),
      refused: new Set(),
      ownEntries: this.access.ownEntries(channel.overwrites),
    });
    const [step] = steps;
    if (!step) return { kind: 'done' };
    switch (step.kind) {
      case 'set_mode':
        await games.update(game.id, { accessMode: step.mode });
        return step.mode === 'role' ? { kind: 'done' } : { kind: 'more', progress };
      case 'create_role': {
        let { mark } = progress;
        let role = mark === null ? undefined : await this.lost(guildId, mark);
        if (role === undefined) {
          mark = `Making a role ${randomUUID().slice(0, 8)}`;
          await save({ ...progress, mark });
          role = await this.make(guildId, mark);
        }
        if (!role) {
          await games.update(game.id, { accessMode: 'direct' });
          return { kind: 'no_role' };
        }
        await games.update(game.id, { roleId: role, roleBy: 'bot' });
        return { kind: 'more', progress: { ...progress, mark, granted: [] } };
      }
      case 'edit_channel':
        return this.edit(game, step.change, progress);
      case 'grant_role': {
        const granted = [...progress.granted];
        const people = steps.flatMap((s) => (s.kind === 'grant_role' ? [s.userId] : []));
        for (const [writes, userId] of people.entries()) {
          if (this.ctx.isEnough(guildId, writes)) break;
          const result = await discord.grantRole(guildId, userId, roleId!, 'Plays the game');
          if (result.ok) {
            granted.push(userId);
            await memberships.settle(game.id, [userId], 'joining');
          } else if (result.failure.kind === 'unknown_member') {
            await memberships.forget(game.id, [userId]);
          } else if (result.failure.kind === 'missing') {
            // Someone deleted the role meanwhile. The next turn makes another.
            await games.update(game.id, { roleId: null });
            return { kind: 'more', progress: { ...progress, granted: [] } };
          } else if (result.failure.kind === 'forbidden') {
            return { kind: 'refused' };
          } else throw new DiscordRefusedError(result.failure);
        }
        return { kind: 'more', progress: { ...progress, granted: [...new Set(granted)] } };
      }
      default:
        throw new Error(`Unexpected step ${step.kind}`);
    }
  }

  private async edit(
    game: GuildGameRow,
    change: Parameters<AccessWriter['write']>[1],
    progress: RoleProgress,
  ): Promise<RoleTurn> {
    const result = await this.access.write(game, change);
    if (result.ok) return { kind: 'more', progress };
    if (result.failure.kind === 'missing') return { kind: 'gone' };
    throw new DiscordRefusedError(result.failure);
  }

  /** The last step of making a role. */
  private async name(
    game: GuildGameRow,
    roleId: string,
    progress: RoleProgress,
  ): Promise<RoleTurn> {
    const { discord, games } = this.ctx.deps;
    const result = await discord.renameRole(game.guildId, roleId, roleName(game.name), MANY);
    if (!result.ok && result.failure.kind !== 'missing') {
      throw new DiscordRefusedError(result.failure);
    }
    if (!result.ok) await games.update(game.id, { roleId: null });
    return { kind: 'more', progress: { ...progress, mark: null } };
  }

  /**
   * For a game that lost its channel while its role was being made. From here on the role is
   * the game's, under its own name, so whatever becomes of the game becomes of the role.
   */
  async finishMaking(game: GuildGameRow, progress: RoleProgress): Promise<void> {
    if (progress.mark === null) return;
    const roleId = game.roleId ?? (await this.lost(game.guildId, progress.mark));
    if (roleId === undefined) return;
    if (!game.roleId) await this.ctx.deps.games.update(game.id, { roleId, roleBy: 'bot' });
    await this.name(game, roleId, progress);
  }

  /**
   * The role that an earlier try made without knowing.
   *
   * One that only has the game's name could be a person's. Its holders would see the channel,
   * and it would be deleted with the game. So when in doubt, another is made.
   */
  private async lost(guildId: string, mark: string): Promise<string | undefined> {
    const { discord } = this.ctx.deps;
    const list = await discord.listRoles(guildId);
    if (!list.ok) throw new DiscordRefusedError(list.failure);
    const found = list.value.find((r) => r.name === mark && !r.managed && r.permissions === 0n);
    if (!found) return undefined;
    const holders = await discord.roleHolders(guildId);
    return holders.ok && holders.value.get(found.id) === 0 ? found.id : undefined;
  }

  /** Undefined when there is no room. */
  private async make(guildId: string, mark: string): Promise<string | undefined> {
    const made = await this.ctx.deps.discord.createRole(guildId, mark, MANY);
    if (made.ok) return made.value.id;
    if (made.failure.kind === 'limit') return undefined;
    throw new DiscordRefusedError(made.failure);
  }

  async demote(game: GuildGameRow, progress: RoleProgress): Promise<RoleTurn> {
    const { discord, games, memberships, logger } = this.ctx.deps;
    const { guildId, roleId } = game;
    const channel = await this.look(game);
    if (!channel) return { kind: 'gone' };
    const own = this.access.ownEntries(channel.overwrites);
    const rows = await memberships.ofGame(game.id);
    const { limits } = await this.ctx.policy();
    const plan = planDemotion(
      {
        mode: game.accessMode,
        roleId,
        holdersRecorded: progress.holdersRecorded,
        roleOnChannel: isOn(channel, roleId),
        members: rows
          .filter((r) => r.state === 'joining' || r.state === 'joined')
          .map((r) => r.userId),
        ownEntries: own,
        otherEntries: channel.overwrites.length - own.size,
      },
      limits,
    );
    if (!plan.ok) return { kind: 'too_many' };
    const [step] = plan.steps;
    if (!step) return { kind: 'done' };
    switch (step.kind) {
      case 'set_mode':
        await games.update(game.id, { accessMode: step.mode });
        return step.mode === 'direct' ? { kind: 'done' } : { kind: 'more', progress };
      case 'record_role_holders': {
        const upTo = await this.recordHolders(game, step.roleId, progress.holdersUpTo);
        return {
          kind: 'more',
          progress:
            upTo === PAGE_END
              ? { ...progress, holdersRecorded: true }
              : { ...progress, holdersUpTo: upTo },
        };
      }
      case 'edit_channel':
        return this.edit(game, step.change, progress);
      case 'delete_role': {
        if (game.roleBy === 'bot' && !(await isRoleShared(this.ctx, game))) {
          const result = await discord.deleteRole(guildId, step.roleId, 'No longer needed');
          if (!result.ok && result.failure.kind !== 'forbidden') {
            throw new DiscordRefusedError(result.failure);
          }
          if (!result.ok) logger.info({ guildId, gameId: game.id }, 'left a role to an admin');
        }
        await games.update(game.id, { roleId: null, roleBy: 'bot' });
        return { kind: 'more', progress };
      }
      default:
        throw new Error(`Unexpected step ${step.kind}`);
    }
  }

  /**
   * Records people who have the role and no row, one page of the server's members per turn.
   * An admin gave it to them by hand. Returns where to go on.
   */
  async recordHolders(game: GuildGameRow, roleId: string, after: string): Promise<string> {
    const { discord, memberships } = this.ctx.deps;
    const page = await discord.listMembers(game.guildId, after);
    if (!page.ok) throw new DiscordRefusedError(page.failure);
    const holders = page.value.filter((m) => !m.bot && m.roles.includes(roleId));
    const ids = holders.map((m) => m.userId);
    // Before the channel is the game's, the bot has given the role to nobody.
    const found = game.channelId
      ? await memberships.addNew(game.guildId, game.id, ids, 'found')
      : await memberships.addFound(game.guildId, game.id, ids);
    await memberships.settle(game.id, found, 'joining');
    return page.value.at(-1)?.userId ?? PAGE_END;
  }

  /** Says that a game can't use its role any more, and why. */
  async explain(game: GuildGameRow, why: 'deleted' | 'above'): Promise<void> {
    const text =
      why === 'deleted'
        ? `The role for ${place(game)} was deleted. Everyone who was in the game is being added to its channel directly instead.`
        : `The role for ${place(game)} is above the bot's own role, so it cannot be given to anyone. People are added to the channel directly instead. You can delete the role.`;
    await this.cards.note(game.guildId, noteView({ text, manageGameId: game.id }));
  }
}

/** Whether a channel besides the game's own goes by its role, so that it has to stay. */
export async function isRoleShared(ctx: GamesContext, game: GuildGameRow): Promise<boolean> {
  const list = await ctx.deps.discord.listChannels(game.guildId);
  if (!list.ok) throw new DiscordRefusedError(list.failure);
  return list.value.some(
    (c) => c.id !== game.channelId && c.overwrites.some((o) => o.id === game.roleId),
  );
}

/** Deletes the bot's role for a game that is over. One it may not delete is left alone. */
export async function deleteRole(ctx: GamesContext, game: GuildGameRow): Promise<void> {
  const { discord, logger } = ctx.deps;
  if (!game.roleId || game.roleBy !== 'bot' || (await isRoleShared(ctx, game))) return;
  const result = await discord.deleteRole(game.guildId, game.roleId, 'Its game is gone');
  if (result.ok || result.failure.kind === 'missing') return;
  logger.info({ guildId: game.guildId, failure: result.failure }, 'left a role behind');
}

const place = (game: GuildGameRow): string =>
  game.channelId ? `<#${game.channelId}>` : `**${mdName(game.name)}**`;

const isOn = (channel: ChannelInfo, roleId: string | null): boolean =>
  roleId !== null &&
  channel.overwrites.some((o) => o.id === roleId && (o.allow & PERMISSIONS.viewChannel) !== 0n);

const payloadSchema = z.object({
  reason: z.string().default(''),
  /** It was to lose its role, and turned out too large for that. */
  turned: z.boolean().default(false),
  progress: roleProgressSchema.default({}),
});

/** The operations `promote` and `demote`. The step says which way it is going now. */
export class ChangeAccess implements OperationRunner {
  constructor(
    private readonly d: {
      ctx: GamesContext;
      roles: RoleWork;
      cards: Cards;
      permissions: PermissionCheck;
      onGone: (game: GuildGameRow) => Promise<void>;
    },
  ) {}

  async run(op: OperationRow): Promise<StepResult> {
    const { ctx, roles, cards, permissions } = this.d;
    const { games, operations } = ctx.deps;
    const game = op.guildGameId === null ? undefined : await games.get(op.guildId, op.guildGameId);
    if (!game) return { kind: 'cancelled', reason: 'the game is gone' };
    const { reason, progress, turned } = payloadSchema.parse(op.payload);
    const over = game.state !== 'active' && game.state !== 'archived';
    const cancelled = { kind: 'cancelled', reason: `the game is ${game.state}` } as const;
    if (over && progress.mark === null) return cancelled;
    const hold = await permissions.hold(op.guildId);
    if (hold) return hold;
    if (over) {
      await roles.finishMaking(game, progress);
      return cancelled;
    }
    const up = op.step === 'promote';
    const turn = up
      ? await roles.promote(game, progress, (p) =>
          operations.savePayload(op.id, { reason, turned, progress: p }),
        )
      : await roles.demote(game, progress);
    const next = (step: string, p: RoleProgress): StepResult => ({
      kind: 'next',
      step,
      payload: { reason, turned, progress: p },
    });
    switch (turn.kind) {
      case 'more':
        return next(op.step, turn.progress);
      case 'refused': {
        await games.update(game.id, { accessMode: 'demoting' });
        await roles.explain(game, 'above');
        return next('demote', roleProgressSchema.parse({}));
      }
      case 'gone':
        await roles.finishMaking(game, progress);
        await this.d.onGone((await games.get(game.guildId, game.id)) ?? game);
        return { kind: 'cancelled', reason: 'the channel was deleted' };
      case 'too_many':
        // It grew on the way. Back to its role, once.
        if (game.accessMode === 'demoting' && !turned) {
          return {
            kind: 'next',
            step: 'promote',
            payload: { reason, turned: true, progress: roleProgressSchema.parse({}) },
          };
        }
        return { kind: 'cancelled', reason: turn.kind };
      case 'no_role':
        return { kind: 'cancelled', reason: turn.kind };
      case 'done':
        if (up && game.channelId) {
          await cards.solved(op.guildId, subjects.full(game.id));
          const members = (await ctx.deps.memberships.counts(op.guildId)).get(game.id) ?? 0;
          const text = noteCopy.gotRole(game.channelId, members);
          await cards.note(op.guildId, noteView({ text, manageGameId: game.id }));
        }
        ctx.changed(op.guildId);
        return { kind: 'done' };
    }
  }

  /** The game works in either half-way mode. The next pass takes it up again. */
  async onFailed(op: OperationRow, reason: string): Promise<void> {
    this.d.ctx.deps.logger.error(
      { guildId: op.guildId, gameId: op.guildGameId, reason },
      'could not change how people get into a game',
    );
  }
}

/** Decides which games have a role, within what the server can spare. */
export class RoleBudget {
  constructor(
    private readonly ctx: GamesContext,
    private readonly engine: OperationEngine,
    private readonly access: AccessWriter,
  ) {}

  private async games(guildId: string): Promise<RoleBudgetGame[]> {
    const { games, memberships } = this.ctx.deps;
    const members = await memberships.counts(guildId);
    return (await games.list(guildId, ['creating', 'active']))
      .filter((g) => g.channelId !== null && g.roleBy === 'bot')
      .map((g) => ({
        guildGameId: g.id,
        mode: g.accessMode,
        hasRole: g.roleId !== null,
        members: members.get(g.id) ?? 0,
        otherEntries: this.access.otherEntries(g),
      }));
  }

  /** Roles the bot may still make here. */
  async slots(guildId: string): Promise<number> {
    const { hold, limits } = await this.ctx.policy();
    const roles = this.ctx.deps.discord.cachedRoleIds(guildId);
    if (hold || !roles) return 0;
    return freeRoleSlots(roles.size, await this.games(guildId), limits);
  }

  /** After people joined. Costs nothing while the game is small. */
  async afterJoin(game: GuildGameRow): Promise<void> {
    const { limits } = await this.ctx.policy();
    if (game.accessMode !== 'direct' || !game.channelId) return;
    if (this.access.entries(game) >= limits.rolePromoteAt) await this.consider(game.guildId);
  }

  /**
   * Starts the next change, if one is due. Another follows when it is done. One that stopped
   * halfway comes first, because it keeps everything else waiting.
   */
  async consider(guildId: string): Promise<void> {
    const { discord, operations } = this.ctx.deps;
    const { hold, paused, limits } = await this.ctx.policy();
    const roles = discord.cachedRoleIds(guildId);
    if (hold || paused || !roles) return;
    const running = await operations.running(guildId);
    if (running.some((o) => o.kind === 'promote' || o.kind === 'demote')) return;
    const busy = new Set(running.map((o) => o.guildGameId));
    const halfway = (await this.ctx.deps.games.list(guildId, ['active', 'archived'])).find(
      (g) => (g.accessMode === 'promoting' || g.accessMode === 'demoting') && !busy.has(g.id),
    );
    if (halfway) {
      const kind = halfway.accessMode === 'promoting' ? 'promote' : 'demote';
      return this.start(guildId, halfway.id, kind, 'resumed');
    }
    const { next } = planRoleBudget(await this.games(guildId), roles.size, limits);
    if (!next) return;
    await this.start(guildId, next.guildGameId, next.kind, next.reason);
  }

  async start(
    guildId: string,
    gameId: number,
    kind: 'promote' | 'demote',
    reason: string,
  ): Promise<void> {
    const now = this.ctx.now();
    await this.ctx.deps.operations.add([
      {
        guildId,
        guildGameId: gameId,
        kind,
        step: kind,
        payload: { reason },
        idempotencyKey: `${kind}:${gameId}:${now.toISOString()}`,
        createdAt: now,
      },
    ]);
    this.ctx.deps.logger.info({ guildId, gameId, kind, reason }, 'changing how people get in');
    this.engine.wake(guildId);
  }
}

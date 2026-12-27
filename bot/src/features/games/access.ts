import {
  joinCalls,
  leaveCalls,
  OVERWRITE_MEMBER,
  OVERWRITE_ROLE,
  PERMISSIONS,
  planOverwrites,
  settableBits,
  SINGLE_WRITE_MAX,
  type GuildGameRow,
  type MemberCall,
  type MembershipRecord,
  type Overwrite,
  type OverwriteChange,
} from '@game-channels/core';
import type { GamesContext } from './context.js';
import type { Failure, Result } from './discordActions.js';

const VIEW = PERMISSIONS.viewChannel;
const JOINED = 'Joined the game';
const LEFT = 'Left the game';
const OK: Result = { ok: true, value: undefined };

export type SyncResult =
  /** `more`: call it again in another turn. */
  { ok: true; more: boolean } | { ok: false; failure: Failure };

export type WriteResult =
  | { ok: true; more: boolean; overwrites: Overwrite[] }
  | { ok: false; failure: Failure };

const key = (o: Pick<Overwrite, 'type' | 'id'>): string => `${o.type}:${o.id}`;

/** Whether people get in through a role, wholly or in part. */
export const hasRoleAccess = (game: Pick<GuildGameRow, 'accessMode' | 'roleId'>): boolean =>
  game.roleId !== null && game.accessMode !== 'direct' && game.accessMode !== 'thread';

/** Where people read the game: its channel, or its thread while it has no channel. */
export const placeOf = (game: Pick<GuildGameRow, 'channelId' | 'threadId'>): string | null =>
  game.channelId ?? game.threadId;

/**
 * Makes who can see a game match its memberships, whichever way it gives access.
 *
 * Callers save what should be, as `joining` and `leaving` rows, and this makes it so in
 * Discord and settles the rows. It can stop anywhere and be called again.
 */
export class AccessWriter {
  constructor(private readonly ctx: GamesContext) {}

  /** Entries on the channel, as last seen. */
  entries(game: GuildGameRow): number {
    return this.cached(game)?.length ?? 0;
  }

  /** Entries on the channel that aren't a person's own way in, as last seen. */
  otherEntries(game: GuildGameRow): number {
    const overwrites = this.cached(game) ?? [];
    return overwrites.length - this.ownEntries(overwrites).size;
  }

  /** People, without the bot, who see a channel through an entry of their own. */
  ownEntries(overwrites: readonly Overwrite[]): Set<string> {
    const { botId } = this.ctx.deps.discord;
    return new Set(
      overwrites
        .filter((o) => o.type === OVERWRITE_MEMBER && o.id !== botId && (o.allow & VIEW) !== 0n)
        .map((o) => o.id),
    );
  }

  /** Roles, without `@everyone` and the game's own, whose holders see the channel. */
  otherRoles(game: GuildGameRow, overwrites: readonly Overwrite[]): string[] {
    return overwrites
      .filter((o) => o.type === OVERWRITE_ROLE && (o.allow & VIEW) !== 0n)
      .map((o) => o.id)
      .filter((id) => id !== game.guildId && id !== game.roleId);
  }

  private cached(game: GuildGameRow): Overwrite[] | undefined {
    return this.ctx.deps.discord.cachedChannel(game.guildId, game.channelId)?.overwrites;
  }

  /**
   * One person's waiting change. It is always sent, whatever the cache says: the event for an
   * earlier change may not have arrived yet.
   *
   * After `unknown_member` the person's row is gone, because they aren't in the server.
   */
  async change(game: GuildGameRow, row: MembershipRecord): Promise<Result> {
    const { memberships } = this.ctx.deps;
    const { accessMode: mode, roleId } = game;
    const { userId } = row;
    if (!placeOf(game)) return { ok: false, failure: { kind: 'missing' } };
    const joining = row.state === 'joining';
    // Only a game that settled on its role leaves an entry of someone's own unexpected.
    const mayHaveEntry =
      mode !== 'role' || this.ownEntries(this.cached(game) ?? []).has(userId) || roleId === null;
    const calls = joining
      ? joinCalls(mode, userId, roleId)
      : leaveCalls(mode, userId, roleId, mayHaveEntry);
    for (const call of calls) {
      const result = await this.call(game, call);
      if (result.ok) continue;
      if (result.failure.kind === 'unknown_member') {
        await memberships.forget(game.id, [userId]);
        return result;
      }
      if (call.kind === 'revoke_role' && result.failure.kind === 'missing') continue;
      return result;
    }
    await memberships.settle(game.id, [userId], joining ? 'joining' : 'leaving');
    return OK;
  }

  private call(game: GuildGameRow, call: MemberCall): Promise<Result> {
    const { discord } = this.ctx.deps;
    const { guildId } = game;
    switch (call.kind) {
      case 'show_on_channel':
      case 'hide_on_channel':
        return this.setEntry(game, call.userId, call.kind === 'show_on_channel');
      case 'grant_role':
        return discord.grantRole(guildId, call.userId, call.roleId, JOINED);
      case 'revoke_role':
        return discord.revokeRole(guildId, call.userId, call.roleId, LEFT);
      case 'add_to_thread':
        return discord.addToThread(guildId, game.threadId!, call.userId);
      case 'remove_from_thread':
        return discord.removeFromThread(guildId, game.threadId!, call.userId);
    }
  }

  private setEntry(game: GuildGameRow, userId: string, show: boolean): Promise<Result> {
    const { discord } = this.ctx.deps;
    const { guildId, channelId } = game;
    if (!channelId) return Promise.resolve({ ok: false, failure: { kind: 'missing' } });
    const now = this.cached(game)?.find((o) => o.type === OVERWRITE_MEMBER && o.id === userId);
    const settable = settableBits(discord.botPermissions(guildId) ?? 0n);
    const entry: Overwrite = {
      id: userId,
      type: OVERWRITE_MEMBER,
      allow: ((now?.allow ?? 0n) & settable & ~VIEW) | (show ? VIEW : 0n),
      deny: (now?.deny ?? 0n) & settable & ~VIEW,
    };
    return show || entry.allow !== 0n || entry.deny !== 0n
      ? discord.putOverwrite(guildId, channelId, entry, show ? JOINED : LEFT)
      : discord.deleteOverwrite(guildId, channelId, userId, LEFT);
  }

  /** For a new channel: whoever the create request let in has joined. */
  async settleSeen(game: GuildGameRow, overwrites: readonly Overwrite[]): Promise<void> {
    await this.ctx.deps.memberships.settle(game.id, [...this.ownEntries(overwrites)], 'joining');
  }

  /**
   * Every waiting change of a game. A few go one by one. Where people have entries of their
   * own, more go as one edit of the whole list, read just before.
   */
  async sync(game: GuildGameRow): Promise<SyncResult> {
    const byRole = hasRoleAccess(game);
    const rows = await this.unsettled(game);
    if (rows.length === 0) return { ok: true, more: false };

    const oneByOne = byRole || game.accessMode === 'thread' || rows.length <= SINGLE_WRITE_MAX;
    if (!oneByOne) return this.write(game, waiting(rows));
    for (const [writes, row] of rows.entries()) {
      if (this.ctx.isEnough(game.guildId, writes)) return { ok: true, more: true };
      const result = await this.change(game, row);
      if (!result.ok && result.failure.kind !== 'unknown_member') return result;
    }
    return { ok: true, more: false };
  }

  private async unsettled(game: GuildGameRow): Promise<MembershipRecord[]> {
    const rows = await this.ctx.deps.memberships.ofGame(game.id);
    return rows.filter((r) => r.state === 'joining' || r.state === 'leaving');
  }

  /**
   * Puts back everything that keeps a channel private and takes View from these people and
   * roles, together with the waiting changes. Those of a game with a role are left to
   * {@link sync}, so `more` is only about the channel.
   */
  async repair(
    game: GuildGameRow,
    { hide = [], hideRoles = [] }: { hide?: string[]; hideRoles?: string[] },
  ): Promise<SyncResult> {
    const byRole = hasRoleAccess(game);
    const change = byRole ? { show: [], hide: [] } : waiting(await this.unsettled(game));
    const result = await this.write(game, {
      showRole: byRole ? game.roleId : null,
      show: change.show,
      hide: [...change.hide, ...hide],
      hideRoles,
      lock: game.state === 'archived',
    });
    return result.ok ? { ok: true, more: result.more } : result;
  }

  /**
   * Changes a channel's permission entries, read just before, and settles the rows of
   * everyone who is as they should be afterwards.
   *
   * @param parentId also moves the channel, in the same request where that is possible and
   *   otherwise last
   */
  async write(
    game: GuildGameRow,
    change: OverwriteChange,
    options: { parentId?: string | null; reason?: string } = {},
  ): Promise<WriteResult> {
    const { discord, memberships } = this.ctx.deps;
    const { guildId, channelId } = game;
    const { parentId, reason = 'Members' } = options;
    if (!channelId) return { ok: false, failure: { kind: 'missing' } };
    const fresh = await discord.getChannel(guildId, channelId);
    if (!fresh.ok) return fresh;
    if (fresh.value.hidden) return { ok: false, failure: { kind: 'forbidden' } };
    const plan = planOverwrites({
      guildId,
      botId: discord.botId,
      botPermissions: discord.botPermissions(guildId) ?? 0n,
      current: fresh.value.overwrites,
      change,
    });
    if (!plan.ok) {
      return plan.reason === 'bot_lacks_view'
        ? { ok: false, failure: { kind: 'forbidden' } }
        : { ok: false, failure: { kind: 'limit', limit: 'overwrites' } };
    }

    const rows = await memberships.ofGame(game.id);
    const joining = new Set(rows.filter((r) => r.state === 'joining').map((r) => r.userId));
    // With a role, being off the channel isn't yet being out.
    const leaving = new Set(
      hasRoleAccess(game) ? [] : rows.filter((r) => r.state === 'leaving').map((r) => r.userId),
    );
    let now = new Map(fresh.value.overwrites.map((o) => [key(o), o]));
    /** Settles whoever is as they should be, after each request. */
    const settle = async (): Promise<void> => {
      const views = this.ownEntries([...now.values()]);
      const inNow = [...joining].filter((id) => views.has(id));
      const outNow = [...leaving].filter((id) => !views.has(id));
      await memberships.settle(game.id, inNow, 'joining');
      await memberships.settle(game.id, outNow, 'leaving');
      for (const id of inNow) joining.delete(id);
      for (const id of outNow) leaving.delete(id);
    };
    const forget = async (userIds: string[]): Promise<void> => {
      await memberships.forget(game.id, userIds);
      for (const id of userIds) joining.delete(id);
    };

    await settle();
    let move = parentId !== undefined && fresh.value.parentId !== parentId;
    let writes = 0;
    for (const write of plan.writes) {
      if (this.ctx.isEnough(guildId, writes++)) {
        return { ok: true, more: true, overwrites: [...now.values()] };
      }
      if (write.kind === 'replace_all') {
        const { overwrites } = write;
        const together = move && plan.writes.length === 1;
        const edit = { overwrites, ...(together && parentId !== undefined ? { parentId } : {}) };
        const result = await discord.editChannel(guildId, channelId, edit, reason);
        if (!result.ok) return result;
        if (together) move = false;
        now = new Map(result.value.overwrites.map((o) => [key(o), o]));
        // Discord drops people who aren't in the server without saying so.
        await forget(
          overwrites
            .filter((o) => o.type === OVERWRITE_MEMBER && !now.has(key(o)) && joining.has(o.id))
            .map((o) => o.id),
        );
      } else {
        const entry = write.kind === 'put' ? write.overwrite : null;
        const id = write.kind === 'put' ? write.overwrite.id : write.id;
        const why = leaving.has(id) ? LEFT : joining.has(id) ? JOINED : reason;
        const result = entry
          ? await discord.putOverwrite(guildId, channelId, entry, why)
          : await discord.deleteOverwrite(guildId, channelId, id, why);
        if (!result.ok && result.failure.kind !== 'unknown_member') return result;
        if (!result.ok) await forget([id]);
        else if (entry) now.set(key(entry), entry);
        else for (const type of [OVERWRITE_ROLE, OVERWRITE_MEMBER]) now.delete(`${type}:${id}`);
      }
      await settle();
    }
    if (move && parentId !== undefined) {
      const result = await discord.editChannel(guildId, channelId, { parentId }, reason);
      if (!result.ok) return result;
    }
    return { ok: true, more: false, overwrites: [...now.values()] };
  }
}

function waiting(rows: readonly MembershipRecord[]): { show: string[]; hide: string[] } {
  const inState = (state: string) => rows.filter((r) => r.state === state).map((r) => r.userId);
  return { show: inState('joining'), hide: inState('leaving') };
}

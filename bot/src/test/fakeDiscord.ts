import { DiscordAPIError } from 'discord.js';
import type { Overwrite } from '@game-channels/core';
import {
  DiscordRefusal,
  FakeGuild,
  type FakeChannel,
  type FakeThread,
} from '../../../core/src/test/fakeGuild.js';
import {
  failureOf,
  isIntroduction,
  type ChannelInfo,
  type DiscordActions,
  type MemberRoles,
  type Result,
  type RoleInfo,
  type SpecialChannels,
  type ThreadInfo,
  type WrittenMessage,
} from '../features/games/discordActions.js';

export { FakeGuild };

/** What goes wrong with a call. `after`: Discord did it, and the answer was lost. */
export type Fault = { when: 'before' | 'after'; error: Error };

export const refuse = (code: number, status: number, message: string): DiscordAPIError =>
  new DiscordAPIError(
    message === 'CHANNEL_PARENT_MAX_CHANNELS'
      ? {
          code,
          message: 'Invalid Form Body',
          errors: { parent_id: { _errors: [{ code: message, message }] } },
        }
      : { code, message },
    code,
    status,
    'POST',
    'https://discord.test',
    {},
  );

/** An outage as the REST client reports it. */
export const outage = (): Error => refuse(0, 503, 'Service Unavailable');

/** {@link DiscordActions} over a {@link FakeGuild}, with faults on request. */
export class FakeDiscord implements DiscordActions {
  /** Every request, in order. */
  readonly log: { method: string; args: unknown[] }[] = [];
  /** Asked before each request. */
  fault: (method: string, n: number) => Fault | undefined = () => undefined;
  /** Channels Discord lists and hides the details of. Others it can't see aren't listed. */
  readonly hidden = new Set<string>();
  /** False while Discord reports an outage of the server. */
  available = true;
  /** Set to answer from an old cache. */
  frozen: ChannelInfo[] | undefined;

  /**
   * While true, the cache doesn't follow the bot's own new order. {@link arrive} brings the
   * updates, one for each channel.
   */
  late = false;
  private readonly old = new Map<string, number>();

  constructor(readonly guild: FakeGuild) {}

  /** The updates about these channels arrive, or all that are missing. */
  arrive(ids: readonly string[] = [...this.old.keys()]): void {
    const known = ids.filter((id) => this.old.delete(id));
    if (known.length > 0) this.guild.onChange(known);
  }

  get missing(): string[] {
    return [...this.old.keys()];
  }

  get botId(): string {
    return this.guild.botId;
  }

  calls(method: string): unknown[][] {
    return this.log.filter((c) => c.method === method).map((c) => c.args);
  }

  snapshot(): ChannelInfo[] {
    return [...this.guild.channels.values()]
      .filter((c) => this.guild.botSees(c.id))
      .map((c) => this.info(c));
  }

  cachedChannels(): ChannelInfo[] | null {
    if (!this.available) return null;
    if (this.frozen) return structuredClone(this.frozen);
    return this.snapshot().map((c) => ({ ...c, position: this.old.get(c.id) ?? c.position }));
  }

  cachedChannel(_guildId: string, channelId: string | null): ChannelInfo | undefined {
    return this.cachedChannels()?.find((c) => c.id === channelId);
  }

  /** As if a limit of Discord's was used up. */
  cooldown = 0;
  cooldownMs(): number {
    return this.cooldown;
  }

  cachedRoleIds(): ReadonlySet<string> | null {
    return this.available ? new Set(this.guild.roles.keys()) : null;
  }

  cachedRoles(): RoleInfo[] | null {
    return this.available ? this.roleList() : null;
  }

  private roleList(): RoleInfo[] {
    return [...this.guild.roles.keys()].map((id) => ({
      id,
      name: '@everyone',
      position: 0,
      managed: false,
      permissions: 0n,
      ...this.guild.roleInfo.get(id),
    }));
  }

  isRoleAbove(_: string, roleId: string): boolean | null {
    const known = this.available && this.guild.roles.has(roleId);
    return known ? this.guild.isAboveBot(roleId) : null;
  }

  readonly special: SpecialChannels = {
    rules: null,
    system: null,
    publicUpdates: null,
    safetyAlerts: null,
  };

  /** Categories that deny the bot Manage Channels. */
  readonly unmanageable = new Set<string>();
  canManage(_: string, channelId: string): boolean {
    return (
      this.available &&
      this.guild.channels.has(channelId) &&
      this.guild.botSees(channelId) &&
      !this.unmanageable.has(channelId)
    );
  }

  canSee(_: string, channelId: string, userId: string): boolean {
    return this.available && this.guild.canView(channelId, userId);
  }

  specialChannels(): SpecialChannels | null {
    return this.available ? this.special : null;
  }

  botPermissions(): bigint | null {
    return this.available ? this.guild.botPermissions : null;
  }

  listChannels(guildId: string): Promise<Result<ChannelInfo[]>> {
    return this.call('listChannels', [guildId], () => this.snapshot());
  }

  getChannel(guildId: string, id: string): Promise<Result<ChannelInfo>> {
    return this.call('getChannel', [guildId, id], () => {
      const channel = this.guild.reach(id);
      if (this.hidden.has(id)) throw new DiscordRefusal(50001, 'Missing Access');
      return this.info(channel);
    });
  }

  createChannel(
    guildId: string,
    input: Parameters<DiscordActions['createChannel']>[1],
    reason: string,
  ): Promise<Result<ChannelInfo>> {
    return this.call('createChannel', [guildId, input, reason], () =>
      this.info(this.guild.createChannel(input)),
    );
  }

  editChannel(
    guildId: string,
    id: string,
    edit: Parameters<DiscordActions['editChannel']>[2],
    reason: string,
  ): Promise<Result<ChannelInfo>> {
    return this.call('editChannel', [guildId, id, edit, reason], () =>
      this.info(this.guild.editChannel(id, edit)),
    );
  }

  deleteChannel(guildId: string, id: string, reason: string): Promise<Result> {
    return this.call('deleteChannel', [guildId, id, reason], () => {
      if (this.guild.channels.has(id) || this.guild.threads.has(id)) this.guild.deleteChannel(id);
    });
  }

  putOverwrite(guildId: string, id: string, overwrite: Overwrite, reason: string): Promise<Result> {
    return this.call('putOverwrite', [guildId, id, overwrite, reason], () =>
      this.guild.putOverwrite(id, overwrite),
    );
  }

  deleteOverwrite(guildId: string, id: string, target: string, reason: string): Promise<Result> {
    return this.call('deleteOverwrite', [guildId, id, target, reason], () =>
      this.guild.deleteOverwrite(id, target),
    );
  }

  setPositions(
    guildId: string,
    positions: readonly { id: string; position: number }[],
    reason: string,
  ): Promise<Result> {
    return this.call('setPositions', [guildId, positions, reason], () => {
      const before = new Map([...this.guild.channels].map(([id, c]) => [id, c.position]));
      const { onChange } = this.guild;
      if (this.late) this.guild.onChange = () => undefined;
      try {
        this.guild.setPositions(positions);
      } finally {
        this.guild.onChange = onChange;
      }
      for (const { id } of this.late ? positions : []) {
        const was = this.old.get(id) ?? before.get(id)!;
        if (was === this.guild.channel(id).position) this.old.delete(id);
        else this.old.set(id, was);
      }
    });
  }

  listRoles(guildId: string): Promise<Result<RoleInfo[]>> {
    return this.call('listRoles', [guildId], () => this.roleList());
  }

  roleHolders(guildId: string): Promise<Result<ReadonlyMap<string, number>>> {
    return this.call(
      'roleHolders',
      [guildId],
      () => new Map([...this.guild.roles].map(([id, holders]) => [id, holders.size])),
    );
  }

  createRole(guildId: string, name: string, reason: string): Promise<Result<RoleInfo>> {
    return this.call('createRole', [guildId, name, reason], () => {
      const id = this.guild.createRole(name);
      return this.roleList().find((r) => r.id === id)!;
    });
  }

  renameRole(guildId: string, id: string, name: string, reason: string): Promise<Result> {
    return this.call('renameRole', [guildId, id, name, reason], () => {
      this.guild.holders(id);
      this.guild.roleInfo.get(id)!.name = name;
    });
  }

  deleteRole(guildId: string, id: string, reason: string): Promise<Result> {
    return this.call('deleteRole', [guildId, id, reason], () => {
      if (this.guild.roles.has(id)) this.guild.deleteRole(id);
    });
  }

  grantRole(guildId: string, userId: string, id: string, reason: string): Promise<Result> {
    return this.call('grantRole', [guildId, userId, id, reason], () =>
      this.guild.grantRole(userId, id),
    );
  }

  revokeRole(guildId: string, userId: string, id: string, reason: string): Promise<Result> {
    return this.call('revokeRole', [guildId, userId, id, reason], () =>
      this.guild.revokeRole(userId, id),
    );
  }

  private rolesOf(userId: string): string[] {
    return [...this.guild.roles].flatMap(([id, holders]) => (holders.has(userId) ? [id] : []));
  }

  memberRoles(guildId: string, userId: string): Promise<Result<string[]>> {
    return this.call('memberRoles', [guildId, userId], () => {
      if (!this.guild.people.has(userId)) throw new DiscordRefusal(10007, 'Unknown Member');
      return this.rolesOf(userId);
    });
  }

  /** Bots in the server besides this one. */
  readonly bots = new Set<string>();
  /** People on one page of the member list. */
  memberPage = 1000;

  listMembers(guildId: string, after: string): Promise<Result<MemberRoles[]>> {
    return this.call('listMembers', [guildId, after], () =>
      [...this.guild.people]
        .filter((id) => BigInt(id) > BigInt(after))
        .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))
        .slice(0, this.memberPage)
        .map((userId) => ({
          userId,
          bot: userId === this.botId || this.bots.has(userId),
          roles: this.rolesOf(userId),
        })),
    );
  }

  private thread(t: FakeThread): ThreadInfo {
    const { id, name, parentId, ownerId, isPrivate, archived, locked, lastMessageId } = t;
    return { id, name, parentId, ownerId, isPrivate, archived, locked, lastMessageId };
  }

  createThread(
    guildId: string,
    parentId: string,
    name: string,
    reason: string,
  ): Promise<Result<ThreadInfo>> {
    return this.call('createThread', [guildId, parentId, name, reason], () =>
      this.thread(this.guild.createThread({ parentId, name })),
    );
  }

  getThread(guildId: string, id: string): Promise<Result<ThreadInfo>> {
    return this.call('getThread', [guildId, id], () => this.thread(this.guild.thread(id)));
  }

  editThread(
    guildId: string,
    id: string,
    edit: Parameters<DiscordActions['editThread']>[2],
    reason: string,
  ): Promise<Result> {
    return this.call('editThread', [guildId, id, edit, reason], () =>
      this.guild.editThread(id, edit),
    );
  }

  activeThreads(guildId: string): Promise<Result<ThreadInfo[]>> {
    return this.call('activeThreads', [guildId], () =>
      [...this.guild.threads.values()].filter((t) => !t.archived).map((t) => this.thread(t)),
    );
  }

  threadsIn(guildId: string, id: string): Promise<Result<ThreadInfo[]>> {
    return this.call('threadsIn', [guildId, id], () =>
      [...this.guild.threads.values()].filter((t) => t.parentId === id).map((t) => this.thread(t)),
    );
  }

  addToThread(guildId: string, id: string, userId: string): Promise<Result> {
    return this.call('addToThread', [guildId, id, userId], () =>
      this.guild.addToThread(id, userId),
    );
  }

  removeFromThread(guildId: string, id: string, userId: string): Promise<Result> {
    return this.call('removeFromThread', [guildId, id, userId], () =>
      this.guild.removeFromThread(id, userId),
    );
  }

  threadMembers(guildId: string, id: string): Promise<Result<string[]>> {
    return this.call('threadMembers', [guildId, id], () => [
      this.botId,
      ...this.guild.thread(id).members,
    ]);
  }

  findMessage(
    guildId: string,
    id: string,
    mark: string,
  ): Promise<Result<{ messageId: string } | null>> {
    return this.call('findMessage', [guildId, id, mark], () => {
      const place = this.guild.threads.get(id) ?? this.guild.reach(id);
      const found = place.messages.find(
        (m) => m.authorId === this.botId && JSON.stringify(m.body).includes(mark),
      );
      return found ? { messageId: found.id } : null;
    });
  }

  findIntroduction(
    guildId: string,
    id: string,
    gameId: number,
  ): Promise<Result<{ messageId: string } | null>> {
    return this.call('findIntroduction', [guildId, id, gameId], () => {
      const place = this.guild.threads.get(id) ?? this.guild.reach(id);
      const shown = (body: unknown): { type: number }[] | undefined =>
        (JSON.parse(JSON.stringify(body)) as { components?: { type: number }[] }).components;
      const found = place.messages.find(
        (m) => m.authorId === this.botId && isIntroduction(shown(m.body), gameId),
      );
      return found ? { messageId: found.id } : null;
    });
  }

  sendMessage(
    guildId: string,
    id: string,
    view: Parameters<DiscordActions['sendMessage']>[2],
  ): Promise<Result<{ messageId: string }>> {
    return this.call('sendMessage', [guildId, id, view], () => ({
      messageId: this.guild.sendMessage(id, view),
    }));
  }

  editMessage(
    guildId: string,
    channelId: string,
    messageId: string,
    view: Parameters<DiscordActions['editMessage']>[3],
  ): Promise<Result> {
    return this.call('editMessage', [guildId, channelId, messageId, view], () => {
      const place = this.guild.threads.get(channelId) ?? this.guild.reach(channelId);
      const message = place.messages.find((m) => m.id === messageId);
      if (!message) throw new DiscordRefusal(10008, 'Unknown Message');
      message.body = view;
    });
  }

  recentMessages(
    guildId: string,
    id: string,
    limit: number,
  ): Promise<Result<{ id: string; authorId: string }[]>> {
    return this.call('recentMessages', [guildId, id, limit], () =>
      this.guild
        .reach(id)
        .messages.slice(0, limit)
        .map((m) => ({ id: m.id, authorId: m.authorId })),
    );
  }

  messagesBefore(guildId: string, id: string, before: string): Promise<Result<WrittenMessage[]>> {
    return this.call('messagesBefore', [guildId, id, before], () =>
      this.guild
        .reach(id)
        .messages.filter((m) => BigInt(m.id) < BigInt(before))
        .slice(0, 100)
        .map((m) => ({ id: m.id, authorId: m.authorId, written: m.written ?? false })),
    );
  }

  private info(c: FakeChannel): ChannelInfo {
    return {
      id: c.id,
      kind: c.kind,
      name: c.name,
      parentId: c.parentId,
      position: c.position,
      overwrites: [...c.overwrites.values()].map((o) => ({ ...o })),
      hidden: this.hidden.has(c.id),
      lastMessageId: c.lastMessageId,
    };
  }

  /** Discord's refusals go through the real mapping to failures. */
  private async call<T>(method: string, args: unknown[], run: () => T): Promise<Result<T>> {
    this.log.push({ method, args });
    const fault = this.fault(method, this.log.length);
    if (fault?.when === 'before') throw fault.error;
    let value: T;
    try {
      value = run();
    } catch (err) {
      if (!(err instanceof DiscordRefusal)) throw err;
      const status = err.code >= 50000 && err.code < 50014 ? 403 : err.code < 20000 ? 404 : 400;
      const refusal = refuse(err.code, status, err.message.replace(/^\d+: /, ''));
      const failure = failureOf(refusal);
      if (!failure) throw refusal;
      return { ok: false, failure };
    }
    if (fault?.when === 'after') throw fault.error;
    return { ok: true, value };
  }
}

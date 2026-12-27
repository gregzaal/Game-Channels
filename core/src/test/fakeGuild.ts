import { DISCORD_LIMITS } from '../domain/limits.js';
import {
  OVERWRITE_MEMBER,
  PERMISSIONS,
  settableBits,
  type Overwrite,
  type OverwriteWrite,
} from '../domain/overwrites.js';

/** What Discord answers instead of doing what was asked. */
export class DiscordRefusal extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

export type FakeKind = 'category' | 'text' | 'other' | 'voice';

export interface FakeChannel {
  id: string;
  kind: FakeKind;
  name: string;
  parentId: string | null;
  overwrites: Map<string, Overwrite>;
  /** Messages by people. Losing one is the thing that must never happen. */
  humanMessages: number;
  position: number;
  messages: FakeMessage[];
  /** Discord keeps this when the message is deleted. */
  lastMessageId: string | null;
}

export interface FakeMessage {
  id: string;
  authorId: string;
  body: unknown;
  /** False for one that no person wrote here, such as a webhook's or a forward. */
  written?: boolean;
}

export interface FakeThread {
  id: string;
  name: string;
  parentId: string | null;
  ownerId: string;
  members: Set<string>;
  archived: boolean;
  locked: boolean;
  isPrivate: boolean;
  humanMessages: number;
  messages: FakeMessage[];
  lastMessageId: string | null;
  /** Everyone added or removed, in order. Each is a line that can't be deleted. */
  lines: string[];
}

export interface FakeRole {
  name: string;
  position: number;
  managed: boolean;
  permissions: bigint;
}

const VIEW = PERMISSIONS.viewChannel;

/**
 * One server in memory that refuses what Discord refuses.
 *
 * It holds only what the planners depend on: the ceilings, the 100-entry limit on one
 * request, ids being dropped or refused when unknown, and who can see what. Behaviour
 * marked "measured" was seen in real Discord on 2026-12-26; the rest is from its docs.
 */
export class FakeGuild {
  botPermissions: bigint;
  /** Everyone in the server. */
  readonly people: Set<string>;
  /** Role id to holders. `@everyone` counts as a role and has no list. */
  readonly roles: Map<string, Set<string>>;
  readonly roleInfo = new Map<string, FakeRole>();
  /** Where the bot's own highest role is. As in Discord, new roles share that place. */
  botRolePosition = 1;
  readonly channels = new Map<string, FakeChannel>();
  readonly threads = new Map<string, FakeThread>();
  maxActiveThreads = 1000;
  requests = 0;
  /** Called after every request that changed something, with the channels it could affect. */
  onChange: (channelIds: string[]) => void = () => {};
  onDelete: (channelId: string) => void = () => {};
  /** Called when a role is gone or someone gained or lost one. */
  onRole: (roleId: string, userId?: string) => void = () => {};
  onThread: (threadId: string) => void = () => {};
  /** Channels whose messages by people may be lost, because someone decided so. */
  readonly doomed = new Set<string>();
  private nextId = 1000;
  /** Whether a person is doing it, who gets at everything. */
  private asPerson = false;

  constructor(
    botPermissions: bigint,
    readonly guildId = '1',
    readonly botId = '2',
    /** Give it a clock to get ids that hold the time, as Discord's do. */
    private readonly now?: () => number,
  ) {
    this.botPermissions = botPermissions;
    this.people = new Set([botId]);
    this.roles = new Map([[guildId, new Set()]]);
  }

  private id(): string {
    const n = this.nextId++;
    if (!this.now) return `${n}`;
    // No two servers share an id in Discord, also not for things made in the same moment.
    const server = ((BigInt(this.guildId) >> 22n) % 40n) * 100_000n;
    return String((BigInt(this.now() - 1_420_070_400_000) << 22n) + server + BigInt(n));
  }

  /** Something a person does by hand. Free, and held to the same ceilings. */
  byHand<T>(action: () => T): T {
    const before = this.requests;
    this.asPerson = true;
    try {
      return action();
    } finally {
      this.requests = before;
      this.asPerson = false;
    }
  }

  // -- Roles ---------------------------------------------------------------

  createRole(name = 'role', info: Partial<FakeRole> = {}): string {
    this.requests++;
    if (this.roles.size >= DISCORD_LIMITS.roles) throw new DiscordRefusal(30005, 'max roles');
    const id = this.id();
    this.roles.set(id, new Set());
    this.roleInfo.set(id, { name, position: 1, managed: false, permissions: 0n, ...info });
    return id;
  }

  /** Of roles in the same place the oldest is the highest, which the bot's own always is here. */
  isAboveBot(roleId: string): boolean {
    return (this.roleInfo.get(roleId)?.position ?? 0) > this.botRolePosition;
  }

  private checkRole(roleId: string): void {
    if (this.roleInfo.get(roleId)?.managed || this.isAboveBot(roleId)) {
      throw new DiscordRefusal(50013, 'missing permissions');
    }
  }

  grantRole(userId: string, roleId: string): void {
    this.requests++;
    if (!this.people.has(userId)) throw new DiscordRefusal(10007, 'unknown member');
    this.holders(roleId);
    this.checkRole(roleId);
    this.holders(roleId).add(userId);
    this.changedRole(roleId);
    this.onRole(roleId, userId);
  }

  revokeRole(userId: string, roleId: string): void {
    this.requests++;
    if (!this.people.has(userId)) throw new DiscordRefusal(10007, 'unknown member');
    this.holders(roleId);
    this.checkRole(roleId);
    this.holders(roleId).delete(userId);
    this.changedRole(roleId);
    this.onRole(roleId, userId);
  }

  deleteRole(roleId: string): void {
    this.requests++;
    this.holders(roleId);
    this.checkRole(roleId);
    const affected = this.channelsOf(roleId);
    this.roles.delete(roleId);
    this.roleInfo.delete(roleId);
    // Discord also drops the role's overwrites.
    for (const id of affected) this.channels.get(id)!.overwrites.delete(roleId);
    this.onChange(affected);
    this.onRole(roleId);
  }

  holders(roleId: string): Set<string> {
    const holders = this.roles.get(roleId);
    if (!holders) throw new DiscordRefusal(10011, 'unknown role');
    return holders;
  }

  // -- Channels ------------------------------------------------------------

  createChannel(input: {
    kind: FakeKind;
    name: string;
    parentId?: string | null;
    overwrites?: readonly Overwrite[];
  }): FakeChannel {
    this.requests++;
    const overwrites = this.checkList(input.overwrites ?? []);
    if (this.channels.size >= DISCORD_LIMITS.channels) {
      throw new DiscordRefusal(30013, 'max channels');
    }
    const parentId = input.parentId ?? null;
    if (parentId !== null) this.checkParent(parentId);
    const channel: FakeChannel = {
      id: this.id(),
      kind: input.kind,
      name: input.name,
      parentId,
      overwrites,
      humanMessages: 0,
      position: this.channels.size,
      messages: [],
      lastMessageId: null,
    };
    this.channels.set(channel.id, channel);
    this.onChange([channel.id]);
    return channel;
  }

  editChannel(
    id: string,
    edit: { name?: string; parentId?: string | null; overwrites?: readonly Overwrite[] },
  ): FakeChannel {
    this.requests++;
    const channel = this.reach(id);
    const overwrites = edit.overwrites ? this.checkList(edit.overwrites) : null;
    if (edit.parentId && edit.parentId !== channel.parentId) this.checkParent(edit.parentId);
    if (edit.name !== undefined) channel.name = edit.name;
    if (edit.parentId !== undefined) channel.parentId = edit.parentId;
    if (overwrites) channel.overwrites = overwrites;
    this.onChange([id]);
    return channel;
  }

  deleteChannel(id: string): void {
    this.requests++;
    const thread = this.threads.get(id);
    if (!thread) this.reach(id);
    const inIt = [...this.threads.values()].filter((t) => t.parentId === id);
    const lost = [thread ?? this.channel(id), ...inIt];
    if (!this.doomed.has(id) && lost.some((c) => c.humanMessages > 0)) {
      throw new Error(`deleting messages of people in ${id}`);
    }
    for (const t of thread ? [thread] : inIt) {
      this.threads.delete(t.id);
      this.onThread(t.id);
    }
    if (thread) return;
    this.channels.delete(id);
    this.onDelete(id);
    // Its channels stay, outside any category.
    for (const c of this.channels.values()) if (c.parentId === id) c.parentId = null;
  }

  /** Takes channels the bot can't see as well. All or nothing. */
  setPositions(
    positions: readonly { id: string; position: number; parent_id?: string | null }[],
  ): void {
    this.requests++;
    if (positions.some((p) => p.position < 0)) throw new DiscordRefusal(50035, 'position');
    if (positions.filter((p) => p.parent_id !== undefined).length > 1) {
      throw new DiscordRefusal(40009, 'only one channel can change its parent');
    }
    const changed = positions.filter((p) => this.channel(p.id).position !== p.position);
    for (const { id, position } of changed) this.channel(id).position = position;
    if (changed.length > 0) this.onChange(changed.map((p) => p.id));
  }

  /** The channels of a category as apps show them, without voice channels. */
  orderIn(categoryId: string): FakeChannel[] {
    return this.childrenOf(categoryId)
      .filter((c) => c.kind !== 'voice')
      .sort((a, b) => a.position - b.position || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  }

  /**
   * A person drags a channel to a place in its category, or in another one.
   *
   * @param how what the app makes of it: new numbers for the whole category, or only one for
   *   the dragged channel, which it then shares with the channel that was there
   */
  drag(
    id: string,
    index: number,
    { parentId, how = 'renumber' }: { parentId?: string; how?: 'renumber' | 'share' } = {},
  ): void {
    this.byHand(() => {
      const channel = this.channel(id);
      const target = parentId ?? channel.parentId!;
      const moves = target !== channel.parentId;
      if (moves) this.checkParent(target);
      const order = this.orderIn(target).filter((c) => c.id !== id);
      const there = order[Math.min(index, order.length - 1)];
      channel.parentId = target;
      if (how === 'share' && there) {
        channel.position = there.position;
        return this.onChange([id]);
      }
      order.splice(index, 0, channel);
      const changed = order.filter((c, i) => c.position !== i || c === channel);
      order.forEach((c, i) => (c.position = i));
      this.onChange(changed.map((c) => c.id));
    });
  }

  sendMessage(channelId: string, body: unknown): string {
    this.requests++;
    if (!this.threads.has(channelId)) this.reach(channelId);
    return this.post(channelId, this.botId, body);
  }

  /** A person writes something. It counts as theirs even after it is deleted. */
  writes(channelId: string, userId: string, written = true): string {
    const place = this.threads.get(channelId) ?? this.channel(channelId);
    place.humanMessages++;
    return this.post(channelId, userId, 'hello', written);
  }

  private post(channelId: string, authorId: string, body: unknown, written = false): string {
    const place = this.threads.get(channelId) ?? this.channel(channelId);
    if ('archived' in place) {
      if (place.locked && authorId !== this.botId) throw new DiscordRefusal(50083, 'archived');
      // Writing in an archived thread opens it.
      place.archived = false;
    }
    const id = this.id();
    place.messages.unshift({ id, authorId, body, written });
    place.lastMessageId = id;
    return id;
  }

  putOverwrite(channelId: string, overwrite: Overwrite): void {
    this.requests++;
    const channel = this.reach(channelId);
    this.checkBits(overwrite);
    if (!this.known(overwrite)) throw new DiscordRefusal(10009, 'unknown overwrite'); // measured
    if (
      !channel.overwrites.has(overwrite.id) &&
      channel.overwrites.size >= DISCORD_LIMITS.overwrites
    ) {
      throw new DiscordRefusal(30060, 'max overwrites');
    }
    channel.overwrites.set(overwrite.id, { ...overwrite });
    this.onChange([channelId]);
  }

  /** Deleting one that isn't there succeeds (measured). */
  deleteOverwrite(channelId: string, id: string): void {
    this.requests++;
    this.reach(channelId).overwrites.delete(id);
    this.onChange([channelId]);
  }

  /** Sends what `planOverwrites` asked for, in order. */
  write(channelId: string, writes: readonly OverwriteWrite[]): void {
    for (const write of writes) {
      if (write.kind === 'replace_all') {
        this.editChannel(channelId, { overwrites: write.overwrites });
      } else if (write.kind === 'put') this.putOverwrite(channelId, write.overwrite);
      else this.deleteOverwrite(channelId, write.id);
    }
  }

  channel(id: string): FakeChannel {
    const channel = this.channels.get(id);
    if (!channel) throw new DiscordRefusal(10003, 'unknown channel');
    return channel;
  }

  /**
   * Whether the bot sees a channel. Measured: when it doesn't, reading or changing anything
   * about the channel answers 50001, also right after it hid the channel from itself, and
   * neither the list of channels nor the gateway mentions it.
   */
  botSees(channelId: string): boolean {
    return this.canView(channelId, this.botId);
  }

  /** A channel, for a request of the bot's about it. */
  reach(id: string): FakeChannel {
    const channel = this.channel(id);
    if (!this.asPerson && !this.botSees(id)) throw new DiscordRefusal(50001, 'missing access');
    return channel;
  }

  overwritesOf(channelId: string): Overwrite[] {
    return [...this.channel(channelId).overwrites.values()].map((o) => ({ ...o }));
  }

  childrenOf(categoryId: string): FakeChannel[] {
    return [...this.channels.values()].filter((c) => c.parentId === categoryId);
  }

  // -- Threads -------------------------------------------------------------

  createThread(input: { parentId?: string; name?: string; ownerId?: string } = {}): FakeThread {
    this.requests++;
    const { parentId = null, name = 'thread', ownerId = this.botId } = input;
    if (parentId !== null) {
      this.channel(parentId);
      // Measured: the directory denies this to everyone, so the bot needs its own entry.
      const { overwrites } = this.channel(parentId);
      const bit = PERMISSIONS.createPrivateThreads;
      const own = overwrites.get(this.botId)?.allow ?? 0n;
      const denied = overwrites.get(this.guildId)?.deny ?? 0n;
      if (ownerId === this.botId && (denied & bit) !== 0n && (own & bit) === 0n) {
        throw new DiscordRefusal(50013, 'missing permissions');
      }
    }
    const active = [...this.threads.values()].filter((t) => !t.archived).length;
    if (active >= this.maxActiveThreads) throw new DiscordRefusal(160006, 'max active threads');
    const thread: FakeThread = {
      id: this.id(),
      name,
      parentId,
      ownerId,
      members: new Set(),
      archived: false,
      locked: false,
      isPrivate: true,
      humanMessages: 0,
      messages: [],
      lastMessageId: null,
      lines: [],
    };
    this.threads.set(thread.id, thread);
    return thread;
  }

  thread(id: string): FakeThread {
    const thread = this.threads.get(id);
    if (!thread) throw new DiscordRefusal(10003, 'unknown channel');
    return thread;
  }

  /** Measured: an archived thread takes no other change until it is opened. */
  editThread(id: string, edit: { archived?: boolean; locked?: boolean; name?: string }): void {
    this.requests++;
    const thread = this.thread(id);
    if (thread.archived && edit.archived !== false) throw new DiscordRefusal(50083, 'archived');
    Object.assign(thread, edit);
  }

  addToThread(threadId: string, userId: string): void {
    this.requests++;
    const thread = this.thread(threadId);
    if (this.people.size > 1 && !this.people.has(userId)) {
      throw new DiscordRefusal(10013, 'unknown user');
    }
    // Measured: no second line for someone who is in it, and an archived thread takes people.
    if (thread.members.has(userId)) return;
    if (thread.members.size >= DISCORD_LIMITS.threadMembers) {
      throw new DiscordRefusal(30033, 'max thread members');
    }
    thread.members.add(userId);
    thread.lines.push(`+${userId}`);
    this.onThread(threadId);
  }

  removeFromThread(threadId: string, userId: string): void {
    this.requests++;
    const thread = this.thread(threadId);
    if (!thread.members.delete(userId)) return;
    thread.lines.push(`-${userId}`);
    this.onThread(threadId);
  }

  // -- Who sees what -------------------------------------------------------

  /** Discord's rule: `@everyone`, then roles, then the person's own entry. */
  canView(channelId: string, userId: string): boolean {
    const { overwrites } = this.channel(channelId);
    if (userId === this.botId && (this.botPermissions & PERMISSIONS.administrator) !== 0n) {
      return true;
    }
    const own = overwrites.get(userId);
    if (own && (own.allow & VIEW) !== 0n) return true;
    if (own && (own.deny & VIEW) !== 0n) return false;
    let denied = ((overwrites.get(this.guildId)?.deny ?? 0n) & VIEW) !== 0n;
    let allowed = false;
    for (const o of overwrites.values()) {
      if (o.type === OVERWRITE_MEMBER || o.id === this.guildId) continue;
      if (!this.roles.get(o.id)?.has(userId)) continue;
      if ((o.allow & VIEW) !== 0n) allowed = true;
      if ((o.deny & VIEW) !== 0n) denied = true;
    }
    return allowed || !denied;
  }

  // -- Checks --------------------------------------------------------------

  private known(o: Overwrite): boolean {
    return o.type === OVERWRITE_MEMBER ? this.people.has(o.id) : this.roles.has(o.id);
  }

  /** Also for an entry sent back unchanged: Discord documents no exception for that. */
  private checkBits(o: Overwrite): void {
    if (((o.allow | o.deny) & ~settableBits(this.botPermissions)) !== 0n) {
      throw new DiscordRefusal(50013, 'missing permissions');
    }
  }

  private checkList(list: readonly Overwrite[]): Map<string, Overwrite> {
    // Measured: 100 entries in one request, although a channel holds 1,000.
    if (list.length > DISCORD_LIMITS.overwritesPerRequest) {
      throw new DiscordRefusal(50035, 'BASE_TYPE_MAX_LENGTH');
    }
    for (const o of list) this.checkBits(o);
    // Measured: unknown ids are dropped without an error.
    return new Map(list.filter((o) => this.known(o)).map((o) => [o.id, { ...o }]));
  }

  private checkParent(parentId: string): void {
    if (this.channel(parentId).kind !== 'category') throw new DiscordRefusal(50035, 'parent');
    if (this.childrenOf(parentId).length >= DISCORD_LIMITS.channelsPerCategory) {
      throw new DiscordRefusal(50035, 'CHANNEL_PARENT_MAX_CHANNELS');
    }
  }

  private channelsOf(roleId: string): string[] {
    return [...this.channels.values()].filter((c) => c.overwrites.has(roleId)).map((c) => c.id);
  }

  private changedRole(roleId: string): void {
    this.onChange(this.channelsOf(roleId));
  }
}

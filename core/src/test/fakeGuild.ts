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

export interface FakeChannel {
  id: string;
  kind: 'category' | 'text';
  name: string;
  parentId: string | null;
  overwrites: Map<string, Overwrite>;
  /** Messages by people. Losing one is the thing that must never happen. */
  humanMessages: number;
}

export interface FakeThread {
  id: string;
  members: Set<string>;
  archived: boolean;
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
  readonly guildId = '1';
  readonly botId = '2';
  botPermissions: bigint;
  /** Everyone in the server. */
  readonly people = new Set<string>([this.botId]);
  /** Role id to holders. `@everyone` counts as a role and has no list. */
  readonly roles = new Map<string, Set<string>>([[this.guildId, new Set()]]);
  readonly channels = new Map<string, FakeChannel>();
  readonly threads = new Map<string, FakeThread>();
  maxActiveThreads = 1000;
  requests = 0;
  /** Called after every request that changed something, with the channels it could affect. */
  onChange: (channelIds: string[]) => void = () => {};
  private nextId = 1000;

  constructor(botPermissions: bigint) {
    this.botPermissions = botPermissions;
  }

  private id(): string {
    return String(this.nextId++);
  }

  /** Something a person does by hand. Free, and held to the same ceilings. */
  byHand<T>(action: () => T): T {
    const before = this.requests;
    try {
      return action();
    } finally {
      this.requests = before;
    }
  }

  // -- Roles ---------------------------------------------------------------

  createRole(): string {
    this.requests++;
    if (this.roles.size >= DISCORD_LIMITS.roles) throw new DiscordRefusal(30005, 'max roles');
    const id = this.id();
    this.roles.set(id, new Set());
    return id;
  }

  grantRole(userId: string, roleId: string): void {
    this.requests++;
    if (!this.people.has(userId)) throw new DiscordRefusal(10007, 'unknown member');
    this.holders(roleId).add(userId);
    this.changedRole(roleId);
  }

  revokeRole(userId: string, roleId: string): void {
    this.requests++;
    if (!this.people.has(userId)) throw new DiscordRefusal(10007, 'unknown member');
    this.holders(roleId).delete(userId);
    this.changedRole(roleId);
  }

  deleteRole(roleId: string): void {
    this.requests++;
    this.holders(roleId);
    const affected = this.channelsOf(roleId);
    this.roles.delete(roleId);
    // Discord also drops the role's overwrites.
    for (const id of affected) this.channels.get(id)!.overwrites.delete(roleId);
    this.onChange(affected);
  }

  holders(roleId: string): Set<string> {
    const holders = this.roles.get(roleId);
    if (!holders) throw new DiscordRefusal(10011, 'unknown role');
    return holders;
  }

  // -- Channels ------------------------------------------------------------

  createChannel(input: {
    kind: 'category' | 'text';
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
    const channel = this.channel(id);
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
    const channel = this.channel(id);
    if (channel.humanMessages > 0) throw new Error(`deleting messages of people in ${id}`);
    this.channels.delete(id);
    // Its channels stay, outside any category.
    for (const c of this.channels.values()) if (c.parentId === id) c.parentId = null;
  }

  putOverwrite(channelId: string, overwrite: Overwrite): void {
    this.requests++;
    const channel = this.channel(channelId);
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
    this.channel(channelId).overwrites.delete(id);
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

  overwritesOf(channelId: string): Overwrite[] {
    return [...this.channel(channelId).overwrites.values()].map((o) => ({ ...o }));
  }

  childrenOf(categoryId: string): FakeChannel[] {
    return [...this.channels.values()].filter((c) => c.parentId === categoryId);
  }

  // -- Threads -------------------------------------------------------------

  createThread(): FakeThread {
    this.requests++;
    const active = [...this.threads.values()].filter((t) => !t.archived).length;
    if (active >= this.maxActiveThreads) throw new DiscordRefusal(160006, 'max active threads');
    const thread = { id: this.id(), members: new Set<string>(), archived: false };
    this.threads.set(thread.id, thread);
    return thread;
  }

  addToThread(threadId: string, userId: string): void {
    this.requests++;
    const thread = this.threads.get(threadId);
    if (!thread) throw new DiscordRefusal(10003, 'unknown channel');
    if (!thread.members.has(userId) && thread.members.size >= DISCORD_LIMITS.threadMembers) {
      throw new DiscordRefusal(30033, 'max thread members');
    }
    thread.members.add(userId);
  }

  // -- Who sees what -------------------------------------------------------

  /** Discord's rule: `@everyone`, then roles, then the person's own entry. */
  canView(channelId: string, userId: string): boolean {
    const { overwrites } = this.channel(channelId);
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

import {
  BOT_ACCESS,
  DISCORD_LIMITS,
  OVERWRITE_MEMBER,
  OVERWRITE_ROLE,
  PERMISSIONS,
  READ_ONLY,
  settableBits,
  snowflakeTime,
  type Overwrite,
  seesChannel,
} from '@game-channels/core';
import {
  ChannelFlags,
  ChannelType,
  ComponentType,
  DiscordAPIError,
  MessageFlags,
  MessageReferenceType,
  MessageType,
  PermissionsBitField,
  RateLimitError,
  REST,
  RESTEvents,
  Routes,
  type APIGuildCategoryChannel,
  type APIMessage,
  type APIOverwrite,
  type APIGuildMember,
  type APIRole,
  type APITextChannel,
  type APIThreadChannel,
  type APIUser,
  type Client,
  type NonThreadGuildBasedChannel,
  type RateLimitData,
} from 'discord.js';
import { z } from 'zod';
import type { CommandPermissions } from '../manage/permissions.js';
import { INVITE_PERMISSIONS, missingPermissions } from '../../discord/permissions.js';
import { channelLimitOf } from '../../ops/describeError.js';
import type { MessageView } from '../../ui/components.js';
import { ids } from '../../ui/ids.js';

/** A channel or category, as far as games care. */
export interface ChannelInfo {
  id: string;
  /** `other` is an announcement, forum or media channel. They are listed among the text ones. */
  kind: 'category' | 'text' | 'other' | 'voice';
  name: string;
  parentId: string | null;
  position: number;
  overwrites: Overwrite[];
  /** Discord lists it but hides it from the bot. Its details then mean nothing. */
  hidden: boolean;
  /** Null when nothing was ever posted. Out of date in anything cached. */
  lastMessageId: string | null;
}

export interface RoleInfo {
  id: string;
  name: string;
  /** Belongs to a bot, a subscription or the like. Nobody can give it. */
  managed: boolean;
  permissions: bigint;
}

export interface ThreadInfo {
  id: string;
  name: string;
  parentId: string | null;
  ownerId: string | null;
  isPrivate: boolean;
  archived: boolean;
  locked: boolean;
  lastMessageId: string | null;
}

export interface MemberRoles {
  userId: string;
  bot: boolean;
  roles: string[];
}

/** Channels the server itself uses for something, which must stay as visible as they are. */
export interface SpecialChannels {
  rules: string | null;
  system: string | null;
  publicUpdates: string | null;
  safetyAlerts: string | null;
}

/** An answer that decides what happens next. Anything else, such as an outage, is thrown. */
export type Failure =
  /** The channel, message or role is gone. */
  | { kind: 'missing' }
  | { kind: 'forbidden' }
  /** Only from writing one person's entry: they aren't in the server. */
  | { kind: 'unknown_member' }
  | {
      kind: 'limit';
      limit: 'channels' | 'category' | 'overwrites' | 'roles' | 'threads' | 'thread_members';
    };

export type Result<T = void> = { ok: true; value: T } | { ok: false; failure: Failure };

export interface ChannelEdit {
  name?: string;
  parentId?: string | null;
  /** The complete list, at most 100. Whatever is left out is removed. */
  overwrites?: readonly Overwrite[];
}

/**
 * Everything the bot does in Discord for games and the directory. No other module makes
 * these requests, so a test can put a fake server behind this interface.
 *
 * - Every request goes through the client's `BackgroundGate`, and may throw
 *   `BackgroundHaltedError`.
 * - `reason` is shown in the server's audit log.
 * - A request that creates something is sent once and never repeated by the library: the
 *   first try may have worked although its answer was lost. Look before trying again.
 */
export interface DiscordActions {
  readonly botId: string;

  // -- From the cache, without a request ----------------------------------------------------

  /** Null while Discord hasn't sent the server, which says nothing about what is in it. */
  cachedChannels(guildId: string): ChannelInfo[] | null;
  /** One of them, for a fraction of the work. Undefined when it isn't there, or as above. */
  cachedChannel(guildId: string, channelId: string | null): ChannelInfo | undefined;
  /** How long until Discord takes another change to who sees a channel or has a role. */
  cooldownMs(guildId: string): number;
  /** Every role, `@everyone` included, or null as above. */
  cachedRoleIds(guildId: string): ReadonlySet<string> | null;
  cachedRoles(guildId: string): RoleInfo[] | null;
  /**
   * Whether a role isn't below the bot's highest, so that the bot can't give or delete it.
   * Null as above, or when the role isn't there.
   */
  isRoleAbove(guildId: string, roleId: string): boolean | null;
  specialChannels(guildId: string): SpecialChannels | null;
  /** What the bot may do in the server as a whole, or null as above. */
  botPermissions(guildId: string): bigint | null;
  /** Whether the bot may see a category and change what is in it. False when it isn't there. */
  canManage(guildId: string, channelId: string): boolean;
  /** Whether someone with these roles sees a channel now. False when it isn't there. */
  canSee(guildId: string, channelId: string, userId: string, roleIds: readonly string[]): boolean;

  // -- Channels -----------------------------------------------------------------------------

  listChannels(guildId: string): Promise<Result<ChannelInfo[]>>;
  getChannel(guildId: string, channelId: string): Promise<Result<ChannelInfo>>;
  createChannel(
    guildId: string,
    input: {
      kind: 'category' | 'text';
      name: string;
      parentId?: string | null;
      /** At most 100. People who aren't in the server are left out without an error. */
      overwrites?: readonly Overwrite[];
      topic?: string;
    },
    reason: string,
  ): Promise<Result<ChannelInfo>>;
  editChannel(
    guildId: string,
    channelId: string,
    edit: ChannelEdit,
    reason: string,
  ): Promise<Result<ChannelInfo>>;
  /** A channel that is gone already counts as deleted. */
  deleteChannel(guildId: string, channelId: string, reason: string): Promise<Result>;
  putOverwrite(
    guildId: string,
    channelId: string,
    overwrite: Overwrite,
    reason: string,
  ): Promise<Result>;
  /** An entry that isn't there counts as deleted. */
  deleteOverwrite(guildId: string, channelId: string, id: string, reason: string): Promise<Result>;
  /** Sets positions in one request. Never moves anything to another category. */
  setPositions(
    guildId: string,
    positions: readonly { id: string; position: number }[],
    reason: string,
  ): Promise<Result>;

  // -- Roles --------------------------------------------------------------------------------

  listRoles(guildId: string): Promise<Result<RoleInfo[]>>;
  /** How many people have each role, by role. `@everyone` isn't in it. */
  roleHolders(guildId: string): Promise<Result<ReadonlyMap<string, number>>>;
  /** Without any permissions, and not shown separately in the member list. */
  createRole(guildId: string, name: string, reason: string): Promise<Result<RoleInfo>>;
  renameRole(guildId: string, roleId: string, name: string, reason: string): Promise<Result>;
  /** One that is gone already counts as deleted. */
  deleteRole(guildId: string, roleId: string, reason: string): Promise<Result>;
  /** `missing` means the role is gone. Giving or taking it twice changes nothing. */
  grantRole(guildId: string, userId: string, roleId: string, reason: string): Promise<Result>;
  revokeRole(guildId: string, userId: string, roleId: string, reason: string): Promise<Result>;
  /** One person's roles, asked for now. */
  memberRoles(guildId: string, userId: string): Promise<Result<string[]>>;
  /** Up to 1,000 people of the server, those with an id above `after`, lowest first. */
  listMembers(guildId: string, after: string): Promise<Result<MemberRoles[]>>;

  // -- Threads ------------------------------------------------------------------------------

  /** A private one that only the bot adds people to, and that hides after 7 quiet days. */
  createThread(
    guildId: string,
    parentId: string,
    name: string,
    reason: string,
  ): Promise<Result<ThreadInfo>>;
  getThread(guildId: string, threadId: string): Promise<Result<ThreadInfo>>;
  /** Discord refuses to lock an archived thread, so open it first. */
  editThread(
    guildId: string,
    threadId: string,
    edit: { archived?: boolean; locked?: boolean; name?: string },
    reason: string,
  ): Promise<Result>;
  /** Threads of the whole server that aren't archived. */
  activeThreads(guildId: string): Promise<Result<ThreadInfo[]>>;
  /** Threads of one channel, the archived ones newest first and at most 100 of each kind. */
  threadsIn(guildId: string, channelId: string): Promise<Result<ThreadInfo[]>>;
  /** Leaves a line in the thread that nobody can delete, unless they are in it already. */
  addToThread(guildId: string, threadId: string, userId: string): Promise<Result>;
  /** Leaves a line as well. Someone who isn't in it counts as removed. */
  removeFromThread(guildId: string, threadId: string, userId: string): Promise<Result>;
  threadMembers(guildId: string, threadId: string): Promise<Result<string[]>>;

  // -- Messages -----------------------------------------------------------------------------

  /** Finds a recent message of the bot's by something it holds, see {@link markOf}. */
  findMessage(
    guildId: string,
    channelId: string,
    mark: string,
  ): Promise<Result<{ messageId: string } | null>>;
  /** Finds the message at the top of a game's channel, among its first and its newest messages. */
  findIntroduction(
    guildId: string,
    channelId: string,
    gameId: number,
  ): Promise<Result<{ messageId: string } | null>>;
  sendMessage(
    guildId: string,
    channelId: string,
    view: MessageView,
  ): Promise<Result<{ messageId: string }>>;
  editMessage(
    guildId: string,
    channelId: string,
    messageId: string,
    view: MessageView,
  ): Promise<Result>;
  /** The newest messages, newest first: who wrote them, and nothing of what they say. */
  recentMessages(
    guildId: string,
    channelId: string,
    limit: number,
  ): Promise<Result<{ id: string; authorId: string }[]>>;
  /** Up to 100 messages from before a message or a moment, newest first. */
  messagesBefore(
    guildId: string,
    channelId: string,
    before: string,
  ): Promise<Result<WrittenMessage[]>>;
}

export interface WrittenMessage {
  id: string;
  authorId: string;
  /** Whether a person wrote it, see {@link isWritten}. */
  written: boolean;
}

/**
 * Whether a person wrote this message here. A forward is a person's too, but mostly a copy of
 * something from elsewhere. None of this needs the Message Content intent.
 */
export function isWritten(
  m: Pick<APIMessage, 'type' | 'author' | 'webhook_id' | 'flags' | 'message_reference'>,
): boolean {
  return (
    (m.type === MessageType.Default || m.type === MessageType.Reply) &&
    !m.author.bot &&
    !m.webhook_id &&
    ((m.flags ?? 0) & MessageFlags.IsCrosspost) === 0 &&
    m.message_reference?.type !== MessageReferenceType.Forward
  );
}

/** Recognises a message by one of its buttons. Quoted, so that `…:1` isn't found in `…:12`. */
export function markOf(customId: string): string {
  return JSON.stringify(customId);
}

/**
 * Whether a message is the one at the top of a game's channel. A welcome message has the same
 * button to leave, but not in a box.
 */
export function isIntroduction(
  components: readonly { type: number }[] | undefined,
  gameId: number,
): boolean {
  const mark = markOf(ids.leave.ask(gameId));
  return (components ?? []).some(
    (c) => c.type === ComponentType.Container && JSON.stringify(c).includes(mark),
  );
}

/** Without one of these nothing here works. The invite asks for more, for threads and archives. */
const ESSENTIAL = PermissionsBitField.resolve([
  'ViewChannel',
  'SendMessages',
  'ReadMessageHistory',
  'ManageChannels',
  'ManageRoles',
]);

/** Which permissions have to be back before anything can change, as Discord names them. */
export function missingEssentials(held: bigint): string[] {
  return missingPermissions(new PermissionsBitField(held | (INVITE_PERMISSIONS & ~ESSENTIAL)));
}

const CODES: Record<number, Failure> = {
  10003: { kind: 'missing' },
  10004: { kind: 'missing' },
  10008: { kind: 'missing' },
  10011: { kind: 'missing' },
  50001: { kind: 'forbidden' },
  50013: { kind: 'forbidden' },
  30005: { kind: 'limit', limit: 'roles' },
  30013: { kind: 'limit', limit: 'channels' },
  30060: { kind: 'limit', limit: 'overwrites' },
  30033: { kind: 'limit', limit: 'thread_members' },
  160006: { kind: 'limit', limit: 'threads' },
  // For a person's entry, "unknown overwrite" means the person is unknown.
  10009: { kind: 'unknown_member' },
  10007: { kind: 'unknown_member' },
  10013: { kind: 'unknown_member' },
};

export function failureOf(err: unknown): Failure | undefined {
  if (!(err instanceof DiscordAPIError)) return undefined;
  if (channelLimitOf(err) === 'category') return { kind: 'limit', limit: 'category' };
  return CODES[Number(err.code)] ?? (err.status === 403 ? { kind: 'forbidden' } : undefined);
}

async function attempt<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (err) {
    const failure = failureOf(err);
    if (!failure) throw err;
    return { ok: false, failure };
  }
}

const gone = async (result: Promise<Result>): Promise<Result> => {
  const r = await result;
  return !r.ok && r.failure.kind === 'missing' ? { ok: true, value: undefined } : r;
};

type AnyChannel = APITextChannel | APIGuildCategoryChannel;

const kindOf = (type: ChannelType): ChannelInfo['kind'] =>
  type === ChannelType.GuildCategory
    ? 'category'
    : type === ChannelType.GuildText
      ? 'text'
      : type === ChannelType.GuildVoice || type === ChannelType.GuildStageVoice
        ? 'voice'
        : 'other';

function fromApi(data: AnyChannel): ChannelInfo {
  return {
    id: data.id,
    kind: kindOf(data.type),
    name: data.name,
    parentId: data.parent_id ?? null,
    position: data.position,
    overwrites: (data.permission_overwrites ?? []).map((o) => ({
      id: o.id,
      type: o.type === 1 ? OVERWRITE_MEMBER : OVERWRITE_ROLE,
      allow: BigInt(o.allow),
      deny: BigInt(o.deny),
    })),
    hidden: ((data.flags ?? 0) & ChannelFlags.ChannelObfuscated) !== 0,
    lastMessageId: ('last_message_id' in data && data.last_message_id) || null,
  };
}

function fromCache(channel: NonThreadGuildBasedChannel): ChannelInfo {
  return {
    id: channel.id,
    kind: kindOf(channel.type),
    name: channel.name,
    parentId: channel.parentId,
    position: channel.rawPosition,
    overwrites: [...channel.permissionOverwrites.cache.values()].map((o) => ({
      id: o.id,
      type: Number(o.type) === 1 ? OVERWRITE_MEMBER : OVERWRITE_ROLE,
      allow: o.allow.bitfield,
      deny: o.deny.bitfield,
    })),
    hidden: channel.flags?.has(ChannelFlags.ChannelObfuscated) ?? false,
    lastMessageId: null,
  };
}

const fromRole = (r: APIRole): RoleInfo => ({
  id: r.id,
  name: r.name,
  managed: r.managed,
  permissions: BigInt(r.permissions),
});

const fromThread = (t: APIThreadChannel): ThreadInfo => ({
  id: t.id,
  name: t.name,
  parentId: t.parent_id ?? null,
  ownerId: t.owner_id ?? null,
  isPrivate: t.type === ChannelType.PrivateThread,
  archived: t.thread_metadata?.archived ?? false,
  locked: t.thread_metadata?.locked ?? false,
  lastMessageId: t.last_message_id ?? null,
});

const toApi = (o: Overwrite): APIOverwrite => ({
  id: o.id,
  type: o.type,
  allow: o.allow.toString(),
  deny: o.deny.toString(),
});

function messageBody(view: MessageView): Record<string, unknown> {
  return {
    components: view.components.map((c) => c.toJSON()),
    flags: view.flags,
    allowed_mentions: view.allowedMentions,
  };
}

/** Throws instead of waiting for longer than `ms`. The longest of these is what it would wait. */
const patience = (ms: number) => ({
  rejectOnRateLimit: (limit: RateLimitData): boolean =>
    Math.max(limit.timeToReset, limit.retryAfter, limit.sublimitTimeout) > ms,
});

/** An edit that Discord would refuse is a mistake in the caller, so say which. */
function checkEntries(overwrites: readonly Overwrite[] | undefined): void {
  if ((overwrites?.length ?? 0) > DISCORD_LIMITS.overwritesPerRequest) {
    throw new Error(`${overwrites!.length} overwrites in one request, and Discord takes 100`);
  }
}

const commandPermissionsSchema = z.array(
  z.object({
    id: z.string(),
    permissions: z.array(z.object({ id: z.string(), type: z.number(), permission: z.boolean() })),
  }),
);

const MEMBERS_PER_PAGE = 1000;
const WEEK_MINUTES = 10_080;
/**
 * Waiting longer than this for a limit would hold up the server's queue. The library would
 * wait two days for one that a server used up, such as the 250 new roles in 48 hours.
 */
const LIMIT_WAIT_MS = 30_000;
/** The same for whatever has another time to be tried, such as new names. */
const LIMIT_WAIT_SHORT_MS = 10_000;
const REQUEST_MS = 8_000;

const DIRECTORY_NAME = 'pick-your-games';
const DIRECTORY_MARK = markOf(ids.dir.choose());
/** How many messages are looked through for one of the bot's own. */
const SEARCHED = 50;

/** The real thing, over the client's REST connection and cache. */
export class RestDiscordActions implements DiscordActions {
  private working: REST | undefined;
  private once: REST | undefined;
  private impatient: REST | undefined;
  /** Per channel, or per server for roles: when the limit that was used up is over. */
  private readonly usedUp = new Map<string, { guildId: string; until: number }>();
  /** The answer to a request says for which channel, but not for which server. */
  private readonly guildOf = new Map<string, string>();

  constructor(private readonly client: Client) {}

  /** The bot's own ID, for a client that never connects to the gateway. */
  private self: string | undefined;

  get botId(): string {
    const id = this.client.user?.id ?? this.self;
    if (!id) throw new Error('Not connected to Discord yet');
    return id;
  }

  /**
   * For everything else. The server's queue waits for these, and so do its members, so it
   * gives up sooner than the client's own.
   */
  private get rest(): REST {
    return (this.working ??= this.connection({
      retries: 1,
      timeout: REQUEST_MS,
      ...patience(LIMIT_WAIT_MS),
    }));
  }

  /** For requests that create something. It has no retries, see {@link DiscordActions}. */
  private get creating(): REST {
    return (this.once ??= this.connection({ retries: 0, ...patience(LIMIT_WAIT_SHORT_MS) }));
  }

  /**
   * For new names. Discord takes two in ten minutes for one channel, and the library would
   * wait for that inside the server's queue. This throws instead, and the caller tries later.
   */
  private get renaming(): REST {
    return (this.impatient ??= this.connection(patience(LIMIT_WAIT_SHORT_MS)));
  }

  /** Like the client's own, and heard by whoever listens to that one, such as the metrics. */
  private connection(options: Partial<REST['options']>): REST {
    const { rest, token } = this.client;
    const own = new REST({ ...rest.options, ...options });
    for (const event of [
      RESTEvents.Response,
      RESTEvents.InvalidRequestWarning,
      RESTEvents.RateLimited,
    ] as const) {
      own.on(event, (...args: unknown[]) => {
        (rest as unknown as { emit(name: string, ...args: unknown[]): void }).emit(event, ...args);
      });
    }
    own.on(RESTEvents.Response, ({ path }, { headers }) => this.noteLimit(path, headers));
    return own.setToken(token ?? '');
  }

  private noteLimit(path: string, headers: { get(name: string): string | null }): void {
    const [, id, what] =
      /^\/(?:channels|guilds)\/(\d+)\/(permissions|thread-members|members\/\d+\/roles)\//.exec(
        path,
      ) ?? [];
    if (!id || !what) return;
    const guildId = what.startsWith('members') ? id : this.guildOf.get(id);
    const seconds = Number(headers.get('x-ratelimit-reset-after'));
    if (guildId && headers.get('x-ratelimit-remaining') === '0' && seconds > 0) {
      this.usedUp.set(id, { guildId, until: performance.now() + seconds * 1000 });
    }
  }

  cooldownMs(guildId: string): number {
    const now = performance.now();
    let until = now;
    for (const [id, limit] of this.usedUp) {
      if (limit.until <= now) this.usedUp.delete(id);
      else if (limit.guildId === guildId) until = Math.max(until, limit.until);
    }
    return until - now;
  }

  private guild(guildId: string) {
    const guild = this.client.guilds.cache.get(guildId);
    return guild?.available ? guild : undefined;
  }

  cachedChannels(guildId: string): ChannelInfo[] | null {
    const guild = this.guild(guildId);
    if (!guild) return null;
    return [...guild.channels.cache.values()].flatMap((c) => (c.isThread() ? [] : [fromCache(c)]));
  }

  cachedChannel(guildId: string, channelId: string | null): ChannelInfo | undefined {
    const channel = channelId && this.guild(guildId)?.channels.cache.get(channelId);
    return channel && !channel.isThread() ? fromCache(channel) : undefined;
  }

  cachedRoleIds(guildId: string): ReadonlySet<string> | null {
    const guild = this.guild(guildId);
    return guild ? new Set(guild.roles.cache.keys()) : null;
  }

  cachedRoles(guildId: string): RoleInfo[] | null {
    const guild = this.guild(guildId);
    if (!guild) return null;
    return [...guild.roles.cache.values()].map((r) => ({
      id: r.id,
      name: r.name,
      managed: r.managed,
      permissions: r.permissions.bitfield,
    }));
  }

  isRoleAbove(guildId: string, roleId: string): boolean | null {
    const guild = this.guild(guildId);
    const mine = guild?.members.me?.roles.highest;
    const role = guild?.roles.cache.get(roleId);
    // New roles share position 1 with the bot's own. Of those, the oldest is the highest.
    return mine && role ? role.comparePositionTo(mine) >= 0 : null;
  }

  specialChannels(guildId: string): SpecialChannels | null {
    const guild = this.guild(guildId);
    if (!guild) return null;
    return {
      rules: guild.rulesChannelId,
      system: guild.systemChannelId,
      publicUpdates: guild.publicUpdatesChannelId,
      safetyAlerts: guild.safetyAlertsChannelId,
    };
  }

  botPermissions(guildId: string): bigint | null {
    return this.guild(guildId)?.members.me?.permissions.bitfield ?? null;
  }

  canManage(guildId: string, channelId: string): boolean {
    const guild = this.guild(guildId);
    const me = guild?.members.me;
    const channel = guild?.channels.cache.get(channelId);
    if (!me || !channel || channel.isThread()) return false;
    const needed = [
      PermissionsBitField.Flags.ViewChannel,
      PermissionsBitField.Flags.ManageChannels,
    ];
    return channel.permissionsFor(me).has(needed);
  }

  canSee(guildId: string, channelId: string, userId: string, roleIds: readonly string[]): boolean {
    const guild = this.guild(guildId);
    const channel = this.cachedChannel(guildId, channelId);
    if (!guild || !channel || channel.hidden) return false;
    if (guild.ownerId === userId) return true;
    const permissions = [guildId, ...roleIds].reduce(
      (all, id) => all | (guild.roles.cache.get(id)?.permissions.bitfield ?? 0n),
      0n,
    );
    return seesChannel({ guildId, userId, roleIds, permissions, overwrites: channel.overwrites });
  }

  /**
   * Puts an answer into the cache at once. The gateway event with the same news comes a
   * moment later, and the next step may already need to know what is in a category.
   */
  private remember(guildId: string, data: AnyChannel): ChannelInfo {
    const guild = this.guild(guildId);
    const channels = this.client.channels as unknown as {
      _add(data: AnyChannel, guild: unknown): unknown;
    };
    if (guild) channels._add(data, guild);
    return fromApi(data);
  }

  /** Asks who the bot is, which is otherwise known from connecting. */
  async identify(): Promise<string> {
    const { id } = (await this.rest.get(Routes.user())) as APIUser;
    return (this.self = id);
  }

  /** `missing` or `forbidden` when the bot isn't in the server. */
  serverName(guildId: string): Promise<Result<string>> {
    return attempt(
      async () => ((await this.rest.get(Routes.guild(guildId))) as { name: string }).name,
    );
  }

  /** The server's own rules about who may use the bot's commands. Throws when refused. */
  async commandPermissions(guildId: string): Promise<CommandPermissions[]> {
    const applicationId = this.client.application?.id ?? this.botId;
    const route = Routes.guildApplicationCommandsPermissions(applicationId, guildId);
    return commandPermissionsSchema.parse(await this.rest.get(route));
  }

  listChannels(guildId: string): Promise<Result<ChannelInfo[]>> {
    return attempt(async () => {
      const list = (await this.rest.get(Routes.guildChannels(guildId))) as AnyChannel[];
      return list.map(fromApi);
    });
  }

  getChannel(guildId: string, channelId: string): Promise<Result<ChannelInfo>> {
    return attempt(async () =>
      this.remember(guildId, (await this.rest.get(Routes.channel(channelId))) as AnyChannel),
    );
  }

  createChannel(
    guildId: string,
    input: Parameters<DiscordActions['createChannel']>[1],
    reason: string,
  ): Promise<Result<ChannelInfo>> {
    checkEntries(input.overwrites);
    return attempt(async () =>
      this.remember(
        guildId,
        (await this.creating.post(Routes.guildChannels(guildId), {
          reason,
          body: {
            name: input.name,
            type: input.kind === 'category' ? ChannelType.GuildCategory : ChannelType.GuildText,
            ...(input.parentId ? { parent_id: input.parentId } : {}),
            ...(input.topic ? { topic: input.topic } : {}),
            ...(input.overwrites ? { permission_overwrites: input.overwrites.map(toApi) } : {}),
          },
        })) as AnyChannel,
      ),
    );
  }

  editChannel(
    guildId: string,
    channelId: string,
    edit: ChannelEdit,
    reason: string,
  ): Promise<Result<ChannelInfo>> {
    checkEntries(edit.overwrites);
    const rest = edit.name === undefined ? this.rest : this.renaming;
    return attempt(async () =>
      this.remember(
        guildId,
        (await rest.patch(Routes.channel(channelId), {
          reason,
          body: {
            ...(edit.name === undefined ? {} : { name: edit.name }),
            ...(edit.parentId === undefined ? {} : { parent_id: edit.parentId }),
            ...(edit.overwrites ? { permission_overwrites: edit.overwrites.map(toApi) } : {}),
          },
        })) as AnyChannel,
      ),
    );
  }

  deleteChannel(_guildId: string, channelId: string, reason: string): Promise<Result> {
    return gone(
      attempt(async () => {
        await this.rest.delete(Routes.channel(channelId), { reason });
      }),
    );
  }

  putOverwrite(
    guildId: string,
    channelId: string,
    { id, type, allow, deny }: Overwrite,
    reason: string,
  ): Promise<Result> {
    this.guildOf.set(channelId, guildId);
    return attempt(async () => {
      await this.rest.put(Routes.channelPermission(channelId, id), {
        reason,
        body: { type, allow: allow.toString(), deny: deny.toString() },
      });
    });
  }

  async deleteOverwrite(
    guildId: string,
    channelId: string,
    id: string,
    reason: string,
  ): Promise<Result> {
    this.guildOf.set(channelId, guildId);
    const result = await attempt(async () => {
      await this.rest.delete(Routes.channelPermission(channelId, id), { reason });
    });
    const absent = !result.ok && result.failure.kind === 'unknown_member';
    return absent ? { ok: true, value: undefined } : result;
  }

  setPositions(
    guildId: string,
    positions: readonly { id: string; position: number }[],
    reason: string,
  ): Promise<Result> {
    return attempt(async () => {
      await this.rest.patch(Routes.guildChannels(guildId), { reason, body: positions });
    });
  }

  // -- Roles --------------------------------------------------------------------------------

  listRoles(guildId: string): Promise<Result<RoleInfo[]>> {
    return attempt(async () =>
      ((await this.rest.get(Routes.guildRoles(guildId))) as APIRole[]).map(fromRole),
    );
  }

  roleHolders(guildId: string): Promise<Result<ReadonlyMap<string, number>>> {
    return attempt(async () => {
      const counts = await this.rest.get(`${Routes.guildRoles(guildId)}/member-counts`);
      return new Map(Object.entries(counts as Record<string, number>));
    });
  }

  createRole(guildId: string, name: string, reason: string): Promise<Result<RoleInfo>> {
    return attempt(async () =>
      fromRole(
        (await this.creating.post(Routes.guildRoles(guildId), {
          reason,
          body: { name, permissions: '0', hoist: false, mentionable: false },
        })) as APIRole,
      ),
    ).catch((err: unknown) => {
      // It lasts for up to two days. Games do without a role until then, and nothing waits.
      if (!(err instanceof RateLimitError)) throw err;
      return { ok: false, failure: { kind: 'limit', limit: 'roles' } };
    });
  }

  renameRole(guildId: string, roleId: string, name: string, reason: string): Promise<Result> {
    return attempt(async () => {
      await this.rest.patch(Routes.guildRole(guildId, roleId), { reason, body: { name } });
    });
  }

  deleteRole(guildId: string, roleId: string, reason: string): Promise<Result> {
    return gone(
      attempt(async () => {
        await this.rest.delete(Routes.guildRole(guildId, roleId), { reason });
      }),
    );
  }

  grantRole(guildId: string, userId: string, roleId: string, reason: string): Promise<Result> {
    return attempt(async () => {
      await this.rest.put(Routes.guildMemberRole(guildId, userId, roleId), { reason });
    });
  }

  revokeRole(guildId: string, userId: string, roleId: string, reason: string): Promise<Result> {
    return attempt(async () => {
      await this.rest.delete(Routes.guildMemberRole(guildId, userId, roleId), { reason });
    });
  }

  memberRoles(guildId: string, userId: string): Promise<Result<string[]>> {
    return attempt(async () => {
      const route = Routes.guildMember(guildId, userId);
      return ((await this.rest.get(route)) as APIGuildMember).roles;
    });
  }

  listMembers(guildId: string, after: string): Promise<Result<MemberRoles[]>> {
    return attempt(async () => {
      const page = (await this.rest.get(Routes.guildMembers(guildId), {
        query: new URLSearchParams({ limit: String(MEMBERS_PER_PAGE), after }),
      })) as APIGuildMember[];
      return page.map((m) => ({ userId: m.user.id, bot: m.user.bot ?? false, roles: m.roles }));
    });
  }

  // -- Threads ------------------------------------------------------------------------------

  createThread(
    _guildId: string,
    parentId: string,
    name: string,
    reason: string,
  ): Promise<Result<ThreadInfo>> {
    return attempt(async () =>
      fromThread(
        (await this.creating.post(Routes.threads(parentId), {
          reason,
          body: {
            name,
            type: ChannelType.PrivateThread,
            auto_archive_duration: WEEK_MINUTES,
            invitable: false,
          },
        })) as APIThreadChannel,
      ),
    );
  }

  getThread(_guildId: string, threadId: string): Promise<Result<ThreadInfo>> {
    return attempt(async () =>
      fromThread((await this.rest.get(Routes.channel(threadId))) as APIThreadChannel),
    );
  }

  editThread(
    _guildId: string,
    threadId: string,
    edit: { archived?: boolean; locked?: boolean; name?: string },
    reason: string,
  ): Promise<Result> {
    const rest = edit.name === undefined ? this.rest : this.renaming;
    return attempt(async () => {
      await rest.patch(Routes.channel(threadId), { reason, body: edit });
    });
  }

  activeThreads(guildId: string): Promise<Result<ThreadInfo[]>> {
    return attempt(async () => this.threads(Routes.guildActiveThreads(guildId)));
  }

  threadsIn(guildId: string, channelId: string): Promise<Result<ThreadInfo[]>> {
    return attempt(async () => {
      const active = await this.threads(Routes.guildActiveThreads(guildId));
      return [
        ...active.filter((t) => t.parentId === channelId),
        ...(await this.threads(Routes.channelThreads(channelId, 'public'))),
        ...(await this.threads(Routes.channelThreads(channelId, 'private'))),
      ];
    });
  }

  private async threads(route: `/${string}`): Promise<ThreadInfo[]> {
    const { threads } = (await this.rest.get(route)) as { threads: APIThreadChannel[] };
    return threads.map(fromThread);
  }

  addToThread(guildId: string, threadId: string, userId: string): Promise<Result> {
    this.guildOf.set(threadId, guildId);
    return attempt(async () => {
      await this.rest.put(Routes.threadMembers(threadId, userId));
    });
  }

  removeFromThread(guildId: string, threadId: string, userId: string): Promise<Result> {
    this.guildOf.set(threadId, guildId);
    return attempt(async () => {
      await this.rest.delete(Routes.threadMembers(threadId, userId));
    });
  }

  threadMembers(_guildId: string, threadId: string): Promise<Result<string[]>> {
    return attempt(async () => {
      const members = (await this.rest.get(Routes.threadMembers(threadId))) as {
        user_id: string;
      }[];
      return members.map((m) => m.user_id);
    });
  }

  // -- Messages -----------------------------------------------------------------------------

  findMessage(
    _guildId: string,
    channelId: string,
    mark: string,
  ): Promise<Result<{ messageId: string } | null>> {
    return attempt(() => this.ownMessageWith(channelId, mark));
  }

  findIntroduction(
    _guildId: string,
    channelId: string,
    gameId: number,
  ): Promise<Result<{ messageId: string } | null>> {
    return attempt(async () => {
      const newest = await this.messages(channelId, SEARCHED);
      // Discord answers this with the oldest ones.
      const oldest =
        newest.length < SEARCHED ? [] : await this.messages(channelId, SEARCHED, { after: '0' });
      const own = [...oldest, ...newest].find(
        (m) => m.author.id === this.botId && isIntroduction(m.components, gameId),
      );
      return own ? { messageId: own.id } : null;
    });
  }

  sendMessage(
    _guildId: string,
    channelId: string,
    view: MessageView,
  ): Promise<Result<{ messageId: string }>> {
    return attempt(async () => {
      const sent = (await this.creating.post(Routes.channelMessages(channelId), {
        body: messageBody(view),
      })) as APIMessage;
      return { messageId: sent.id };
    });
  }

  editMessage(
    _guildId: string,
    channelId: string,
    messageId: string,
    view: MessageView,
  ): Promise<Result> {
    return attempt(async () => {
      await this.rest.patch(Routes.channelMessage(channelId, messageId), {
        body: messageBody(view),
      });
    });
  }

  recentMessages(
    _guildId: string,
    channelId: string,
    limit: number,
  ): Promise<Result<{ id: string; authorId: string }[]>> {
    return attempt(async () =>
      (await this.messages(channelId, limit)).map((m) => ({ id: m.id, authorId: m.author.id })),
    );
  }

  messagesBefore(
    _guildId: string,
    channelId: string,
    before: string,
  ): Promise<Result<WrittenMessage[]>> {
    return attempt(async () =>
      (await this.messages(channelId, 100, { before })).map((m) => ({
        id: m.id,
        authorId: m.author.id,
        written: isWritten(m),
      })),
    );
  }

  private async messages(
    channelId: string,
    limit: number,
    where: { after?: string; before?: string } = {},
  ): Promise<APIMessage[]> {
    return (await this.rest.get(Routes.channelMessages(channelId), {
      query: new URLSearchParams({ limit: String(limit), ...where }),
    })) as APIMessage[];
  }

  // -- The directory ------------------------------------------------------------------------

  async createDirectoryChannel(
    guildId: string,
    options: { adoptCreatedAfter?: Date } = {},
  ): Promise<{ channelId: string }> {
    const held = this.botPermissions(guildId);
    if (held === null) throw new Error('The server is not available');
    const overwrites = directoryOverwrites(guildId, this.botId, held);
    if (options.adoptCreatedAfter) {
      const list = unwrap(await this.listChannels(guildId));
      const lost = findLost(list, {
        name: DIRECTORY_NAME,
        createdAfter: options.adoptCreatedAfter,
        overwrites,
        taken: new Set(),
      });
      if (lost) return { channelId: lost.id };
    }
    const created = unwrap(
      await this.createChannel(
        guildId,
        { kind: 'text', name: DIRECTORY_NAME, overwrites },
        'Where people choose their games',
      ),
    );
    return { channelId: created.id };
  }

  findDirectoryMessage(_guildId: string, channelId: string): Promise<{ messageId: string } | null> {
    return this.ownMessageWith(channelId, DIRECTORY_MARK);
  }

  private async ownMessageWith(
    channelId: string,
    mark: string,
  ): Promise<{ messageId: string } | null> {
    const messages = await this.messages(channelId, SEARCHED);
    const own = messages.find(
      (m) => m.author.id === this.botId && JSON.stringify(m.components ?? []).includes(mark),
    );
    return own ? { messageId: own.id } : null;
  }

  async sendDirectoryMessage(
    guildId: string,
    channelId: string,
    view: MessageView,
  ): Promise<{ messageId: string }> {
    return unwrap(await this.sendMessage(guildId, channelId, view));
  }

  editDirectoryMessage(
    _guildId: string,
    channelId: string,
    messageId: string,
    view: MessageView,
  ): Promise<MessageState> {
    return messageState(() =>
      this.rest.patch(Routes.channelMessage(channelId, messageId), {
        body: messageBody(view),
      }),
    );
  }

  checkDirectoryMessage(
    _guildId: string,
    channelId: string,
    messageId: string,
  ): Promise<MessageState> {
    return messageState(() => this.rest.get(Routes.channelMessage(channelId, messageId)));
  }
}

type MessageState = 'ok' | 'message_gone' | 'channel_gone';

async function messageState(request: () => Promise<unknown>): Promise<MessageState> {
  try {
    await request();
    return 'ok';
  } catch (err) {
    const code = err instanceof DiscordAPIError ? Number(err.code) : 0;
    if (code === 10008) return 'message_gone';
    if (code === 10003) return 'channel_gone';
    throw err;
  }
}

/** A failure where the caller has no other plan. */
export class DiscordRefusedError extends Error {
  constructor(readonly failure: Failure) {
    super(
      `Discord refused: ${failure.kind === 'limit' ? `limit of ${failure.limit}` : failure.kind}`,
    );
    this.name = 'DiscordRefusedError';
  }
}

export function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new DiscordRefusedError(result.failure);
  return result.value;
}

/** Everyone reads, only the bot writes. */
function directoryOverwrites(guildId: string, botId: string, held: bigint): Overwrite[] {
  const settable = settableBits(held);
  return [
    { id: botId, type: OVERWRITE_MEMBER, allow: BOT_ACCESS & settable, deny: 0n },
    {
      id: guildId,
      type: OVERWRITE_ROLE,
      allow: (PERMISSIONS.viewChannel | PERMISSIONS.readMessageHistory) & settable,
      deny: READ_ONLY & settable,
    },
  ];
}

/**
 * A channel the bot made just before it stopped, so that nothing recorded its id: the right
 * name and entries, newer than the work it belongs to, and not in use.
 *
 * The bot's and `@everyone`'s entries must be exactly what the bot sets. A person's channel
 * that happens to share the name isn't taken over.
 */
export function findLost(
  channels: readonly ChannelInfo[],
  wanted: {
    name: string;
    kind?: 'category' | 'text';
    createdAfter: Date;
    /** Those of the bot and `@everyone`. Others aren't compared. */
    overwrites: readonly Overwrite[];
    taken: ReadonlySet<string>;
  },
): ChannelInfo | undefined {
  return channels.find(
    (c) =>
      c.kind === (wanted.kind ?? 'text') &&
      c.name === wanted.name &&
      !c.hidden &&
      !wanted.taken.has(c.id) &&
      // Discord's clock and ours may differ a little.
      snowflakeTime(c.id).getTime() >= wanted.createdAfter.getTime() - 60_000 &&
      wanted.overwrites.every((w) =>
        c.overwrites.some(
          (o) => o.id === w.id && o.type === w.type && o.allow === w.allow && o.deny === w.deny,
        ),
      ),
  );
}

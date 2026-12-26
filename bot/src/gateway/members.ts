import { randomBytes } from 'node:crypto';
import { Events, GatewayOpcodes } from 'discord.js';
import { z } from 'zod';

export interface MemberInfo {
  bot: boolean;
  roles: readonly string[];
}

export interface MemberDirectoryDeps {
  /** Sends a gateway payload on the server's shard. Throws if there is no connection. */
  send: (guildId: string, payload: unknown) => void;
  /** The servers that track only some roles, or just the given one if it does. */
  loadTrackedRoles: (guildId?: string) => Promise<Map<string, string[]>>;
  /** False for a server on another process's shards, which looks after its settings. */
  serves?: (guildId: string) => boolean;
  onLookup?: (members: number) => void;
  /** How long to collect people before asking Discord. */
  batchMs?: number;
  timeoutMs?: number;
}

interface RawEmitter {
  on(event: string, listener: (packet: unknown) => void): unknown;
  off(event: string, listener: (packet: unknown) => void): unknown;
}

/** Discord's limit for one request. */
const MAX_PER_REQUEST = 100;
/** People known not to be bots. Far more than a bot sees, so clearing it is a last resort. */
const MAX_HUMANS = 1_000_000;

const id = z.string().regex(/^\d{1,20}$/);
const memberSchema = z.object({
  user: z.object({ id, bot: z.boolean().default(false) }),
  roles: z.array(id),
});
const guildSchema = z.object({
  id,
  unavailable: z.boolean().optional(),
  members: z.array(z.unknown()).catch([]),
});
const guildDeleteSchema = z.object({ id, unavailable: z.boolean().optional() });
const memberEventSchema = memberSchema.extend({ guild_id: id });
const memberRemoveSchema = z.object({ guild_id: id, user: z.object({ id }) });
const chunkSchema = z.object({
  guild_id: id,
  nonce: z.string(),
  chunk_count: z.number(),
  /** Strict: a member that can't be read must fail the lookup, not look like one who left. */
  members: z.array(memberSchema),
});
const rateLimitedSchema = z.object({ meta: z.object({ nonce: z.string() }) });
const packetSchema = z.object({ t: z.string(), d: z.unknown() });

type Answer = Map<string, MemberInfo | null>;

interface Batch {
  userIds: Set<string>;
  answer: Promise<Answer>;
}

interface Request {
  chunksLeft: number | undefined;
  found: Map<string, MemberInfo>;
  resolve: (found: Map<string, MemberInfo>) => void;
  reject: (err: Error) => void;
}

/**
 * Who is a bot, and who has which roles.
 *
 * A presence event says neither, and one REST call per event would be far too many. So this
 * reads both from events Discord sends anyway: the whole server on start and on invite, and
 * every change to a member after that. Roles are kept only for servers that track certain
 * roles. For anyone still unknown, {@link lookup} asks over the gateway, up to 100 people at
 * once, which costs no REST request.
 */
export class MemberDirectory {
  private readonly humans = new Set<string>();
  private readonly bots = new Set<string>();
  /** Only servers that track certain roles are in here. */
  private readonly trackedRoles = new Map<string, string[]>();
  private readonly roles = new Map<string, Map<string, readonly string[]>>();
  /** One string per role, instead of one per member who has it. */
  private readonly roleNames = new Map<string, string>();
  private readonly batches = new Map<string, Batch>();
  private readonly requests = new Map<string, Request>();
  private readonly leftListeners = new Set<(guildId: string, userId: string) => void>();
  private readonly rolesListeners = new Set<(guildId: string, userId: string) => void>();
  private readonly trackingListeners = new Set<(guildId: string) => void>();

  constructor(private readonly deps: MemberDirectoryDeps) {}

  /** Start before login, so that the first servers' roles are kept. */
  async start(): Promise<void> {
    for (const [guildId, roleIds] of await this.deps.loadTrackedRoles()) {
      if (this.serves(guildId)) this.trackedRoles.set(guildId, roleIds);
    }
  }

  attach(client: RawEmitter): () => void {
    const listener = (packet: unknown): void => this.handle(packet);
    client.on(Events.Raw, listener);
    return () => void client.off(Events.Raw, listener);
  }

  /** Undefined when Discord hasn't said. */
  isBot(userId: string): boolean | undefined {
    if (this.bots.has(userId)) return true;
    return this.humans.has(userId) ? false : undefined;
  }

  /** Null when not known, which is always the case where every role is tracked. */
  rolesOf(guildId: string, userId: string): readonly string[] | null {
    return this.roles.get(guildId)?.get(userId) ?? null;
  }

  onLeft(listener: (guildId: string, userId: string) => void): void {
    this.leftListeners.add(listener);
  }

  /** Someone's roles changed, in a server that tracks certain roles. */
  onRolesChanged(listener: (guildId: string, userId: string) => void): void {
    this.rolesListeners.add(listener);
  }

  /** An admin changed which roles a server tracks. */
  onTrackingChanged(listener: (guildId: string) => void): void {
    this.trackingListeners.add(listener);
  }

  private serves(guildId: string): boolean {
    return this.deps.serves?.(guildId) ?? true;
  }

  /**
   * Reads which roles are tracked again, for one server or for all. Every process hears of
   * every change, and listeners delete what no longer counts, so servers of others are left
   * alone.
   */
  async refresh(guildId?: string): Promise<void> {
    const now = await this.deps.loadTrackedRoles(guildId);
    const affected = guildId ? [guildId] : new Set([...now.keys(), ...this.trackedRoles.keys()]);
    for (const each of affected) {
      if (!this.serves(each)) continue;
      const before = this.trackedRoles.get(each) ?? [];
      const after = now.get(each) ?? [];
      if (after.length > 0) this.trackedRoles.set(each, after);
      else {
        this.trackedRoles.delete(each);
        this.roles.delete(each);
      }
      if ([...before].sort().join() !== [...after].sort().join()) {
        for (const listener of this.trackingListeners) listener(each);
      }
    }
  }

  /**
   * Asks Discord about people, sharing one request with everyone asked for in the same two
   * seconds. Every id is in the answer. Null means Discord answered in full and the person
   * isn't in the server. Throws if there was no complete answer.
   */
  async lookup(guildId: string, userIds: Iterable<string>): Promise<Answer> {
    const known: Answer = new Map();
    const asked = new Map<string, Promise<Answer>>();
    for (const userId of new Set(userIds)) {
      const bot = this.isBot(userId);
      const roles = this.rolesOf(guildId, userId);
      if (bot !== undefined && roles) known.set(userId, { bot, roles });
      else asked.set(userId, this.ask(guildId, userId));
    }
    await Promise.all(asked.values());
    for (const [userId, answer] of asked) known.set(userId, (await answer).get(userId) ?? null);
    return known;
  }

  handle(raw: unknown): void {
    const packet = packetSchema.safeParse(raw);
    if (!packet.success) return;
    const { t, d } = packet.data;
    switch (t) {
      case 'GUILD_CREATE': {
        const guild = guildSchema.safeParse(d);
        if (!guild.success || guild.data.unavailable) return;
        for (const each of guild.data.members) {
          const member = memberSchema.safeParse(each);
          if (member.success) this.remember(guild.data.id, member.data);
        }
        return;
      }
      case 'GUILD_MEMBER_ADD':
      case 'GUILD_MEMBER_UPDATE': {
        const member = memberEventSchema.safeParse(d);
        if (!member.success) return;
        const { guild_id: guildId, user } = member.data;
        const before = this.rolesOf(guildId, user.id);
        this.remember(guildId, member.data);
        const after = this.rolesOf(guildId, user.id);
        if (t === 'GUILD_MEMBER_UPDATE' && after && before?.join() !== after.join()) {
          for (const listener of this.rolesListeners) listener(guildId, user.id);
        }
        return;
      }
      case 'GUILD_MEMBER_REMOVE': {
        const member = memberRemoveSchema.safeParse(d);
        if (!member.success) return;
        const { guild_id: guildId, user } = member.data;
        this.roles.get(guildId)?.delete(user.id);
        for (const listener of this.leftListeners) listener(guildId, user.id);
        return;
      }
      case 'GUILD_DELETE': {
        const guild = guildDeleteSchema.safeParse(d);
        if (guild.success && !guild.data.unavailable) this.roles.delete(guild.data.id);
        return;
      }
      case 'GUILD_MEMBERS_CHUNK':
        return this.onChunk(d);
      case 'RATE_LIMITED': {
        const limited = rateLimitedSchema.safeParse(d);
        if (!limited.success) return;
        this.requests
          .get(limited.data.meta.nonce)
          ?.reject(new Error('Discord limited the member lookup'));
        return;
      }
      default:
    }
  }

  /** Adds one person to the server's open batch. */
  private ask(guildId: string, userId: string): Promise<Answer> {
    let batch = this.batches.get(guildId);
    if (!batch) {
      const userIds = new Set<string>();
      const answer = delay(this.deps.batchMs ?? 2_000).then(() => {
        if (this.batches.get(guildId)?.userIds === userIds) this.batches.delete(guildId);
        return this.request(guildId, [...userIds]);
      });
      batch = { userIds, answer };
      this.batches.set(guildId, batch);
    }
    batch.userIds.add(userId);
    if (batch.userIds.size >= MAX_PER_REQUEST) this.batches.delete(guildId);
    return batch.answer;
  }

  private async request(guildId: string, userIds: string[]): Promise<Answer> {
    const nonce = randomBytes(12).toString('hex');
    const timeoutMs = this.deps.timeoutMs ?? 30_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const found = await new Promise<Map<string, MemberInfo>>((resolve, reject) => {
        this.requests.set(nonce, { chunksLeft: undefined, found: new Map(), resolve, reject });
        timer = setTimeout(
          () => reject(new Error('Discord did not answer the member lookup')),
          timeoutMs,
        );
        this.deps.onLookup?.(userIds.length);
        this.deps.send(guildId, {
          op: GatewayOpcodes.RequestGuildMembers,
          d: { guild_id: guildId, user_ids: userIds, limit: 0, nonce },
        });
      });
      return new Map(userIds.map((userId) => [userId, found.get(userId) ?? null]));
    } finally {
      clearTimeout(timer);
      this.requests.delete(nonce);
    }
  }

  private onChunk(d: unknown): void {
    const nonce = z.object({ nonce: z.string() }).safeParse(d);
    const request = nonce.success ? this.requests.get(nonce.data.nonce) : undefined;
    if (!request) return;
    const chunk = chunkSchema.safeParse(d);
    if (!chunk.success) return request.reject(new Error('Unreadable answer to a member lookup'));
    const { guild_id: guildId, members, chunk_count: count } = chunk.data;
    for (const member of members) {
      this.remember(guildId, member);
      request.found.set(member.user.id, { bot: member.user.bot, roles: member.roles });
    }
    request.chunksLeft = (request.chunksLeft ?? count) - 1;
    if (request.chunksLeft <= 0) request.resolve(request.found);
  }

  private remember(guildId: string, member: z.output<typeof memberSchema>): void {
    const { id: userId, bot } = member.user;
    if (bot) {
      this.bots.add(userId);
      return;
    }
    if (this.humans.size >= MAX_HUMANS) this.humans.clear();
    this.humans.add(userId);
    if (!this.trackedRoles.has(guildId)) return;
    const people = this.roles.get(guildId) ?? new Map<string, readonly string[]>();
    this.roles.set(guildId, people);
    people.set(
      userId,
      member.roles.map((role) => {
        const same = this.roleNames.get(role);
        if (same === undefined) this.roleNames.set(role, role);
        return same ?? role;
      }),
    );
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The whole app over a Discord that isn't there: a real discord.js client, router, queue
 * and database, with fake answers to its requests and fake gateway packets.
 */
import {
  DEFAULT_FLEET,
  GuildFleetPresenceRepository,
  GuildRepository,
  PgNotifier,
  RuntimeFlagsRepository,
  SettingsCache,
  type CatalogueSeed,
  type Logger,
} from '@game-channels/core';
import {
  ApplicationCommandType,
  ChannelType,
  ComponentType,
  Events,
  InteractionType,
  MessageFlags,
  WebSocketShard,
  type Client,
  type RESTOptions,
} from 'discord.js';
import { createApp, type App } from '../app.js';
import { INVITE_PERMISSIONS } from '../discord/permissions.js';
import { buildGatewayClient } from '../gateway/client.js';
import { GuildDispatcher } from '../runtime/dispatcher.js';
import { fakeLogger } from '../runtime/testUtils.js';
import { DiscordRefusal, FakeGuild, type FakeChannel } from '../../../core/src/test/fakeGuild.js';
import type { PgTestEnv } from './pgContainer.js';

export const GUILD = '100000000000000001';
export const BOT = '100000000000000002';
const BOT_ROLE = '100000000000000009';
const ADMIN = '100000000000000005';
const EVERYTHING = (1n << 53n) - 1n;

type Json = Record<string, unknown>;
type MakeRequest = NonNullable<RESTOptions['makeRequest']>;

/** What someone sees after a command or a press. */
export interface Screen {
  /** Everything the bot answered, oldest first. */
  answers: Json[];
  /** All of it, as text to search. */
  all: () => string;
  /** The last answer, as text to search. */
  text: () => string;
  /** The first message, with its latest edit, to press buttons on. */
  message: Json;
}

const seed: CatalogueSeed = {
  version: 1,
  games: [
    { name: 'Factorio', kind: 'game' },
    { name: 'Rust', kind: 'game' },
    { name: 'Celeste', kind: 'game', commonRank: 1 },
  ],
};

export class WiredApp {
  readonly guild: FakeGuild;
  /** Everything playing now, which Discord repeats on a start. */
  private readonly playing = new Map<string, string>();
  /** Warnings and errors. A test without faults should cause none. */
  readonly complaints: string[] = [];
  /** Every request, as `METHOD /route`. */
  readonly requests: string[] = [];
  commandPermissions: Json[] = [];
  app!: App;
  client!: Client;
  private dispatcher!: GuildDispatcher;
  private cache!: SettingsCache;
  private notifier!: PgNotifier;
  private offset = 0;
  private timers: { at: number; fn: () => void }[] = [];
  private inFlight = 0;
  private connected = false;
  private told = new Map<string, string>();
  private nextInteraction = 1;
  private readonly answers = new Map<string, Json[]>();
  private onRequest: ((request: string) => void) | undefined;

  private constructor(private readonly env: PgTestEnv) {
    this.guild = new FakeGuild(INVITE_PERMISSIONS, GUILD, BOT, () => this.now().getTime());
    this.guild.people.add(ADMIN);
    this.guild.roles.set(BOT_ROLE, new Set([BOT]));
  }

  static async create(env: PgTestEnv): Promise<WiredApp> {
    await env.handle.pool.query('DELETE FROM guilds; DELETE FROM play_activity');
    const world = new WiredApp(env);
    await world.start();
    return world;
  }

  now(): Date {
    return new Date(Date.now() + this.offset);
  }

  // -- The bot's life -------------------------------------------------------------------------

  async start(): Promise<void> {
    const { db } = this.env.handle;
    const logger = this.logger();
    this.timers = [];
    this.client = buildGatewayClient({
      totalShards: 1,
      shardIds: [0],
      makeRequest: this.makeRequest,
    });
    this.client.token = 'fake';
    this.client.rest.setToken('fake');
    this.dispatcher = new GuildDispatcher({ logger });
    this.notifier = new PgNotifier(this.env.connectionString, logger);
    await this.notifier.connect();
    const guilds = new GuildRepository(db);
    this.cache = new SettingsCache(guilds, this.notifier);
    await this.cache.start();
    this.app = await createApp({
      client: this.client,
      db,
      dispatcher: this.dispatcher,
      settingsCache: this.cache,
      notifier: this.notifier,
      flags: new RuntimeFlagsRepository(db, DEFAULT_FLEET),
      guilds,
      fleetPresence: new GuildFleetPresenceRepository(db, DEFAULT_FLEET),
      config: {
        clientId: BOT,
        selfHosted: false,
        instanceId: 'test',
        docsUrl: 'https://example.com',
        supportUrl: 'https://example.com/support',
        privacyUrl: 'https://example.com/privacy',
      },
      gatewayPingMs: () => 1,
      leasesProven: () => true,
      holdsEveryShard: () => true,
      registersCommands: () => true,
      count: () => undefined,
      peak: () => undefined,
      report: () => undefined,
      logger,
      seed,
      now: () => this.now(),
      schedule: (ms, fn) => {
        const timer = { at: this.now().getTime() + ms, fn };
        this.timers.push(timer);
        return () => void (this.timers = this.timers.filter((t) => t !== timer));
      },
      lookupBatchMs: 1,
    });

    // What `login` does, without a socket.
    const { ws } = this.client;
    const Shard = WebSocketShard as unknown as new (manager: unknown, id: number) => WebSocketShard;
    ws.shards.set(0, Object.assign(new Shard(ws, 0), { expectedGuilds: new Set() }));
    Object.assign(ws, {
      _ws: {
        send: (_: number, sent: Json) => this.onGatewaySend(sent),
        destroy: () => Promise.resolve(),
      },
    });
    this.connected = true;
    this.packet('READY', {
      user: this.user(BOT),
      application: { id: BOT, flags: 0 },
      guilds: [],
      shard: [0, 1],
    });
    this.told = new Map(this.channels().map((c) => [String(c.id), JSON.stringify(c)]));
    this.packet('GUILD_CREATE', this.guildPayload());
    (ws as unknown as { triggerClientReady(): void }).triggerClientReady();
    await this.settle();
  }

  /** The order `gracefulDrain` uses. */
  async stop(): Promise<void> {
    for (const dispose of this.app.disposers) await dispose();
    this.client.removeAllListeners();
    await this.dispatcher.drainAll();
    this.connected = false;
    await this.client.destroy();
    await this.cache.stop();
    await this.notifier.close();
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /** Runs something when the next matching request arrives, before it is answered. */
  when(pattern: RegExp, act: () => void): void {
    this.onRequest = (request) => {
      if (!pattern.test(request)) return;
      this.onRequest = undefined;
      act();
    };
  }

  /** Waits until nothing is queued, being asked or being read. */
  async settle(): Promise<void> {
    const { pool } = this.env.handle;
    let quiet = 0;
    while (quiet < 4) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await this.app.games.settled();
      const busy =
        this.inFlight > 0 || this.dispatcher.totalDepth() > 0 || pool.idleCount < pool.totalCount;
      quiet = busy ? 0 : quiet + 1;
    }
  }

  /** Lets time pass, with every timer, and a look at who plays what at the end. */
  async advance(ms: number): Promise<void> {
    const until = this.now().getTime() + ms;
    await this.settle();
    for (;;) {
      const [next] = this.timers.sort((a, b) => a.at - b.at);
      if (!next || next.at > until) break;
      this.timers.shift();
      this.offset += Math.max(0, next.at - this.now().getTime());
      next.fn();
      await this.settle();
    }
    this.offset += Math.max(0, until - this.now().getTime());
    // The second finds those whose lookup the first one started.
    for (let i = 0; i < 2; i += 1) {
      await this.app.detector.round();
      await this.settle();
    }
  }

  /** Moves the clock at once. A timer that repeats runs a single time. */
  async jump(ms: number): Promise<void> {
    this.offset += ms;
    await this.advance(0);
  }

  // -- What people do -------------------------------------------------------------------------

  person(n: number, roles: string[] = []): string {
    const userId = `2000000000000${String(n).padStart(5, '0')}`;
    this.guild.people.add(userId);
    for (const role of roles) this.guild.holders(role).add(userId);
    return userId;
  }

  people(count: number, from = 1): string[] {
    return Array.from({ length: count }, (_, i) => this.person(from + i));
  }

  play(userId: string, game: string | null): void {
    if (game) this.playing.set(userId, game);
    else this.playing.delete(userId);
    this.packet('PRESENCE_UPDATE', { guild_id: GUILD, ...this.presence(userId) });
  }

  setRoles(userId: string, roles: string[]): void {
    for (const holders of this.guild.roles.values()) holders.delete(userId);
    for (const role of roles) this.guild.holders(role).add(userId);
    this.packet('GUILD_MEMBER_UPDATE', { guild_id: GUILD, ...this.member(userId) });
  }

  memberLeaves(userId: string): void {
    this.playing.delete(userId);
    this.guild.people.delete(userId);
    this.packet('GUILD_MEMBER_REMOVE', { guild_id: GUILD, user: this.user(userId) });
  }

  memberReturns(userId: string): void {
    this.guild.people.add(userId);
    this.packet('GUILD_MEMBER_ADD', { guild_id: GUILD, ...this.member(userId) });
  }

  /** A person deletes a channel in Discord. */
  deletesChannel(id: string): void {
    this.guild.byHand(() => this.guild.deleteChannel(id));
    this.tellChannels();
  }

  command(
    name: string,
    options: Record<string, string> = {},
    from: { userId?: string; channelId?: string } = {},
  ): Promise<Screen> {
    return this.interact(InteractionType.ApplicationCommand, from, {
      data: {
        id: '300000000000000001',
        name,
        type: ApplicationCommandType.ChatInput,
        options: Object.entries(options).map(([key, value]) => ({ name: key, type: 3, value })),
      },
    });
  }

  press(
    customId: string,
    on: Json,
    from: { userId?: string; channelId?: string; values?: string[] } = {},
  ): Promise<Screen> {
    const { values } = from;
    return this.interact(InteractionType.MessageComponent, from, {
      message: on,
      data: {
        custom_id: customId,
        component_type: values ? ComponentType.StringSelect : ComponentType.Button,
        ...(values ? { values } : {}),
      },
    });
  }

  private async interact(
    type: InteractionType,
    from: { userId?: string; channelId?: string },
    rest: Json,
  ): Promise<Screen> {
    const userId = from.userId ?? ADMIN;
    const n = this.nextInteraction++;
    const token = `token${n}`;
    const answers: Json[] = [];
    this.answers.set(token, answers);
    const channelId = from.channelId ?? '330000000000000001';
    this.packet('INTERACTION_CREATE', {
      id: `31000000000000${String(n).padStart(4, '0')}`,
      application_id: BOT,
      type,
      token,
      version: 1,
      guild_id: GUILD,
      channel_id: channelId,
      channel: { id: channelId, type: ChannelType.GuildText },
      member: {
        ...this.member(userId),
        permissions: String(userId === ADMIN ? EVERYTHING : 0n),
      },
      locale: 'en-GB',
      guild_locale: 'en-GB',
      entitlements: [],
      authorizing_integration_owners: {},
      attachment_size_limit: 1,
      ...rest,
    });
    await this.settle();
    return {
      answers,
      all: () => JSON.stringify(answers),
      text: () => JSON.stringify(answers.at(-1) ?? null),
      get message() {
        return message({ ...answers.find((a) => a.components), author: { id: BOT } });
      },
    };
  }

  // -- What came of it ------------------------------------------------------------------------

  channel(name: string): FakeChannel {
    const found = [...this.guild.channels.values()].filter(
      (c) => c.kind === 'text' && c.name === name,
    );
    if (found.length !== 1) throw new Error(`${found.length} channels called ${name}`);
    return found[0]!;
  }

  names(): string[] {
    return [...this.guild.channels.values()]
      .filter((c) => c.kind === 'text')
      .map((c) => c.name)
      .sort();
  }

  /** Who sees a channel, without the bot. */
  viewers(name: string): string[] {
    const { id } = this.channel(name);
    return [...this.guild.people].filter((p) => p !== BOT && this.guild.canView(id, p)).sort();
  }

  /** What the bot wrote in a channel, oldest first. */
  messages(name: string): Json[] {
    return this.channel(name)
      .messages.map((m) => m.body as Json)
      .reverse();
  }

  // -- Discord's side ---------------------------------------------------------------------------

  /** Delivers a gateway event as the client does: raw first, then to its own handlers. */
  packet(t: string, d: unknown): void {
    if (!this.connected) return;
    const packet = { op: 0, t, s: 1, d };
    this.client.emit(Events.Raw as never, packet as never, 0 as never);
    const ws = this.client.ws as unknown as { handlePacket(p: unknown, shard: unknown): void };
    ws.handlePacket(structuredClone(packet), this.client.ws.shards.get(0));
  }

  private onGatewaySend(sent: Json): void {
    const { guild_id, user_ids, nonce } = sent.d as { user_ids: string[] } & Json;
    this.inFlight += 1;
    setImmediate(() => {
      this.inFlight -= 1;
      const here = user_ids.filter((id) => this.guild.people.has(id));
      this.packet('GUILD_MEMBERS_CHUNK', {
        guild_id,
        nonce,
        chunk_index: 0,
        chunk_count: 1,
        members: here.map((id) => this.member(id)),
        not_found: user_ids.filter((id) => !here.includes(id)),
      });
    });
  }

  /** Sends an event for every channel that is not as Discord last described it. */
  private tellChannels(): void {
    const now = new Map(this.channels().map((c) => [String(c.id), c]));
    for (const [id, before] of [...this.told]) {
      if (now.has(id)) continue;
      this.told.delete(id);
      this.packet('CHANNEL_DELETE', JSON.parse(before));
    }
    for (const [id, channel] of now) {
      const after = JSON.stringify(channel);
      const before = this.told.get(id);
      if (after === before) continue;
      this.told.set(id, after);
      this.packet(before ? 'CHANNEL_UPDATE' : 'CHANNEL_CREATE', channel);
    }
  }

  private readonly makeRequest: MakeRequest = async (url, init) => {
    const { pathname } = new URL(url);
    const path = pathname.replace(/^\/api\/v\d+/, '');
    const method = init.method ?? 'GET';
    const body =
      typeof init.body === 'string' ? (JSON.parse(init.body) as Json | Json[]) : undefined;
    this.inFlight += 1;
    try {
      await new Promise((resolve) => setImmediate(resolve));
      this.requests.push(`${method} ${path}`);
      this.onRequest?.(`${method} ${path}`);
      const answer = this.answer(method, path.split('/').slice(1), body);
      setImmediate(() => this.tellChannels());
      return respond(answer === undefined ? 204 : 200, answer);
    } catch (err) {
      if (!(err instanceof DiscordRefusal)) throw err;
      const status = err.code === 50013 ? 403 : err.code < 20_000 ? 404 : 400;
      return respond(status, { code: err.code, message: err.message });
    } finally {
      this.inFlight -= 1;
    }
  };

  private answer(method: string, path: string[], body: Json | Json[] | undefined): unknown {
    const { guild } = this;
    const [root, id = '', part, sub] = path;
    const one = (body ?? {}) as Json;
    const user = (userId: string) => this.user(userId);
    switch (`${method} ${root}${part ? `/${part}` : ''}`) {
      case 'PUT applications/commands':
        return (body as Json[]).map(({ name }, i) => ({ id: `${300 + i}`, name }));
      case 'GET applications/guilds':
        return this.commandPermissions;
      case 'GET guilds/channels':
        return this.channels();
      case 'POST guilds/channels':
        return this.channelPayload(
          guild.createChannel({
            kind: one.type === ChannelType.GuildCategory ? 'category' : 'text',
            name: String(one.name),
            parentId: (one.parent_id as string | undefined) ?? null,
            overwrites: overwrites(one),
          }),
        );
      case 'PATCH guilds/channels':
        guild.setPositions(body as { id: string; position: number }[]);
        return undefined;
      case 'GET channels':
        return this.channelPayload(guild.channel(id));
      case 'PATCH channels':
        return this.channelPayload(
          guild.editChannel(id, {
            ...(one.name === undefined ? {} : { name: String(one.name) }),
            ...(one.parent_id === undefined ? {} : { parentId: one.parent_id as string | null }),
            ...(one.permission_overwrites ? { overwrites: overwrites(one) } : {}),
          }),
        );
      case 'DELETE channels':
        guild.deleteChannel(id);
        return undefined;
      case 'PUT channels/permissions': {
        const [entry] = overwrites({ permission_overwrites: [{ ...one, id: sub }] });
        guild.putOverwrite(id, entry!);
        return undefined;
      }
      case 'DELETE channels/permissions':
        guild.deleteOverwrite(id, sub!);
        return undefined;
      case 'POST channels/messages':
        return message({ id: guild.sendMessage(id, body), author: user(BOT) });
      case 'GET channels/messages': {
        const list = guild
          .channel(id)
          .messages.map((m) =>
            message({ ...(m.body as Json), id: m.id, author: user(m.authorId) }),
          );
        if (!sub) return list;
        const found = list.find((m) => m.id === sub);
        if (!found) throw new DiscordRefusal(10008, 'unknown message');
        return found;
      }
      case 'PATCH channels/messages': {
        const found = guild.channel(id).messages.find((m) => m.id === sub);
        if (!found) throw new DiscordRefusal(10008, 'unknown message');
        found.body = body;
        return message({ ...one, id: sub, author: user(BOT) });
      }
      default:
    }
    if (root === 'interactions') {
      if (one.data) this.answers.get(part!)?.push(one.data as Json);
      return undefined;
    }
    if (root === 'webhooks') {
      if (method === 'DELETE') return undefined;
      this.answers.get(part!)?.push(one);
      return message({ ...one, author: user(BOT) });
    }
    throw new Error(`the fake Discord does not know ${method} /${path.join('/')}`);
  }

  // -- Payloads ---------------------------------------------------------------------------------

  private user(id: string): Json {
    return {
      id,
      username: `user${id.slice(-3)}`,
      discriminator: '0',
      avatar: null,
      bot: id === BOT,
    };
  }

  private member(userId: string): Json {
    const roles = [...this.guild.roles].filter(([, holders]) => holders.has(userId));
    return {
      user: this.user(userId),
      roles: roles.map(([id]) => id),
      joined_at: '2026-01-01T00:00:00.000Z',
      deaf: false,
      mute: false,
      flags: 0,
    };
  }

  private presence(userId: string): Json {
    const name = this.playing.get(userId);
    return {
      user: { id: userId },
      status: 'online',
      client_status: {},
      activities: name ? [{ type: 0, name, created_at: 1 }] : [],
    };
  }

  private channels(): Json[] {
    return [...this.guild.channels.values()].map((c) => this.channelPayload(c));
  }

  private channelPayload(c: FakeChannel): Json {
    return {
      id: c.id,
      guild_id: GUILD,
      type: c.kind === 'category' ? ChannelType.GuildCategory : ChannelType.GuildText,
      name: c.name,
      position: c.position,
      parent_id: c.parentId,
      flags: 0,
      permission_overwrites: [...c.overwrites.values()].map((o) => ({
        id: o.id,
        type: o.type,
        allow: String(o.allow),
        deny: String(o.deny),
      })),
    };
  }

  private guildPayload(): Json {
    const role = (id: string, name: string, permissions: bigint, position: number): Json => ({
      id,
      name,
      permissions: String(permissions),
      position,
      color: 0,
      hoist: false,
      managed: false,
      mentionable: false,
      flags: 0,
    });
    const others = [...this.guild.roles.keys()].filter((id) => id !== GUILD && id !== BOT_ROLE);
    return {
      id: GUILD,
      name: 'Test',
      owner_id: ADMIN,
      // Long ago, so it isn't greeted.
      joined_at: '2026-01-01T00:00:00.000Z',
      member_count: this.guild.people.size,
      large: false,
      features: [],
      emojis: [],
      stickers: [],
      threads: [],
      voice_states: [],
      stage_instances: [],
      guild_scheduled_events: [],
      soundboard_sounds: [],
      roles: [
        role(GUILD, '@everyone', 1024n, 0),
        role(BOT_ROLE, 'Bot', this.guild.botPermissions, 50),
        ...others.map((id, i) => role(id, `Role ${i}`, 0n, i + 1)),
      ],
      members: [this.member(BOT), this.member(ADMIN)],
      presences: [...this.playing.keys()].map((id) => this.presence(id)),
      channels: this.channels(),
    };
  }

  private logger(): Logger {
    const keep = (details: { err?: unknown }, text: string): void => {
      this.complaints.push(`${text} ${String((details.err as Error | undefined)?.stack ?? '')}`);
    };
    const logger: unknown = { ...fakeLogger(), warn: keep, error: keep, child: () => logger };
    return logger as Logger;
  }
}

function message(over: Json): Json {
  return {
    id: '320000000000000001',
    channel_id: '330000000000000001',
    type: 0,
    content: '',
    timestamp: '2026-01-01T00:00:00.000Z',
    edited_timestamp: null,
    tts: false,
    mention_everyone: false,
    mentions: [],
    mention_roles: [],
    attachments: [],
    embeds: [],
    pinned: false,
    components: [],
    ...over,
    flags: Number(over.flags ?? 0) & (MessageFlags.Ephemeral | MessageFlags.IsComponentsV2),
  };
}

function overwrites(body: Json) {
  const list = (body.permission_overwrites ?? []) as Record<string, string | number>[];
  return list.map((o) => ({
    id: String(o.id),
    type: Number(o.type) as 0 | 1,
    allow: BigInt(o.allow ?? 0),
    deny: BigInt(o.deny ?? 0),
  }));
}

function respond(status: number, body: unknown): Awaited<ReturnType<MakeRequest>> {
  const response = new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
  });
  return response as unknown as Awaited<ReturnType<MakeRequest>>;
}

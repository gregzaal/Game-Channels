/**
 * The whole app over a Discord that isn't there: a real discord.js client, router, queue
 * and database, with fake answers to its requests and fake gateway packets.
 */
import {
  DEFAULT_FLEET,
  GuildFleetPresenceRepository,
  GuildRepository,
  METRICS,
  PgNotifier,
  RuntimeFlagsRepository,
  SettingsCache,
  type CatalogueSeed,
  type DbHandle,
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
import { guardChanges } from '../runtime/leaseGuard.js';
import type { RequestBudget } from '../runtime/requestBudget.js';
import type { ShardHolder } from '../runtime/shardLeaseManager.js';
import { fakeLogger } from '../runtime/testUtils.js';
import {
  DiscordRefusal,
  FakeGuild,
  type FakeChannel,
  type FakeThread,
} from '../../../core/src/test/fakeGuild.js';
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
  /** The form that was opened. */
  form: () => Json;
}

/** What a process of its own needs. By default there is one, which holds everything for good. */
export interface ProcessOptions {
  /** Has to be on the shard. */
  guildId?: string;
  shard?: { id: number; total: number };
  shards?: ShardHolder & { releaseAll?: () => Promise<void> };
  budget?: RequestBudget;
  /** Its own connections, so that it can be killed. */
  db?: DbHandle;
}

const SEED: CatalogueSeed = {
  version: 1,
  games: [
    { name: 'Factorio', kind: 'game' },
    { name: 'Rust', kind: 'game' },
    { name: 'Celeste', kind: 'game', commonRank: 1 },
  ],
};

/** The bot's commands, which all of its processes share. */
let registered: Json[] = [];

/** Discord reports a press on an item of an overflow menu as a type of its own. */
function pressable(on: Json, customId: string): ComponentType {
  const item = `"type":${ComponentType.MenuActionItem}`;
  const parts = JSON.stringify(on).match(/\{[^{}]*\}/g) ?? [];
  return parts.some((p) => p.includes(item) && p.includes(JSON.stringify(customId)))
    ? ComponentType.MenuActionItem
    : ComponentType.Button;
}

export class WiredApp {
  readonly guildId: string;
  readonly guild: FakeGuild;
  /** Bots in the server, besides this one. */
  readonly bots = new Set<string>();
  /** Set for a process that serves the same server as another one, which keeps what is Discord's. */
  private readonly first: WiredApp;
  /** Every process that was ever connected to this server. */
  private readonly processes: WiredApp[] = [];
  private readonly shard: { id: number; total: number };
  /** The process was killed. Nothing it asks for is answered any more. */
  killed = false;
  private die: () => void = () => undefined;
  private readonly death = new Promise<void>((resolve) => (this.die = resolve));
  /** Operations that ended here, as `create:ok`. */
  readonly ended: string[] = [];
  /** When each request reached Discord, for its rate limit. */
  readonly sentAt: number[] = [];
  /** Everything playing now, which Discord repeats on a start. */
  private readonly playing: Map<string, string>;
  /** Warnings and errors. A test without faults should cause none. */
  readonly complaints: string[] = [];
  /** Every request, as `METHOD /route`. */
  readonly requests: string[] = [];
  commandPermissions: Json[] = [];
  /** A command's ID, for a grant. */
  readonly commandId = (name: string) => registered.find((c) => c.name === name)!.id;
  /** How long Discord takes to answer a request. */
  latencyMs = 0;
  /** What ran in the server's queue, and from when to when. */
  turns: { name: string; from: number; to: number }[] = [];
  /** How often the bot asked the gateway for members. */
  lookups = 0;
  /** Called with each answer to an interaction, as it arrives. */
  onAnswer: ((token: string) => void) | undefined;
  app!: App;
  client!: Client;
  private dispatcher!: GuildDispatcher;
  private cache!: SettingsCache;
  private notifier!: PgNotifier;
  private offset = 0;
  private timers: { at: number; fn: () => void; of: WiredApp }[] = [];
  private inFlight = 0;
  private connected = false;
  private told = new Map<string, string>();
  /** Channels that changed since Discord last told anyone. */
  private changed: Set<string> | 'any' = new Set();
  private toldRoles = new Map<string, string>();
  private nextInteraction = 1;
  private readonly answers = new Map<string, Json[]>();
  private readonly acknowledged = new Set<string>();
  private onRequest: ((request: string) => void) | undefined;

  private constructor(
    private readonly env: PgTestEnv,
    private readonly seed: CatalogueSeed,
    private readonly options: ProcessOptions,
    first?: WiredApp,
  ) {
    this.first = first ?? this;
    this.first.processes.push(this);
    this.guildId = first?.guildId ?? options.guildId ?? GUILD;
    this.shard = options.shard ?? { id: 0, total: 1 };
    this.playing = first?.playing ?? new Map<string, string>();
    if (first) {
      this.guild = first.guild;
      return;
    }
    this.guild = new FakeGuild(INVITE_PERMISSIONS, this.guildId, BOT, () => this.now().getTime());
    this.guild.people.add(ADMIN);
    this.guild.roles.set(BOT_ROLE, new Set([BOT]));
    this.guild.onChange = (ids) => {
      if (this.changed !== 'any') for (const id of ids) this.changed.add(id);
    };
    this.guild.onDelete = () => (this.changed = 'any');
    this.guild.onRole = (_, userId) => {
      if (userId === undefined) return;
      setImmediate(() =>
        this.packet('GUILD_MEMBER_UPDATE', { guild_id: this.guildId, ...this.member(userId) }),
      );
    };
    this.guild.onThread = (id) =>
      setImmediate(() =>
        this.guild.threads.has(id)
          ? this.packet('THREAD_MEMBERS_UPDATE', { guild_id: this.guildId, id, member_count: 1 })
          : this.packet('THREAD_DELETE', { guild_id: this.guildId, id, parent_id: null, type: 12 }),
      );
  }

  /**
   * @param prepare Changes the server before the bot first sees it.
   * @param keep Leaves the database as it is.
   */
  static async create(
    env: PgTestEnv,
    {
      seed = SEED,
      prepare,
      keep,
      ...options
    }: {
      seed?: CatalogueSeed;
      prepare?: (t: WiredApp) => void | Promise<void>;
      keep?: boolean;
    } & ProcessOptions = {},
  ): Promise<WiredApp> {
    if (!keep) {
      await env.handle.pool.query('DELETE FROM guilds; DELETE FROM play_activity');
      await env.handle.pool.query('DELETE FROM runtime_flags');
    }
    const world = new WiredApp(env, seed, options);
    await prepare?.(world);
    await world.start();
    return world;
  }

  /** Another process for the same server, not started yet. Both see and change the same things. */
  another(options: Omit<ProcessOptions, 'guildId'>): WiredApp {
    return new WiredApp(this.env, this.seed, { shard: this.shard, ...options }, this.first);
  }

  now(): Date {
    return new Date(Date.now() + this.first.offset);
  }

  private get db(): DbHandle {
    return this.options.db ?? this.env.handle;
  }

  /** The process stops at this moment, and Discord notices. It never gets another answer. */
  kill(): void {
    this.killed = true;
    this.die();
    this.connected = false;
    this.first.timers = this.first.timers.filter((t) => t.of !== this);
    void this.options.db?.close();
    void this.notifier.close();
    clearInterval(this.app.detector['timer']);
  }

  // -- The bot's life -------------------------------------------------------------------------

  async start(): Promise<void> {
    const { db } = this.db;
    const logger = this.logger();
    const { shards, budget } = this.options;
    this.first.timers = this.first.timers.filter((t) => t.of !== this);
    const guarded = guardChanges(() => shards?.mayChange() ?? true, this.makeRequest);
    this.client = buildGatewayClient({
      totalShards: this.shard.total,
      shardIds: [this.shard.id],
      makeRequest: budget ? budget.wrap(guarded) : guarded,
    });
    this.client.token = 'fake';
    this.client.rest.setToken('fake');
    this.dispatcher = new GuildDispatcher({ logger });
    this.noteTurns(this.dispatcher);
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
      shards: shards ?? {
        totalShards: this.shard.total,
        ownedShards: [this.shard.id],
        leasesProven: () => true,
        mayChange: () => true,
        servesGuild: (guildId) => guildId === this.guildId,
      },
      ...(budget ? { room: (guildId: string) => budget.room(guildId) } : {}),
      count: (metric, key) => {
        if (metric === METRICS.OPERATIONS_ENDED) this.ended.push(key ?? '');
      },
      peak: () => undefined,
      report: () => undefined,
      logger,
      seed: this.seed,
      now: () => this.now(),
      schedule: (ms, fn) => {
        const { first } = this;
        if (this.killed) return () => undefined;
        const timer = { at: this.now().getTime() + ms, fn, of: this };
        first.timers.push(timer);
        return () => void (first.timers = first.timers.filter((t) => t !== timer));
      },
      lookupBatchMs: 1,
    });

    // What `login` does, without a socket.
    const { ws } = this.client;
    const Shard = WebSocketShard as unknown as new (manager: unknown, id: number) => WebSocketShard;
    const { id } = this.shard;
    ws.shards.set(id, Object.assign(new Shard(ws, id), { expectedGuilds: new Set() }));
    Object.assign(ws, {
      _ws: {
        send: (_: number, sent: Json) => this.onGatewaySend(sent),
        destroy: () => Promise.resolve(),
      },
    });
    this.connected = true;
    this.deliver('READY', {
      user: this.user(BOT),
      application: { id: BOT, flags: 0 },
      guilds: [],
      shard: [this.shard.id, this.shard.total],
    });
    const { first } = this;
    first.told = new Map(this.channels().map((c) => [String(c.id), JSON.stringify(c)]));
    first.changed = new Set();
    first.toldRoles = this.roles();
    this.deliver('GUILD_CREATE', this.guildPayload());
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
    await this.options.shards?.releaseAll?.();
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

  /** Runs something for every request as it arrives, before it is answered. */
  each(act: (request: string) => void): void {
    this.onRequest = act;
  }

  /** Whether it was started and neither stopped nor killed. */
  get isUp(): boolean {
    return this.connected;
  }

  /** Waits until nothing is queued, being asked or being read in any process. */
  async settle(): Promise<void> {
    let quiet = 0;
    while (quiet < 4) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const running = this.first.processes.filter((p) => p.connected);
      for (const each of running) await each.orKilled(each.app.games.settled());
      quiet = running.some((p) => p.isBusy) ? 0 : quiet + 1;
    }
  }

  /** What a killed process was doing never ends. */
  private orKilled(work: Promise<unknown>): Promise<unknown> {
    return Promise.race([work, this.death]);
  }

  private get isBusy(): boolean {
    const { pool } = this.db;
    if (this.killed) return false;
    return (
      this.inFlight > 0 ||
      this.dispatcher.totalDepth() > 0 ||
      (this.options.budget?.stats.waiting ?? 0) > 0 ||
      pool.idleCount < pool.totalCount
    );
  }

  private noteTurns(dispatcher: GuildDispatcher): void {
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    dispatcher.dispatch = (guildId, name, task, options) =>
      dispatch(
        guildId,
        name,
        async () => {
          const from = performance.now();
          try {
            return await task();
          } finally {
            this.turns.push({ name, from, to: performance.now() });
          }
        },
        options,
      );
  }

  /** Lets time pass in every process, with every timer, and a look at who plays what at the end. */
  async advance(ms: number): Promise<void> {
    if (this.first !== this) return this.first.advance(ms);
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
      for (const each of this.processes) {
        if (each.connected) await each.orKilled(each.app.detector.round());
      }
      await this.settle();
    }
  }

  /** Moves the clock at once. A timer that repeats runs a single time. */
  async jump(ms: number): Promise<void> {
    this.first.offset += ms;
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
    this.packet('PRESENCE_UPDATE', { guild_id: this.guildId, ...this.presence(userId) });
  }

  setRoles(userId: string, roles: string[]): void {
    for (const holders of this.guild.roles.values()) holders.delete(userId);
    for (const role of roles) this.guild.holders(role).add(userId);
    this.packet('GUILD_MEMBER_UPDATE', { guild_id: this.guildId, ...this.member(userId) });
  }

  memberLeaves(userId: string): void {
    this.playing.delete(userId);
    this.guild.people.delete(userId);
    this.packet('GUILD_MEMBER_REMOVE', { guild_id: this.guildId, user: this.user(userId) });
  }

  memberReturns(userId: string): void {
    this.guild.people.add(userId);
    this.packet('GUILD_MEMBER_ADD', { guild_id: this.guildId, ...this.member(userId) });
  }

  /** A person changes what the bot's role may do. */
  setBotPermissions(permissions: bigint): void {
    this.guild.botPermissions = permissions;
    // Every channel may come into sight or go out of it.
    this.changed = 'any';
    this.tell();
  }

  /** A person makes a role in Discord. */
  makesRole(name: string): string {
    const id = this.guild.byHand(() => this.guild.createRole(name));
    this.tell();
    return id;
  }

  /** A person deletes a channel in Discord. */
  deletesChannel(id: string): void {
    this.guild.byHand(() => this.guild.deleteChannel(id));
    this.tell();
  }

  /** A person syncs a channel's permissions with its category, which only knows the bot. */
  resetsPermissions(name: string): void {
    const { id, parentId } = this.channel(name);
    const overwrites = [...this.guild.channel(parentId!).overwrites.values()];
    this.guild.byHand(() => this.guild.editChannel(id, { overwrites }));
    this.tell();
  }

  command(
    name: string,
    options: Record<string, string> = {},
    from: { userId?: string; channelId?: string } = {},
  ): Promise<Screen> {
    return this.interact(InteractionType.ApplicationCommand, from, command(name, options));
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
        component_type: values ? ComponentType.StringSelect : pressable(on, customId),
        ...(values ? { values } : {}),
      },
    });
  }

  /**
   * Sends the form a press opened, as it stands apart from `fields`. A field the form doesn't
   * have is an error.
   */
  submit(
    screen: Screen,
    fields: Record<string, string | string[]> = {},
    from: { userId?: string; channelId?: string } = {},
  ): Promise<Screen> {
    const form = screen.form();
    const left = new Map(Object.entries(fields));
    const components = (form.components as Json[]).map((part) => {
      const control = part.component as Json | undefined;
      if (!control) return { type: part.type, id: 1 };
      const id = String(control.custom_id);
      const given = left.get(id);
      left.delete(id);
      return {
        type: part.type,
        id: 1,
        component: { type: control.type, id: 2, custom_id: id, ...filled(control, given) },
      };
    });
    if (left.size > 0) throw new Error(`the form has no ${[...left.keys()].join(', ')}`);
    return this.interact(InteractionType.ModalSubmit, from, {
      message: message({ author: { id: BOT }, flags: MessageFlags.Ephemeral }),
      data: { custom_id: form.custom_id, components },
    });
  }

  private async interact(
    type: InteractionType,
    from: { userId?: string; channelId?: string },
    rest: Json,
  ): Promise<Screen> {
    const { screen } = this.send(type, from, rest);
    await this.settle();
    return screen;
  }

  /** A command, without waiting for what comes of it. `token` is what {@link onAnswer} gets. */
  sendCommand(
    name: string,
    options: Record<string, string>,
    userId: string,
  ): { token: string; screen: Screen } {
    return this.send(InteractionType.ApplicationCommand, { userId }, command(name, options));
  }

  private send(
    type: InteractionType,
    from: { userId?: string; channelId?: string },
    rest: Json,
  ): { token: string; screen: Screen } {
    const userId = from.userId ?? ADMIN;
    const n = this.first.nextInteraction++;
    const token = `token${n}`;
    const answers: Json[] = [];
    this.first.answers.set(token, answers);
    const channelId = from.channelId ?? '330000000000000001';
    this.packet('INTERACTION_CREATE', {
      id: `31000000000000${String(n).padStart(4, '0')}`,
      application_id: BOT,
      type,
      token,
      version: 1,
      guild_id: this.guildId,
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
    const screen: Screen = {
      answers,
      all: () => JSON.stringify(answers),
      text: () => JSON.stringify(answers.at(-1) ?? null),
      get message() {
        return message({ ...answers.find((a) => a.components), author: { id: BOT } });
      },
      form: () => {
        const last = answers.at(-1);
        if (!last?.title) throw new Error(`no form was opened, but ${JSON.stringify(last)}`);
        return last;
      },
    };
    return { token, screen };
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

  /** Sends a gateway event to every process that is connected for this server. */
  packet(t: string, d: unknown): void {
    for (const each of this.first.processes) each.deliver(t, d);
  }

  /** Delivers it as the client does: raw first, then to its own handlers. */
  private deliver(t: string, d: unknown): void {
    if (!this.connected) return;
    const packet = { op: 0, t, s: 1, d };
    this.client.emit(Events.Raw as never, packet as never, this.shard.id as never);
    const ws = this.client.ws as unknown as { handlePacket(p: unknown, shard: unknown): void };
    ws.handlePacket(structuredClone(packet), this.client.ws.shards.get(this.shard.id));
  }

  private onGatewaySend(sent: Json): void {
    const { guild_id, user_ids, nonce } = sent.d as { user_ids: string[] } & Json;
    this.lookups += 1;
    this.inFlight += 1;
    setImmediate(() => {
      this.inFlight -= 1;
      const here = user_ids.filter((id) => this.guild.people.has(id));
      this.deliver('GUILD_MEMBERS_CHUNK', {
        guild_id,
        nonce,
        chunk_index: 0,
        chunk_count: 1,
        members: here.map((id) => this.member(id)),
        not_found: user_ids.filter((id) => !here.includes(id)),
      });
    });
  }

  /** Sends an event for everything that is not as Discord last described it. */
  private tell(): void {
    if (this.first !== this) return this.first.tell();
    this.tellRoles();
    const { changed } = this;
    this.changed = new Set();
    // Looking at every channel after every request would take longer than the bot does.
    const ids = changed === 'any' ? [...this.told.keys(), ...this.guild.channels.keys()] : changed;
    for (const id of new Set(ids)) {
      const channel = this.guild.channels.get(id);
      const before = this.told.get(id);
      // The worst case: that it looks deleted when the bot may not see it any more.
      if (!channel || !this.guild.botSees(id)) {
        this.told.delete(id);
        if (before) this.packet('CHANNEL_DELETE', JSON.parse(before));
        continue;
      }
      const payload = this.channelPayload(channel);
      const after = JSON.stringify(payload);
      if (after === before) continue;
      this.told.set(id, after);
      this.packet(before ? 'CHANNEL_UPDATE' : 'CHANNEL_CREATE', payload);
    }
  }

  private tellRoles(): void {
    const now = this.roles();
    for (const [id, role] of now) {
      const before = this.toldRoles.get(id);
      if (role === before) continue;
      this.packet(before ? 'GUILD_ROLE_UPDATE' : 'GUILD_ROLE_CREATE', {
        guild_id: this.guildId,
        role: JSON.parse(role) as Json,
      });
    }
    for (const id of this.toldRoles.keys()) {
      if (!now.has(id)) this.packet('GUILD_ROLE_DELETE', { guild_id: this.guildId, role_id: id });
    }
    this.toldRoles = now;
  }

  private roles(): Map<string, string> {
    return new Map(this.rolePayloads().map((r) => [String(r.id), JSON.stringify(r)]));
  }

  /** Discord's answer to a request, for clients of others as well. */
  readonly makeRequest: MakeRequest = async (url, init) => {
    const { pathname } = new URL(url);
    const path = pathname.replace(/^\/api\/v\d+/, '');
    const method = init.method ?? 'GET';
    const body =
      typeof init.body === 'string' ? (JSON.parse(init.body) as Json | Json[]) : undefined;
    this.inFlight += 1;
    try {
      await (this.latencyMs > 0
        ? new Promise((resolve) => setTimeout(resolve, this.latencyMs))
        : new Promise((resolve) => setImmediate(resolve)));
      if (this.killed) return await new Promise(() => undefined);
      this.requests.push(`${method} ${path}`);
      this.sentAt.push(Date.now());
      this.onRequest?.(`${method} ${path}`);
      const query = new URL(url).searchParams;
      const answer = this.answer(method, path.split('/').slice(1), body, query);
      setImmediate(() => this.tell());
      if (this.killed) return await new Promise(() => undefined);
      return respond(answer === undefined ? 204 : 200, answer);
    } catch (err) {
      if (!(err instanceof DiscordRefusal)) throw err;
      const status = err.code === 50013 || err.code === 50001 ? 403 : err.code < 20_000 ? 404 : 400;
      return respond(status, { code: err.code, message: err.message });
    } finally {
      this.inFlight -= 1;
    }
  };

  private answer(
    method: string,
    path: string[],
    body: Json | Json[] | undefined,
    query: URLSearchParams,
  ): unknown {
    const { guild } = this;
    const [root, id = '', part, sub, kind, last = ''] = path;
    const one = (body ?? {}) as Json;
    const user = (userId: string) => this.user(userId);
    if (root === 'guilds' && id !== this.guildId) throw new DiscordRefusal(10004, 'unknown guild');
    switch (`${method} ${root}${part ? `/${part}` : ''}`) {
      case 'PUT applications/commands':
        registered = (body as Json[]).map(({ name }, i) => ({ id: `${300 + i}`, name }));
        return registered;
      case 'GET applications/commands':
        return registered;
      case 'GET applications/guilds':
        return this.commandPermissions;
      case 'GET users':
        return this.user(BOT);
      case 'GET guilds':
        return { id, name: 'Test' };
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
        this.changed = 'any';
        return undefined;
      case 'GET guilds/roles':
        if (sub === 'member-counts') {
          return Object.fromEntries([...guild.roles].map(([id, holders]) => [id, holders.size]));
        }
        return this.rolePayloads();
      case 'POST guilds/roles': {
        const roleId = guild.createRole(String(one.name));
        return this.rolePayloads().find((r) => r.id === roleId);
      }
      case 'PATCH guilds/roles':
        guild.roleInfo.get(sub!)!.name = String(one.name);
        return undefined;
      case 'DELETE guilds/roles':
        guild.deleteRole(sub!);
        return undefined;
      case 'GET guilds/members': {
        if (sub) {
          if (!guild.people.has(sub)) throw new DiscordRefusal(10007, 'unknown member');
          return this.member(sub);
        }
        const after = BigInt(query.get('after') ?? 0);
        return [...guild.people]
          .filter((p) => BigInt(p) > after)
          .sort()
          .slice(0, Number(query.get('limit')))
          .map((p) => this.member(p));
      }
      case 'PUT guilds/members':
        guild.grantRole(sub!, last);
        return undefined;
      case 'DELETE guilds/members':
        guild.revokeRole(sub!, last);
        return undefined;
      case 'GET guilds/threads':
        return this.threadList((t) => !t.archived);
      case 'GET channels/threads':
        // `kind` is `public` or `private`. The bot only makes private ones.
        return this.threadList((t) => t.archived && t.parentId === id && kind === 'private');
      case 'POST channels/threads': {
        const thread = guild.createThread({ parentId: id, name: String(one.name) });
        // Whoever makes one is in it.
        thread.members.add(BOT);
        return this.threadPayload(thread);
      }
      case 'GET channels/thread-members':
        return [...guild.thread(id).members].map((user_id) => ({ user_id, id }));
      case 'PUT channels/thread-members':
        guild.addToThread(id, sub!);
        return undefined;
      case 'DELETE channels/thread-members':
        guild.removeFromThread(id, sub!);
        return undefined;
      case 'GET channels': {
        const thread = guild.threads.get(id);
        return thread ? this.threadPayload(thread) : this.channelPayload(guild.reach(id));
      }
      case 'PATCH channels':
        if (guild.threads.has(id)) {
          guild.editThread(id, one);
          return this.threadPayload(guild.thread(id));
        }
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
        const list = (guild.threads.get(id) ?? guild.reach(id)).messages.map((m) =>
          message({
            ...(typeof m.body === 'string' ? { content: m.body } : (m.body as Json)),
            id: m.id,
            author: user(m.authorId),
          }),
        );
        const limit = Number(query.get('limit') ?? 50);
        if (!sub) return query.has('after') ? list.slice(-limit) : list.slice(0, limit);
        const found = list.find((m) => m.id === sub);
        if (!found) throw new DiscordRefusal(10008, 'unknown message');
        return found;
      }
      case 'PATCH channels/messages': {
        const place = guild.threads.get(id) ?? guild.reach(id);
        const found = place.messages.find((m) => m.id === sub);
        if (!found) throw new DiscordRefusal(10008, 'unknown message');
        found.body = body;
        return message({ ...one, id: sub, author: user(BOT) });
      }
      default:
    }
    if (root === 'interactions') {
      const { acknowledged, answers } = this.first;
      if (acknowledged.has(part!)) throw new DiscordRefusal(40060, 'already acknowledged');
      acknowledged.add(part!);
      if (one.data) answers.get(part!)?.push(one.data as Json);
      this.onAnswer?.(part!);
      return undefined;
    }
    if (root === 'webhooks') {
      if (method === 'DELETE') return undefined;
      this.first.answers.get(part!)?.push(one);
      this.onAnswer?.(part!);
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
      bot: id === BOT || this.first.bots.has(id),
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
    return [...this.guild.channels.values()]
      .filter((c) => this.guild.botSees(c.id))
      .map((c) => this.channelPayload(c));
  }

  private channelPayload(c: FakeChannel): Json {
    return {
      id: c.id,
      guild_id: this.guildId,
      type: c.kind === 'category' ? ChannelType.GuildCategory : ChannelType.GuildText,
      name: c.name,
      position: c.position,
      parent_id: c.parentId,
      last_message_id: c.lastMessageId,
      flags: 0,
      permission_overwrites: [...c.overwrites.values()].map((o) => ({
        id: o.id,
        type: o.type,
        allow: String(o.allow),
        deny: String(o.deny),
      })),
    };
  }

  private threadList(include: (thread: FakeThread) => boolean): Json {
    const threads = [...this.guild.threads.values()]
      .filter(include)
      .map((t) => this.threadPayload(t));
    return { threads, members: [], has_more: false };
  }

  private threadPayload(thread: FakeThread): Json {
    return {
      id: thread.id,
      guild_id: this.guildId,
      type: ChannelType.PrivateThread,
      name: thread.name,
      parent_id: thread.parentId,
      owner_id: thread.ownerId,
      last_message_id: thread.lastMessageId,
      message_count: thread.messages.length,
      member_count: thread.members.size,
      thread_metadata: {
        archived: thread.archived,
        locked: thread.locked,
        auto_archive_duration: 10_080,
        archive_timestamp: '2026-01-01T00:00:00.000Z',
        invitable: false,
      },
    };
  }

  private rolePayloads(): Json[] {
    const role = (id: string, name: string, permissions: bigint, position: number): Json => ({
      id,
      name,
      permissions: String(permissions),
      position,
      color: 0,
      colors: { primary_color: 0, secondary_color: null, tertiary_color: null },
      hoist: false,
      managed: false,
      mentionable: false,
      flags: 0,
    });
    const others = [...this.guild.roles.keys()].filter(
      (id) => id !== this.guildId && id !== BOT_ROLE,
    );
    return [
      role(this.guildId, '@everyone', 1024n, 0),
      role(BOT_ROLE, 'Bot', this.guild.botPermissions, 50),
      ...others.map((id) => {
        const { name = 'Role', permissions = 0n } = this.guild.roleInfo.get(id) ?? {};
        return role(id, name, permissions, 1);
      }),
    ];
  }

  private guildPayload(): Json {
    return {
      id: this.guildId,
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
      roles: this.rolePayloads(),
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

function command(name: string, options: Record<string, string>): Json {
  const { channel: id } = options;
  return {
    data: {
      ...(id
        ? { resolved: { channels: { [id]: { id, type: 0, name: 'x', permissions: '0' } } } }
        : {}),
      id: '300000000000000001',
      name,
      type: ApplicationCommandType.ChatInput,
      options: Object.entries(options).map(([key, value]) => ({
        name: key,
        type: key === 'channel' ? 7 : 3,
        value,
      })),
    },
  };
}

/** What a control of a form holds when it is sent: what someone chose, or what it started with. */
function filled(control: Json, given: string | string[] | undefined): Json {
  const several = ![ComponentType.TextInput, ComponentType.RadioGroup].includes(
    control.type as ComponentType,
  );
  if (given !== undefined) return several ? { values: [given].flat() } : { value: given };
  const options = (control.options ?? []) as { value: string; default?: boolean }[];
  const ticked = options.filter((o) => o.default).map((o) => o.value);
  const defaults = (control.default_values ?? []) as { id: string }[];
  if (several) return { values: [...ticked, ...defaults.map((d) => d.id)] };
  return { value: control.value ?? ticked[0] ?? null };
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

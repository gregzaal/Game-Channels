import { afterAll, beforeAll, expect } from 'vitest';
import {
  ActivityRepository,
  CatalogueRepository,
  ChannelOrderRepository,
  GameRequestRepository,
  GuildGameRepository,
  GuildRepository,
  GuildResourceRepository,
  MemberPrefsRepository,
  MembershipRepository,
  MessageDayRepository,
  normaliseGameName,
  OperationRepository,
  parseGuildSettings,
  PERMISSIONS,
  RUNTIME_FLAGS,
  SettingsRepository,
  UpdateRepository,
  utcDay,
  type Database,
  type GuildSettingsPatch,
} from '@game-channels/core';
import { playActivity } from '../../../../core/src/db/schema.js';
import { INVITE_PERMISSIONS } from '../../discord/permissions.js';
import type { MemberInfo } from '../../gateway/members.js';
import { GuildDispatcher } from '../../runtime/dispatcher.js';
import { fakeLogger } from '../../runtime/testUtils.js';
import type { Logger } from '@game-channels/core';
import { FakeDiscord, FakeGuild } from '../../test/fakeDiscord.js';
import { startPostgres, type PgTestEnv } from '../../test/pgContainer.js';
import { Games } from './index.js';

export const GUILD = '100000000000000001';
export const BOT = '100000000000000002';
/** Someone who is in the server and never plays anything. */
export const OUTSIDER = '100000000000000003';

const MINUTE = 60_000;
/** Everything the directory keeps everyone from doing, as `directory/publisher.ts` sets it. */
const DIRECTORY_DENY =
  PERMISSIONS.sendMessages |
  PERMISSIONS.addReactions |
  PERMISSIONS.createPublicThreads |
  PERMISSIONS.createPrivateThreads |
  PERMISSIONS.sendMessagesInThreads;

const sorted = (ids: Iterable<string>): string[] => [...ids].sort();

/** Discord and the database agree, and nothing is left over or half done. */
export async function expectHealthy(world: World, at: string): Promise<void> {
  const { guild, repos } = world;
  expect(await repos.operations.running(GUILD), at).toEqual([]);
  const games = await repos.games.list(GUILD);
  const own = world.texts().filter((c) => !world.publicChannels.has(c.id));
  expect(sorted(own.map((c) => c.id)), at).toEqual(
    sorted(games.flatMap((g) => g.channelId ?? []).filter((id) => !world.publicChannels.has(id))),
  );
  // Besides those of games, only what a person made, or what a channel of the server goes by.
  const inUse = new Set(games.flatMap((g) => g.roleId ?? []));
  // Without a channel, it is only looked for when the game gets one.
  for (const { channelId, roleId } of games) {
    if (channelId && roleId) expect(guild.roleInfo.has(roleId), at).toBe(true);
  }
  for (const [id, { name }] of guild.roleInfo) {
    const shared = [...guild.channels.values()].some((c) => c.overwrites.has(id));
    expect(name, at).not.toContain('Making a role');
    if (!name.startsWith('Crew') && !shared) expect(inUse, at).toContain(id);
  }
  for (const game of games) {
    expect(['active', 'archived', 'removed', 'dormant'], at).toContain(game.state);
    if (!game.channelId && !game.threadId) continue;
    const rows = await repos.memberships.ofGame(game.id);
    expect(
      rows.filter((r) => r.state === 'joining' || r.state === 'leaving'),
      at,
    ).toEqual([]);
    const joined = sorted(rows.filter((r) => r.state === 'joined').map((r) => r.userId));
    if (game.accessMode === 'thread') {
      expect(sorted(guild.thread(game.threadId!).members), at).toEqual(joined);
      continue;
    }
    expect(['direct', 'role'], at).toContain(game.accessMode);
    const channel = guild.channel(game.channelId!);
    expect(world.viewersOf(channel.id), at).toEqual(joined);
    const everyone = channel.overwrites.get(GUILD)!;
    expect((everyone.deny & PERMISSIONS.sendMessages) !== 0n, at).toBe(game.state === 'archived');
  }
  // No category without a channel, and no two of the same.
  for (const c of world.categories()) expect(guild.childrenOf(c.id), at).not.toEqual([]);
}

/**
 * Runs `check` for every call that `act` makes to the database or to Discord, each time with
 * the bot killed at that call.
 */
export async function everywhere(
  prepare: () => Promise<World>,
  act: (world: World) => Promise<unknown>,
  check: (world: World, at: string) => Promise<void>,
  modes: readonly ('before' | 'after')[] = ['before', 'after'],
  interrupt: (world: World, n: number, when: 'before' | 'after') => void = (w, n, when) =>
    w.crash(n, when),
): Promise<number> {
  const rehearsal = await prepare();
  const start = rehearsal.callCount;
  await act(rehearsal);
  await rehearsal.games.settled();
  const calls = rehearsal.callCount - start;
  rehearsal.games.stop();
  expect(rehearsal.complaints).toEqual([]);
  for (let n = 1; n <= calls; n++) {
    for (const when of modes) {
      const world = await prepare();
      interrupt(world, n, when);
      await act(world).catch(() => undefined);
      await world.games.settled();
      const at = `${when} call ${n} of ${calls}`;
      await check(world, at);
      expect(world.leaks, at).toEqual([]);
      world.games.stop();
      await world.games.settled();
    }
  }
  return calls;
}

/** Answers from the cache, which can't fail. */
const SYNC = new Set([
  'cachedChannels',
  'cachedChannel',
  'cachedRoleIds',
  'cachedRoles',
  'isRoleAbove',
  'specialChannels',
  'botPermissions',
  'canManage',
  'canSee',
  'cooldownMs',
]);

/** The process died here. Everything it tries afterwards fails as well. */
class Crash extends Error {}

/**
 * One server with a real database, a fake Discord and a bot that can be killed at any call
 * and started again.
 */
export class World {
  readonly guild: FakeGuild;
  readonly discord: FakeDiscord;
  readonly settings: SettingsRepository;
  readonly repos;
  readonly bots = new Set<string>([BOT]);
  /** Each person's roles. */
  readonly roles = new Map<string, string[]>();
  games!: Games;
  dispatcher!: GuildDispatcher;
  /** Channels that someone outside could see, at any moment. */
  readonly leaks: string[] = [];
  lookups = 0;
  /** False while too many channels are being made, in all servers together. */
  mayCreate = true;
  /** What becomes of the next lookups. */
  lookupFails = false;
  lookupHangs = false;
  /** Happens between Discord's answer and what the bot makes of it. */
  afterLookup: (() => Promise<void>) | undefined;
  private offset = 0;
  private timers: { at: number; fn: () => void }[] = [];
  private calls = 0;
  private crashAt = Infinity;
  private crashWhen: 'before' | 'after' = 'before';
  private hook: (() => void) | undefined;
  private life = { dead: false };

  constructor(private readonly db: Database) {
    this.guild = new FakeGuild(INVITE_PERMISSIONS, GUILD, BOT, () => this.now().getTime());
    this.guild.people.add(OUTSIDER);
    this.discord = new FakeDiscord(this.guild);
    this.settings = new SettingsRepository(db);
    this.repos = {
      games: new GuildGameRepository(db),
      memberships: new MembershipRepository(db),
      operations: new OperationRepository(db),
      resources: new GuildResourceRepository(db),
      updates: new UpdateRepository(db),
      requests: new GameRequestRepository(db),
      orders: new ChannelOrderRepository(db),
      messageDays: new MessageDayRepository(db),
    };
    this.guild.onChange = (ids) => {
      for (const id of ids) {
        const channel = this.guild.channels.get(id);
        if (channel?.kind === 'text' && !this.isPublic(id) && this.guild.canView(id, OUTSIDER)) {
          this.leaks.push(channel.name);
        }
        this.games.onChannelEvent(GUILD, id);
      }
    };
    this.guild.onDelete = (id) => this.games.onChannelEvent(GUILD, id);
    this.guild.onThread = (id) => this.games.onChannelEvent(GUILD, id);
    this.guild.onRole = (roleId, userId) => {
      if (userId === undefined) return this.games.onChannelEvent(GUILD, roleId);
      const held = [...this.guild.roles].filter(([, people]) => people.has(userId));
      this.games.onRolesEvent(
        GUILD,
        userId,
        held.map(([id]) => id),
      );
    };
  }

  /** Channels that people made to be seen by everyone. */
  readonly publicChannels = new Set<string>();
  private isPublic(id: string): boolean {
    return this.publicChannels.has(id);
  }

  now(): Date {
    return new Date(Date.now() + this.offset);
  }

  static async create(
    db: Database,
    options: { settings?: GuildSettingsPatch; games?: string[] } = {},
  ): Promise<World> {
    // Much faster than TRUNCATE for a few rows.
    await db.execute(`
      DELETE FROM guilds; DELETE FROM play_activity; DELETE FROM games;
      ALTER SEQUENCE games_id_seq RESTART; ALTER SEQUENCE guild_games_id_seq RESTART`);
    const names = options.games ?? ['Factorio', 'Rust', 'Celeste'];
    await new CatalogueRepository(db).observe(
      names.map((name) => ({ name, normName: normaliseGameName(name), applicationId: null })),
    );
    const world = new World(db);
    await world.settings.change(GUILD, {
      enabled: true,
      switchedOnAt: world.now().toISOString(),
      ...options.settings,
    });
    world.start();
    return world;
  }

  /** Starts the bot, as after a deploy. Timers and memory of the last one are gone. */
  start(): void {
    this.timers = [];
    this.life = { dead: false };
    this.crashAt = Infinity;
    const { life } = this;
    const guilds = new GuildRepository(this.db);
    const prefs = new MemberPrefsRepository(this.db);
    this.dispatcher = new GuildDispatcher({ logger: fakeLogger() });
    this.games = new Games(
      {
        games: this.mortal(this.repos.games, life),
        memberships: this.mortal(this.repos.memberships, life),
        operations: this.mortal(this.repos.operations, life),
        resources: this.mortal(this.repos.resources, life),
        updates: this.mortal(this.repos.updates, life),
        requests: this.mortal(this.repos.requests, life),
        orders: this.mortal(this.repos.orders, life),
        messageDays: this.mortal(this.repos.messageDays, life),
        activity: this.mortal(new ActivityRepository(this.db), life),
        settings: guilds,
        changeSettings: this.settings,
        prefs,
        flags: { getAll: () => Promise.resolve(this.flags) },
        discord: this.mortal(this.discord, life),
        lookup: async (_, ids) => {
          this.lookups += 1;
          if (this.lookupHangs) return new Promise(() => undefined);
          if (this.lookupFails) throw new Error('Discord did not answer');
          const answer = new Map(ids.map((id) => [id, this.member(id)]));
          await this.afterLookup?.();
          return answer;
        },
        gate: { allowCreate: () => Promise.resolve({ allowed: this.mayCreate }) },
        dispatcher: this.dispatcher,
        onMatchesChanged: () => undefined,
        report: (kind) => void this.alerts.push(kind),
        logger: this.logger(),
        now: () => this.now(),
        schedule: (ms, fn) => {
          const timer = { at: this.now().getTime() + ms, fn };
          this.timers.push(timer);
          return () => {
            this.timers = this.timers.filter((t) => t !== timer);
          };
        },
      },
      { guildIds: () => [GUILD], catalogue: new CatalogueRepository(this.db) },
    );
  }

  flags: Record<string, unknown> = {};

  /** What whoever runs the bot is told. */
  readonly alerts: string[] = [];
  /** Warnings and errors, which a test without faults should not cause. */
  readonly complaints: string[] = [];
  private logger(): Logger {
    const keep = (details: { err?: unknown }, message: string): void => {
      this.complaints.push(`${message} ${String((details.err as Error | undefined)?.stack ?? '')}`);
    };
    return { ...fakeLogger(), warn: keep, error: keep } as unknown as Logger;
  }

  private member(id: string): MemberInfo | null {
    if (!this.guild.people.has(id)) return null;
    return {
      bot: this.bots.has(id),
      roles: [
        ...(this.roles.get(id) ?? []),
        ...[...this.guild.roles].filter(([, people]) => people.has(id)).map(([role]) => role),
      ],
    };
  }

  /** Counts every call to the database and Discord, and dies at the chosen one. */
  private mortal<T extends object>(target: T, life: { dead: boolean }): T {
    return new Proxy(target, {
      get: (object, key) => {
        const value: unknown = Reflect.get(object, key);
        const sync = SYNC.has(String(key));
        if (typeof value !== 'function') return value;
        if (sync) return value.bind(object) as unknown;
        return async (...args: unknown[]): Promise<unknown> => {
          if (life.dead) throw new Crash();
          const mine = ++this.calls === this.crashAt;
          if (mine && this.hook) this.hook();
          else if (mine && this.crashWhen === 'before') {
            life.dead = true;
            throw new Crash();
          }
          const result: unknown = await (value as (...a: unknown[]) => unknown).apply(object, args);
          if (mine && !this.hook) {
            life.dead = true;
            throw new Crash();
          }
          return result;
        };
      },
    });
  }

  get callCount(): number {
    return this.calls;
  }

  get died(): boolean {
    return this.life.dead;
  }

  /** Dies at the nth call from now. */
  crash(n: number, when: 'before' | 'after'): void {
    this.hook = undefined;
    this.crashAt = this.calls + n;
    this.crashWhen = when;
  }

  /** Runs something at the nth call from now, while the bot goes on. */
  during(n: number, hook: () => void): void {
    this.crashAt = this.calls + n;
    this.hook = hook;
  }

  /** Starts the bot again, and lets it find out what is left to do. */
  async restart(): Promise<void> {
    this.games.stop();
    await this.games.settled();
    this.start();
    this.games.onGuildReady(GUILD);
    await this.games.settled();
  }

  /** Lets time pass, running each timer when it is due. */
  async advance(ms: number): Promise<void> {
    await this.games.settled();
    const until = this.now().getTime() + ms;
    for (;;) {
      const [next] = this.timers.sort((a, b) => a.at - b.at);
      if (!next || next.at > until) break;
      this.timers.shift();
      this.offset += Math.max(0, next.at - this.now().getTime());
      next.fn();
      await this.games.settled();
    }
    this.offset += Math.max(0, until - this.now().getTime());
  }

  // -- What people do -------------------------------------------------------------------------

  person(id: number): string {
    const userId = `2000000000000${String(id).padStart(5, '0')}`;
    this.guild.people.add(userId);
    return userId;
  }

  people(count: number, from = 1): string[] {
    return Array.from({ length: count }, (_, i) => this.person(from + i));
  }

  /** Detection saw them play. Pass `silent` when the event got lost. */
  async plays(userIds: string[], gameId = 1, silent = false): Promise<void> {
    const lastSeenOn = utcDay(this.now());
    await this.db
      .insert(playActivity)
      .values(userIds.map((userId) => ({ guildId: GUILD, gameId, userId, lastSeenOn })))
      .onConflictDoUpdate({
        target: [playActivity.guildId, playActivity.gameId, playActivity.userId],
        set: { lastSeenOn },
      });
    if (silent) return;
    for (const userId of userIds) {
      this.games.onSighting({ guildId: GUILD, userId, gameId, guildGameId: null });
    }
  }

  /** As an interaction does it, inside the server's queue. */
  act<T>(task: (games: Games) => Promise<T>): Promise<T> {
    return this.dispatcher.dispatch(GUILD, 'interaction', () => task(this.games), {
      urgent: true,
    });
  }

  join(userId: string, gameId = 1) {
    return this.act((g) => g.join({ guildId: GUILD, userId }, gameId));
  }

  leave(userId: string, gameId = 1) {
    return this.act((g) => g.leave({ guildId: GUILD, userId }, gameId));
  }

  /** The daily pass, and everything that follows from it. */
  async daily(): Promise<void> {
    await this.games.reconcile(GUILD, 'daily');
    await this.advance(MINUTE);
  }

  /** A channel only admins see, for cards. Returns what is in it, newest first. */
  async updatesChannel(): Promise<() => string[]> {
    const channel = this.guild.byHand(() =>
      this.guild.createChannel({
        kind: 'text',
        name: 'updates',
        overwrites: [
          { id: BOT, type: 1, allow: 1024n | 2048n, deny: 0n },
          { id: GUILD, type: 0, allow: 0n, deny: 1024n },
        ],
      }),
    );
    await this.settings.change(GUILD, { updatesChannelId: channel.id });
    return () => channel.messages.map((m) => JSON.stringify(m.body));
  }

  /** The channel people pick games in, which threads go under. */
  async directory(): Promise<string> {
    const { length } = this.leaks;
    const channel = this.guild.byHand(() =>
      this.guild.createChannel({
        kind: 'text',
        name: 'pick-your-games',
        overwrites: [
          { id: BOT, type: 1, allow: 1024n | 2048n, deny: 0n },
          { id: GUILD, type: 0, allow: 0n, deny: DIRECTORY_DENY },
        ],
      }),
    );
    this.publicChannels.add(channel.id);
    this.leaks.length = length;
    await this.repos.resources.put({
      guildId: GUILD,
      kind: 'directory_channel',
      ordinal: 0,
      discordId: channel.id,
      name: channel.name,
      rangeStart: null,
    });
    return channel.id;
  }

  async game(id = 1) {
    const game = await this.repos.games.get(GUILD, id);
    if (!game) throw new Error(`no game ${id}`);
    return game;
  }

  // -- What came of it ------------------------------------------------------------------------

  texts() {
    return [...this.guild.channels.values()].filter((c) => c.kind === 'text');
  }

  categories() {
    return [...this.guild.channels.values()].filter((c) => c.kind === 'category');
  }

  channel(name: string) {
    const found = this.texts().filter((c) => c.name === name);
    if (found.length !== 1) throw new Error(`${found.length} channels called ${name}`);
    return found[0]!;
  }

  /** Who sees a channel, without the bot. */
  viewers(name: string): string[] {
    return this.viewersOf(this.channel(name).id);
  }

  /** The same, for a channel whose name another one has too. */
  viewersOf(id: string): string[] {
    return [...this.guild.people].filter((p) => p !== BOT && this.guild.canView(id, p)).sort();
  }

  async state(userId: string, gameId = 1): Promise<string | undefined> {
    return (await this.repos.memberships.get(GUILD, userId, gameId))?.state;
  }

  /** What is stored about the server besides its settings. */
  async metadata(): Promise<Record<string, unknown>> {
    const row = await new GuildRepository(this.db).ensure(GUILD);
    return row.metadata as Record<string, unknown>;
  }

  async readSettings() {
    const row = await new GuildRepository(this.db).ensure(GUILD);
    return parseGuildSettings(row.settings);
  }
}

// -- Stopping anywhere ----------------------------------------------------------------------------

/** For tests that walk through every call. After one call is the same moment as before the next. */
export const AFTER = ['after'] as const;
/** How long such a test may take. */
export const LONG = 600_000;

/** Limits that a handful of people reach. */
export const SMALL = {
  [RUNTIME_FLAGS.ROLE_PROMOTE_AT]: 6,
  [RUNTIME_FLAGS.ROLE_DEMOTE_BELOW]: 4,
  [RUNTIME_FLAGS.DIRECT_PRESSURE_AT]: 8,
  [RUNTIME_FLAGS.DIRECT_MAX]: 12,
};

/** A database for one file of tests, and servers in it to start from. */
export function crashWorlds() {
  let env: PgTestEnv;
  beforeAll(async () => {
    env = await startPostgres();
  });
  afterAll(() => env.stop());

  const create = (options?: Parameters<typeof World.create>[1]): Promise<World> =>
    World.create(env.handle.db, options);

  /** Enough people play a game that has no channel yet, and nobody noticed. */
  const fourPlayers = async (): Promise<World> => {
    const world = await create();
    await world.plays(world.people(4), 1, true);
    return world;
  };

  const withPlayers = async (
    counts: number[],
    flags: Record<string, unknown> = {},
  ): Promise<World> => {
    const world = await create();
    world.flags = flags;
    for (const [i, count] of counts.entries()) {
      await world.plays(world.people(count, 1 + 20 * i), i + 1);
      await world.games.settled();
    }
    await world.advance(60_000);
    return world;
  };

  return { create, fourPlayers, withPlayers, large: () => withPlayers([7], SMALL) };
}

export const seenAgain = (world: World): Promise<void> => world.plays([world.person(1)]);

export async function goOn(world: World): Promise<void> {
  await world.restart();
  await world.advance(60 * 60_000);
  // Something harmless may wait for this, such as an empty category.
  await world.daily();
}

/** What must hold however it was interrupted. */
export async function expectTidy(world: World, at: string, names: string[]): Promise<void> {
  expect(
    world
      .texts()
      .map((c) => c.name)
      .sort(),
    at,
  ).toEqual(names);
  const games = await world.repos.games.list(GUILD);
  expect(
    games.map((g) => g.state).filter((s) => s !== 'active'),
    at,
  ).toEqual([]);
  expect(new Set(games.map((g) => g.channelId)), at).toEqual(
    new Set(world.texts().map((c) => c.id)),
  );
  expect(await world.repos.operations.running(GUILD), at).toEqual([]);
  for (const channel of world.texts()) {
    expect(channel.messages.length, `${at}: introductions in ${channel.name}`).toBe(1);
    const game = games.find((g) => g.channelId === channel.id)!;
    const rows = await world.repos.memberships.ofGame(game.id);
    expect(
      rows.filter((m) => m.state === 'joining' || m.state === 'leaving'),
      at,
    ).toEqual([]);
    expect(world.viewers(channel.name), at).toEqual(
      rows
        .filter((m) => m.state === 'joined')
        .map((m) => m.userId)
        .sort(),
    );
  }
}

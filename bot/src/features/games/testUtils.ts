import {
  ActivityRepository,
  GuildGameRepository,
  GuildRepository,
  GuildResourceRepository,
  MemberPrefsRepository,
  MembershipRepository,
  OperationRepository,
  parseGuildSettings,
  SettingsRepository,
  UpdateRepository,
  utcDay,
  type Database,
  type GuildSettingsPatch,
} from '@game-channels/core';
import { games as catalogue, playActivity } from '../../../../core/src/db/schema.js';
import { INVITE_PERMISSIONS } from '../../discord/permissions.js';
import type { MemberInfo } from '../../gateway/members.js';
import { GuildDispatcher } from '../../runtime/dispatcher.js';
import { fakeLogger } from '../../runtime/testUtils.js';
import type { Logger } from '@game-channels/core';
import { FakeDiscord, FakeGuild } from '../../test/fakeDiscord.js';
import { Games } from './index.js';

export const GUILD = '100000000000000001';
export const BOT = '100000000000000002';
/** Someone who is in the server and never plays anything. */
export const OUTSIDER = '100000000000000003';

/** Answers from the cache, which can't fail. */
const SYNC = new Set([
  'cachedChannels',
  'cachedRoleIds',
  'cachedRoles',
  'botRolePosition',
  'specialChannels',
  'botPermissions',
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
    await db.insert(catalogue).values(names.map((name) => ({ name, source: 'seed' as const })));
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
        activity: this.mortal(new ActivityRepository(this.db), life),
        settings: guilds,
        changeSettings: this.settings,
        prefs,
        flags: { getAll: () => Promise.resolve(this.flags) },
        discord: this.mortal(this.discord, life),
        lookup: (_, ids) => {
          this.lookups += 1;
          return Promise.resolve(new Map(ids.map((id) => [id, this.member(id)])));
        },
        gate: { allowCreate: () => Promise.resolve({ allowed: true }) },
        dispatcher: this.dispatcher,
        onMatchesChanged: () => undefined,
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
      () => [GUILD],
    );
  }

  flags: Record<string, unknown> = {};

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
    return { bot: this.bots.has(id), roles: this.roles.get(id) ?? [] };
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
      .onConflictDoNothing();
    if (silent) return;
    for (const userId of userIds) {
      this.games.onSighting({ guildId: GUILD, userId, gameId, guildGameId: null });
    }
  }

  /** As an interaction does it, inside the server's queue. */
  act<T>(task: (games: Games) => Promise<T>): Promise<T> {
    return this.dispatcher.dispatch(GUILD, 'interaction', () => task(this.games));
  }

  join(userId: string, gameId = 1) {
    return this.act((g) => g.join({ guildId: GUILD, userId }, gameId));
  }

  leave(userId: string, gameId = 1) {
    return this.act((g) => g.leave({ guildId: GUILD, userId }, gameId));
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
    const { id } = this.channel(name);
    return [...this.guild.people].filter((p) => p !== BOT && this.guild.canView(id, p)).sort();
  }

  async state(userId: string, gameId = 1): Promise<string | undefined> {
    return (await this.repos.memberships.get(GUILD, userId, gameId))?.state;
  }

  async readSettings() {
    const row = await new GuildRepository(this.db).ensure(GUILD);
    return parseGuildSettings(row.settings);
  }
}

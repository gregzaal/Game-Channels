import {
  LIMIT_FLAG_DEFAULTS,
  limitsProblem,
  parseGuildSettings,
  RUNTIME_FLAGS,
  type ActivityRepository,
  type ChannelOrderRepository,
  type GameRequestRepository,
  type GuildGameRepository,
  type GuildResourceRepository,
  type GuildSettings,
  type GuildSettingsReader,
  type Limits,
  type Logger,
  type MembershipRepository,
  type MemberPrefsRepository,
  type MessageDayRepository,
  type OperationRepository,
  type RuntimeFlagsRepository,
  type SettingsRepository,
  type UpdateRepository,
} from '@game-channels/core';
import type { MemberInfo } from '../../gateway/members.js';
import type { CreationGate } from '../../runtime/creationGate.js';
import type { GuildDispatcher } from '../../runtime/dispatcher.js';
import type { DiscordActions } from './discordActions.js';
import { isOutage, LookupFailedError } from './outage.js';

/** Runs `fn` later and returns a function that cancels it. */
export type Schedule = (ms: number, fn: () => void) => () => void;

export interface GamesDeps {
  games: GuildGameRepository;
  memberships: MembershipRepository;
  operations: OperationRepository;
  resources: GuildResourceRepository;
  updates: UpdateRepository;
  requests: GameRequestRepository;
  orders: ChannelOrderRepository;
  messageDays: MessageDayRepository;
  activity: Pick<ActivityRepository, 'countPlayers'>;
  settings: GuildSettingsReader;
  changeSettings: Pick<SettingsRepository, 'change'>;
  /** `setAutoAdd` must be the detector's, which forgets what is in memory first. */
  prefs: Pick<MemberPrefsRepository, 'optedOut' | 'isAutoAdd' | 'setAutoAdd'>;
  flags: Pick<RuntimeFlagsRepository, 'getAll'>;
  discord: DiscordActions;
  /** Null means the person isn't in the server. Throws when Discord didn't answer in full. */
  lookup: (
    guildId: string,
    userIds: readonly string[],
  ) => Promise<ReadonlyMap<string, MemberInfo | null>>;
  gate: CreationGate;
  dispatcher: Pick<GuildDispatcher, 'dispatch'>;
  /** False once another process may be looking after this one's servers. */
  mayChange?: () => boolean;
  /** Detection keeps the matches in memory. */
  onMatchesChanged: (guildId: string) => void;
  /** Alerts whoever runs the bot. */
  report?: (kind: string, message: string, context: Record<string, unknown>) => void;
  logger: Logger;
  now?: () => Date;
  schedule?: Schedule;
}

/** The runtime flags this feature follows. */
export interface Policy {
  /** Nothing automatic happens. */
  paused: boolean;
  /** Channels are created and people added, but nothing else happens to channels. */
  hold: boolean;
  noDailyPass: boolean;
  /** Unused channels are archived instead of removed. */
  keepUnused: boolean;
  /** No archive is deleted for its age, whatever a server chose. */
  keepArchives: boolean;
  /** The order of channels stays as it is. */
  noSorting: boolean;
  /** Messages are made without menus, for apps that show them badly. */
  plain: boolean;
  limits: Limits;
}

const LIMIT_FLAGS: Record<keyof Limits, string> = {
  rolePromoteAt: RUNTIME_FLAGS.ROLE_PROMOTE_AT,
  roleDemoteBelow: RUNTIME_FLAGS.ROLE_DEMOTE_BELOW,
  roleReserve: RUNTIME_FLAGS.ROLE_RESERVE,
  directPressureAt: RUNTIME_FLAGS.DIRECT_PRESSURE_AT,
  directMax: RUNTIME_FLAGS.DIRECT_MAX,
  threadsFrom: RUNTIME_FLAGS.THREADS_FROM,
  channelsBelow: RUNTIME_FLAGS.CHANNELS_BELOW,
  autoCreatesPerDay: RUNTIME_FLAGS.AUTO_CREATES_PER_DAY,
  categorySize: RUNTIME_FLAGS.CATEGORY_SIZE,
};

export function readPolicy(flags: Record<string, unknown>, logger: Logger): Policy {
  const limits: Limits = { ...LIMIT_FLAG_DEFAULTS };
  for (const [name, flag] of Object.entries(LIMIT_FLAGS)) {
    const value = flags[flag];
    if (typeof value === 'number') limits[name as keyof Limits] = value;
  }
  const problem = limitsProblem(limits);
  if (problem)
    logger.error({ problem }, 'the limit flags do not work together, using the defaults');
  return {
    paused: flags[RUNTIME_FLAGS.GLOBAL_PAUSE] === true,
    hold: flags[RUNTIME_FLAGS.HOLD] === true,
    noDailyPass: flags[RUNTIME_FLAGS.SWEEP_DISABLED] === true,
    keepUnused: flags[RUNTIME_FLAGS.REMOVE_UNUSED_DISABLED] === true,
    keepArchives: flags[RUNTIME_FLAGS.DELETE_ARCHIVED_DISABLED] === true,
    noSorting: flags[RUNTIME_FLAGS.SORT_DISABLED] === true,
    plain: flags[RUNTIME_FLAGS.BASIC_COMPONENTS] === true,
    limits: problem ? { ...LIMIT_FLAG_DEFAULTS } : limits,
  };
}

const POLICY_MS = 5_000;
/** How long an answer about a member may be used. A turn of the queue may have to wait. */
const MEMBER_MS = 60_000;
/** Longer than anything that acts on who left the server can take. */
const HERE_MS = 60 * 60_000;
/**
 * Requests for people's access in one turn. A command waits for the turn that is running, so
 * this decides how long.
 */
export const WRITES_PER_TURN = 4;
/** Longer than Discord makes anyone wait for such a request. */
const COOLDOWN_MAX_MS = 15_000;
/** A task that needs to know about members starts over this often. */
const MAX_ROUNDS = 5;

/** Ends a turn that has to know about members first. {@link GamesContext.run} asks. */
export class MembersNeededError extends Error {
  constructor(readonly userIds: readonly string[]) {
    super('These members have to be looked up first');
    this.name = 'MembersNeededError';
  }
}

type Turn<T> = { value: T } | { needs: readonly string[] } | { outage: unknown };

/** What the parts of this feature share: the dependencies, timers and queued work. */
export class GamesContext {
  readonly now: () => Date;
  private readonly known = new Map<string, { at: number; member: MemberInfo | null }>();
  private readonly here = new Map<string, number>();
  private policyCache: { at: number; policy: Policy } | undefined;
  private readonly listeners = new Set<(guildId: string) => void>();
  private readonly timers = new Set<() => void>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly pauses = new Set<() => void>();
  private stopped = false;

  constructor(readonly deps: GamesDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Read from the database now. For whatever can't be taken back. */
  async freshPolicy(): Promise<Policy> {
    this.policyCache = undefined;
    return this.policy();
  }

  async policy(): Promise<Policy> {
    const at = this.now().getTime();
    // A clock that was set back must not keep a flag from taking effect.
    if (!this.policyCache || Math.abs(at - this.policyCache.at) >= POLICY_MS) {
      const policy = readPolicy(await this.deps.flags.getAll(), this.deps.logger);
      this.policyCache = { at, policy };
    }
    return this.policyCache.policy;
  }

  async settings(guildId: string): Promise<GuildSettings> {
    return parseGuildSettings((await this.deps.settings.ensure(guildId)).settings);
  }

  /**
   * Queues work for a server that nobody waits for. Resolves to undefined if it failed,
   * after logging it.
   *
   * An outage doesn't count as a failure of the server's queue, whose breaker would then
   * refuse members as well. A task that calls {@link members} may run several times.
   */
  run<T>(guildId: string, name: string, task: () => Promise<T>): Promise<T | undefined> {
    if (this.stopped) return Promise.resolve(undefined);
    return this.track(
      this.rounds(guildId, name, task).catch((err: unknown) => {
        if (!this.stopped) this.deps.logger.warn({ err, guildId, task: name }, 'games work failed');
        return undefined;
      }),
    );
  }

  private async rounds<T>(
    guildId: string,
    name: string,
    task: () => Promise<T>,
  ): Promise<T | undefined> {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await this.coolDown(guildId);
      if (this.stopped) return undefined;
      const turn = await this.deps.dispatcher.dispatch(
        guildId,
        `games: ${name}`,
        async (): Promise<Turn<T>> => {
          try {
            return { value: await task() };
          } catch (err) {
            if (err instanceof MembersNeededError) return { needs: err.userIds };
            if (isOutage(err)) return { outage: err };
            throw err;
          }
        },
      );
      if ('value' in turn) return turn.value;
      if (this.stopped) return undefined;
      if ('outage' in turn) throw turn.outage;
      // Outside the queue, because Discord may take half a minute.
      await this.lookup(guildId, turn.needs);
    }
    throw new LookupFailedError('The answers kept getting too old');
  }

  /** Whether a turn has made enough requests for people's access. The rest goes in another. */
  isEnough(guildId: string, writes: number): boolean {
    return writes >= WRITES_PER_TURN || (writes > 0 && this.deps.discord.cooldownMs(guildId) > 0);
  }

  /**
   * Waits until Discord takes changes again. The library would do that by itself, but inside
   * the server's queue, where commands would wait with it.
   */
  private async coolDown(guildId: string): Promise<void> {
    const ms = Math.min(this.deps.discord.cooldownMs(guildId), COOLDOWN_MAX_MS);
    if (ms <= 0) return;
    await new Promise<void>((resolve) => {
      const end = (): void => {
        clearTimeout(timer);
        this.pauses.delete(end);
        resolve();
      };
      const timer = setTimeout(end, ms);
      this.pauses.add(end);
    });
  }

  /**
   * What Discord says about these people, for use inside the queue. Null means not in the
   * server. If someone isn't known, this ends the turn, and the task starts over with the
   * answer. So call it before anything that must not happen twice.
   */
  members(guildId: string, userIds: readonly string[]): ReadonlyMap<string, MemberInfo | null> {
    const now = this.now().getTime();
    const found = new Map<string, MemberInfo | null>();
    const missing: string[] = [];
    for (const userId of userIds) {
      const known = this.known.get(`${guildId}:${userId}`);
      if (known && Math.abs(now - known.at) <= MEMBER_MS) found.set(userId, known.member);
      else missing.push(userId);
    }
    if (missing.length > 0) throw new MembersNeededError(missing);
    return found;
  }

  /** Asks Discord about people, and remembers the answer for a moment. Not inside the queue. */
  async lookup(
    guildId: string,
    userIds: readonly string[],
  ): Promise<ReadonlyMap<string, MemberInfo | null>> {
    const at = this.now().getTime();
    let answer;
    try {
      answer = await this.deps.lookup(guildId, userIds);
    } catch (err) {
      throw new LookupFailedError(err);
    }
    for (const [key, known] of this.known) if (known.at < at - MEMBER_MS) this.known.delete(key);
    const now = this.now().getTime();
    for (const [userId, member] of answer)
      this.known.set(`${guildId}:${userId}`, { at: now, member });
    return answer;
  }

  /** This person used the bot just now, so whatever said that they left the server is old. */
  isHere(guildId: string, userId: string): void {
    const now = this.now().getTime();
    this.known.delete(`${guildId}:${userId}`);
    for (const [key, at] of this.here) if (at < now - HERE_MS) this.here.delete(key);
    this.here.set(`${guildId}:${userId}`, now);
  }

  wasHereSince(guildId: string, userId: string, since: Date): boolean {
    return (this.here.get(`${guildId}:${userId}`) ?? -1) >= since.getTime();
  }

  /** Work outside the queue that {@link settled} should wait for. */
  track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    const done = (): void => void this.pending.delete(work);
    work.then(done, done);
    return work;
  }

  /** Returns a function that cancels it. Cancelled by {@link stop} as well. */
  later(ms: number, fn: () => void): () => void {
    if (this.stopped) return () => undefined;
    const schedule = this.deps.schedule ?? realSchedule;
    const cancel = (): void => {
      this.timers.delete(cancel);
      stop();
    };
    const stop = schedule(ms, () => {
      this.timers.delete(cancel);
      if (!this.stopped) fn();
    });
    this.timers.add(cancel);
    return cancel;
  }

  onChanged(listener: (guildId: string) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Something the directory shows may be different. */
  changed(guildId: string): void {
    for (const listener of this.listeners) {
      try {
        listener(guildId);
      } catch (err) {
        this.deps.logger.error({ err, guildId }, 'a games listener failed');
      }
    }
  }

  /** Waits until no work is queued or running. Timers don't count. */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  stop(): void {
    this.stopped = true;
    for (const cancel of [...this.timers]) cancel();
    for (const end of [...this.pauses]) end();
  }
}

const realSchedule: Schedule = (ms, fn) => {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

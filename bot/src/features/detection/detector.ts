import {
  isTracked,
  utcDay,
  type ActivityEntry,
  type ActivityRepository,
  type Logger,
  type MemberPrefsRepository,
  type MemberRef,
} from '@game-channels/core';
import type { MemberDirectory } from '../../gateway/members.js';
import type { PresenceReader, PlayingChange, PlayingChanges } from '../../gateway/presence.js';
import type { PerGuild } from './perGuild.js';
import type { Candidate, Counted, Sieve } from './sieve.js';

/** A game must stay visible this long before it counts, so opening the wrong one doesn't. */
export const DWELL_MS = 60_000;
export const FLUSH_EVERY_MS = 5_000;
/** The most looked at and written in one round. A start on a big bot takes several rounds. */
const MAX_PER_ROUND = 5_000;
/** How many people still playing are counted again per round once a new day begins. */
const NEW_DAY_PER_ROUND = 1_000;
const LOOKUP_CHUNK = 100;

/** Someone was seen playing a game for the first time today, and that is stored. */
export interface Sighting extends Counted {
  /** The UTC day it counts for. */
  day: string;
}

export interface DetectorDeps {
  presence: Pick<PresenceReader, 'onChange' | 'playingIn' | 'gamesOf' | 'guildIds'>;
  members: Pick<
    MemberDirectory,
    'lookup' | 'rolesOf' | 'onLeft' | 'onRolesChanged' | 'onTrackingChanged'
  >;
  sieve: Sieve;
  optOuts: PerGuild<ReadonlySet<string>>;
  activity: Pick<ActivityRepository, 'record' | 'forget' | 'peopleIn'>;
  prefs: Pick<MemberPrefsRepository, 'setAutoAdd'>;
  logger: Logger;
  onWritten?: (rows: number, ms: number) => void;
  /**
   * False once another process may be looking after these servers. Only whoever writes a row
   * announces it, so a row from here would keep that one from acting on it.
   */
  mayChange?: () => boolean;
  now?: () => Date;
}

const gameKey = (guildId: string, { userId, game }: PlayingChange): string =>
  `${guildId}:${userId}:${game.applicationId ?? ''}:${game.name}`;
const personKey = (guildId: string, userId: string): string => `${guildId}:${userId}`;

/**
 * Turns what people play into activity rows: once per person, per game, per UTC day.
 *
 * Every 5 seconds, everything that has been visible for a minute is looked at together and
 * written with one statement. A sighting is announced only after its row is committed, so
 * a listener that counts players finds it.
 */
export class Detector {
  /** Started less than a minute ago, oldest first. */
  private readonly waiting = new Map<string, Candidate & { since: number }>();
  /** To look at in the next round. */
  private ready: Candidate[] = [];
  /** To write in the next round. */
  private readonly batch = new Map<string, Sighting>();
  /** The games each person was counted for today. */
  private readonly seen = new Map<string, number[]>();
  private leavers: MemberRef[] = [];
  private day: string;
  /** Walks through everyone still playing after midnight. */
  private newDay: Generator<Candidate> | undefined;
  private readonly listeners = new Set<(sighting: Sighting) => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private writing: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly deps: DetectorDeps) {
    this.day = utcDay(this.now());
    deps.presence.onChange((changes) => this.onChange(changes));
    deps.members.onLeft((guildId, userId) => this.onLeft(guildId, userId));
    deps.members.onRolesChanged((guildId, userId) => void this.onRolesChanged(guildId, userId));
    deps.members.onTrackingChanged((guildId) => void this.onTrackingChanged(guildId));
  }

  /**
   * At most once per person, game and UTC day, also across restarts. Runs outside the
   * server's queue. One is lost if the process dies right after the row is written.
   */
  onSighting(listener: (sighting: Sighting) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  start(): void {
    this.timer = setInterval(() => void this.round(), FLUSH_EVERY_MS);
    this.timer.unref();
  }

  /** Writes what has been counted. What is under a minute old is seen again after a start. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.stopped = true;
    await this.running;
    await this.write();
  }

  /** Looks at everyone playing in a server again, after its settings or matches changed. */
  recheck(guildId: string): void {
    for (const change of this.deps.presence.playingIn(guildId)) {
      if (!this.waiting.has(gameKey(guildId, change))) this.ready.push({ guildId, ...change });
    }
  }

  /** Someone's own switch. Off forgets their activity here, in memory and in the database. */
  async setAutoAdd(guildId: string, userId: string, on: boolean): Promise<void> {
    this.forgetInMemory(guildId, userId);
    // In turn with the writes, or one could put back what this deletes.
    const saved = this.writing.then(() => this.deps.prefs.setAutoAdd(guildId, userId, on));
    this.writing = saved.catch(() => undefined);
    await saved;
    this.deps.optOuts.invalidate(guildId);
    if (!on) return;
    for (const game of this.deps.presence.gamesOf(guildId, userId)) {
      if (!this.waiting.has(gameKey(guildId, { userId, game }))) {
        this.ready.push({ guildId, userId, game });
      }
    }
  }

  /** Everyone playing a game in a server right now who may be counted. Stores no activity. */
  async playingNow(guildId: string): Promise<Counted[]> {
    const candidates = [...this.deps.presence.playingIn(guildId)].map((p) => ({ guildId, ...p }));
    const { counted, unknown } = await this.deps.sieve.sift(candidates);
    if (unknown.length === 0) return counted;
    const answer = await this.deps.members.lookup(
      guildId,
      unknown.map((c) => c.userId),
    );
    const known = unknown.flatMap((c) => {
      const member = answer.get(c.userId);
      return member ? [{ ...c, member }] : [];
    });
    return [...counted, ...(await this.deps.sieve.sift(known)).counted];
  }

  get stats(): { waiting: number; ready: number; unwritten: number; seenToday: number } {
    return {
      waiting: this.waiting.size,
      ready: this.ready.length,
      unwritten: this.batch.size,
      seenToday: this.seen.size,
    };
  }

  /** One round now. Never rejects, and a call during a round shares it. */
  round(): Promise<void> {
    this.running ??= this.runRound()
      .catch((err: unknown) => this.deps.logger.error({ err }, 'a detection round failed'))
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private async runRound(): Promise<void> {
    this.startDay();
    // With the database down, unwritten rows are kept but no more are piled on top.
    if (this.batch.size < MAX_PER_ROUND) {
      const due = this.takeDue();
      if (due.length > 0) {
        try {
          await this.look(due);
        } catch (err) {
          this.ready.unshift(...due);
          this.deps.logger.warn({ err, people: due.length }, 'could not look at sightings yet');
        }
      }
    }
    await this.write();
  }

  private startDay(): void {
    const today = utcDay(this.now());
    if (today === this.day) return;
    this.day = today;
    this.seen.clear();
    this.deps.sieve.startDay();
    this.newDay = this.everyonePlaying();
  }

  private *everyonePlaying(): Generator<Candidate> {
    for (const guildId of this.deps.presence.guildIds()) {
      for (const change of this.deps.presence.playingIn(guildId)) {
        if (!this.waiting.has(gameKey(guildId, change))) yield { guildId, ...change };
      }
    }
  }

  private takeDue(): Candidate[] {
    const due = this.ready.splice(0, MAX_PER_ROUND);
    const before = this.now().getTime() - DWELL_MS;
    for (const [key, { since, ...candidate }] of this.waiting) {
      if (since > before || due.length >= MAX_PER_ROUND) break;
      this.waiting.delete(key);
      due.push(candidate);
    }
    for (let i = 0; this.newDay && i < NEW_DAY_PER_ROUND && due.length < MAX_PER_ROUND; i += 1) {
      const next = this.newDay.next();
      if (next.done) this.newDay = undefined;
      else due.push(next.value);
    }
    return due;
  }

  private async look(due: Candidate[]): Promise<void> {
    const day = this.day;
    const { counted, unknown } = await this.deps.sieve.sift(due, (guildId, userId, gameId) =>
      this.wasSeen(guildId, userId, gameId),
    );
    for (const each of counted) {
      const { guildId, userId, gameId } = each;
      // The same person can be in here twice, with two names for one game.
      if (this.wasSeen(guildId, userId, gameId)) continue;
      const key = personKey(guildId, userId);
      const games = this.seen.get(key);
      if (games) games.push(gameId);
      else this.seen.set(key, [gameId]);
      this.batch.set(`${key}:${gameId}`, { ...each, day });
    }

    const byGuild = new Map<string, Candidate[]>();
    for (const candidate of unknown) {
      const list = byGuild.get(candidate.guildId);
      if (list) list.push(candidate);
      else byGuild.set(candidate.guildId, [candidate]);
    }
    // Not awaited: Discord takes seconds to answer, and everyone else shouldn't wait.
    for (const [guildId, candidates] of byGuild) void this.ask(guildId, candidates);
  }

  private async ask(guildId: string, candidates: Candidate[]): Promise<void> {
    try {
      const answer = await this.deps.members.lookup(
        guildId,
        candidates.map((c) => c.userId),
      );
      for (const candidate of candidates) {
        const member = answer.get(candidate.userId);
        if (member) this.ready.push({ ...candidate, member });
      }
    } catch (err) {
      this.deps.logger.debug({ err, guildId }, 'member lookup failed, trying again in a minute');
      const since = this.now().getTime();
      for (const { userId, game } of candidates) {
        this.wait(guildId, { userId, game }, since);
      }
    }
  }

  /** One write at a time, so that forgetting someone never overtakes writing them. */
  private write(): Promise<void> {
    this.writing = this.writing.then(() => this.writeNow());
    return this.writing;
  }

  private async writeNow(): Promise<void> {
    if (this.deps.mayChange?.() === false) return;
    try {
      if (this.batch.size > 0) {
        const sent = [...this.batch].slice(0, MAX_PER_ROUND);
        const startedAt = performance.now();
        const written = await this.deps.activity.record(sent.map(([, s]) => toEntry(s)));
        this.deps.onWritten?.(written.length, performance.now() - startedAt);
        for (const [key, sighting] of sent) {
          if (this.batch.get(key) === sighting) this.batch.delete(key);
        }
        const byKey = new Map(sent);
        for (const { guildId, userId, gameId } of written) {
          const sighting = byKey.get(`${personKey(guildId, userId)}:${gameId}`);
          if (sighting) this.announce(sighting);
        }
      }
      if (this.leavers.length > 0) {
        const gone = this.leavers;
        this.leavers = [];
        try {
          await this.deps.activity.forget(gone);
        } catch (err) {
          this.leavers.unshift(...gone);
          throw err;
        }
      }
    } catch (err) {
      this.deps.logger.warn({ err, rows: this.batch.size }, 'could not write activity yet');
    }
  }

  private announce(sighting: Sighting): void {
    for (const listener of this.listeners) {
      try {
        listener(sighting);
      } catch (err) {
        this.deps.logger.error({ err }, 'a sighting listener failed');
      }
    }
  }

  private onChange({ guildId, started, stopped }: PlayingChanges): void {
    if (this.stopped) return;
    for (const change of stopped) this.waiting.delete(gameKey(guildId, change));
    const since = this.now().getTime();
    for (const change of started) this.wait(guildId, change, since);
  }

  private wait(guildId: string, change: PlayingChange, since: number): void {
    const { userId, game } = change;
    const playing = this.deps.presence.gamesOf(guildId, userId);
    if (!playing.some((g) => g.name === game.name && g.applicationId === game.applicationId))
      return;
    const key = gameKey(guildId, change);
    // Put at the end, which keeps the oldest first.
    this.waiting.delete(key);
    this.waiting.set(key, { guildId, userId, game, since });
  }

  private onLeft(guildId: string, userId: string): void {
    this.forgetInMemory(guildId, userId);
    this.leavers.push({ guildId, userId });
  }

  private forgetInMemory(guildId: string, userId: string): void {
    const key = personKey(guildId, userId);
    for (const gameId of this.seen.get(key) ?? []) this.batch.delete(`${key}:${gameId}`);
    this.seen.delete(key);
    this.ready = this.ready.filter((c) => c.userId !== userId || c.guildId !== guildId);
  }

  /** Someone got a tracked role, or lost the last one. */
  private async onRolesChanged(guildId: string, userId: string): Promise<void> {
    try {
      const tracking = (await this.deps.sieve.trackingOf([guildId])).get(guildId);
      if (!tracking) return;
      if (isTracked(tracking, this.deps.members.rolesOf(guildId, userId)) === 'no') {
        this.onLeft(guildId, userId);
        return;
      }
      for (const game of this.deps.presence.gamesOf(guildId, userId)) {
        if (!this.waiting.has(gameKey(guildId, { userId, game }))) {
          this.ready.push({ guildId, userId, game });
        }
      }
    } catch (err) {
      this.deps.logger.warn({ err, guildId }, 'could not act on a role change');
    }
  }

  /**
   * An admin chose other roles. What is stored about people who no longer have one is
   * deleted, and so is anyone Discord doesn't answer about: a count that starts over is
   * better than keeping someone the admin excluded.
   */
  private async onTrackingChanged(guildId: string): Promise<void> {
    try {
      await this.writing;
      const people = await this.deps.activity.peopleIn(guildId);
      const tracking = (await this.deps.sieve.trackingOf([guildId])).get(guildId);
      if (tracking?.kind === 'roles' || tracking?.kind === 'stopped') {
        for (let i = 0; i < people.length; i += LOOKUP_CHUNK) {
          const chunk = people.slice(i, i + LOOKUP_CHUNK);
          const answer =
            tracking.kind === 'roles'
              ? await this.deps.members.lookup(guildId, chunk).catch(() => undefined)
              : undefined;
          for (const userId of chunk) {
            const member = answer?.get(userId);
            if (!member || isTracked(tracking, member.roles) !== 'yes') {
              this.onLeft(guildId, userId);
            }
          }
        }
      }
      this.recheck(guildId);
    } catch (err) {
      this.deps.logger.error({ err, guildId }, 'could not apply a change of tracked roles');
    }
  }

  private wasSeen(guildId: string, userId: string, gameId: number): boolean {
    return this.seen.get(personKey(guildId, userId))?.includes(gameId) ?? false;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}

const toEntry = ({ guildId, gameId, userId, day }: Sighting): ActivityEntry => ({
  guildId,
  gameId,
  userId,
  day,
});

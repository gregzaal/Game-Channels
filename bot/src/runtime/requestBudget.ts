import type { RESTOptions } from 'discord.js';
import { isInteractive } from './requestContext.js';

type MakeRequest = RESTOptions['makeRequest'];

/** Discord's limit for the whole bot, however many processes it runs as. */
export const DISCORD_REQUESTS_PER_SECOND = 50;
/** The part of a process's share that background work leaves alone. */
const RESERVED = 0.2;
/** A little over a second, because requests don't all take equally long to arrive. */
const WINDOW_MS = 1_050;
/** Most turns take less. A longer one is waiting for something, and leaves room for others. */
const TURN_MS = 2_000;

/** Discord doesn't count answers to interactions. */
const UNCOUNTED = /^\/api\/(?:v\d+\/)?(?:interactions|webhooks)(?:\/|$)/;

interface Waiting {
  go: () => void;
}

export interface RequestBudgetStats {
  /** Requests per second this process may send, and how many of them background work may. */
  limit: number;
  background: number;
  /** Requests waiting now. */
  waiting: number;
}

/**
 * Keeps this process within its share of Discord's requests per second.
 *
 * Every REST connection has a counter of its own, and the bot has several, in several
 * processes. So this counts where all requests of the process pass. People's own actions go
 * first and may use the whole share. Background work stops short of it.
 *
 * Waiting here happens inside a server's queue, so background turns call {@link room} before
 * they enter it. That keeps the wait to a moment.
 */
export class RequestBudget {
  readonly limit: number;
  readonly background: number;
  /** When each request of the last second was sent, oldest first. */
  private sent: number[] = [];
  /** Servers whose turns were let in and aren't over. Each may still send something. */
  private readonly running = new Map<string, { turns: number; since: number }>();
  private readonly urgent: Waiting[] = [];
  private readonly others: Waiting[] = [];
  private readonly turns: (Waiting & { guildId: string })[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Until when Discord refuses everything. */
  private pausedUntil = 0;

  /** @param processes how many share the limit */
  constructor(processes = 1, perSecond = DISCORD_REQUESTS_PER_SECOND) {
    this.limit = Math.max(1, Math.floor(perSecond / processes));
    this.background = Math.max(1, Math.floor(this.limit * (1 - RESERVED)));
  }

  get stats(): RequestBudgetStats {
    return {
      limit: this.limit,
      background: this.background,
      waiting: this.urgent.length + this.others.length,
    };
  }

  /** Wraps the function a `REST` instance sends requests with. */
  wrap(send: MakeRequest): MakeRequest {
    return async (url, init) => {
      if (UNCOUNTED.test(new URL(url).pathname)) return send(url, init);
      await this.take(isInteractive(), init.signal ?? undefined);
      const res = await send(url, init);
      if (res.status === 429 && isGlobal(res.headers)) {
        const seconds = Number(res.headers.get('retry-after'));
        if (seconds > 0) this.pausedUntil = Math.max(this.pausedUntil, Date.now() + seconds * 1000);
      }
      return res;
    };
  }

  /**
   * Resolves when background work may start another turn, in the order it was asked. Call the
   * function it gives when that turn is over.
   *
   * A server counts once, since its turns run one after another, and only for a moment. So one
   * that is stuck never holds up the others.
   */
  room(guildId: string): Promise<() => void> {
    return new Promise((resolve) => {
      const go = (): void => {
        const entry = this.running.get(guildId) ?? { turns: 0, since: Date.now() };
        entry.turns += 1;
        this.running.set(guildId, entry);
        resolve(() => {
          entry.turns -= 1;
          if (entry.turns === 0 && this.running.get(guildId) === entry) {
            this.running.delete(guildId);
          }
          this.pump();
        });
      };
      if (this.running.has(guildId)) return go();
      this.turns.push({ guildId, go });
      this.pump();
    });
  }

  /** Resolves when one request may be sent. Rejects if `signal` ends the wait. */
  take(interactive: boolean, signal?: { aborted: boolean } & EventTarget): Promise<void> {
    return new Promise((resolve, reject) => {
      const queue = interactive ? this.urgent : this.others;
      const stop = (): void => {
        const at = queue.indexOf(waiting);
        if (at >= 0) queue.splice(at, 1);
        reject(new DOMException('No request could be sent in time', 'AbortError'));
      };
      const waiting: Waiting = {
        go: () => {
          signal?.removeEventListener('abort', stop);
          resolve();
        },
      };
      if (signal?.aborted) return stop();
      signal?.addEventListener('abort', stop, { once: true });
      queue.push(waiting);
      this.pump();
    });
  }

  private pump(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const now = Date.now();
    this.sent = this.sent.filter((at) => at > now - WINDOW_MS);
    if (now >= this.pausedUntil) {
      while (this.urgent.length > 0 && this.sent.length < this.limit) {
        this.sent.push(now);
        this.urgent.shift()!.go();
      }
      while (this.others.length > 0 && this.sent.length < this.background) {
        this.sent.push(now);
        this.others.shift()!.go();
      }
      for (const [guildId, { since }] of this.running) {
        if (since <= now - TURN_MS) this.running.delete(guildId);
      }
      while (
        this.turns.length > 0 &&
        this.others.length === 0 &&
        (this.running.has(this.turns[0]!.guildId) ||
          this.sent.length + this.running.size < this.background)
      ) {
        this.turns.shift()!.go();
      }
    }
    if (this.urgent.length + this.others.length + this.turns.length === 0) return;
    // The end of a turn calls this as well, which is all there is to wait for if nothing was sent.
    const next = (this.sent[0] ?? now) + WINDOW_MS;
    this.timer = setTimeout(() => this.pump(), Math.max(1, next - now, this.pausedUntil - now));
  }
}

const isGlobal = (headers: { get(name: string): string | null }): boolean =>
  headers.get('x-ratelimit-global') === 'true' || headers.get('x-ratelimit-scope') === 'global';

import type { RESTOptions } from 'discord.js';
import type { Logger } from '@game-channels/core';
import { isInteractive } from './requestContext.js';

type MakeRequest = RESTOptions['makeRequest'];

/** Discord's own window for invalid requests. */
const WINDOW_MS = 10 * 60_000;
/**
 * Where background work stops. Discord blocks the IP address at 10,000 in the window, and
 * other bots may share the address, so this is a tenth of it.
 */
export const INVALID_REQUEST_LIMIT = 1_000;

/**
 * Never held back. An unanswered interaction shows people an error, and the gateway
 * lookup is how a disconnected shard comes back.
 */
const EXEMPT = /^\/api\/(?:v\d+\/)?(?:interactions|webhooks|gateway)(?:\/|$)/;

/** A background request was not sent, because too many recent ones were refused. */
export class BackgroundHaltedError extends Error {
  constructor() {
    super('Background requests are stopped after too many refused by Discord');
    this.name = 'BackgroundHaltedError';
  }
}

export interface BackgroundGateOptions {
  logger: Logger;
  /** Refused responses in the window at which background work stops. */
  limit?: number;
  windowMs?: number;
  now?: () => number;
  /** Called once per warning (at half the limit) and once per stop. */
  report?: (kind: string, message: string, context: Record<string, unknown>) => void;
  /** Called for every response of 401, 403 or 429. */
  onInvalid?: () => void;
}

export interface BackgroundGateStats {
  halted: boolean;
  invalidInWindow: number;
  limit: number;
  /** Background requests not sent since the process started. */
  refused: number;
}

/**
 * Stops background requests before Discord blocks this address.
 *
 * Discord counts responses of 401, 403 and 429 over ten minutes. This counts them where
 * every request passes, and refuses to send background ones once the limit is reached.
 * Requests already in flight count towards the limit until they return, so a burst can't
 * pass it. People's own actions still go through.
 *
 * Work resumes when the window has drained to half the limit, not one below it, or it
 * would stop and start on every request.
 */
export class BackgroundGate {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  /** When each invalid response arrived, oldest first. */
  private invalidAt: number[] = [];
  private inFlight = 0;
  private stopped = false;
  private warned = false;
  private refused = 0;

  constructor(private readonly opts: BackgroundGateOptions) {
    this.limit = opts.limit ?? INVALID_REQUEST_LIMIT;
    this.windowMs = opts.windowMs ?? WINDOW_MS;
    this.now = opts.now ?? (() => performance.now());
  }

  /** Wraps the function a `REST` instance sends requests with. */
  wrap(send: MakeRequest): MakeRequest {
    return async (url, init) => {
      const background = !isInteractive() && !EXEMPT.test(new URL(url).pathname);
      if (background) this.assertOpen();
      if (background) this.inFlight += 1;
      try {
        const res = await send(url, init);
        if (res.status === 401 || res.status === 403 || res.status === 429) this.record();
        return res;
      } finally {
        if (background) this.inFlight -= 1;
      }
    };
  }

  /** For long jobs, to stop between steps instead of failing on the next request. */
  get halted(): boolean {
    this.refresh();
    return this.stopped;
  }

  get stats(): BackgroundGateStats {
    return {
      halted: this.halted,
      invalidInWindow: this.invalidAt.length,
      limit: this.limit,
      refused: this.refused,
    };
  }

  private assertOpen(): void {
    this.refresh();
    if (!this.stopped && this.invalidAt.length + this.inFlight < this.limit) return;
    this.refused += 1;
    throw new BackgroundHaltedError();
  }

  private record(): void {
    this.invalidAt.push(this.now());
    this.refresh();
    const count = this.invalidAt.length;
    if (count >= this.limit && !this.stopped) {
      this.stopped = true;
      this.opts.logger.error({ count }, 'too many invalid requests, background work stopped');
      this.opts.report?.(
        'rest.background_halted',
        'Discord refused too many requests, so background work has stopped for now',
        { invalidRequests: count, limit: this.limit },
      );
    } else if (count >= this.limit / 2 && !this.warned) {
      this.warned = true;
      this.opts.report?.(
        'rest.invalid_requests',
        'Discord is refusing many requests, and background work stops if it continues',
        { invalidRequests: count, limit: this.limit },
      );
    }
    this.opts.onInvalid?.();
  }

  private refresh(): void {
    const cutoff = this.now() - this.windowMs;
    let expired = 0;
    while (expired < this.invalidAt.length && this.invalidAt[expired]! <= cutoff) expired += 1;
    if (expired > 0) this.invalidAt = this.invalidAt.slice(expired);
    if (this.invalidAt.length >= this.limit / 2) return;
    this.warned = false;
    if (this.stopped) {
      this.stopped = false;
      this.opts.logger.info('invalid requests have fallen, background work resumed');
    }
  }
}

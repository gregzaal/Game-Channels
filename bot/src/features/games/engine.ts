import type { OperationKind, OperationRow } from '@game-channels/core';
import { DiscordAPIError, HTTPError, RateLimitError } from 'discord.js';
import { BackgroundHaltedError } from '../../runtime/backgroundGate.js';
import type { GamesContext } from './context.js';

/** What one step came to. Domain rows are already saved when a runner returns it. */
export type StepResult =
  | { kind: 'next'; step: string; payload: Record<string, unknown> }
  | { kind: 'done' }
  /** Not needed any more. */
  | { kind: 'cancelled'; reason: string }
  /** Can't work, however often it is tried. */
  | { kind: 'failed'; reason: string }
  /** Nothing is wrong with the operation. Tried again after `ms`, or when woken. */
  | { kind: 'wait'; reason: string; ms: number };

export interface OperationRunner {
  /**
   * Runs the operation's current step. The process may have stopped anywhere in it before,
   * so it must first look for what an earlier try left behind.
   */
  run(op: OperationRow): Promise<StepResult>;
  /** Called before the operation is saved as failed. May run twice. */
  onFailed(op: OperationRow, reason: string): Promise<void>;
}

/** Waits after a failure that counts. One more failure after the last ends the operation. */
const RETRY_MS = [5_000, 30_000, 120_000];
const OUTAGE_MS = [5_000, 30_000, 120_000, 600_000];

/** Discord or the network is at fault, so trying again later is right however long it takes. */
export function isOutage(err: unknown): boolean {
  if (err instanceof DiscordAPIError) return err.status >= 500 || err.status === 429;
  if (err instanceof HTTPError || err instanceof RateLimitError) return true;
  if (err instanceof BackgroundHaltedError) return true;
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  return (
    err.name === 'AbortError' ||
    err.name === 'TimeoutError' ||
    (typeof code === 'string' && /^(ECONN|ENOTFOUND|EAI_|ETIMEDOUT|EPIPE|UND_ERR)/.test(code))
  );
}

interface GuildState {
  /** A turn is queued or running. */
  busy: boolean;
  /** Woken during a turn. */
  again: boolean;
  cancelTimer?: () => void;
  outages: number;
}

/**
 * Runs each server's operations, one at a time and oldest first, one step per turn of the
 * server's queue. So a member's button press waits for one step and never for a whole
 * switch-on.
 *
 * Everything about an operation is in its row, and this only keeps timers in memory. After a
 * restart, {@link wake} is all it takes to go on.
 */
export class OperationEngine {
  private readonly guilds = new Map<string, GuildState>();
  private readonly runners = new Map<OperationKind, OperationRunner>();
  private readonly finished = new Set<(op: OperationRow, ok: boolean) => void>();

  constructor(private readonly ctx: GamesContext) {}

  register(kind: OperationKind, runner: OperationRunner): void {
    this.runners.set(kind, runner);
  }

  /** Called in the queue turn that finished it, for progress. Lost in a restart. */
  onFinished(listener: (op: OperationRow, ok: boolean) => void): void {
    this.finished.add(listener);
  }

  /** Servers with an operation that is running or waiting to go on. */
  get active(): number {
    return this.guilds.size;
  }

  /** Looks for work now. Call it after recording an operation, and whenever a wait may be over. */
  wake(guildId: string): void {
    const state = this.guilds.get(guildId) ?? { busy: false, again: false, outages: 0 };
    this.guilds.set(guildId, state);
    state.cancelTimer?.();
    delete state.cancelTimer;
    if (state.busy) {
      state.again = true;
      return;
    }
    state.busy = true;
    void this.ctx.track(this.go(guildId, state));
  }

  private async go(guildId: string, state: GuildState): Promise<void> {
    state.again = false;
    // Undefined when the queue refused the turn, for example while its breaker is open.
    const waitMs =
      (await this.ctx.run(guildId, 'operation step', () => this.turn(guildId, state))) ?? 60_000;
    state.busy = false;
    if (waitMs === 0 || state.again) this.wake(guildId);
    else if (waitMs === Infinity) this.guilds.delete(guildId);
    else state.cancelTimer = this.ctx.later(waitMs, () => this.wake(guildId));
  }

  /** Runs one step. Returns how long to wait before the next, or Infinity when idle. */
  private async turn(guildId: string, state: GuildState): Promise<number> {
    const { operations, logger } = this.ctx.deps;
    let op: OperationRow | undefined;
    try {
      [op] = await operations.running(guildId);
      if (!op) return Infinity;
      if ((await this.ctx.policy()).paused) return 60_000;
      const runner = this.runners.get(op.kind);
      const result: StepResult = runner
        ? await runner.run(op)
        : { kind: 'failed', reason: `nothing runs ${op.kind}` };
      state.outages = 0;
      switch (result.kind) {
        case 'next':
          await operations.advance(op.id, result.step, result.payload);
          return 0;
        case 'wait':
          logger.info({ guildId, operation: op.id, reason: result.reason }, 'operation is waiting');
          return result.ms;
        case 'done':
          await operations.finish(op.id, 'done');
          this.announce(op, true);
          return 0;
        case 'cancelled':
          await operations.finish(op.id, 'cancelled', { error: result.reason });
          this.announce(op, false);
          return 0;
        case 'failed':
          await this.fail(op, result.reason);
          return 0;
      }
    } catch (err) {
      return this.recover(guildId, state, op, err);
    }
  }

  private async recover(
    guildId: string,
    state: GuildState,
    op: OperationRow | undefined,
    err: unknown,
  ): Promise<number> {
    const { operations, logger } = this.ctx.deps;
    const details = { err, guildId, operation: op?.id, kind: op?.kind, step: op?.step };
    if (!op || isOutage(err)) {
      const ms = OUTAGE_MS[Math.min(state.outages++, OUTAGE_MS.length - 1)]!;
      logger.warn({ ...details, ms }, 'operation step interrupted, trying again');
      return ms;
    }
    try {
      const reason = err instanceof Error ? err.message : String(err);
      const attempts = await operations.recordFailure(op.id, reason.slice(0, 500));
      const ms = RETRY_MS[attempts - 1];
      logger.error({ ...details, attempts }, 'operation step failed');
      if (ms !== undefined) return ms;
      await this.fail(op, reason.slice(0, 500));
      return 0;
    } catch (saveErr) {
      logger.error({ ...details, saveErr }, 'could not record a failed step');
      return OUTAGE_MS[1]!;
    }
  }

  private async fail(op: OperationRow, reason: string): Promise<void> {
    await this.runners.get(op.kind)?.onFailed(op, reason);
    await this.ctx.deps.operations.finish(op.id, 'failed', { error: reason });
    this.announce(op, false);
  }

  private announce(op: OperationRow, ok: boolean): void {
    for (const listener of this.finished) {
      try {
        listener(op, ok);
      } catch (err) {
        this.ctx.deps.logger.error({ err, guildId: op.guildId }, 'an operation listener failed');
      }
    }
  }
}

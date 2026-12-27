import { LIMIT_FLAG_DEFAULTS, RUNTIME_FLAGS, type OperationRow } from '@game-channels/core';
import { DiscordAPIError } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { fakeLogger } from '../../runtime/testUtils.js';
import { GamesContext, readPolicy, type GamesDeps } from './context.js';
import { OperationEngine, type OperationRunner, type StepResult } from './engine.js';
import { isOutage } from './outage.js';

describe('isOutage', () => {
  const api = (status: number): Error =>
    new DiscordAPIError({ code: 0, message: 'x' }, 0, status, 'GET', '', {});

  it('blames Discord or the network for what they cause', () => {
    const reset = Object.assign(new Error('x'), { code: 'ECONNRESET' });
    const timeout = Object.assign(new Error('x'), { name: 'AbortError' });
    for (const err of [api(503), api(429), reset, timeout]) expect(isOutage(err)).toBe(true);
  });

  it.each([
    ['57P01', 'terminating connection due to administrator command'],
    ['57P03', 'the database system is starting up'],
    ['53300', 'sorry, too many clients already'],
    ['08006', 'connection failure'],
    [undefined, 'Connection terminated unexpectedly'],
    [undefined, 'timeout exceeded when trying to connect'],
  ])('blames the database when it is away (%s, %s)', (code, message) => {
    const err = Object.assign(new Error(message), code ? { code } : {});
    expect(isOutage(err)).toBe(true);
    expect(isOutage(new Error('Failed query', { cause: err }))).toBe(true);
  });

  it('blames the bot for a query that can not work', () => {
    const unique = Object.assign(new Error('duplicate key'), { code: '23505' });
    expect(isOutage(unique)).toBe(false);
  });

  it('blames the bot for the rest', () => {
    for (const err of [api(400), new Error('x'), 'x']) expect(isOutage(err)).toBe(false);
  });
});

describe('OperationEngine', () => {
  const op = (id: string, guildGameId: number, step = 'a'): OperationRow =>
    ({ id, guildGameId, step, guildId: '1', kind: 'archive', payload: {}, attempts: 0 }) as never;

  /** Runs whatever `run` says until nothing is left, or for a day. */
  const start = (rows: OperationRow[], runner: Partial<OperationRunner>) => {
    let now = 1_000_000;
    let timers: { at: number; fn: () => void }[] = [];
    const ended: string[] = [];
    const alerts: string[] = [];
    const abandoned: string[] = [];
    const ctx = new GamesContext({
      operations: {
        running: async () => rows.map((r) => ({ ...r })),
        advance: async (id: string, step: string) => {
          Object.assign(rows.find((r) => r.id === id)!, { step, attempts: 0 });
        },
        recordFailure: async (id: string) => (rows.find((r) => r.id === id)!.attempts += 1),
        finish: async (id: string, state: string) => {
          rows.splice(
            rows.findIndex((r) => r.id === id),
            1,
          );
          ended.push(`${id} ${state}`);
          return true;
        },
      },
      flags: { getAll: async () => ({}) },
      discord: { cooldownMs: () => 0 },
      dispatcher: { dispatch: (_: string, __: string, task: () => Promise<unknown>) => task() },
      report: (kind: string) => void alerts.push(kind),
      logger: fakeLogger(),
      now: () => new Date(now),
      schedule: (ms: number, fn: () => void) => {
        const timer = { at: now + ms, fn };
        timers.push(timer);
        return () => (timers = timers.filter((t) => t !== timer));
      },
    } as unknown as GamesDeps);
    const engine = new OperationEngine(ctx, async (o) => void abandoned.push(o.id));
    engine.register('archive', {
      run: () => Promise.resolve({ kind: 'done' }),
      onFailed: () => Promise.resolve(),
      ...runner,
    });
    const pass = async (ms: number): Promise<void> => {
      const until = now + ms;
      await ctx.settled();
      for (;;) {
        const next = timers.sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > until) break;
        timers.shift();
        now = next.at;
        next.fn();
        await ctx.settled();
      }
      now = until;
    };
    engine.wake('1');
    return { ended, alerts, abandoned, pass };
  };

  it('ends an operation that can not even be ended properly, and goes on', async () => {
    const broken = async (o: OperationRow): Promise<StepResult> => {
      if (o.id === 'bad') throw new Error('unreadable');
      return { kind: 'done' };
    };
    const onFailed = (): Promise<never> => Promise.reject(new Error('unreadable'));
    const run = start([op('bad', 1), op('good', 2)], { run: broken, onFailed });
    await run.pass(10 * 60_000);
    expect(run.ended).toEqual(['bad failed', 'good done']);
    expect(run.abandoned).toEqual(['bad']);
    expect(run.alerts).toEqual(['operation.failed']);
  });

  it('never gives up because of an outage', async () => {
    const away = Object.assign(new Error('x'), { code: '57P01' });
    let isAway = true;
    const run = start([op('one', 1)], {
      run: () => (isAway ? Promise.reject(away) : Promise.resolve({ kind: 'done' })),
    });
    await run.pass(24 * 3_600_000);
    expect(run.ended).toEqual([]);
    isAway = false;
    await run.pass(600_000);
    expect(run.ended).toEqual(['one done']);
    expect(run.alerts).toEqual([]);
  });

  it('goes on with other games while one waits aside, and never with its own', async () => {
    let open = false;
    const run = start([op('wait', 1), op('same game', 1), op('other', 2)], {
      run: async (o) =>
        o.id === 'wait' && !open
          ? { kind: 'wait', reason: 'not now', ms: 15_000, aside: true }
          : { kind: 'done' },
    });
    await run.pass(60_000);
    expect(run.ended).toEqual(['other done']);
    open = true;
    await run.pass(15_000);
    expect(run.ended).toEqual(['other done', 'wait done', 'same game done']);
  });

  it('holds up everything while one waits otherwise', async () => {
    const run = start([op('wait', 1), op('other', 2)], {
      run: async (o) =>
        o.id === 'wait' ? { kind: 'wait', reason: 'no', ms: 15_000 } : { kind: 'done' },
    });
    await run.pass(60_000);
    expect(run.ended).toEqual([]);
  });
});

describe('readPolicy', () => {
  it('uses limits from the flags when they work together', () => {
    const flags = { [RUNTIME_FLAGS.GLOBAL_PAUSE]: true, [RUNTIME_FLAGS.DIRECT_MAX]: 800 };
    expect(readPolicy(flags, fakeLogger())).toEqual({
      paused: true,
      hold: false,
      noDailyPass: false,
      keepUnused: false,
      keepArchives: false,
      noSorting: false,
      plain: false,
      limits: { ...LIMIT_FLAG_DEFAULTS, directMax: 800 },
    });
  });

  it('uses the defaults for all of them when they do not', () => {
    const flags = { [RUNTIME_FLAGS.DIRECT_MAX]: 5 };
    expect(readPolicy(flags, fakeLogger()).limits).toEqual(LIMIT_FLAG_DEFAULTS);
  });
});

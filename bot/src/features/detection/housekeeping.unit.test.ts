import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Housekeeping } from './housekeeping.js';

const HOUR = 60 * 60_000;

/** What it deletes is tested with the repositories. This is that it goes on asking for it. */
describe('housekeeping', () => {
  beforeEach(() => void vi.useFakeTimers({ now: new Date('2026-05-10T12:00:00Z') }));
  afterEach(() => void vi.useRealTimers());

  it('deletes old data soon after the start and then every 6 hours', async () => {
    let last = -Infinity;
    const purge = vi.fn(async () => 0);
    const logger = { info: vi.fn(), error: vi.fn() };
    const housekeeping = new Housekeeping({
      runs: {
        reserveRun: async (_job: string, spacingMs: number) => {
          if (Date.now() - last < spacingMs) return { ok: false as const };
          last = Date.now();
          return { ok: true as const };
        },
      } as never,
      activity: { purge },
      requests: { purge: async () => 0 },
      messageDays: { purge: async () => 0 },
      catalogue: { deleteUnusedObserved: async () => 0 },
      instanceId: 'test',
      logger: logger as never,
    });
    housekeeping.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(purge).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(purge).toHaveBeenCalledTimes(5);
    await housekeeping.stop();
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(purge).toHaveBeenCalledTimes(5);
    expect(logger.error).not.toHaveBeenCalled();
  });
});

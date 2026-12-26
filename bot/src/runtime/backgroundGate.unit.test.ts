import { REST, Routes } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { BackgroundGate, BackgroundHaltedError } from './backgroundGate.js';
import { GuildDispatcher } from './dispatcher.js';
import { runBackground, runInteractive } from './requestContext.js';
import { fakeLogger } from './testUtils.js';

const GUILD = '100000000000000001';

/** A real discord.js REST client whose network answers 403 to everything. */
function forbiddenRest(options: { now?: () => number; limit?: number } = {}) {
  const sent: string[] = [];
  const report = vi.fn();
  const gate = new BackgroundGate({ logger: fakeLogger(), report, ...options });
  const rest = new REST({
    globalRequestsPerSecond: 1_000_000,
    makeRequest: gate.wrap(async (url) => {
      sent.push(url);
      await Promise.resolve();
      return new Response(JSON.stringify({ code: 50013, message: 'Missing Permissions' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }) as never;
    }),
  }).setToken('test');
  return { gate, rest, sent, report };
}

const editChannel = (rest: REST, n: number): Promise<unknown> =>
  rest.patch(Routes.channel(String(200000000000000000n + BigInt(n))), { body: {} });

describe('BackgroundGate against a Discord that only answers 403', () => {
  it('stops background work at exactly 1,000 and still sends what people ask for', async () => {
    const { gate, rest, sent, report } = forbiddenRest();

    const results = await Promise.allSettled(
      Array.from({ length: 1_500 }, (_, n) => editChannel(rest, n)),
    );
    expect(sent).toHaveLength(1_000);
    const halted = results.filter(
      (r) => r.status === 'rejected' && r.reason instanceof BackgroundHaltedError,
    );
    expect(halted).toHaveLength(500);
    expect(gate.halted).toBe(true);

    // Nothing further leaves in the background.
    await expect(editChannel(rest, 1)).rejects.toBeInstanceOf(BackgroundHaltedError);
    expect(sent).toHaveLength(1_000);

    // A person's action, an interaction reply and the gateway lookup all do.
    await expect(runInteractive(() => editChannel(rest, 2))).rejects.toMatchObject({ code: 50013 });
    await expect(
      rest.post(Routes.interactionCallback('300000000000000000', 'token'), { body: {} }),
    ).rejects.toMatchObject({ code: 50013 });
    await expect(rest.get(Routes.gatewayBot())).rejects.toMatchObject({ code: 50013 });
    expect(sent).toHaveLength(1_003);

    expect(report.mock.calls.map((c) => c[0])).toEqual([
      'rest.invalid_requests',
      'rest.background_halted',
    ]);
  });

  it('resumes once the ten-minute window has drained', async () => {
    let now = 0;
    const { gate, rest, sent } = forbiddenRest({ now: () => now, limit: 10 });
    await Promise.allSettled(Array.from({ length: 20 }, (_, n) => editChannel(rest, n)));
    expect(sent).toHaveLength(10);

    now = 10 * 60_000 - 1;
    expect(gate.halted).toBe(true);
    now = 10 * 60_000;
    expect(gate.halted).toBe(false);
    await expect(editChannel(rest, 1)).rejects.toMatchObject({ code: 50013 });
    expect(sent).toHaveLength(11);
  });

  it('stays stopped until the window falls to half the limit', async () => {
    let now = 0;
    const { gate, rest } = forbiddenRest({ now: () => now, limit: 10 });
    for (let n = 0; n < 10; n += 1) {
      now = n * 1_000;
      await editChannel(rest, n).catch(() => undefined);
    }
    now = 10 * 60_000 + 4_000; // 5 left
    expect(gate.halted).toBe(true);
    now = 10 * 60_000 + 5_000; // 4 left
    expect(gate.halted).toBe(false);
  });
});

describe('request context and the guild queue', () => {
  it('treats queued work as background even when an interaction started the queue', async () => {
    const { rest, sent } = forbiddenRest({ limit: 1 });
    await editChannel(rest, 1).catch(() => undefined);
    expect(sent).toHaveLength(1);

    const dispatcher = new GuildDispatcher({ logger: fakeLogger() });
    await runInteractive(async () => {
      await expect(
        dispatcher.dispatch(GUILD, 'background', () => editChannel(rest, 2)),
      ).rejects.toBeInstanceOf(BackgroundHaltedError);
      await expect(runBackground(() => editChannel(rest, 3))).rejects.toBeInstanceOf(
        BackgroundHaltedError,
      );
    });
    expect(sent).toHaveLength(1);
  });

  it('does not trip a server breaker, because the server did nothing wrong', async () => {
    const dispatcher = new GuildDispatcher({ logger: fakeLogger() });
    for (let n = 0; n < 20; n += 1) {
      await dispatcher
        .dispatch(GUILD, 'background', () => Promise.reject(new BackgroundHaltedError()))
        .catch(() => undefined);
    }
    expect(dispatcher.trippedCount()).toBe(0);
    await expect(dispatcher.dispatch(GUILD, 'next', () => Promise.resolve('ran'))).resolves.toBe(
      'ran',
    );
  });
});

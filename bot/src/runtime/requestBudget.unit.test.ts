import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestBudget } from './requestBudget.js';
import { runInteractive } from './requestContext.js';

type Send = Parameters<RequestBudget['wrap']>[0];
const URL_OF = (path: string): string => `https://discord.com/api/v10${path}`;

function connect(budget: RequestBudget, answer: () => Response = () => new Response(null)) {
  const sent: { at: number; path: string }[] = [];
  const send = budget.wrap((async (url: string) => {
    sent.push({ at: Date.now(), path: new URL(url).pathname.replace('/api/v10', '') });
    return answer();
  }) as unknown as Send);
  const request = (path: string, signal?: AbortSignal) =>
    send(URL_OF(path), { method: 'PUT', ...(signal ? { signal } : {}) } as never);
  return { sent, request };
}
/** The most that were sent within any second. */
const busiest = (sent: { at: number }[]): number =>
  Math.max(...sent.map(({ at }) => sent.filter((s) => s.at >= at && s.at < at + 1_000).length));

beforeEach(
  () => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] }),
);
afterEach(() => void vi.useRealTimers());

describe('RequestBudget', () => {
  it("shares Discord's limit between the processes", () => {
    expect(new RequestBudget().stats).toMatchObject({ limit: 50, background: 40 });
    expect(new RequestBudget(2).stats).toMatchObject({ limit: 25, background: 20 });
    expect(new RequestBudget(80).stats).toMatchObject({ limit: 1, background: 1 });
  });

  it('counts all connections of a process together', async () => {
    const budget = new RequestBudget(2);
    const [one, two] = [connect(budget), connect(budget)];
    const all = Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        [one, two].map((c) => c.request(`/channels/${i}`)),
      ).flat(),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await all;
    const sent = [...one.sent, ...two.sent];
    expect(sent).toHaveLength(100);
    expect(busiest(sent)).toBe(20);
  });

  it("lets a person's action past any amount of background work", async () => {
    const budget = new RequestBudget(2);
    const { sent, request } = connect(budget);
    for (let i = 0; i < 100; i++) void request('/background');
    await vi.advanceTimersByTimeAsync(0);
    const asked = Date.now();
    await runInteractive(() => Promise.all([1, 2, 3, 4, 5].map(() => request('/person'))));
    expect(sent.filter((s) => s.path === '/person').map((s) => s.at)).toEqual(
      Array.from({ length: 5 }, () => asked),
    );
    expect(busiest(sent)).toBe(25);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(busiest(sent)).toBeLessThanOrEqual(25);
  });

  it.each([1, 2, 50])(
    'still does a tenth for background work while people use everything (%i processes)',
    async (processes) => {
      const budget = new RequestBudget(processes);
      const { sent, request } = connect(budget);
      const { limit } = budget;
      let turns = 0;
      const again = async (): Promise<void> => {
        for (;;) {
          const end = await budget.room(`${turns}`);
          turns += 1;
          await request('/background');
          end();
        }
      };
      void again();
      for (let second = 0; second < 120; second++) {
        for (let i = 0; i < limit * 2; i++) void runInteractive(() => request('/person'));
        await vi.advanceTimersByTimeAsync(1_000);
      }
      const background = sent.filter((s) => s.path === '/background').length;
      expect(background).toBeGreaterThan(sent.length * 0.05);
      expect(background).toBeLessThanOrEqual(sent.length * 0.11);
      expect(busiest(sent)).toBeLessThanOrEqual(limit);
    },
  );

  it.each([-3_600_000, 3_600_000])('does not mind the clock being set (%i ms)', async (step) => {
    const budget = new RequestBudget(50);
    const { sent, request } = connect(budget);
    await request('/one');
    vi.setSystemTime(Date.now() + step);
    const next = [runInteractive(() => request('/two')), request('/three')];
    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all(next);
    expect(sent).toHaveLength(3);
  });

  it('never leaks a place, in whatever order turns end', async () => {
    const budget = new RequestBudget(10);
    const ends: (() => void)[] = [];
    for (let i = 0; i < 200; i++) void budget.room(`${i % 30}`).then((end) => ends.push(end));
    for (let i = 0; i < 300; i++) {
      await vi.advanceTimersByTimeAsync((i * 37) % 700);
      const [end] = ends.splice((i * 7) % Math.max(1, ends.length), 1);
      end?.();
    }
    await vi.advanceTimersByTimeAsync(10_000);
    let entered = 0;
    for (let i = 0; i < budget.background; i++) void budget.room(`x${i}`).then(() => entered++);
    await vi.advanceTimersByTimeAsync(0);
    expect(entered).toBe(budget.background);
  });

  it('never holds an answer to an interaction', async () => {
    const budget = new RequestBudget(50);
    const { sent, request } = connect(budget);
    await Promise.all([1, 2, 3].map((n) => request(`/interactions/${n}/token/callback`)));
    await request('/webhooks/1/token/messages/@original');
    expect(sent).toHaveLength(4);
  });

  it('gives up a request that ran out of time, and never sends it', async () => {
    const budget = new RequestBudget(50);
    const { sent, request } = connect(budget);
    await request('/first');
    const controller = new AbortController();
    const late = request('/late', controller.signal);
    controller.abort();
    await expect(late).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent.map((s) => s.path)).toEqual(['/first']);
  });

  it('lets turns in only while their requests would not have to wait', async () => {
    const budget = new RequestBudget(5); // 10, and 8 for background work
    const { request } = connect(budget);
    const ends: (() => void)[] = [];
    for (let i = 0; i < 12; i++) void budget.room(`${i}`).then((end) => ends.push(end));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(ends).toHaveLength(8);
    // More for a server that is in already makes no difference.
    expect(await budget.room('0')).toBeTypeOf('function');
    // Turns that send nothing make room at once.
    ends.forEach((end) => end());
    await vi.advanceTimersByTimeAsync(0);
    expect(ends).toHaveLength(12);
    ends.slice(8).forEach((end) => end());

    for (let i = 0; i < 12; i++) void request('/background');
    let entered = false;
    void budget.room('x').then(() => (entered = true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(entered).toBe(false);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(entered).toBe(true);
  });

  it('does not let servers that are stuck keep the others out', async () => {
    const budget = new RequestBudget(5);
    for (let i = 0; i < 8; i++) for (let turn = 0; turn < 20; turn++) void budget.room(`${i}`);
    let entered = false;
    void budget.room('other').then(() => (entered = true));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(entered).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(entered).toBe(true);
  });

  it('stops every connection when Discord says the whole bot is too fast', async () => {
    const budget = new RequestBudget();
    const headers = { 'retry-after': '3', 'x-ratelimit-global': 'true' };
    const limited = connect(budget, () => new Response(null, { status: 429, headers }));
    const other = connect(budget);
    await limited.request('/one');
    void other.request('/two');
    await vi.advanceTimersByTimeAsync(2_900);
    expect(other.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(other.sent).toHaveLength(1);
  });
});

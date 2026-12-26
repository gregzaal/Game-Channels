import { describe, expect, it, vi } from 'vitest';
import { guardChanges, NotServingError } from './leaseGuard.js';
import { runForOperator } from './requestContext.js';

describe('guardChanges', () => {
  const state = { mine: false };
  const send = vi.fn(async () => new Response(null));
  const guarded = guardChanges(() => state.mine, send as never);
  const request = (method: string, path: string) =>
    guarded(`https://discord.com/api/v10${path}`, { method } as never);

  it('refuses changes, and only changes, once the shards may be gone', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await expect(request(method, '/channels/1')).rejects.toBeInstanceOf(NotServingError);
    }
    expect(send).not.toHaveBeenCalled();
    await request('GET', '/channels/1');
    await request('POST', '/interactions/1/token/callback');
    await request('PATCH', '/webhooks/1/token/messages/@original');
    // Or nobody would hear that the shards are gone.
    await runForOperator(() => request('POST', '/channels/1/messages'));
    expect(send).toHaveBeenCalledTimes(4);
    state.mine = true;
    await request('POST', '/channels/1');
    expect(send).toHaveBeenCalledTimes(5);
  });
});

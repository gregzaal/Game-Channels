import { LIMIT_FLAG_DEFAULTS, RUNTIME_FLAGS } from '@game-channels/core';
import { DiscordAPIError } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { fakeLogger } from '../../runtime/testUtils.js';
import { readPolicy } from './context.js';
import { isOutage } from './outage.js';

describe('isOutage', () => {
  const api = (status: number): Error =>
    new DiscordAPIError({ code: 0, message: 'x' }, 0, status, 'GET', '', {});

  it('blames Discord or the network for what they cause', () => {
    const reset = Object.assign(new Error('x'), { code: 'ECONNRESET' });
    const timeout = Object.assign(new Error('x'), { name: 'AbortError' });
    for (const err of [api(503), api(429), reset, timeout]) expect(isOutage(err)).toBe(true);
  });

  it('blames the bot for the rest', () => {
    for (const err of [api(400), new Error('x'), 'x']) expect(isOutage(err)).toBe(false);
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
      limits: { ...LIMIT_FLAG_DEFAULTS, directMax: 800 },
    });
  });

  it('uses the defaults for all of them when they do not', () => {
    const flags = { [RUNTIME_FLAGS.DIRECT_MAX]: 5 };
    expect(readPolicy(flags, fakeLogger()).limits).toEqual(LIMIT_FLAG_DEFAULTS);
  });
});

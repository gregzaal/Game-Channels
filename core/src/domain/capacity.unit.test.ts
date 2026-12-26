import { describe, expect, it } from 'vitest';
import {
  decideHome,
  nextThreadToMove,
  shouldSuggestArchiveDeletion,
  type SpaceInput,
} from './capacity.js';
import { limitsProblem } from './limits.js';
import { LIMIT_FLAG_DEFAULTS } from './runtimeFlags.js';

const limits = LIMIT_FLAG_DEFAULTS;

describe('limitsProblem', () => {
  it('accepts the defaults', () => {
    expect(limitsProblem(limits)).toBeNull();
  });

  it.each([
    { rolePromoteAt: 1.5 },
    { roleReserve: -1 },
    { roleDemoteBelow: 90 },
    { rolePromoteAt: 850 },
    { directMax: 700 },
    { directMax: 1000 },
    { roleReserve: 250 },
    { channelsBelow: 480 },
    { threadsFrom: 501 },
  ])('refuses %j', (over) => {
    expect(limitsProblem({ ...limits, ...over })).toEqual(expect.any(String));
  });
});

describe('decideHome', () => {
  const home = (channels: number, over: Partial<SpaceInput> = {}) =>
    decideHome({
      channels,
      needed: 1,
      canUseThreads: true,
      hasDirectory: true,
      limits,
      ...over,
    });

  it('uses channels up to 480 and threads from there', () => {
    expect(home(0)).toEqual({ home: 'channel' });
    expect(home(479)).toEqual({ home: 'channel' });
    expect(home(480)).toEqual({ home: 'thread' });
    expect(home(500)).toEqual({ home: 'thread' });
  });

  it('counts the category a channel may need', () => {
    expect(home(478, { needed: 2 })).toEqual({ home: 'channel' });
    expect(home(479, { needed: 2 })).toEqual({ home: 'thread' });
  });

  it('says what stands in the way of a thread, only when one is needed', () => {
    expect(home(480, { canUseThreads: false })).toEqual({
      home: 'blocked',
      reason: 'no_thread_permission',
    });
    expect(home(480, { hasDirectory: false })).toEqual({
      home: 'blocked',
      reason: 'no_directory',
    });
    expect(home(100, { canUseThreads: false, hasDirectory: false })).toEqual({
      home: 'channel',
    });
  });
});

describe('nextThreadToMove', () => {
  const threads = [
    { guildGameId: 1, members: 40, players: 5 },
    { guildGameId: 2, members: 10, players: 9 },
    { guildGameId: 3, members: 50, players: 9 },
  ];

  it('waits until there are fewer than 475 channels', () => {
    expect(nextThreadToMove(480, threads, limits)).toBeNull();
    expect(nextThreadToMove(475, threads, limits)).toBeNull();
    expect(nextThreadToMove(474, threads, limits)?.guildGameId).toBe(3);
    expect(nextThreadToMove(474, [], limits)).toBeNull();
  });

  it('puts a thread that is nearly full first', () => {
    const full = { guildGameId: 4, members: 990, players: 1 };
    expect(nextThreadToMove(100, [...threads, full], limits)?.guildGameId).toBe(4);
  });

  it('is stable for equals', () => {
    const same = [
      { guildGameId: 8, members: 1, players: 1 },
      { guildGameId: 7, members: 1, players: 1 },
    ];
    expect(nextThreadToMove(100, same, limits)?.guildGameId).toBe(7);
  });
});

describe('shouldSuggestArchiveDeletion', () => {
  const input = {
    channels: 480,
    archived: 300,
    active: 150,
    deleteArchivedAfterDays: null,
    limits,
  };

  it('speaks up only when archives are what fills the server', () => {
    expect(shouldSuggestArchiveDeletion(input)).toBe(true);
    expect(shouldSuggestArchiveDeletion({ ...input, channels: 479 })).toBe(false);
    expect(shouldSuggestArchiveDeletion({ ...input, archived: 150 })).toBe(false);
    expect(shouldSuggestArchiveDeletion({ ...input, deleteArchivedAfterDays: 365 })).toBe(false);
  });
});

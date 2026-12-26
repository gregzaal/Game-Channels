import { DiscordAPIError, PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { INVITE_PERMISSIONS } from '../../discord/permissions.js';
import { failureOf, findLost, missingEssentials, type ChannelInfo } from './discordActions.js';

const refusal = (code: number, status: number, errors?: unknown): DiscordAPIError =>
  new DiscordAPIError(
    { code, message: 'x', ...(errors ? { errors } : {}) } as never,
    code,
    status,
    'PATCH',
    'https://discord.test',
    {},
  );

describe('failureOf', () => {
  it.each([
    [10003, 404, { kind: 'missing' }],
    [50001, 403, { kind: 'forbidden' }],
    [50013, 403, { kind: 'forbidden' }],
    [30013, 400, { kind: 'limit', limit: 'channels' }],
    [30060, 400, { kind: 'limit', limit: 'overwrites' }],
    [10009, 404, { kind: 'unknown_member' }],
  ])('reads %i', (code, status, failure) => {
    expect(failureOf(refusal(code, status))).toEqual(failure);
  });

  it('tells a full category from a full server and from a mistake', () => {
    const errors = {
      parent_id: { _errors: [{ code: 'CHANNEL_PARENT_MAX_CHANNELS', message: '' }] },
    };
    expect(failureOf(refusal(50035, 400, errors))).toEqual({ kind: 'limit', limit: 'category' });
    expect(failureOf(refusal(50035, 400))).toBeUndefined();
  });

  it('leaves outages and other errors to be thrown', () => {
    expect(failureOf(refusal(0, 503))).toBeUndefined();
    expect(failureOf(new Error('socket'))).toBeUndefined();
  });
});

describe('findLost', () => {
  const at = (date: string, n = 0n): string =>
    (((BigInt(Date.parse(date)) - 1_420_070_400_000n) << 22n) + n).toString();
  const own = { id: '2', type: 1, allow: 1024n, deny: 0n } as const;
  const channel = (over: Partial<ChannelInfo>): ChannelInfo => ({
    id: at('2026-01-02'),
    kind: 'text',
    name: 'rust',
    parentId: null,
    position: 0,
    overwrites: [own],
    hidden: false,
    lastMessageId: null,
    ...over,
  });
  const find = (channels: ChannelInfo[], taken: string[] = []) =>
    findLost(channels, {
      name: 'rust',
      createdAfter: new Date('2026-01-01'),
      overwrites: [own],
      taken: new Set(taken),
    });

  it('finds the channel an interrupted create made', () => {
    expect(find([channel({ name: 'other' }), channel({})])).toMatchObject({ name: 'rust' });
  });

  it("never takes a channel that is older, someone else's, or used already", () => {
    expect(find([channel({ id: at('2025-12-01') })])).toBeUndefined();
    expect(find([channel({ overwrites: [] })])).toBeUndefined();
    expect(find([channel({ kind: 'category' })])).toBeUndefined();
    expect(find([channel({})], [at('2026-01-02')])).toBeUndefined();
  });
});

describe('missingEssentials', () => {
  it('names what is needed, and not what only threads and archives need', () => {
    expect(missingEssentials(INVITE_PERMISSIONS)).toEqual([]);
    expect(missingEssentials(INVITE_PERMISSIONS & ~PermissionFlagsBits.ManageThreads)).toEqual([]);
    expect(missingEssentials(INVITE_PERMISSIONS & ~PermissionFlagsBits.ManageRoles)).toEqual([
      'Manage Roles',
    ]);
    expect(missingEssentials(PermissionFlagsBits.Administrator)).toEqual([]);
  });
});

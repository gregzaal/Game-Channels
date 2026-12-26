import { describe, expect, it } from 'vitest';
import {
  decideAutoJoin,
  isTracked,
  isWelcomed,
  resolveTracking,
  type AutoJoinInput,
} from './eligibility.js';

describe('resolveTracking', () => {
  it('tracks everyone when no role was chosen', () => {
    expect(resolveTracking([], new Set())).toEqual({ kind: 'everyone' });
  });

  it('keeps the chosen roles that still exist', () => {
    expect(resolveTracking(['a', 'b'], new Set(['b', 'c']))).toEqual({
      kind: 'roles',
      roleIds: new Set(['b']),
    });
  });

  it('stops when every chosen role is gone, instead of tracking everyone', () => {
    expect(resolveTracking(['a'], new Set(['b']))).toEqual({ kind: 'stopped' });
  });

  it('does not take unloaded roles for deleted ones', () => {
    expect(resolveTracking(['a'], null)).toEqual({ kind: 'roles', roleIds: new Set(['a']) });
  });
});

describe('isTracked', () => {
  const roles = resolveTracking(['a', 'b'], null);

  it('needs any one of the roles', () => {
    expect(isTracked(roles, ['x', 'b'])).toBe('yes');
    expect(isTracked(roles, ['x'])).toBe('no');
    expect(isTracked(roles, [])).toBe('no');
  });

  it('says when roles are not known, but only where they matter', () => {
    expect(isTracked(roles, null)).toBe('unknown');
    expect(isTracked({ kind: 'everyone' }, null)).toBe('yes');
    expect(isTracked({ kind: 'stopped' }, null)).toBe('no');
  });
});

describe('decideAutoJoin', () => {
  const input = (over: Partial<AutoJoinInput> = {}): AutoJoinInput => ({
    autoJoin: true,
    tracking: { kind: 'everyone' },
    memberRoleIds: [],
    isBot: false,
    autoAdd: true,
    membership: null,
    ...over,
  });

  it('adds someone new', () => {
    expect(decideAutoJoin(input())).toEqual({ join: true });
    expect(
      decideAutoJoin(
        input({ tracking: { kind: 'roles', roleIds: new Set(['a']) }, memberRoleIds: ['a'] }),
      ),
    ).toEqual({ join: true });
  });

  it.each([
    [{ autoJoin: false }, 'server_off'],
    [{ isBot: true }, 'bot'],
    [{ autoAdd: false }, 'opted_out'],
    [{ membership: 'left' }, 'left'],
    [{ membership: 'leaving' }, 'left'],
    [{ membership: 'joined' }, 'already_in'],
    [{ membership: 'joining' }, 'already_in'],
    [{ tracking: { kind: 'stopped' } }, 'not_tracked'],
    [{ tracking: { kind: 'roles', roleIds: new Set(['a']) } }, 'not_tracked'],
    [
      { tracking: { kind: 'roles', roleIds: new Set(['a']) }, memberRoleIds: null },
      'unknown_member',
    ],
    [{ isBot: null }, 'unknown_member'],
  ] as [Partial<AutoJoinInput>, string][])('%j is skipped: %s', (over, reason) => {
    expect(decideAutoJoin(input(over))).toEqual({ join: false, reason });
  });

  it('needs no lookup for someone it would skip anyway', () => {
    expect(decideAutoJoin(input({ isBot: null, membership: 'left' }))).toEqual({
      join: false,
      reason: 'left',
    });
  });
});

describe('isWelcomed', () => {
  it('follows the switch and its own role list', () => {
    expect(isWelcomed({ enabled: false, roleIds: [] }, [])).toBe(false);
    expect(isWelcomed({ enabled: true, roleIds: [] }, [])).toBe(true);
    expect(isWelcomed({ enabled: true, roleIds: ['a'] }, ['a', 'b'])).toBe(true);
    expect(isWelcomed({ enabled: true, roleIds: ['a'] }, ['b'])).toBe(false);
  });
});

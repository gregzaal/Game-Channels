import { describe, expect, it } from 'vitest';
import {
  freeRoleSlots,
  hasRoomForMember,
  joinCalls,
  leaveCalls,
  planCreateAccess,
  planDemotion,
  planPromotion,
  planRoleBudget,
  type DemotionState,
  type PromotionState,
  type RoleBudgetGame,
} from './access.js';
import { LIMIT_FLAG_DEFAULTS as limits } from './runtimeFlags.js';

const people = (count: number) => Array.from({ length: count }, (_, i) => `p${i}`);

describe('planPromotion', () => {
  const state = (over: Partial<PromotionState> = {}): PromotionState => ({
    mode: 'direct',
    roleId: null,
    roleOnChannel: false,
    members: ['a', 'b'],
    granted: new Set(),
    refused: new Set(),
    ownEntries: new Set(['a', 'b']),
    ...over,
  });
  const kinds = (over: Partial<PromotionState>) => planPromotion(state(over)).map((s) => s.kind);

  it('stores the mode, prepares the role, grants it, and only then counts on it', () => {
    expect(kinds({})).toEqual([
      'set_mode',
      'create_role',
      'edit_channel',
      'grant_role',
      'grant_role',
      'set_mode',
    ]);
  });

  it('removes overwrites once everyone has an answer', () => {
    const steps = planPromotion(
      state({
        mode: 'promoting',
        roleId: 'r',
        roleOnChannel: true,
        granted: new Set(['a']),
        refused: new Set(['b']),
      }),
    );
    expect(steps).toEqual([
      { kind: 'edit_channel', change: { showRole: 'r', hide: ['a'], show: [] } },
      { kind: 'set_mode', mode: 'role' },
    ]);
  });

  it('never takes an overwrite from someone without the role', () => {
    const steps = planPromotion(
      state({ mode: 'promoting', roleId: 'r', roleOnChannel: true, granted: new Set(['a']) }),
    );
    expect(steps[0]).toEqual({ kind: 'grant_role', userId: 'b' });
    expect(steps).toContainEqual({
      kind: 'edit_channel',
      change: { showRole: 'r', hide: ['a'], show: [] },
    });
  });

  it('gives an overwrite to someone who was refused and has none', () => {
    const steps = planPromotion(
      state({
        mode: 'promoting',
        roleId: 'r',
        roleOnChannel: true,
        members: ['a'],
        refused: new Set(['a']),
        ownEntries: new Set(),
      }),
    );
    expect(steps[0]).toMatchObject({ change: { show: ['a'], hide: [] } });
  });

  it('has nothing to do for a role or thread game', () => {
    expect(kinds({ mode: 'role' })).toEqual([]);
    expect(kinds({ mode: 'thread' })).toEqual([]);
  });
});

describe('planDemotion', () => {
  const state = (over: Partial<DemotionState> = {}): DemotionState => ({
    mode: 'role',
    roleId: 'r',
    holdersRecorded: false,
    roleOnChannel: true,
    members: ['a', 'b'],
    ownEntries: new Set(),
    otherEntries: 3,
    ...over,
  });

  it('records holders first and deletes the role last', () => {
    expect(planDemotion(state(), limits)).toEqual({
      ok: true,
      steps: [
        { kind: 'set_mode', mode: 'demoting' },
        { kind: 'record_role_holders', roleId: 'r' },
        { kind: 'edit_channel', change: { show: ['a', 'b'], dropRole: 'r' } },
        { kind: 'delete_role', roleId: 'r' },
        { kind: 'set_mode', mode: 'direct' },
      ],
    });
  });

  it('refuses a game too large for overwrites, but finishes one it began', () => {
    const large = { members: people(898), otherEntries: 3 };
    expect(planDemotion(state(large), limits)).toEqual({ ok: false, reason: 'too_many_members' });
    expect(planDemotion(state({ ...large, mode: 'demoting' }), limits).ok).toBe(true);
    expect(
      planDemotion(state({ mode: 'demoting', members: people(998), otherEntries: 3 }), limits).ok,
    ).toBe(false);
  });

  it('finishes when only the database is behind', () => {
    const done = {
      mode: 'demoting' as const,
      roleId: null,
      roleOnChannel: false,
      ownEntries: new Set(['a', 'b']),
    };
    expect(planDemotion(state(done), limits)).toEqual({
      ok: true,
      steps: [{ kind: 'set_mode', mode: 'direct' }],
    });
  });
});

describe('one person at a time', () => {
  it('lets people in both ways while a promotion runs', () => {
    expect(joinCalls('promoting', 'a', 'r').map((c) => c.kind)).toEqual([
      'show_on_channel',
      'grant_role',
    ]);
    expect(joinCalls('promoting', 'a', null).map((c) => c.kind)).toEqual(['show_on_channel']);
  });

  it('does not hand out a role that is about to be deleted', () => {
    expect(joinCalls('demoting', 'a', 'r').map((c) => c.kind)).toEqual(['show_on_channel']);
  });

  it('closes every way in when someone leaves', () => {
    expect(leaveCalls('demoting', 'a', 'r', true).map((c) => c.kind)).toEqual([
      'revoke_role',
      'hide_on_channel',
    ]);
    expect(leaveCalls('role', 'a', 'r', false).map((c) => c.kind)).toEqual(['revoke_role']);
    expect(leaveCalls('direct', 'a', null, false)).toEqual([]);
    expect(leaveCalls('thread', 'a', null, false).map((c) => c.kind)).toEqual([
      'remove_from_thread',
    ]);
  });

  it('keeps the last room for people who ask', () => {
    expect(hasRoomForMember(899, 'auto', limits)).toBe(true);
    expect(hasRoomForMember(900, 'auto', limits)).toBe(false);
    expect(hasRoomForMember(900, 'person', limits)).toBe(true);
    expect(hasRoomForMember(980, 'person', limits)).toBe(false);
  });
});

describe('planRoleBudget', () => {
  let id = 0;
  const game = (mode: RoleBudgetGame['mode'], members: number, otherEntries?: number) => ({
    guildGameId: ++id,
    mode,
    hasRole: mode === 'role',
    members,
    otherEntries: otherEntries ?? (mode === 'role' ? 3 : 2),
  });
  const plan = (games: RoleBudgetGame[], serverRoles = 50) =>
    planRoleBudget(games, serverRoles, limits);

  it('promotes at 90 members and demotes below 70', () => {
    expect(plan([game('direct', 89)]).next).toBeNull();
    expect(plan([game('direct', 90)]).next).toMatchObject({ kind: 'promote', reason: 'large' });
    expect(plan([game('role', 70)]).next).toBeNull();
    expect(plan([game('role', 69)]).next).toMatchObject({ kind: 'demote', reason: 'small' });
  });

  it('promotes early when other entries bring the channel to 100', () => {
    expect(plan([game('direct', 60, 39)]).next).toBeNull();
    expect(plan([game('direct', 60, 40)]).next).toMatchObject({ kind: 'promote' });
    // And the role stays, although it has fewer than 70 members.
    expect(plan([game('role', 60, 41)]).next).toBeNull();
    // A role can't help when the others alone fill the request.
    expect(plan([game('direct', 5, 120)]).next).toBeNull();
  });

  it('takes the largest first', () => {
    const large = game('direct', 200);
    expect(plan([game('direct', 100), large]).next?.guildGameId).toBe(large.guildGameId);
  });

  it('keeps 25 roles free', () => {
    expect(plan([game('direct', 100)], 224).next).not.toBeNull();
    expect(plan([game('direct', 100)], 225).next).toBeNull();
    const smaller = game('role', 100);
    expect(plan([game('role', 300), smaller], 226).next).toEqual({
      kind: 'demote',
      guildGameId: smaller.guildGameId,
      reason: 'reserve',
    });
  });

  it('counts a role that is still to be created', () => {
    const promoting = { ...game('promoting', 100), hasRole: false };
    expect(freeRoleSlots(200, [promoting], limits)).toBe(24);
    expect(freeRoleSlots(201, [{ ...promoting, hasRole: true }], limits)).toBe(24);
  });

  it('hands a role over at 800 members, only from a smaller game', () => {
    const small = game('role', 120);
    expect(plan([game('direct', 799), small], 225).next).toBeNull();
    expect(plan([game('direct', 800), small], 225).next).toEqual({
      kind: 'demote',
      guildGameId: small.guildGameId,
      reason: 'handover',
    });
    expect(plan([game('direct', 800), game('role', 800)], 225).next).toBeNull();
  });

  it('reports a game as full when no role can be had', () => {
    const stuck = game('direct', 898);
    expect(plan([stuck, game('role', 950)], 225)).toEqual({
      next: null,
      full: [stuck.guildGameId],
    });
  });

  it('does one change at a time', () => {
    expect(plan([game('demoting', 60), game('direct', 100)]).next).toBeNull();
  });
});

describe('planCreateAccess', () => {
  it('starts large games empty with a role, and the rest with their members', () => {
    expect(planCreateAccess(people(90), 5, limits)).toMatchObject({ mode: 'direct', left: [] });
    expect(planCreateAccess(people(91), 5, limits)).toEqual({
      mode: 'promoting',
      members: [],
      left: [],
    });
  });

  it('uses overwrites up to 900 when there is no role', () => {
    const plan = planCreateAccess(people(1000), 0, limits);
    expect(plan.mode).toBe('direct');
    expect([plan.members.length, plan.left.length]).toEqual([898, 102]);
  });
});

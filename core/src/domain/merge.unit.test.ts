import { describe, expect, it } from 'vitest';
import { MEMBERSHIP_STATES, type MembershipState } from './gameTypes.js';
import { planMerge, planMergeUndo, type MembershipRow } from './merge.js';

const row = (state: MembershipState, userId = 'u'): MembershipRow => ({
  userId,
  state,
  source: 'self',
});
type Outcome = 'join' | 'left' | 'unchanged';
const outcome = (from: MembershipState | null, into: MembershipState | null): Outcome => {
  const plan = planMerge(from ? [row(from)] : [], into ? [row(into)] : []);
  return plan.join.length ? 'join' : plan.markLeft.length ? 'left' : 'unchanged';
};

describe('planMerge', () => {
  /** Columns: what the target says. Rows: what the merged game says. */
  const expected: Record<string, Record<string, Outcome>> = {
    none: { none: 'unchanged' },
    joining: { none: 'join' },
    joined: { none: 'join' },
    leaving: { none: 'left' },
    left: { none: 'left' },
  };
  const states = [null, ...MEMBERSHIP_STATES] as const;

  for (const from of states) {
    for (const into of states) {
      // Someone with a record in the target keeps it, whatever the merged game says.
      const want = expected[from ?? 'none']![into ?? 'none'] ?? 'unchanged';
      it(`${from ?? 'no record'} into ${into ?? 'no record'}: ${want}`, () => {
        expect(outcome(from, into)).toBe(want);
      });
    }
  }

  it('carries over how each person came to be there', () => {
    expect(planMerge([{ userId: 'a', state: 'joined', source: 'admin' }], [])).toEqual({
      join: [{ userId: 'a', source: 'admin' }],
      markLeft: [],
    });
  });

  it('plans nothing the second time', () => {
    const from = [row('joined', 'a'), row('left', 'b'), row('joined', 'c')];
    const plan = planMerge(from, [row('left', 'c')]);
    const into = [
      row('left', 'c'),
      ...plan.join.map((p) => row('joining', p.userId)),
      ...plan.markLeft.map((p) => row('left', p.userId)),
    ];
    expect(planMerge(from, into)).toEqual({ join: [], markLeft: [] });
  });
});

describe('planMergeUndo', () => {
  const applied = planMerge([row('joined', 'a'), row('joined', 'b'), row('left', 'c')], []);

  it('takes back exactly what the merge added', () => {
    const now = [row('joined', 'a'), row('joining', 'b'), row('left', 'c'), row('joined', 'x')];
    expect(planMergeUndo(applied, now)).toEqual({ removeAndForget: ['a', 'b'], forget: ['c'] });
  });

  it('respects what people did since', () => {
    // a left the merged game, b left the server, c joined after all.
    expect(planMergeUndo(applied, [row('left', 'a'), row('joined', 'c')])).toEqual({
      removeAndForget: [],
      forget: [],
    });
  });
});

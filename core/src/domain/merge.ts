import type { MembershipSource, MembershipState } from './gameTypes.js';

export interface MembershipRow {
  userId: string;
  state: MembershipState;
  source: MembershipSource;
}

export interface MergePlan {
  /** Rows to write for the game that stays, as `joining`. Then give each person access. */
  join: { userId: string; source: MembershipSource }[];
  /** `left` rows to write for the game that stays. No Discord call: they never had access. */
  markLeft: { userId: string; source: MembershipSource }[];
}

/**
 * What merging one game's members into another writes for the game that stays.
 *
 * Whatever the target already says about a person wins, so someone who left it stays out
 * and an unfinished join or leave carries on by itself. Someone who left the merged game
 * and has no record in the target is recorded as having left that too: to them it is the
 * same game.
 *
 * Nobody is ever added twice, and planning again after the rows are written gives an
 * empty plan. The merged game's own rows are untouched, which is what Undo relies on.
 */
export function planMerge(
  from: readonly MembershipRow[],
  into: readonly MembershipRow[],
): MergePlan {
  const known = new Set(into.map((row) => row.userId));
  const plan: MergePlan = { join: [], markLeft: [] };
  for (const { userId, state, source } of from) {
    if (known.has(userId)) continue;
    known.add(userId);
    const wasIn = state === 'joined' || state === 'joining';
    if (!wasIn) plan.markLeft.push({ userId, source });
    // `self` is for whoever then joins the game that stays, see {@link planMergeUndo}.
    else plan.join.push({ userId, source: source === 'self' ? 'admin' : source });
  }
  return plan;
}

export interface MergeUndoPlan {
  /** Take access away, then delete the row. Not `left`, which would keep them out for good. */
  removeAndForget: string[];
  /** Delete the row. */
  forget: string[];
}

/**
 * Takes back what a merge wrote. Anyone whose row has changed since made that choice
 * themselves, so they are left alone. So is someone who joined the other game since.
 *
 * @param applied the plan as saved with the operation
 * @param now the target game's rows as they are now
 */
export function planMergeUndo(applied: MergePlan, now: readonly MembershipRow[]): MergeUndoPlan {
  const rows = new Map(now.map((row) => [row.userId, row]));
  const cameWithIt = (row?: MembershipRow) =>
    row !== undefined && row.source !== 'self' && ['joined', 'joining'].includes(row.state);
  return {
    removeAndForget: applied.join.map((p) => p.userId).filter((id) => cameWithIt(rows.get(id))),
    forget: applied.markLeft.map((p) => p.userId).filter((id) => rows.get(id)?.state === 'left'),
  };
}

import type { MembershipState } from './gameTypes.js';
import type { WelcomeSettings } from './settings.js';

/**
 * Who a server tracks.
 *
 * `stopped` means the admin chose roles and every one of them has been deleted. Treating
 * the empty list as "everyone" would suddenly record people who were excluded, so nobody
 * is tracked and a card asks the admin to choose again.
 */
export type Tracking =
  | { kind: 'everyone' }
  | { kind: 'roles'; roleIds: ReadonlySet<string> }
  | { kind: 'stopped' };

/**
 * @param existingRoleIds the server's roles, or null when they aren't loaded. An empty
 *   cache proves nothing, so null never reads as "all deleted".
 */
export function resolveTracking(
  trackRoleIds: readonly string[],
  existingRoleIds: ReadonlySet<string> | null,
): Tracking {
  if (trackRoleIds.length === 0) return { kind: 'everyone' };
  const left = existingRoleIds
    ? trackRoleIds.filter((id) => existingRoleIds.has(id))
    : trackRoleIds;
  return left.length === 0 ? { kind: 'stopped' } : { kind: 'roles', roleIds: new Set(left) };
}

/**
 * Whether to look at this person at all. `unknown` means their roles must be fetched
 * first: a presence event doesn't carry them. Store and count nothing until then.
 */
export function isTracked(
  tracking: Tracking,
  memberRoleIds: readonly string[] | null,
): 'yes' | 'no' | 'unknown' {
  if (tracking.kind === 'everyone') return 'yes';
  if (tracking.kind === 'stopped') return 'no';
  if (memberRoleIds === null) return 'unknown';
  return memberRoleIds.some((id) => tracking.roleIds.has(id)) ? 'yes' : 'no';
}

export interface AutoJoinInput {
  /** The server's `autoJoin` setting. */
  autoJoin: boolean;
  tracking: Tracking;
  /** Null when not known yet. */
  memberRoleIds: readonly string[] | null;
  /** Null when a presence event left it out and nothing else has said. */
  isBot: boolean | null;
  /** The person's own switch. True when they have no row. */
  autoAdd: boolean;
  membership: MembershipState | null;
}

export type AutoJoinDecision =
  | { join: true }
  | {
      join: false;
      reason:
        | 'server_off'
        | 'bot'
        | 'opted_out'
        | 'left'
        | 'already_in'
        | 'not_tracked'
        /** Fetch the member, then decide again. */
        | 'unknown_member';
    };

/** Whether being seen playing a game adds this person to it. */
export function decideAutoJoin(input: AutoJoinInput): AutoJoinDecision {
  const no = (reason: Extract<AutoJoinDecision, { join: false }>['reason']): AutoJoinDecision => ({
    join: false,
    reason,
  });

  if (!input.autoJoin) return no('server_off');
  if (input.isBot === true) return no('bot');
  if (!input.autoAdd) return no('opted_out');
  if (input.membership === 'left' || input.membership === 'leaving') return no('left');
  // `joining` is unfinished work that the reconciler completes, so it isn't started twice.
  if (input.membership !== null) return no('already_in');
  const tracked = isTracked(input.tracking, input.memberRoleIds);
  if (tracked === 'no') return no('not_tracked');
  if (tracked === 'unknown' || input.isBot === null) return no('unknown_member');
  return { join: true };
}

/** Whether someone just added automatically gets the welcome message. */
export function isWelcomed(
  welcome: Pick<WelcomeSettings, 'enabled' | 'roleIds'>,
  memberRoleIds: readonly string[],
): boolean {
  if (!welcome.enabled) return false;
  return welcome.roleIds.length === 0 || memberRoleIds.some((id) => welcome.roleIds.includes(id));
}

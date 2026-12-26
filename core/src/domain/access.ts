import type { AccessMode } from './gameTypes.js';
import { DISCORD_LIMITS, type Limits } from './limits.js';
import type { OverwriteChange } from './overwrites.js';

/**
 * How a game's members get to see it, and how it moves between the ways.
 *
 * Small games are `direct`: one overwrite per member. Large ones get a `role`. The two
 * modes between them, `promoting` and `demoting`, are stored before anything changes in
 * Discord, so a process that stops halfway finds out what it was doing.
 *
 * **Plan again after every step** instead of keeping a list: people join and leave while
 * a promotion runs. Each planner takes what is true now and returns what is left to do,
 * so a finished transition plans nothing and an interrupted one goes on where it was.
 */

export type AccessStep =
  /** Database only. */
  | { kind: 'set_mode'; mode: AccessMode }
  /** Create the role with no permissions, and save its id at once. */
  | { kind: 'create_role' }
  /** Read the channel, run `planOverwrites` with this change, and send its writes. */
  | { kind: 'edit_channel'; change: Omit<OverwriteChange, 'lock' | 'unlock'> }
  /** Then save the person as granted, or as refused if Discord says they can't be. */
  | { kind: 'grant_role'; userId: string }
  /**
   * Read who holds the role, and record those without a membership row as `found`.
   * Deleting the role would otherwise take away access that an admin gave by hand.
   */
  | { kind: 'record_role_holders'; roleId: string }
  /** Then clear the saved id. A 404 is success. */
  | { kind: 'delete_role'; roleId: string };

export interface PromotionState {
  mode: AccessMode;
  /** Saved role id, or null when it hasn't been created. */
  roleId: string | null;
  /** Whether the role has View on the channel now. */
  roleOnChannel: boolean;
  /** Everyone `joining` or `joined`. */
  members: readonly string[];
  /** People known to hold the role. Saved with the operation. */
  granted: ReadonlySet<string>;
  /** People Discord wouldn't give it to. They keep an overwrite. Saved with the operation. */
  refused: ReadonlySet<string>;
  /** People with View through an overwrite of their own now. */
  ownEntries: ReadonlySet<string>;
}

/**
 * What is left of moving a game to a role.
 *
 * The role can see the channel before anyone is given it, so a grant is worth something
 * the moment it lands. That matters for a game that starts with more people than one
 * request can carry. Overwrites go last, and only for people who hold the role.
 */
export function planPromotion(state: PromotionState): AccessStep[] {
  if (state.mode === 'role' || state.mode === 'thread') return [];
  const steps: AccessStep[] = [];
  if (state.mode !== 'promoting') steps.push({ kind: 'set_mode', mode: 'promoting' });
  if (state.roleId === null) steps.push({ kind: 'create_role' });
  if (!state.roleOnChannel) {
    // The id is null while the role is still to be created. Plan again after that step.
    steps.push({ kind: 'edit_channel', change: { showRole: state.roleId } });
  }
  for (const userId of state.members) {
    if (!state.granted.has(userId) && !state.refused.has(userId)) {
      steps.push({ kind: 'grant_role', userId });
    }
  }
  const hide = state.members.filter((id) => state.granted.has(id) && state.ownEntries.has(id));
  const show = state.members.filter((id) => state.refused.has(id) && !state.ownEntries.has(id));
  if (hide.length > 0 || show.length > 0) {
    steps.push({ kind: 'edit_channel', change: { showRole: state.roleId, hide, show } });
  }
  steps.push({ kind: 'set_mode', mode: 'role' });
  return steps;
}

export interface DemotionState {
  mode: AccessMode;
  roleId: string | null;
  /** Whether `record_role_holders` has run in this operation. */
  holdersRecorded: boolean;
  roleOnChannel: boolean;
  members: readonly string[];
  ownEntries: ReadonlySet<string>;
  /** Overwrites on the channel that aren't a member's own entry, the game's role included. */
  otherEntries: number;
}

export type DemotionPlan =
  | { ok: true; steps: AccessStep[] }
  /** Too many people for overwrites. The game keeps its role. */
  | { ok: false; reason: 'too_many_members' };

/**
 * What is left of moving a game off its role.
 *
 * Everyone gets an overwrite before the role loses its own, and the role is deleted last,
 * which takes it from everyone in one request.
 */
export function planDemotion(
  state: DemotionState,
  limits: Pick<Limits, 'directMax'>,
): DemotionPlan {
  if (state.mode === 'direct' || state.mode === 'thread') return { ok: true, steps: [] };
  // Once begun it goes on, unless Discord itself has no room for the entries.
  const room = state.mode === 'demoting' ? DISCORD_LIMITS.overwrites : limits.directMax;
  if (state.members.length + state.otherEntries > room) {
    return { ok: false, reason: 'too_many_members' };
  }
  const steps: AccessStep[] = [];
  if (state.mode !== 'demoting') steps.push({ kind: 'set_mode', mode: 'demoting' });
  if (state.roleId !== null && !state.holdersRecorded) {
    steps.push({ kind: 'record_role_holders', roleId: state.roleId });
  }
  const show = state.members.filter((id) => !state.ownEntries.has(id));
  if (show.length > 0 || state.roleOnChannel) {
    steps.push({ kind: 'edit_channel', change: { show, dropRole: state.roleId } });
  }
  if (state.roleId !== null) steps.push({ kind: 'delete_role', roleId: state.roleId });
  steps.push({ kind: 'set_mode', mode: 'direct' });
  return { ok: true, steps };
}

export type MemberCall =
  | { kind: 'show_on_channel' | 'hide_on_channel'; userId: string }
  | { kind: 'grant_role' | 'revoke_role'; userId: string; roleId: string }
  | { kind: 'add_to_thread' | 'remove_from_thread'; userId: string };

/** The Discord calls that let one person in, in order. */
export function joinCalls(mode: AccessMode, userId: string, roleId: string | null): MemberCall[] {
  switch (mode) {
    case 'thread':
      return [{ kind: 'add_to_thread', userId }];
    case 'role':
      return roleId === null
        ? [{ kind: 'show_on_channel', userId }]
        : [{ kind: 'grant_role', userId, roleId }];
    case 'promoting':
      return [
        { kind: 'show_on_channel', userId },
        ...(roleId === null ? [] : [{ kind: 'grant_role' as const, userId, roleId }]),
      ];
    case 'direct':
    case 'demoting':
      return [{ kind: 'show_on_channel', userId }];
  }
}

/**
 * The Discord calls that take one person out, in order. Both ways in are closed wherever
 * both can exist, which includes a role game that kept an overwrite for someone.
 */
export function leaveCalls(
  mode: AccessMode,
  userId: string,
  roleId: string | null,
  hasOwnEntry: boolean,
): MemberCall[] {
  if (mode === 'thread') return [{ kind: 'remove_from_thread', userId }];
  const calls: MemberCall[] = [];
  if (roleId !== null) calls.push({ kind: 'revoke_role', userId, roleId });
  if (hasOwnEntry) calls.push({ kind: 'hide_on_channel', userId });
  return calls;
}

/** Room left on a channel past which even someone who asks to join is turned away. */
const HAND_JOIN_MARGIN = 20;

/**
 * Whether a direct game can take one more person. Automatic joins stop at `directMax`.
 * Someone who asks can still get in until Discord's own ceiling is near.
 */
export function hasRoomForMember(
  entries: number,
  by: 'auto' | 'person',
  limits: Pick<Limits, 'directMax'>,
): boolean {
  return (
    entries < (by === 'auto' ? limits.directMax : DISCORD_LIMITS.overwrites - HAND_JOIN_MARGIN)
  );
}

// ---------------------------------------------------------------------------
// Which games get a role
// ---------------------------------------------------------------------------

export interface RoleBudgetGame {
  guildGameId: number;
  mode: AccessMode;
  hasRole: boolean;
  members: number;
  /** Overwrites on the channel that aren't a member's own entry, the game's role included. */
  otherEntries: number;
}

/**
 * Roles the bot may still create.
 *
 * @param serverRoles every role in the server, the bot's own and `@everyone` included
 */
export function freeRoleSlots(
  serverRoles: number,
  games: readonly RoleBudgetGame[],
  limits: Pick<Limits, 'roleReserve'>,
): number {
  const reserved = games.filter((g) => g.mode === 'promoting' && !g.hasRole).length;
  return DISCORD_LIMITS.roles - serverRoles - limits.roleReserve - reserved;
}

export type RoleChangeReason =
  /** Reached the member count for a role, or its channel is about to outgrow one request. */
  | 'large'
  /** Shrank well below that count. */
  | 'small'
  /** The server needs its reserve back. */
  | 'reserve'
  /** Makes way for a larger game. */
  | 'handover';

export interface RoleBudget {
  /** The next change to make, or null. One at a time: plan again when it is done. */
  next: { kind: 'promote' | 'demote'; guildGameId: number; reason: RoleChangeReason } | null;
  /** Games whose automatic joins have stopped, because no role can be had for them. */
  full: number[];
}

/**
 * Decides which game should gain or lose a role next.
 *
 * A game changes back only when it is well past the point where it changed, in members and
 * in overwrites, and a role is handed over only to a larger game. So nothing flaps.
 */
export function planRoleBudget(
  games: readonly RoleBudgetGame[],
  serverRoles: number,
  limits: Limits,
): RoleBudget {
  const perRequest = DISCORD_LIMITS.overwritesPerRequest;
  const entries = (g: RoleBudgetGame) => g.members + g.otherEntries;
  const smallestFirst = (a: RoleBudgetGame, b: RoleBudgetGame) =>
    a.members - b.members || a.guildGameId - b.guildGameId;

  const direct = games
    .filter((g) => g.mode === 'direct')
    .sort(smallestFirst)
    .reverse();
  const withRole = games
    .filter((g) => g.mode === 'role' && entries(g) <= limits.directMax)
    .sort(smallestFirst);
  const full = direct.filter((g) => entries(g) >= limits.directMax).map((g) => g.guildGameId);
  const done = (
    kind: 'promote' | 'demote',
    game: RoleBudgetGame,
    reason: RoleChangeReason,
  ): RoleBudget => ({ next: { kind, guildGameId: game.guildGameId, reason }, full });

  if (games.some((g) => g.mode === 'promoting' || g.mode === 'demoting')) {
    return { next: null, full };
  }

  const slots = freeRoleSlots(serverRoles, games, limits);
  const smallest = withRole[0];
  if (slots < 0 && smallest) return done('demote', smallest, 'reserve');

  const shrunk = withRole.find((g) => isTooSmallForRole(g, limits));
  if (shrunk) return done('demote', shrunk, 'small');

  // The second case is a channel with many entries of other people's. A role helps only
  // if it brings the total back under what one request can carry.
  const large = direct.find(
    (g) =>
      g.members >= limits.rolePromoteAt ||
      (entries(g) >= perRequest && g.otherEntries < perRequest),
  );
  if (slots > 0 && large) return done('promote', large, 'large');

  const pressed = direct[0];
  if (
    pressed &&
    smallest &&
    pressed.members >= limits.directPressureAt &&
    smallest.members < pressed.members
  ) {
    return done('demote', smallest, 'handover');
  }
  return { next: null, full };
}

/** Whether a game with a role does better without one. */
export function isTooSmallForRole(
  { members, otherEntries }: Pick<RoleBudgetGame, 'members' | 'otherEntries'>,
  limits: Limits,
): boolean {
  const slack = limits.rolePromoteAt - limits.roleDemoteBelow;
  const entries = members + otherEntries;
  return members < limits.roleDemoteBelow && entries <= DISCORD_LIMITS.overwritesPerRequest - slack;
}

export interface CreateAccessPlan {
  /** `promoting` creates the role first and goes on with {@link planPromotion}. */
  mode: 'direct' | 'promoting';
  /** People to let in as part of creating the channel, or right after it. */
  members: string[];
  /** People there is no room for. */
  left: string[];
}

/**
 * How a new channel starts. With more people than a direct game holds comfortably it
 * starts with nobody and a role. When no role can be had, everyone who fits gets an
 * overwrite.
 */
export function planCreateAccess(
  eligible: readonly string[],
  slots: number,
  limits: Pick<Limits, 'rolePromoteAt' | 'directMax'>,
): CreateAccessPlan {
  const people = [...new Set(eligible)];
  if (people.length > limits.rolePromoteAt && slots > 0) {
    return { mode: 'promoting', members: [], left: [] };
  }
  // The bot and @everyone have an entry each.
  const room = limits.directMax - 2;
  return { mode: 'direct', members: people.slice(0, room), left: people.slice(room) };
}

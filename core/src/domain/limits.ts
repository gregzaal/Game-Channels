/** Discord's own ceilings. Facts, not choices, so they are constants and not flags. */
export const DISCORD_LIMITS = {
  /** Roles in a server (error 30005). */
  roles: 250,
  /** Channels in a server, categories included (30013). */
  channels: 500,
  channelsPerCategory: 50,
  /** Overwrites a channel can hold (30060). */
  overwrites: 1000,
  /**
   * Overwrites one create or edit request can carry (50035). An edit replaces the whole
   * list, so a list longer than this can only be changed one entry at a time.
   * Measured 2026-12-26.
   */
  overwritesPerRequest: 100,
  /** People in a thread (30033). */
  threadMembers: 1000,
} as const;

/**
 * Where the bot acts, short of those ceilings. These are runtime flags, so every planner
 * takes them as a parameter. `LIMIT_FLAG_DEFAULTS` in `runtimeFlags.ts` holds the defaults.
 */
export interface Limits {
  /** Members at which a direct game gets a role. */
  rolePromoteAt: number;
  /** Members below which a role game goes back to direct. Well under the above, so none flaps. */
  roleDemoteBelow: number;
  /** Roles always left free for the server. */
  roleReserve: number;
  /** Members at which a direct game takes the slot of the smallest role game. */
  directPressureAt: number;
  /** Overwrites on one channel at which automatic joins stop. */
  directMax: number;
  /** Channels in the server from which new games open as threads. */
  threadsFrom: number;
  /** Channels in the server below which thread games move into channels. */
  channelsBelow: number;
  /** Automatic creations per server per day. */
  autoCreatesPerDay: number;
  /** Channels in one of the bot's categories, at most, before it splits. */
  categorySize: number;
}

/**
 * What is wrong with a set of limits, or null when they work together. A flag is typed by
 * hand during an incident, so the bot checks the set and falls back to the defaults.
 */
export function limitsProblem(limits: Limits): string | null {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isInteger(value) || value < 0) return `${name} must be a whole number from 0`;
  }
  if (limits.roleDemoteBelow >= limits.rolePromoteAt) {
    return 'roleDemoteBelow must be below rolePromoteAt';
  }
  if (limits.rolePromoteAt > limits.directPressureAt) {
    return 'rolePromoteAt must not be above directPressureAt';
  }
  if (limits.directPressureAt > limits.directMax) {
    return 'directPressureAt must not be above directMax';
  }
  if (limits.directMax >= DISCORD_LIMITS.overwrites) {
    return `directMax must be below ${DISCORD_LIMITS.overwrites}`;
  }
  if (limits.roleReserve >= DISCORD_LIMITS.roles) {
    return `roleReserve must be below ${DISCORD_LIMITS.roles}`;
  }
  if (limits.channelsBelow >= limits.threadsFrom) {
    return 'channelsBelow must be below threadsFrom';
  }
  if (limits.threadsFrom > DISCORD_LIMITS.channels) {
    return `threadsFrom must not be above ${DISCORD_LIMITS.channels}`;
  }
  if (limits.categorySize < 2 || limits.categorySize > DISCORD_LIMITS.channelsPerCategory) {
    return `categorySize must be from 2 to ${DISCORD_LIMITS.channelsPerCategory}`;
  }
  return null;
}

import type { GuildGameState } from './gameTypes.js';
import type { Limits } from './limits.js';
import type { GuildSettings } from './settings.js';

/** A game is judged on this many UTC days, today included. Older sightings are deleted. */
export const ACTIVITY_DAYS = 7;

const DAY_MS = 86_400_000;

/** The UTC day of a moment, as `play_activity.last_seen_on` stores it. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** The oldest day that still counts. Rows before it are the ones to delete. */
export function activityWindowStart(now: Date): string {
  return utcDay(new Date(now.getTime() - (ACTIVITY_DAYS - 1) * DAY_MS));
}

/** How many different people played within the window. */
export function countPlayers(
  rows: Iterable<{ userId: string; lastSeenOn: string }>,
  now: Date,
): number {
  const start = activityWindowStart(now);
  const people = new Set<string>();
  for (const row of rows) if (row.lastSeenOn >= start) people.add(row.userId);
  return people.size;
}

export interface ThresholdInput {
  settings: Pick<GuildSettings, 'enabled' | 'createMode' | 'threshold'>;
  /** Different people in the last 7 days, from {@link countPlayers} or the same query. */
  players: number;
  /** The server's row for this game, or null when it has none. */
  game: { state: GuildGameState; archivedBy: 'quiet' | 'person' | null } | null;
  /** Whether a card already asks about this game, or was answered "Not now" recently. */
  suggestion: { open: boolean; snoozedUntil: Date | null };
  /** Channels created automatically in this server today. */
  createdToday: number;
  limits: Pick<Limits, 'autoCreatesPerDay'>;
  now: Date;
}

export type ThresholdDecision =
  | { action: 'create' | 'recreate' | 'restore' | 'suggest' }
  | {
      action: 'none';
      reason:
        | 'switched_off'
        | 'below_threshold'
        | 'exists'
        | 'manual_only'
        | 'already_suggested'
        /** The day's automatic creations are used up. The next sighting tries again. */
        | 'daily_cap'
        /** An admin archived it, so only a person brings it back. */
        | 'archived_by_person'
        | 'removed'
        | 'blocked';
    };

/**
 * What to do when someone is seen playing a game.
 *
 * A game that had a channel comes back in every mode, because someone wanted it once.
 * Bringing back a removed channel counts towards the daily cap and a restore doesn't,
 * since a restore adds nothing to the server.
 */
export function decideThreshold(input: ThresholdInput): ThresholdDecision {
  const { settings, game, limits } = input;
  const none = (
    reason: Extract<ThresholdDecision, { action: 'none' }>['reason'],
  ): ThresholdDecision => ({ action: 'none', reason });

  if (!settings.enabled) return none('switched_off');
  if (game?.state === 'removed') return none('removed');
  if (game?.state === 'blocked') return none('blocked');
  if (game && game.state !== 'archived' && game.state !== 'dormant') return none('exists');
  if (input.players < settings.threshold) return none('below_threshold');

  if (game?.state === 'archived') {
    return game.archivedBy === 'person' ? none('archived_by_person') : { action: 'restore' };
  }
  const capped = input.createdToday >= limits.autoCreatesPerDay;
  if (game?.state === 'dormant') return capped ? none('daily_cap') : { action: 'recreate' };

  if (settings.createMode === 'manual') return none('manual_only');
  if (settings.createMode === 'ask') {
    const { open, snoozedUntil } = input.suggestion;
    const snoozed = snoozedUntil !== null && snoozedUntil > input.now;
    return open || snoozed ? none('already_suggested') : { action: 'suggest' };
  }
  return capped ? none('daily_cap') : { action: 'create' };
}

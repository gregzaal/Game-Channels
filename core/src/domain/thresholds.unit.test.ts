import { describe, expect, it } from 'vitest';
import type { GuildGameState } from './gameTypes.js';
import {
  activityWindowStart,
  countPlayers,
  decideThreshold,
  utcDay,
  type ThresholdInput,
} from './thresholds.js';

const NOW = new Date('2026-12-26T23:59:00.000Z');

describe('counting people', () => {
  it('works in UTC days, today included', () => {
    expect(utcDay(NOW)).toBe('2026-12-26');
    expect(activityWindowStart(NOW)).toBe('2026-12-20');
    expect(activityWindowStart(new Date('2027-01-03T00:00:00Z'))).toBe('2026-12-28');
  });

  it('counts each person once and ignores older days', () => {
    expect(
      countPlayers(
        [
          { userId: 'a', lastSeenOn: '2026-12-26' },
          { userId: 'a', lastSeenOn: '2026-12-25' },
          { userId: 'b', lastSeenOn: '2026-12-20' },
          { userId: 'c', lastSeenOn: '2026-12-19' },
        ],
        NOW,
      ),
    ).toBe(2);
  });
});

describe('decideThreshold', () => {
  const input = (over: Partial<ThresholdInput> = {}): ThresholdInput => ({
    settings: { enabled: true, createMode: 'auto', threshold: 4 },
    players: 4,
    game: null,
    suggestion: { open: false, snoozedUntil: null },
    createdToday: 0,
    limits: { autoCreatesPerDay: 10 },
    now: NOW,
    ...over,
  });
  const mode = (createMode: 'auto' | 'ask' | 'manual') => ({
    settings: { enabled: true, createMode, threshold: 4 },
  });
  const game = (
    state: GuildGameState,
    archivedBy: 'quiet' | 'person' | null = null,
  ): Pick<ThresholdInput, 'game'> => ({ game: { state, archivedBy } });
  const none = (reason: string) => ({ action: 'none', reason });

  it('creates at the threshold and not before', () => {
    expect(decideThreshold(input())).toEqual({ action: 'create' });
    expect(decideThreshold(input({ players: 3 }))).toEqual(none('below_threshold'));
  });

  it('does nothing while switched off', () => {
    expect(
      decideThreshold(input({ settings: { enabled: false, createMode: 'auto', threshold: 4 } })),
    ).toEqual(none('switched_off'));
  });

  it('asks once in ask mode, and again after a snooze ends', () => {
    expect(decideThreshold(input(mode('ask')))).toEqual({ action: 'suggest' });
    const asked = { open: true, snoozedUntil: null };
    expect(decideThreshold(input({ ...mode('ask'), suggestion: asked }))).toEqual(
      none('already_suggested'),
    );
    const later = { open: false, snoozedUntil: new Date('2027-01-20T00:00:00Z') };
    expect(decideThreshold(input({ ...mode('ask'), suggestion: later }))).toEqual(
      none('already_suggested'),
    );
    const over = { open: false, snoozedUntil: NOW };
    expect(decideThreshold(input({ ...mode('ask'), suggestion: over }))).toEqual({
      action: 'suggest',
    });
  });

  it('never creates by itself in manual mode', () => {
    expect(decideThreshold(input(mode('manual')))).toEqual(none('manual_only'));
  });

  it('stops at the daily cap', () => {
    expect(decideThreshold(input({ createdToday: 9 }))).toEqual({ action: 'create' });
    expect(decideThreshold(input({ createdToday: 10 }))).toEqual(none('daily_cap'));
    expect(decideThreshold(input({ createdToday: 10, ...game('dormant') }))).toEqual(
      none('daily_cap'),
    );
    expect(decideThreshold(input({ createdToday: 10, ...game('archived', 'quiet') }))).toEqual({
      action: 'restore',
    });
  });

  it.each(['auto', 'ask', 'manual'] as const)('brings a game back in %s mode', (m) => {
    expect(decideThreshold(input({ ...mode(m), ...game('dormant') }))).toEqual({
      action: 'recreate',
    });
    expect(decideThreshold(input({ ...mode(m), ...game('archived', 'quiet') }))).toEqual({
      action: 'restore',
    });
  });

  it('leaves alone what a person archived or removed', () => {
    expect(decideThreshold(input({ players: 50, ...game('archived', 'person') }))).toEqual(
      none('archived_by_person'),
    );
    expect(decideThreshold(input({ players: 50, ...game('removed') }))).toEqual(none('removed'));
  });

  it.each(['creating', 'active', 'archiving', 'restoring'] as const)(
    'does nothing for a game that is %s',
    (state) => {
      expect(decideThreshold(input(game(state)))).toEqual(none('exists'));
    },
  );

  it('waits while a game is blocked', () => {
    expect(decideThreshold(input(game('blocked')))).toEqual(none('blocked'));
  });
});

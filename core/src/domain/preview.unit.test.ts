import { describe, expect, it } from 'vitest';
import { planPreview, type PreviewInput, type PreviewSighting } from './preview.js';

const players = (
  gameId: number,
  count: number,
  memberRoleIds: string[] | null = [],
): PreviewSighting[] =>
  Array.from({ length: count }, (_, i) => ({
    gameId,
    name: `Game ${gameId}`,
    userId: `u${gameId}-${i}`,
    memberRoleIds,
  }));

const input = (over: Partial<PreviewInput> = {}): PreviewInput => ({
  playing: [],
  common: [],
  threshold: 4,
  tracking: { kind: 'everyone' },
  chosen: null,
  ...over,
});
const COMMON = [
  { gameId: 101, name: 'Second', rank: 2 },
  { gameId: 100, name: 'First', rank: 1 },
];

describe('planPreview', () => {
  it('ticks only what meets the threshold, most players first', () => {
    const preview = planPreview(
      input({ playing: [...players(1, 3), ...players(2, 6), ...players(3, 4)] }),
    );
    expect(preview.playing.map((g) => [g.gameId, g.players, g.ticked])).toEqual([
      [2, 6, true],
      [3, 4, true],
      [1, 3, false],
    ]);
  });

  it('never ticks a common game by itself, and lists it once', () => {
    const preview = planPreview(input({ playing: players(100, 1), common: COMMON }));
    expect(preview.playing.map((g) => g.gameId)).toEqual([100]);
    expect(preview.common).toEqual([{ gameId: 101, name: 'Second', ticked: false }]);
    expect(planPreview(input({ common: COMMON })).common.map((g) => g.name)).toEqual([
      'First',
      'Second',
    ]);
  });

  it('works with nobody playing', () => {
    expect(planPreview(input())).toEqual({ playing: [], playingTotal: 0, common: [] });
  });

  it('counts a person once per game', () => {
    const one = players(1, 1);
    expect(planPreview(input({ playing: [...one, ...one, ...one, ...one] })).playing[0]).toEqual(
      expect.objectContaining({ players: 1, ticked: false }),
    );
  });

  it('ignores people outside the tracked roles, and those it cannot place', () => {
    const preview = planPreview(
      input({
        tracking: { kind: 'roles', roleIds: new Set(['member']) },
        playing: [
          ...players(1, 4, ['member']),
          ...players(2, 9, ['guest']),
          ...players(3, 9, null),
        ],
      }),
    );
    expect(preview.playing.map((g) => g.gameId)).toEqual([1]);
  });

  it('recalculates the ticks for a new threshold', () => {
    const playing = [...players(1, 3), ...players(2, 6)];
    expect(planPreview(input({ playing, threshold: 2 })).playing.every((g) => g.ticked)).toBe(true);
    expect(planPreview(input({ playing, threshold: 7 })).playing.some((g) => g.ticked)).toBe(false);
  });

  it("keeps the admin's own selection whatever the threshold", () => {
    const preview = planPreview(
      input({
        playing: [...players(1, 3), ...players(2, 6)],
        common: COMMON,
        chosen: new Set([1, 101]),
      }),
    );
    expect(preview.playing.filter((g) => g.ticked).map((g) => g.gameId)).toEqual([1]);
    expect(preview.common.filter((g) => g.ticked).map((g) => g.gameId)).toEqual([101]);
  });

  it('respects a selection emptied on purpose', () => {
    const preview = planPreview(input({ playing: players(1, 9), chosen: new Set() }));
    expect(preview.playing[0]!.ticked).toBe(false);
  });

  it('shows the 25 most played, and says how many there were', () => {
    const playing = Array.from({ length: 40 }, (_, i) => players(i + 1, i + 1)).flat();
    const preview = planPreview(input({ playing }));
    expect(preview.playing).toHaveLength(25);
    expect(preview.playing[0]!.players).toBe(40);
    expect(preview.playing[24]!.players).toBe(16);
    expect(preview.playingTotal).toBe(40);
  });

  it('never drops a ticked game from a full list', () => {
    const playing = Array.from({ length: 40 }, (_, i) => players(i + 1, i + 1)).flat();
    const preview = planPreview(input({ playing, chosen: new Set([1]) }));
    expect(preview.playing).toHaveLength(25);
    expect(preview.playing.at(-1)).toMatchObject({ gameId: 1, ticked: true });
  });
});

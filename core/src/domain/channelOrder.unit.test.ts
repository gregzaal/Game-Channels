import { describe, expect, it } from 'vitest';
import {
  activityScore,
  bareName,
  isInOrder,
  measurePins,
  movedBetween,
  nextScore,
  placePins,
  planCategoryMoves,
  readOrder,
  swappedBetween,
  sortGames,
  spread,
  whoMoved,
  type Pin,
} from './channelOrder.js';

/** Repeatable random numbers. */
function random(seed: number) {
  let a = seed;
  const next = (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number): number => Math.floor(next() * n);
  const shuffled = <T>(list: readonly T[]): T[] => {
    const left = [...list];
    return list.map(() => left.splice(below(left.length), 1)[0]!);
  };
  return { next, below, shuffled };
}

const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `${1000 + i}`);
const drag = (order: readonly string[], id: string, to: number): string[] => {
  const rest = order.filter((other) => other !== id);
  return [...rest.slice(0, to), id, ...rest.slice(to)];
};
const pinned = (list: readonly string[]) => new Map(list.map((id) => [id, { since: 'x' }]));

describe('reading an order', () => {
  it('goes by position, then by id as a number', () => {
    expect(readOrder({ '10': 5, '9': 5, '3': 1 })).toEqual(['3', '9', '10']);
  });

  it('spreads channels out, starting above 0', () => {
    expect(spread(['a', 'b'])).toEqual({ a: 16, b: 32 });
    expect(isInOrder(spread(['a', 'b']), ['a', 'b'])).toBe(true);
    expect(isInOrder({ a: 5, b: 5 }, ['a', 'b'])).toBe(false);
    expect(isInOrder({ a: 5, b: 4 }, ['a', 'b'])).toBe(false);
  });
});

describe('who moved', () => {
  it('finds one dragged channel, whatever it does to the numbers', () => {
    const r = random(1);
    for (let i = 0; i < 2000; i++) {
      const before = ids(2 + r.below(48));
      const id = before[r.below(before.length)]!;
      const after = drag(before, id, r.below(before.length));
      const moved = movedBetween(before, after);
      const distance = Math.abs(before.indexOf(id) - after.indexOf(id));
      if (distance === 0) expect(moved).toEqual([]);
      else if (distance === 1) expect(moved).toHaveLength(2);
      else expect(moved).toEqual([id]);
      expect(distance === 0 || moved.includes(id)).toBe(true);
      const known = spread(before);
      const renumbered = Object.fromEntries(after.map((c, n) => [c, n]));
      expect(whoMoved(known, renumbered, null).moved.sort()).toEqual([...moved].sort());
    }
  });

  it('ignores channels that came or went', () => {
    expect(whoMoved({ a: 1, b: 2, c: 3 }, { c: 9, a: 4, x: 5 }, null).moved).toEqual([]);
  });

  it('finds a channel that was dropped on the position of another', () => {
    const known = spread(['1', '2', '3']);
    // By id, 2 still comes before 3.
    expect(whoMoved(known, { ...known, '2': known['3']! }, null).moved).toEqual(['2']);
    const tied = { '1': 5, '2': 5 };
    expect(whoMoved(tied, tied, null).moved).toEqual([]);
  });

  it('never takes its own work for a move, however much of it has arrived', () => {
    const r = random(2);
    for (let i = 0; i < 2000; i++) {
      const before = ids(2 + r.below(30));
      const from = Object.fromEntries(before.map((id, n) => [id, n * 3]));
      const to = spread(r.shuffled(before));
      const share = r.next();
      const now = Object.fromEntries(
        before.map((id) => [id, r.next() < share ? to[id]! : from[id]!]),
      );
      const all = before.every((id) => now[id] === to[id]);
      expect(whoMoved(from, now, { from, to })).toEqual({ moved: [], arrived: all });
    }
  });

  it('finds a drag that came after its own work', () => {
    const before = ids(20);
    const from = spread(before);
    const sorted = drag(drag(before, before[17]!, 1), before[4]!, 12);
    const to = spread(sorted);
    const after = drag(sorted, sorted[15]!, 2);
    const now = Object.fromEntries(after.map((id, n) => [id, n + 1]));
    expect(whoMoved(from, now, { from, to })).toEqual({ moved: [sorted[15]], arrived: true });
  });
});

describe('fixed places', () => {
  it('puts everything back where it was measured', () => {
    const r = random(3);
    for (let i = 0; i < 2000; i++) {
      const order = r.shuffled(ids(1 + r.below(30)));
      const fixed = order.filter(() => r.next() < 0.3);
      const pins = measurePins(order, pinned(fixed));
      const free = order.filter((id) => !fixed.includes(id));
      expect(placePins(free, pins)).toEqual(order);
      // In any other order of the rest, they keep their places.
      const sorted = placePins(r.shuffled(free), pins);
      for (const id of fixed) expect(sorted.indexOf(id)).toBe(order.indexOf(id));
      expect(measurePins(sorted, pinned(fixed))).toEqual(pins);
    }
  });

  it('closes up a block at the top, and keeps the end at the end', () => {
    const pins = measurePins(['a', 'b', 'c', '1', '2', 'z'], pinned(['a', 'b', 'c', 'z']));
    expect(pins.map((p) => [p.side, p.gap])).toEqual([
      ['top', 0],
      ['top', 0],
      ['top', 0],
      ['bottom', 0],
    ]);
    const less = pins.filter((p) => p.channelId !== 'b');
    expect(placePins(['1', '2', '3', '4'], less)).toEqual(['a', 'c', '1', '2', '3', '4', 'z']);
  });

  it('goes last when there are too few others, and keeps their order', () => {
    const pins: Pin[] = [
      { channelId: 'a', side: 'top', gap: 5, since: 'x' },
      { channelId: 'b', side: 'top', gap: 1, since: 'x' },
    ];
    expect(placePins(['1', '2'], pins)).toEqual(['1', '2', 'a', 'b']);
    expect(placePins([], pins)).toEqual(['a', 'b']);
  });
});

describe('scores', () => {
  const daily = (writers: number, every = 1) =>
    Array.from({ length: 28 }, (_, i) => ({ age: i + 1, writers: i % every === 0 ? writers : 0 }));

  it.each([
    [8, daily(3), 22.9],
    [1, daily(1), 6.0],
    [6, [], 6],
    [2, [{ age: 1, writers: 12 }], 3.5],
    [2, [{ age: 8, writers: 12 }], 2.75],
    [2, [{ age: 15, writers: 12 }], 2.375],
    [0, [{ age: 29, writers: 3 }], 0],
  ])('%i players and messages', (players, days, score) => {
    expect(activityScore(players, days)).toBeCloseTo(score, 1);
  });

  it('only follows a clear change', () => {
    expect(nextScore(null, 3)).toBe(3);
    expect(nextScore(10, 11.9)).toBe(10);
    expect(nextScore(10, 12.1)).toBe(10);
    expect(nextScore(10, 12.5)).toBe(12.5);
    expect(nextScore(3, 1.1)).toBe(3);
    expect(nextScore(3, 0.4)).toBe(0);
  });

  it('sorts, and equals keep their order', () => {
    const game = (n: number, score: number, name: string) => ({
      channelId: `${n}`,
      guildGameId: n,
      sortKey: name,
      score,
    });
    const games = [game(3, 1, 'b'), game(1, 0, 'a'), game(2, 5, 'b'), game(4, 1, 'c')];
    const order = (by: Parameters<typeof sortGames>[1]) =>
      sortGames(games, by).map((g) => g.guildGameId);
    expect(order('active')).toEqual([2, 3, 4, 1]);
    expect(order('played')).toEqual([2, 3, 4, 1]);
    expect(order('name')).toEqual([1, 2, 3, 4]);
    expect(order('hand')).toEqual([3, 1, 2, 4]);
  });
});

describe('between categories', () => {
  it('swaps one game for another when both are full but one place', () => {
    const games = [
      { guildGameId: 9, ordinal: 1 },
      { guildGameId: 1, ordinal: 0 },
      { guildGameId: 2, ordinal: 0 },
    ];
    const categories = [
      { ordinal: 0, staying: 0 },
      { ordinal: 1, staying: 0 },
    ];
    expect(planCategoryMoves(categories, games, 2)).toEqual([
      { guildGameId: 2, toOrdinal: 1 },
      { guildGameId: 9, toOrdinal: 0 },
    ]);
  });

  it('never fills a category past its limit, and ends up in order', () => {
    const r = random(4);
    for (let i = 0; i < 3000; i++) {
      const capacity = 1 + r.below(6);
      const categories = Array.from({ length: 1 + r.below(4) }, (_, ordinal) => ({
        ordinal,
        staying: r.below(capacity + 1),
      }));
      const places = r.shuffled(
        categories.flatMap((c) => Array<number>(capacity - c.staying).fill(c.ordinal)),
      );
      const games = places
        .slice(0, r.below(places.length + 1))
        .map((ordinal, guildGameId) => ({ guildGameId, ordinal }));
      const at = new Map(games.map((g) => [g.guildGameId, g.ordinal]));
      const moves = planCategoryMoves(categories, games, capacity);
      for (const { guildGameId, toOrdinal } of moves) {
        const inIt = [...at.values()].filter((o) => o === toOrdinal).length;
        expect(inIt + categories[toOrdinal]!.staying).toBeLessThan(capacity);
        expect(at.get(guildGameId)).not.toBe(toOrdinal);
        at.set(guildGameId, toOrdinal);
      }
      const ordinals = games.map((g) => at.get(g.guildGameId)!);
      const inOrder = ordinals.every((o, n) => n === 0 || ordinals[n - 1]! <= o);
      expect(inOrder || (moves.length === 0 && games.length === places.length)).toBe(true);
      expect(
        planCategoryMoves(
          categories,
          games.map((g, n) => ({ ...g, ordinal: ordinals[n]! })),
          capacity,
        ),
      ).toEqual([]);
    }
  });
});

it('compares names without decoration', () => {
  expect(bareName('🎮│counter-strike-2')).toBe(bareName('Counter-Strike 2'));
  expect(bareName('pokémon_go')).toBe('pokemongo');
  expect(bareName('🔥')).toBe('');
});

describe('swappedBetween', () => {
  const swaps = (before: string, after: string) =>
    [...swappedBetween([...before], [...after])].sort().join('');
  it.each([
    ['abcd', 'bacd', 'ab'],
    ['abcdef', 'bacfde', 'ab'],
    ['abcd', 'dabc', ''],
    ['abcd', 'abcd', ''],
    ['abcd', 'badc', 'abcd'],
    ['abc', 'bxac', ''],
  ])('%s to %s', (before, after, expected) => {
    expect(swaps(before, after)).toBe(expected);
  });
});

import { describe, expect, it } from 'vitest';
import {
  lastPosition,
  isMisplaced,
  planEmptyCategories,
  planPlacement,
  planPositions,
  type CategoryState,
} from './categories.js';

const category = (ordinal: number, channels: number, managed = true): CategoryState => ({
  ordinal,
  channels,
  managed,
});
const place = (...categories: CategoryState[]) => planPlacement({ baseName: 'Games', categories });

describe('planPlacement', () => {
  it('makes the first category', () => {
    expect(place()).toEqual({
      ordinal: 0,
      steps: [{ kind: 'create_category', ordinal: 0, name: 'Games' }],
      newCategories: 1,
    });
  });

  it('fills a category to 50 without doing anything to it', () => {
    const plan = { ordinal: 0, steps: [], newCategories: 0 };
    expect(place(category(0, 1))).toEqual(plan);
    expect(place(category(0, 49))).toEqual(plan);
  });

  it('opens another one beside a full one, and moves nothing', () => {
    expect(place(category(0, 50))).toEqual({
      ordinal: 1,
      steps: [{ kind: 'create_category', ordinal: 1, name: 'Games 2' }, { kind: 'sort' }],
      newCategories: 1,
    });
    expect(place(category(1, 50), category(0, 50)).steps[0]).toMatchObject({ name: 'Games 3' });
  });

  it('uses the first one with room, also one that a person renamed', () => {
    expect(place(category(2, 1), category(0, 50), category(1, 49)).ordinal).toBe(1);
    expect(place(category(0, 10, false), category(1, 10)).ordinal).toBe(0);
  });

  it('never uses a name twice after one was deleted', () => {
    expect(place(category(1, 50)).steps[0]).toMatchObject({ ordinal: 2, name: 'Games 3' });
  });

  it('goes by the size it is given', () => {
    const input = { baseName: 'Archived games', categories: [category(0, 2)], capacity: 2 };
    expect(planPlacement(input).steps[0]).toMatchObject({ name: 'Archived games 2' });
  });
});

describe('isMisplaced', () => {
  const known = {
    ours: new Set(['games', 'games 2']),
    archives: new Set(['archive']),
    all: new Set(['games', 'games 2', 'archive', 'genre']),
    isArchive: false,
  };
  const game = (
    parentId: string | null,
    savedParentId: string | null = parentId,
    placedBy: 'bot' | 'person' = 'bot',
  ) => ({ parentId, savedParentId, placedBy });

  it('leaves a channel in any category there is', () => {
    expect(isMisplaced(game('games 2'), known)).toBe(false);
    expect(isMisplaced(game('genre'), known)).toBe(false);
    expect(isMisplaced(game('genre', 'genre', 'person'), known)).toBe(false);
  });

  it('finds one whose category was deleted, whoever had chosen it', () => {
    expect(isMisplaced(game(null, 'gone'), known)).toBe(true);
    expect(isMisplaced(game(null, 'gone', 'person'), known)).toBe(true);
    expect(isMisplaced(game(null, null), known)).toBe(true);
  });

  it('leaves one that a person took out of its category', () => {
    expect(isMisplaced(game(null, 'genre'), known)).toBe(false);
    expect(isMisplaced(game(null, null, 'person'), known)).toBe(false);
  });

  it('keeps archives and games apart', () => {
    expect(isMisplaced(game('archive'), known)).toBe(true);
    const archives = { ...known, ours: known.archives, isArchive: true };
    expect(isMisplaced(game('archive'), archives)).toBe(false);
    expect(isMisplaced(game('games'), archives)).toBe(true);
    expect(isMisplaced(game('genre', 'genre', 'person'), archives)).toBe(false);
  });
});

describe('planEmptyCategories', () => {
  it('deletes empty ones, but not those a person renamed', () => {
    const categories = [category(1, 0), category(0, 0), category(2, 1), category(3, 0, false)];
    expect(planEmptyCategories(categories)).toEqual([
      { kind: 'delete_category', ordinal: 0 },
      { kind: 'delete_category', ordinal: 1 },
    ]);
  });
});

const channel = (id: string, position: number, parentId: string | null = null) => ({
  id,
  position,
  parentId,
  isCategory: parentId === null,
});

describe('planPositions', () => {
  it('sends nothing when all is in order, equal positions included', () => {
    expect(planPositions([channel('1', 0), channel('2', 0)], ['1', '2'])).toEqual([]);
  });

  it("puts a new category after its sibling and keeps the others' order", () => {
    const channels = [channel('1', 0), channel('2', 1), channel('3', 2), channel('9', 3)];
    expect(planPositions(channels, ['2', '9'])).toEqual([
      { id: '9', position: 2 },
      { id: '3', position: 3 },
    ]);
  });

  it('never touches what is in a category', () => {
    const inside = [channel('5', 7, '1'), channel('6', 2, '1'), channel('7', 0, '2')];
    const channels = [channel('2', 0), channel('1', 1), ...inside];
    expect(planPositions(channels, ['1', '2']).map((p) => p.id)).toEqual(['1', '2']);
  });
});

describe('lastPosition', () => {
  const others = [
    channel('1', 0),
    channel('5', 4, '1'),
    channel('6', 9, '1'),
    channel('7', 30, '2'),
  ];

  it('is one more than the highest in the same category', () => {
    expect(lastPosition([...others, channel('8', 3, '1')], '8')).toBe(10);
    // Discord orders equal ones by id, which says nothing about who came first.
    expect(lastPosition([...others, channel('8', 9, '1')], '8')).toBe(10);
  });

  it('is nothing for one that is last already, alone, in no category or unknown', () => {
    expect(lastPosition([...others, channel('8', 10, '1')], '8')).toBeNull();
    expect(lastPosition([...others, channel('8', 0, '3')], '8')).toBeNull();
    expect(lastPosition(others, '1')).toBeNull();
    expect(lastPosition(others, '8')).toBeNull();
  });
});

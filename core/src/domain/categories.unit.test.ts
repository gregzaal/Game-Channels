import { describe, expect, it } from 'vitest';
import {
  categoryName,
  nextMisplaced,
  orderCategories,
  planEmptyCategories,
  planPlacement,
  planPositions,
  type CategoryState,
  type CategoryStep,
  type PlacedGame,
} from './categories.js';
import { compareSortKeys, gameSortKey } from './names.js';

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/** A small category tree that applies steps the way Discord and the engine would. */
class Tree {
  categories: (CategoryState & { name: string })[] = [];
  games: PlacedGame[] = [];
  /** Channels of a person's own, by category. */
  private nextId = 1;
  moves = 0;

  constructor(readonly baseName = 'Games') {}

  add(name: string): CategoryStep[] {
    const sortKey = gameSortKey(name);
    const plan = planPlacement({
      baseName: this.baseName,
      categories: this.categories,
      games: this.games,
      sortKey,
    });
    plan.steps.forEach((step) => this.apply(step));
    const home = this.categories.find((c) => c.ordinal === plan.ordinal)!;
    home.channels++;
    expect(home.channels).toBeLessThanOrEqual(50);
    this.games.push({
      guildGameId: this.nextId++,
      sortKey,
      ordinal: plan.ordinal,
      placedBy: 'bot',
    });
    return plan.steps;
  }

  apply(step: CategoryStep): void {
    const find = (ordinal: number) => this.categories.find((c) => c.ordinal === ordinal)!;
    if (step.kind === 'create_category') {
      const { ordinal, name, rangeStart } = step;
      expect(this.categories.some((c) => c.ordinal === ordinal)).toBe(false);
      this.categories.push({ ordinal, name, rangeStart, managed: true, channels: 0 });
    } else if (step.kind === 'move_channel') {
      const game = this.games.find((g) => g.guildGameId === step.guildGameId)!;
      expect(game.placedBy).toBe('bot');
      find(game.ordinal!).channels--;
      find(step.toOrdinal).channels++;
      expect(find(step.toOrdinal).channels).toBeLessThanOrEqual(50);
      game.ordinal = step.toOrdinal;
      this.moves++;
    } else if (step.kind === 'rename_category') {
      expect(find(step.ordinal).managed).toBe(true);
      find(step.ordinal).name = step.name;
    } else if (step.kind === 'set_range') {
      find(step.ordinal).rangeStart = step.rangeStart;
    } else if (step.kind === 'delete_category') {
      expect(find(step.ordinal).channels).toBe(0);
      this.categories = this.categories.filter((c) => c.ordinal !== step.ordinal);
    }
  }

  names(): string[] {
    return orderCategories(this.categories).map((c) => c.name);
  }
  counts(): number[] {
    return orderCategories(this.categories).map((c) => c.channels);
  }
  consistent(): void {
    expect(nextMisplaced(this.categories, this.games)).toBeNull();
    const inOrder = orderCategories(this.categories).flatMap((c) =>
      this.games
        .filter((g) => g.ordinal === c.ordinal && g.placedBy === 'bot')
        .map((g) => g.sortKey)
        .sort(compareSortKeys),
    );
    expect(inOrder).toEqual([...inOrder].sort(compareSortKeys));
  }
}

/** Names spread evenly over the alphabet: "aa", "ba", ... "ab", "bb", ... */
const spread = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => LETTERS[i % 26]! + LETTERS[Math.floor(i / 26)]!);

describe('planPlacement', () => {
  it('makes one category and fills it to 50 without moving anything', () => {
    const tree = new Tree();
    expect(tree.add('Factorio')).toEqual([
      { kind: 'create_category', ordinal: 0, name: 'Games', rangeStart: null },
    ]);
    for (const name of spread(49)) expect(tree.add(name)).toEqual([]);
    expect(tree.names()).toEqual(['Games']);
    expect(tree.counts()).toEqual([50]);
  });

  it('splits in half by letter for the 51st, moving about 25 channels once', () => {
    const tree = new Tree();
    for (const name of spread(51)) tree.add(name);
    expect(tree.names()).toEqual(['Games A–M', 'Games N–Z']);
    expect(tree.counts()).toEqual([26, 25]);
    expect(tree.moves).toBeGreaterThanOrEqual(24);
    expect(tree.moves).toBeLessThanOrEqual(26);
    tree.consistent();
  });

  it('says what a split does, in a safe order', () => {
    const tree = new Tree();
    for (const name of spread(50)) tree.add(name);
    const steps = tree.add('zz').map((s) => s.kind);
    expect(steps[0]).toBe('create_category');
    expect(new Set(steps.slice(1, -2))).toEqual(new Set(['move_channel']));
    expect(steps.slice(-2)).toEqual(['rename_category', 'sort']);
  });

  it('later splits touch only the full category', () => {
    const tree = new Tree();
    for (const name of spread(51)) tree.add(name);
    const upper = tree.games.filter((g) => g.ordinal === 1).map((g) => g.guildGameId);
    for (let i = 0; i < 30; i++) tree.add(`b${LETTERS[i % 26]!}${i}`);
    expect(tree.categories).toHaveLength(3);
    for (const id of upper) {
      expect(tree.games.find((g) => g.guildGameId === id)!.ordinal).toBe(1);
    }
    expect(tree.names().at(-1)).toBe('Games N–Z');
    tree.consistent();
  });

  it('uses more letters when names share the first', () => {
    const tree = new Tree();
    for (let i = 0; i < 51; i++) tree.add(`C${LETTERS[i % 26]!}${LETTERS[i % 7]!}${i}`);
    expect(tree.names()).toEqual(['Games A–Cm', 'Games Cn–Z']);
    tree.consistent();
  });

  it('does not settle for a lopsided single letter', () => {
    const tree = new Tree();
    for (let i = 0; i < 50; i++) tree.add(`Call of Duty ${LETTERS[i % 25]!}${i}`);
    tree.add('Zelda');
    expect(Math.max(...tree.counts())).toBeLessThanOrEqual(33);
    expect(tree.names()[1]).toMatch(/^Games Call of duty [a-z]–Z$/);
    tree.consistent();
  });

  it('still finds room when every name is the same', () => {
    const tree = new Tree();
    for (let i = 0; i < 120; i++) tree.add('Doom');
    expect(tree.counts().reduce((a, b) => a + b)).toBe(120);
    expect(tree.moves).toBe(0);
    tree.consistent();
  });

  it('handles digits, symbols and other scripts', () => {
    const tree = new Tree();
    for (let i = 0; i < 51; i++) tree.add(`${i % 10} game ${i}`);
    expect(tree.names()).toEqual(['Games 0–4', 'Games 5–Z']);

    const cyrillic = new Tree();
    const letters = 'абвгдежзик';
    for (let i = 0; i < 51; i++) cyrillic.add(`${letters[i % 10]!}${i}`);
    expect(cyrillic.names()).toEqual(['Games A–Д', 'Games Е–К']);
    cyrillic.consistent();

    const mixed = new Tree();
    for (const name of spread(26)) mixed.add(name);
    for (let i = 0; i < 26; i++) mixed.add(String.fromCodePoint(0x4e00 + i * 40));
    mixed.consistent();
    expect(mixed.counts().every((c) => c >= 20)).toBe(true);
    expect(mixed.names()[0]).toMatch(/^Games A–[YZ]$/);
  });

  it('puts names below the first range in the first category', () => {
    const categories = [{ ordinal: 3, rangeStart: 'm', managed: true, channels: 1 }];
    expect(
      planPlacement({ baseName: 'Games', categories, games: [], sortKey: 'abc' }),
    ).toMatchObject({ ordinal: 3, steps: [] });
  });

  it('splits the archive the same way', () => {
    const tree = new Tree('Archived games');
    for (const name of spread(51)) tree.add(name);
    expect(tree.names()).toEqual(['Archived games A–M', 'Archived games N–Z']);
  });

  describe("people's own arrangements", () => {
    it('never moves a channel a person placed, and still counts it', () => {
      const tree = new Tree();
      for (const name of spread(50)) tree.add(name);
      const placed = tree.games.filter((_, i) => i % 5 === 0);
      for (const game of placed) game.placedBy = 'person';
      tree.add('zz');
      expect(placed.every((g) => g.ordinal === 0)).toBe(true);
      expect(Math.max(...tree.counts())).toBeLessThanOrEqual(33);
    });

    it("works around a category half full of a person's channels", () => {
      const tree = new Tree();
      for (const name of spread(20)) tree.add(name);
      tree.categories[0]!.channels += 30;
      for (const name of spread(60).slice(20)) tree.add(name);
      expect(tree.counts().reduce((a, b) => a + b)).toBe(90);
      tree.consistent();
    });

    it("leaves a category to its person's channels when they nearly fill it", () => {
      const tree = new Tree();
      for (const name of spread(5)) tree.add(name);
      tree.categories[0]!.channels += 45;
      tree.add('mm');
      // All five of the bot's moved, instead of splitting off one or two.
      expect(tree.counts()).toEqual([45, 6]);
      expect(tree.moves).toBe(5);
      for (const name of spread(40)) tree.add(name);
      expect(tree.categories).toHaveLength(2);
    });

    it('opens a new category when the full one holds nothing of ours', () => {
      const tree = new Tree();
      tree.add('aa');
      tree.categories[0]!.channels = 50;
      tree.games = [];
      expect(tree.add('bb')).toMatchObject([
        { kind: 'create_category', rangeStart: null },
        { kind: 'sort' },
      ]);
      expect(tree.counts()).toEqual([50, 1]);
    });

    it('fills a renamed category but neither splits nor renames it', () => {
      const tree = new Tree();
      for (const name of spread(50)) tree.add(name);
      Object.assign(tree.categories[0]!, { managed: false, name: 'Our games' });
      tree.add('zz');
      expect(tree.names()).toEqual(['Our games', 'Games']);
      expect(tree.counts()).toEqual([50, 1]);
      expect(tree.moves).toBe(0);
      tree.consistent();
      for (const name of spread(60)) tree.add(`${name}x`);
      expect(tree.counts()[0]).toBe(50);
      expect(tree.names()[0]).toBe('Our games');
    });
  });
});

describe('an interrupted split', () => {
  it('finishes from wherever it stopped', () => {
    const full = () => {
      const tree = new Tree();
      for (const name of spread(50)) tree.add(name);
      return tree;
    };
    const { steps } = planPlacement({ baseName: 'Games', ...pick(full()), sortKey: 'zz' });
    for (let stop = 1; stop <= steps.length; stop++) {
      const tree = full();
      steps.slice(0, stop).forEach((s) => tree.apply(s));
      for (let i = 0; ; i++) {
        expect(i).toBeLessThan(60);
        const game = nextMisplaced(tree.categories, tree.games);
        if (!game) break;
        const plan = planPlacement({
          baseName: 'Games',
          categories: tree.categories,
          games: tree.games.filter((g) => g !== game),
          sortKey: game.sortKey,
        });
        expect(plan.steps).toEqual([]);
        tree.apply({
          kind: 'move_channel',
          guildGameId: game.guildGameId,
          toOrdinal: plan.ordinal,
        });
      }
      expect(tree.counts().reduce((a, b) => a + b)).toBe(50);
      expect(Math.max(...tree.counts())).toBeLessThanOrEqual(27);
    }
  });
});

describe('nextMisplaced', () => {
  const categories: CategoryState[] = [
    { ordinal: 0, rangeStart: null, managed: true, channels: 1 },
    { ordinal: 1, rangeStart: 'm', managed: true, channels: 1 },
  ];
  const game = (sortKey: string, ordinal: number | null, placedBy: 'bot' | 'person' = 'bot') => ({
    guildGameId: 1,
    sortKey,
    ordinal,
    placedBy,
  });

  it('finds channels in the wrong range or in no category', () => {
    expect(nextMisplaced(categories, [game('abc', 0)])).toBeNull();
    expect(nextMisplaced(categories, [game('zoo', 0)])).toMatchObject({ sortKey: 'zoo' });
    expect(nextMisplaced(categories, [game('abc', 1)])).toMatchObject({ sortKey: 'abc' });
    expect(nextMisplaced(categories, [game('abc', null)])).toMatchObject({ sortKey: 'abc' });
  });

  it('leaves alone what a person placed', () => {
    expect(nextMisplaced(categories, [game('zoo', 0, 'person'), game('a', null, 'person')])).toBe(
      null,
    );
  });
});

describe('planEmptyCategories', () => {
  const category = (
    ordinal: number,
    rangeStart: string | null,
    channels: number,
    managed = true,
  ) => ({
    ordinal,
    rangeStart,
    channels,
    managed,
  });
  const plan = (categories: CategoryState[]) =>
    planEmptyCategories({ baseName: 'Games', categories, games: [] });

  it('gives the range of an empty category to its neighbour', () => {
    expect(plan([category(0, null, 5), category(1, 'm', 0)])).toEqual([
      { kind: 'delete_category', ordinal: 1 },
      { kind: 'rename_category', ordinal: 0, name: 'Games' },
    ]);
    expect(plan([category(0, null, 0), category(1, 'm', 5), category(2, 't', 5)])).toEqual([
      { kind: 'set_range', ordinal: 1, rangeStart: null },
      { kind: 'delete_category', ordinal: 0 },
      { kind: 'rename_category', ordinal: 1, name: 'Games A–S' },
    ]);
  });

  it('keeps half-empty categories, and those a person renamed', () => {
    expect(plan([category(0, null, 1), category(1, 'm', 1)])).toEqual([]);
    expect(plan([category(0, null, 0, false)])).toEqual([]);
  });

  it('deletes the last one too', () => {
    expect(plan([category(0, null, 0)])).toEqual([{ kind: 'delete_category', ordinal: 0 }]);
  });
});

describe('categoryName', () => {
  const name = (starts: (string | null)[], index: number, keys: string[] = []) =>
    categoryName(
      'Games',
      starts.map((rangeStart, ordinal) => ({ ordinal, rangeStart, managed: true, channels: 1 })),
      index,
      keys,
    );

  it.each([
    [[null], 0, 'Games'],
    [[null, 'm'], 0, 'Games A–L'],
    [[null, 'm'], 1, 'Games M–Z'],
    [[null, 'can', 'g'], 0, 'Games A–Cam'],
    [[null, 'can', 'g'], 1, 'Games Can–F'],
    [[null, 'a'], 0, 'Games 0–9'],
    [[null, '5'], 0, 'Games 0–4'],
    [[null, 'm', 'n'], 1, 'Games M'],
    [[null, 'ca'], 0, 'Games A–B'],
    [[null, 'c', 'ca'], 1, 'Games C'],
  ] as [(string | null)[], number, string][])('%j number %i is %s', (starts, index, expected) => {
    expect(name(starts, index)).toBe(expected);
  });
});

describe('planPositions', () => {
  const channel = (id: string, position: number, parentId: string | null = null) => ({
    id,
    position,
    parentId,
    isCategory: parentId === null,
  });
  const games = (...entries: [string, string][]) =>
    entries.map(([channelId, sortKey]) => ({ channelId, sortKey }));

  it('sends nothing when all is in order, equal positions included', () => {
    const channels = [channel('1', 0), channel('5', 3, '1'), channel('6', 3, '1')];
    expect(planPositions(channels, ['1'], games(['5', 'a'], ['6', 'b']))).toEqual([]);
  });

  it('puts a new channel in place by name', () => {
    const channels = [
      channel('1', 0),
      channel('5', 0, '1'),
      channel('6', 1, '1'),
      channel('7', 9, '1'),
    ];
    expect(planPositions(channels, ['1'], games(['5', 'a'], ['6', 'c'], ['7', 'b']))).toEqual([
      { id: '7', position: 1 },
      { id: '6', position: 2 },
    ]);
  });

  it("leaves a person's channels where they are", () => {
    const channels = [
      channel('1', 0),
      channel('5', 0, '1'),
      channel('8', 1, '1'),
      channel('6', 2, '1'),
    ];
    expect(planPositions(channels, ['1'], games(['5', 'b'], ['6', 'a']))).toEqual([
      { id: '6', position: 0 },
      { id: '5', position: 2 },
    ]);
  });

  it("puts a new category after its sibling and keeps the others' order", () => {
    const channels = [channel('1', 0), channel('2', 1), channel('3', 2), channel('9', 3)];
    expect(planPositions(channels, ['2', '9'], [])).toEqual([
      { id: '9', position: 2 },
      { id: '3', position: 3 },
    ]);
  });
});

function pick(tree: Tree) {
  return { categories: tree.categories, games: tree.games };
}

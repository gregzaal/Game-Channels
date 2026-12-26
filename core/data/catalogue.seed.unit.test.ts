import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normaliseGameName } from '../src/domain/names.js';

interface SeedGame {
  name: string;
  kind: 'game' | 'app';
  commonRank?: number;
  names?: string[];
  applicationIds?: string[];
}

const seed = JSON.parse(
  readFileSync(new URL('./catalogue.seed.json', import.meta.url), 'utf8'),
) as { version: number; games: SeedGame[] };

// Stricter than the bot's own matching, so near-duplicates are caught too. Trademark signs go
// first, because NFKC would turn ™ into the letters "TM".
const key = (name: string) =>
  name
    .replace(/[®™©]/g, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');

describe('catalogue seed', () => {
  it('has a positive integer version', () => {
    expect(Number.isInteger(seed.version)).toBe(true);
    expect(seed.version).toBeGreaterThan(0);
  });

  it('holds only well-formed entries', () => {
    const allowed = ['name', 'kind', 'commonRank', 'names', 'applicationIds'];
    for (const game of seed.games) {
      expect(Object.keys(game).filter((k) => !allowed.includes(k))).toEqual([]);
      expect(['game', 'app']).toContain(game.kind);
      for (const name of [game.name, ...(game.names ?? [])]) {
        expect(name).toBe(name.trim());
        expect(key(name)).not.toBe('');
      }
    }
  });

  it('ranks at most 25 common games, uniquely from 1', () => {
    const common = seed.games.filter((game) => game.commonRank !== undefined);
    expect(common.length).toBeLessThanOrEqual(25);
    expect(common.filter((game) => game.kind !== 'game')).toEqual([]);
    const ranks = common.map((game) => game.commonRank!).sort((a, b) => a - b);
    expect(ranks).toEqual(ranks.map((_, i) => i + 1));
  });

  it('lists application ids as snowflake strings, each only once', () => {
    const ids = seed.games.flatMap((game) => game.applicationIds ?? []);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(typeof id).toBe('string');
      expect(id).toMatch(/^\d{17,20}$/);
    }
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('never gives one name to two games', () => {
    const owner = new Map<string, string>();
    const clashes: string[] = [];
    for (const game of seed.games) {
      for (const k of [game.name, ...(game.names ?? [])].map(key)) {
        const other = owner.get(k);
        if (other !== undefined && other !== game.name) clashes.push(`${k}: ${other} / ${game.name}`);
        owner.set(k, game.name);
      }
    }
    expect(clashes).toEqual([]);
  });

  it('lists no name that the bot would already match without it', () => {
    const names = seed.games.flatMap((game) => [game.name, ...(game.names ?? [])]);
    const seen = new Set<string>();
    const repeats = names.filter((name) => {
      const k = normaliseGameName(name);
      if (seen.has(k)) return true;
      seen.add(k);
      return false;
    });
    expect(repeats).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { searchByName } from './searchNames.js';

const games = [
  'Rust',
  'Counter-Strike 2',
  "Baldur's Gate 3",
  'Pokémon Champions',
  'Hollow Knight',
  'Hollow Knight: Silksong',
  'Factorio',
  '原神',
];
const find = (typed: string) => searchByName(typed, games, (g) => g).map((f) => f.item);

describe('searchByName', () => {
  it.each([
    ['rust', 'Rust'],
    ['RUST ', 'Rust'],
    ['cs2', 'Counter-Strike 2'],
    ['counterstrike', 'Counter-Strike 2'],
    ['conter strike', 'Counter-Strike 2'],
    ['strike', 'Counter-Strike 2'],
    ['bg3', "Baldur's Gate 3"],
    ['baulders gate', "Baldur's Gate 3"],
    ['pokemon', 'Pokémon Champions'],
    ['silksnog', 'Hollow Knight: Silksong'],
    ['hollow silk', 'Hollow Knight: Silksong'],
    ['facotrio', 'Factorio'],
    ['原', '原神'],
  ])('%s finds %s', (typed, game) => {
    expect(find(typed)[0]).toBe(game);
  });

  it('puts the exact name first, and says that it is exact', () => {
    const [first, second] = searchByName('hollow knight', games, (g) => g);
    expect(first).toEqual({ item: 'Hollow Knight', match: 0 });
    expect(second?.match).toBe(1);
  });

  it('keeps the order for an empty query and finds nothing for nonsense', () => {
    expect(find('')).toEqual(games);
    expect(find('zzzzzz')).toEqual([]);
    expect(find('xy')).toEqual([]);
  });
});

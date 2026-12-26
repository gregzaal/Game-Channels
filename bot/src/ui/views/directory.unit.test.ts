import { describe, expect, it } from 'vitest';
import { COUNTS, HOSTILE, checkMessage, list, longName } from '../testUtils.js';
import { directoryView } from './directory.js';

const games = (n: number, name = longName) =>
  list(n, (i) => ({ id: i + 1, name: name(i), members: i, week: i % 40 }));

describe('directory', () => {
  it.each(COUNTS)('fits with %i games, with and without collapsibles', (n) => {
    for (const plain of [false, true]) {
      const json = JSON.stringify(checkMessage(directoryView({ games: games(n) }, { plain })));
      if (plain) expect(json).not.toContain('"type":24');
    }
  });

  it.each(COUNTS)('fits with %i short names', (n) => {
    checkMessage(directoryView({ games: games(n, (i) => `Game ${i}`) }));
  });

  it('lists everything when it can, and says how many it left out when it cannot', () => {
    const all = JSON.stringify(directoryView({ games: games(88, (i) => `G${i}`) }).components);
    expect(all).not.toContain('more. Use /join');
    const cut = JSON.stringify(directoryView({ games: games(480) }).components);
    expect(cut).toMatch(/And \d+ more\. Use \/join/);
  });

  it('neutralises a hostile name', () => {
    const json = JSON.stringify(checkMessage(directoryView({ games: games(1, () => HOSTILE) })));
    expect(json).not.toContain('@everyone');
    expect(json).not.toContain('<@1>');
    expect(json).not.toContain('**x**');
  });
});

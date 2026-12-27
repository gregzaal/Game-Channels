import { expect, it } from 'vitest';
import { BOT_ACCESS } from '../domain/overwrites.js';
import { FakeGuild } from './fakeGuild.js';

it('gives no two servers the same id, not even in the same moment', () => {
  const now = Date.now();
  const [one, two] = [1n, 2n].map((n) => {
    const guild = new FakeGuild(BOT_ACCESS, String(n << 22n), '1', () => now);
    return guild.createChannel({ kind: 'text', name: 'factorio' }).id;
  });
  expect(one).not.toBe(two);
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  channelSlug,
  cleanGameName,
  compareSortKeys,
  gameSortKey,
  markdownGameName,
  MAX_CHANNEL_NAME,
  MAX_GAME_NAME,
  normaliseGameName,
  truncate,
} from './names.js';

describe('normaliseGameName', () => {
  it.each([
    ['Call of Duty®: Modern Warfare® II', 'Call of Duty: Modern Warfare II'],
    ['Call of Duty® : Modern Warfare®  II', 'Call of Duty: Modern Warfare II'],
    ['VALORANT', 'Valorant'],
    ['ELDEN RING™ NIGHTREIGN', 'Elden Ring Nightreign'],
    ['Baldur’s Gate 3', "Baldur's Gate 3"],
    ["Tom Clancy's Rainbow Six® Siege", 'TOM CLANCY’S  RAINBOW SIX SIEGE'],
    ['Warhammer 40,000: Darktide', 'Warhammer 40,000 : Darktide'],
    ['Half‑Life 2', 'Half-Life 2'],
    ['NieR – Automata', 'NieR - Automata'],
    ['Counter-Strike: Global Offensive', 'Counter Strike Global Offensive'],
    ['Elite: Dangerous', 'Elite Dangerous'],
    ['Pokémon', 'Poke\u0301mon'],
    ['ＦＩＮＡＬ ＦＡＮＴＡＳＹ', 'Final Fantasy'],
    ['Rust\u200b', 'rust'],
    [' Hades\u00a0II ', 'hades ii'],
    ['Doom (TM)', 'DOOM'],
    ['İSTANBUL', 'i̇stanbul'],
  ])('%s is %s', (a, b) => {
    expect(normaliseGameName(a)).toBe(normaliseGameName(b));
  });

  it.each([
    ['Overwatch', 'Overwatch 2'],
    ['Call of Duty: Modern Warfare II', 'Call of Duty: Modern Warfare III'],
    ['Portal', 'Portal!'],
    ['Pokémon', 'Pokemon'],
    ['Battlefield 6', 'Battlefield 6 Open Beta'],
  ])('%s is not %s', (a, b) => {
    expect(normaliseGameName(a)).not.toBe(normaliseGameName(b));
  });

  it('does not turn a trademark sign into letters', () => {
    expect(normaliseGameName('Rocket League™')).toBe('rocket league');
  });

  it('is empty for a name of marks and spaces only', () => {
    expect(normaliseGameName(' ™ \u200b ')).toBe('');
  });

  it('gives the same result when applied twice, for every name in the seed', () => {
    for (const name of seedNames()) {
      expect(normaliseGameName(normaliseGameName(name))).toBe(normaliseGameName(name));
    }
  });
});

describe('cleanGameName', () => {
  it.each([
    ['Call of Duty®: Black Ops 6™', 'Call of Duty: Black Ops 6'],
    ['HELLDIVERS™ 2', 'HELLDIVERS 2'],
    ['*batteries not included', '*batteries not included'],
    ['S.T.A.L.K.E.R. 2', 'S.T.A.L.K.E.R. 2'],
    ['a\nb\tc', 'a b c'],
    ['原神', '原神'],
    ['!!!', '!!!'],
  ])('%j becomes %j', (raw, clean) => {
    expect(cleanGameName(raw)).toBe(clean);
  });

  it.each([
    ['<@123456789012345678> Simulator', 'Simulator'],
    ['<@&123> <#456> <@!789> Game', 'Game'],
    ['Play <:pog:123456> now', 'Play now'],
    ['@everyone free nitro', 'everyone free nitro'],
    ['@@everyone', 'everyone'],
    ['@h\u200bere', 'here'],
    ['Free at https://example.com/x now', 'Free at now'],
    ['discord.gg/abc Game', 'Game'],
    ['</setup:123456> Game', 'Game'],
  ])('takes mentions and links out of %j', (raw, clean) => {
    expect(cleanGameName(raw)).toBe(clean);
  });

  it('leaves no working mention when removing one would join another', () => {
    expect(cleanGameName('<@<@1>23> Game')).not.toMatch(/<@\d+>/);
    expect(cleanGameName('@@everyoneeveryone')).not.toContain('@everyone');
  });

  it.each([
    'Get skins https:/(t(r)m)/evil.com/x',
    'https:/(t(t(r)m)m)/evil.com',
    'https:/™/evil.com',
    'https ://evil.com',
    '1https://evil.com',
    'éhttps://evil.com',
    '[free](https://evil.com)',
    'xdiscord.g™g/abc',
  ])('leaves no link in %j', (raw) => {
    expect(cleanGameName(raw) ?? '').not.toMatch(/:\/\/|discord\.gg\//);
  });

  it('keeps no more than three marks on a letter', () => {
    expect(cleanGameName(`Z${'\u0335'.repeat(40)}algo`)).toBe('Z\u0335\u0335\u0335algo');
    for (const name of ['हिंदी', 'ที่นี่', 'Tiếng Việt', '1️⃣ Game']) {
      expect(cleanGameName(name)).toBe(name.normalize('NFC'));
    }
  });

  it('cleans whatever pieces a name is put together from, in one go', () => {
    const pieces = (
      'https http : / // :// www. evil.com discord .gg /x ™ (tm) (r) ( ) t r m c < @ ! & # > ' +
      '<@ 123 everyone here <t: :R> \\ [ ] * _ 1 é \u0301 \u0335\u0335 \u200b \u202e 🎮 , a'
    ).split(' ');
    pieces.push(' ', '\n');
    // A fixed sequence, so that a failure can be repeated.
    let seed = 1;
    const pick = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 50_000; i++) {
      const raw = Array.from({ length: 1 + pick(14) }, () => pieces[pick(pieces.length)]).join('');
      const clean = cleanGameName(raw);
      if (clean === null) continue;
      expect(cleanGameName(clean), raw).toBe(clean);
      for (const shown of [clean, markdownGameName(clean)]) {
        expect(shown, raw).not.toMatch(
          /:\/\/|discord\.gg\/|@everyone|@here|<@[!&]?\d+>|\p{M}{4}|[\u200b\u202e\n]/iu,
        );
      }
      expect(clean.length).toBeLessThanOrEqual(MAX_GAME_NAME);
    }
  });

  it.each(['', '   ', '\u200b\u2800', '™', '<@123>', 'https://example.com'])(
    'is null for %j',
    (raw) => {
      expect(cleanGameName(raw)).toBeNull();
    },
  );

  it('removes characters that reorder text', () => {
    expect(cleanGameName('abc\u202egnp.exe')).toBe('abcgnp.exe');
  });

  it('caps the length without splitting a character', () => {
    const clean = cleanGameName('🎮'.repeat(80))!;
    expect(clean.length).toBeLessThanOrEqual(MAX_GAME_NAME);
    expect(clean).toBe('🎮'.repeat(50));
  });

  it('leaves the names in the seed readable', () => {
    for (const name of seedNames()) expect(cleanGameName(name)).toBe(name);
  });
});

describe('channelSlug', () => {
  it.each([
    ["Baldur's Gate 3", 'baldurs-gate-3'],
    ['Counter-Strike 2', 'counter-strike-2'],
    ['Call of Duty®: Modern Warfare® II', 'call-of-duty-modern-warfare-ii'],
    ['  .hack//G.U. ', 'hack-g-u'],
    ['Pokémon', 'pokémon'],
    ['原神', '原神'],
    ['Мир танков', 'мир-танков'],
    ['!!!', 'game-42'],
    ['🎮', 'game-42'],
    ['', 'game-42'],
  ])('%s becomes %s', (name, slug) => {
    expect(channelSlug(name, 42)).toBe(slug);
  });

  it('fits in a channel name and never ends in a dash', () => {
    const slug = channelSlug(`${'a'.repeat(99)} b`, 1);
    expect(slug.length).toBeLessThanOrEqual(MAX_CHANNEL_NAME);
    expect(slug).toBe('a'.repeat(99));
  });

  it('gives every game in the seed a usable name', () => {
    for (const name of seedNames()) {
      expect(channelSlug(name, 1)).toMatch(/^[\p{L}\p{N}][\p{L}\p{N}\p{M}-]*$/u);
    }
  });
});

describe('sort keys', () => {
  it('orders symbols, digits, Latin, then other scripts', () => {
    const sorted = [
      '.hack',
      '100%',
      '7 Days to Die',
      'apex',
      'Elden Ring',
      'Élite',
      'Zelda',
      'Мир',
      '原神',
    ];
    expect(
      [...sorted].reverse().sort((a, b) => compareSortKeys(gameSortKey(a), gameSortKey(b))),
    ).toEqual(sorted);
  });

  it('ignores case, accents and punctuation inside a name', () => {
    expect(gameSortKey('Counter-Strike 2')).toBe('counter strike 2');
    expect(gameSortKey("Baldur's Gate 3")).toBe('baldurs gate 3');
    expect(gameSortKey('ŁÓDŹ')).toBe('lodz');
  });

  it('keeps vowel signs of scripts that need them', () => {
    expect(gameSortKey('हिंदी')).toBe('हिंदी'.normalize('NFC'));
    expect(gameSortKey('한국')).toBe('한국');
  });

  it('is never empty', () => {
    expect(gameSortKey('!!!')).toBe('!');
    expect(gameSortKey('🎮')).toBe('!');
  });

  it('compares by code point', () => {
    // U+1F3AE is stored as units starting at U+D83C, below U+FF21.
    expect(compareSortKeys('\u{1f3ae}', '\uff21')).toBeGreaterThan(0);
    expect(compareSortKeys('a', 'a')).toBe(0);
    expect(compareSortKeys('a', 'ab')).toBeLessThan(0);
  });
});

describe('markdownGameName', () => {
  it.each([
    ['*batteries not included', '\\*batteries not included'],
    ['_observer', '\\_observer'],
    ['>observer_', '\\>observer\\_'],
    ['[REDACTED]', '\\[REDACTED\\]'],
    ['# Big', '\\# Big'],
    ['- item', '\\- item'],
    ['1. First', '1\\. First'],
    ['a || b', 'a \\|\\| b'],
    ['Half-Life 2', 'Half-Life 2'],
    ['C:\\', 'C:\\\\'],
  ])('%s becomes %s', (name, escaped) => {
    expect(markdownGameName(name)).toBe(escaped);
  });
});

describe('truncate', () => {
  it('counts the ellipsis', () => {
    expect(truncate('abcdef', 4, '…')).toBe('abc…');
    expect(truncate('abcd', 4, '…')).toBe('abcd');
  });
});

function seedNames(): string[] {
  const seed = JSON.parse(
    readFileSync(new URL('../../data/catalogue.seed.json', import.meta.url), 'utf8'),
  ) as { games: { name: string; names?: string[] }[] };
  return seed.games.flatMap((g) => [g.name, ...(g.names ?? [])]);
}

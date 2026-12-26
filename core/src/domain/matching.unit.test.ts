import { describe, expect, it } from 'vitest';
import type { MatchDisposition } from './gameTypes.js';
import {
  baseGameName,
  isGameActivity,
  looksLikeSameGame,
  plausiblySameGame,
  resolveActivity,
  type CatalogueGame,
  type CatalogueLookup,
  type GuildMatch,
  type GuildMatchLookup,
} from './matching.js';
import { normaliseGameName } from './names.js';

const FACTORIO: CatalogueGame = { id: 1, name: 'Factorio', kind: 'game' };
const COD: CatalogueGame = { id: 2, name: 'Call of Duty', kind: 'game' };
const MW3: CatalogueGame = { id: 3, name: 'Call of Duty: Modern Warfare III', kind: 'game' };
const BLENDER: CatalogueGame = { id: 4, name: 'Blender', kind: 'app' };
const BF6: CatalogueGame = { id: 5, name: 'Battlefield 6', kind: 'game' };
const BF6_BETA: CatalogueGame = { id: 6, name: 'Battlefield 6 Open Beta', kind: 'unknown' };

function catalogue(
  games: CatalogueGame[],
  ids: Record<string, CatalogueGame> = {},
): CatalogueLookup {
  const names = new Map(games.map((g) => [normaliseGameName(g.name), g]));
  return { byName: (n) => names.get(n), byApplicationId: (id) => ids[id] };
}
function guild(rows: [CatalogueGame, MatchDisposition, number?][] = []): GuildMatchLookup {
  const map = new Map<number, GuildMatch>(
    rows.map(([g, disposition, guildGameId]) => [
      g.id,
      { disposition, guildGameId: guildGameId ?? null },
    ]),
  );
  return { get: (id) => map.get(id) };
}
const playing = (name: string, applicationId?: string) => ({ type: 0, name, applicationId });
const ALL = [FACTORIO, COD, MW3, BLENDER, BF6];

describe('isGameActivity', () => {
  it('takes Playing only', () => {
    expect([0, 1, 2, 3, 4, 5].filter(isGameActivity)).toEqual([0]);
  });
});

describe('baseGameName', () => {
  it.each([
    ['Battlefield 6 Open Beta', 'Battlefield 6'],
    ['ARC Raiders Playtest', 'ARC Raiders'],
    ['Marathon Closed Alpha', 'Marathon'],
    ['Hollow Knight: Silksong Demo', 'Hollow Knight: Silksong'],
    ['Overwatch 2 (Demo)', 'Overwatch 2'],
    ['Path of Exile 2 - Beta', 'Path of Exile 2'],
    ['PUBG: Test Server', 'PUBG'],
    ['World of Warcraft Public Test Realm', 'World of Warcraft'],
    ['Diablo IV PTR', 'Diablo IV'],
    ['Game Open Beta 2', 'Game'],
    ['Game Open Beta Demo', 'Game'],
  ])('%s belongs to %s', (name, base) => {
    expect(baseGameName(name)).toBe(base);
  });

  it.each([
    'Street Fighter Alpha',
    'Demo',
    'Open Beta',
    'Demolition Racer',
    'Alphabeta',
    'Overwatch 2',
    'Test Drive Unlimited',
    'Democracy 4',
  ])('%s stands by itself', (name) => {
    expect(baseGameName(name)).toBeNull();
  });
});

describe('plausiblySameGame', () => {
  it.each([
    ['PUBG: BATTLEGROUNDS', 'PLAYERUNKNOWN’S BATTLEGROUNDS', true],
    ['Star Craft', 'StarCraft', true],
    ['Halo Infinite', 'Forza Horizon 5', false],
    ['Overwatch', 'Overwatch 2', false],
    ['Diablo III', 'Diablo IV', false],
    ['The Forest', 'The Finals', false],
  ])('%s and %s: %s', (a, b, expected) => {
    expect(plausiblySameGame(a, b)).toBe(expected);
    expect(plausiblySameGame(b, a)).toBe(expected);
  });
});

describe('resolveActivity', () => {
  it('drops what is not a game', () => {
    const lookups = [catalogue(ALL), guild()] as const;
    expect(resolveActivity({ type: 2, name: 'Spotify' }, ...lookups)).toEqual({
      kind: 'drop',
      reason: 'activity_type',
    });
    expect(resolveActivity(playing(' ™ '), ...lookups)).toEqual({
      kind: 'drop',
      reason: 'no_name',
    });
    expect(resolveActivity(playing('Blender'), ...lookups)).toEqual({
      kind: 'drop',
      reason: 'app',
    });
  });

  it('counts an app where an admin gave it a channel', () => {
    expect(
      resolveActivity(playing('Blender'), catalogue(ALL), guild([[BLENDER, 'match', 40]])),
    ).toMatchObject({ kind: 'game', gameId: 4, guildGameId: 40 });
  });

  it.each([
    ['ignore', 'ignored'],
    ['never_suggest', 'never_suggest'],
  ] as const)('drops a game the server marked %s', (disposition, reason) => {
    expect(
      resolveActivity(playing('Factorio'), catalogue(ALL), guild([[FACTORIO, disposition]])),
    ).toEqual({ kind: 'drop', reason });
  });

  it('finds a game by any spelling of its name, and learns the id', () => {
    expect(resolveActivity(playing('FACTORIO™', '99'), catalogue(ALL), guild())).toEqual({
      kind: 'game',
      gameId: 1,
      guildGameId: null,
      learn: [{ kind: 'application_id', gameId: 1, applicationId: '99' }],
      newAlias: null,
    });
  });

  it('follows a known id to a renamed game, and learns the name', () => {
    expect(
      resolveActivity(
        playing('Factorio: Space Age', '99'),
        catalogue(ALL, { 99: FACTORIO }),
        guild(),
      ),
    ).toMatchObject({
      kind: 'game',
      gameId: 1,
      learn: [
        {
          kind: 'name',
          gameId: 1,
          normName: 'factorio space age',
          name: 'Factorio: Space Age',
        },
      ],
    });
  });

  it('keeps known games apart when they share an id', () => {
    expect(
      resolveActivity(playing(MW3.name, '99'), catalogue(ALL, { 99: COD }), guild()),
    ).toMatchObject({ kind: 'game', gameId: 3, learn: [] });
  });

  it('prefers whichever candidate the server already has', () => {
    expect(
      resolveActivity(
        playing(MW3.name, '99'),
        catalogue(ALL, { 99: { ...COD, name: 'Call of Duty III' } }),
        guild([[COD, 'match', 20]]),
      ),
    ).toMatchObject({ kind: 'game', gameId: 2, guildGameId: 20 });
  });

  it('does not merge unrelated games that a tool reports under one id', () => {
    expect(
      resolveActivity(playing('Stardew Valley', '99'), catalogue(ALL, { 99: FACTORIO }), guild()),
    ).toEqual({
      kind: 'create',
      games: [{ name: 'Stardew Valley', normName: 'stardew valley', applicationId: null }],
    });
  });

  it("never uses a console's own id", () => {
    const xbox = '438122941302046720';
    expect(
      resolveActivity(playing('Factorio Two', xbox), catalogue(ALL, { [xbox]: FACTORIO }), guild()),
    ).toEqual({
      kind: 'create',
      games: [{ name: 'Factorio Two', normName: 'factorio two', applicationId: null }],
    });
    expect(resolveActivity(playing('Factorio', xbox), catalogue(ALL), guild())).toMatchObject({
      learn: [],
    });
  });

  it('asks for an unknown game to be added, with its id', () => {
    expect(resolveActivity(playing('Hades™ II', '77'), catalogue(ALL), guild())).toEqual({
      kind: 'create',
      games: [{ name: 'Hades II', normName: 'hades ii', applicationId: '77' }],
    });
  });

  describe('betas and demos', () => {
    const beta = playing('Battlefield 6 Open Beta', '55');

    it('adds the variant, and the base when that is missing too', () => {
      expect(resolveActivity(beta, catalogue(ALL), guild())).toEqual({
        kind: 'create',
        games: [
          {
            name: 'Battlefield 6 Open Beta',
            normName: 'battlefield 6 open beta',
            applicationId: null,
          },
        ],
      });
      expect(resolveActivity(beta, catalogue([]), guild())).toMatchObject({
        kind: 'create',
        games: [{ name: 'Battlefield 6' }, { name: 'Battlefield 6 Open Beta' }],
      });
      expect(resolveActivity(beta, catalogue([BF6_BETA]), guild())).toMatchObject({
        kind: 'create',
        games: [{ name: 'Battlefield 6' }],
      });
    });

    const both = catalogue([...ALL, BF6_BETA]);

    it('counts the variant for its base game', () => {
      expect(resolveActivity(beta, both, guild())).toEqual({
        kind: 'game',
        gameId: 5,
        guildGameId: null,
        learn: [],
        newAlias: { gameId: 6, name: 'Battlefield 6 Open Beta' },
      });
      expect(resolveActivity(beta, both, guild([[BF6, 'match', 50]]))).toMatchObject({
        gameId: 5,
        guildGameId: 50,
        newAlias: { gameId: 6 },
      });
    });

    it('says so only once', () => {
      expect(
        resolveActivity(
          beta,
          both,
          guild([
            [BF6, 'match', 50],
            [BF6_BETA, 'match', 50],
          ]),
        ),
      ).toMatchObject({ gameId: 6, guildGameId: 50, newAlias: null });
    });

    it('stays apart after Undo', () => {
      expect(
        resolveActivity(
          beta,
          both,
          guild([
            [BF6, 'match', 50],
            [BF6_BETA, 'separate'],
          ]),
        ),
      ).toMatchObject({ gameId: 6, guildGameId: null, newAlias: null });
    });

    it('follows a decision about the base game', () => {
      expect(resolveActivity(beta, both, guild([[BF6, 'never_suggest']]))).toEqual({
        kind: 'drop',
        reason: 'never_suggest',
      });
    });
  });
});

describe('looksLikeSameGame', () => {
  it.each([
    ['Call of Duty: Modern Warfare', 'Call of Duty: Modern Warfare II', false],
    ['Call of Duty: Modern Warfare II', 'Call of Duty: Modern Warfare III', false],
    ['Counter-Strike 1', 'Counter-Strike 2', false],
    ['Call of Duty: Modern Warfare', 'Call of Duty: Modern Warfare Open Beta', true],
    ['Red Dead Redemption', 'Red Dead Redemption Launcher', true],
    ["Baldur's Gate 3", 'Baldurs Gate 3', true],
    ['StarCraft', 'Star Craft', true],
    ['Sea of Thieves', 'Sea of Stars', true],
    ['Overwatch', 'Overwatch 2', false],
    ['Dark Souls III', 'Dark Souls: Remastered Edition', false],
    ['Rust', 'Raft', false],
  ])('%s and %s: %s', (a, b, expected) => {
    expect(looksLikeSameGame(a, b)).toBe(expected);
    expect(looksLikeSameGame(b, a)).toBe(expected);
  });
});

import { describe, expect, it } from 'vitest';
import { FakeGuild } from '../test/fakeGuild.js';
import { SimServer, type SimGame } from '../test/simServer.js';
import { nextMisplaced } from './categories.js';
import { DISCORD_LIMITS } from './limits.js';
import { BOT_ACCESS, PERMISSIONS, READ_ONLY } from './overwrites.js';
import { proveUnused } from './quiet.js';
import { LIMIT_FLAG_DEFAULTS as limits } from './runtimeFlags.js';

/**
 * Drives the planners through the growth of a server. The fake throws on anything Discord
 * would refuse, so a test that ends has made no refused request. After every request it
 * checks that nobody who should see a channel lost it, and that no stranger got in.
 */

const BOT_PERMISSIONS = BOT_ACCESS | READ_ONLY | PERMISSIONS.manageRoles;
const STRANGER = '99';

function setUp(ownRoles = 0) {
  const guild = new FakeGuild(BOT_PERMISSIONS);
  const server = new SimServer(guild, limits);
  guild.people.add(STRANGER);
  for (let i = 0; i < ownRoles; i++) guild.byHand(() => guild.createRole());

  const saw = new Map<string, Set<string>>();
  let checks = 0;
  guild.onChange = (channelIds) => {
    for (const id of channelIds) {
      const game = [...server.games.values()].find((g) => g.channelId === id);
      if (!game) continue;
      const sees = new Set([...game.members].filter((m) => guild.canView(id, m)));
      const lost = [...(saw.get(id) ?? [])].filter((m) => game.members.has(m) && !sees.has(m));
      if (lost.length > 0) throw new Error(`${game.name}: ${lost.length} lost access`);
      if (guild.canView(id, STRANGER)) throw new Error(`${game.name} is open to everyone`);
      saw.set(id, sees);
      checks++;
    }
  };
  return { guild, server, checks: () => checks };
}

/** Ids like Discord's, far from the ones the fake hands out. */
function people(guild: FakeGuild, count: number, from = 0): string[] {
  const ids = Array.from({ length: count }, (_, i) => String(1_000_000 + from + i));
  for (const id of ids) guild.people.add(id);
  return ids;
}

/** The same numbers every run. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

function everyoneSees(guild: FakeGuild, game: SimGame): void {
  expect([...game.members].filter((m) => !guild.canView(game.channelId!, m))).toEqual([]);
  expect(guild.canView(game.channelId!, STRANGER)).toBe(false);
}

const SYLLABLES = ['ka', 'to', 'mi', 'sta', 'ro', 'wa', 'ne', 'bal', 'du', 'fi', 'gor', 'ly'];

describe('a server that grows', () => {
  it('goes from 0 to 600 games, then archives, restores and makes room again', () => {
    const { guild, server, checks } = setUp(40);
    const next = random(7);
    const crowd = people(guild, 400);
    // Half are large enough for a role, which is more than there are roles for.
    const pick = () => {
      const share = next() < 0.5 ? 0.3 : 0.02;
      return crowd.filter(() => next() < share);
    };

    for (let i = 0; i < 600; i++) {
      const word = () => SYLLABLES[Math.floor(next() * SYLLABLES.length)]!;
      // A third share a long series name.
      const name = i % 3 === 0 ? `Call of ${word()}${word()} ${i}` : `${word()}${word()} ${i}`;
      const game = server.createGame(name, pick());
      if (game.channelId && next() < 0.7) guild.channel(game.channelId).humanMessages = 3;
      server.settleRoles();
      expect(guild.channels.size).toBeLessThanOrEqual(limits.threadsFrom);
      expect(guild.roles.size).toBeLessThanOrEqual(DISCORD_LIMITS.roles - limits.roleReserve);
    }
    expect(guild.roles.size).toBe(DISCORD_LIMITS.roles - limits.roleReserve);
    const all = [...server.games.values()];
    const threads = () => all.filter((g) => g.state === 'active' && g.mode === 'thread');
    expect(all.filter((g) => g.channelId).length).toBeGreaterThan(440);
    expect(threads().length).toBeGreaterThan(100);
    expect(guild.channels.size).toBeGreaterThanOrEqual(limits.threadsFrom - 1);
    expect(nextMisplaced(server.categoryStates('games'), server.placedGames('games'))).toBeNull();

    // Nothing moves while the server is full, and archiving frees no channel.
    server.moveThreads();
    const before = threads().length;
    const channels = all.filter((g) => g.channelId);
    for (const game of channels.slice(0, 120)) server.archive(game);
    server.moveThreads();
    expect(threads()).toHaveLength(before);
    for (const game of channels.slice(0, 120)) everyoneSees(guild, game);
    for (const game of channels.slice(0, 60)) server.restore(game);

    // Unused channels go for good, and threads take their place, busiest first.
    let removed = 0;
    for (const game of channels.slice(150, 350)) {
      const written = guild.channel(game.channelId!).humanMessages;
      const verdict = proveUnused({
        source: 'auto',
        botId: guild.botId,
        readOnlyFirst: true,
        lastMessageId: written ? 'theirs' : null,
        messages: written ? [{ id: 'theirs', authorId: 'someone' }] : [],
        threads: 0,
      });
      if (!verdict.unused) continue;
      server.remove(game);
      removed++;
    }
    expect(removed).toBeGreaterThan(20);
    const busiest = Math.max(...threads().map((g) => g.members.size));
    server.moveThreads();
    expect(threads().length).toBeLessThan(before);
    expect(Math.max(...threads().map((g) => g.members.size))).toBeLessThanOrEqual(busiest);
    expect(guild.channels.size).toBeGreaterThanOrEqual(limits.channelsBelow);
    expect(guild.channels.size).toBeLessThanOrEqual(limits.threadsFrom);

    for (const game of all) if (game.channelId) everyoneSees(guild, game);
    for (const kind of ['games', 'archive'] as const) {
      expect(nextMisplaced(server.categoryStates(kind), server.placedGames(kind))).toBeNull();
    }
    expect(checks()).toBeGreaterThan(500);
  });
});

describe('a game that grows to 1,200 members', () => {
  /** Joins one at a time, settling roles after each, as presence updates would. */
  function grow(server: SimServer, game: SimGame, joining: readonly string[]): string[] {
    const changes: string[] = [];
    for (const userId of joining) {
      server.join(game, userId);
      changes.push(...server.settleRoles().map((c) => `${game.members.size} ${c}`));
    }
    return changes;
  }

  it('gets a role at 90, and gives it back below 70', () => {
    const { guild, server } = setUp(10);
    const game = server.createGame('Big', []);
    const crowd = people(guild, 1200);
    expect(grow(server, game, crowd)).toEqual(['90 promote:large']);
    expect(game.members.size).toBe(1200);
    expect(guild.channel(game.channelId!).overwrites.size).toBe(3);
    everyoneSees(guild, game);

    const changes: string[] = [];
    for (const userId of crowd.slice(60)) {
      server.leave(game, userId);
      expect(guild.canView(game.channelId!, userId)).toBe(false);
      changes.push(...server.settleRoles().map((c) => `${game.members.size} ${c}`));
    }
    expect(changes).toEqual(['69 demote:small']);
    expect(guild.roles.size).toBe(11);
    everyoneSees(guild, game);
  });

  it('starts with everyone at once', () => {
    const { guild, server } = setUp();
    const game = server.createGame('Launch day', people(guild, 1200));
    expect([game.mode, game.members.size]).toEqual(['role', 1200]);
    everyoneSees(guild, game);
  });

  it('takes a role from a smaller game at 800 when none is free', () => {
    // 224 own roles and @everyone leave one below the reserve.
    const { guild, server } = setUp(223);
    const small = server.createGame('Small', people(guild, 120, 5000));
    expect(small.mode).toBe('role');
    const game = server.createGame('Big', []);
    const crowd = people(guild, 1200);
    expect(grow(server, game, crowd)).toEqual(['800 demote:handover', '800 promote:large']);
    expect([small.mode, game.mode, game.members.size]).toEqual(['direct', 'role', 1200]);
    expect(guild.roles.size).toBe(DISCORD_LIMITS.roles - limits.roleReserve);
    everyoneSees(guild, small);
    everyoneSees(guild, game);
  });

  it('stops at 900 when larger games hold every role, and still lets people ask', () => {
    const { guild, server } = setUp(223);
    server.createGame('Bigger', people(guild, 950, 5000));
    const game = server.createGame('Big', []);
    const crowd = people(guild, 1200);
    expect(grow(server, game, crowd)).toEqual([]);
    expect(guild.channel(game.channelId!).overwrites.size).toBe(limits.directMax);
    expect(server.budget().full).toEqual([game.id]);
    expect(server.turnedAway).toBe(1200 - game.members.size);

    const late = crowd.slice(-1)[0]!;
    expect(server.join(game, late, 'person')).toBe(true);
    everyoneSees(guild, game);
  });

  it('starts with everyone who fits when there is no role', () => {
    const { guild, server } = setUp(DISCORD_LIMITS.roles - 1);
    const game = server.createGame('Launch day', people(guild, 1200));
    expect(game.mode).toBe('direct');
    expect(guild.channel(game.channelId!).overwrites.size).toBe(limits.directMax);
    everyoneSees(guild, game);
  });

  it('gives roles back when the server makes its own', () => {
    const { guild, server } = setUp(215);
    const games = [100, 200, 300].map((n, i) =>
      server.createGame(`Game ${i}`, people(guild, n, i * 1000)),
    );
    expect(guild.roles.size).toBe(219);
    for (let i = 0; i < 8; i++) {
      guild.byHand(() => guild.createRole());
      server.settleRoles();
      expect(guild.roles.size).toBeLessThanOrEqual(225);
    }
    expect(games.map((g) => g.mode)).toEqual(['direct', 'direct', 'role']);
    for (const game of games) everyoneSees(guild, game);
  });
});

describe('access changes that are disturbed', () => {
  it('survives a restart after any step, with people coming and going', () => {
    for (const kind of ['promote', 'demote'] as const) {
      for (let stop = 1; stop < 130; stop += stop < 8 ? 1 : 17) {
        const { guild, server } = setUp();
        const crowd = people(guild, 160);
        const game = server.createGame('Busy', crowd.slice(0, 85));
        if (kind === 'demote') server.promote(game);
        let turn = 0;
        server.betweenSteps = () => {
          if (turn >= 40) return;
          server.join(game, crowd[100 + turn]!);
          server.leave(game, crowd[turn]!);
          turn++;
        };
        server[kind](game, stop);
        server.betweenSteps = () => {};
        server[kind](game);

        expect(game.mode).toBe(kind === 'promote' ? 'role' : 'direct');
        everyoneSees(guild, game);
        for (const gone of crowd.slice(0, turn)) {
          expect(guild.canView(game.channelId!, gone)).toBe(false);
        }
        expect(guild.roles.size).toBe(kind === 'promote' ? 2 : 1);
      }
    }
  });

  it('keeps access an admin gave by hand through the role', () => {
    const { guild, server } = setUp();
    const game = server.createGame('Friends', people(guild, 95));
    const [byHand] = people(guild, 1, 9000);
    guild.byHand(() => guild.grantRole(byHand!, game.roleId!));
    server.demote(game);
    expect(guild.canView(game.channelId!, byHand!)).toBe(true);
  });

  it('archives and restores large and small games without anyone losing sight of them', () => {
    const { guild, server } = setUp();
    const games = [3, 85, 95, 150, 950].map((n, i) =>
      server.createGame(`Game ${i}`, people(guild, n, i * 1000)),
    );
    for (const game of games) {
      server.archive(game);
      everyoneSees(guild, game);
      const everyone = guild.channel(game.channelId!).overwrites.get(guild.guildId)!;
      expect(everyone.deny & READ_ONLY).toBe(READ_ONLY);
    }
    // Only the one too large for overwrites kept its role.
    expect(games.map((g) => g.roleId !== null)).toEqual([false, false, false, false, true]);
    for (const game of games) {
      server.restore(game);
      everyoneSees(guild, game);
      const everyone = guild.channel(game.channelId!).overwrites.get(guild.guildId)!;
      expect(everyone.deny).toBe(PERMISSIONS.viewChannel);
    }
    server.settleRoles();
    expect(games.map((g) => g.mode)).toEqual(['direct', 'direct', 'role', 'role', 'role']);
  });
});

import { PERMISSIONS, READ_ONLY, type CatalogueSeed, type Overwrite } from '@game-channels/core';
import { describe, expect, it } from 'vitest';
import { INVITE_PERMISSIONS } from '../discord/permissions.js';
import type { ChannelInfo, MemberRoles, RoleInfo } from './discord.js';
import { parseOldServer } from './legacy.js';
import { gameNames, planImport, type ServerNow } from './plan.js';
import { serverReport } from './report.js';

const GUILD = '100000000000000001';
const BOT = '100000000000000002';
const BOT_ROLE = '100000000000000003';
const CATEGORY = '400000000000000000';
const { administrator, viewChannel: VIEW, sendMessages: SEND } = PERMISSIONS;
const NOW = new Date('2026-12-26T00:00:00.000Z');
const DAY = 86_400_000;

const idAt = (daysAgo: number, n = 0): string =>
  String((BigInt(NOW.getTime() - daysAgo * DAY - 1_420_070_400_000) << 22n) + BigInt(n));
const channelId = (n: number): string => idAt(200, n);
const roleId = (n: number): string => `50000000000000000${n}`;
const person = (n: number): string => `20000000000000000${n}`;

/** As the old bot leaves a channel: hidden from everyone, open to the role, nothing for itself. */
const oldEntries = (n: number): Overwrite[] => [
  { id: GUILD, type: 0, allow: 0n, deny: VIEW },
  { id: roleId(n), type: 0, allow: VIEW, deny: 0n },
];
const channel = (n: number, over: Partial<ChannelInfo> = {}): ChannelInfo => ({
  id: channelId(n),
  kind: 'text',
  name: `game-${n}`,
  parentId: CATEGORY,
  position: n,
  overwrites: oldEntries(n),
  hidden: false,
  lastMessageId: idAt(1),
  ...over,
});
const role = (n: number, name: string, over: Partial<RoleInfo> = {}): RoleInfo => ({
  id: roleId(n),
  name,
  managed: false,
  // The old bot let Discord choose, which gives what everyone may do.
  permissions: VIEW | PERMISSIONS.addReactions,
  ...over,
});
const member = (n: number, ...roles: number[]): MemberRoles => ({
  userId: person(n),
  bot: false,
  roles: roles.map(roleId),
});

function now(over: Partial<ServerNow> = {}): ServerNow {
  const { channels = [], roles = [], members = [], ...rest } = over;
  return {
    name: 'A server',
    botId: BOT,
    unseen: new Map(),
    ...rest,
    channels: [
      {
        ...channel(0),
        id: CATEGORY,
        kind: 'category',
        name: '🎮 Games 🎮',
        parentId: null,
        overwrites: [],
      },
      ...channels,
    ],
    roles: [
      {
        id: GUILD,
        name: '@everyone',
        managed: false,
        permissions: VIEW | PERMISSIONS.addReactions,
      },
      { id: BOT_ROLE, name: 'Bot', managed: true, permissions: administrator },
      ...roles,
    ],
    members: [{ userId: BOT, bot: true, roles: [BOT_ROLE] }, ...members],
  };
}

/** The file as Python wrote it, with IDs as numbers too large for JavaScript. */
function file(games: Record<string, Record<string, unknown>>, over: Record<string, unknown> = {}) {
  const text = JSON.stringify({
    enabled: true,
    playerthreshold: 4,
    requiredrole: '',
    admin_channel_id: 0,
    wrapper_category: CATEGORY,
    instructions_channel: 0,
    instructions_message: 0,
    aliases: {},
    blacklist: [],
    subcommunities: games,
    ...over,
  });
  return text.replace(/"(\d{17,20})"(?!:)/g, '$1');
}
const entry = (n: number, name: string, over: Record<string, unknown> = {}) => ({
  [name]: {
    channel_id: channelId(n),
    role_id: roleId(n),
    games: [name],
    users_who_left: [],
    ...over,
  },
});

const SEED: CatalogueSeed = {
  version: 1,
  games: [
    { name: 'Sample-Strike 2', kind: 'game', names: ['SS2'] },
    { name: 'Photo Editor', kind: 'app' },
  ],
};

function plan(text: string, server: ServerNow) {
  const old = parseOldServer(GUILD, text);
  const result = planImport(old, server, gameNames(SEED, null), NOW);
  return { ...result, report: serverReport(old, 'A server', result, 'would_import', true) };
}

describe('the old file', () => {
  it('keeps every digit of an ID', () => {
    const old = parseOldServer(
      GUILD,
      `{"requiredrole": 463912824123456789, "subcommunities": {"Rust": {"role_id": 463912824123456787,
        "channel_id": 463912824123456785, "games": ["Rust"], "users_who_left": [463912824123456783]}}}`,
    );
    expect(old.requiredRoleId).toBe('463912824123456789');
    expect(old.games).toEqual([
      {
        name: 'Rust',
        names: ['Rust', 'Rust'],
        channelId: '463912824123456785',
        roleId: '463912824123456787',
        left: ['463912824123456783'],
      },
    ]);
  });

  it('takes 0, nothing and an empty text for no ID, and fills in what is missing', () => {
    const old = parseOldServer(
      GUILD,
      '{"requiredrole": "", "admin_channel_id": 0, "welcome": null}',
    );
    expect(old).toMatchObject({
      enabled: false,
      threshold: 4,
      requiredRoleId: null,
      updatesChannelId: null,
      categoryId: null,
      games: [],
      texts: [],
    });
  });

  it('reports one damaged entry without giving up on the others', () => {
    const text = file({ ...entry(1, 'Rust'), Broken: { games: 'Rust' } });
    const old = parseOldServer(GUILD, text);
    expect(old.unreadable).toEqual(['Broken']);
    expect(old.games.map((g) => g.name)).toEqual(['Rust']);
  });

  it('says what is wrong with a file', () => {
    expect(() => parseOldServer(GUILD, '{"enabled": tru')).toThrow('not valid JSON');
    expect(() => parseOldServer(GUILD, '{"enabled": "maybe"}')).toThrow('enabled');
    expect(() => parseOldServer(GUILD, '[]')).toThrow("can't be read");
  });
});

describe('what becomes of a server', () => {
  it('takes over a game with its channel, role and people', () => {
    const text = file(
      entry(1, 'Rust', {
        games: ['Rust', 'RUST', 'Rust Staging'],
        users_who_left: [person(2), person(3), person(9)],
      }),
    );
    const { server, found } = plan(
      text,
      now({
        channels: [channel(1, { name: 'rust' })],
        roles: [role(1, 'Plays: Rust')],
        members: [
          member(1, 1),
          member(2, 1),
          member(3),
          { ...member(4, 1), bot: true },
          { userId: BOT, bot: true, roles: [roleId(1)] },
        ],
      }),
    );
    expect(server).toMatchObject({
      settings: { enabled: true, threshold: 4 },
      category: { id: CATEGORY, name: '🎮 Games 🎮' },
      directoryChannelId: null,
    });
    expect(server.games).toEqual([
      {
        name: 'Rust',
        names: [
          { name: 'RUST', normName: 'rust' },
          { name: 'Rust Staging', normName: 'rust staging' },
        ],
        channel: { id: channelId(1), name: 'rust', parentId: CATEGORY },
        roleId: roleId(1),
        roleBy: 'bot',
        placedBy: 'bot',
        joined: [person(1), person(2)],
        // Whoever has the role again is in, and whoever is gone is forgotten.
        left: [person(3)],
      },
    ]);
    expect(found).toMatchObject({ rolesReturned: 1, botsWithRole: ['Rust'], leftElsewhere: 2 });
  });

  it('leaves channels outside the old category to people', () => {
    const { server, found } = plan(
      file({ ...entry(1, 'Rust'), ...entry(2, 'Celeste') }),
      now({
        channels: [channel(1), channel(2, { parentId: null })],
        roles: [role(1, 'Plays: Rust'), role(2, 'Plays: Celeste')],
      }),
    );
    expect(server.games.map((g) => g.placedBy)).toEqual(['bot', 'person']);
    expect(found.placedByPerson).toEqual(['Celeste']);
  });

  it('leaves every channel to people when the category is gone', () => {
    const { server, found } = plan(
      file(entry(1, 'Rust'), { wrapper_category: '400000000000000009' }),
      now({ channels: [channel(1)], roles: [role(1, 'Plays: Rust')] }),
    );
    expect(server.category).toBeNull();
    expect(server.games[0]!.placedBy).toBe('person');
    expect(found.gone).toEqual(['category']);
  });

  it.each([
    ['has another name', role(1, 'Rustaceans')],
    ['may do more than everyone', role(1, 'Plays: Rust', { permissions: PERMISSIONS.manageRoles })],
    ['belongs to an integration', role(1, 'Plays: Rust', { managed: true })],
  ])('never deletes a role that %s', (_, theirs) => {
    const { server, found } = plan(
      file(entry(1, 'Rust')),
      now({ channels: [channel(1)], roles: [theirs] }),
    );
    expect(server.games[0]!.roleBy).toBe('person');
    expect(found).toMatchObject({ rolesKept: ['Rust'], rolesReturned: 0 });
  });

  it('says why a game is not imported', () => {
    const { server, found, report } = plan(
      file({
        ...entry(1, 'Gone'),
        ...entry(2, 'A voice channel'),
        ...entry(3, 'First'),
        ...entry(4, 'Same channel', { channel_id: channelId(3) }),
        ...entry(5, 'Same role', { role_id: roleId(3) }),
        ...entry(6, '\u200b'),
        ...entry(7, 'Never made', { channel_id: 0, role_id: 0 }),
        Broken: { games: 5 },
      }),
      now({
        channels: [channel(2, { kind: 'other' }), channel(3), channel(5), channel(6)],
        roles: [1, 3, 4, 5].map((n) => role(n, `Plays: ${n}`)),
      }),
    );
    expect(server.games.map((g) => g.name)).toEqual(['First']);
    expect(server.games[0]!.names.map((n) => n.name)).toEqual(['First', 'Same channel']);
    expect(found.notImported.map((x) => x.name).sort()).toEqual(
      [
        'A voice channel',
        'Broken',
        'Gone',
        'Never made',
        'Same channel',
        'Same role',
        '\u200b',
      ].sort(),
    );
    expect(found.looseRoles).toEqual(['Plays: 1', 'Plays: 4']);
    for (const { name, why } of found.notImported) expect(report).toContain(`${name}: ${why}`);
    expect(report).toContain('8 games in the file: 1 imported, 7 not');
  });

  it('never takes a channel that it cannot see for a deleted one', () => {
    const { server, found } = plan(
      file({ ...entry(1, 'Hidden'), ...entry(2, 'Unclear') }),
      now({
        unseen: new Map([
          [channelId(1), 'hidden'],
          [channelId(2), 'unclear'],
        ]),
      }),
    );
    expect(server.games).toEqual([]);
    expect(found.unseen).toEqual([
      { name: 'Hidden', why: 'hidden' },
      { name: 'Unclear', why: 'unclear' },
    ]);
    expect(found.notImported.map((x) => x.why)).toEqual([
      'The bot cannot see its channel.',
      'The bot cannot see its channel.',
    ]);
  });

  it('goes on without a role that is gone, for whoever has an entry', () => {
    const entries = [oldEntries(1)[0]!, { id: person(1), type: 1 as const, allow: VIEW, deny: 0n }];
    const { server, found } = plan(
      file(entry(1, 'Rust')),
      now({ channels: [channel(1, { overwrites: entries })], members: [member(1), member(2)] }),
    );
    expect(server.games[0]).toMatchObject({ roleId: null, joined: [person(1)] });
    expect(found.roleGone).toEqual(['Rust']);
  });

  it('lets each game lead to one channel, its own name and the larger one first', () => {
    const { server, found, report } = plan(
      file({
        ...entry(1, 'SS2'),
        ...entry(2, 'Sample Strike 2'),
        ...entry(3, 'Rust', { games: ['Rust', 'Celeste'] }),
        ...entry(4, 'Celeste'),
      }),
      now({
        channels: [1, 2, 3, 4].map((n) => channel(n)),
        roles: [1, 2, 3, 4].map((n) => role(n, `Plays: ${n}`)),
        members: [member(1, 2, 3), member(2, 2)],
      }),
    );
    expect(server.games.map((g) => g.names.map((n) => n.name))).toEqual([
      [],
      ['Sample Strike 2'],
      ['Rust'],
      ['Celeste'],
    ]);
    expect(found.taken).toEqual([
      { name: 'Celeste', game: 'Rust', leadsTo: 'Celeste' },
      { name: 'SS2', game: 'SS2', leadsTo: 'Sample Strike 2' },
    ]);
    expect(report).toContain('SS2 is the same game as Sample Strike 2 and leads there');
  });

  it('points out likely merges, apps, quiet games and channels that are not private', () => {
    const { found } = plan(
      file({
        ...entry(1, 'Example Quest'),
        ...entry(2, 'Example Quest Playtest'),
        ...entry(3, 'Photo Editor'),
        ...entry(4, 'Rust'),
      }),
      now({
        channels: [
          channel(1),
          channel(2, { lastMessageId: idAt(100) }),
          channel(3, { overwrites: [oldEntries(3)[1]!] }),
          channel(4, { overwrites: [oldEntries(4)[0]!], lastMessageId: null }),
        ],
        roles: [1, 2, 3, 4].map((n) => role(n, `Plays: ${n}`)),
      }),
    );
    expect(found).toMatchObject({
      similar: [['Example Quest', 'Example Quest Playtest']],
      apps: ['Photo Editor'],
      quiet: [
        { name: 'Rust', days: 200 },
        { name: 'Example Quest Playtest', days: 100 },
      ],
      open: ['Photo Editor'],
      roleBlind: ['Rust'],
    });
  });

  it.each([
    [1, 2],
    [2, 2],
    [5, 5],
    [50, 20],
  ])('turns a threshold of %i into %i', (before, after) => {
    const { server, report } = plan(file({}, { playerthreshold: before }), now());
    expect(server.settings.threshold).toBe(after);
    expect(report).toContain('different people within 7 days');
    expect(report.includes(`was ${before} and becomes ${after}`)).toBe(before !== after);
  });

  it('uses names that the old bot had a place for and ignored', () => {
    const { server, found } = plan(
      file(entry(1, 'Rust'), {
        aliases: { 'Rust Beta': 'Rust', Other: 'Nothing' },
        blacklist: ['Photo Editor', 'rust'],
      }),
      now({ channels: [channel(1)], roles: [role(1, 'Plays: Rust')] }),
    );
    expect(server.games[0]!.names.map((n) => n.name)).toEqual(['Rust', 'Rust Beta']);
    expect(server.neverSuggest.map((n) => n.name)).toEqual(['Photo Editor']);
    expect(found.usedAliases).toBe(1);
  });

  it('reports where the old bot did, if the bot can post there', () => {
    const id = channelId(7);
    const over = { admin_channel_id: id };
    const others = [{ id: GUILD, type: 0 as const, allow: 0n, deny: VIEW | SEND }];
    const at = (administratorToo: boolean, overwrites: Overwrite[]) => {
      const server = now({ channels: [channel(7, { overwrites })] });
      const roles = server.roles.map((r) =>
        r.id === BOT_ROLE && !administratorToo ? { ...r, permissions: INVITE_PERMISSIONS } : r,
      );
      return plan(file({}, over), { ...server, roles });
    };
    expect(at(true, others).server.settings.updatesChannelId).toBe(id);
    expect(at(false, []).server.settings.updatesChannelId).toBe(id);
    const refused = at(false, others);
    expect(refused.server.settings.updatesChannelId).toBeUndefined();
    expect(refused.found.updatesRefused).toBe(true);
    expect(plan(file({}, over), now()).found.gone).toEqual(['updates']);
  });

  it.each([
    ['in alphabetical order', ['Celeste', 'Rust'], true],
    ['not in alphabetical order', ['Rust', 'Celeste'], false],
  ])('says that the channels are %s', (words, [first, second], isSorted) => {
    const { found, report } = plan(
      file({ ...entry(1, first!), ...entry(2, second!), ...entry(3, 'Aaa') }),
      // The third is somewhere else, where the bot sorts nothing.
      now({ channels: [channel(1), channel(2), channel(3, { parentId: null })] }),
    );
    expect(found.category).toMatchObject({ channels: 2, isSorted });
    expect(report).toContain(`The channels in it are ${words} now`);
  });

  it('takes over the channel with the list of games', () => {
    const id = channelId(8);
    const { server } = plan(
      file({}, { instructions_channel: id }),
      now({ channels: [channel(8, { overwrites: [] })] }),
    );
    expect(server.directoryChannelId).toBe(id);
  });
});

describe('whether Administrator can go', () => {
  const both = file({ ...entry(1, 'Rust'), ...entry(2, 'Celeste') });
  const roles = [role(1, 'Plays: Rust'), role(2, 'Plays: Celeste')];
  const own = { id: BOT, type: 1 as const, allow: VIEW, deny: 0n };

  it('needs an entry for the bot on every channel', () => {
    const channels = [channel(1, { overwrites: [...oldEntries(1), own] }), channel(2)];
    const { found, report } = plan(both, now({ channels, roles }));
    expect(found.access).toMatchObject({ administrator: true, shutOut: ['#game-2'] });
    expect(report).toContain('Keep it for now: 1 channel without an entry that lets the bot in');
  });

  it('is fine with a role that lets the bot in', () => {
    const letIn = { id: BOT_ROLE, type: 0 as const, allow: VIEW, deny: 0n };
    const channels = [
      channel(1, { overwrites: [...oldEntries(1), own] }),
      channel(2, { overwrites: [...oldEntries(2), letIn] }),
    ];
    const { found, report } = plan(both, now({ channels, roles }));
    expect(found.access.shutOut).toEqual([]);
    expect(report).toContain('Administrator can be taken away');
    expect(report).toContain("Give the bot's role these first");
  });

  it('asks for a channel to pick games in where the bot can write', () => {
    const id = channelId(8);
    const quiet = [{ id: GUILD, type: 0 as const, allow: 0n, deny: READ_ONLY }];
    const { found } = plan(
      file({}, { instructions_channel: id }),
      now({ channels: [channel(8, { name: 'list', overwrites: quiet })] }),
    );
    expect(found.access.shutOut).toEqual(['#list']);
  });
});

describe('the report', () => {
  it('gives the old texts in the new way, and nobody by ID', () => {
    const { report } = plan(
      file(entry(1, 'Rust', { users_who_left: [person(5)] }), {
        welcome: 'Hi #USER#, this is #GNAME#',
        requiredrole: roleId(9),
        something: 1,
      }),
      now({
        channels: [channel(1)],
        roles: [role(1, 'Plays: Rust'), role(9, 'Crew')],
        members: [member(1, 1)],
      }),
    );
    expect(report).toContain('Hi {user}, this is {game}');
    expect(report).toContain('limited to the role Crew');
    expect(report).toContain('something');
    expect(report).not.toMatch(/20000000000000000\d/);
    expect(report).not.toMatch(/[—–;]/);
  });
});

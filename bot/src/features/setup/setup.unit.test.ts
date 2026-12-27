import {
  applySettingsPatch,
  defaultIntroText,
  parseGuildSettings,
  type CatalogueGame,
  type GuildSettingsPatch,
} from '@game-channels/core';
import { ChannelType, PermissionFlagsBits, PermissionsBitField, type Guild } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { INVITE_PERMISSIONS, inviteUrl, missingPermissions } from '../../discord/permissions.js';
import { InteractionRouter } from '../../interactions/router.js';
import { GuildDispatcher } from '../../runtime/dispatcher.js';
import { fakeLogger } from '../../runtime/testUtils.js';
import {
  fakeInteraction,
  GUILD,
  USER,
  type FakeOptions,
  type Kind,
} from '../../test/interactions.js';
import { ids } from '../../ui/ids.js';
import type {
  AddGameResult,
  AskResult,
  GamesService,
  OpenProblem,
  Progress,
} from '../games/service.js';
import type { MessageView } from '../../ui/components.js';
import { CardPermissions } from '../manage/permissions.js';
import { greetServer, helloChannel, type HelloDeps } from './hello.js';
import { setupFeatures, tickedIn, type SetupDeps } from './index.js';

const admin = PermissionFlagsBits.ManageGuild;

function setup(overrides: Partial<SetupDeps> = {}) {
  let stored: Record<string, unknown> = {};
  let playing: [user: string, game: number][] = [];
  let state: 'new' | 'on' | 'paused' = 'new';
  let problems: OpenProblem[] = [];
  const named = new Map<string, CatalogueGame>([
    ['factorio', { id: 1, name: 'Factorio', kind: 'game' }],
    ['blender', { id: 2, name: 'Blender', kind: 'app' }],
  ]);
  const row = () => ({ settings: stored }) as never;
  const deps: SetupDeps = {
    settings: { ensure: async () => row() },
    changes: {
      change: async (_id, patch) => {
        const before = parseGuildSettings(stored);
        stored = applySettingsPatch(stored, patch as GuildSettingsPatch, new Date());
        return { before, after: parseGuildSettings(stored) };
      },
    },
    catalogue: {
      common: [{ gameId: 90, name: 'Popular', rank: 1 }],
      get: (id) => ({ id, name: `Game ${id}`, kind: 'game' }),
      search: (typed) => [{ id: 5, name: `Found ${typed}`, kind: 'game' }],
      byName: (name) => named.get(name),
      observe: async ([item]) =>
        void named.set(item!.normName, { id: 77, name: item!.name, kind: 'unknown' }),
    },
    presence: { isSynced: () => true },
    detector: {
      playingNow: async () =>
        playing.map(([userId, gameId]) => ({
          guildId: GUILD,
          userId,
          gameId,
          guildGameId: null,
          newAlias: null,
        })),
    },
    games: {
      status: async () => ({
        state,
        missingPermissions: [],
        creating: 0,
        problems,
        unpostedRequests: [],
      }),
      games: async () => [],
      game: async () => null,
      space: async () => ({ channels: 9, roles: 3, categories: [], archived: 0, threads: 0 }),
      orderInfo: async () => ({ by: 'active', started: false, kept: [], categories: [] }),
      categoryForNewGames: async () => null,
      existingChannels: async () => [],
      unpostedExisting: async () => [],
      switchOn: async () => ({ done: 0, total: 0, failed: 0 }),
      isDirectoryOff: async () => false,
      bringBackDirectory: async () => undefined,
      updateIntroductions: () => undefined,
      setPaused: async (_id, paused) => void (state = paused ? 'paused' : 'on'),
      addGame: async () => ({ result: 'started', gameId: 1, restoring: false }),
      ask: async () => ({ result: 'joined' }),
      cannotAsk: async () => null,
      checkChannel: async () => ({ result: 'ok' }),
    },
    ignored: async () => [],
    managing: false,
    permissions: { allows: async (i) => i.memberPermissions?.has(admin) ?? false },
    links: { docsUrl: 'https://example.com/docs', supportUrl: 'https://example.com/help' },
    ...overrides,
  };
  const logger = fakeLogger();
  const router = new InteractionRouter({ dispatcher: new GuildDispatcher({ logger }), logger });
  Object.values(setupFeatures(deps)).forEach((f) => router.register(f));

  /** The message on the admin's screen, so that each press acts on the last one shown. */
  let screen: MessageView | undefined;
  const run = async (kind: Kind, id: string, options: FakeOptions = {}) => {
    const fake = fakeInteraction(kind, id, { permissions: admin, ...options });
    Object.assign(fake.interaction, {
      message: {
        components: screen?.components ?? [],
        flags: { has: () => options.ephemeral ?? false },
      },
      options: {
        getString: () => options.values?.[0] ?? null,
        getChannel: () => (options.values?.[1] ? { id: options.values[1] } : null),
      },
    });
    await router.handle(fake.interaction);
    const last = fake.sent.at(-1)?.payload as MessageView | undefined;
    if (last?.components) screen = last;
    return fake;
  };
  return {
    deps,
    run,
    stored: () => parseGuildSettings(stored),
    setState: (now: typeof state, open: typeof problems = []) => {
      state = now;
      problems = open;
    },
    setPlaying: (list: typeof playing) => (playing = list),
    ticked: () => [...tickedIn(screen as never).values()].flatMap((s) => [...s]),
  };
}
const crowd = (game: number, n: number): [string, number][] =>
  Array.from({ length: n }, (_, i) => [`${game}${i}`, game]);

describe('/setup', () => {
  it('ticks only games that meet the threshold, and no common ones', async () => {
    const t = setup();
    t.setPlaying([...crowd(1, 4), ...crowd(2, 3)]);
    await t.run('command', 'setup');
    const shown = await t.run('button', ids.setup.preview());
    expect(shown.how()).toEqual(['update']);
    expect(shown.said()).toContain('Popular');
    expect(t.ticked()).toEqual([1]);
  });

  it('ticks again for a new threshold, until the admin has chosen', async () => {
    const t = setup();
    t.setPlaying([...crowd(1, 4), ...crowd(2, 3)]);
    await t.run('button', ids.setup.preview());
    const rules = { mode: { value: 'auto' }, updates: { values: ['100000000000000009'] } };
    const save = (need: string) =>
      t.run('modal', ids.setup.saveRules(), {
        fields: { ...rules, need: { values: [need] } },
      });
    await save('3');
    expect(t.stored().threshold).toBe(3);
    await t.run('button', ids.setup.preview());
    expect(t.ticked().sort()).toEqual([1, 2]);

    await t.run('select', ids.setup.common(), { values: ['90'] });
    await t.run('select', ids.setup.now(), { values: ['2'] });
    expect(t.ticked().sort()).toEqual([2, 90]);
    await save('4');
    await t.run('button', ids.setup.preview());
    expect(t.ticked().sort()).toEqual([2, 90]);
  });

  it('saves when quiet channels are archived, and the other rules leave that alone', async () => {
    const t = setup();
    await t.run('command', 'setup');
    const fields = { quiet: { values: ['30'] } };
    const saved = await t.run('modal', ids.setup.saveQuiet(), { fields });
    expect(saved.said()).toContain('After 30 days');
    await t.run('modal', ids.setup.saveRules(), {
      fields: {
        mode: { value: 'ask' },
        need: { values: ['3'] },
        updates: { values: ['100000000000000009'] },
      },
    });
    expect(t.stored()).toMatchObject({ quietDays: 30, threshold: 3, createMode: 'ask' });
    await t.run('modal', ids.setup.saveQuiet(), { fields: { quiet: { values: ['never'] } } });
    expect(t.stored()).toMatchObject({ quietDays: null, threshold: 3 });
  });

  it('saves the members and welcome forms, and shows the result', async () => {
    const t = setup();
    await t.run('command', 'setup');
    const role = '300000000000000001';
    await t.run('modal', ids.setup.saveMembers(), {
      fields: { add: { value: false }, roles: { values: [role] } },
    });
    await t.run('modal', ids.welcome.save(), {
      fields: { msg: { value: 'Hi {user}' }, how: { value: 'ping' }, wroles: { values: [] } },
    });
    const on = await t.run('button', ids.setup.welcome(true));
    expect(t.stored()).toMatchObject({
      autoJoin: false,
      trackRoleIds: [role],
      welcome: { enabled: true, ping: true, text: 'Hi {user}' },
    });
    expect(on.how()).toEqual(['update']);
  });

  it('saves a channel message, and goes back to the standard one', async () => {
    const t = setup();
    await t.run('command', 'setup');
    const save = (msg: string) =>
      t.run('modal', ids.setup.saveIntro(), { fields: { msg: { value: msg } } });
    expect((await save('Play {game}')).said()).toContain('Your own text');
    expect(t.stored().introText).toBe('Play {game}');
    for (const standard of ['  ', defaultIntroText(t.stored())]) {
      await save('Play {game}');
      expect((await save(standard)).said()).toContain('The standard text');
      expect(t.stored().introText).toBeNull();
    }
  });

  it('has the messages in existing channels updated after a change', async () => {
    const updateIntroductions = vi.fn();
    const base = setup();
    const t = setup({ games: { ...base.deps.games, updateIntroductions } });
    await t.run('command', 'setup');
    const fields = { msg: { value: 'Play {game}' } };
    updateIntroductions.mockImplementation(() => expect(t.stored().introText).toBe('Play {game}'));
    await t.run('modal', ids.setup.saveIntro(), { fields });
    expect(updateIntroductions.mock.calls).toEqual([[GUILD]]);
  });

  it('opens each form with what is saved', async () => {
    const t = setup();
    for (const id of [
      ids.setup.rules(),
      ids.setup.members(),
      ids.setup.quiet(),
      ids.setup.intro(),
      ids.setup.customize(),
    ]) {
      expect((await t.run('button', id)).shown).toHaveLength(1);
    }
  });

  it('hands over exactly what is ticked, shows progress, then the dashboard', async () => {
    let report: ((p: Progress) => void) | undefined;
    const switchOn = vi.fn<GamesService['switchOn']>(async ({ onProgress }) => {
      report = onProgress;
      return { done: 0, total: 2, failed: 0 };
    });
    const base = setup();
    const ready = setup({ games: { ...base.deps.games, switchOn } });
    ready.setPlaying(crowd(1, 4));
    await ready.run('button', ids.setup.preview());
    await ready.run('select', ids.setup.common(), { values: ['90'] });
    const pressed = await ready.run('button', ids.setup.switchOn());
    expect(switchOn).toHaveBeenCalledWith(
      expect.objectContaining({ guildId: GUILD, catalogueIds: [1, 90] }),
    );
    expect(pressed.said()).toContain('0 of 2 done');
    base.setState('on');
    report!({ done: 1, total: 2, failed: 0 });
    report!({ done: 2, total: 2, failed: 0 });
    await vi.waitFor(() => expect(JSON.stringify(pressed.sent.at(-1))).toContain('Add a game'));
    expect(pressed.said()).toContain('1 of 2 done');
  });

  it('shows no empty list while it does not know who is playing', async () => {
    const unsynced = setup({ presence: { isSynced: () => false } });
    expect((await unsynced.run('button', ids.setup.preview())).said()).toContain('Still reading');
    const silent = setup({ detector: { playingNow: () => Promise.reject(new Error('x')) } });
    expect((await silent.run('button', ids.setup.preview())).said()).toContain('which role');
  });

  // Members have private messages too, so one says nothing about who may press.
  it('refuses strangers, on a private message too', async () => {
    const t = setup();
    for (const ephemeral of [false, true]) {
      for (const id of [ids.setup.open(), ids.setup.welcome(true)]) {
        const refused = await t.run('button', id, { permissions: 0n, ephemeral });
        expect(refused.said()).toContain('permission');
      }
    }
    expect(t.stored().welcome.enabled).toBe(false);
  });

  it('lets the parts of /welcome-message work for who may use it, and adding for moderators', async () => {
    const granted = {
      id: 'welcome-message',
      permissions: [{ id: USER, type: 2, permission: true }],
    };
    const permissions = new CardPermissions({
      commandId: (name) => name,
      fetch: async () => [granted],
    });
    const t = setup({ permissions });
    await t.run('button', ids.setup.welcome(true), { permissions: 0n });
    expect(t.stored().welcome.enabled).toBe(true);
    expect((await t.run('button', ids.setup.back(), { permissions: 0n })).said()).toContain(
      "don't have permission",
    );
    const moderator = { permissions: PermissionFlagsBits.ManageChannels, userId: '3' };
    expect((await t.run('button', ids.setup.add(), moderator)).shown).toHaveLength(1);
    expect((await t.run('button', ids.setup.rules(), moderator)).shown).toHaveLength(0);
  });
});

describe('/setup once it is on', () => {
  it('shows the dashboard and open problems, and pauses and resumes', async () => {
    const t = setup();
    t.setState('on', [
      { updateId: 4, subject: 'x', text: 'A channel is gone', choices: 'removed' },
    ]);
    const shown = await t.run('command', 'setup');
    expect(shown.how()).toEqual(['reply', 'followUp']);
    expect(shown.said()).toContain('Add a game');
    expect(shown.said()).toContain(ids.problem.recreate(4));
    // Nothing that needs Phase 4.
    expect(shown.said()).not.toMatch(/managegame|Old archives|Manage a game/);
    expect((await t.run('button', ids.setup.pause(true))).said()).toContain('Paused');
    expect((await t.run('button', ids.setup.pause(false))).said()).toContain('🟢 On');
  });

  it('keeps the welcome card and the dashboard apart', async () => {
    const t = setup();
    t.setState('on');
    const card = await t.run('command', 'welcome-message');
    expect(card.said()).toContain('**Preview**');
    const on = await t.run('button', ids.setup.welcome(true));
    expect(on.said()).toContain('**Preview**');
    const fields = { msg: { value: 'Yo {user}' }, how: { value: 'quiet' }, wroles: { values: [] } };
    expect((await t.run('modal', ids.welcome.save(), { fields })).said()).toContain('Yo <@');
    await t.run('command', 'setup');
    expect((await t.run('button', ids.setup.welcome(false))).said()).toContain('Add a game');
  });
});

describe('/addgame', () => {
  const start = (result: AddGameResult = { result: 'started', gameId: 1, restoring: false }) => {
    const base = setup();
    const addGame = vi.fn<GamesService['addGame']>(async () => result);
    const t = setup({ games: { ...base.deps.games, addGame } });
    base.setState('on');
    return { t, addGame, base };
  };

  it('makes a channel for a known game, an ignored app and one nobody knows', async () => {
    const { t, addGame } = start();
    const known = await t.run('command', 'addgame', { values: ['FACTORIO'] });
    expect(known.said()).toContain('Making a channel for **Factorio**');
    expect(known.said()).not.toContain('do not know');
    await t.run('command', 'addgame', { values: ['blender'] });
    const odd = await t.run('command', 'addgame', { values: ['Zorblax'] });
    expect(odd.said()).toContain('This game is not known yet');
    expect(addGame.mock.calls.map(([i]) => i.catalogueId)).toEqual([1, 2, 77]);

    addGame.mock.calls[0]![0].onDone!({
      ok: true,
      game: { id: 1, name: 'Factorio', channelId: '9' },
      members: 2,
      isIn: true,
    });
    await vi.waitFor(() => expect(known.said()).toContain('ready, and you are in it'));
  });

  it('asks before it takes an existing channel, by command and by form', async () => {
    const { t, addGame } = start();
    const channelId = '400000000000000001';
    const asked = await t.run('command', 'addgame', { values: ['factorio', channelId] });
    expect(asked.said()).toContain("only be visible to the game's players");
    const form = await t.run('modal', ids.setup.saveAdd(), {
      fields: { name: { value: 'Factorio' }, channel: { values: [channelId] } },
    });
    expect(form.said()).toContain("only be visible to the game's players");
    expect(addGame).not.toHaveBeenCalled();
    expect((await t.run('button', ids.setup.dismiss())).how()).toEqual([
      'deferUpdate',
      'deleteReply',
    ]);
    await t.run('button', ids.setup.adopt(channelId, 1));
    expect(addGame).toHaveBeenCalledWith(expect.objectContaining({ channelId, catalogueId: 1 }));
  });

  it('refuses a protected channel before asking, and again when agreeing', async () => {
    const reason = 'That is the rules channel, so I will not make it private.';
    const { t, addGame, base } = start({ result: 'channel_protected', reason });
    const checked = setup({
      games: {
        ...base.deps.games,
        addGame,
        checkChannel: async () => ({ result: 'channel_protected', reason }),
      },
    });
    const channelId = '400000000000000001';
    const asked = await checked.run('command', 'addgame', { values: ['factorio', channelId] });
    expect(asked.said()).toContain(reason);
    expect(asked.said()).not.toContain('Use this channel');
    expect(addGame).not.toHaveBeenCalled();
    const late = await t.run('button', ids.setup.adopt(channelId, 1));
    expect(late.said()).toContain(reason);
  });

  it('explains what is in the way', async () => {
    const game = { id: 1, name: 'Factorio', channelId: '9' };
    const exists = start({ result: 'exists', game, isIn: false });
    expect((await exists.t.run('command', 'addgame', { values: ['factorio'] })).said()).toContain(
      'already has a channel: <#9>',
    );
    const unnamed = await exists.t.run('command', 'addgame', { values: ['<@1>'] });
    expect(unnamed.said()).toContain('Enter the name');
    exists.base.setState('new');
    const early = await exists.t.run('command', 'addgame', { values: ['factorio'] });
    expect(early.said()).toContain('Run /setup first');
  });
});

describe('/addgame for everyone else', () => {
  const nobody = { permissions: 0n };
  const start = (refused: AskResult | null = null) => {
    const base = setup();
    const addGame = vi.fn(base.deps.games.addGame);
    const ask = vi.fn<GamesService['ask']>(async () => ({ result: 'sent', left: 2 }));
    const observe = vi.fn(base.deps.catalogue.observe);
    const cannotAsk = vi.fn(async () => refused as never);
    const t = setup({
      games: { ...base.deps.games, addGame, ask, cannotAsk },
      catalogue: { ...base.deps.catalogue, observe },
    });
    return { t, addGame, ask, observe };
  };

  it('asks the admins, and never makes anything', async () => {
    const { t, addGame, ask } = start();
    const said = (await t.run('command', 'addgame', { ...nobody, values: ['factorio'] })).said();
    expect(said).toContain('The admins were asked to give **Factorio** a channel');
    expect(said).toContain('You can make 2 more requests for now');
    expect(ask).toHaveBeenCalledWith(
      { guildId: GUILD, userId: USER },
      { catalogueId: 1, name: 'Factorio' },
    );
    expect(addGame).not.toHaveBeenCalled();
  });

  it('refuses an existing channel before anything is recorded', async () => {
    const { t, addGame, ask, observe } = start();
    const values = ['Zorblax', '400000000000000001'];
    const said = (await t.run('command', 'addgame', { ...nobody, values })).said();
    expect(said).toContain('Only admins can choose an existing channel');
    for (const call of [addGame, ask, observe]) expect(call).not.toHaveBeenCalled();
  });

  it('leaves nothing behind for an unknown name when no request is left', async () => {
    const { t, ask, observe } = start({ result: 'limit', until: new Date() });
    const said = (await t.run('command', 'addgame', { ...nobody, values: ['Zorblax'] })).said();
    expect(said).toContain('3 requests in the last 24 hours');
    expect(observe).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });

  it('refuses forged buttons and forms, also with a grant for /addgame', async () => {
    const permissions = new CardPermissions({
      commandId: (name) => name,
      fetch: async () => [
        { id: 'addgame', permissions: [{ id: USER, type: 2, permission: true }] },
      ],
    });
    const base = setup();
    const addGame = vi.fn(base.deps.games.addGame);
    const t = setup({ permissions, games: { ...base.deps.games, addGame } });
    const fields = { name: { value: 'Factorio' }, channel: { values: [] } };
    for (const [kind, id] of [
      ['button', ids.setup.add()],
      ['modal', ids.setup.saveAdd()],
      ['button', ids.setup.adopt('400000000000000001', 1)],
    ] as const) {
      const refused = await t.run(kind, id, { ...nobody, fields });
      expect(refused.said()).toContain("don't have permission");
      expect(refused.shown).toHaveLength(0);
    }
    await t.run('command', 'addgame', { ...nobody, values: ['factorio'] });
    expect(addGame).not.toHaveBeenCalled();
  });
});

describe('permissions', () => {
  it('asks for what the bot needs, never Administrator, and names what is missing', () => {
    const asked = new PermissionsBitField(INVITE_PERMISSIONS);
    expect(asked.toArray()).toHaveLength(10);
    expect(asked.has(PermissionFlagsBits.Administrator, false)).toBe(false);
    expect(missingPermissions(asked)).toEqual([]);
    expect(
      missingPermissions(asked.remove(PermissionFlagsBits.ViewChannel, 1n << 38n)).sort(),
    ).toEqual(['Send Messages in Threads', 'View Channels']);
    expect(inviteUrl('1')).toContain('permissions=395405495376&scope=bot+applications.commands');
  });
});

describe('greetServer', () => {
  const channel = (id: string, rawPosition: number, writable = true) => ({
    id,
    rawPosition,
    type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => writable }),
  });
  const guild = (extra: object = {}) =>
    ({
      joinedTimestamp: Date.now(),
      systemChannelId: '2',
      members: { me: {} },
      channels: { cache: new Map([channel('1', 0), channel('2', 5)].map((c) => [c.id, c])) },
      ...extra,
    }) as unknown as Guild;

  it('prefers the system channel, then the first one it can write in', () => {
    expect(helloChannel(guild())).toBe('2');
    const list = [channel('1', 9), channel('2', 5, false), channel('3', 7)];
    const cache = new Map(list.map((c) => [c.id, c]));
    expect(helloChannel(guild({ channels: { cache } }))).toBe('3');
  });

  it('greets a new server once, and an old one never', async () => {
    let claimed = false;
    const greet = async (g: Guild, trackingSince: string | null = null) => {
      const change = vi.fn(async () => ({}) as never);
      const sendMessage = vi.fn(async () => ({ ok: true }));
      const deps = {
        client: { guilds: { cache: new Map([[GUILD, g]]) } },
        guilds: { claimOnce: async () => !claimed && (claimed = true) },
        settings: { ensure: async () => ({ settings: { trackingSince } }) },
        changes: { change },
        sendMessage,
        docsUrl: 'https://example.com',
        logger: fakeLogger(),
      } as unknown as HelloDeps;
      await greetServer(deps, GUILD);
      return { sent: sendMessage.mock.calls.length, recorded: change.mock.calls.length };
    };
    expect(await greet(guild({ joinedTimestamp: Date.now() - 3 * 86_400_000 }))).toEqual({
      sent: 0,
      recorded: 1,
    });
    expect(await greet(guild())).toEqual({ sent: 1, recorded: 1 });
    expect(await greet(guild(), new Date().toISOString())).toEqual({ sent: 0, recorded: 0 });
  });
});

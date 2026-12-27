import { PermissionFlagsBits } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import type { Feature } from '../../interactions/router.js';
import { GUILD, testRouter, USER, type FakeOptions, type Kind } from '../../test/interactions.js';
import { ids } from '../../ui/ids.js';
import { checkMessage, checkModal, list, longName, snowflake } from '../../ui/testUtils.js';
import { deleteNoticeView } from '../../ui/views/updates.js';
import { message, text } from '../../ui/components.js';
import { createManage } from './index.js';
import {
  ADD_GAME_RULE,
  CARD_RULE,
  CardPermissions,
  PANEL_RULE,
  SETUP_RULE,
  type CommandPermissions,
  type Rule,
} from './permissions.js';
import type { Done, ManageService, SuggestionResult } from './types.js';

const MANAGE = PermissionFlagsBits.ManageChannels | PermissionFlagsBits.ManageGuild;
/** An admin pressing on a public card, and on a panel only they see. */
const PUBLIC: FakeOptions = { permissions: MANAGE };
const PANEL: FakeOptions = { permissions: MANAGE, ephemeral: true };

/** A server with some games, a suggestion card, a quiet report and a problem card. */
function fakeService(count = 3) {
  const games = list(count, (i) => ({
    id: i + 1,
    name: `Game ${i + 1}`,
    archived: false,
    week: i % 7,
  }));
  const ignored = new Set<number>();
  const card = { open: true, asked: [] as string[] };
  const problem = { open: true };
  const back = new Set<number>();
  const notice = { kept: new Set<number>(), deleted: new Set<number>(), off: false };
  const find = (id: number) => games.find((g) => g.id === id && !ignored.has(g.id));
  const remove = (id: number) =>
    games.splice(
      games.findIndex((g) => g.id === id),
      1,
    );
  const change = (id: number, archived: boolean): Done => {
    const game = find(id);
    if (!game) return { result: 'unknown_game' };
    if (game.archived === archived) return { result: 'already', name: game.name };
    game.archived = archived;
    return { result: 'done', name: game.name };
  };
  const service = {
    listGames: vi.fn(async () => games.filter((g) => !ignored.has(g.id))),
    gameDetail: vi.fn(async (_g: string, id: number) => {
      const game = find(id);
      return game
        ? {
            ...game,
            channelId: snowflake(id),
            channelName: `game-${id}`,
            thread: false,
            roleId: null,
            members: 4,
            matchNames: [game.name],
            place: null,
            canReopen: false,
          }
        : null;
    }),
    placeKept: vi.fn(async () => true),
    reopen: vi.fn(async () => null),
    editGame: vi.fn(async (_g: string, id: number) =>
      find(id) ? ('ok' as const) : ('unknown_game' as const),
    ),
    merge: vi.fn(async (_g: string, from: number, into: number) => {
      const a = find(from);
      const b = find(into);
      if (!a || !b) return { result: 'unknown_game' as const };
      remove(from);
      return {
        result: 'merged' as const,
        into: { id: into, name: b.name, channelId: snowflake(into) },
        moved: 2,
        fromName: a.name,
        intoName: b.name,
      };
    }),
    archive: vi.fn(async (_g: string, id: number) => change(id, true)),
    restore: vi.fn(async (_g: string, id: number) => change(id, false)),
    ignore: vi.fn(async (_g: string, id: number): Promise<Done> => {
      const game = find(id);
      if (!game) return { result: 'unknown_game' };
      ignored.add(id);
      return { result: 'done', name: game.name };
    }),
    deleteGame: vi.fn(async (_g: string, id: number) => {
      if (!find(id)) return { result: 'unknown_game' as const };
      remove(id);
      return { result: 'deleted' as const, channelName: `game-${id}` };
    }),
    undoManage: vi.fn(async (_g: string, id: number) => {
      const undone = ignored.delete(id) || change(id, false).result === 'done';
      return { result: undone ? ('undone' as const) : ('too_late' as const), name: 'G' };
    }),
    suggestion: vi.fn(async () => ({
      updateId: 5,
      name: 'Hades II',
      week: 5,
      open: card.open,
      asked: card.asked,
      archived: false,
    })),
    resolveSuggestion: vi.fn(
      async (
        _g: string,
        _id: number,
        choice: { action: string; intoId?: number },
      ): Promise<SuggestionResult> => {
        if (!card.open) return { result: 'already_resolved' };
        card.open = false;
        const name = 'Hades II';
        const asked = card.asked.length;
        if (choice.action === 'create') {
          return { result: 'started', gameId: 1, name, asked, restored: false };
        }
        if (choice.action === 'later') {
          const refused = card.asked.map((userId) => ({ userId, days: 7 }));
          return { result: 'later', name, askAgainAt: 10, refused, returnsAt: 4 };
        }
        if (choice.action === 'never') return { result: 'never', name, asked };
        const into = { intoName: 'Game 1', intoId: 1, channelId: snowflake(1) };
        return { result: 'merged', name, ...into, asked };
      },
    ),
    undoSuggestion: vi.fn(async () => {
      const result = card.open ? ('too_late' as const) : ('undone' as const);
      card.open = true;
      return { result };
    }),
    reportBack: vi.fn(async (_g: string, updateId: number, chosen: number[] | 'all') => {
      if (updateId !== 7) return null;
      for (const id of chosen === 'all' ? [1, 2] : chosen) back.add(id);
      const quiet = (id: number) => ({ id, name: `Game ${id}`, idleDays: 61 });
      return { days: 60, archived: [quiet(1)], removed: [quiet(2)], backIds: [...back], more: 0 };
    }),
    resolveRemoved: vi.fn<ManageService['resolveRemoved']>(async ({ choice }) => {
      if (!problem.open) return { result: 'already_resolved' };
      problem.open = false;
      return { result: choice === 'recreate' ? 'started' : 'stopped', name: 'Game 1' };
    }),
    keepArchives: vi.fn(async (_g: string, updateId: number, chosen: number[] | 'all') => {
      if (updateId !== 8) return null;
      for (const id of chosen === 'all' ? [1, 2] : chosen) {
        if (!notice.deleted.has(id)) notice.kept.add(id);
      }
      return {
        deleteOn: new Date(Date.UTC(2027, 1, 1)),
        games: [1, 2].map((id) => ({ id, name: `Game ${id}` })),
        keptIds: [...notice.kept],
        deletedIds: [...notice.deleted],
        off: notice.off,
      };
    }),
  } satisfies ManageService;
  return { service, games, card, notice };
}

function setup(count?: number, options: { blocked?: boolean; grants?: CommandPermissions[] } = {}) {
  const fake = fakeService(count);
  const settings = {
    get: vi.fn(async () => ({ deleteArchivedAfterDays: null })),
    change: vi.fn(async () => undefined),
  };
  const manage = createManage({
    managing: true,
    service: fake.service,
    settings,
    dashboard: async () => message([text('the dashboard')]),
    source: {
      commandId: (name) => `${name}-command`,
      fetch: async () => options.grants ?? [],
    },
  });
  const setupFeature: Feature = { name: 'setup', ...manage.setup };
  const router = testRouter(
    [...manage.features, setupFeature],
    options.blocked ? async () => false : undefined,
  );
  return { ...fake, ...router, settings, manage };
}

const merge = (into: number) => ({ into0: { values: [String(into)] } });
const sure = { sure: { values: ['yes'] } };
const edit = { name: { value: 'New' }, names: { value: 'New\nOld' }, channel: { values: [] } };

/** Everything that can be pressed or sent. */
const EVERY: [Kind, string, FakeOptions['fields']?, string[]?][] = [
  ['button', ids.mg.open(1)],
  ['button', ids.mg.merge(1)],
  ['button', ids.mg.edit(1)],
  ['button', ids.mg.delete(1)],
  ['button', ids.mg.archive(1)],
  ['button', ids.mg.restore(1)],
  ['button', ids.mg.ignore(1)],
  ['button', ids.mg.undo(1)],
  ['modal', ids.mg.saveMerge(1), merge(2)],
  ['modal', ids.mg.saveEdit(1), edit],
  ['modal', ids.mg.saveDelete(1), sure],
  ['button', ids.sug.create(5)],
  ['button', ids.sug.later(5)],
  ['button', ids.sug.never(5)],
  ['button', ids.sug.merge(5)],
  ['button', ids.sug.undo(5)],
  ['modal', ids.sug.saveMerge(5), merge(2)],
  ['select', ids.quiet.back(7), undefined, ['1']],
  ['button', ids.quiet.undo(7)],
  ['select', ids.purge.keep(8), undefined, ['1']],
  ['button', ids.purge.keepAll(8)],
  ['button', ids.problem.recreate(9)],
  ['button', ids.problem.stop(9)],
  ['button', ids.setup.space()],
  ['button', ids.setup.purge()],
  ['select', ids.setup.manage(), undefined, ['1']],
  ['modal', ids.setup.savePurge(), { purge: { values: ['365'] } }],
];

const options = (fields: FakeOptions['fields'], values?: string[]): FakeOptions => ({
  ...PUBLIC,
  ...(fields ? { fields } : {}),
  ...(values ? { values } : {}),
});

describe('every button and form', () => {
  it.each(EVERY)('answers, and answers again: %s %s', async (kind, id, fields, values) => {
    const t = setup();
    for (let n = 0; n < 2; n += 1) {
      const sent = await t.run(kind, id, options(fields, values));
      expect(sent.sent.length + sent.shown.length).toBeGreaterThan(0);
      expect(sent.said()).not.toContain('Something went wrong');
    }
  });

  // Members have private messages too, so one says nothing about who may press.
  it.each(EVERY)('refuses an ordinary member: %s %s', async (kind, id, f, v) => {
    const t = setup();
    for (const ephemeral of [false, true]) {
      const sent = await t.run(kind, id, { ...options(f, v), permissions: 0n, ephemeral });
      expect(sent.said()).toContain("don't have permission");
      expect(sent.shown).toEqual([]);
    }
    for (const method of Object.values(t.service)) expect(method).not.toHaveBeenCalled();
    expect(t.settings.change).not.toHaveBeenCalled();
  });

  it.each(EVERY)('does nothing in a blocked server: %s %s', async (kind, id, f, v) => {
    const t = setup(3, { blocked: true });
    expect((await t.run(kind, id, options(f, v))).said()).toContain("isn't available");
    for (const method of Object.values(t.service)) expect(method).not.toHaveBeenCalled();
  });

  it.each(EVERY)('answers even when the service fails: %s %s', async (kind, id, f, v) => {
    const t = setup();
    const down = async (): Promise<never> => {
      throw new Error('the database is down');
    };
    for (const method of Object.values(t.service)) method.mockImplementation(down);
    t.settings.get.mockImplementation(down);
    t.settings.change.mockImplementation(down);
    // The dashboard is medium's, so it is the one thing that can't fail here.
    if (id === ids.setup.space()) return;
    expect((await t.run(kind, id, options(f, v))).said()).toContain('Something went wrong');
  });

  it('calls an unreadable ID out of date', async () => {
    const t = setup();
    for (const id of ['gc:mg:archive:x', 'gc:sug:create', 'gc:problem:stop:-1', 'gc:mg:gone:1']) {
      expect((await t.run('button', id, PUBLIC)).said()).toContain('out of date');
    }
  });
});

describe('/managegame', () => {
  it('archives, restores and stops tracking, once however often pressed', async () => {
    const t = setup();
    const first = await t.run('button', ids.mg.archive(1), PANEL);
    expect(first.how()).toEqual(['update']);
    expect(first.said()).toContain('Archiving');
    const second = await t.run('button', ids.mg.archive(1), PANEL);
    expect(second.how()).toEqual(['reply']);
    expect(second.said()).toContain('already archived');

    expect((await t.run('button', ids.mg.undo(1), PANEL)).how()).toEqual(['update']);
    expect((await t.run('button', ids.mg.undo(1), PANEL)).said()).toContain('too late');
    expect((await t.run('button', ids.mg.restore(1), PANEL)).said()).toContain('already back');

    await t.run('button', ids.mg.ignore(1), PANEL);
    expect((await t.run('button', ids.mg.ignore(1), PANEL)).said()).toContain('not here');
  });

  it('copes with a game deleted between opening a form and sending it', async () => {
    const t = setup();
    for (const id of [ids.mg.delete(1), ids.mg.edit(1), ids.mg.merge(1)]) {
      checkModal((await t.run('button', id, PANEL)).shown[0]!);
    }
    await t.run('modal', ids.mg.saveDelete(1), { ...PANEL, fields: sure });
    for (const [id, fields] of [
      [ids.mg.saveDelete(1), sure],
      [ids.mg.saveEdit(1), edit],
      [ids.mg.saveMerge(1), merge(2)],
    ] as const) {
      expect((await t.run('modal', id, { ...PANEL, fields })).said()).toContain('not here');
    }
    for (const id of [ids.mg.delete(1), ids.mg.edit(1), ids.mg.merge(1), ids.mg.open(1)]) {
      const sent = await t.run('button', id, PANEL);
      expect(sent.shown).toEqual([]);
      expect(sent.said()).toContain('not here');
    }
  });

  it('needs the box ticked to delete, and another game to merge into', async () => {
    const t = setup(1);
    const unsure = await t.run('modal', ids.mg.saveDelete(1), { ...PANEL, fields: {} });
    expect(unsure.said()).toContain('Tick the box');
    expect(t.service.deleteGame).not.toHaveBeenCalled();
    expect((await t.run('button', ids.mg.merge(1), PANEL)).said()).toContain('no other game');
    const self = await t.run('modal', ids.mg.saveMerge(1), { ...PANEL, fields: merge(1) });
    expect(self.said()).toContain('different game');
    expect(t.service.merge).not.toHaveBeenCalled();
  });

  it('works with more games than a form can list', async () => {
    const t = setup(130);
    checkModal((await t.run('button', ids.mg.merge(1), PANEL)).shown[0]!);
  });

  it('finds the game by suggestion or by typed name', async () => {
    const t = setup(30);
    const command = t.manage.features[0]!.commands![0]!;
    for (const [typed, expected] of [
      ['2', 'Game 2'],
      ['game 2', 'Game 2'],
      ['nothing', 'not here'],
    ]) {
      const reply = vi.fn(async () => undefined);
      await command.run({
        guildId: GUILD,
        interaction: { options: { getString: () => typed }, user: { id: USER } } as never,
        respond: { reply } as never,
        args: [],
        logger: {} as never,
      });
      expect(JSON.stringify(reply.mock.calls)).toContain(expected);
    }
    const respond = vi.fn(async () => undefined);
    await command.autocomplete!({ options: { getFocused: () => '' }, respond } as never, GUILD);
    expect((respond.mock.calls[0] as unknown[][])[0]).toHaveLength(25);
  });
});

describe('public cards', () => {
  it('keeps the first answer when two people press', async () => {
    const t = setup();
    const [a, b] = await Promise.all([
      t.run('button', ids.sug.create(5), PUBLIC),
      t.run('button', ids.sug.never(5), { ...PUBLIC, userId: snowflake(2) }),
    ]);
    expect(a.how()).toEqual(['update']);
    expect(a.said()).toContain('is getting a channel');
    expect(b.how()).toEqual(['reply']);
    expect(b.said()).toContain('already answered');
    expect((await t.run('button', ids.sug.merge(5), PUBLIC)).shown).toEqual([]);
  });

  it('puts the question back on Undo, once', async () => {
    const t = setup();
    await t.run('button', ids.sug.later(5), PUBLIC);
    expect((await t.run('button', ids.sug.undo(5), PUBLIC)).said()).toContain('Make a channel');
    expect((await t.run('button', ids.sug.undo(5), PUBLIC)).said()).toContain('too late');
  });

  it('says what follows for the people who asked, and only takes back a refusal', async () => {
    for (const [action, words, undo] of [
      ['create', 'Approved by', false],
      ['later', `<@${snowflake(3)}> not for 7 days`, true],
      ['never', 'nobody can ask for one', true],
    ] as const) {
      const t = setup();
      t.card.asked = [snowflake(3)];
      const said = (await t.run('button', ids.sug[action](5), PUBLIC)).said();
      expect(said).toContain(words);
      expect(said.includes(ids.sug.undo(5))).toBe(undo);
    }
    const t = setup();
    t.card.asked = [snowflake(3), snowflake(4)];
    const merged = await t.run('modal', ids.sug.saveMerge(5), { ...PUBLIC, fields: merge(2) });
    expect(merged.said()).toContain('2 people who asked were added to <#');
    expect(merged.said()).not.toContain(ids.sug.undo(5));
  });

  it('adds a suggestion to an existing game', async () => {
    const t = setup();
    checkModal((await t.run('button', ids.sug.merge(5), PUBLIC)).shown[0]!);
    const sent = await t.run('modal', ids.sug.saveMerge(5), { ...PUBLIC, fields: merge(1) });
    expect(sent.said()).toContain('now counts as');
  });

  it('redraws the quiet report as games come back', async () => {
    const t = setup();
    const one = await t.run('select', ids.quiet.back(7), { ...PUBLIC, values: ['1'] });
    expect(one.how()).toEqual(['update']);
    expect(one.said()).toContain('Brought back (1)');
    const all = await t.run('button', ids.quiet.undo(7), PUBLIC);
    expect(all.said()).toContain('Brought back (2)');
    expect((await t.run('button', ids.quiet.undo(99), PUBLIC)).said()).toContain('out of date');
  });

  it('answers a problem card once', async () => {
    const t = setup();
    expect((await t.run('button', ids.problem.stop(9), PUBLIC)).said()).toContain(
      'not managed any more',
    );
    expect((await t.run('button', ids.problem.recreate(9), PUBLIC)).how()).toEqual(['reply']);
  });

  it('opens a private panel from Manage, and saves the Old archives choice', async () => {
    const t = setup();
    expect((await t.run('button', ids.mg.open(1), PUBLIC)).how()).toEqual(['reply']);
    checkModal((await t.run('button', ids.setup.purge(), PANEL)).shown[0]!);
    const fields = { purge: { values: ['730'] } };
    const saved = await t.run('modal', ids.setup.savePurge(), { ...PANEL, fields });
    expect(t.settings.change).toHaveBeenCalledWith(GUILD, { deleteArchivedAfterDays: 730 });
    expect(saved.said()).toContain('2 years');
  });
});

describe('the notice before old archives are deleted', () => {
  const pick = { ...PUBLIC, values: ['1'] };

  it('keeps the chosen ones, then all, however often pressed', async () => {
    const t = setup();
    const one = await t.run('select', ids.purge.keep(8), pick);
    expect(one.how()).toEqual(['update']);
    expect(one.said()).toContain('Keeping (1)');
    expect(one.said()).toContain('will be deleted');
    const [a, b] = await Promise.all([
      t.run('button', ids.purge.keepAll(8), PUBLIC),
      t.run('button', ids.purge.keepAll(8), { ...PUBLIC, userId: snowflake(2) }),
    ]);
    for (const sent of [a, b]) {
      expect(sent.said()).toContain('Keeping (2)');
      expect(sent.said()).not.toContain('gc:purge');
    }
  });

  it('says what was already deleted, or that the setting is off', async () => {
    const t = setup();
    t.notice.deleted.add(1).add(2);
    const late = await t.run('button', ids.purge.keepAll(8), PUBLIC);
    expect(late.said()).toContain('Deleted (2)');
    expect(late.said()).not.toContain('gc:purge');

    const off = setup();
    off.notice.off = true;
    const sent = await off.run('select', ids.purge.keep(8), pick);
    expect(sent.said()).toContain('Nothing will be deleted');
    expect(sent.said()).not.toContain('gc:purge');
    expect((await off.run('button', ids.purge.keepAll(99), PUBLIC)).said()).toContain(
      'out of date',
    );
  });

  it.each([1, 25])('is within Discord limits with %i games in every state', (count) => {
    const games = list(count, (i) => ({ id: i + 1, name: longName(i) }));
    const all = games.map((g) => g.id);
    const half = all.slice(0, Math.ceil(count / 2));
    for (const state of [
      { keptIds: [], deletedIds: [] },
      { keptIds: half, deletedIds: [] },
      { keptIds: all, deletedIds: [] },
      { keptIds: half, deletedIds: all.slice(half.length) },
      { keptIds: [], deletedIds: all },
      { keptIds: [], deletedIds: [], off: true },
    ]) {
      checkMessage(deleteNoticeView({ updateId: 1, deleteOn: new Date(0), games, ...state }));
    }
  });

  it('refuses to leave a channel out', () => {
    const games = list(26, (i) => ({ id: i + 1, name: 'x' }));
    const input = { updateId: 1, deleteOn: new Date(0), games, keptIds: [], deletedIds: [] };
    expect(() => deleteNoticeView(input)).toThrow(/at most/);
  });
});

describe('who may press', () => {
  const press = { user: { id: USER }, member: { roles: ['mods'] } };
  const role = (id: string, permission: boolean) => ({ id, type: 1, permission });
  const user = (permission: boolean) => ({ id: USER, type: 2, permission });
  const source = (fetch: () => Promise<CommandPermissions[]>) => ({
    commandId: (name: string) => name,
    fetch,
  });
  const allows = (grants: CommandPermissions[], rule?: Rule) =>
    new CardPermissions(source(async () => grants)).allows(press as never, GUILD, rule);

  it('follows the Integrations settings for /setup', async () => {
    expect(await allows([])).toBe(false);
    expect(await allows([{ id: 'setup', permissions: [role('mods', true)] }])).toBe(true);
    expect(await allows([{ id: 'setup', permissions: [role('others', true)] }])).toBe(false);
    expect(await allows([{ id: 'setup', permissions: [role(GUILD, true)] }])).toBe(true);
    expect(await allows([{ id: 'setup', permissions: [role('mods', true), user(false)] }])).toBe(
      false,
    );
    // Allowing the whole bot for a role makes nobody an admin.
    for (const rule of [CARD_RULE, PANEL_RULE, SETUP_RULE, ADD_GAME_RULE]) {
      expect(await allows([{ id: 'app', permissions: [role('mods', true)] }], rule)).toBe(false);
    }
    expect(
      await allows([
        { id: 'app', permissions: [role('mods', true)] },
        { id: 'setup', permissions: [role('mods', false)] },
      ]),
    ).toBe(false);
  });

  it('takes a grant for /managegame for the panel and for adding games only', async () => {
    const grant = [{ id: 'managegame', permissions: [role('mods', true)] }];
    expect(await allows(grant, ADD_GAME_RULE)).toBe(true);
    const ask = [{ id: 'addgame', permissions: [role('mods', true)] }];
    expect(await allows(ask, ADD_GAME_RULE)).toBe(false);
    expect(await allows(grant, PANEL_RULE)).toBe(true);
    expect(await allows(grant, CARD_RULE)).toBe(false);
    expect(await allows(grant, SETUP_RULE)).toBe(false);
  });

  it('wants Manage Server for the parts of /setup', async () => {
    const t = setup();
    const moderator = { permissions: PermissionFlagsBits.ManageChannels };
    for (const id of [ids.setup.purge(), ids.setup.space()]) {
      expect((await t.run('button', id, moderator)).said()).toContain("don't have permission");
    }
    expect((await t.run('button', ids.mg.open(1), moderator)).said()).toContain('Game 1');
  });

  it('keeps the answer until told of a change, and keeps the old one if Discord fails', async () => {
    const fetch = vi.fn(async () => [{ id: 'setup', permissions: [role('mods', true)] }]);
    const permissions = new CardPermissions(source(fetch));
    await permissions.allows(press as never, GUILD);
    await permissions.allows(press as never, GUILD);
    expect(fetch).toHaveBeenCalledOnce();
    permissions.invalidate(GUILD);
    fetch.mockRejectedValueOnce(new Error('503'));
    expect(await permissions.allows(press as never, GUILD)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  // Regression: five failed lookups used to open the server's circuit breaker.
  it('can not be used to pause the server while Discord fails', async () => {
    const manage = createManage({
      service: fakeService().service,
      settings: { get: vi.fn(), change: vi.fn() },
      dashboard: vi.fn(),
      managing: true,
      source: source(async () => {
        throw new Error('503');
      }),
    });
    const other: Feature = {
      name: 'x',
      buttons: { ok: { run: ({ respond }) => respond.reply({ content: 'fine' }) } },
    };
    const t = testRouter([...manage.features, other]);
    for (let n = 0; n < 8; n += 1) {
      const sent = await t.run('button', ids.problem.recreate(1));
      expect(sent.said()).toContain('permissions could not be checked');
    }
    expect((await t.run('button', 'gc:x:ok')).said()).toContain('fine');
    expect(t.dispatcher.trippedCount()).toBe(0);
  });
});

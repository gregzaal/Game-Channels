import { describe, expect, it, vi } from 'vitest';
import { GUILD, testRouter, USER } from '../../test/interactions.js';
import { ids } from '../../ui/ids.js';
import { checkMessage, checkModal, list, longName, snowflake } from '../../ui/testUtils.js';
import { joinResultView, leaveResultView } from '../../ui/views/members.js';
import { problemView } from '../../ui/views/updates.js';
import type { MessageView } from '../../ui/components.js';
import type { GameRef, GameSummary, JoinResult, LeaveResult, MyGames } from '../games/service.js';
import { directoryFeatures, type HandlerService } from './handlers.js';
import { createDirectory } from './index.js';

const summary = (id: number, extra: Partial<GameSummary> = {}): GameSummary => ({
  id,
  name: `Game ${id}`,
  channelId: snowflake(id),
  thread: false,
  archived: false,
  roleId: null,
  members: 1,
  week: 1,
  createdAt: new Date(0),
  ...extra,
});

/** A games service in memory, for one person. */
function fakeService(count = 3) {
  const games = list(count, (i) => summary(i + 1));
  const mine = new Map<number, Date>();
  const left = new Map<number, Date>();
  let autoAdd = true;
  const find = (id: number) => games.find((g) => g.id === id);
  const join = vi.fn<HandlerService['join']>(async (_who, id) => {
    const game = find(id);
    if (!game) return { result: 'unknown_game' };
    const already = mine.has(id);
    if (!already) mine.set(id, new Date());
    left.delete(id);
    return {
      result: already ? 'already' : 'joined',
      game: { id, name: game.name, channelId: snowflake(id) },
    };
  });
  const leave = vi.fn<HandlerService['leave']>(async (_who, id) => {
    const game = find(id);
    if (!game) return { result: 'unknown_game' };
    const had = mine.delete(id);
    left.set(id, new Date());
    return { result: had ? 'left' : 'not_in', game: { id, name: game.name } };
  });
  const service = {
    games: vi.fn(async () => [...games]),
    myGames: vi.fn(
      async (): Promise<MyGames> => ({
        games: [...mine].map(([id, since]) => ({
          id,
          name: find(id)!.name,
          channelId: snowflake(id),
          source: 'self' as const,
          since,
        })),
        left: [...left].map(([id, since]) => ({ id, name: find(id)!.name, since })),
        autoAdd,
      }),
    ),
    join,
    leave,
    choose: vi.fn<HandlerService['choose']>(async (who, choice) => {
      const joined: GameRef[] = [];
      const gone: { id: number; name: string }[] = [];
      for (const id of choice.join) {
        const r: JoinResult = await join(who, id);
        if ('game' in r) joined.push(r.game);
      }
      for (const id of choice.leave) {
        const r: LeaveResult = await leave(who, id);
        if (r.result === 'left') gone.push(r.game);
      }
      return { joined, left: gone, failed: [] };
    }),
    setAutoAdd: vi.fn(async (_who, on: boolean) => void (autoAdd = on)),
  } satisfies HandlerService;
  return { service, games, mine, left, autoAdd: () => autoAdd };
}

function setup(count?: number, isAllowed?: () => Promise<boolean>) {
  const fake = fakeService(count);
  const features = directoryFeatures({
    service: fake.service,
    privacyUrl: 'https://example.com/privacy',
  });
  return { ...fake, ...testRouter(features, isAllowed) };
}

const submit = (selected: number[]) => ({
  g0: { values: selected.map(String) },
});

describe('the picker', () => {
  it('opens with your games ticked, and applies the differences', async () => {
    const t = setup();
    await t.run('button', ids.dir.join(1));
    const open = await t.run('button', ids.dir.choose());
    expect(open.how()).toEqual(['showModal']);
    expect(JSON.stringify(checkModal(open.shown[0]!))).toContain('"default":true');

    const sent = await t.run('modal', ids.dir.saveChoice(Date.now()), { fields: submit([2]) });
    expect(t.service.choose).toHaveBeenCalledWith(
      { guildId: GUILD, userId: USER },
      { join: [2], leave: [1] },
    );
    expect(sent.said()).toContain('Joined');
    expect(sent.said()).toContain('Left Game 1');
  });

  it('changes nothing the second time it is sent', async () => {
    const t = setup();
    const id = ids.dir.saveChoice(Date.now());
    await t.run('modal', id, { fields: submit([2]) });
    const again = await t.run('modal', id, { fields: submit([2]) });
    expect(t.service.choose).toHaveBeenCalledOnce();
    expect(again.said()).toContain('Nothing changed.');
  });

  it('does not rejoin a game left after the form was opened', async () => {
    const t = setup();
    await t.run('button', ids.dir.join(1));
    const openedAt = Date.now() - 1;
    await t.run('button', ids.my.leave(1), { ephemeral: true });
    await t.run('modal', ids.dir.saveChoice(openedAt), { fields: submit([1]) });
    expect(t.mine.has(1)).toBe(false);
  });

  // Regression: the time was read after the games, so a join in between was undone.
  it('leaves alone a game joined while the form was being made', async () => {
    let now = 1_000_000;
    const fake = fakeService();
    const all = fake.service.games.getMockImplementation()!;
    fake.service.games.mockImplementation(async () => {
      now += 5;
      fake.mine.set(1, new Date(now));
      now += 5;
      return all();
    });
    const features = directoryFeatures({
      service: fake.service,
      privacyUrl: 'https://example.com/privacy',
      now: () => now,
    });
    const t = testRouter(features);
    const open = await t.run('button', ids.dir.choose());
    const { custom_id: id } = open.shown[0]!.toJSON();
    fake.service.games.mockImplementation(all);
    await t.run('modal', id, { fields: submit([2]) });
    expect(fake.service.choose).toHaveBeenCalledWith(expect.anything(), { join: [2], leave: [] });
  });

  it('skips a game deleted between opening and sending', async () => {
    const t = setup();
    const openedAt = Date.now();
    t.games.splice(1, 1);
    const sent = await t.run('modal', ids.dir.saveChoice(openedAt), { fields: submit([2]) });
    expect(t.service.choose).not.toHaveBeenCalled();
    expect(sent.said()).toContain('Nothing changed.');
  });

  it('says so when there are no games', async () => {
    const t = setup(0);
    const open = await t.run('button', ids.dir.choose());
    expect(open.how()).toEqual(['reply']);
    expect(open.said()).toContain('no games to choose');
  });

  it('opens for someone in none of 130 games, and for someone in all of them', async () => {
    const t = setup(130);
    checkModal((await t.run('button', ids.dir.choose())).shown[0]!);
    for (const g of t.games) t.mine.set(g.id, new Date(0));
    checkModal((await t.run('button', ids.dir.choose())).shown[0]!);
    // Sending it with nothing ticked leaves only what it could show.
    await t.run('modal', ids.dir.saveChoice(Date.now()), { fields: {} });
    expect(t.mine.size).toBe(30);
  });

  it('redraws "My games" when opened from it', async () => {
    const t = setup();
    const sent = await t.run('modal', ids.dir.saveChoice(Date.now()), {
      fields: submit([2]),
      ephemeral: true,
    });
    expect(sent.how()).toEqual(['update']);
    expect(sent.said()).toContain('Your games');
  });

  it('refuses a form it cannot read', async () => {
    const t = setup();
    const sent = await t.run('modal', 'gc:dir:save-choice:abc', { fields: submit([2]) });
    expect(sent.said()).toContain('out of date');
    expect(t.service.choose).not.toHaveBeenCalled();
  });
});

describe('buttons', () => {
  it('answers a double press of Join, Undo and Rejoin', async () => {
    const t = setup();
    const presses = (id: string) => Promise.all([t.run('button', id), t.run('button', id)]);

    const [a, b] = await presses(ids.dir.join(1));
    expect(a.said()).toContain('You are in.');
    expect(b.said()).toContain('already');

    for (const p of await presses(ids.dir.undo(1))) {
      expect(p.how()).toEqual(['update']);
      expect(p.said()).toContain('You left');
    }
    for (const p of await presses(ids.dir.rejoin(1))) expect(p.how()).toEqual(['update']);
    expect(t.mine.has(1)).toBe(true);
  });

  it('works "My games": leave, rejoin and the automatic adding switch', async () => {
    const t = setup();
    await t.run('button', ids.dir.join(1));
    const mine = await t.run('button', ids.dir.mine());
    expect(mine.how()).toEqual(['reply']);

    for (let n = 0; n < 2; n += 1) {
      const gone = await t.run('button', ids.my.leave(1), { ephemeral: true });
      expect(gone.how()).toEqual(['update']);
      expect(gone.said()).toContain('Games you left');
    }
    await t.run('button', ids.my.rejoin(1), { ephemeral: true });
    expect(t.mine.has(1)).toBe(true);

    for (let n = 0; n < 2; n += 1) {
      const off = await t.run('button', ids.my.auto(false), { ephemeral: true });
      expect(off.said()).toContain('Automatic adding is off');
    }
    expect(t.autoAdd()).toBe(false);
    await t.run('button', ids.my.auto(true), { ephemeral: true });
    expect(t.autoAdd()).toBe(true);
  });

  it('stops tracking from the message in a channel, and leaves that message alone', async () => {
    const t = setup();
    await t.run('button', ids.dir.join(1));
    for (let n = 0; n < 2; n += 1) {
      const off = await t.run('button', ids.my.stop());
      expect(off.how()).toEqual(['reply']);
      expect(off.said()).toContain('is not tracked any more');
      expect(t.autoAdd()).toBe(false);
    }
    expect(t.mine.has(1)).toBe(true);
    const on = await t.run('button', ids.my.auto(true), { ephemeral: true });
    expect(on.said()).toContain('Automatic adding is on');
    expect(t.autoAdd()).toBe(true);
  });

  it('shows someone in no games an empty list', async () => {
    const t = setup();
    expect((await t.run('button', ids.dir.mine())).said()).toContain('not in any yet');
  });

  it('copes with buttons for a game that has gone', async () => {
    const t = setup();
    for (const id of [ids.dir.join(99), ids.dir.rejoin(99), ids.dir.undo(99)]) {
      expect((await t.run('button', id)).said()).toContain('not here any more');
    }
    expect((await t.run('button', ids.my.leave(99))).how()).toEqual(['update']);
    expect((await t.run('button', ids.my.rejoin(99))).said()).toContain('not here any more');
    for (const id of ['gc:dir:join:x', 'gc:dir:join', 'gc:my:auto:maybe', 'gc:dir:gone']) {
      expect((await t.run('button', id)).said()).toContain('out of date');
    }
  });

  it.each([
    ['button', ids.dir.join(1)],
    ['button', ids.dir.undo(1)],
    ['button', ids.dir.mine()],
    ['button', ids.dir.choose()],
    ['button', ids.my.leave(1)],
    ['button', ids.my.auto(false)],
    ['button', ids.my.stop()],
    ['modal', ids.dir.saveChoice(1)],
  ] as const)('answers even when the service fails: %s %s', async (kind, id) => {
    const t = setup();
    const down = async (): Promise<never> => {
      throw new Error('the database is down');
    };
    for (const method of Object.values(t.service)) {
      (method as ReturnType<typeof vi.fn>).mockImplementation(down);
    }
    const sent = await t.run(kind, id, { fields: {} });
    expect(sent.said()).toContain('Something went wrong');
  });

  it('works in a paused server and not in a blocked one', async () => {
    // Pausing stops automatic adding only, which is the service's business.
    const paused = setup();
    expect((await paused.run('button', ids.dir.join(1))).said()).toContain('You are in.');

    const blocked = setup(3, async () => false);
    for (const id of [ids.dir.join(1), ids.dir.choose(), ids.my.auto(false)]) {
      expect((await blocked.run('button', id)).said()).toContain("isn't available");
    }
    expect(blocked.service.join).not.toHaveBeenCalled();
    expect(blocked.service.setAutoAdd).not.toHaveBeenCalled();
  });
});

describe('a deleted channel', () => {
  it('matters only if it is the directory', async () => {
    const record = { channelId: 'directory', messageId: 'm', contentHash: 'h' };
    const directory = createDirectory({
      service: {
        ...fakeService().service,
        status: async () => ({
          state: 'on',
          missingPermissions: [],
          creating: 0,
          problems: [],
          unpostedRequests: [],
        }),
        onChanged: () => () => undefined,
      },
      store: {
        get: async () => record,
        saveChannel: async () => undefined,
        saveMessage: async () => undefined,
      },
      discord: {} as never,
      onChannelMissing: async () => undefined,
      dispatch: async () => undefined,
      privacyUrl: 'https://example.com/privacy',
      logger: {} as never,
    });
    const touch = vi.spyOn(directory.scheduler, 'touch').mockImplementation(() => undefined);
    await directory.onChannelDelete(GUILD, 'other');
    expect(touch).not.toHaveBeenCalled();
    await directory.onChannelDelete(GUILD, 'directory');
    expect(touch).toHaveBeenCalledWith(GUILD, { verify: true });
  });
});

describe('result and problem views', () => {
  const game = { id: 1, name: longName(1), channelId: snowflake(1) };
  const name = longName(1);
  const joins: JoinResult[] = [
    { result: 'joined', game },
    { result: 'already', game },
    { result: 'soon', name },
    { result: 'unknown_game' },
    { result: 'full', name },
    { result: 'failed', name, problem: 'permissions' },
    { result: 'failed', name, problem: 'discord' },
  ];
  const leaves: LeaveResult[] = [
    { result: 'left', game },
    { result: 'not_in', game },
    { result: 'unknown_game' },
    { result: 'failed', name, problem: 'discord' },
  ];
  const views: MessageView[] = [
    ...joins.map(joinResultView),
    ...leaves.map(leaveResultView),
    problemView({ updateId: 1, text: 'x'.repeat(3000), choices: 'removed' }),
    problemView({ updateId: 1, text: 'Missing a permission.' }),
  ];
  it.each(views)('is within Discord limits', (view) => void checkMessage(view));
});

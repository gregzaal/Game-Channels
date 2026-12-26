import type { Interaction } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InteractionRouter } from '../../interactions/router.js';
import { GuildDispatcher } from '../../runtime/dispatcher.js';
import { fakeLogger } from '../../runtime/testUtils.js';
import type { MessageView } from '../../ui/components.js';
import { ids } from '../../ui/ids.js';
import { chooserModal } from '../../ui/modals/chooser.js';
import { checkMessage, checkModal, list, longName, snowflake } from '../../ui/testUtils.js';
import type { GameSummary, MyGames } from '../games/service.js';
import { chosenChanges } from './handlers.js';
import { createDirectory } from './index.js';
import { DirectoryPublisher } from './publisher.js';
import type { DirectoryDiscord, DirectoryRecord, MessageState } from './types.js';

const GUILD = '100000000000000001';

const game = (i: number, extra: Partial<GameSummary> = {}): GameSummary => ({
  id: i,
  name: longName(i),
  channelId: snowflake(i),
  thread: false,
  archived: false,
  roleId: null,
  members: i,
  week: i % 9,
  createdAt: new Date(0),
  ...extra,
});

/** One server's directory channel, in memory. */
function world() {
  const messages = new Map<string, MessageView>();
  const log: string[] = [];
  const record: DirectoryRecord = {};
  const state = { channel: false, next: 0, fail: 0 };
  const stateOf = (messageId: string): MessageState => {
    if (!state.channel) return 'channel_gone';
    return messages.has(messageId) ? 'ok' : 'message_gone';
  };
  const discord: DirectoryDiscord = {
    async createDirectoryChannel() {
      log.push('create');
      state.channel = true;
      return { channelId: 'chan' };
    },
    async findDirectoryMessage() {
      const [messageId] = messages.keys();
      return messageId ? { messageId } : null;
    },
    async sendDirectoryMessage(_g, _c, view) {
      if (state.fail > 0 && state.fail--) throw new Error('Discord is down');
      log.push('send');
      const messageId = `m${(state.next += 1)}`;
      messages.set(messageId, view);
      return { messageId };
    },
    async editDirectoryMessage(_g, _c, messageId, view) {
      if (state.fail > 0 && state.fail--) throw new Error('Discord is down');
      const found = stateOf(messageId);
      if (found === 'ok') {
        log.push('edit');
        messages.set(messageId, view);
      }
      return found;
    },
    async checkDirectoryMessage(_g, _c, messageId) {
      return stateOf(messageId);
    },
  };
  const store = {
    get: async () => ({ ...record }),
    saveChannel: async (_g: string, channelId: string) => void (record.channelId = channelId),
    saveMessage: async (_g: string, messageId: string, contentHash: string) =>
      void Object.assign(record, { messageId, contentHash }),
  };
  const writes = () => log.filter((l) => l === 'send' || l === 'edit').length;
  return { discord, store, record, messages, log, state, writes };
}

function setup(games: GameSummary[] = [game(1)], w = world()) {
  const members = new Map<number, Set<string>>();
  const listeners = new Set<(guildId: string) => void>();
  const changed = () => listeners.forEach((l) => l(GUILD));
  const asked = vi.fn(async () => undefined);
  const service = {
    status: async () => ({
      state: 'on' as const,
      missingPermissions: [],
      creating: 0,
      unpostedRequests: [],
      problems: [],
    }),
    games: async () => games.map((g) => ({ ...g, members: members.get(g.id)?.size ?? 0 })),
    myGames: async (): Promise<MyGames> => ({ games: [], left: [], autoAdd: true }),
    join: vi.fn(async (who: { userId: string }, id: number) => {
      const set = members.get(id) ?? new Set<string>();
      members.set(id, set);
      const had = set.has(who.userId);
      set.add(who.userId);
      changed();
      return {
        result: had ? ('already' as const) : ('joined' as const),
        game: { id, name: 'G', channelId: snowflake(id) },
      };
    }),
    leave: vi.fn(async () => ({ result: 'unknown_game' as const })),
    choose: vi.fn(async () => ({ joined: [], left: [], failed: [] })),
    setAutoAdd: vi.fn(async () => undefined),
    onChanged: (listener: (guildId: string) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  const dispatcher = new GuildDispatcher({ logger: fakeLogger() });
  const directory = createDirectory({
    service,
    store: w.store,
    discord: w.discord,
    onChannelMissing: asked,
    dispatch: (guildId, name, task) => dispatcher.dispatch(guildId, name, task),
    privacyUrl: 'https://example.com/privacy',
    logger: fakeLogger(),
  });
  const router = new InteractionRouter({ dispatcher, logger: fakeLogger() });
  directory.features.forEach((f) => router.register(f));
  return { ...directory, w, games, service, router, dispatcher, asked, changed };
}

/** A button press by one person. */
function press(userId: string, customId: string) {
  const sent: unknown[] = [];
  const answer = async (payload: unknown) => {
    i.replied = true;
    sent.push(payload);
  };
  const i = {
    guildId: GUILD,
    customId,
    user: { id: userId },
    deferred: false,
    replied: false,
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isMessageComponent: () => true,
    isModalSubmit: () => false,
    isButton: () => true,
    isMenuActionItem: () => false,
    isAnySelectMenu: () => false,
    reply: answer,
    update: answer,
    followUp: answer,
  };
  return { interaction: i as unknown as Interaction, sent };
}

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => void vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => void vi.useRealTimers());

describe('scheduler', () => {
  it('waits 30 seconds after the last change', async () => {
    const d = setup();
    d.changed();
    await wait(20_000);
    d.changed();
    await wait(29_000);
    expect(d.w.writes()).toBe(0);
    await wait(1_000);
    expect(d.w.writes()).toBe(1);
  });

  it('writes at most twice for 50 joins in one minute', async () => {
    const d = setup();
    for (let n = 0; n < 50; n += 1) {
      await d.router.handle(press(snowflake(n), ids.dir.join(1)).interaction);
      await wait(1_200);
    }
    await wait(10 * 60_000);
    expect(d.w.writes()).toBeGreaterThan(0);
    expect(d.w.writes()).toBeLessThanOrEqual(2);
    expect(JSON.stringify(d.w.messages.get('m1')!.components)).toContain('50 members');
  });

  it('still updates a server that never goes quiet, a minute apart at least', async () => {
    const d = setup();
    const times: number[] = [];
    for (let n = 0; n < 90; n += 1) {
      const before = d.w.writes();
      await d.router.handle(press(snowflake(n), ids.dir.join(1)).interaction);
      await wait(10_000);
      if (d.w.writes() > before) times.push(Date.now());
    }
    expect(times.length).toBeGreaterThanOrEqual(2);
    for (let n = 1; n < times.length; n += 1) {
      expect(times[n]! - times[n - 1]!).toBeGreaterThanOrEqual(60_000);
    }
  });

  it('skips a change that does not show', async () => {
    const d = setup();
    d.changed();
    await wait(30_000);
    d.changed();
    await wait(90_000);
    expect(d.w.writes()).toBe(1);
  });

  it('keeps a change made while the message is being written', async () => {
    const d = setup();
    const send = d.w.discord.sendDirectoryMessage;
    d.w.discord.sendDirectoryMessage = async (...args) => {
      const sent = await send(...args);
      d.games.push(game(2));
      d.changed();
      return sent;
    };
    d.changed();
    await wait(30_000);
    await wait(60_000);
    expect(d.w.log).toEqual(['create', 'send', 'edit']);
  });

  it('retries after a failure without pausing the server', async () => {
    const d = setup();
    d.w.state.fail = 4;
    d.changed();
    await wait(60 * 60_000);
    expect(d.w.writes()).toBe(1);
    expect(d.dispatcher.trippedCount()).toBe(0);
  });

  it('starts nothing after stop, and a restart picks the change up', async () => {
    const d = setup();
    d.changed();
    await wait(30_000);
    d.games.push(game(2));
    d.changed();
    d.stop();
    await wait(10 * 60_000);
    await d.dispatcher.drainAll();
    expect(d.w.writes()).toBe(1);

    const again = setup(d.games, d.w);
    again.scheduler.touch(GUILD, { verify: true });
    await wait(30_000);
    expect(d.w.writes()).toBe(2);
    again.scheduler.touch(GUILD, { verify: true });
    await wait(5 * 60_000);
    expect(d.w.writes()).toBe(2);
  });

  it('lets two people press at once', async () => {
    const d = setup();
    const a = press(snowflake(1), ids.dir.join(1));
    const b = press(snowflake(2), ids.dir.join(1));
    const again = press(snowflake(1), ids.dir.join(1));
    await Promise.all([a, b, again].map((p) => d.router.handle(p.interaction)));
    expect(JSON.stringify(a.sent)).toContain('You are in.');
    expect(JSON.stringify(b.sent)).toContain('You are in.');
    expect(JSON.stringify(again.sent)).toContain('already');
    await wait(30_000);
    expect(d.w.writes()).toBe(1);
  });
});

describe('publisher', () => {
  const publisher = (w: ReturnType<typeof world>, games: GameSummary[] | null = [game(1)]) => {
    const asked = vi.fn(async () => undefined);
    const p = new DirectoryPublisher({
      loadDirectory: async () => games,
      store: w.store,
      discord: w.discord,
      onChannelMissing: asked,
    });
    return { p, asked };
  };

  it.each([0, 5, 88, 125, 480])('renders %i games within the limits', async (count) => {
    const games = list(count, (i) => game(i + 1));
    const w = world();
    await publisher(w, games).p.publish(GUILD);
    checkMessage(w.messages.get('m1')!);
    const form = chooserModal({
      games: games.map((g) => ({ id: g.id, name: g.name, week: g.week })),
      joinedIds: games.slice(0, 3).map((g) => g.id),
      openedAt: Date.now(),
    });
    if (count) checkModal(form);
    else expect(form).toBeNull();
  });

  it('brings a deleted message back', async () => {
    const w = world();
    const { p } = publisher(w);
    await p.publish(GUILD);
    w.messages.clear();
    expect(await p.publish(GUILD)).toBe('unchanged');
    expect(await p.publish(GUILD, { verify: true })).toBe('sent');
    expect(w.record.messageId).toBe('m2');
  });

  it('asks instead of recreating a deleted channel', async () => {
    const w = world();
    const { p, asked } = publisher(w);
    await p.publish(GUILD);
    w.state.channel = false;
    expect(await p.publish(GUILD, { verify: true })).toBe('channel_missing');
    expect(asked).toHaveBeenCalledOnce();
    expect(w.log.filter((l) => l === 'create')).toHaveLength(1);
  });

  it('posts into a channel it did not create', async () => {
    const w = world();
    w.state.channel = true;
    w.record.channelId = 'imported';
    expect(await publisher(w).p.publish(GUILD)).toBe('sent');
    expect(w.log).toEqual(['send']);
  });

  it('takes over a message that was sent but not saved', async () => {
    const w = world();
    const { p } = publisher(w);
    await p.publish(GUILD);
    delete w.record.messageId;
    expect(await p.publish(GUILD)).toBe('edited');
    expect(w.messages.size).toBe(1);
  });

  it('does nothing for a server that has no directory', async () => {
    const w = world();
    expect(await publisher(w, null).p.publish(GUILD)).toBe('off');
    expect(w.log).toEqual([]);
  });
});

describe('a submitted picker', () => {
  const at = (ms: number) => new Date(ms);
  const mine = (id: number, since = 0): MyGames['games'][number] => ({
    id,
    name: `G${id}`,
    channelId: snowflake(id),
    source: 'self',
    since: at(since),
  });
  const games = [game(1), game(2), game(3, { createdAt: at(200) }), game(4)];

  it('applies only the differences', () => {
    const member: MyGames = { games: [mine(1), mine(2)], left: [], autoAdd: true };
    expect(chosenChanges(games, member, [2, 4, 99], 100)).toEqual({ join: [4], leave: [1] });
  });

  it('never leaves what was created or joined after the form opened', () => {
    const member: MyGames = { games: [mine(3), mine(4, 200)], left: [], autoAdd: true };
    expect(chosenChanges(games, member, [], 100)).toEqual({ join: [], leave: [] });
  });

  it('never leaves a game the form could not show', () => {
    const many = list(130, (i) => game(i + 1));
    const member: MyGames = { games: many.map((g) => mine(g.id)), left: [], autoAdd: true };
    expect(chosenChanges(many, member, [], 100).leave).toHaveLength(100);
  });
});

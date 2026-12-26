import type { AutocompleteInteraction } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { fakeInteraction, GUILD, testRouter, type Kind } from '../../test/interactions.js';
import { ids } from '../../ui/ids.js';
import type { GameSummary, Person } from '../games/service.js';
import { gameNamed, memberFeatures } from './index.js';

const game = (id: number, name: string, week = 0): GameSummary => ({
  id,
  name,
  channelId: `40000000000000000${id}`,
  thread: false,
  archived: false,
  roleId: null,
  members: 1,
  week,
  createdAt: new Date(0),
});

function setup() {
  const all = [game(1, 'Factorio'), game(2, 'Counter-Strike 2', 9), game(3, '2048', 4)];
  const joined = new Set([1]);
  let changed: (guildId: string) => void = () => undefined;
  const games = vi.fn(async () => all);
  const service = {
    games,
    game: async (_g: string, id: number) => all.find((g) => g.id === id) ?? null,
    myGames: async () => ({
      games: all
        .filter((g) => joined.has(g.id))
        .map((g) => ({
          ...g,
          channelId: g.channelId!,
          source: 'self' as const,
          since: new Date(),
        })),
      left: [],
      autoAdd: true,
    }),
    join: async (_who: Person, id: number) => {
      joined.add(id);
      const { name, channelId } = all.find((g) => g.id === id)!;
      return { result: 'joined' as const, game: { id, name, channelId: channelId! } };
    },
    leave: async (_who: Person, id: number) => {
      joined.delete(id);
      return { result: 'left' as const, game: all.find((g) => g.id === id)! };
    },
    setAutoAdd: vi.fn(async (_who: Person, _on: boolean) => undefined),
    onChanged: (listener: typeof changed) => {
      changed = listener;
      return () => undefined;
    },
  };
  const { features } = memberFeatures({
    service,
    permissions: { allows: async (i) => i.memberPermissions?.has(1n) ?? false },
    directoryChannelId: async () => '500000000000000001',
    privacyUrl: 'https://example.com/privacy',
  });
  const t = testRouter(features);
  const run = async (kind: Kind, id: string, typed?: string, channelId?: string) => {
    const fake = fakeInteraction(kind, id);
    Object.assign(fake.interaction, { channelId, options: { getString: () => typed ?? null } });
    await t.router.handle(fake.interaction);
    return fake;
  };
  const suggest = async (command: string, typed: string) => {
    let names: string[] = [];
    await t.router.handle({
      isAutocomplete: () => true,
      commandName: command,
      guildId: GUILD,
      user: { id: '200000000000000001' },
      options: { getFocused: () => typed },
      respond: async (list: { name: string; value: string }[]) =>
        void (names = list.map((l) => l.name)),
    } as unknown as AutocompleteInteraction);
    return names;
  };
  return { run, suggest, joined, games, service, change: () => changed(GUILD) };
}

describe('/dont-track-me', () => {
  it('opts the person out and offers the way back', async () => {
    const t = setup();
    const said = (await t.run('command', 'dont-track-me')).said();
    expect(t.service.setAutoAdd).toHaveBeenCalledWith(
      { guildId: GUILD, userId: '200000000000000001' },
      false,
    );
    expect(said).toContain('is not tracked any more');
    expect(said).toContain(ids.my.auto(true));
  });
});

describe('/games, /join and /leave', () => {
  it('suggests games to join, most played first, without those the person is in', async () => {
    const t = setup();
    expect(await t.suggest('join', '')).toEqual(['Counter-Strike 2', '2048']);
    expect(await t.suggest('join', 'conter')).toEqual(['Counter-Strike 2']);
    expect(await t.suggest('join', 'cs2')).toEqual(['Counter-Strike 2']);
    expect(await t.suggest('leave', '')).toEqual(['Factorio']);
    // Typing costs no more reads, until something changes.
    expect(t.games).toHaveBeenCalledTimes(1);
    t.change();
    await t.suggest('join', '');
    expect(t.games).toHaveBeenCalledTimes(2);
  });

  it('joins what was picked or typed, and asks when that is unclear', async () => {
    const t = setup();
    expect((await t.run('command', 'join', 'id:2')).said()).toContain('You are in');
    expect((await t.run('command', 'join', '2048')).said()).toContain('You are in');
    expect([...t.joined]).toEqual([1, 2, 3]);
    const none = (await t.run('command', 'join', 'zzzz')).said();
    expect(none).toContain('**zzzz** has no channel here yet. Run /addgame to ask the admins');
    expect((await t.run('command', 'join', 'id:99')).said()).toContain('not here any more');
  });

  it('asks before leaving, from a channel, by name and from the posted button', async () => {
    const t = setup();
    const here = '400000000000000001';
    for (const asked of [
      await t.run('command', 'leave', undefined, here),
      await t.run('command', 'leave', 'factorio'),
      await t.run('button', ids.leave.ask(1)),
    ]) {
      expect(asked.said()).toContain(ids.leave.yes(1));
      expect(asked.said()).toContain('<#500000000000000001>');
    }
    expect(t.joined.has(1)).toBe(true);
    expect((await t.run('button', ids.leave.no())).how()).toEqual(['deferUpdate', 'deleteReply']);
    expect((await t.run('button', ids.leave.yes(1))).said()).toContain('You left');
    expect(t.joined.has(1)).toBe(false);
    expect((await t.run('button', ids.leave.ask(1))).said()).toContain('You are not in');
    expect((await t.run('command', 'leave', undefined, '9')).said()).toContain('Pick a game');
  });

  it('understands a name only when it means one game', () => {
    const list = [game(1, 'Hollow Knight'), game(2, 'Hollow Knight: Silksong')];
    expect(gameNamed('hollow knight', list)?.id).toBe(1);
    expect(gameNamed('silksnog', list)?.id).toBe(2);
    expect(gameNamed('hollow', list)).toBeUndefined();
  });
});

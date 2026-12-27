import type { Overwrite } from '@game-channels/core';
import { describe, expect, it } from 'vitest';
import { refuse } from '../../test/fakeDiscord.js';
import { AFTER, crashWorlds, everywhere, goOn, GUILD, LONG, type World } from './testUtils.js';

const MINUTE = 60_000;
const DAY = 86_400_000;
const VIEW = 1024n;
const SEND = 2048n;
const { create } = crashWorlds();

/** Hides a channel from everyone but the bot. */
function hide(world: World, id: string, deny = VIEW): void {
  world.guild.putOverwrite(id, { id: world.discord.botId, type: 1, allow: VIEW, deny: 0n });
  world.guild.putOverwrite(id, { id: GUILD, type: 0, allow: 0n, deny });
}

/** A channel that everyone sees, as a server had it before the bot. */
function own(world: World, name = 'factorio', kind: 'text' | 'other' = 'text'): string {
  const { id } = world.guild.byHand(() => world.guild.createChannel({ kind, name }));
  world.publicChannels.add(id);
  return id;
}

const entries = (world: World, id: string): Overwrite[] =>
  world.guild
    .overwritesOf(id)
    .filter((o) => o.id !== world.discord.botId)
    .sort((a, b) => a.id.localeCompare(b.id));

const posted = async (world: World): Promise<string> =>
  (await world.repos.updates.listOpen(GUILD, 'existing_channel'))[0]!.channelId!;

async function asked(world: World) {
  await world.plays(world.people(4));
  await world.games.settled();
  const [card] = await world.repos.updates.listOpen(GUILD, 'existing_channel');
  return card!;
}

describe('a channel that has the name of a game', () => {
  it('is asked about once, and no second one is made meanwhile', async () => {
    const world = await create();
    const cards = await world.updatesChannel();
    const id = own(world, '🎮-factorio');
    world.guild.writes(id, world.person(20));
    world.guild.writes(id, world.person(21));
    await asked(world);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toContain('already exists');
    expect(cards()[0]).toContain('2 people who wrote there');
    await world.plays(world.people(8));
    await world.advance(DAY);
    await world.daily();
    expect(cards()).toHaveLength(1);
    expect(await world.repos.games.list(GUILD)).toEqual([]);
    expect(world.complaints).toEqual([]);
  });

  it('is not one that only contains the name', async () => {
    const world = await create();
    own(world, 'factorio-screenshots');
    await world.plays(world.people(4));
    await world.games.settled();
    expect(await world.repos.updates.listOpen(GUILD, 'existing_channel')).toEqual([]);
    expect((await world.game()).state).toBe('active');
  });

  it('is used with everyone who wrote there, and keeps its place', async () => {
    const world = await create({ games: ['Factorio', 'Aa'] });
    await world.act((g) => g.addGame({ guildId: GUILD, catalogueId: 2, name: 'Aa' }));
    await world.advance(MINUTE);
    await world.repos.orders.start(GUILD, world.now());
    const id = own(world);
    const [writer, gone, out, bot] = [20, 21, 22, 23].map((n) => world.person(n));
    world.bots.add(bot!);
    for (const who of [writer, gone, out, bot]) world.guild.writes(id, who!, who !== bot);
    world.guild.people.delete(gone!);
    await world.act((g) => g.setAutoAdd({ guildId: GUILD, userId: out! }, false));
    const card = await asked(world);
    const done = await world.act((g) => g.answerExisting(GUILD, card.id, 'use', '1'));
    expect(done.result).toBe('done');
    await world.advance(5 * MINUTE);
    expect(world.viewers('factorio')).toEqual([...world.people(4), writer].sort());
    expect(world.guild.canView(id, out!)).toBe(false);
    expect(await world.act((g) => g.answerExisting(GUILD, card.id, 'new', '1'))).toEqual({
      result: 'already',
    });
    const rows = await world.repos.orders.list(GUILD);
    const parent = world.guild.channel(id).parentId;
    if (parent) expect(rows.flatMap((r) => r.pins.map((p) => p.channelId))).toContain(id);
    expect(world.complaints).toEqual([]);
  });

  it('can stay open, and its game gets no other until it is deleted', async () => {
    const world = await create();
    const id = own(world);
    // Without any channel, the bot would think that the server is unavailable.
    own(world, 'general');
    const card = await asked(world);
    await world.act((g) => g.answerExisting(GUILD, card.id, 'open', '1'));
    await world.plays(world.people(9));
    await world.advance(DAY);
    await world.daily();
    expect(await world.repos.games.list(GUILD)).toEqual([]);
    expect(world.guild.canView(id, world.person(60))).toBe(true);
    const who = { guildId: GUILD, userId: world.person(1) };
    expect(await world.act((g) => g.ask(who, { catalogueId: 1, name: 'Factorio' }))).toEqual({
      result: 'open',
      channelId: id,
    });
    expect((await world.games.myGames(who)).open).toEqual([
      { id: 1, name: 'Factorio', channelId: id },
    ]);
    world.guild.byHand(() => world.guild.deleteChannel(id));
    await world.advance(DAY);
    await world.daily();
    await world.plays(world.people(5));
    await world.games.settled();
    expect((await world.game()).state).toBe('active');
  });

  it('can be left alone while the game gets a new one', async () => {
    const world = await create();
    const id = own(world);
    const card = await asked(world);
    await world.act((g) => g.answerExisting(GUILD, card.id, 'new', '1'));
    await world.advance(MINUTE);
    const game = await world.game();
    expect(game.state).toBe('active');
    expect(game.channelId).not.toBe(id);
    expect(world.guild.canView(id, world.person(60))).toBe(true);
  });

  it('is only offered to stay as it is when it is a forum', async () => {
    const world = await create();
    const cards = await world.updatesChannel();
    own(world, 'factorio', 'other');
    const card = await asked(world);
    expect(cards()[0]).toContain('is not a text channel');
    const done = await world.act((g) => g.answerExisting(GUILD, card.id, 'use', '1'));
    expect(done.result).toBe('refused');
  });

  it('is offered with its role only when that opens nothing else', async () => {
    const world = await create();
    const id = own(world);
    const role = world.guild.createRole('Factory');
    hide(world, id);
    const open = { id: role, type: 0, allow: VIEW, deny: 0n } as const;
    world.guild.putOverwrite(id, open);
    const games = new Map([[1, 'Factorio']]);
    const find = () => world.games.existingChannels(GUILD, games);
    expect((await find())[0]?.role).toEqual({ id: role, name: 'Factory' });
    const other = own(world, 'lounge');
    world.guild.putOverwrite(other, open);
    expect((await find())[0]?.role).toBeNull();
  });
});

describe('switching on with channels that are there', () => {
  it('uses the ticked ones and leaves the others open', async () => {
    const world = await create({
      games: ['Factorio', 'Rust', 'Aa'],
      settings: { enabled: false, switchedOnAt: null },
    });
    const [used, left] = [own(world, 'factorio'), own(world, 'rust')];
    await world.act((g) =>
      g.switchOn({
        guildId: GUILD,
        catalogueIds: [3],
        existing: [
          { gameId: 1, channelId: used, roleId: null, use: true },
          { gameId: 2, channelId: left, roleId: null, use: false },
        ],
      }),
    );
    await world.advance(5 * MINUTE);
    const games = await world.repos.games.list(GUILD);
    expect(games.map((g) => g.name).sort()).toEqual(['Aa', 'Factorio']);
    expect(games.find((g) => g.name === 'Factorio')).toMatchObject({
      channelId: used,
      state: 'active',
      source: 'adopted',
    });
    expect(world.guild.canView(left, world.person(60))).toBe(true);
    expect(await world.repos.games.openChannels(GUILD)).toHaveLength(1);
  });
});

describe('making a channel open again', () => {
  /** With entries of every kind. */
  async function used(isPrivate = false) {
    const world = await create();
    const id = own(world);
    const { guild } = world;
    const role = guild.createRole('Friends');
    const [member, bot] = [world.person(30), world.person(31)];
    world.bots.add(bot);
    if (isPrivate) hide(world, id, VIEW | SEND);
    guild.putOverwrite(id, { id: role, type: 0, allow: VIEW | SEND, deny: 0n });
    guild.putOverwrite(id, { id: member, type: 1, allow: VIEW, deny: 0n });
    guild.putOverwrite(id, { id: bot, type: 1, allow: VIEW, deny: SEND });
    guild.writes(id, world.person(20));
    world.leaks.length = 0;
    const before = entries(world, id);
    const card = await asked(world);
    await world.act((g) => g.answerExisting(GUILD, card.id, 'use', '1'));
    await world.advance(5 * MINUTE);
    expect(entries(world, id)).not.toEqual(before);
    return { world, id, before };
  }

  it.each([false, true])('gives back exactly what was there (private: %s)', async (isPrivate) => {
    const { world, id, before } = await used(isPrivate);
    const game = await world.game();
    expect(await world.act((g) => g.reopen(GUILD, game.id))).toEqual({ channelId: id });
    await world.advance(5 * MINUTE);
    expect(entries(world, id)).toEqual(before);
    // It isn't a game any more, so nothing hides it again.
    await world.advance(DAY);
    await world.daily();
    expect(entries(world, id)).toEqual(before);
    expect(await world.repos.games.openChannels(GUILD)).toHaveLength(1);
    expect(await world.repos.operations.running(GUILD)).toEqual([]);
  });

  it('is not offered for a channel of the bot', async () => {
    const world = await create();
    await world.plays(world.people(4));
    await world.games.settled();
    const game = await world.game();
    expect((await world.games.gameDetail(GUILD, game.id))?.canReopen).toBe(false);
    expect(await world.act((g) => g.reopen(GUILD, game.id))).toBeNull();
  });

  it('says so when Discord refuses', async () => {
    const { world } = await used();
    const cards = await world.updatesChannel();
    const game = await world.game();
    world.discord.fault = (method) =>
      method === 'editChannel' || method === 'putOverwrite'
        ? { when: 'before', error: refuse(50013, 403, 'Missing Permissions') }
        : undefined;
    await world.act((g) => g.reopen(GUILD, game.id));
    await world.advance(30 * MINUTE);
    expect(cards().join()).toContain('did not let the bot change who can see it');
  });
});

describe('who may see it', () => {
  const allowed = async (world: World, catalogueId: number, id: string, extra = {}) => {
    const input = { guildId: GUILD, catalogueId, name: 'Factorio', channelId: id, ...extra };
    const { result } = await world.act((g) => g.addGame(input));
    expect(result).toBe('started');
    await world.advance(5 * MINUTE);
  };

  it('leaves out who wrote there and has been shut out since', async () => {
    const world = await create();
    const id = own(world);
    const role = world.guild.createRole('Crew');
    const [inside, gone, denied] = [world.person(30), world.person(31), world.person(32)];
    for (const who of [inside, gone, denied]) world.guild.writes(id, who);
    hide(world, id);
    world.guild.putOverwrite(id, { id: role, type: 0, allow: VIEW, deny: 0n });
    for (const who of [inside, denied]) world.guild.byHand(() => world.guild.grantRole(who, role));
    world.guild.putOverwrite(id, { id: denied, type: 1, allow: 0n, deny: VIEW });
    await allowed(world, 1, id);
    expect(world.viewers('factorio')).toEqual([inside]);
  });

  it('never makes a channel open that the bot made', async () => {
    const world = await create();
    const id = own(world);
    own(world, 'general');
    await allowed(world, 1, id);
    world.guild.byHand(() => world.guild.deleteChannel(id));
    await world.advance(DAY);
    await world.daily();
    await world.act((g) => g.addGame({ guildId: GUILD, catalogueId: 1, name: 'Factorio' }));
    await world.advance(5 * MINUTE);
    const game = await world.game();
    expect(game).toMatchObject({ state: 'active', hiddenFrom: null });
    expect((await world.games.gameDetail(GUILD, game.id))?.canReopen).toBe(false);
    expect(await world.act((g) => g.reopen(GUILD, game.id))).toBeNull();
  });

  it('leaves everyone their role, also those who wrote there', async () => {
    const world = await create();
    const id = own(world);
    const role = world.guild.createRole('Crew');
    const [writer, quiet, later] = [world.person(30), world.person(31), world.person(32)];
    hide(world, id);
    world.guild.putOverwrite(id, { id: role, type: 0, allow: VIEW, deny: 0n });
    for (const who of [writer, quiet]) world.guild.byHand(() => world.guild.grantRole(who, role));
    world.guild.writes(id, writer);
    await allowed(world, 1, id, { roleId: role });
    await world.join(later, (await world.game()).id);
    await world.advance(MINUTE);
    expect(world.viewers('factorio')).toEqual([writer, quiet, later].sort());
    await world.act(async (g) => g.reopen(GUILD, (await world.game()).id));
    await world.advance(5 * MINUTE);
    expect(world.viewers('factorio')).toEqual([writer, quiet].sort());
  });

  it('leaves someone their own entry, also after /join and /leave', async () => {
    const world = await create();
    const id = own(world);
    const [stays, back] = [world.person(30), world.person(31)];
    hide(world, id);
    for (const who of [stays, back]) {
      world.guild.putOverwrite(id, { id: who, type: 1, allow: VIEW, deny: 0n });
    }
    await allowed(world, 1, id);
    const game = await world.game();
    await world.join(stays, game.id);
    await world.leave(back, game.id);
    await world.join(back, game.id);
    await world.act((g) => g.reopen(GUILD, game.id));
    await world.advance(5 * MINUTE);
    expect(world.viewers('factorio')).toEqual([stays, back].sort());
  });
});

describe('an outdated question', () => {
  it.each(['open', 'use', 'new'] as const)('changes nothing any more (%s)', async (choice) => {
    const world = await create();
    const cards = await world.updatesChannel();
    const id = own(world);
    const card = await asked(world);
    await world.act((g) => g.addGame({ guildId: GUILD, catalogueId: 1, name: 'Factorio' }));
    const answer = await world.act((g) => g.answerExisting(GUILD, card.id, choice, '1'));
    expect(answer).toEqual({ result: 'already' });
    await world.advance(5 * MINUTE);
    const game = await world.game();
    expect(game.state).toBe('active');
    expect(game.channelId).not.toBe(id);
    expect(world.guild.canView(id, world.person(60))).toBe(true);
    expect(await world.repos.updates.listOpen(GUILD, 'existing_channel')).toEqual([]);
    expect(cards().join()).toContain('has a channel now');
    expect(await world.repos.games.leaveOpen(GUILD, 1, id)).toBe(false);
    expect((await world.game()).state).toBe('active');
  });

  it('is asked again when someone deletes the message', async () => {
    const world = await create();
    const cards = await world.updatesChannel();
    own(world);
    const card = await asked(world);
    expect(cards()).toHaveLength(1);
    const updates = world.guild.channel(card.channelId ?? (await posted(world)));
    updates.messages.length = 0;
    await world.daily();
    await world.advance(5 * MINUTE);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toContain('already exists');
    await world.daily();
    expect(cards()).toHaveLength(1);
  });
});

it(
  'survives a stop after every request, while used and while given back',
  async () => {
    const both = async (world: World): Promise<unknown> => {
      const [card] = await world.repos.updates.listOpen(GUILD, 'existing_channel');
      if (card) await world.act((g) => g.answerExisting(GUILD, card.id, 'use', '1'));
      await world.advance(5 * MINUTE);
      const [game] = await world.repos.games.list(GUILD);
      if (game?.state === 'active') await world.act((g) => g.reopen(GUILD, game.id));
      return world.advance(5 * MINUTE);
    };
    let before: Overwrite[] = [];
    await everywhere(
      async () => {
        const world = await create();
        const id = own(world);
        world.guild.putOverwrite(id, { id: world.person(30), type: 1, allow: VIEW, deny: 0n });
        world.guild.writes(id, world.person(20));
        world.leaks.length = 0;
        await asked(world);
        before = entries(world, id);
        return world;
      },
      both,
      async (world, at) => {
        await goOn(world);
        await both(world);
        const { id } = world.channel('factorio');
        // Everyone sees it either way, so their own entries are what matters.
        expect(entries(world, id), at).toEqual(before);
        expect(await world.repos.games.list(GUILD), at).toEqual([]);
        expect(world.texts(), at).toHaveLength(1);
        expect(await world.repos.operations.running(GUILD), at).toEqual([]);
      },
      AFTER,
    );
  },
  LONG,
);

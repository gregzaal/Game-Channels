import { utcDay } from '@game-channels/core';
import { describe, expect, it } from 'vitest';
import { refuse } from '../../test/fakeDiscord.js';
import { crashWorlds, GUILD, everywhere, goOn, type World } from './testUtils.js';

const DAY = 86_400_000;
const NAMES = ['Aa', 'Bb', 'Cc', 'Dd', 'Ee', 'Ff', 'Gg', 'Hh'];
const slugs = NAMES.map((n) => n.toLowerCase());
const { create } = crashWorlds();

/** Channels of all games in one category, in the order of their names. */
async function server(
  options: { started?: boolean; by?: 'active' | 'name' | 'hand' } = {},
): Promise<World> {
  const { started = true, by = 'name' } = options;
  const world = await create({ games: NAMES, settings: { channelOrder: by, quietDays: null } });
  for (const [i] of NAMES.entries()) {
    await world.act((g) => g.addGame({ guildId: GUILD, catalogueId: i + 1, name: NAMES[i]! }));
    await world.games.settled();
  }
  await world.advance(60_000);
  if (started) await world.repos.orders.start(GUILD, world.now());
  await world.daily();
  await world.advance(2 * 60_000);
  world.discord.log.length = 0;
  return world;
}

const home = (world: World): string => world.categories().find((c) => c.name === 'Games')!.id;
const order = (world: World, categoryId = home(world)): string[] =>
  world.guild.orderIn(categoryId).map((c) => c.name);
const pins = async (world: World): Promise<string[]> =>
  (await world.repos.orders.list(GUILD)).flatMap((r) =>
    r.pins.flatMap((p) => (p.other ? [] : world.guild.channel(p.channelId).name)),
  );
const sorts = (world: World) => world.discord.calls('setPositions');
const drag = (world: World, name: string, index: number, how?: 'renumber' | 'share') =>
  world.guild.drag(world.channel(name).id, index, how ? { how } : {});

describe('a server that has not started', () => {
  it('is never sorted, and nothing a person moves is kept', async () => {
    const world = await server({ started: false });
    drag(world, 'hh', 0);
    await world.advance(10 * 60_000);
    await world.daily();
    await world.advance(DAY);
    expect(sorts(world)).toEqual([]);
    expect(order(world)[0]).toBe('hh');
    expect(await pins(world)).toEqual([]);
    expect(world.complaints).toEqual([]);
  });
});

describe('what people move', () => {
  it('stays, and the others are sorted around it', async () => {
    const world = await server();
    expect(order(world)).toEqual(slugs);
    const cards = await world.updatesChannel();
    drag(world, 'gg', 1);
    await world.advance(5_000);
    expect(await pins(world)).toEqual(['gg']);
    await world.advance(3 * 60_000);
    expect(cards()[0]).toContain('A channel was moved by hand');
    await world.advance(DAY);
    await world.daily();
    expect(order(world)).toEqual(['aa', 'gg', 'bb', 'cc', 'dd', 'ee', 'ff', 'hh']);
    expect(cards()).toHaveLength(1);
  });

  it('is noticed when it ends up on the same number as another', async () => {
    const world = await server();
    drag(world, 'gg', 1, 'share');
    await world.advance(5_000);
    expect(await pins(world)).toContain('gg');
  });

  it('is noticed after the bot was away', async () => {
    const world = await server();
    world.games.stop();
    world.guild.onChange = () => undefined;
    drag(world, 'bb', 6);
    await world.restart();
    expect(await pins(world)).toEqual(['bb']);
  });

  it('is sorted again when an admin says so, from the card', async () => {
    const world = await server();
    const cards = await world.updatesChannel();
    drag(world, 'gg', 1);
    await world.advance(5 * 60_000);
    const [card] = await world.repos.updates.listOpen(GUILD, 'moved');
    const view = await world.act((g) => g.answerMoved(GUILD, card!.id, 'sort', '1'));
    expect(JSON.stringify(view)).toContain('The bot sorts');
    expect(order(world)).toEqual(slugs);
    expect(await pins(world)).toEqual([]);
    await world.advance(5 * 60_000);
    expect(cards()).toHaveLength(1);
    expect(await world.act((g) => g.answerMoved(GUILD, card!.id, 'sort', '1'))).toBeNull();
  });

  it('gets one card for an evening of arranging', async () => {
    const world = await server();
    const cards = await world.updatesChannel();
    for (const [name, index] of [
      ['gg', 1],
      ['bb', 5],
      ['ff', 0],
    ] as const) {
      drag(world, name, index);
      await world.advance(60_000);
    }
    await world.advance(5 * 60_000);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toContain('3 channels were moved by hand');
    const now = order(world);
    await world.daily();
    expect(order(world)).toEqual(now);
  });

  it('leaves alone channels that are not games, without a card', async () => {
    const world = await server();
    const cards = await world.updatesChannel();
    const made = world.guild.byHand(() =>
      world.guild.createChannel({ kind: 'text', name: 'rules', parentId: home(world) }),
    );
    world.publicChannels.add(made.id);
    world.guild.drag(made.id, 0);
    await world.advance(10 * 60_000);
    await world.daily();
    expect(order(world)).toEqual(['rules', ...slugs]);
    expect(cards()).toEqual([]);
    expect(await pins(world)).toEqual([]);
  });
});

describe('sorting', () => {
  it('sends one request for each category, and none when nothing changes', async () => {
    const world = await server({ by: 'active' });
    await world.plays([world.person(1), world.person(2), world.person(3)], 8);
    await world.games.settled();
    await world.daily();
    expect(order(world)).toEqual(['hh', ...slugs.slice(0, 7)]);
    expect(sorts(world)).toHaveLength(1);
    await world.advance(DAY);
    await world.daily();
    expect(sorts(world)).toHaveLength(1);
    expect(await pins(world)).toEqual([]);
  });

  it('puts a new channel in its place', async () => {
    const world = await create({ games: ['Bb', 'Cc', 'Aa'], settings: { channelOrder: 'name' } });
    await world.repos.orders.start(GUILD, world.now());
    for (const [i, name] of ['Bb', 'Cc', 'Aa'].entries()) {
      await world.act((g) => g.addGame({ guildId: GUILD, catalogueId: i + 1, name }));
      await world.advance(60_000);
    }
    expect(order(world)).toEqual(['aa', 'bb', 'cc']);
    expect(await pins(world)).toEqual([]);
  });

  it('does not take its own work for a person’s while it arrives', async () => {
    const world = await server({ by: 'active' });
    world.discord.late = true;
    await world.plays([world.person(1), world.person(2), world.person(3)], 8);
    await world.games.settled();
    await world.games.reconcile(GUILD, 'daily');
    await world.games.settled();
    const missing = world.discord.missing;
    expect(missing.length).toBeGreaterThan(3);
    world.discord.arrive(missing.slice(0, 3));
    await world.advance(5_000);
    world.discord.arrive(missing.slice(3));
    await world.advance(5_000);
    expect(await pins(world)).toEqual([]);
    expect((await world.repos.orders.list(GUILD))[0]!.pending).toBeNull();
  });

  it('waits a day when someone is arranging channels', async () => {
    const world = await server({ by: 'active' });
    await world.plays([world.person(1), world.person(2), world.person(3)], 8);
    await world.games.settled();
    drag(world, 'bb', 4);
    await world.advance(5_000);
    await world.games.reconcile(GUILD, 'daily');
    await world.games.settled();
    expect(sorts(world)).toEqual([]);
    await world.advance(DAY);
    await world.daily();
    expect(order(world)[0]).toBe('hh');
  });

  it('stops with the flag, and still notices what people move', async () => {
    const world = await server({ by: 'active' });
    world.flags = { 'sort.disabled': true };
    await world.plays([world.person(1), world.person(2), world.person(3)], 8);
    drag(world, 'bb', 4);
    await world.advance(DAY);
    await world.daily();
    expect(sorts(world)).toEqual([]);
    expect(await pins(world)).toEqual(['bb']);
  });

  it('says so when Discord refuses for three days, and goes on by itself', async () => {
    const world = await server({ by: 'active' });
    const cards = await world.updatesChannel();
    await world.plays([world.person(1), world.person(2), world.person(3)], 8);
    await world.games.settled();
    world.discord.fault = (method) =>
      method === 'setPositions'
        ? { when: 'before', error: refuse(50013, 403, 'Missing Permissions') }
        : undefined;
    for (let day = 0; day < 3; day++) {
      await world.daily();
      await world.advance(DAY);
    }
    expect(cards().join()).toContain('Discord has refused to sort');
    world.discord.fault = () => undefined;
    await world.plays([world.person(1), world.person(2), world.person(3)], 8);
    await world.daily();
    expect(order(world)[0]).toBe('hh');
    expect(await world.repos.updates.listOpen(GUILD, 'problem')).toEqual([]);
  });
});

describe('counting who wrote', () => {
  it('counts people once a day, up to three, and only what they wrote themselves', async () => {
    const world = await server({ by: 'active' });
    const { id } = world.channel('cc');
    const people = world.people(6);
    world.guild.writes(id, people[0]!, false);
    for (const p of people.slice(0, 2)) for (let i = 0; i < 80; i++) world.guild.writes(id, p);
    const other = world.channel('dd').id;
    for (const p of people) world.guild.writes(other, p);
    const day = utcDay(world.now());
    await world.advance(DAY);
    await world.daily();
    const days = await world.repos.messageDays.recent(GUILD, world.now());
    const found = Object.fromEntries([...days].map(([game, d]) => [game, d.map((x) => x.writers)]));
    expect(found).toEqual({ 3: [2], 4: [3] });
    expect((await world.repos.orders.state(GUILD)).messagesCountedThrough! >= day).toBe(true);
    const asked = world.discord.calls('messagesBefore').length;
    await world.daily();
    expect(world.discord.calls('messagesBefore')).toHaveLength(asked);
  });

  it('leaves out people who opted out', async () => {
    const world = await server({ by: 'active' });
    const { id } = world.channel('cc');
    const [a, b] = world.people(2);
    await world.games.setAutoAdd({ guildId: GUILD, userId: a! }, false);
    world.guild.writes(id, a!);
    world.guild.writes(id, b!);
    await world.advance(DAY);
    await world.daily();
    const days = await world.repos.messageDays.recent(GUILD, world.now());
    expect([...days].map(([, d]) => d[0]!.writers)).toEqual([1]);
  });
});

it('ends up sorted, with nothing kept by mistake, wherever it stops', async () => {
  await everywhere(
    async () => {
      const world = await server({ by: 'active' });
      await world.plays([world.person(1), world.person(2), world.person(3)], 8, true);
      return world;
    },
    async (world) => {
      await world.games.reconcile(GUILD, 'daily');
    },
    async (world, at) => {
      await goOn(world);
      expect(order(world), at).toEqual(['hh', ...slugs.slice(0, 7)]);
      expect(await pins(world), at).toEqual([]);
    },
    ['after'],
  );
}, 600_000);

describe('starting on a server that has channels', () => {
  const offered = async () => {
    const world = await server({ started: false, by: 'active' });
    const cards = await world.updatesChannel();
    await world.plays([world.person(1), world.person(2), world.person(3)], 8);
    await world.daily();
    return { world, cards };
  };

  it('is offered once, and nothing moves before it is started', async () => {
    const { world, cards } = await offered();
    await world.advance(DAY);
    await world.daily();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toContain('Channels can be sorted now');
    expect(sorts(world)).toEqual([]);
    const [card] = await world.repos.updates.listOpen(GUILD, 'sorting_offer');
    await world.act((g) => g.declineSorting(GUILD, card!.id, '1'));
    await world.advance(DAY);
    await world.daily();
    expect(cards()).toHaveLength(1);
    expect(sorts(world)).toEqual([]);
  });

  it('sorts as the preview says, around what was picked', async () => {
    const { world, cards } = await offered();
    const id = (name: string) => world.channel(name).id;
    const keep = [id('cc')];
    const offeredIds = slugs.map(id);
    const choice = { keep, offered: offeredIds, sorted: [home(world)] };
    const preview = await world.act((g) => g.previewOrder(GUILD, 'active', choice));
    const planned = preview!.categories[0]!.channels.map((c) => world.guild.channel(c.id).name);
    expect(planned).toEqual(['hh', 'aa', 'cc', 'bb', 'dd', 'ee', 'ff', 'gg']);
    expect(preview!.categories[0]!.channels[0]!.up).toBe(7);
    expect(sorts(world)).toEqual([]);
    await world.act((g) => g.beginSorting(GUILD, 'active', choice, '1'));
    await world.advance(5_000);
    expect(order(world)).toEqual(planned);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toContain('sorted from now on');
    expect(await pins(world)).toEqual(['cc']);
    // The order from before is kept, in case someone wants it back.
    const row = await world.metadata();
    expect(row['orderBeforeSorting']).toEqual({ [home(world)]: offeredIds });
  });

  it('is on from the start in a new server', async () => {
    const world = await create({ settings: { switchedOnAt: null, enabled: false } });
    await world.act((g) => g.switchOn({ guildId: GUILD, catalogueIds: [1, 2] }));
    await world.games.settled();
    expect((await world.repos.orders.state(GUILD)).sortingSince).not.toBeNull();
  });

  it('is asked again when someone goes from By hand to another option', async () => {
    const world = await server();
    expect(await world.act((g) => g.changeOrder(GUILD, 'hand', null))).toBeNull();
    drag(world, 'hh', 0);
    await world.advance(DAY);
    await world.daily();
    expect(sorts(world)).toEqual([]);
    expect(await world.act((g) => g.changeOrder(GUILD, 'name', null))).not.toBeNull();
    expect(sorts(world)).toEqual([]);
  });
});

describe('categories', () => {
  const genre = (world: World, name = 'Strategy') =>
    world.guild.byHand(() => world.guild.createChannel({ kind: 'category', name })).id;
  const put = (world: World, name: string, parentId: string, index = 99) =>
    world.guild.drag(world.channel(name).id, index, { parentId });

  it('of people are sorted as well, and nothing is taken out of them', async () => {
    const world = await server();
    const cards = await world.updatesChannel();
    const strategy = genre(world);
    for (const name of ['ff', 'dd', 'bb']) {
      put(world, name, strategy);
      await world.advance(5_000);
    }
    await world.advance(3 * 60_000);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toContain('3 channels are in another category now');
    expect(await pins(world)).toEqual([]);
    await world.advance(DAY);
    await world.daily();
    expect(order(world, strategy)).toEqual(['bb', 'dd', 'ff']);
    expect(order(world)).toEqual(['aa', 'cc', 'ee', 'gg', 'hh']);

    // Dragging one back is all it takes.
    put(world, 'dd', home(world));
    await world.advance(DAY);
    await world.daily();
    expect(order(world)).toEqual(['aa', 'cc', 'dd', 'ee', 'gg', 'hh']);
    expect((await world.game(4)).placedBy).toBe('bot');
  });

  it('that are deleted give their channels back, whoever had put them there', async () => {
    const world = await server();
    const strategy = genre(world);
    put(world, 'dd', strategy);
    put(world, 'bb', strategy);
    await world.advance(60_000);
    world.guild.byHand(() => world.guild.deleteChannel(strategy));
    await world.advance(60_000);
    expect(order(world)).toEqual(slugs);
    expect(await world.repos.operations.running(GUILD)).toEqual([]);
  });

  it('can be left out of sorting', async () => {
    const world = await server();
    const strategy = genre(world);
    put(world, 'ff', strategy);
    put(world, 'bb', strategy);
    await world.advance(60_000);
    await world.act((g) => g.changeOrder(GUILD, 'name', [home(world)]));
    await world.advance(DAY);
    await world.daily();
    expect(order(world, strategy)).toEqual(['ff', 'bb']);
  });

  it('for new games can be one that is there already, and nothing else moves', async () => {
    const world = await create({ games: NAMES });
    const mine = genre(world, 'Our games');
    expect(await world.act((g) => g.chooseCategory(GUILD, mine, '1'))).toMatchObject({ ok: true });
    await world.act((g) => g.addGame({ guildId: GUILD, catalogueId: 1, name: 'Aa' }));
    await world.advance(60_000);
    expect(order(world, mine)).toEqual(['aa']);
    const other = genre(world, 'More games');
    await world.act((g) => g.chooseCategory(GUILD, other, '1'));
    // The version before this one would move it out of there otherwise.
    const [aa] = await world.repos.games.list(GUILD);
    expect(aa).toMatchObject({ parentId: mine, placedBy: 'person' });
    await world.act((g) => g.addGame({ guildId: GUILD, catalogueId: 2, name: 'Bb' }));
    await world.advance(DAY);
    await world.daily();
    expect(order(world, mine)).toEqual(['aa']);
    expect(order(world, other)).toEqual(['bb']);
    // The bot leaves a category that isn't its own, also when it is empty.
    await world.act((g) => g.archive(GUILD, 1));
    await world.advance(DAY);
    await world.daily();
    expect(world.guild.channels.has(mine)).toBe(true);
  });

  it('for new games are refused when they are full or out of reach', async () => {
    const world = await server();
    world.flags = { 'limits.category_size': 8 };
    const full = genre(world, 'Full');
    for (let i = 0; i < 8; i++) {
      const made = world.guild.byHand(() =>
        world.guild.createChannel({ kind: 'text', name: `chat-${i}`, parentId: full }),
      );
      world.publicChannels.add(made.id);
    }
    const locked = genre(world, 'Locked');
    world.discord.unmanageable.add(locked);
    for (const id of [full, locked, '1']) {
      const done = await world.act((g) => g.chooseCategory(GUILD, id, '1'));
      expect(done.ok).toBe(false);
    }
  });

  it('that fill up are announced once, and again after they had room', async () => {
    const world = await server();
    const cards = await world.updatesChannel();
    world.flags = { 'limits.category_size': 13 };
    await world.daily();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toContain('It has 8 of the 13 channels');
    const [card] = await world.repos.updates.listOpen(GUILD, 'space');
    await world.act((g) => g.fullCategorySeen(GUILD, card!.id, '1'));
    await world.advance(DAY);
    await world.daily();
    expect(cards()).toHaveLength(1);
    world.flags = { 'limits.category_size': 40 };
    await world.daily();
    world.flags = { 'limits.category_size': 13 };
    await world.daily();
    expect(cards()).toHaveLength(2);
  });
});

describe('between the categories of the bot', () => {
  it('moves the busy ones to the first, at most ten a day, and never one that is kept', async () => {
    const world = await create({ games: NAMES, settings: { quietDays: null } });
    world.flags = { 'limits.category_size': 4 };
    for (const [i, name] of NAMES.entries()) {
      await world.act((g) => g.addGame({ guildId: GUILD, catalogueId: i + 1, name }));
      await world.advance(60_000);
    }
    await world.repos.orders.start(GUILD, world.now());
    world.flags = { 'limits.category_size': 5 };
    await world.daily();
    const second = world.categories().find((c) => c.name === 'Games 2')!.id;
    expect(order(world, second)).toHaveLength(4);
    await world.act((g) => g.placeKept(GUILD, 7, true));
    for (const [n, game] of [8, 7, 6].entries()) {
      await world.plays(world.people(5, 1 + 10 * n), game);
    }
    await world.advance(DAY / 2);
    await world.daily();
    await world.advance(60_000);
    expect(order(world).slice(0, 2).sort()).toEqual(['ff', 'hh']);
    expect(order(world, second)).toContain('gg');
    expect(await pins(world)).toEqual(['gg']);
    expect(world.complaints).toEqual([]);
    world.discord.log.length = 0;
    await world.daily();
    expect(world.discord.calls('editChannel')).toEqual([]);
    expect(sorts(world)).toEqual([]);
  });
});

describe('a channel that is archived and comes straight back', () => {
  it.each(['dd', 'gg'])('is sorted like any other (%s)', async (name) => {
    const world = await server();
    const cards = await world.updatesChannel();
    // The bot puts it elsewhere than it was, because this one moves meanwhile.
    drag(world, 'aa', 6);
    drag(world, name, 0);
    await world.advance(5_000);
    expect(await pins(world)).toContain(name);
    const [game] = (await world.repos.games.list(GUILD)).filter(
      (g) => g.name.toLowerCase() === name,
    );
    await world.act((g) => g.archive(GUILD, game!.id));
    await world.advance(500);
    await world.act((g) => g.restore(GUILD, game!.id));
    await world.advance(10 * 60_000);
    expect(await pins(world)).toEqual(['aa']);
    expect(cards().join()).not.toContain(`${world.channel(name).id}`);
  });
});

describe('a long time in a busy server', () => {
  it.each(Array.from({ length: Number(process.env['SEEDS'] ?? 4) }, (_, i) => i + 1))(
    'keeps what people moved, and never takes its own work for theirs (%i)',
    async (seed) => {
      let state = seed * 7919;
      const random = (n: number): number => {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        return Math.floor((state / 2_147_483_648) * n);
      };
      const world = await server({ by: 'active' });
      const second = world.guild.byHand(() =>
        world.guild.createChannel({ kind: 'category', name: 'Strategy' }),
      ).id;
      const dragged = new Set<string>();
      const active = async () => (await world.repos.games.list(GUILD, ['active'])).map((g) => g.id);
      for (let i = 0; i < 40; i++) {
        const games = await active();
        const id = games[random(games.length)]!;
        const { channelId } = await world.game(id);
        const what = random(8);
        if (what === 0 && games.length > 3) await world.act((g) => g.archive(GUILD, id));
        else if (what === 1) {
          const [away] = await world.repos.games.list(GUILD, ['archived']);
          if (away) await world.act((g) => g.restore(GUILD, away.id));
        } else if (what === 2) {
          dragged.add(channelId!);
          world.guild.drag(channelId!, random(games.length));
        } else if (what === 3) {
          const parentId = random(2) ? second : home(world);
          dragged.add(channelId!);
          world.guild.drag(channelId!, random(5), { parentId });
        } else if (what === 4) await world.plays(world.people(1 + random(6), random(50)), id);
        else if (what === 5) world.guild.writes(channelId!, world.person(random(50)));
        else if (what === 6) await world.restart();
        await world.advance([1_000, 60_000, DAY / 2][random(3)]!);
        if (random(3) === 0) await world.daily();
      }
      await world.advance(DAY);
      await world.daily();
      for (const row of await world.repos.orders.list(GUILD)) {
        for (const pin of row.pins) {
          // Of two neighbours that changed places, nobody can tell which was dragged, so both are kept.
          if (!pin.other && !pin.swapped) expect(dragged).toContain(pin.channelId);
        }
      }
      world.discord.log.length = 0;
      await world.daily();
      expect(sorts(world)).toEqual([]);
      expect(await world.repos.operations.running(GUILD)).toEqual([]);
      expect(world.complaints).toEqual([]);
    },
    60_000,
  );
});

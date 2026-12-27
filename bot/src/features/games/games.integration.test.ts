import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RUNTIME_FLAGS, type Database, type GuildSettingsPatch } from '@game-channels/core';
import { INVITE_PERMISSIONS } from '../../discord/permissions.js';
import { outage } from '../../test/fakeDiscord.js';
import { startPostgres, type PgTestEnv } from '../../test/pgContainer.js';
import type { MessageView } from '../../ui/components.js';
import { ids } from '../../ui/ids.js';
import { dailyMinute } from './reconciler.js';
import type { Progress } from './service.js';
import { BOT, GUILD, OUTSIDER, World } from './testUtils.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const VIEW = 1024n;
const UPDATES = 'updates';

const json = (body: unknown): string => JSON.stringify(body);

describe('games', () => {
  let env: PgTestEnv;
  let db: Database;
  let world: World;
  beforeAll(async () => {
    env = await startPostgres();
    db = env.handle.db;
  });
  afterAll(async () => env?.stop());

  /** A server where four people play the first game, which has its channel. */
  async function playing(settings: GuildSettingsPatch = {}): Promise<string[]> {
    world = await World.create(db, { settings });
    const people = world.people(4);
    await world.plays(people);
    await world.games.settled();
    expect(world.complaints).toEqual([]);
    expect(world.viewers('factorio')).toEqual(people);
    return people;
  }

  /** A channel for cards, and what is in it. */
  async function updatesChannel(): Promise<() => string[]> {
    const channel = world.guild.byHand(() =>
      world.guild.createChannel({
        kind: 'text',
        name: UPDATES,
        overwrites: [
          { id: BOT, type: 1, allow: VIEW, deny: 0n },
          { id: GUILD, type: 0, allow: 0n, deny: VIEW },
        ],
      }),
    );
    // A real id has 17 digits or more, as this one does.
    await world.settings.change(GUILD, { updatesChannelId: channel.id });
    return () => channel.messages.map((m) => json(m.body));
  }

  describe('creating', () => {
    it('waits for enough people, then makes a private channel with all of them', async () => {
      world = await World.create(db);
      const players = world.people(4);
      await world.plays(players.slice(0, 3));
      await world.games.settled();
      expect(world.texts()).toEqual([]);
      await world.plays(players.slice(3));
      await world.games.settled();
      expect(world.complaints).toEqual([]);
      expect(world.viewers('factorio')).toEqual(players);
      expect(world.categories().map((c) => c.name)).toEqual(['Games']);
      expect(world.channel('factorio').parentId).toBe(world.categories()[0]!.id);
      expect(world.channel('factorio').messages).toHaveLength(1);
      expect(world.leaks).toEqual([]);
      // The category, the channel with everyone in it, and the introduction.
      expect(world.discord.log.map((c) => c.method)).toEqual([
        'createChannel',
        'createChannel',
        'sendMessage',
      ]);
    });

    it('puts the text of the server at the top of a new channel', async () => {
      world = await World.create(db, { settings: { introText: 'Only {game} here' } });
      await world.plays([1, 2, 3, 4].map((n) => world.person(n)));
      await world.games.settled();
      const [intro] = world.channel('factorio').messages;
      expect(JSON.stringify(intro)).toContain('Only Factorio here');
    });

    it('puts new channels last, and never changes the order of the others', async () => {
      world = await World.create(db);
      const order = () =>
        world
          .texts()
          .sort((a, b) => a.position - b.position)
          .map((c) => c.name);
      const make = async (game: number) => {
        await world.plays(world.people(4), game);
        await world.games.settled();
      };
      await make(1);
      await make(2);
      const names = order();
      // As someone dragged them.
      const [first, second] = names.map((n) => world.channel(n));
      world.guild.byHand(() =>
        world.guild.setPositions([
          { id: first!.id, position: 90 },
          { id: second!.id, position: 80 },
        ]),
      );
      await make(3);
      const added = order().find((n) => !names.includes(n))!;
      expect(order()).toEqual([names[1], names[0], added]);
      expect(first!.position).toBe(90);
      expect(second!.position).toBe(80);
    });

    it('starts with a role when a game has many players', async () => {
      world = await World.create(db);
      const people = world.people(95);
      await world.plays(people);
      await world.games.settled();
      expect(world.complaints).toEqual([]);
      expect(world.viewers('factorio')).toEqual(people);
      expect(world.channel('factorio').overwrites.size).toBe(3);
      expect(await world.repos.games.get(GUILD, 1)).toMatchObject({ accessMode: 'role' });
      expect(world.discord.calls('grantRole')).toHaveLength(95);
    });

    it('lets in more people than one request can carry when no role is free', async () => {
      world = await World.create(db);
      while (world.guild.roles.size < 230) world.guild.createRole();
      const people = world.people(130);
      await world.plays(people);
      await world.games.settled();
      expect(world.complaints).toEqual([]);
      expect(world.viewers('factorio')).toEqual(people);
      expect(world.discord.calls('putOverwrite')).toHaveLength(130 - 98);
      const late = world.people(5, 200);
      await world.plays(late);
      await world.games.settled();
      expect(world.viewers('factorio')).toEqual([...people, ...late].sort());
      expect(world.discord.calls('editChannel')).toEqual([]);
    });

    it('forgets people who left the server before the channel was made', async () => {
      world = await World.create(db);
      const people = world.people(4);
      world.guild.people.delete(people[0]!);
      await world.plays(people);
      await world.games.settled();
      expect(await world.state(people[0]!)).toBeUndefined();
      expect(world.viewers('factorio')).toEqual(people.slice(1));
    });

    it('makes no more than ten channels a day by itself', async () => {
      const names = Array.from({ length: 12 }, (_, i) => `Game ${i + 1}`);
      world = await World.create(db, { games: names });
      for (let i = 1; i <= 12; i++) await world.plays(world.people(4), i);
      await world.advance(HOUR);
      expect(world.texts()).toHaveLength(10);
      await world.advance(DAY);
      await world.plays(world.people(4), 11);
      await world.advance(HOUR);
      expect(world.texts()).toHaveLength(11);
    });

    it('does nothing by itself when the admin wants to be asked, or never', async () => {
      for (const createMode of ['ask', 'manual'] as const) {
        world = await World.create(db, { settings: { createMode } });
        await world.plays(world.people(6));
        await world.games.settled();
        expect(world.texts()).toEqual([]);
      }
    });

    it('stops at 480 channels with one card, and a channel deleted later makes room', async () => {
      world = await World.create(db);
      const cards = await updatesChannel();
      world.guild.byHand(() => {
        for (let i = 0; i < 478; i++) {
          const own = world.guild.createChannel({ kind: 'text', name: `own-${i}` });
          world.publicChannels.add(own.id);
        }
      });
      await world.plays(world.people(4));
      await world.plays(world.people(4), 2);
      await world.advance(10 * SECOND);
      expect(world.categories()).toEqual([]);
      expect(cards().filter((c) => c.includes('479 of the 500'))).toHaveLength(1);
      for (const id of [...world.publicChannels].slice(0, 5)) world.guild.channels.delete(id);
      await world.games.reconcile(GUILD, 'daily');
      await world.advance(HOUR);
      expect(world.viewers('factorio')).toEqual(world.people(4));
      expect(world.viewers('rust')).toEqual(world.people(4));
    });

    it('waits for a missing permission with one card, and goes on when it is back', async () => {
      world = await World.create(db);
      const cards = await updatesChannel();
      world.guild.botPermissions = INVITE_PERMISSIONS & ~(1n << 28n);
      await world.plays(world.people(4));
      await world.advance(HOUR);
      expect(world.texts().map((c) => c.name)).toEqual([UPDATES]);
      expect(cards().filter((c) => c.includes('Manage Roles'))).toHaveLength(1);
      expect(await world.games.status(GUILD)).toMatchObject({
        state: 'on',
        creating: 1,
        missingPermissions: ['Manage Roles'],
        problems: [{ subject: 'permissions' }],
      });
      world.guild.botPermissions = INVITE_PERMISSIONS;
      world.games.permissionsChanged(GUILD);
      await world.advance(MINUTE);
      expect(world.viewers('factorio')).toEqual(world.people(4));
      expect((await world.games.status(GUILD)).problems).toEqual([]);
    });

    it('gives up on a refusal after four tries, says so, and tries again the next day', async () => {
      world = await World.create(db);
      const cards = await updatesChannel();
      const broken = new Error('Discord changed something');
      world.discord.fault = (method) =>
        method === 'createChannel' ? { when: 'before', error: broken } : undefined;
      await world.plays(world.people(4));
      await world.plays(world.people(4), 2);
      await world.advance(HOUR);
      expect(world.discord.calls('createChannel')).toHaveLength(8);
      expect(cards().filter((c) => c.includes('Factorio'))).toHaveLength(1);
      world.discord.fault = () => undefined;
      await world.games.reconcile(GUILD, 'daily');
      await world.advance(HOUR);
      expect(world.viewers('factorio')).toEqual(world.people(4));
      expect(world.viewers('rust')).toEqual(world.people(4));
      expect(world.texts()).toHaveLength(3);
      expect((await world.games.status(GUILD)).problems).toEqual([]);
    });

    it('never gives up during an outage', async () => {
      world = await World.create(db);
      world.discord.fault = () => ({ when: 'before', error: outage() });
      await world.plays(world.people(4));
      await world.advance(5 * HOUR);
      expect(world.texts()).toEqual([]);
      world.discord.fault = () => undefined;
      await world.advance(HOUR);
      expect(world.viewers('factorio')).toEqual(world.people(4));
    });
  });

  describe('switching on', () => {
    const choose = (catalogueIds: number[], onProgress?: (p: Progress) => void) =>
      world.act((g) =>
        g.switchOn({ guildId: GUILD, catalogueIds, ...(onProgress ? { onProgress } : {}) }),
      );

    it('creates what was chosen, reports progress and posts the result once', async () => {
      world = await World.create(db, { settings: { enabled: false, switchedOnAt: null } });
      const cards = await updatesChannel();
      expect((await world.games.status(GUILD)).state).toBe('new');
      await world.plays(world.people(4));
      await world.games.settled();
      const progress: Progress[] = [];
      expect(await choose([1, 2, 3], (p) => progress.push(p))).toEqual({
        done: 0,
        total: 3,
        failed: 0,
      });
      await world.games.settled();
      expect(progress.map((p) => p.done)).toEqual([1, 2, 3]);
      expect(world.viewers('factorio')).toEqual(world.people(4));
      expect(world.viewers('rust')).toEqual([]);
      expect(await world.games.status(GUILD)).toMatchObject({ state: 'on', creating: 0 });
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toContain('3 games have a channel now');

      expect(await choose([1, 2, 3])).toEqual({ done: 0, total: 0, failed: 0 });
      await world.games.settled();
      expect(world.texts()).toHaveLength(4);
      expect(cards()).toHaveLength(1);
      // A new server is sorted from the start, once for all of them.
      expect(world.discord.calls('setPositions')).toHaveLength(1);
      const [first] = world.discord.calls('setPositions')[0]![1] as { id: string }[];
      expect(first!.id).toBe(world.channel('factorio').id);
    });

    it('lets a member act between any two steps', async () => {
      world = await World.create(db, { settings: { enabled: false } });
      await choose([1, 2, 3]);
      const before = world.discord.log.length;
      await world.act(() => Promise.resolve());
      expect(world.discord.log.length - before).toBeLessThanOrEqual(1);
      await world.games.settled();
    });
  });

  describe('joining and leaving', () => {
    it('adds someone seen playing, and one who asks', async () => {
      const people = await playing();
      const [late, asker] = world.people(2, 10);
      await world.plays([late!]);
      await world.games.settled();
      expect(await world.join(asker!)).toMatchObject({
        result: 'joined',
        game: { id: 1, name: 'Factorio', channelId: world.channel('factorio').id },
      });
      expect(await world.join(asker!)).toMatchObject({ result: 'already' });
      expect(world.viewers('factorio')).toEqual([...people, late, asker].sort());
      const mine = await world.games.myGames({ guildId: GUILD, userId: asker! });
      expect(mine).toMatchObject({ games: [{ id: 1, source: 'self' }], left: [], autoAdd: true });
    });

    it('never adds someone again who left, however often they play or the bot starts', async () => {
      const [first, ...others] = await playing();
      expect(await world.leave(first!)).toMatchObject({ result: 'left' });
      expect(await world.leave(first!)).toMatchObject({ result: 'not_in' });
      await world.advance(DAY);
      await world.plays([first!]);
      await world.games.settled();
      await world.restart();
      await world.games.reconcile(GUILD, 'daily');
      await world.advance(HOUR);
      expect(world.viewers('factorio')).toEqual(others);
      expect(await world.state(first!)).toBe('left');
      expect(await world.join(first!)).toMatchObject({ result: 'joined' });
      expect(world.viewers('factorio')).toContain(first);
    });

    it('takes access away even when the cache has not caught up', async () => {
      await playing();
      world.discord.frozen = world.discord.snapshot();
      const late = world.person(9);
      await world.join(late);
      await world.leave(late);
      expect(world.viewers('factorio')).not.toContain(late);
    });

    it("keeps an admin's other permissions for a person", async () => {
      const [first] = await playing();
      const channel = world.channel('factorio');
      const send = 1n << 11n;
      world.guild.byHand(() =>
        world.guild.putOverwrite(channel.id, { id: first!, type: 1, allow: VIEW, deny: send }),
      );
      await world.leave(first!);
      expect(channel.overwrites.get(first!)).toMatchObject({ allow: 0n, deny: send });
      await world.join(first!);
      expect(channel.overwrites.get(first!)).toMatchObject({ allow: VIEW, deny: send });
    });

    it('writes many changes as one edit', async () => {
      const people = await playing();
      const late = world.people(20, 100);
      await world.plays(late);
      await world.games.settled();
      expect(world.viewers('factorio')).toEqual([...people, ...late].sort());
      expect(world.discord.calls('editChannel')).toHaveLength(1);
      // The first is handled at once, and the rest pile up meanwhile.
      expect(world.discord.calls('putOverwrite').length).toBeLessThanOrEqual(1);
    });

    it('finishes a join and a leave after an outage', async () => {
      const [first] = await playing();
      const late = world.person(9);
      world.discord.fault = () => ({ when: 'before', error: outage() });
      expect(await world.join(late)).toMatchObject({ result: 'failed', problem: 'discord' });
      expect(await world.leave(first!)).toMatchObject({ result: 'failed', problem: 'discord' });
      await world.advance(HOUR);
      world.discord.fault = () => undefined;
      await world.advance(HOUR);
      expect(world.viewers('factorio')).toContain(late);
      expect(world.viewers('factorio')).not.toContain(first);
    });

    it('changes several games at once, and skips ones that are gone', async () => {
      const [first] = await playing();
      await world.plays(world.people(4, 50), 2);
      await world.games.settled();
      const who = { guildId: GUILD, userId: first! };
      const result = await world.act((g) => g.choose(who, { join: [2, 77], leave: [1, 78] }));
      expect(result).toMatchObject({ joined: [{ id: 2 }], left: [{ id: 1 }], failed: [] });
    });

    it('works while paused, and nothing else does', async () => {
      await playing();
      await world.act((g) => g.setPaused(GUILD, true));
      expect((await world.games.status(GUILD)).state).toBe('paused');
      const [late, asker] = world.people(2, 10);
      await world.plays([late!]);
      await world.plays(world.people(4), 2);
      await world.advance(HOUR);
      expect(world.viewers('factorio')).not.toContain(late);
      expect(world.texts()).toHaveLength(1);
      expect(await world.join(asker!)).toMatchObject({ result: 'joined' });
      await world.act((g) => g.setPaused(GUILD, false));
      await world.advance(MINUTE);
      expect(world.viewers('factorio')).toContain(late);
    });

    it('stops adding people by itself at 900 entries, with one card', async () => {
      await playing();
      const cards = await updatesChannel();
      const channel = world.channel('factorio');
      for (const id of world.people(895, 1000)) {
        channel.overwrites.set(id, { id, type: 1, allow: VIEW, deny: 0n });
      }
      const late = world.people(3, 10);
      await world.plays(late.slice(0, 1));
      await world.games.settled();
      await world.plays(late.slice(1));
      await world.games.settled();
      expect(cards()).toHaveLength(1);
      expect(await world.join(late[1]!)).toMatchObject({ result: 'joined' });
    });
  });

  describe('someone who leaves the server', () => {
    it('has no access when they come back, and nothing about them is kept', async () => {
      const [first, ...others] = await playing();
      world.guild.people.delete(first!);
      world.games.onMemberLeft(GUILD, first!);
      await world.games.settled();
      expect(await world.repos.memberships.ofPerson(GUILD, first!)).toEqual([]);
      world.guild.people.add(first!);
      expect(world.viewers('factorio')).toEqual(others);
      await world.advance(HOUR);
      expect(world.viewers('factorio')).toEqual(others);
    });

    it('is noticed by the daily pass when the event was missed', async () => {
      const [first] = await playing();
      world.guild.people.delete(first!);
      await world.games.reconcile(GUILD, 'daily');
      expect(world.channel('factorio').overwrites.has(first!)).toBe(false);
      expect(await world.repos.memberships.ofPerson(GUILD, first!)).toEqual([]);
    });

    it('is not believed when far too many seem to have left', async () => {
      world = await World.create(db);
      const people = world.people(30);
      await world.plays(people);
      await world.games.settled();
      for (const id of people.slice(0, 20)) world.guild.people.delete(id);
      await world.games.reconcile(GUILD, 'daily');
      expect(await world.repos.memberships.ofGame(1)).toHaveLength(30);
    });
  });

  describe('the welcome message', () => {
    const sent = (): MessageView[] =>
      world
        .channel('factorio')
        .messages.slice(0, -1)
        .map((m) => m.body as MessageView);

    it('is not sent unless switched on', async () => {
      await playing();
      await world.plays(world.people(3, 10));
      await world.advance(HOUR);
      expect(sent()).toEqual([]);
    });

    it('greets everyone who arrives within two minutes at once, with or without a ping', async () => {
      for (const ping of [false, true]) {
        const text = 'Hi {user} @everyone <@&5> <@300000000000000009>';
        const people = await playing({ welcome: { enabled: true, ping, text } });
        await world.advance(MINUTE);
        await world.plays([world.person(10)]);
        await world.advance(5 * MINUTE);
        expect(sent()).toHaveLength(1);
        const [message] = sent();
        // Nobody but the people being welcomed can be notified, whatever the text says.
        const { parse, users } = message!.allowedMentions;
        expect(parse).toEqual([]);
        expect([...(users ?? [])].sort()).toEqual([...people, world.person(10)]);
        expect((message!.flags & 4096) === 0).toBe(ping);
        await world.join(world.person(11));
        await world.advance(5 * MINUTE);
        expect(sent()).toHaveLength(1);
      }
    });

    it('is cancelled by turning it off, and skips people who left meanwhile', async () => {
      const [first, ...others] = await playing({ welcome: { enabled: true } });
      await world.leave(first!);
      await world.advance(5 * MINUTE);
      expect(sent()[0]!.allowedMentions.users).toEqual(others);
      await world.plays([world.person(10)]);
      await world.games.settled();
      await world.settings.change(GUILD, { welcome: { enabled: false } });
      await world.advance(5 * MINUTE);
      expect(sent()).toHaveLength(1);
    });

    it('can be for certain roles only', async () => {
      const role = '300000000000000001';
      world = await World.create(db, { settings: { welcome: { enabled: true, roleIds: [role] } } });
      const people = world.people(4);
      world.roles.set(people[2]!, [role]);
      await world.plays(people);
      await world.advance(5 * MINUTE);
      expect(sent()[0]!.allowedMentions.users).toEqual([people[2]]);
    });

    it('is not repeated when a channel is repaired', async () => {
      await playing({ welcome: { enabled: true } });
      await world.advance(5 * MINUTE);
      world.guild.byHand(() =>
        world.guild.editChannel(world.channel('factorio').id, { overwrites: [] }),
      );
      await world.advance(HOUR);
      expect(sent()).toHaveLength(1);
    });
  });

  describe('tracked roles', () => {
    const role = '300000000000000001';

    it('adds only people who have one, and lets anyone join by themselves', async () => {
      world = await World.create(db, { settings: { trackRoleIds: [role] } });
      world.guild.roles.set(role, new Set());
      const people = world.people(5);
      for (const id of people.slice(0, 4)) world.roles.set(id, [role]);
      // Detection would not even record the fifth. If it had, they would still stay out.
      await world.plays(people);
      await world.games.settled();
      expect(world.viewers('factorio')).toEqual(people.slice(0, 4));
      expect(await world.state(people[4]!)).toBeUndefined();
      expect(await world.join(people[4]!)).toMatchObject({ result: 'joined' });
    });

    it('adds nobody once every tracked role is deleted', async () => {
      await playing();
      await world.settings.change(GUILD, { trackRoleIds: [role] });
      await world.plays([world.person(9)]);
      await world.games.settled();
      expect(world.viewers('factorio')).not.toContain(world.person(9));
    });
  });

  describe('what people do by hand', () => {
    const channelId = () => world.channel('factorio').id;

    it('treats one person taken off a channel as leaving', async () => {
      const [first, ...others] = await playing();
      world.guild.byHand(() => world.guild.deleteOverwrite(channelId(), first!));
      await world.advance(MINUTE);
      expect(await world.state(first!)).toBe('left');
      await world.advance(DAY);
      await world.plays([first!]);
      await world.advance(MINUTE);
      expect(world.viewers('factorio')).toEqual(others);
    });

    it('records a person who was put on a channel, and ignores a bot', async () => {
      await playing();
      const added = world.person(9);
      const helper = world.person(10);
      world.bots.add(helper);
      for (const id of [added, helper]) {
        world.guild.byHand(() =>
          world.guild.putOverwrite(channelId(), { id, type: 1, allow: VIEW, deny: 0n }),
        );
      }
      await world.advance(MINUTE);
      expect(await world.state(added)).toBe('joined');
      expect(await world.state(helper)).toBeUndefined();
      expect(world.viewers('factorio')).toContain(helper);
      const { lookups } = world;
      await world.restart();
      expect(world.lookups - lookups).toBeLessThanOrEqual(1);
    });

    it('repairs a channel whose permissions were synced with the category', async () => {
      const people = await playing();
      const cards = await updatesChannel();
      const intro = world.channel('factorio').messages.length;
      world.guild.byHand(() => world.guild.editChannel(channelId(), { overwrites: [] }));
      expect(world.guild.canView(channelId(), OUTSIDER)).toBe(true);
      await world.advance(5 * SECOND);
      expect(world.guild.canView(channelId(), OUTSIDER)).toBe(false);
      expect(world.viewers('factorio')).toEqual(people);
      expect(world.guild.canView(channelId(), BOT)).toBe(true);
      expect(cards()).toHaveLength(1);
      expect(world.channel('factorio').messages).toHaveLength(intro);
      await world.advance(HOUR);
      expect(cards()).toHaveLength(1);
    });

    it('repairs a channel with more people than one request holds', async () => {
      world = await World.create(db);
      const people = world.people(130);
      await world.plays(people);
      await world.games.settled();
      world.guild.byHand(() => world.guild.editChannel(channelId(), { overwrites: [] }));
      await world.restart();
      await world.advance(HOUR);
      expect(world.viewers('factorio')).toEqual(people);
    });

    it('asks about a deleted channel once, and makes it again only when told to', async () => {
      const people = await playing();
      const cards = await updatesChannel();
      world.guild.channels.delete(channelId());
      await world.restart();
      await world.games.reconcile(GUILD, 'daily');
      await world.advance(HOUR);
      expect(world.texts().map((c) => c.name)).toEqual([UPDATES]);
      expect(cards()).toHaveLength(1);
      const [problem] = (await world.games.status(GUILD)).problems;
      expect(cards()[0]).toContain(ids.problem.recreate(problem!.updateId));
      await world.plays([world.person(9)]);
      await world.games.settled();
      expect(world.texts()).toHaveLength(1);

      const input = { guildId: GUILD, updateId: problem!.updateId, byUserId: OUTSIDER };
      const press = () => world.act((g) => g.resolveRemoved({ ...input, choice: 'recreate' }));
      expect(await press()).toEqual({ result: 'started', name: 'Factorio' });
      expect(await press()).toEqual({ result: 'already_resolved' });
      await world.games.settled();
      // Everyone who was in it, and the one who played it meanwhile.
      expect(world.viewers('factorio')).toEqual([...people, world.person(9)].sort());
      expect((await world.games.status(GUILD)).problems).toEqual([]);
    });

    it('stops tracking a game for good', async () => {
      await playing();
      world.guild.channels.delete(channelId());
      await world.restart();
      const [problem] = (await world.games.status(GUILD)).problems;
      const input = { guildId: GUILD, updateId: problem!.updateId, byUserId: OUTSIDER };
      expect(await world.act((g) => g.resolveRemoved({ ...input, choice: 'stop' }))).toEqual({
        result: 'stopped',
        name: 'Factorio',
      });
      await world.plays(world.people(8));
      await world.advance(HOUR);
      expect(world.texts()).toEqual([]);
      expect(await world.repos.games.list(GUILD)).toEqual([]);
    });

    it('leaves a renamed or moved channel alone from then on', async () => {
      await playing();
      const own = world.guild.byHand(() =>
        world.guild.createChannel({ kind: 'category', name: 'Mine' }),
      );
      world.guild.byHand(() =>
        world.guild.editChannel(channelId(), { name: 'the-factory', parentId: own.id }),
      );
      await world.advance(MINUTE);
      const [game] = await world.repos.games.list(GUILD);
      expect(game).toMatchObject({
        placedBy: 'person',
        channelName: 'the-factory',
        parentId: own.id,
      });
      await world.restart();
      await world.plays(world.people(4), 3);
      await world.advance(HOUR);
      expect(world.channel('the-factory').parentId).toBe(own.id);
      expect(world.channel('celeste').parentId).not.toBe(own.id);
    });

    it('puts channels in a new category when theirs was deleted', async () => {
      await playing();
      await world.plays(world.people(4), 2);
      await world.advance(MINUTE);
      const [old] = world.categories();
      world.guild.byHand(() => world.guild.deleteChannel(old!.id));
      world.games.onChannelEvent(GUILD, old!.id);
      for (const c of world.texts()) world.games.onChannelEvent(GUILD, c.id);
      await world.advance(HOUR);
      expect(world.categories().map((c) => c.name)).toEqual(['Games']);
      const [now] = world.categories();
      expect(world.texts().map((c) => c.parentId)).toEqual([now!.id, now!.id]);
      const games = await world.repos.games.list(GUILD);
      expect(games.map((g) => g.placedBy)).toEqual(['bot', 'bot']);
    });

    it('accepts a new name for a category', async () => {
      await playing();
      const [category] = world.categories();
      world.guild.byHand(() => world.guild.editChannel(category!.id, { name: 'Play' }));
      await world.plays(world.people(4), 2);
      await world.advance(HOUR);
      expect(world.categories().map((c) => c.name)).toEqual(['Play']);
      expect(world.channel('rust').parentId).toBe(category!.id);
      const [row] = await world.repos.resources.list(GUILD, 'games_category');
      expect(row!.managed).toBe(false);
    });
  });

  describe('what proves nothing', () => {
    it('does nothing for a server Discord has not sent', async () => {
      const people = await playing();
      world.discord.available = false;
      const requests = world.discord.log.length;
      await world.restart();
      await world.games.reconcile(GUILD, 'daily');
      expect(world.discord.log).toHaveLength(requests);
      world.discord.available = true;
      expect(world.viewers('factorio')).toEqual(people);
    });

    it('does not take a channel missing from the cache for deleted', async () => {
      const people = await playing();
      world.discord.frozen = [];
      await world.restart();
      world.discord.frozen = undefined;
      await world.advance(HOUR);
      expect(world.viewers('factorio')).toEqual(people);
      expect((await world.repos.games.list(GUILD))[0]!.state).toBe('active');
      expect(world.categories()).toHaveLength(1);
      expect((await world.games.status(GUILD)).problems).toEqual([]);
    });

    it('changes nothing on a channel it can not see, and says so once', async () => {
      const people = await playing();
      const cards = await updatesChannel();
      const { id } = world.channel('factorio');
      world.discord.hidden.add(id);
      await world.restart();
      await world.games.reconcile(GUILD, 'daily');
      await world.advance(HOUR);
      expect(cards()).toHaveLength(1);
      expect((await world.repos.games.list(GUILD))[0]!.state).toBe('active');
      world.discord.hidden.delete(id);
      world.games.onChannelEvent(GUILD, id);
      await world.advance(MINUTE);
      expect(world.viewers('factorio')).toEqual(people);
    });
  });

  describe('a channel that disappears because the bot is shut out of it', () => {
    it('does not count as deleted, however often it is looked at', async () => {
      const people = await playing();
      const cards = await updatesChannel();
      const { id, overwrites } = world.channel('factorio');
      const own = overwrites.get(BOT)!;
      world.guild.byHand(() => world.guild.deleteOverwrite(id, BOT));
      expect(world.discord.snapshot().some((c) => c.id === id)).toBe(false);
      expect(await world.discord.getChannel(GUILD, id)).toEqual({
        ok: false,
        failure: { kind: 'forbidden' },
      });
      await world.advance(MINUTE);
      await world.restart();
      await world.daily();
      // Someone new plays, and someone goes.
      const late = world.person(50);
      await world.plays([late]);
      await world.leave(people[0]!);
      await world.advance(HOUR);
      await world.daily();
      expect(world.texts().map((c) => c.name)).toEqual(['factorio', 'updates']);
      expect(await world.game()).toMatchObject({ state: 'active', channelId: id });
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toContain('cannot see the channel');

      world.guild.byHand(() => world.guild.putOverwrite(id, own));
      await world.advance(HOUR);
      expect(world.viewers('factorio')).toEqual([...people.slice(1), late].sort());
      expect((await world.games.status(GUILD)).problems).toEqual([]);
    });
  });

  describe('the daily pass', () => {
    it('adds a player whose sighting was lost', async () => {
      const people = await playing();
      const late = world.person(9);
      await world.plays([late], 1, true);
      await world.restart();
      expect(world.viewers('factorio')).toEqual([...people, late].sort());
    });

    it('stops with the global pause, and with its own switch', async () => {
      const [first] = await playing();
      world.guild.people.delete(first!);
      world.flags = { [RUNTIME_FLAGS.SWEEP_DISABLED]: true };
      await world.advance(MINUTE);
      await world.games.reconcile(GUILD, 'daily');
      world.flags = { [RUNTIME_FLAGS.GLOBAL_PAUSE]: true };
      await world.advance(MINUTE);
      await world.games.reconcile(GUILD, 'daily');
      expect(world.channel('factorio').overwrites.has(first!)).toBe(true);
    });

    it('finds nothing to change in a healthy server', async () => {
      await playing();
      await world.plays(world.people(4), 2);
      await world.advance(MINUTE);
      const before = world.discord.log.length;
      await world.restart();
      expect(world.discord.log.slice(before)).toEqual([]);
      const daily: string[] = [];
      world.games.onDaily((id) => daily.push(id));
      await world.games.reconcile(GUILD, 'daily');
      expect(daily).toEqual([GUILD]);
      expect(world.games.stats).toEqual({ serversWithWork: 0, retrying: 0 });
      expect(world.discord.log.slice(before).map((c) => c.method)).toEqual(['listChannels']);
    });

    it('has a time of its own for every server', () => {
      const minutes = Array.from({ length: 200 }, (_, i) =>
        dailyMinute(String((BigInt(i * 7919) << 22n) + 5n)),
      );
      expect(new Set(minutes).size).toBeGreaterThan(150);
      expect(Math.max(...minutes)).toBeLessThan(1440);
      expect(dailyMinute(GUILD)).toBe(dailyMinute(GUILD));
    });
  });

  describe('the directory channel', () => {
    const deleted = async (): Promise<number> => {
      await playing();
      await world.repos.resources.put({
        guildId: GUILD,
        kind: 'directory_channel',
        ordinal: 0,
        discordId: '400000000000000001',
        name: null,
        rangeStart: null,
      });
      const cards = await updatesChannel();
      for (let i = 0; i < 2; i++) await world.act((g) => g.directoryMissing(GUILD));
      expect(cards()).toHaveLength(1);
      const [problem] = (await world.games.status(GUILD)).problems;
      expect(problem).toMatchObject({ subject: 'directory', choices: 'removed' });
      expect(problem!.text).toContain('#pick-your-games');
      return problem!.updateId;
    };
    const rows = () => world.repos.resources.list(GUILD, 'directory_channel');

    it('is made again when asked', async () => {
      const updateId = await deleted();
      const changed: string[] = [];
      world.games.onChanged((id) => changed.push(id));
      const input = { guildId: GUILD, updateId, byUserId: OUTSIDER };
      const press = () => world.act((g) => g.resolveRemoved({ ...input, choice: 'recreate' }));
      expect(await press()).toEqual({ result: 'started', name: '#pick-your-games' });
      expect(await press()).toEqual({ result: 'already_resolved' });
      expect(await rows()).toEqual([]);
      expect(changed).toEqual([GUILD]);
    });

    it('stays away when asked', async () => {
      const updateId = await deleted();
      const input = { guildId: GUILD, updateId, byUserId: OUTSIDER };
      expect(await world.act((g) => g.resolveRemoved({ ...input, choice: 'stop' }))).toEqual({
        result: 'stopped',
        name: '#pick-your-games',
      });
      expect((await rows())[0]!.managed).toBe(false);
      await world.act((g) => g.directoryMissing(GUILD));
      expect((await world.games.status(GUILD)).problems).toEqual([]);
    });
  });

  describe('/addgame', () => {
    const add = (input: { catalogueId: number; name: string; channelId?: string }) =>
      new Promise((resolve, reject) => {
        world
          .act((g) => g.addGame({ guildId: GUILD, ...input, onDone: resolve }))
          .then((r) => {
            if (r.result !== 'started') resolve(r);
          }, reject);
      });

    it('makes a channel whatever the mode, once', async () => {
      world = await World.create(db, { settings: { createMode: 'manual' } });
      await world.plays(world.people(1), 1, true);
      const done = await add({ catalogueId: 1, name: 'Factorio' });
      expect(done).toMatchObject({ ok: true, game: { name: 'Factorio' }, members: 1 });
      expect(await add({ catalogueId: 1, name: 'Factorio' })).toMatchObject({ result: 'exists' });
      expect(world.texts()).toHaveLength(1);
    });

    it('takes over an existing channel, makes it private and keeps who is on it', async () => {
      world = await World.create(db);
      const [friend, player] = world.people(2);
      const own = world.guild.byHand(() =>
        world.guild.createChannel({
          kind: 'text',
          name: 'old-factorio',
          overwrites: [{ id: friend!, type: 1, allow: VIEW, deny: 0n }],
        }),
      );
      world.publicChannels.add(own.id);
      await world.plays([player!], 1, true);
      const input = { catalogueId: 1, name: 'Factorio', channelId: own.id };
      expect(await add(input)).toMatchObject({ ok: true, members: 2 });
      expect(world.viewers('old-factorio')).toEqual([friend, player]);
      expect(world.categories()).toEqual([]);
      expect(await add({ ...input, catalogueId: 2, name: 'Rust' })).toEqual({
        result: 'channel_unusable',
      });
    });
  });

  it('shows nothing of one server to another', async () => {
    await playing();
    expect(await world.games.games('100000000000000009')).toEqual([]);
    expect(await world.games.game('100000000000000009', 1)).toBeNull();
  });
});

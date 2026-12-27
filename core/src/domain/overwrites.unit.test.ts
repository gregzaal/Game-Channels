import { describe, expect, it } from 'vitest';
import {
  BOT_ACCESS,
  droppedMembers,
  inspectOverwrites,
  PERMISSIONS,
  planOpening,
  planOverwrites,
  seesChannel,
  READ_ONLY,
  settableBits,
  type Overwrite,
  type OverwriteChange,
  type OverwriteWrite,
} from './overwrites.js';

const GUILD = 'guild';
const BOT = 'bot';
const ROLE = 'role';
const VIEW = PERMISSIONS.viewChannel;
const MENTION_EVERYONE = 1n << 17n;
const HELD = BOT_ACCESS | READ_ONLY | PERMISSIONS.manageRoles | (1n << 4n);

const member = (id: string, allow = VIEW, deny = 0n): Overwrite => ({ id, type: 1, allow, deny });
const role = (id: string, allow = VIEW, deny = 0n): Overwrite => ({ id, type: 0, allow, deny });
const BASE = [member(BOT, BOT_ACCESS), role(GUILD, 0n, VIEW)];
const ids = (count: number, prefix = 'u'): string[] =>
  Array.from({ length: count }, (_, i) => `${prefix}${i}`);
const members = (count: number, prefix = 'u') => ids(count, prefix).map((id) => member(id));

const plan = (current: Overwrite[], change: OverwriteChange, botPermissions = HELD) => {
  const result = planOverwrites({ guildId: GUILD, botId: BOT, botPermissions, current, change });
  if (!result.ok) throw new Error(result.reason);
  return result;
};
const apply = (current: readonly Overwrite[], write: OverwriteWrite): Overwrite[] => {
  if (write.kind === 'replace_all') return write.overwrites;
  const id = write.kind === 'put' ? write.overwrite.id : write.id;
  const rest = current.filter((o) => o.id !== id);
  return write.kind === 'put' ? [...rest, write.overwrite] : rest;
};
const byId = (list: readonly Overwrite[]) =>
  Object.fromEntries(list.map((o) => [o.id, [o.allow, o.deny]]));
const viewers = (list: readonly Overwrite[]) =>
  new Set(list.filter((o) => (o.allow & VIEW) !== 0n).map((o) => o.id));

describe('permission bits', () => {
  it('match Discord', () => {
    expect(PERMISSIONS).toEqual({
      administrator: 0x8n,
      addReactions: 0x40n,
      viewChannel: 0x400n,
      sendMessages: 0x800n,
      readMessageHistory: 0x10000n,
      manageRoles: 0x10000000n,
      manageThreads: 0x400000000n,
      createPublicThreads: 0x800000000n,
      createPrivateThreads: 0x1000000000n,
      sendMessagesInThreads: 0x4000000000n,
    });
  });

  it('never include Manage Roles for a bot that is not an administrator', () => {
    expect(settableBits(HELD) & PERMISSIONS.manageRoles).toBe(0n);
    expect(settableBits(PERMISSIONS.administrator) & PERMISSIONS.manageRoles).not.toBe(0n);
  });
});

describe('planOverwrites', () => {
  it.each([0, 1, 98])('can create a private channel for %i people in one request', (count) => {
    const { desired, writes } = plan([], { show: ids(count) });
    expect(writes).toEqual([{ kind: 'replace_all', overwrites: desired }]);
    expect(desired).toHaveLength(count + 2);
  });

  it("takes View from other roles, and nothing else, and never from the game's own", () => {
    const current = [...BASE, role('mods', VIEW | 16n), role('all'), role(ROLE)];
    const change = { showRole: ROLE, hideRoles: ['mods', 'all', ROLE, GUILD] };
    const { desired } = plan(current, change);
    expect(byId(desired)).toEqual({ ...byId([...BASE, role(ROLE)]), mods: [16n, 0n] });
    expect(plan(desired, change).writes).toEqual([]);
  });

  it('starts a channel private, with its players, in one request', () => {
    const { desired, writes } = plan([], { show: ids(20) });
    expect(writes).toEqual([{ kind: 'replace_all', overwrites: desired }]);
    expect(desired).toHaveLength(22);
    expect(byId(desired)).toMatchObject({
      [BOT]: [BOT_ACCESS, 0n],
      [GUILD]: [0n, VIEW],
      u0: [VIEW, 0n],
    });
  });

  it('writes one or two changes one by one, and more as one edit', () => {
    expect(plan(BASE, { show: ['a'] }).writes).toEqual([{ kind: 'put', overwrite: member('a') }]);
    expect(plan([...BASE, member('a')], { show: ['b'], hide: ['a'] }).writes).toEqual([
      { kind: 'put', overwrite: member('b') },
      { kind: 'delete', id: 'a' },
    ]);
    expect(plan(BASE, { show: ['a', 'b', 'c'] }).writes).toMatchObject([{ kind: 'replace_all' }]);
  });

  it('plans nothing when nothing changes, and nothing the second time', () => {
    expect(plan([...BASE, member('a')], { show: ['a'], hide: ['z'] }).writes).toEqual([]);
    const change = { show: ids(5), hide: ['x'], showRole: ROLE, lock: true };
    expect(plan(plan([member('x')], change).desired, change).writes).toEqual([]);
  });

  it("keeps other people's entries and every bit but View", () => {
    const current = [
      ...BASE,
      role('mods', VIEW | MENTION_EVERYONE),
      role('muted', 0n, PERMISSIONS.sendMessages),
      member('a', VIEW, PERMISSIONS.sendMessages),
      member('b', 0n, PERMISSIONS.sendMessages),
    ];
    const { desired } = plan(current, { hide: ['a'], show: ['b', 'c'] });
    expect(byId(desired)).toEqual({
      [BOT]: [BOT_ACCESS, 0n],
      [GUILD]: [0n, VIEW],
      mods: [VIEW | MENTION_EVERYONE, 0n],
      muted: [0n, PERMISSIONS.sendMessages],
      a: [0n, PERMISSIONS.sendMessages],
      b: [VIEW, PERMISSIONS.sendMessages],
      c: [VIEW, 0n],
    });
  });

  it('never sends back an entry it is not allowed to write, and so never drops its bits', () => {
    const current = [...BASE, role('mods', VIEW | PERMISSIONS.manageRoles)];
    const { writes, desired } = plan(current, { show: ids(5) });
    expect(writes).toHaveLength(5);
    expect(writes.every((w) => w.kind === 'put')).toBe(true);
    expect(byId(desired).mods).toEqual([VIEW | PERMISSIONS.manageRoles, 0n]);
  });

  it('writes only bits the bot holds', () => {
    const { desired } = plan([], { show: ['a'], lock: true }, VIEW | PERMISSIONS.sendMessages);
    expect(byId(desired)).toEqual({
      [BOT]: [VIEW | PERMISSIONS.sendMessages, 0n],
      [GUILD]: [0n, VIEW | PERMISSIONS.sendMessages],
      a: [VIEW, 0n],
    });
    expect(
      planOverwrites({ guildId: GUILD, botId: BOT, botPermissions: 0n, current: [], change: {} }),
    ).toEqual({ ok: false, reason: 'bot_lacks_view' });
  });

  it('never hides the channel from the bot', () => {
    expect(byId(plan(BASE, { hide: [BOT] }).desired)[BOT]).toEqual([BOT_ACCESS, 0n]);
  });

  describe('past 100 entries', () => {
    it('grows by single writes, never by an edit that would drop the rest', () => {
      const current = [...BASE, ...members(110)];
      const { writes } = plan(current, { show: ids(5, 'new') });
      expect(writes).toHaveLength(5);
      expect(writes.every((w) => w.kind === 'put')).toBe(true);
    });

    it('fills one edit and goes on with single writes', () => {
      const { writes, desired } = plan([], { show: ids(300) });
      expect(writes[0]).toMatchObject({ kind: 'replace_all' });
      expect((writes[0] as { overwrites: Overwrite[] }).overwrites).toHaveLength(100);
      expect(writes).toHaveLength(1 + 202);
      expect(desired).toHaveLength(302);
    });

    it('replaces many entries by a role in one edit when what stays fits', () => {
      const current = [...BASE, role(ROLE), ...members(800)];
      const { writes } = plan(current, { hide: ids(800) });
      expect(writes).toHaveLength(1);
      expect((writes[0] as { overwrites: Overwrite[] }).overwrites).toHaveLength(3);
    });

    it('takes a role away only after the last person has an entry', () => {
      const current = [...BASE, role(ROLE)];
      const { writes } = plan(current, { show: ids(300), dropRole: ROLE });
      expect(writes.at(-1)).toEqual({ kind: 'delete', id: ROLE });
      let state: Overwrite[] = current;
      for (const write of writes.slice(0, -1)) {
        state = apply(state, write);
        expect(viewers(state).has(ROLE)).toBe(true);
      }
      expect(viewers(state).size).toBe(302);
    });

    it('repairs a reset with the bot and the @everyone deny first', () => {
      const current = members(150, 'left');
      const { writes } = plan(current, { show: ids(10) });
      expect(writes.slice(0, 2)).toEqual([
        { kind: 'put', overwrite: member(BOT, BOT_ACCESS) },
        { kind: 'put', overwrite: role(GUILD, 0n, VIEW) },
      ]);
      const fresh = plan([], { show: ids(300) }).writes[0] as { overwrites: Overwrite[] };
      expect(fresh.overwrites.slice(0, 2).map((o) => o.id)).toEqual([BOT, GUILD]);
    });

    it("refuses to pass Discord's own ceiling", () => {
      const result = planOverwrites({
        guildId: GUILD,
        botId: BOT,
        botPermissions: HELD,
        current: [...BASE, ...members(990)],
        change: { show: ids(9, 'new') },
      });
      expect(result).toEqual({ ok: false, reason: 'too_many_overwrites', count: 1001 });
    });
  });

  it('never leaves out anyone who should see the channel, whatever write it stops after', () => {
    for (const existing of [0, 40, 97, 98, 150]) {
      for (const extra of [1, 3, 60, 200]) {
        for (const leaving of [0, 1, 30]) {
          const current = [...BASE, role('mods'), role(ROLE), ...members(existing)];
          const hide = ids(Math.min(leaving, existing));
          const { writes, desired } = plan(current, {
            show: ids(extra, 'new'),
            hide,
            dropRole: ROLE,
          });
          const staying = [...viewers(current)].filter((id) => !hide.includes(id) && id !== ROLE);
          let state: Overwrite[] = current;
          for (const write of writes) {
            if (write.kind === 'replace_all') {
              expect(write.overwrites.length).toBeLessThanOrEqual(100);
            }
            const before = viewers(state);
            state = apply(state, write);
            const now = viewers(state);
            expect(staying.every((id) => now.has(id))).toBe(true);
            // The role goes only when everyone who relied on it can see the channel.
            if (before.has(ROLE) && !now.has(ROLE)) {
              expect(ids(extra, 'new').every((id) => now.has(id))).toBe(true);
            }
          }
          expect(byId(state)).toEqual(byId(desired));
        }
      }
    }
  });

  describe('read-only', () => {
    it('denies writing to everyone and puts back what was there', () => {
      const original = [
        member(BOT, BOT_ACCESS),
        role(GUILD, PERMISSIONS.addReactions, VIEW | PERMISSIONS.createPublicThreads),
        role('mods', PERMISSIONS.sendMessages),
        member('a'),
      ];
      const locked = plan(original, { lock: true }).desired;
      expect(byId(locked)[GUILD]).toEqual([0n, VIEW | READ_ONLY]);
      expect(byId(locked).mods).toEqual([PERMISSIONS.sendMessages, 0n]);

      const restored = plan(locked, { unlock: { before: original }, show: ['b'], hide: ['a'] });
      expect(byId(restored.desired)).toEqual({
        [BOT]: [BOT_ACCESS, 0n],
        [GUILD]: [PERMISSIONS.addReactions, VIEW | PERMISSIONS.createPublicThreads],
        mods: [PERMISSIONS.sendMessages, 0n],
        b: [VIEW, 0n],
      });
    });

    it('opens up fully when nothing was saved', () => {
      const locked = plan(BASE, { lock: true }).desired;
      expect(byId(plan(locked, { unlock: { before: null } }).desired)).toEqual(byId(BASE));
    });
  });
});

describe('droppedMembers', () => {
  it('names the people Discord left out', () => {
    const sent = [...BASE, member('a'), member('b'), role('gone')];
    expect(droppedMembers(sent, [...BASE, member('b')])).toEqual(['a']);
  });
});

describe('inspectOverwrites', () => {
  const inspect = (current: Overwrite[], expected: string[], roleId: string | null = null) =>
    inspectOverwrites({ guildId: GUILD, botId: BOT, current, roleId, expected });

  it('sees nothing wrong', () => {
    expect(inspect([...BASE, ...members(3)], ids(3))).toEqual({
      reset: false,
      botMissing: false,
      removed: [],
      found: [],
    });
  });

  it('tells a channel that only lacks the bot from a reset', () => {
    const old = [role(GUILD, 0n, VIEW), role(ROLE)];
    expect(inspect(old, [], ROLE)).toMatchObject({ reset: false, botMissing: true });
    expect(inspect([BASE[1]!, ...members(2)], ids(2))).toMatchObject({
      reset: false,
      botMissing: true,
    });
  });

  it('takes a few missing people for leaves, also when only their View went', () => {
    const current = [...BASE, member('u0'), member('u1', 0n, VIEW)];
    expect(inspect(current, ids(3))).toMatchObject({ reset: false, removed: ['u1', 'u2'] });
  });

  it('finds people added by hand', () => {
    expect(inspect([...BASE, member('x'), role('mods')], [])).toMatchObject({ found: ['x'] });
  });

  it.each([
    ['everything is gone', [], ids(2)],
    ['the @everyone deny is gone', [member(BOT, BOT_ACCESS), ...members(2)], ids(2)],
    ['the bot is gone and someone else', [role(GUILD, 0n, VIEW), member('u0')], ids(2)],
    ['many people are gone at once', [...BASE, member('u0')], ids(5)],
  ] as [string, Overwrite[], string[]][])('calls it a reset when %s', (_, current, expected) => {
    expect(inspect(current, expected)).toMatchObject({
      reset: true,
      botMissing: false,
      removed: [],
    });
  });

  it('scales "many" with the channel', () => {
    expect(inspect([...BASE, ...members(390)], ids(400)).reset).toBe(false);
    expect(inspect([...BASE, ...members(370)], ids(400)).reset).toBe(true);
  });

  it('misses the role of a role game', () => {
    expect(inspect(BASE, [], ROLE).reset).toBe(true);
    expect(inspect([...BASE, role(ROLE)], [], ROLE).reset).toBe(false);
  });
});

describe('planOpening', () => {
  const open = (
    current: Overwrite[],
    before: Overwrite[],
    show: string[],
    hide: string[],
    dropRole: string | null = null,
  ) => {
    const everyone = before.find((o) => o.id === GUILD) ?? null;
    const roles = before.filter((o) => o.type === 0 && o.id !== GUILD).map((o) => o.id);
    const bots: string[] = [];
    return planOpening({
      guildId: GUILD,
      botId: BOT,
      botPermissions: HELD,
      current,
      before: { everyone, roles, bots },
      show,
      hide,
      dropRole,
    });
  };
  const SEND = PERMISSIONS.sendMessages;

  it.each([3, 90, 400])('undoes making a channel private, with %i players', (count) => {
    const before = [role('r1', VIEW | SEND), role('r2'), member('had'), role(GUILD, SEND, 0n)];
    const added = ids(count);
    const made = plan(before, { show: added, hideRoles: ['r1', 'r2'], showRole: 'own' });
    const writes = open(made.desired, before, ['had'], added, 'own');
    const after = writes.reduce(apply, made.desired);
    expect(byId(after.filter((o) => o.id !== BOT))).toEqual(byId(before));
    expect(open(after, before, ['had'], added, 'own')).toEqual([]);
    for (const w of writes) {
      if (w.kind === 'replace_all') expect(w.overwrites.length).toBeLessThanOrEqual(100);
    }
  });

  it('keeps what people changed since, apart from who sees it', () => {
    const now = [...BASE, role('r1', SEND, 0n), member('u', VIEW, SEND)];
    const after = open(now, [role('r1')], [], ['u']).reduce(apply, now);
    expect(byId(after)).toEqual(
      byId([member(BOT, BOT_ACCESS), role('r1', SEND | VIEW), member('u', 0n, SEND)]),
    );
  });
});

describe('seesChannel', () => {
  const sees = (overwrites: Overwrite[], roleIds: string[] = [], permissions = VIEW) =>
    seesChannel({ guildId: GUILD, userId: 'u', roleIds, permissions, overwrites });
  const closed = role(GUILD, 0n, VIEW);
  it.each([
    ['an open one', sees([]), true],
    ['one in a server where nobody sees channels', sees([], [], 0n), false],
    ['a private one', sees([closed]), false],
    ['one that a role opens', sees([closed, role('r')], ['r']), true],
    ['one that a role of others opens', sees([closed, role('r')], ['x']), false],
    [
      'one that one role opens and one closes',
      sees([role('a'), role('b', 0n, VIEW)], ['a', 'b']),
      true,
    ],
    ['one that is closed for a role', sees([role('b', 0n, VIEW)], ['b']), false],
    ['one with an entry', sees([closed, member('u')]), true],
    ['one with a denying entry', sees([role('r'), member('u', 0n, VIEW)], ['r']), false],
    ['a private one, as an admin', sees([closed], [], PERMISSIONS.administrator), true],
  ])('%s', (_, result, expected) => {
    expect(result).toBe(expected);
  });
});

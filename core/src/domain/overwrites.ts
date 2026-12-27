import { DISCORD_LIMITS } from './limits.js';

/**
 * The arithmetic of a game channel's permission overwrites. No I/O and no discord.js.
 *
 * Discord stores no author for an overwrite, so everything the bot didn't write itself
 * must survive. Apart from the `@everyone` entry, the bot's own entry and the game's
 * role, a plan touches one bit only: View.
 */

/** One overwrite, ids as strings and bits as bigints. */
export interface Overwrite {
  id: string;
  /** Discord's `OverwriteType`: 0 for a role, 1 for a member. */
  type: 0 | 1;
  allow: bigint;
  deny: bigint;
}

export const OVERWRITE_ROLE = 0;
export const OVERWRITE_MEMBER = 1;

/** Discord's permission bits, spelled out so `core` doesn't need discord.js. */
export const PERMISSIONS = {
  administrator: 1n << 3n,
  addReactions: 1n << 6n,
  viewChannel: 1n << 10n,
  sendMessages: 1n << 11n,
  readMessageHistory: 1n << 16n,
  manageRoles: 1n << 28n,
  manageThreads: 1n << 34n,
  createPublicThreads: 1n << 35n,
  createPrivateThreads: 1n << 36n,
  sendMessagesInThreads: 1n << 38n,
} as const;

const VIEW = PERMISSIONS.viewChannel;

/** What the bot gives itself on a channel, because Discord hides channels a bot can't view. */
export const BOT_ACCESS =
  VIEW |
  PERMISSIONS.sendMessages |
  PERMISSIONS.readMessageHistory |
  PERMISSIONS.sendMessagesInThreads;

/** What an archived channel, or one being checked before removal, denies to everyone. */
export const READ_ONLY =
  PERMISSIONS.sendMessages |
  PERMISSIONS.addReactions |
  PERMISSIONS.createPublicThreads |
  PERMISSIONS.createPrivateThreads |
  PERMISSIONS.sendMessagesInThreads;

/** At most this many changes are written one by one. More go in one edit, where one fits. */
export const SINGLE_WRITE_MAX = 2;

/**
 * The bits the bot may allow or deny. Discord refuses a whole request over one other bit,
 * and only an administrator may set Manage Roles on a channel.
 */
export function settableBits(botPermissions: bigint): bigint {
  if ((botPermissions & PERMISSIONS.administrator) !== 0n) return (1n << 64n) - 1n;
  return botPermissions & ~PERMISSIONS.manageRoles;
}

export interface OverwriteChange {
  /** People who must see the channel through an entry of their own. */
  show?: Iterable<string>;
  /** People whose own View is taken away. Whatever else their entry says stays. */
  hide?: Iterable<string>;
  /** Roles whose View is taken away. Whatever else their entry says stays. */
  hideRoles?: Iterable<string>;
  /** The game's role, to let in. */
  showRole?: string | null;
  /** The game's role, whose entry goes. */
  dropRole?: string | null;
  /** Make the channel read-only for everyone. */
  lock?: boolean;
  /** Undo `lock`. Bits go back to what `@everyone` had in `before`, or to nothing. */
  unlock?: { before: readonly Overwrite[] | null };
}

export type OverwriteWrite =
  /** One channel edit that replaces the whole list. */
  | { kind: 'replace_all'; overwrites: Overwrite[] }
  | { kind: 'put'; overwrite: Overwrite }
  | { kind: 'delete'; id: string };

export interface OverwritePlanInput {
  /** The guild id, which is also `@everyone`'s role id. */
  guildId: string;
  botId: string;
  /** What the bot may do in the server, as Discord computes it. */
  botPermissions: bigint;
  /** The channel's overwrites now. Read fresh before sending a `replace_all`. */
  current: readonly Overwrite[];
  change: OverwriteChange;
}

export type OverwritePlan =
  | {
      ok: true;
      /** The complete set once every write has landed. */
      desired: Overwrite[];
      /**
       * What to send, in this order. Access is only added until the last additions are
       * in, so stopping after any write leaves nobody out who should see the channel.
       */
      writes: OverwriteWrite[];
    }
  | { ok: false; reason: 'bot_lacks_view' }
  | { ok: false; reason: 'too_many_overwrites'; count: number };

/**
 * Plans the overwrites of a game channel. Never throws, and planning the result again
 * plans nothing.
 *
 * Whatever the change, the channel comes out private: `@everyone` can't view it and the
 * bot can. That is what repairs a permission reset.
 *
 * One request carries at most 100 entries and replaces the whole list, so:
 *  - one or two changes are single writes, except on a channel with no entries, so that
 *    the first write is always what a create call needs;
 *  - a result of 100 or fewer is one edit;
 *  - a longer one starts with an edit if everything already there fits in it, and goes on
 *    with single writes. The bot's entry and the `@everyone` deny always come first.
 */
export function planOverwrites(input: OverwritePlanInput): OverwritePlan {
  const { guildId, botId, change } = input;
  const settable = settableBits(input.botPermissions);
  if ((settable & VIEW) === 0n) return { ok: false, reason: 'bot_lacks_view' };

  const key = (type: number, id: string): string => `${type}:${id}`;
  const before = new Map<string, Overwrite>();
  for (const o of input.current) before.set(key(o.type, o.id), o);

  /** After additions only, then after removals as well. */
  const added = new Map([...before].map(([k, o]) => [k, { ...o }]));
  const edit = (
    map: Map<string, Overwrite>,
    type: 0 | 1,
    id: string,
    allow: bigint,
    deny: bigint,
    clear = 0n,
  ): void => {
    const k = key(type, id);
    const o = map.get(k) ?? { id, type, allow: 0n, deny: 0n };
    const next = {
      id,
      type,
      allow: (o.allow & ~(deny | clear)) | allow,
      deny: (o.deny & ~(allow | clear)) | deny,
    };
    if (next.allow === o.allow && next.deny === o.deny && map.has(k)) return;
    // An entry that has to be written can only hold bits the bot may set.
    map.set(k, { ...next, allow: next.allow & settable, deny: next.deny & settable });
  };

  edit(added, OVERWRITE_MEMBER, botId, BOT_ACCESS & settable, 0n);
  edit(added, OVERWRITE_ROLE, guildId, 0n, (VIEW | (change.lock ? READ_ONLY : 0n)) & settable);
  if (change.unlock) {
    const old = change.unlock.before?.find((o) => o.type === OVERWRITE_ROLE && o.id === guildId);
    const bits = READ_ONLY & settable;
    edit(added, OVERWRITE_ROLE, guildId, (old?.allow ?? 0n) & bits, (old?.deny ?? 0n) & bits, bits);
  }
  if (change.showRole) edit(added, OVERWRITE_ROLE, change.showRole, VIEW, 0n);
  const hide = new Set(change.hide ?? []);
  hide.delete(botId);
  for (const id of change.show ?? []) {
    if (id !== botId && !hide.has(id)) edit(added, OVERWRITE_MEMBER, id, VIEW, 0n);
  }

  const final = new Map(added);
  const takeView = (type: 0 | 1, id: string): void => {
    const k = key(type, id);
    const o = final.get(k);
    if (!o || (o.allow & VIEW) === 0n) return;
    edit(final, type, id, 0n, 0n, VIEW);
    const rest = final.get(k)!;
    if (rest.allow === 0n && rest.deny === 0n) final.delete(k);
  };
  for (const id of hide) takeView(OVERWRITE_MEMBER, id);
  for (const id of change.hideRoles ?? []) {
    if (id !== guildId && id !== change.showRole) takeView(OVERWRITE_ROLE, id);
  }
  if (change.dropRole && change.dropRole !== guildId) {
    final.delete(key(OVERWRITE_ROLE, change.dropRole));
  }

  const same = (a: Overwrite | undefined, b: Overwrite | undefined): boolean =>
    a !== undefined && b !== undefined && a.allow === b.allow && a.deny === b.deny;
  const order = [
    key(OVERWRITE_MEMBER, botId),
    key(OVERWRITE_ROLE, guildId),
    ...(change.showRole ? [key(OVERWRITE_ROLE, change.showRole)] : []),
  ];
  const rank = (k: string): number => (order.includes(k) ? order.indexOf(k) : order.length);
  const additions = [...added.keys()]
    .filter((k) => !same(before.get(k), added.get(k)))
    .sort((a, b) => rank(a) - rank(b));
  const removals = [...added.keys()].filter((k) => !same(added.get(k), final.get(k)));

  const desired = [...final.values()];
  const peak = added.size;
  const single = (map: Map<string, Overwrite>, k: string): OverwriteWrite => {
    const o = map.get(k);
    return o ? { kind: 'put', overwrite: o } : { kind: 'delete', id: k.slice(2) };
  };
  const singles = (adds: string[]): OverwriteWrite[] => [
    ...adds.map((k) => single(added, k)),
    ...removals.map((k) => single(final, k)),
  ];

  // Entries an edit would have to repeat as they are, and that the bot isn't allowed to send.
  const unsendable = [...before].some(
    ([k, o]) =>
      ((o.allow | o.deny) & ~settable) !== 0n && (same(o, added.get(k)) || same(o, final.get(k))),
  );
  const max = DISCORD_LIMITS.overwritesPerRequest;
  const few = before.size > 0 && additions.length + removals.length <= SINGLE_WRITE_MAX;

  if (!few && !unsendable && desired.length <= max) {
    return { ok: true, desired, writes: [{ kind: 'replace_all', overwrites: desired }] };
  }
  if (peak > DISCORD_LIMITS.overwrites) {
    return { ok: false, reason: 'too_many_overwrites', count: peak };
  }
  if (few || unsendable) {
    return { ok: true, desired, writes: singles(additions) };
  }

  // Too long for one edit. Send everything that is there plus as many additions as fit.
  const kept = [...before.keys()];
  const fresh = additions.filter((k) => !before.has(k));
  const room = max - kept.length;
  if (room < fresh.filter((k) => rank(k) < order.length).length || room <= SINGLE_WRITE_MAX) {
    return { ok: true, desired, writes: singles(additions) };
  }
  const first = [...kept, ...fresh.slice(0, room)].map((k) => added.get(k)!);
  return {
    ok: true,
    desired,
    writes: [{ kind: 'replace_all', overwrites: first }, ...singles(fresh.slice(room))],
  };
}

/** Whether someone sees a channel, the way Discord works it out. */
export function seesChannel(input: {
  guildId: string;
  userId: string;
  roleIds: readonly string[];
  /** What everyone's role and their own allow in the server as a whole. */
  permissions: bigint;
  overwrites: readonly Overwrite[];
}): boolean {
  const { guildId, userId, roleIds, permissions, overwrites } = input;
  if ((permissions & PERMISSIONS.administrator) !== 0n) return true;
  const roles = overwrites.filter(
    (o) => o.type === OVERWRITE_ROLE && o.id !== guildId && roleIds.includes(o.id),
  );
  let sees = (permissions & VIEW) !== 0n;
  const layers = [
    overwrites.filter((o) => o.type === OVERWRITE_ROLE && o.id === guildId),
    roles,
    overwrites.filter((o) => o.type === OVERWRITE_MEMBER && o.id === userId),
  ];
  for (const layer of layers) {
    if (layer.some((o) => (o.deny & VIEW) !== 0n)) sees = false;
    if (layer.some((o) => (o.allow & VIEW) !== 0n)) sees = true;
  }
  return sees;
}

/**
 * What makes a channel as open as it was before the bot made it private. Only View changes,
 * and the bot keeps its own entry. Planning the result again plans nothing.
 */
export function planOpening(input: {
  guildId: string;
  botId: string;
  botPermissions: bigint;
  current: readonly Overwrite[];
  before: {
    /** What `@everyone` had, or null for no entry. */
    everyone: { allow: bigint; deny: bigint } | null;
    roles: readonly string[];
    bots: readonly string[];
  };
  /** People who had an entry of their own. */
  show: readonly string[];
  /** People who only got one from the bot. */
  hide: readonly string[];
  /** A role the bot made for the game. */
  dropRole: string | null;
}): OverwriteWrite[] {
  const { guildId, botId, current, before } = input;
  const settable = settableBits(input.botPermissions);
  const entries = new Map(current.map((o) => [`${o.type}:${o.id}`, o]));
  const writes: OverwriteWrite[] = [];
  /** Gives an entry this View, and leaves the rest of it as it is. */
  const set = (type: 0 | 1, id: string, allow: bigint, deny: bigint): void => {
    const key = `${type}:${id}`;
    const now = entries.get(key) ?? { id, type, allow: 0n, deny: 0n };
    const next = {
      ...now,
      allow: (now.allow & ~VIEW) | (allow & VIEW),
      deny: (now.deny & ~VIEW) | (deny & VIEW),
    };
    if (next.allow === now.allow && next.deny === now.deny) return;
    if (next.allow === 0n && next.deny === 0n) {
      entries.delete(key);
      writes.push({ kind: 'delete', id });
      return;
    }
    const sent = { ...next, allow: next.allow & settable, deny: next.deny & settable };
    entries.set(key, sent);
    writes.push({ kind: 'put', overwrite: sent });
  };
  for (const id of before.roles) set(OVERWRITE_ROLE, id, VIEW, 0n);
  for (const id of [...before.bots, ...input.show]) set(OVERWRITE_MEMBER, id, VIEW, 0n);
  set(OVERWRITE_ROLE, guildId, before.everyone?.allow ?? 0n, before.everyone?.deny ?? 0n);
  const kept = new Set([botId, ...before.bots, ...input.show]);
  for (const id of input.hide) if (!kept.has(id)) set(OVERWRITE_MEMBER, id, 0n, 0n);
  if (input.dropRole && entries.has(`${OVERWRITE_ROLE}:${input.dropRole}`)) {
    entries.delete(`${OVERWRITE_ROLE}:${input.dropRole}`);
    writes.push({ kind: 'delete', id: input.dropRole });
  }
  const all = [...entries.values()];
  const fits = all.length <= DISCORD_LIMITS.overwritesPerRequest;
  const sendable = all.every((o) => ((o.allow | o.deny) & ~settable) === 0n);
  return writes.length > SINGLE_WRITE_MAX && fits && sendable
    ? [{ kind: 'replace_all', overwrites: all }]
    : writes;
}

/**
 * People in a request whose entry Discord didn't keep. It drops ids it doesn't know
 * without an error, which here means they left the server.
 */
export function droppedMembers(
  sent: readonly Overwrite[],
  returned: readonly Overwrite[],
): string[] {
  const kept = new Set(returned.map((o) => o.id));
  return sent.filter((o) => o.type === OVERWRITE_MEMBER && !kept.has(o.id)).map((o) => o.id);
}

export interface AccessInspection {
  /**
   * The channel lost its permissions as a whole, for example through "Sync permissions
   * with category", and may be public. Put the full set back and say so.
   */
  reset: boolean;
  /**
   * Nothing is wrong but that the bot has no entry of its own, and gets in as an
   * administrator. The old Python bot left its channels like that.
   */
  botMissing: boolean;
  /** People taken off by hand. Treat as leaving. Empty after a reset. */
  removed: string[];
  /** People put on by hand. Record them as members and leave them alone. */
  found: string[];
}

/**
 * Compares a channel with what the bot believes, to tell a person's edit from a reset.
 *
 * @param expected people who should have an entry of their own: every `joined` member of
 *   a direct game, and only the leftovers of a role game
 */
export function inspectOverwrites(input: {
  guildId: string;
  botId: string;
  current: readonly Overwrite[];
  /** The game's role when its access depends on it, or null. */
  roleId: string | null;
  expected: readonly string[];
}): AccessInspection {
  const find = (type: number, id: string) =>
    input.current.find((o) => o.type === type && o.id === id);
  const canView = (o: Overwrite | undefined) => ((o?.allow ?? 0n) & VIEW) !== 0n;

  const hidden = ((find(OVERWRITE_ROLE, input.guildId)?.deny ?? 0n) & VIEW) !== 0n;
  const viewers = new Set(
    input.current.filter((o) => o.type === OVERWRITE_MEMBER && canView(o)).map((o) => o.id),
  );
  const expected = new Set(input.expected);
  const removed = input.expected.filter((id) => !viewers.has(id));
  const botMissing = !viewers.has(input.botId);
  const reset =
    !hidden ||
    (botMissing && removed.length > 0) ||
    (input.roleId !== null && !canView(find(OVERWRITE_ROLE, input.roleId))) ||
    removed.length > Math.max(3, input.expected.length * 0.05);
  return {
    reset,
    botMissing: botMissing && !reset,
    removed: reset ? [] : removed,
    found: [...viewers].filter((id) => id !== input.botId && !expected.has(id)),
  };
}

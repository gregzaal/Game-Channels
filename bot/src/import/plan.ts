import {
  cleanGameName,
  DISCORD_LIMITS,
  gameSortKey,
  isTooSmallForRole,
  LIMIT_FLAG_DEFAULTS,
  looksLikeSameGame,
  normaliseGameName,
  OVERWRITE_MEMBER,
  OVERWRITE_ROLE,
  PERMISSIONS,
  planPositions,
  snowflakeTime,
  type CatalogueSeed,
  type CatalogueSnapshot,
  type GameKind,
  type ImportedGame,
  type ServerImport,
} from '@game-channels/core';
import { PermissionsBitField } from 'discord.js';
import { INVITE_PERMISSIONS, missingPermissions } from '../discord/permissions.js';
import { POWERS, type ChannelInfo, type MemberRoles, type RoleInfo } from './discord.js';
import type { OldServer } from './legacy.js';

const VIEW = PERMISSIONS.viewChannel;
const DAY_MS = 86_400_000;
/** The setting's default, after which a channel is archived. */
export const QUIET_DAYS = 60;
const THRESHOLD = { min: 2, max: 20 };
/** What the old bot called every role it made. */
const OLD_ROLE = /^Plays: /;

/**
 * Why a channel couldn't be read: Discord hides it from the bot, or gave no clear answer. It
 * may well be there either way.
 */
export type Unseen = 'hidden' | 'unclear';

/** A server as it is in Discord now. */
export interface ServerNow {
  name: string;
  botId: string;
  /** Those the bot sees. */
  channels: readonly ChannelInfo[];
  /** Those of the wanted ones that aren't in `channels` and aren't known to be gone. */
  unseen: ReadonlyMap<string, Unseen>;
  roles: readonly RoleInfo[];
  members: readonly MemberRoles[];
}

export interface KnownGame {
  /** The same for every name of one game. */
  key: string;
  name: string;
  kind: GameKind;
}

/** What each name means, from the release's list and, over it, the database. */
export function gameNames(seed: CatalogueSeed, stored: CatalogueSnapshot | null) {
  const known = new Map<string, KnownGame>();
  for (const { name, kind, names = [] } of seed.games) {
    const game = { key: `seed:${normaliseGameName(name)}`, name, kind };
    for (const each of [name, ...names]) known.set(normaliseGameName(each), game);
  }
  const byId = new Map(
    stored?.games.map((g) => [g.id, { key: `${g.id}`, name: g.name, kind: g.kind }]),
  );
  for (const { normName, gameId } of stored?.names ?? []) {
    const game = byId.get(gameId);
    if (game) known.set(normName, game);
  }
  return (normName: string): KnownGame =>
    known.get(normName) ?? { key: `new:${normName}`, name: normName, kind: 'unknown' };
}

export interface PlannedName {
  name: string;
  normName: string;
}

export interface PlannedGame extends Omit<ImportedGame, 'catalogueIds'> {
  names: PlannedName[];
}

export interface PlannedServer extends Omit<ServerImport, 'games' | 'neverSuggest'> {
  games: PlannedGame[];
  neverSuggest: PlannedName[];
}

export interface AccessCheck {
  administrator: boolean;
  /** What the bot asks for and only has as an administrator, as Discord names it. */
  missing: string[];
  /** Channels and categories the bot only gets at as an administrator. */
  shutOut: string[];
}

/** What an admin should know. Lists hold names of games, unless they say otherwise. */
export interface Findings {
  oldEntries: number;
  access: AccessCheck;
  /** Nothing is imported while there are any, unless they are to be left out. */
  unseen: { name: string; why: Unseen }[];
  /** Not brought over, and why. */
  notImported: { name: string; why: string }[];
  /** Imported, although their role is gone. */
  roleGone: string[];
  /** Roles of games that weren't imported, by the role's name. */
  looseRoles: string[];
  /** Names that lead to another game already. */
  taken: { name: string; game: string; leadsTo: string }[];
  similar: [string, string][];
  apps: string[];
  quiet: { name: string; days: number }[];
  placedByPerson: string[];
  /** Everyone sees these, so nothing about them is private now. */
  open: string[];
  /** Their role doesn't let anyone in. */
  roleBlind: string[];
  /** Games whose role isn't one that the old bot made, so the bot never deletes it. */
  rolesKept: string[];
  /** Games that keep their role because they have many players. */
  rolesNeeded: string[];
  /** Games whose role other channels use too. */
  rolesShared: string[];
  /** Roles that are deleted when the games go over to direct access. */
  rolesReturned: number;
  freeRoles: number;
  /** Bots that see a game's channel through its role. */
  botsWithRole: string[];
  /** Different people in at least one game. */
  people: number;
  leftElsewhere: number;
  category: { name: string; channels: number; isSorted: boolean } | null;
  /** What the old file names and the server no longer has. */
  gone: ('category' | 'directory' | 'updates')[];
  updatesRefused: boolean;
  requiredRole: string | null;
  usedAliases: number;
}

/** Known only once every game was looked at. */
type FoundLater =
  | 'oldEntries'
  | 'access'
  | 'freeRoles'
  | 'people'
  | 'category'
  | 'updatesRefused'
  | 'requiredRole'
  | 'usedAliases';

export interface ImportPlan {
  server: PlannedServer;
  found: Findings;
}

const sees = (bits: bigint): boolean => (bits & VIEW) !== 0n;

/** What the bot may do in a channel, by Discord's rules, without being an administrator. */
function permissionsIn(
  channel: ChannelInfo,
  {
    guildId,
    botId,
    base,
    roles,
  }: { guildId: string; botId: string; base: bigint; roles: string[] },
): bigint {
  const entry = (type: number, id: string) =>
    channel.overwrites.find((o) => o.type === type && o.id === id) ?? { allow: 0n, deny: 0n };
  const everyone = entry(OVERWRITE_ROLE, guildId);
  const own = roles.map((id) => entry(OVERWRITE_ROLE, id));
  const mine = entry(OVERWRITE_MEMBER, botId);
  let bits = (base & ~everyone.deny) | everyone.allow;
  for (const { deny } of own) bits &= ~deny;
  for (const { allow } of own) bits |= allow;
  return (bits & ~mine.deny) | mine.allow;
}

/**
 * Whether the bot could do without Administrator, which the old one needed: it never let
 * itself into the channels it made.
 */
export function checkAccess(
  guildId: string,
  now: ServerNow,
  /** Channels where it has to write as well are marked. */
  channels: readonly { id: string | null; name: string; writes?: boolean }[],
): AccessCheck {
  const held = now.members.find((m) => m.userId === now.botId)?.roles ?? [];
  const bits = now.roles
    .filter((r) => r.id === guildId || held.includes(r.id))
    .reduce((all, r) => all | r.permissions, 0n);
  // As it will be with the permissions the bot asks for.
  const base = (bits | INVITE_PERMISSIONS) & ~PERMISSIONS.administrator;
  const byId = new Map(now.channels.map((c) => [c.id, c]));
  return {
    administrator: (bits & PERMISSIONS.administrator) !== 0n,
    missing: missingPermissions(new PermissionsBitField(bits & ~PERMISSIONS.administrator)),
    shutOut: channels.flatMap(({ id, name, writes }) => {
      if (id !== null && now.unseen.has(id)) return [name];
      const channel = byId.get(id ?? '');
      if (!channel) return [];
      const needed = VIEW | (writes ? PERMISSIONS.sendMessages : 0n);
      const may = permissionsIn(channel, { guildId, botId: now.botId, base, roles: held });
      return (may & needed) === needed ? [] : [name];
    }),
  };
}

/** Works out what becomes of a server. Changes nothing, and never throws. */
export function planImport(
  old: OldServer,
  now: ServerNow,
  meaning: (normName: string) => KnownGame,
  at: Date,
): ImportPlan {
  const { guildId } = old;
  const channels = new Map(now.channels.map((c) => [c.id, c]));
  const roles = new Map(now.roles.map((r) => [r.id, r]));
  const people = now.members.filter((m) => !m.bot);
  const here = new Set(people.map((m) => m.userId));
  const holders = new Map<string, string[]>();
  for (const { userId, roles: held } of people) {
    for (const id of held) holders.set(id, [...(holders.get(id) ?? []), userId]);
  }
  const found: Omit<Findings, FoundLater> = {
    unseen: [],
    notImported: old.unreadable.map((name) => ({ name, why: 'Its entry in the file is damaged.' })),
    roleGone: [],
    looseRoles: [],
    taken: [],
    similar: [],
    apps: [],
    quiet: [],
    placedByPerson: [],
    open: [],
    roleBlind: [],
    rolesKept: [],
    rolesNeeded: [],
    rolesShared: [],
    rolesReturned: 0,
    botsWithRole: [],
    leftElsewhere: 0,
    gone: [],
  };

  const wrapper = channels.get(old.categoryId ?? '');
  const category = wrapper?.kind === 'category' ? { id: wrapper.id, name: wrapper.name } : null;
  /** Notes a channel that the bot can't see. */
  const isUnseen = (id: string | null, name: string): boolean => {
    const why = now.unseen.get(id ?? '');
    if (why) found.unseen.push({ name, why });
    return why !== undefined;
  };
  if (old.categoryId && !category && !isUnseen(old.categoryId, "the old bot's category")) {
    found.gone.push('category');
  }

  const games: PlannedGame[] = [];
  const everyone = roles.get(guildId)?.permissions ?? 0n;
  for (const entry of old.games) {
    const skip = (why: string): void => {
      found.notImported.push({ name: entry.name, why });
      const role = roles.get(entry.roleId ?? '');
      if (role && !games.some((g) => g.roleId === role.id)) found.looseRoles.push(role.name);
    };
    const name = cleanGameName(entry.name);
    if (name === null) {
      skip('Its name has no readable characters.');
      continue;
    }
    const channel = channels.get(entry.channelId ?? '');
    if (!channel && isUnseen(entry.channelId, name)) {
      skip('The bot cannot see its channel.');
      continue;
    }
    if (!channel) {
      skip('Its channel is gone. A new one is made when enough people play the game.');
      continue;
    }
    if (channel.kind !== 'text') {
      skip('What the file calls its channel is not a normal text channel.');
      continue;
    }
    const names = plannedNames(entry.names);
    const twin = games.find((g) => g.channel.id === channel.id);
    if (twin) {
      twin.names.push(...names);
      skip(`It shares its channel with ${twin.name}. Playing either leads there now.`);
      continue;
    }
    const role = roles.get(entry.roleId ?? '');
    const sharer = role && games.find((g) => g.roleId === role.id);
    if (sharer) {
      skip(`It shares its role with ${sharer.name}. Use /addgame and choose its channel there.`);
      continue;
    }

    const has = (type: number, id: string | undefined, bit: 'allow' | 'deny'): boolean =>
      channel.overwrites.some((o) => o.type === type && o.id === id && sees(o[bit]));
    const own = channel.overwrites.filter((o) => o.type === OVERWRITE_MEMBER && sees(o.allow));
    const joined = new Set([
      ...(role ? (holders.get(role.id) ?? []) : []),
      ...own.map((o) => o.id).filter((id) => here.has(id)),
    ]);
    const left = [...new Set(entry.left)].filter((id) => here.has(id) && !joined.has(id));
    found.leftElsewhere += new Set(entry.left).size - left.length;

    // The old bot gave its roles what everyone may do, and nothing more.
    const byBot =
      role !== undefined &&
      OLD_ROLE.test(role.name) &&
      !role.managed &&
      (role.permissions & ~everyone & POWERS) === 0n;
    if (!role) found.roleGone.push(name);
    else {
      const otherEntries = channel.overwrites.length - own.length;
      const small = isTooSmallForRole({ members: joined.size, otherEntries }, LIMIT_FLAG_DEFAULTS);
      const shared = now.channels.some(
        (c) => c.id !== channel.id && c.overwrites.some((o) => o.id === role.id),
      );
      if (!byBot) found.rolesKept.push(name);
      else if (!small) found.rolesNeeded.push(name);
      else if (shared) found.rolesShared.push(name);
      else found.rolesReturned += 1;
      if (!has(OVERWRITE_ROLE, role.id, 'allow')) found.roleBlind.push(name);
      if (now.members.some((m) => m.bot && m.userId !== now.botId && m.roles.includes(role.id))) {
        found.botsWithRole.push(name);
      }
    }
    if (!has(OVERWRITE_ROLE, guildId, 'deny')) found.open.push(name);
    const placedBy = category && channel.parentId === category.id ? 'bot' : 'person';
    if (placedBy === 'person') found.placedByPerson.push(name);
    const last = [channel.id, channel.lastMessageId ?? channel.id].map((id) =>
      snowflakeTime(id).getTime(),
    );
    const days = Math.floor((at.getTime() - Math.max(...last)) / DAY_MS);
    if (days >= QUIET_DAYS) found.quiet.push({ name, days });

    games.push({
      name,
      names,
      channel: { id: channel.id, name: channel.name, parentId: channel.parentId },
      roleId: role?.id ?? null,
      roleBy: role && !byBot ? 'person' : 'bot',
      placedBy,
      joined: [...joined],
      left,
    });
  }

  const usedAliases = addAliases(games, old.aliases);
  settleNames(games, meaning, found.taken);
  for (const [i, a] of games.entries()) {
    if (a.names.some((n) => meaning(n.normName).kind === 'app')) found.apps.push(a.name);
    for (const b of games.slice(i + 1)) {
      // Whose names lead to the other is listed as such.
      const isTaken = found.taken.some(
        (x) =>
          (x.game === a.name && x.leadsTo === b.name) ||
          (x.game === b.name && x.leadsTo === a.name),
      );
      if (!isTaken && looksLikeSameGame(a.name, b.name)) found.similar.push([a.name, b.name]);
    }
  }
  found.quiet.sort((a, b) => b.days - a.days);

  const directory = channels.get(old.directoryChannelId ?? '');
  const isDirectory =
    directory?.kind === 'text' && !games.some((g) => g.channel.id === directory.id);
  if (
    old.directoryChannelId &&
    !isDirectory &&
    !isUnseen(old.directoryChannelId, 'the channel with the list of games')
  ) {
    found.gone.push('directory');
  }
  const updates = channels.get(old.updatesChannelId ?? '');
  if (
    old.updatesChannelId &&
    updates?.kind !== 'text' &&
    !isUnseen(old.updatesChannelId, 'the channel where the old bot reported')
  ) {
    found.gone.push('updates');
  }
  const access = checkAccess(guildId, now, [
    ...games.map((g) => ({ id: g.channel.id, name: `#${g.channel.name}` })),
    ...(category ? [{ id: category.id, name: `the category ${category.name}` }] : []),
    ...(isDirectory ? [{ id: directory.id, name: `#${directory.name}`, writes: true }] : []),
  ]);
  const mayPost =
    updates?.kind === 'text' &&
    (access.administrator ||
      checkAccess(guildId, now, [{ id: updates.id, name: '', writes: true }]).shutOut.length === 0);
  const claimed = new Set(games.flatMap((g) => g.names.map((n) => meaning(n.normName).key)));

  return {
    server: {
      guildId,
      settings: {
        enabled: old.enabled,
        threshold: Math.min(THRESHOLD.max, Math.max(THRESHOLD.min, old.threshold)),
        ...(mayPost ? { updatesChannelId: updates.id } : {}),
      },
      games,
      neverSuggest: plannedNames(old.blacklist).filter(
        (n) => !claimed.has(meaning(n.normName).key),
      ),
      category,
      directoryChannelId: isDirectory ? directory.id : null,
    },
    found: {
      ...found,
      oldEntries: old.games.length + old.unreadable.length,
      access,
      freeRoles: DISCORD_LIMITS.roles - now.roles.length,
      people: new Set(games.flatMap((g) => g.joined)).size,
      category: category && {
        name: category.name,
        channels: now.channels.filter((c) => c.parentId === category.id).length,
        // What the bot itself would change.
        isSorted:
          planPositions(
            now.channels.map((c) => ({ ...c, isCategory: c.kind === 'category' })),
            [category.id],
            games
              .filter((g) => g.placedBy === 'bot')
              .map((g) => ({ channelId: g.channel.id, sortKey: gameSortKey(g.name) })),
          ).length === 0,
      },
      updatesRefused: updates?.kind === 'text' && !mayPost,
      requiredRole: old.requiredRoleId
        ? (roles.get(old.requiredRoleId)?.name ?? old.requiredRoleId)
        : null,
      usedAliases,
    },
  };
}

function plannedNames(names: readonly string[]): PlannedName[] {
  const all = names.flatMap((raw) => {
    const name = cleanGameName(raw);
    const normName = name === null ? '' : normaliseGameName(name);
    return name === null || normName === '' ? [] : [[normName, { name, normName }] as const];
  });
  return [...new Map(all).values()];
}

/** Whichever side of a pair names a game, the other becomes a name for it as well. */
function addAliases(games: readonly PlannedGame[], aliases: OldServer['aliases']): number {
  let used = 0;
  for (const pair of aliases) {
    const names = plannedNames(pair);
    const game = games.find((g) =>
      g.names.some((n) => names.some((other) => other.normName === n.normName)),
    );
    if (!game) continue;
    game.names.push(...names);
    used += 1;
  }
  return used;
}

/**
 * Gives each catalogue game to one game of the server, because playing it can only lead to
 * one channel. A game's own name comes before other names, and the larger game comes first.
 */
function settleNames(
  games: readonly PlannedGame[],
  meaning: (normName: string) => KnownGame,
  taken: Findings['taken'],
): void {
  const owners = new Map<string, PlannedGame>();
  const bySize = [...games].sort((a, b) => b.joined.length - a.joined.length);
  for (const game of bySize) {
    const { key } = meaning(normaliseGameName(game.name));
    if (!owners.has(key)) owners.set(key, game);
  }
  for (const game of bySize) {
    const seen = new Set<string>();
    game.names = game.names.filter(({ name, normName }) => {
      const { key } = meaning(normName);
      const owner = owners.get(key) ?? game;
      owners.set(key, owner);
      if (seen.has(key)) return false;
      seen.add(key);
      if (owner !== game) taken.push({ name, game: game.name, leadsTo: owner.name });
      return owner === game;
    });
  }
}

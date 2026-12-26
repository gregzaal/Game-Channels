import {
  isTracked,
  parseGuildSettings,
  resolveActivity,
  resolveTracking,
  type Catalogue,
  type GuildSettingsReader,
  type Learned,
  type Logger,
  type NewCatalogueGame,
  type Resolution,
  type Tracking,
} from '@game-channels/core';
import { ActivityType } from 'discord.js';
import type { MemberDirectory, MemberInfo } from '../../gateway/members.js';
import type { PlayedGame } from '../../gateway/presence.js';
import type { GuildMatches } from './guildMatches.js';
import type { PerGuild } from './perGuild.js';

/** Someone playing something, before anything is decided about it. */
export interface Candidate {
  guildId: string;
  userId: string;
  game: PlayedGame;
  /** Discord's answer, once it had to be asked. */
  member?: MemberInfo;
}

/** A person who may be counted, playing a game that may be counted. */
export interface Counted extends Pick<
  Extract<Resolution, { kind: 'game' }>,
  'gameId' | 'guildGameId' | 'newAlias'
> {
  guildId: string;
  userId: string;
}

export interface Sifted {
  counted: Counted[];
  /** Their roles, or whether they are a bot, must be asked for first. */
  unknown: Candidate[];
}

export interface SieveDeps {
  catalogue: Pick<Catalogue, 'byName' | 'byApplicationId' | 'observe' | 'learn'>;
  matches: GuildMatches;
  optOuts: PerGuild<ReadonlySet<string>>;
  settings: GuildSettingsReader;
  members: Pick<MemberDirectory, 'isBot' | 'rolesOf'>;
  /** The server's roles, or null when they aren't loaded. */
  roleIds: (guildId: string) => ReadonlySet<string> | null;
  logger: Logger;
}

/** Adding a variant, its base game and resolving again takes two rounds at most. */
const MAX_ROUNDS = 4;

/**
 * Decides which candidates count, and for which game.
 *
 * Bots, people who opted out and people without a tracked role are dropped before their
 * game is written anywhere, even as a name in the catalogue.
 */
export class Sieve {
  constructor(private readonly deps: SieveDeps) {}

  /** @param isDone whether this person was already counted for this game. */
  async sift(
    candidates: readonly Candidate[],
    isDone: (guildId: string, userId: string, gameId: number) => boolean = () => false,
  ): Promise<Sifted> {
    const { catalogue, members } = this.deps;
    const guildIds = new Set(candidates.map((c) => c.guildId));
    const [tracking, matches, optOuts] = await Promise.all([
      this.trackingOf(guildIds),
      this.deps.matches.get(guildIds),
      this.deps.optOuts.get(guildIds),
    ]);

    const counted: Counted[] = [];
    const unknown: Candidate[] = [];
    const learned = new Map<string, Learned>();
    let todo = candidates;
    for (let round = 0; todo.length > 0 && round < MAX_ROUNDS; round += 1) {
      const create = new Map<string, NewCatalogueGame>();
      const again: Candidate[] = [];
      for (const candidate of todo) {
        const { guildId, userId, game, member } = candidate;
        const who = tracking.get(guildId);
        if (!who || optOuts.get(guildId)?.has(userId)) continue;
        const found = resolveActivity(
          { type: ActivityType.Playing, name: game.name, applicationId: game.applicationId },
          catalogue,
          matches.get(guildId) ?? new Map(),
        );
        if (found.kind === 'drop') continue;
        if (found.kind === 'game' && isDone(guildId, userId, found.gameId)) continue;

        const isBot = member?.bot ?? members.isBot(userId);
        if (isBot === true) continue;
        const tracked = isTracked(who, member?.roles ?? members.rolesOf(guildId, userId));
        if (tracked === 'no') continue;
        if (tracked === 'unknown' || isBot === undefined) {
          unknown.push(candidate);
          continue;
        }

        if (found.kind === 'create') {
          for (const each of found.games) create.set(each.normName, each);
          again.push(candidate);
          continue;
        }
        const { gameId, guildGameId, newAlias } = found;
        counted.push({ guildId, userId, gameId, guildGameId, newAlias });
        for (const fact of found.learn) {
          learned.set(
            `${fact.kind}:${'normName' in fact ? fact.normName : fact.applicationId}`,
            fact,
          );
        }
      }
      if (create.size > 0) await catalogue.observe([...create.values()]);
      todo = again;
    }
    try {
      await catalogue.learn([...learned.values()]);
    } catch (err) {
      // Only makes the next sighting quicker to recognise, so it must not cost this one.
      this.deps.logger.warn({ err }, 'could not store new names for known games');
    }
    return { counted, unknown };
  }

  /** Who each server tracks. Blocked servers, and any whose settings can't be read, are left out. */
  async trackingOf(guildIds: Iterable<string>): Promise<Map<string, Tracking>> {
    const result = new Map<string, Tracking>();
    await Promise.all(
      [...guildIds].map(async (guildId) => {
        const row = await this.deps.settings.ensure(guildId);
        if (row.authStatus === 'blocked') return;
        try {
          const { trackRoleIds } = parseGuildSettings(row.settings);
          result.set(guildId, resolveTracking(trackRoleIds, this.deps.roleIds(guildId)));
        } catch (err) {
          this.deps.logger.error({ err, guildId }, 'unreadable settings, nobody is counted here');
        }
      }),
    );
    return result;
  }
}

import { describe, expect, it } from 'vitest';
import { AUTH_STATUSES } from '../domain/auth.js';
import { FLEETS } from '../domain/fleets.js';
import * as types from '../domain/gameTypes.js';
import * as schema from './schema.js';

/**
 * The schema inlines every closed set of values (drizzle-kit's bundler can't follow
 * cross-file `.js` imports). This guards against the two definitions drifting.
 */
describe('schema enums match the domain', () => {
  const pairs = {
    'guilds.auth_status': [schema.guilds.authStatus, AUTH_STATUSES],
    'games.kind': [schema.games.kind, types.GAME_KINDS],
    'games.source': [schema.games.source, types.GAME_SOURCES],
    'guild_games.state': [schema.guildGames.state, types.GUILD_GAME_STATES],
    'guild_games.access_mode': [schema.guildGames.accessMode, types.ACCESS_MODES],
    'guild_games.placed_by': [schema.guildGames.placedBy, types.PLACED_BY],
    'guild_games.source': [schema.guildGames.source, types.GUILD_GAME_SOURCES],
    'guild_game_matches.disposition': [
      schema.guildGameMatches.disposition,
      types.MATCH_DISPOSITIONS,
    ],
    'memberships.state': [schema.memberships.state, types.MEMBERSHIP_STATES],
    'memberships.source': [schema.memberships.source, types.MEMBERSHIP_SOURCES],
    'updates.kind': [schema.updates.kind, types.UPDATE_KINDS],
    'updates.state': [schema.updates.state, types.UPDATE_STATES],
    'game_requests.state': [schema.gameRequests.state, types.REQUEST_STATES],
    'operations.kind': [schema.operations.kind, types.OPERATION_KINDS],
    'operations.state': [schema.operations.state, types.OPERATION_STATES],
    'guild_resources.kind': [schema.guildResources.kind, types.GUILD_RESOURCE_KINDS],
  } as const;

  for (const [name, [column, values]] of Object.entries(pairs)) {
    it(name, () => {
      expect([...column.enumValues]).toEqual([...values]);
    });
  }

  it('every fleet-scoped column, defaulting to prod except where no fleet acted', () => {
    for (const table of [
      schema.shardLeases,
      schema.identifyBuckets,
      schema.runtimeFlags,
      schema.guildFleetPresence,
    ]) {
      expect([...table.fleet.enumValues]).toEqual([...FLEETS]);
      expect(table.fleet.default).toBe('prod');
    }
    expect([...schema.opsAudit.fleet.enumValues]).toEqual([...FLEETS]);
    expect(schema.opsAudit.fleet.notNull).toBe(false);
  });
});

describe('privacy', () => {
  /** One date is the whole record. A time or a counter here would be a play history. */
  it('stores nothing about a sighting but the person, the game and the day', () => {
    expect(Object.keys(schema.playActivity).filter((k) => k !== 'enableRLS')).toEqual([
      'guildId',
      'gameId',
      'userId',
      'lastSeenOn',
    ]);
    expect(schema.playActivity.lastSeenOn.getSQLType()).toBe('date');
  });
});

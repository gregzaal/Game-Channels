import {
  ActivityRepository,
  GuildMatchReader,
  MemberPrefsRepository,
  type Catalogue,
  type Database,
  type GuildSettingsReader,
  type Logger,
} from '@game-channels/core';
import type { MemberDirectory } from '../../gateway/members.js';
import type { PresenceReader } from '../../gateway/presence.js';
import { Detector, type DetectorDeps } from './detector.js';
import { GuildMatches } from './guildMatches.js';
import { PerGuild } from './perGuild.js';
import { Sieve } from './sieve.js';

export { Detector, type Sighting } from './detector.js';
export { GuildMatches } from './guildMatches.js';
export { Housekeeping } from './housekeeping.js';

export interface DetectionDeps {
  db: Database;
  catalogue: Catalogue;
  settings: GuildSettingsReader;
  presence: PresenceReader;
  members: MemberDirectory;
  roleIds: (guildId: string) => ReadonlySet<string> | null;
  logger: Logger;
  onWritten?: DetectorDeps['onWritten'];
  mayChange?: () => boolean;
  now?: () => Date;
}

/** Connects detection to the database. */
export function createDetection(deps: DetectionDeps): {
  detector: Detector;
  matches: GuildMatches;
} {
  const { db, catalogue, settings, presence, members, roleIds, logger } = deps;
  const prefs = new MemberPrefsRepository(db);
  const matches = new GuildMatches(new GuildMatchReader(db));
  const optOuts = new PerGuild<ReadonlySet<string>>((ids) => prefs.optedOut(ids), new Set());
  // An edit can move a server's match from one game to another.
  catalogue.onReload(() => matches.clear());
  const detector = new Detector({
    presence,
    members,
    sieve: new Sieve({ catalogue, matches, optOuts, settings, members, roleIds, logger }),
    optOuts,
    activity: new ActivityRepository(db),
    prefs,
    logger,
    ...(deps.onWritten ? { onWritten: deps.onWritten } : {}),
    ...(deps.mayChange ? { mayChange: deps.mayChange } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });
  return { detector, matches };
}

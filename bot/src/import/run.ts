import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CatalogueRepository,
  GuildGameRepository,
  GuildRepository,
  GuildResourceRepository,
  parseGuildSettings,
  readSeed,
  RUNTIME_FLAGS,
  runMigrations,
  RuntimeFlagsRepository,
  ServerImportRepository,
  type CatalogueSeed,
  type CatalogueSnapshot,
  type Database,
  type Fleet,
  type ImportState,
} from '@game-channels/core';
import { readServer, type DiscordReader } from './discord.js';
import { parseOldServer } from './legacy.js';
import { checkAccess, gameNames, planImport, type PlannedServer } from './plan.js';
import { failedReport, importedReport, serverReport } from './report.js';

export interface ImportOptions {
  db: Database;
  reader: DiscordReader;
  /** The old bot's `guilds` folder. */
  folder: string;
  /** One server only. */
  guildId?: string;
  /** Import a server although some of its channels can't be seen, without those games. */
  leaveOutUnseen: boolean;
  /** Otherwise nothing is written anywhere. */
  apply: boolean;
  /** Puts the bot on hold together with the first server that is imported. */
  hold?: boolean;
  /** As the bot does it on a start: whether a release's list of games wins over the database's. */
  overwriteSeed: boolean;
  /** Whose hold flag counts. */
  fleet?: Fleet;
  print: (text: string) => void;
  seed?: CatalogueSeed;
  now?: () => Date;
}

/** Postgres's code for it. */
const UNDEFINED_TABLE = '42P01';

/** Imports every server in the folder, or says what would happen. Returns whether all went well. */
export async function runImport(options: ImportOptions): Promise<boolean> {
  const { db, reader, folder, apply, print } = options;
  const files = (await readdir(folder)).filter((f) => f.endsWith('.json')).sort();
  const wanted = files.filter((f) => !options.guildId || f === `${options.guildId}.json`);
  if (wanted.length === 0) {
    print(`There is no file for ${options.guildId ?? 'any server'} in ${folder}.`);
    return false;
  }
  const seed = options.seed ?? (await readSeed());
  if (apply) {
    await runMigrations(db);
    await new CatalogueRepository(db).applySeed(seed, { overwrite: options.overwriteSeed });
  }
  const botId = await reader.identify();
  let ok = true;
  for (const [i, file] of wanted.entries()) {
    if (i > 0) print('\n');
    const guildId = file.slice(0, -'.json'.length);
    try {
      ok = (await importServer(options, seed, botId, guildId, join(folder, file))) && ok;
    } catch (err) {
      // The others go on. Each is imported as a whole or not at all.
      print(failedReport(file, err instanceof Error ? err.message : String(err)));
      ok = false;
    }
  }
  return ok;
}

async function importServer(
  options: ImportOptions,
  seed: CatalogueSeed,
  botId: string,
  guildId: string,
  path: string,
): Promise<boolean> {
  const { db, reader, apply, print, leaveOutUnseen, fleet, now = () => new Date() } = options;
  if (!/^\d{17,20}$/.test(guildId)) throw new Error("The file's name is not a server ID.");
  const old = parseOldServer(guildId, await readFile(path, 'utf8'));
  const imports = new ServerImportRepository(db);
  const { state, stored, ...flags } = await readStored(db, imports, guildId, fleet);
  const hold = flags.hold || options.hold === true;

  const since = state.importedAt === null ? null : await importedChannels(db, guildId);
  const wanted = [
    ...old.games.map((g) => g.channelId),
    old.categoryId,
    old.directoryChannelId,
    old.updatesChannelId,
  ];
  const discord = await readServer(reader, botId, guildId, since?.map((c) => c.id) ?? wanted);
  if (!discord.ok) {
    print(
      failedReport(guildId, 'The bot is not in this server any more, so there is nothing to do.'),
    );
    return true;
  }
  const server = discord.value;
  if (state.importedAt !== null && since) {
    const games = await new GuildGameRepository(db).list(guildId, ['active', 'archived']);
    const access = checkAccess(guildId, server, since);
    print(importedReport(guildId, server.name, state.importedAt, access, games));
    return true;
  }

  const plan = planImport(old, server, gameNames(seed, stored), now());
  if (state.hasGames) {
    print(serverReport(old, server.name, plan, 'has_games', hold));
    return false;
  }
  if (plan.found.unseen.length > 0 && !leaveOutUnseen) {
    print(serverReport(old, server.name, plan, apply ? 'refused' : 'would_refuse', hold));
    return false;
  }
  if (apply && hold) {
    // First, so that the bot can never start with an imported server and without the hold.
    await new RuntimeFlagsRepository(db, fleet).set(RUNTIME_FLAGS.HOLD, true, { actor: 'import' });
  }
  if (apply && !(await imports.apply(await withIds(db, plan.server), now()))) {
    throw new Error('Something else changed this server meanwhile. Run it again.');
  }
  print(serverReport(old, server.name, plan, apply ? 'imported' : 'would_import', hold));
  return true;
}

/** A dry run may come before the bot ever made its tables, and doesn't make them either. */
async function readStored(
  db: Database,
  imports: ServerImportRepository,
  guildId: string,
  fleet?: Fleet,
): Promise<{ state: ImportState; stored: CatalogueSnapshot | null; hold: boolean }> {
  try {
    return {
      state: await imports.state(guildId),
      stored: await new CatalogueRepository(db).load(),
      hold: await new RuntimeFlagsRepository(db, fleet).getBool(RUNTIME_FLAGS.HOLD),
    };
  } catch (err) {
    if ((err as { code?: unknown }).code !== UNDEFINED_TABLE) throw err;
    return { state: { importedAt: null, hasGames: false }, stored: null, hold: false };
  }
}

/** Turns names into catalogue games, and adds those the catalogue doesn't have. */
async function withIds(
  db: Database,
  { games, neverSuggest, ...server }: PlannedServer,
): Promise<Parameters<ServerImportRepository['apply']>[0]> {
  const names = [...games.flatMap((g) => g.names), ...neverSuggest];
  const known = await new CatalogueRepository(db).observe(
    names.map((n) => ({ ...n, applicationId: null })),
  );
  const ids = new Map(known.map((k) => [k.normName, k.game.id]));
  const idsOf = (list: readonly { normName: string }[]): number[] => [
    ...new Set(list.flatMap((each) => ids.get(each.normName) ?? [])),
  ];
  return {
    ...server,
    games: games.map(({ names: own, ...game }) => ({ ...game, catalogueIds: idsOf(own) })),
    neverSuggest: idsOf(neverSuggest),
  };
}

/** Every channel the bot has to get at in a server that was imported before. */
async function importedChannels(
  db: Database,
  guildId: string,
): Promise<{ id: string; name: string; writes?: boolean }[]> {
  const games = await new GuildGameRepository(db).list(guildId);
  const resources = await new GuildResourceRepository(db).list(guildId);
  const { settings } = await new GuildRepository(db).getOrThrow(guildId);
  const { updatesChannelId } = parseGuildSettings(settings);
  return [
    ...games.flatMap((g) =>
      g.channelId ? [{ id: g.channelId, name: `#${g.channelName ?? g.name}` }] : [],
    ),
    ...resources.flatMap(({ kind, discordId: id, name }) => {
      if (kind === 'directory_message') return [];
      const writes = kind === 'directory_channel';
      return [
        { id, name: writes ? 'the channel to pick games in' : `the category ${name}`, writes },
      ];
    }),
    ...(updatesChannelId
      ? [{ id: updatesChannelId, name: 'the updates channel', writes: true }]
      : []),
  ];
}

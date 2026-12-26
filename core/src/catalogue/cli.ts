/**
 * Edits the catalogue of games. Running bots pick a change up at once.
 *
 *   catalogue set-common "Minecraft" "Fortnite" ...    the first preview's list, in order
 *   catalogue add "Hades II" [--name "Hades 2"] [--app-id 123]
 *   catalogue ignore "Some Launcher" [--name ...] [--app-id ...]
 *   catalogue export-seed [path]                       writes the list for the next release
 */
import { writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { parseArgs } from 'node:util';
import { createDatabase } from '../db/client.js';
import { CatalogueError, CatalogueRepository } from '../repositories/catalogue.js';
import { formatSeed, readSeed, SEED_PATH } from './seed.js';

/* eslint-disable no-console */

const USAGE = `Usage:
  catalogue set-common <name>...
  catalogue add <name> [--name <other name>]... [--app-id <id>]...
  catalogue ignore <name> [--name <other name>]... [--app-id <id>]...
  catalogue export-seed [path]`;

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: 'string', multiple: true },
      'app-id': { type: 'string', multiple: true },
    },
  });
  const [command, ...rest] = positionals;
  if (!command || !['set-common', 'add', 'ignore', 'export-seed'].includes(command)) {
    throw new CatalogueError(USAGE);
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new CatalogueError('DATABASE_URL is required.');

  const { db, close } = createDatabase({ connectionString });
  const repo = new CatalogueRepository(db);
  const actor = `cli:${userInfo().username}`;
  try {
    if (command === 'set-common') {
      if (rest.length === 0) throw new CatalogueError(USAGE);
      const common = await repo.setCommon(rest, actor);
      console.log(common.map((g) => `${g.rank}. ${g.name}`).join('\n'));
    } else if (command === 'export-seed') {
      const path = rest[0] ?? SEED_PATH;
      const current = await readSeed(path).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return undefined;
        throw err;
      });
      const version = Math.max(current?.version ?? 0, await repo.seedVersion()) + 1;
      const seed = await repo.exportSeed(
        version,
        current?.games.map((g) => g.name),
      );
      await writeFile(path, formatSeed(seed));
      console.log(`Wrote ${seed.games.length} entries as version ${version} to ${path}`);
    } else {
      const [name, ...extra] = rest;
      if (!name || extra.length > 0) {
        throw new CatalogueError(`Give one name, in quotes if it has spaces.\n${USAGE}`);
      }
      const applicationIds = values['app-id'] ?? [];
      const bad = applicationIds.find((id) => !/^\d{17,20}$/.test(id));
      if (bad !== undefined) throw new CatalogueError(`${bad} is not an application ID.`);
      const kind = command === 'ignore' ? 'app' : 'game';
      const game = await repo.put({ name, kind, names: values.name, applicationIds }, actor);
      console.log(`${game.name} is ${kind === 'app' ? 'ignored' : 'a game'} (${game.id})`);
    }
  } finally {
    await close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof CatalogueError ? err.message : err);
  process.exit(1);
});

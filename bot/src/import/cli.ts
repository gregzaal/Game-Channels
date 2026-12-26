/**
 * Brings the servers of the old Python bot over to this one. It writes to the database only,
 * and only reads from Discord, without connecting to the gateway, so the old bot can keep
 * running during a dry run.
 *
 *   node bot/dist/import/cli.js --from /guilds [--server <ID>] [--apply] [--hold]
 */
import { parseArgs } from 'node:util';
import { ConfigError, createDatabase, loadConfig } from '@game-channels/core';
import { createReader } from './discord.js';
import { runImport } from './run.js';

/* eslint-disable no-console */

const USAGE = `Usage:
  node bot/dist/import/cli.js --from <folder> [--server <ID>] [--apply] [--hold] [--leave-out-unseen]

  --from              the old bot's "guilds" folder
  --server            only this server
  --apply             write to the database. Without it, this only says what would happen
  --hold              start the bot on hold, so that it deletes, converts and archives nothing yet
  --leave-out-unseen  import a server without the games whose channels the bot cannot see`;

async function main(): Promise<boolean> {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      server: { type: 'string' },
      apply: { type: 'boolean', default: false },
      hold: { type: 'boolean', default: false },
      'leave-out-unseen': { type: 'boolean', default: false },
    },
  });
  if (!values.from) {
    console.error(USAGE);
    return false;
  }
  const config = loadConfig();
  const { db, close } = createDatabase({ connectionString: config.databaseUrl });
  try {
    return await runImport({
      db,
      reader: createReader(config.discordToken),
      folder: values.from,
      ...(values.server ? { guildId: values.server } : {}),
      apply: values.apply,
      hold: values.hold,
      leaveOutUnseen: values['leave-out-unseen'],
      overwriteSeed: config.selfHosted,
      fleet: config.fleet,
      print: (text) => console.log(text),
    });
  } finally {
    await close();
  }
}

main().then(
  // Explicitly, because the Discord client keeps timers.
  (ok) => process.exit(ok ? 0 : 1),
  (err: unknown) => {
    // Never the whole error, which can hold a request with its token.
    console.error(err instanceof ConfigError || err instanceof Error ? err.message : 'It failed.');
    process.exit(1);
  },
);

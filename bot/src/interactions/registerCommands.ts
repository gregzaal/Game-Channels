import type { Logger } from '@game-channels/core';
import {
  Routes,
  type REST,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';

/**
 * Replaces the bot's whole command list on Discord with `commands`.
 *
 * With a test server, commands go to that server alone, where changes show at once.
 */
export async function registerCommands(options: {
  rest: Pick<REST, 'put'>;
  clientId: string;
  commands: RESTPostAPIChatInputApplicationCommandsJSONBody[];
  testGuildId?: string | undefined;
  logger: Logger;
}): Promise<void> {
  const { rest, clientId, commands, testGuildId, logger } = options;
  const route = testGuildId
    ? Routes.applicationGuildCommands(clientId, testGuildId)
    : Routes.applicationCommands(clientId);
  await rest.put(route, { body: commands });
  logger.info(
    { count: commands.length, testServerOnly: Boolean(testGuildId) },
    'commands registered',
  );
}

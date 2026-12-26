import type { Logger } from '@game-channels/core';
import {
  Routes,
  type REST,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import { z } from 'zod';

interface Target {
  clientId: string;
  /** Commands go to this server alone, where changes show at once. */
  testGuildId?: string | undefined;
}

const registered = z.array(z.object({ id: z.string(), name: z.string() }));
const routeFor = ({ clientId, testGuildId }: Target) =>
  testGuildId
    ? Routes.applicationGuildCommands(clientId, testGuildId)
    : Routes.applicationCommands(clientId);
const byName = (answer: unknown): Map<string, string> =>
  new Map(registered.parse(answer).map((c) => [c.name, c.id]));

/** Replaces the bot's whole command list on Discord. Returns each command's ID by name. */
export async function registerCommands(
  options: Target & {
    rest: Pick<REST, 'put'>;
    commands: RESTPostAPIChatInputApplicationCommandsJSONBody[];
    logger: Logger;
  },
): Promise<Map<string, string>> {
  const { rest, commands, testGuildId, logger } = options;
  const answer = await rest.put(routeFor(options), { body: commands });
  logger.info(
    { count: commands.length, testServerOnly: Boolean(testGuildId) },
    'commands registered',
  );
  return byName(answer);
}

/** The same IDs, for an instance that leaves registering to another one. */
export async function readCommandIds(
  options: Target & { rest: Pick<REST, 'get'> },
): Promise<Map<string, string>> {
  return byName(await options.rest.get(routeFor(options)));
}

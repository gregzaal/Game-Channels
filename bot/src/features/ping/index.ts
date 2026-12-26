import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import type { Feature } from '../../interactions/router.js';
import { VERSION } from '../../version.js';

export interface PingDeps {
  /** The slowest shard's heartbeat round trip, or a negative number before the first one. */
  gatewayPingMs: () => number;
}

export function pingFeature(deps: PingDeps): Feature {
  return {
    name: 'ping',
    commands: [
      {
        definition: new SlashCommandBuilder()
          .setName('ping')
          .setDescription('Check that Game Channels is running')
          .setContexts(InteractionContextType.Guild)
          .toJSON(),
        run: async ({ respond }) => {
          const ping = deps.gatewayPingMs();
          const speed = ping >= 0 ? ` Connection to Discord: ${Math.round(ping)} ms.` : '';
          await respond.reply({ content: `Game Channels ${VERSION} is running.${speed}` });
        },
      },
    ],
  };
}

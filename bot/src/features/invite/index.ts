import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { inviteUrl } from '../../discord/permissions.js';
import type { Feature } from '../../interactions/router.js';

export function inviteFeature({ clientId }: { clientId: string }): Feature {
  return {
    name: 'invite',
    commands: [
      {
        definition: new SlashCommandBuilder()
          .setName('invite')
          .setDescription('Get a link to add Game Channels to another server')
          .setContexts(InteractionContextType.Guild)
          .toJSON(),
        run: ({ respond }) =>
          respond.reply({
            content: `[Add Game Channels to a server](${inviteUrl(clientId)}). You need the Manage Server permission there.`,
          }),
      },
    ],
  };
}

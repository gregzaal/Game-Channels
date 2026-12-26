/** `/addgame`, and "Add a game" on the dashboard. */
import {
  cleanGameName,
  normaliseGameName,
  type Catalogue,
  type CatalogueGame,
} from '@game-channels/core';
import {
  ChannelType,
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import type { RepliableInteraction } from '../../interactions/responder.js';
import {
  UserFacingError,
  type CommandHandler,
  type Feature,
  type HandlerContext,
} from '../../interactions/router.js';
import { message, text, type MessageView } from '../../ui/components.js';
import { addGameModal, parseAddGame } from '../../ui/modals/addGame.js';
import { OUT_OF_DATE, snowflake } from '../../ui/modals/shared.js';
import { adoptChannelView } from '../../ui/views/setup.js';
import { channel, mdName, plainName, plural } from '../../ui/text.js';
import type { GamesService } from '../games/service.js';

export interface AddGameDeps {
  games: Pick<GamesService, 'status' | 'addGame' | 'game' | 'checkChannel'>;
  catalogue: Pick<Catalogue, 'search' | 'byName' | 'observe' | 'get'>;
  /** See `manage/ready.ts`. Existing roles need it. */
  managing: boolean;
}

const say = (content: string): MessageView => message([text(content)]);

const refusal = (refused: { result: string; reason?: string }): string =>
  refused.reason ?? 'I cannot use that channel. It may belong to another game.';

export function addGameParts(deps: AddGameDeps): {
  command: CommandHandler;
  buttons: NonNullable<Feature['buttons']>;
  modals: NonNullable<Feature['modals']>;
} {
  const { games, catalogue } = deps;

  /** Finds the game, then adds it, or first asks about an existing channel. */
  const start = async <I extends RepliableInteraction>(
    ctx: HandlerContext<I>,
    input: { name: string; channelId: string | null; roleId?: string | null },
  ): Promise<void> => {
    if ((await games.status(ctx.guildId)).state === 'new') {
      throw new UserFacingError('I am not switched on here yet. Run /setup first.');
    }
    const typed = cleanGameName(input.name);
    const normName = typed && normaliseGameName(typed);
    if (!typed || !normName) throw new UserFacingError('Enter the name of a game.');
    if (!catalogue.byName(normName))
      await catalogue.observe([{ normName, name: typed, applicationId: null }]);
    const known = catalogue.byName(normName);
    if (!known) throw new Error('The catalogue did not take a new game');
    if (input.channelId) {
      // Here as well as when adding it, so nobody agrees to something that is then refused.
      const check = await games.checkChannel(ctx.guildId, input.channelId);
      if (check.result !== 'ok') throw new UserFacingError(refusal(check));
      return ctx.respond.reply(adoptChannelView({ channelId: input.channelId, game: known }));
    }
    await add(ctx, known, input);
  };

  const add = async <I extends RepliableInteraction>(
    { guildId, respond, logger }: HandlerContext<I>,
    known: CatalogueGame,
    input: { channelId: string | null; roleId?: string | null },
  ): Promise<void> => {
    const name = mdName(known.name);
    const result = await games.addGame({
      guildId,
      catalogueId: known.id,
      name: known.name,
      channelId: input.channelId,
      roleId: input.roleId ?? null,
      onDone: (outcome) => {
        const content = !outcome.ok
          ? `I could not make a channel for **${name}**. /setup says why.`
          : outcome.members
            ? `${channel(outcome.game.channelId)} is ready, with ${plural(outcome.members, 'member')} in it.`
            : `${channel(outcome.game.channelId)} is ready. People are added when they play it, or join it themselves.`;
        respond
          .reply(say(content))
          .catch((err: unknown) => logger.debug({ err }, 'could not say that a channel is ready'));
      },
    });
    switch (result.result) {
      case 'channel_unusable':
      case 'channel_protected':
      case 'role_unusable':
        return respond.reply(say(refusal(result)));
      case 'exists': {
        const archived = (await games.game(guildId, result.game.id))?.archived;
        return respond.reply(
          say(
            archived
              ? `**${name}** is archived in ${channel(result.game.channelId)}. It comes back by itself when enough people play it${deps.managing ? ', or with /managegame' : ''}.`
              : `**${name}** already has a channel: ${channel(result.game.channelId)}.`,
          ),
        );
      }
      case 'started':
        return respond.reply(
          say(
            `${input.channelId ? `Setting up ${channel(input.channelId)}` : 'Making a channel'} for **${name}**.${
              known.kind === 'unknown'
                ? '\n-# I do not know this game yet. If its name is not spelled as Discord shows it, I can not see who plays it.'
                : ''
            }`,
          ),
        );
    }
  };

  return {
    command: {
      definition: new SlashCommandBuilder()
        .setName('addgame')
        .setDescription('Give a game a channel')
        .setContexts(InteractionContextType.Guild)
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
        .addStringOption((option) =>
          option
            .setName('game')
            .setDescription("Its name, as Discord shows it under a member's name")
            .setMaxLength(100)
            .setRequired(true)
            .setAutocomplete(true),
        )
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Use this channel instead of making one. Only its players will see it')
            .addChannelTypes(ChannelType.GuildText),
        )
        .toJSON(),
      autocomplete: async (interaction) => {
        const found = catalogue.search(interaction.options.getFocused(), 25);
        await interaction.respond(
          found.map(({ name }) => ({ name: plainName(name), value: plainName(name) })),
        );
      },
      run: async (ctx) =>
        start(ctx, {
          name: ctx.interaction.options.getString('game', true),
          channelId: ctx.interaction.options.getChannel('channel')?.id ?? null,
        }),
    },
    buttons: {
      add: {
        immediate: true,
        run: async ({ interaction }) =>
          interaction.showModal(addGameModal({ role: deps.managing })),
      },
      adopt: {
        run: async (ctx) => {
          const channelId = snowflake.safeParse(ctx.args[0]);
          const known = catalogue.get(Number(ctx.args[1]));
          if (!channelId.success || !known) throw new UserFacingError(OUT_OF_DATE);
          await add(ctx, known, { channelId: channelId.data });
        },
      },
      dismiss: { run: ({ respond }) => respond.dismiss() },
    },
    modals: {
      'save-add': {
        run: async (ctx) => {
          const parsed = parseAddGame(ctx.interaction.fields.fields);
          if (!parsed.ok) throw new UserFacingError(parsed.message);
          await start(ctx, parsed.value);
        },
      },
    },
  };
}

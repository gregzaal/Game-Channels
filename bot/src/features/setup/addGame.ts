/** `/addgame`, and "Add a game" on the dashboard. */
import {
  cleanGameName,
  normaliseGameName,
  type Catalogue,
  type CatalogueGame,
} from '@game-channels/core';
import { ChannelType, InteractionContextType, SlashCommandBuilder } from 'discord.js';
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
import { addedView, askView, type AskAnswer } from '../../ui/views/requests.js';
import { adoptChannelView } from '../../ui/views/setup.js';
import { channel, mdName, plainName } from '../../ui/text.js';
import type { GamesService } from '../games/service.js';
import { ADD_GAME_RULE, type CardPermissions } from '../manage/permissions.js';

export interface AddGameDeps {
  games: Pick<GamesService, 'status' | 'addGame' | 'game' | 'checkChannel' | 'ask' | 'cannotAsk'>;
  catalogue: Pick<Catalogue, 'search' | 'byName' | 'observe' | 'get'>;
  /** Who may create a channel. Everyone else asks for one. */
  permissions: Pick<CardPermissions, 'allows'>;
  /** See `manage/ready.ts`. Existing roles need it. */
  managing: boolean;
}

const say = (content: string): MessageView => message([text(content)]);

const refusal = (refused: { result: string; reason?: string }): string =>
  refused.reason ?? 'That channel cannot be used. It may belong to another game.';

export function addGameParts(deps: AddGameDeps): {
  command: CommandHandler;
  buttons: NonNullable<Feature['buttons']>;
  modals: NonNullable<Feature['modals']>;
} {
  const { games, catalogue } = deps;

  const nameOf = (raw: string): { name: string; normName: string } => {
    const name = cleanGameName(raw);
    const normName = name && normaliseGameName(name);
    if (!name || !normName) throw new UserFacingError('Enter the name of a game.');
    return { name, normName };
  };

  const gameCalled = async ({ name, normName }: ReturnType<typeof nameOf>) => {
    if (!catalogue.byName(normName))
      await catalogue.observe([{ normName, name, applicationId: null }]);
    const known = catalogue.byName(normName);
    if (!known) throw new Error('The catalogue did not take a new game');
    return known;
  };

  /** Asks the admins for a channel. Whatever is refused leaves nothing behind. */
  const ask = async <I extends RepliableInteraction>(
    { guildId, interaction, respond }: HandlerContext<I>,
    input: { name: string; channelId: string | null },
  ): Promise<void> => {
    const typed = nameOf(input.name);
    const known = catalogue.byName(typed.normName);
    const name = known?.name ?? typed.name;
    const who = { guildId, userId: interaction.user.id };
    if (input.channelId) return respond.reply(askView({ kind: 'pick', name }));
    // Before a name nobody has heard of gets into the catalogue.
    const no = known ? null : await games.cannotAsk(who);
    const { id } = known ?? (no ? { id: 0 } : await gameCalled(typed));
    const { result, ...rest } = no ?? (await games.ask(who, { catalogueId: id, name }));
    await respond.reply(askView({ kind: result, name, ...rest } as AskAnswer));
  };

  /** Finds the game, then adds it, or first asks about an existing channel. */
  const start = async <I extends RepliableInteraction>(
    ctx: HandlerContext<I>,
    input: { name: string; channelId: string | null; roleId?: string | null },
  ): Promise<void> => {
    if ((await games.status(ctx.guildId)).state === 'new') {
      throw new UserFacingError('Game Channels is not switched on here yet. Run /setup first.');
    }
    const known = await gameCalled(nameOf(input.name));
    if (input.channelId) {
      // Here as well as when adding it, so nobody agrees to something that is then refused.
      const check = await games.checkChannel(ctx.guildId, input.channelId);
      if (check.result !== 'ok') throw new UserFacingError(refusal(check));
      return ctx.respond.reply(adoptChannelView({ channelId: input.channelId, game: known }));
    }
    await add(ctx, known, input);
  };

  const add = async <I extends RepliableInteraction>(
    { guildId, interaction, respond, logger }: HandlerContext<I>,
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
      byUserId: interaction.user.id,
      onDone: (outcome) => {
        const view = outcome.ok
          ? addedView(outcome.game, outcome.isIn)
          : say(`The channel for **${name}** could not be made. /setup says why.`);
        respond
          .reply(view)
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
        if (!archived) {
          const kind = result.isIn ? 'in' : 'exists';
          return respond.reply(askView({ kind, name: known.name, game: result.game }));
        }
        return respond.reply(
          say(
            `**${name}** is archived in ${channel(result.game.channelId)}, so it can not use another channel. Run /addgame without one to bring it back.`,
          ),
        );
      }
      case 'started':
        return respond.reply(
          say(
            `${input.channelId ? `Setting up ${channel(input.channelId)}` : result.restoring ? 'Bringing back the channel' : 'Making a channel'} for **${name}**.${
              known.kind === 'unknown'
                ? '\n-# This game is not known yet. If its name is not spelled as Discord shows it, nobody can be seen playing it.'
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
        .setDescription('Give a game a channel, or ask the admins for one')
        .setContexts(InteractionContextType.Guild)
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
            .setDescription('Admins only: use this one. Only its players will see it afterwards')
            .addChannelTypes(ChannelType.GuildText),
        )
        .toJSON(),
      autocomplete: async (interaction) => {
        const found = catalogue.search(interaction.options.getFocused(), 25);
        await interaction.respond(
          found.map(({ name }) => ({ name: plainName(name), value: plainName(name) })),
        );
      },
      run: async (ctx) => {
        const input = {
          name: ctx.interaction.options.getString('game', true),
          channelId: ctx.interaction.options.getChannel('channel')?.id ?? null,
        };
        const isAdmin = await deps.permissions.allows(ctx.interaction, ctx.guildId, ADD_GAME_RULE);
        await (isAdmin ? start : ask)(ctx, input);
      },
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

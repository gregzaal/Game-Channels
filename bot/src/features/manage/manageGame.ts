/** `/managegame`, its card and its forms. */
import {
  ApplicationCommandOptionType,
  InteractionContextType,
  PermissionFlagsBits,
  type AutocompleteInteraction,
  type ButtonInteraction,
} from 'discord.js';
import type {
  CommandHandler,
  Feature,
  Handler,
  HandlerContext,
} from '../../interactions/router.js';
import { deleteModal, parseDelete } from '../../ui/modals/delete.js';
import { editGameModal, parseEditGame } from '../../ui/modals/editGame.js';
import { mergeModal, parseMerge } from '../../ui/modals/merge.js';
import { ids } from '../../ui/ids.js';
import { plainName } from '../../ui/text.js';
import { existingCopy, reopenAskView } from '../../ui/views/existing.js';
import { manageCopy, manageDoneView, manageGameView } from '../../ui/views/manageGame.js';
import type { MessageView } from '../../ui/components.js';
import { PANEL_RULE } from './permissions.js';
import { GONE, guardAll, idFrom, say, type ManageDeps } from './shared.js';
import type { Done, ManagedGame } from './types.js';

const NAME_TAKEN = 'Another game already uses one of those names.';
const CHANNEL_UNUSABLE = 'That channel cannot be used. It may belong to another game.';
const TOO_LATE = 'It is too late to undo that.';

/** The management card, or null if the game has gone. */
export async function panel(
  deps: ManageDeps,
  guildId: string,
  gameId: number,
): Promise<MessageView | null> {
  const game = await deps.service.gameDetail(guildId, gameId);
  if (!game) return null;
  const { roleId, launcherOf, channelName: _, ...rest } = game;
  return manageGameView(
    { game: { ...rest, ...(roleId ? { roleId } : {}) }, ...(launcherOf ? { launcherOf } : {}) },
    { plain: (await deps.plain?.()) ?? false },
  );
}

export function manageFeature(deps: ManageDeps): Feature {
  const { service } = deps;

  const showPanel = async (
    { guildId, respond }: HandlerContext<ButtonInteraction>,
    gameId: number,
  ): Promise<void> => respond.update((await panel(deps, guildId, gameId)) ?? say(GONE));

  const button = (
    run: (ctx: HandlerContext<ButtonInteraction>, gameId: number) => Promise<void>,
  ): Handler<ButtonInteraction> => ({ run: (ctx) => run(ctx, idFrom(ctx.args[0])) });

  /** Opens a form, which has to be the first answer. */
  const form = (
    run: (ctx: HandlerContext<ButtonInteraction>, gameId: number) => Promise<void>,
  ): Handler<ButtonInteraction> => ({ ...button(run), immediate: true });

  /** Archive, restore and stop tracking, which answer the same way. */
  const act = (
    change: (guildId: string, gameId: number, userId: string) => Promise<Done>,
    done: (name: string) => string,
    already: string,
  ): Handler<ButtonInteraction> =>
    button(async ({ guildId, interaction, respond }, id) => {
      const result = await change(guildId, id, interaction.user.id);
      if (result.result === 'unknown_game') return respond.reply(say(GONE));
      // Leaves the message alone, so that a second press doesn't take away Undo.
      if (result.result === 'already') return respond.reply(say(already));
      await respond.update(manageDoneView({ text: done(result.name), undoGameId: id }));
    });

  const command: CommandHandler = {
    definition: {
      name: 'managegame',
      description: 'Edit, merge, archive or delete a game',
      default_member_permissions: String(PermissionFlagsBits.ManageChannels),
      contexts: [InteractionContextType.Guild],
      options: [
        {
          type: ApplicationCommandOptionType.String,
          name: 'game',
          description: 'Which game',
          required: true,
          autocomplete: true,
        },
      ],
    },
    autocomplete: async (interaction: AutocompleteInteraction, guildId: string) => {
      const typed = interaction.options.getFocused().toLowerCase();
      const games = await service.listGames(guildId);
      await interaction.respond(
        games
          .filter((g) => g.name.toLowerCase().includes(typed))
          .sort((a, b) => a.name.localeCompare(b.name, 'en'))
          .slice(0, 25)
          .map((g: ManagedGame) => ({
            name: plainName(g.archived ? `${g.name} (archived)` : g.name, 100),
            value: String(g.id),
          })),
      );
    },
    run: async ({ guildId, interaction, respond }) => {
      // Someone can send what they typed without picking a suggestion.
      const typed = interaction.options.getString('game', true).trim().toLowerCase();
      const games = await service.listGames(guildId);
      const game =
        games.find((g) => String(g.id) === typed) ??
        games.find((g) => g.name.toLowerCase() === typed);
      await respond.reply((game && (await panel(deps, guildId, game.id))) || say(GONE));
    },
  };

  return {
    name: 'mg',
    commands: [command],
    buttons: guardAll(
      deps,
      {
        open: button(async ({ guildId, respond }, id) =>
          respond.reply((await panel(deps, guildId, id)) ?? say(GONE)),
        ),
        reopen: button(async ({ guildId, respond }, id) => {
          const game = await service.gameDetail(guildId, id);
          await respond.reply(
            game?.canReopen ? reopenAskView(game) : say(existingCopy.cannotReopen),
          );
        }),
        'reopen-yes': button(async ({ guildId, respond }, id) => {
          const done = await service.reopen(guildId, id);
          await respond.update(
            say(done ? existingCopy.reopening(done.channelId) : existingCopy.cannotReopen),
          );
        }),
        'keep-place': button(async (ctx, id) => {
          await service.placeKept(ctx.guildId, id, true);
          await showPanel(ctx, id);
        }),
        'sort-place': button(async (ctx, id) => {
          await service.placeKept(ctx.guildId, id, false);
          await showPanel(ctx, id);
        }),
        archive: act(
          (g, id, u) => service.archive(g, id, u),
          manageCopy.archiving,
          'That game is already archived.',
        ),
        restore: act(
          (g, id, u) => service.restore(g, id, u),
          manageCopy.restoring,
          'That game is already back.',
        ),
        ignore: act(
          (g, id, u) => service.ignore(g, id, u),
          manageCopy.stopped,
          'Managing that game had already stopped.',
        ),
        undo: button(async (ctx, id) => {
          const { guildId, interaction, respond } = ctx;
          const result = await service.undoManage(guildId, id, interaction.user.id);
          if (result.result === 'too_late') {
            return respond.reply(say(result.why ? manageCopy.namesGone(result.name) : TOO_LATE));
          }
          await showPanel(ctx, id);
        }),
        merge: form(async ({ guildId, interaction, respond }, id) => {
          const [game, games] = await Promise.all([
            service.gameDetail(guildId, id),
            service.listGames(guildId),
          ]);
          if (!game) return respond.reply(say(GONE));
          const others = games.filter((g) => g.id !== id && !g.archived);
          const into = others.find((g) => g.name === game.launcherOf?.name);
          const modal = mergeModal({
            customId: ids.mg.saveMerge(id),
            name: game.name,
            others,
            channelName: game.channelName,
            ...(into ? { intoId: into.id } : {}),
          });
          if (!modal) return respond.reply(say('There is no other game to merge it into.'));
          await interaction.showModal(modal);
        }),
        edit: form(async ({ guildId, interaction, respond }, id) => {
          const game = await service.gameDetail(guildId, id);
          if (!game) return respond.reply(say(GONE));
          await interaction.showModal(
            editGameModal({ ...game, channelId: game.thread ? null : game.channelId }),
          );
        }),
        delete: form(async ({ guildId, interaction, respond }, id) => {
          const game = await service.gameDetail(guildId, id);
          if (!game) return respond.reply(say(GONE));
          await interaction.showModal(deleteModal({ ...game, hasRole: game.roleId !== null }));
        }),
      },
      PANEL_RULE,
    ),
    modals: guardAll(
      deps,
      {
        'save-merge': {
          run: async ({ guildId, interaction, args, respond }) => {
            const id = idFrom(args[0]);
            const parsed = parseMerge(interaction.fields.fields);
            if (!parsed.ok) return respond.reply(say(parsed.message));
            const { into } = parsed.value;
            if (into === id) return respond.reply(say('Choose a different game.'));
            const old = parsed.value.old ?? 'archive';
            const result = await service.merge(guildId, id, into, old, interaction.user.id);
            if (result.result === 'unknown_game') return respond.reply(say(GONE));
            if (result.result === 'no_room') {
              const { people, room } = result;
              return respond.reply(say(manageCopy.noRoom(result.into.channelId, people, room)));
            }
            await respond.update(
              manageDoneView({
                text: manageCopy.merging(
                  result.into.channelId,
                  result.moved,
                  result.fromName,
                  result.intoName,
                  old,
                ),
                // A deleted channel can't be brought back.
                ...(old === 'archive' ? { undoGameId: id } : {}),
              }),
            );
          },
        },
        'save-edit': {
          run: async ({ guildId, interaction, args, respond }) => {
            const id = idFrom(args[0]);
            const parsed = parseEditGame(interaction.fields.fields);
            if (!parsed.ok) return respond.reply(say(parsed.message));
            const { name, names, channelId } = parsed.value;
            // The schema turns an unusable name into null.
            if (!name) return respond.reply(say('A display name is needed.'));
            const result = await service.editGame(guildId, id, {
              name,
              matchNames: names,
              channelId,
            });
            if (result === 'unknown_game') return respond.reply(say(GONE));
            if (result === 'name_taken') return respond.reply(say(NAME_TAKEN));
            if (result === 'channel_unusable') return respond.reply(say(CHANNEL_UNUSABLE));
            await respond.update((await panel(deps, guildId, id)) ?? say(GONE));
          },
        },
        'save-delete': {
          run: async ({ guildId, interaction, args, respond }) => {
            const id = idFrom(args[0]);
            const parsed = parseDelete(interaction.fields.fields);
            if (!parsed.ok) return respond.reply(say(parsed.message));
            const result = await service.deleteGame(guildId, id, interaction.user.id);
            if (result.result === 'unknown_game') return respond.reply(say(GONE));
            await respond.update(manageDoneView({ text: manageCopy.deleting(result.channelName) }));
          },
        },
      },
      PANEL_RULE,
    ),
  };
}

/** The buttons on the public cards: suggestions, the quiet report and problems. */
import type { ButtonInteraction } from 'discord.js';
import type { Feature, Handler, HandlerContext } from '../../interactions/router.js';
import { mergeModal, parseMerge } from '../../ui/modals/merge.js';
import { ids } from '../../ui/ids.js';
import { mdName, user } from '../../ui/text.js';
import {
  deleteNoticeView,
  noteView,
  quietReportView,
  suggestCopy,
  suggestDoneView,
} from '../../ui/views/updates.js';
import { manageCopy } from '../../ui/views/manageGame.js';
import { requestCopy, requestView } from '../../ui/views/requests.js';
import { guardAll, idFrom, say, type ManageDeps } from './shared.js';
import type { GameRef } from '../games/service.js';
import type { SuggestionResult } from './types.js';

const ANSWERED = 'Someone has already answered this.';

type Press = (ctx: HandlerContext<ButtonInteraction>, updateId: number) => Promise<void>;

const button = (run: Press): Handler<ButtonInteraction> => ({
  run: (ctx) => run(ctx, idFrom(ctx.args[0])),
});

/** The card as it looks once a suggestion is answered. */
function answered(
  updateId: number,
  result: Exclude<SuggestionResult, { result: 'already_resolved' | 'failed' | 'no_room' }>,
  userId: string,
) {
  const done = (content: string, undo: boolean, manageGameId?: number) =>
    suggestDoneView({
      updateId,
      text: content,
      undo,
      ...(manageGameId === undefined ? {} : { manageGameId }),
    });
  const { name } = result;
  switch (result.result) {
    case 'started': {
      const { gameId, asked, restored, channelId } = result;
      // With people who asked, they are added and told, and that can't be taken back.
      if (asked === 0) return done(suggestCopy.creating(name, userId), true, gameId);
      return done(
        channelId
          ? requestCopy.ready(channelId, restored, userId, asked)
          : requestCopy.making(name, restored, userId),
        false,
        gameId,
      );
    }
    case 'later': {
      const { refused, returnsAt, askAgainAt } = result;
      return done(
        refused.length > 0
          ? requestCopy.later(name, userId, refused, returnsAt)
          : suggestCopy.later(name, userId, askAgainAt),
        true,
      );
    }
    case 'never':
      return done((result.asked > 0 ? requestCopy : suggestCopy).never(name, userId), true);
    case 'merged': {
      const { intoName, intoId, channelId, asked } = result;
      if (asked === 0) return done(suggestCopy.merged(name, intoName, userId), true);
      return done(requestCopy.merged(name, intoName, channelId, userId, asked), false, intoId);
    }
  }
}

const noRoom = ({ into, people, room }: { into: GameRef; people: number; room: number }): string =>
  manageCopy.noRoom(into.channelId, people, room);

const failed = (name: string): string =>
  `That could not be done for **${mdName(name)}** just now. Try again in a moment.`;

export function cardFeatures(deps: ManageDeps): Feature[] {
  const { service } = deps;

  const resolve = (action: 'create' | 'later' | 'never'): Handler<ButtonInteraction> =>
    button(async ({ guildId, interaction, respond }, updateId) => {
      const userId = interaction.user.id;
      const result = await service.resolveSuggestion(guildId, updateId, { action }, userId);
      // The card already says what the other person chose.
      if (result.result === 'already_resolved') return respond.reply(say(ANSWERED));
      if (result.result === 'failed') return respond.reply(say(failed(result.name)));
      if (result.result === 'no_room') return respond.reply(say(noRoom(result)));
      await respond.update(answered(updateId, result, userId));
    });

  const sug: Feature = {
    name: 'sug',
    buttons: guardAll(deps, {
      create: resolve('create'),
      later: resolve('later'),
      never: resolve('never'),
      merge: {
        immediate: true,
        ...button(async ({ guildId, interaction, respond }, updateId) => {
          const [card, games] = await Promise.all([
            service.suggestion(guildId, updateId),
            service.listGames(guildId),
          ]);
          if (!card?.open) return respond.reply(say(ANSWERED));
          const modal = mergeModal({
            customId: ids.sug.saveMerge(updateId),
            name: card.name,
            others: games.filter((g) => !g.archived),
          });
          if (!modal) return respond.reply(say('There is no game to add it to.'));
          await interaction.showModal(modal);
        }),
      },
      undo: button(async ({ guildId, interaction, respond }, updateId) => {
        const result = await service.undoSuggestion(guildId, updateId, interaction.user.id);
        const card = await service.suggestion(guildId, updateId);
        if (result.result === 'too_late' || !card?.open) {
          return respond.reply(say('It is too late to undo that.'));
        }
        await respond.update(requestView(card, { plain: (await deps.plain?.()) ?? false }));
      }),
    }),
    modals: guardAll(deps, {
      'save-merge': {
        run: async ({ guildId, interaction, args, respond }) => {
          const updateId = idFrom(args[0]);
          const parsed = parseMerge(interaction.fields.fields);
          if (!parsed.ok) return respond.reply(say(parsed.message));
          const userId = interaction.user.id;
          const result = await service.resolveSuggestion(
            guildId,
            updateId,
            { action: 'merge', intoId: parsed.value.into },
            userId,
          );
          if (result.result === 'already_resolved') return respond.reply(say(ANSWERED));
          if (result.result === 'failed') return respond.reply(say(failed(result.name)));
          if (result.result === 'no_room') return respond.reply(say(noRoom(result)));
          await respond.update(answered(updateId, result, userId));
        },
      },
    }),
  };

  const back = async (
    { guildId, interaction, respond }: HandlerContext<ButtonInteraction>,
    updateId: number,
    games: number[] | 'all',
  ): Promise<void> => {
    const report = await service.reportBack(guildId, updateId, games, interaction.user.id);
    if (!report) return respond.reply(say('This report is out of date. Use /managegame.'));
    await respond.update(quietReportView({ ...report, updateId }));
  };

  const quiet: Feature = {
    name: 'quiet',
    selects: guardAll(deps, {
      back: {
        run: async (ctx) => {
          const { interaction } = ctx;
          if (!interaction.isStringSelectMenu()) return;
          const chosen = interaction.values.map(idFrom);
          await back(
            ctx as unknown as HandlerContext<ButtonInteraction>,
            idFrom(ctx.args[0]),
            chosen,
          );
        },
      },
    }),
    buttons: guardAll(deps, { undo: button((ctx, updateId) => back(ctx, updateId, 'all')) }),
  };

  const removed = (choice: 'recreate' | 'stop'): Handler<ButtonInteraction> =>
    button(async ({ guildId, interaction, respond }, updateId) => {
      const byUserId = interaction.user.id;
      const result = await service.resolveRemoved({ guildId, updateId, choice, byUserId });
      if (result.result === 'already_resolved') return respond.reply(say(ANSWERED));
      const name = `**${mdName(result.name)}**`;
      const content =
        result.result === 'started'
          ? `${name} is getting a new channel.`
          : `${name} is not managed any more.`;
      await respond.update(noteView({ text: `${content} Chosen by ${user(byUserId)}.` }));
    });

  const problem: Feature = {
    name: 'problem',
    buttons: guardAll(deps, { recreate: removed('recreate'), stop: removed('stop') }),
  };

  const keep = async (
    { guildId, interaction, respond }: HandlerContext<ButtonInteraction>,
    updateId: number,
    games: number[] | 'all',
  ): Promise<void> => {
    const notice = await service.keepArchives(guildId, updateId, games, interaction.user.id);
    if (!notice) return respond.reply(say('This notice is out of date.'));
    await respond.update(deleteNoticeView({ ...notice, updateId }));
  };

  const purge: Feature = {
    name: 'purge',
    selects: guardAll(deps, {
      keep: {
        run: async (ctx) => {
          const { interaction } = ctx;
          if (!interaction.isStringSelectMenu()) return;
          const chosen = interaction.values.map(idFrom);
          await keep(
            ctx as unknown as HandlerContext<ButtonInteraction>,
            idFrom(ctx.args[0]),
            chosen,
          );
        },
      },
    }),
    buttons: guardAll(deps, { 'keep-all': button((ctx, updateId) => keep(ctx, updateId, 'all')) }),
  };

  return [sug, quiet, problem, purge];
}

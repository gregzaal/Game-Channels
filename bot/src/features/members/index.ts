/** `/games`, `/join`, `/leave` and `/dont-track-me`, and the Leave button inside a game's channel. */
import { cleanGameName, searchByName, type Found } from '@game-channels/core';
import {
  InteractionContextType,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ButtonInteraction,
} from 'discord.js';
import type { Feature, Handler, HandlerContext } from '../../interactions/router.js';
import type { RepliableInteraction } from '../../interactions/responder.js';
import { message, text, type MessageView } from '../../ui/components.js';
import { databaseId, OUT_OF_DATE } from '../../ui/modals/shared.js';
import { plainName } from '../../ui/text.js';
import { askView, noGameView } from '../../ui/views/requests.js';
import {
  joinResultView,
  leaveAskView,
  leaveResultView,
  notTrackedView,
} from '../../ui/views/members.js';
import { loadMyGames } from '../directory/handlers.js';
import type { GamesService, GameSummary, Person } from '../games/service.js';
import { ADD_GAME_RULE, type CardPermissions } from '../manage/permissions.js';

export interface MembersDeps {
  service: Pick<
    GamesService,
    'join' | 'leave' | 'games' | 'game' | 'myGames' | 'setAutoAdd' | 'onChanged'
  >;
  /** Who may create a channel, for what `/join` says about a game without one. */
  permissions: Pick<CardPermissions, 'allows'>;
  directoryChannelId: (guildId: string) => Promise<string | undefined>;
  privacyUrl: string;
  now?: () => number;
}

const GONE = 'That game is not here any more.';
const SUGGESTIONS = 25;
const KEEP_MS = 30_000;
const MAX_KEPT = 500;

/** What a suggestion sends, so that it can't be mistaken for a typed name such as "2048". */
const valueOf = (id: number): string => `id:${id}`;

/** The game a command's text means: a picked suggestion, or the only name it fits. */
export function gameNamed<G extends { id: number; name: string }>(
  typed: string,
  games: readonly G[],
): G | undefined {
  const picked = /^id:(\d+)$/.exec(typed)?.[1];
  if (picked) return games.find((g) => g.id === Number(picked));
  const [first, second]: (Found<G> | undefined)[] = searchByName(typed, games, (g) => g.name);
  if (!first || (second && (first.match > 0 || second.match === 0))) return undefined;
  return first.item;
}

const say = (content: string): MessageView => message([text(content)]);

export function memberFeatures(deps: MembersDeps): { features: Feature[]; stop: () => void } {
  const { service } = deps;

  /** For suggestions, which are asked for on every key press. */
  const kept = new Map<string, { at: number; games: Promise<GameSummary[]> }>();
  const stop = service.onChanged((guildId) => void kept.delete(guildId));
  const popular = (guildId: string): Promise<GameSummary[]> => {
    const now = deps.now?.() ?? Date.now();
    const known = kept.get(guildId);
    if (known && now - known.at < KEEP_MS) return known.games;
    if (kept.size >= MAX_KEPT) kept.clear();
    const games = service
      .games(guildId)
      .then((all) =>
        [...all].sort((a, b) => b.week - a.week || a.name.localeCompare(b.name, 'en')),
      );
    const entry = { at: now, games };
    kept.set(guildId, entry);
    games.catch(() => {
      if (kept.get(guildId) === entry) kept.delete(guildId);
    });
    return games;
  };

  const suggest = (
    interaction: AutocompleteInteraction,
    games: readonly { id: number; name: string }[],
  ): Promise<void> =>
    interaction.respond(
      searchByName(interaction.options.getFocused(), games, (g) => g.name)
        .slice(0, SUGGESTIONS)
        .map(({ item }) => ({ name: plainName(item.name), value: valueOf(item.id) })),
    );

  const person = (ctx: { guildId: string; interaction: RepliableInteraction }): Person => ({
    guildId: ctx.guildId,
    userId: ctx.interaction.user.id,
  });

  /** The reply would vanish along with the channel, so this comes first. */
  const ask = async (who: Person, gameId: number): Promise<MessageView> => {
    const [game, mine] = await Promise.all([
      service.game(who.guildId, gameId),
      service.myGames(who),
    ]);
    if (!game?.channelId) return leaveResultView({ result: 'unknown_game' });
    if (!mine.games.some((g) => g.id === gameId))
      return leaveResultView({ result: 'not_in', game });
    return leaveAskView({
      game: { id: game.id, name: game.name, channelId: game.channelId, thread: game.thread },
      directoryChannelId: await deps.directoryChannelId(who.guildId),
    });
  };

  const onGame = (
    run: (ctx: HandlerContext<ButtonInteraction>, id: number) => Promise<void>,
  ): Handler<ButtonInteraction> => ({
    run: async (ctx) => {
      const id = databaseId.safeParse(ctx.args[0]);
      if (!id.success) return ctx.respond.reply(say(OUT_OF_DATE));
      await run(ctx, id.data);
    },
  });

  const games: Feature = {
    name: 'games',
    commands: [
      {
        definition: new SlashCommandBuilder()
          .setName('games')
          .setDescription('See and change which game channels you are in')
          .setContexts(InteractionContextType.Guild)
          .toJSON(),
        run: async (ctx) => ctx.respond.reply(await loadMyGames(deps, person(ctx))),
      },
      {
        definition: new SlashCommandBuilder()
          .setName('dont-track-me')
          .setDescription('Stop recording what you play, and stop adding you to channels')
          .setContexts(InteractionContextType.Guild)
          .toJSON(),
        run: async (ctx) => {
          await service.setAutoAdd(person(ctx), false);
          await ctx.respond.reply(notTrackedView());
        },
      },
      {
        definition: new SlashCommandBuilder()
          .setName('join')
          .setDescription("Join a game's channel")
          .setContexts(InteractionContextType.Guild)
          .addStringOption((option) =>
            option
              .setName('game')
              .setDescription('Which game')
              .setRequired(true)
              .setAutocomplete(true),
          )
          .toJSON(),
        autocomplete: async (interaction, guildId) => {
          const [all, mine] = await Promise.all([
            popular(guildId),
            service.myGames({ guildId, userId: interaction.user.id }),
          ]);
          const joined = new Set(mine.games.map((g) => g.id));
          await suggest(
            interaction,
            all.filter((g) => !joined.has(g.id)),
          );
        },
        run: async (ctx) => {
          const { interaction, guildId, respond } = ctx;
          const typed = interaction.options.getString('game', true);
          const all = await service.games(guildId);
          const game = gameNamed(typed, all);
          if (game) {
            return respond.reply(joinResultView(await service.join(person(ctx), game.id)));
          }
          if (searchByName(typed, all, (g) => g.name).length > 0) {
            return respond.reply(
              say('More than one game fits that. Pick one from the list that appears as you type.'),
            );
          }
          // Picked from the list, and gone since.
          if (/^id:\d+$/.test(typed)) return respond.reply(say(GONE));
          if (!cleanGameName(typed)) return respond.reply(say('Enter the name of a game.'));
          const open = gameNamed(typed, (await service.myGames(person(ctx))).open ?? []);
          if (open) return respond.reply(askView({ kind: 'open', ...open }));
          const isAdmin = await deps.permissions.allows(interaction, guildId, ADD_GAME_RULE);
          await respond.reply(noGameView(typed, isAdmin));
        },
      },
      {
        definition: new SlashCommandBuilder()
          .setName('leave')
          .setDescription("Leave a game's channel")
          .setContexts(InteractionContextType.Guild)
          .addStringOption((option) =>
            option
              .setName('game')
              .setDescription('Which game. Without it, the one whose channel you are in')
              .setAutocomplete(true),
          )
          .toJSON(),
        autocomplete: async (interaction, guildId) => {
          const mine = await service.myGames({ guildId, userId: interaction.user.id });
          await suggest(
            interaction,
            [...mine.games].sort((a, b) => a.name.localeCompare(b.name, 'en')),
          );
        },
        run: async (ctx) => {
          const { interaction, guildId, respond } = ctx;
          const who = person(ctx);
          const typed = interaction.options.getString('game');
          const game = typed
            ? gameNamed(typed, (await service.myGames(who)).games)
            : (await service.games(guildId)).find((g) => g.channelId === interaction.channelId);
          if (game) return respond.reply(await ask(who, game.id));
          await respond.reply(
            say(
              typed
                ? 'You are not in a game with that name. /games shows the ones you are in.'
                : 'Pick a game, or use /leave inside the channel you want to leave.',
            ),
          );
        },
      },
    ],
  };

  const leave: Feature = {
    name: 'leave',
    buttons: {
      ask: onGame(async (ctx, id) => ctx.respond.reply(await ask(person(ctx), id))),
      yes: onGame(async (ctx, id) =>
        ctx.respond.update(leaveResultView(await service.leave(person(ctx), id))),
      ),
      no: { run: (ctx) => ctx.respond.dismiss() },
    },
  };

  return { features: [games, leave], stop };
}

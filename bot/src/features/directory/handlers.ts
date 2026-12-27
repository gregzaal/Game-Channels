/** The buttons and the form of the directory and of "My games". */
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import type { Feature, Handler, HandlerContext } from '../../interactions/router.js';
import { message, text, type MessageView } from '../../ui/components.js';
import { chooserModal, leavableIds, parseChooser } from '../../ui/modals/chooser.js';
import { databaseId, OUT_OF_DATE } from '../../ui/modals/shared.js';
import {
  chosenView,
  joinedView,
  joinResultView,
  leaveResultView,
  myGamesView,
  notTrackedView,
} from '../../ui/views/members.js';
import type { GamesService, GameSummary, MyGames, Person } from '../games/service.js';

export type HandlerService = Pick<
  GamesService,
  'join' | 'leave' | 'choose' | 'setAutoAdd' | 'games' | 'myGames'
>;

export interface HandlerDeps {
  service: HandlerService;
  privacyUrl: string;
  now?: () => number;
}

type Listed = GameSummary & { channelId: string };

const listed = (games: GameSummary[]): Listed[] =>
  games.filter((g): g is Listed => g.channelId !== null && !g.archived);

/**
 * What a submitted form asks for. A game is only left if the form showed it ticked: the
 * person was in it, it was among those shown, and both the game and the membership are
 * older than the form. A game left since the form was opened is not joined again.
 */
export function chosenChanges(
  games: Pick<GameSummary, 'id' | 'createdAt'>[],
  mine: MyGames,
  selected: number[],
  openedAt: number,
): { join: number[]; leave: number[] } {
  const ticked = new Set(selected);
  const joined = new Set(mine.games.map((g) => g.id));
  const created = new Map(games.map((g) => [g.id, g.createdAt.getTime()]));
  const shown = new Set(leavableIds([...joined]));
  const leftSince = new Set(
    (mine.left as { id: number; since?: Date }[])
      .filter((l) => (l.since?.getTime() ?? 0) > openedAt)
      .map((l) => l.id),
  );
  return {
    join: [...ticked].filter((id) => created.has(id) && !joined.has(id) && !leftSince.has(id)),
    leave: mine.games
      .filter(
        (g) =>
          !ticked.has(g.id) &&
          shown.has(g.id) &&
          g.since.getTime() <= openedAt &&
          (created.get(g.id) ?? Infinity) <= openedAt,
      )
      .map((g) => g.id),
  };
}

/** "My games", behind its button and `/games`. */
export async function loadMyGames(
  deps: Pick<HandlerDeps, 'privacyUrl' | 'now'> & { service: Pick<GamesService, 'myGames'> },
  who: Person,
): Promise<MessageView> {
  const mine = await deps.service.myGames(who);
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'en');
  return myGamesView({
    games: [...mine.games].sort(byName),
    left: [...mine.left].sort(byName),
    open: mine.open ?? [],
    autoAdd: mine.autoAdd,
    privacyUrl: deps.privacyUrl,
    now: new Date(deps.now?.() ?? Date.now()),
  });
}

export function directoryFeatures(deps: HandlerDeps): Feature[] {
  const { service } = deps;
  const clock = (): number => deps.now?.() ?? Date.now();
  const myGames = (who: Person): Promise<MessageView> => loadMyGames(deps, who);

  const person = ({
    guildId,
    interaction,
  }: {
    guildId: string;
    interaction: ButtonInteraction;
  }) => ({
    guildId,
    userId: interaction.user.id,
  });

  /** A button that carries a game ID. */
  const onGame = (
    run: (ctx: HandlerContext<ButtonInteraction>, id: number) => Promise<void>,
  ): Handler<ButtonInteraction> => ({
    run: async (ctx) => {
      const id = databaseId.safeParse(ctx.args[0]);
      if (!id.success) return ctx.respond.reply(message([text(OUT_OF_DATE)]));
      await run(ctx, id.data);
    },
  });

  const dir: Feature = {
    name: 'dir',
    buttons: {
      join: onGame(async (ctx, id) =>
        ctx.respond.reply(joinResultView(await service.join(person(ctx), id))),
      ),
      rejoin: onGame(async (ctx, id) =>
        ctx.respond.update(joinResultView(await service.join(person(ctx), id))),
      ),
      undo: onGame(async (ctx, id) => {
        const result = await service.leave(person(ctx), id);
        // Not being in it any more is what Undo was for.
        await ctx.respond.update(
          result.result === 'left' || result.result === 'not_in'
            ? joinedView({ game: { ...result.game, channelId: '' }, result: 'left' })
            : leaveResultView(result),
        );
      }),
      mine: { run: async (ctx) => ctx.respond.reply(await myGames(person(ctx))) },
      // A form has to be the first answer, so this can't wait in the queue.
      choose: {
        immediate: true,
        run: async (ctx) => {
          const who = person(ctx);
          // Before the reads, so that a game joined while they run is not taken for one
          // the form showed unticked.
          const openedAt = clock();
          const [mine, games] = await Promise.all([
            service.myGames(who),
            service.games(who.guildId),
          ]);
          const form = chooserModal({
            games: listed(games),
            joinedIds: mine.games.map((g) => g.id),
            openedAt,
          });
          if (!form) {
            return ctx.respond.reply(message([text('There are no games to choose yet.')]));
          }
          await ctx.interaction.showModal(form);
        },
      },
    },
    modals: {
      // The router acknowledges by itself if the changes take long, and the answer follows.
      'save-choice': {
        run: async ({ guildId, interaction, args, respond }) => {
          const openedAt = Number(args[0]);
          const parsed = parseChooser(interaction.fields.fields);
          if (!parsed.ok) return respond.reply(message([text(parsed.message)]));
          if (!Number.isSafeInteger(openedAt)) {
            return respond.reply(message([text(OUT_OF_DATE)]));
          }
          const who = { guildId, userId: interaction.user.id };
          const [mine, games] = await Promise.all([service.myGames(who), service.games(guildId)]);
          const changes = chosenChanges(listed(games), mine, parsed.value.selected, openedAt);
          const result =
            changes.join.length || changes.leave.length
              ? await service.choose(who, changes)
              : { joined: [], left: [], failed: [] };

          // Opened from "My games", that message is redrawn. Otherwise say what changed.
          const fromMine =
            interaction.isFromMessage() && interaction.message.flags.has(MessageFlags.Ephemeral);
          if (fromMine && !result.failed.length) return respond.update(await myGames(who));
          await respond.reply(
            chosenView({
              addedChannelIds: result.joined.map((g) => g.channelId),
              leftNames: result.left.map((g) => g.name),
              failedNames: result.failed,
            }),
          );
        },
      },
    },
  };

  /** Changes something, then redraws "My games". A problem is said underneath. */
  const change = async (
    ctx: HandlerContext<ButtonInteraction>,
    run: () => Promise<MessageView | undefined>,
  ): Promise<void> => {
    const problem = await run();
    await ctx.respond.update(await myGames(person(ctx)));
    if (problem) await ctx.respond.reply(problem);
  };

  const my: Feature = {
    name: 'my',
    buttons: {
      leave: onGame((ctx, id) =>
        change(ctx, async () => {
          const result = await service.leave(person(ctx), id);
          return result.result === 'failed' ? leaveResultView(result) : undefined;
        }),
      ),
      rejoin: onGame((ctx, id) =>
        change(ctx, async () => {
          const result = await service.join(person(ctx), id);
          return result.result === 'joined' || result.result === 'already'
            ? undefined
            : joinResultView(result);
        }),
      ),
      stop: {
        run: async (ctx) => {
          await service.setAutoAdd(person(ctx), false);
          await ctx.respond.reply(notTrackedView());
        },
      },
      auto: {
        run: async (ctx) => {
          const [state] = ctx.args;
          if (state !== 'on' && state !== 'off') {
            return ctx.respond.reply(message([text(OUT_OF_DATE)]));
          }
          await change(ctx, async () => {
            await service.setAutoAdd(person(ctx), state === 'on');
            return undefined;
          });
        },
      },
    },
  };

  return [dir, my];
}

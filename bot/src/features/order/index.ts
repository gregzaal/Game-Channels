/** The buttons and forms about the order of channels, and about the category for new games. */
import type { ChannelOrder } from '@game-channels/core';
import type {
  AnySelectMenuInteraction,
  ButtonInteraction,
  Message,
  ModalSubmitInteraction,
} from 'discord.js';
import { z } from 'zod';
import {
  UserFacingError,
  type Feature,
  type Handler,
  type HandlerContext,
} from '../../interactions/router.js';
import type { MessageView } from '../../ui/components.js';
import { ids } from '../../ui/ids.js';
import { categoryModal, orderModal, parseCategory, parseOrder } from '../../ui/modals/order.js';
import { OUT_OF_DATE, snowflake } from '../../ui/modals/shared.js';
import {
  keptView,
  orderCopy,
  orderPreviewView,
  type OrderPreviewInput,
} from '../../ui/views/order.js';
import type { OrderChoice, OrderInfo } from '../games/orderDesk.js';
import type { ExistingAnswer, ExistingChoice } from '../games/existing.js';
import type { ChooseCategoryResult } from '../games/newGames.js';
import { SETUP_RULE, type CardPermissions } from '../manage/permissions.js';
import { guardAll, idFrom, say } from '../manage/shared.js';
import { eachComponent } from '../setup/shown.js';

type Sorts = Exclude<ChannelOrder, 'hand'>;

export interface OrderService {
  answerMoved(
    guildId: string,
    updateId: number,
    choice: 'keep' | 'sort' | 'places' | { sort: readonly string[] },
    byUserId: string,
  ): Promise<MessageView | null>;
  orderInfo(guildId: string): Promise<OrderInfo>;
  changeOrder(
    guildId: string,
    by: ChannelOrder,
    sorted: readonly string[] | null,
  ): Promise<OrderPreviewInput | null>;
  previewOrder(guildId: string, by: Sorts, choice?: OrderChoice): Promise<OrderPreviewInput | null>;
  beginSorting(guildId: string, by: Sorts, choice: OrderChoice, byUserId: string): Promise<void>;
  declineSorting(guildId: string, updateId: number, byUserId: string): Promise<MessageView | null>;
  freePlaces(guildId: string, channelIds: readonly string[] | 'all'): Promise<string[]>;
  /** Null when the bot is to make one. */
  categoryForNewGames(guildId: string): Promise<{ id: string; name: string } | null>;
  chooseCategory(
    guildId: string,
    categoryId: string | null,
    byUserId: string,
  ): Promise<ChooseCategoryResult>;
  answerExisting(
    guildId: string,
    updateId: number,
    choice: ExistingChoice,
    byUserId: string,
  ): Promise<ExistingAnswer>;
  fullCategorySeen(
    guildId: string,
    updateId: number,
    byUserId: string,
  ): Promise<MessageView | null>;
}

export interface OrderDeps {
  service: OrderService;
  permissions: Pick<CardPermissions, 'allows'>;
  /** The dashboard, or the first steps. */
  home: (guildId: string) => Promise<MessageView>;
}

const ANSWERED = 'Someone has already answered this.';
const NOT_YET = 'Discord has not sent the details of this server yet. Try again in a minute.';
const sortsSchema = z.enum(['active', 'played', 'name']);
const optionsSchema = z.array(
  z.object({ value: snowflake, default: z.boolean().optional() }).passthrough(),
);

/** What is ticked in a preview, from the message itself. */
export function choiceIn(message: Pick<Message, 'components'>, by: string): OrderChoice {
  const read = (customId: string) => {
    let options: z.output<typeof optionsSchema> = [];
    eachComponent(message, (node) => {
      if ('custom_id' in node && node.custom_id === customId && 'options' in node) {
        options = optionsSchema.parse(node.options);
      }
    });
    return options;
  };
  const channels = read(ids.order.previewKeep(by));
  const ticked = (options: typeof channels) => options.flatMap((o) => (o.default ? o.value : []));
  return {
    keep: ticked(channels),
    offered: channels.map((o) => o.value),
    sorted: ticked(read(ids.order.previewSorted(by))),
  };
}

export function orderFeatures({ service, permissions, home }: OrderDeps): Feature[] {
  const deps = { permissions };
  const byIn = (raw: string | undefined): Sorts => {
    const by = sortsSchema.safeParse(raw);
    if (!by.success) throw new UserFacingError(OUT_OF_DATE);
    return by.data;
  };

  /** A button on a card, whose answer is the card as it is now. */
  const card = (
    run: (guildId: string, updateId: number, userId: string) => Promise<MessageView | null>,
  ): Handler<ButtonInteraction> => ({
    run: async ({ guildId, interaction, args, respond }) => {
      const view = await run(guildId, idFrom(args[0]), interaction.user.id);
      if (!view) return respond.reply(say(ANSWERED));
      await respond.update(view);
    },
  });

  const show = async (guildId: string, by: Sorts, choice?: OrderChoice): Promise<MessageView> => {
    const preview = await service.previewOrder(guildId, by, choice);
    if (!preview) throw new UserFacingError(NOT_YET);
    return orderPreviewView(preview);
  };

  /** One of the two lists in a preview. The other keeps its ticks. */
  const tick = (which: 'keep' | 'sorted'): Handler<AnySelectMenuInteraction> => ({
    run: async ({ guildId, interaction, args, respond }) => {
      if (!interaction.isStringSelectMenu()) return;
      const by = byIn(args[0]);
      const choice = choiceIn(interaction.message, by);
      choice[which] = [...interaction.values];
      await respond.update(await show(guildId, by, choice));
    },
  });

  const freed = async (
    guildId: string,
    channelIds: string[] | 'all',
    respond: HandlerContext<ButtonInteraction>['respond'],
  ): Promise<void> => {
    const done = await service.freePlaces(guildId, channelIds);
    await respond.update(say(done.length > 0 ? orderCopy.sorted(done) : orderCopy.gone));
  };

  const openCategory: Handler<ButtonInteraction> = {
    immediate: true,
    run: async ({ guildId, interaction }) =>
      interaction.showModal(categoryModal(await service.categoryForNewGames(guildId))),
  };

  /** The message a form was opened from, when it is /setup. */
  const redraw = async (
    { guildId, interaction, respond }: HandlerContext<ModalSubmitInteraction>,
    text = 'Saved.',
  ): Promise<void> => {
    const { message } = interaction;
    let isSetup = false;
    if (message) {
      eachComponent(message, (node) => {
        if ('custom_id' in node && node.custom_id === ids.order.change()) isSetup = true;
      });
    }
    if (isSetup) await respond.update(await home(guildId));
    else await respond.reply(say(text));
  };

  const order: Feature = {
    name: 'order',
    buttons: {
      ...guardAll(deps, {
        keep: card((g, id, u) => service.answerMoved(g, id, 'keep', u)),
        sort: card((g, id, u) => service.answerMoved(g, id, 'sort', u)),
        places: card((g, id, u) => service.answerMoved(g, id, 'places', u)),
      }),
      ...guardAll<ButtonInteraction>(
        deps,
        {
          preview: {
            // For whoever pressed it. The card stays for the others.
            run: async ({ guildId, respond }) => {
              const { by, started } = await service.orderInfo(guildId);
              if (started) return respond.reply(say(orderCopy.started));
              await respond.reply(await show(guildId, by === 'hand' ? 'active' : by));
            },
          },
          'not-now': card((g, id, u) => service.declineSorting(g, id, u)),
          begin: {
            run: async ({ guildId, interaction, args, respond }) => {
              const by = byIn(args[0]);
              const choice = choiceIn(interaction.message, by);
              await service.beginSorting(guildId, by, choice, interaction.user.id);
              await respond.update(say(`${orderCopy.started}\n-# ${orderCopy.afterStart}`));
            },
          },
          change: {
            immediate: true,
            run: async ({ guildId, interaction }) =>
              interaction.showModal(orderModal(await service.orderInfo(guildId))),
          },
          kept: {
            run: async ({ guildId, respond }) =>
              respond.reply(keptView((await service.orderInfo(guildId)).kept)),
          },
          'free-all': {
            run: async ({ guildId, respond }) => freed(guildId, 'all', respond),
          },
          category: openCategory,
        },
        SETUP_RULE,
      ),
    },
    selects: {
      ...guardAll<AnySelectMenuInteraction>(deps, {
        some: {
          run: async ({ guildId, interaction, args, respond }) => {
            const choice = { sort: [...interaction.values] };
            const userId = interaction.user.id;
            const view = await service.answerMoved(guildId, idFrom(args[0]), choice, userId);
            if (!view) return respond.reply(say(ANSWERED));
            await respond.update(view);
          },
        },
      }),
      ...guardAll<AnySelectMenuInteraction>(
        deps,
        {
          'preview-keep': tick('keep'),
          'preview-sorted': tick('sorted'),
          free: {
            run: async ({ guildId, interaction, respond }) =>
              freed(guildId, [...interaction.values], respond),
          },
        },
        SETUP_RULE,
      ),
    },
    modals: guardAll<ModalSubmitInteraction>(
      deps,
      {
        'save-change': {
          run: async (ctx) => {
            const { guildId, interaction, respond } = ctx;
            const parsed = parseOrder(interaction.fields.fields);
            if (!parsed.ok) throw new UserFacingError(parsed.message);
            const { by, sorted } = parsed.value;
            const preview = await service.changeOrder(guildId, by, sorted);
            if (preview) return respond.reply(orderPreviewView(preview));
            await redraw(ctx);
          },
        },
        'save-category': {
          run: async (ctx) => {
            const { guildId, interaction } = ctx;
            const parsed = parseCategory(interaction.fields.fields);
            if (!parsed.ok) throw new UserFacingError(parsed.message);
            const userId = interaction.user.id;
            const done = await service.chooseCategory(guildId, parsed.value.categoryId, userId);
            if (!done.ok) throw new UserFacingError(done.reason);
            await redraw(ctx, done.text);
          },
        },
      },
      SETUP_RULE,
    ),
  };

  const space: Feature = {
    name: 'space',
    buttons: {
      ...guardAll(deps, { choose: openCategory }, SETUP_RULE),
      ...guardAll(deps, { ok: card((g, id, u) => service.fullCategorySeen(g, id, u)) }),
    },
  };

  const answer = (choice: ExistingChoice): Handler<ButtonInteraction> => ({
    run: async ({ guildId, interaction, args, respond }) => {
      const userId = interaction.user.id;
      const done = await service.answerExisting(guildId, idFrom(args[0]), choice, userId);
      if (done.result === 'already') return respond.reply(say(ANSWERED));
      if (done.result === 'refused') return respond.reply(say(done.reason));
      await respond.update(done.view);
    },
  });
  const exist: Feature = {
    name: 'exist',
    buttons: guardAll(deps, {
      use: answer('use'),
      role: answer('role'),
      open: answer('open'),
      fresh: answer('new'),
    }),
  };
  return [order, space, exist];
}

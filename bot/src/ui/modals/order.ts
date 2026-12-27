import { CHANNEL_ORDERS, type ChannelOrder } from '@game-channels/core';
import { ChannelSelectMenuBuilder, ChannelType, type ModalBuilder } from 'discord.js';
import { z } from 'zod';
import { stringSelect, text } from '../components.js';
import { ids } from '../ids.js';
import { plainName } from '../text.js';
import { orderCopy } from '../views/order.js';
import {
  label,
  modal,
  optionalId,
  parse,
  snowflake,
  values,
  type Parsed,
  type SubmittedFields,
} from './shared.js';

export interface OrderModalInput {
  by: ChannelOrder;
  /** Categories with games in them, 25 at most. */
  categories: { id: string; name: string; sorted: boolean }[];
}

export function orderModal({ by, categories }: OrderModalInput): ModalBuilder {
  const areas = categories.length
    ? [
        label(
          'Sort these categories',
          stringSelect(
            'categories',
            categories.map((c) => ({
              value: c.id,
              label: plainName(c.name),
              default: c.sorted,
            })),
            { placeholder: 'None', min: 0, max: categories.length },
          ).setRequired(false),
          'Each is sorted by itself. Channels in the others stay as they are',
        ),
      ]
    : [];
  return modal(ids.order.saveChange(), 'Channel order', [
    label(
      'What comes first',
      stringSelect(
        'by',
        CHANNEL_ORDERS.map((value) => ({
          value,
          label: orderCopy.names[value],
          description: orderCopy.about[value],
          default: value === by,
        })),
      ),
      'Updated once a day. Channels you drag stay where you put them',
    ),
    ...areas,
  ]);
}

const orderSchema = z.object({
  by: z.tuple([z.enum(CHANNEL_ORDERS)]).transform(([by]) => by),
  /** Null when the form had no categories to choose from. */
  sorted: z.array(snowflake).max(25).nullable(),
});

export function parseOrder(fields: SubmittedFields): Parsed<z.output<typeof orderSchema>> {
  return parse(orderSchema, {
    by: values(fields, 'by'),
    sorted: fields.has('categories') ? (values(fields, 'categories') ?? []) : null,
  });
}

export function categoryModal(current: { id: string } | null): ModalBuilder {
  const select = new ChannelSelectMenuBuilder()
    .setCustomId('category')
    .setChannelTypes(ChannelType.GuildCategory)
    .setPlaceholder('A new one called Games')
    .setRequired(false)
    .setMinValues(0);
  if (current) select.setDefaultChannels(current.id);
  return modal(ids.order.saveCategory(), 'Category for new games', [
    label('Category', select, 'Leave it empty for a new one called Games'),
    text(
      "Game channels don't take the category's permissions. They are private to their players, so a staff role that sees the whole category doesn't see them.\n-# Channels that exist already stay where they are.",
    ),
  ]);
}

const categorySchema = z.object({ categoryId: optionalId });

export function parseCategory(fields: SubmittedFields): Parsed<z.output<typeof categorySchema>> {
  return parse(categorySchema, { categoryId: values(fields, 'category') });
}

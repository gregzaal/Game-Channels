import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ContainerBuilder,
  MessageFlags,
  OverflowMenuBuilder,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  type APISelectMenuOption,
  type MessageActionRowComponentBuilder,
} from 'discord.js';

export const ACCENT = 0xcddc39;
/** For records of something already done, and for a paused server. */
export const MUTED = 0x4e5058;

export interface RenderOptions {
  /** Render without Collapsible and Overflow Menu, for clients too old to show them. */
  plain?: boolean;
}

export type Row = ActionRowBuilder<MessageActionRowComponentBuilder>;
export type InFold = TextDisplayBuilder | SeparatorBuilder | SectionBuilder | Row;
export type InContainer = InFold | CollapsibleBuilder;
export type TopLevel = InContainer | ContainerBuilder;

export interface MessageView {
  components: TopLevel[];
  flags: number;
  allowedMentions: { parse: []; users?: string[] };
}

/** Nothing in a view can ping, unless the view names exactly who. */
export function message(components: TopLevel[], users?: string[], silent = false): MessageView {
  return {
    components,
    flags: MessageFlags.IsComponentsV2 | (silent ? MessageFlags.SuppressNotifications : 0),
    allowedMentions: users ? { parse: [], users } : { parse: [] },
  };
}

export const text = (content: string) => new TextDisplayBuilder().setContent(content);

export const separator = () =>
  new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);

export function container(color: number, ...children: InContainer[]): ContainerBuilder {
  return new ContainerBuilder().setAccentColor(color).spliceComponents(0, 0, ...children);
}

export const row = (...children: MessageActionRowComponentBuilder[]): Row =>
  new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...children);

export const STYLE = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
} as const;

export function button(
  id: string,
  label: string,
  style: keyof typeof STYLE = 'secondary',
  disabled = false,
): ButtonBuilder {
  const b = new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(STYLE[style]);
  if (disabled) b.setDisabled(true);
  return b;
}

export const linkButton = (label: string, url: string) =>
  new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(label).setURL(url);

export const section = (content: string, accessory: ButtonBuilder) =>
  new SectionBuilder().addTextDisplayComponents(text(content)).setButtonAccessory(accessory);

export function stringSelect(
  id: string,
  options: APISelectMenuOption[],
  { placeholder, min, max }: { placeholder?: string; min?: number; max?: number } = {},
): StringSelectMenuBuilder {
  const select = new StringSelectMenuBuilder().setCustomId(id).addOptions(options);
  if (placeholder) select.setPlaceholder(placeholder);
  if (min !== undefined) select.setMinValues(min);
  if (max !== undefined) select.setMaxValues(max);
  return select;
}

export type MenuItem =
  | { id: string; label: string; description?: string; danger?: boolean }
  | { url: string; label: string };

/** An overflow menu, or the same actions as ordinary buttons. */
export function menu(
  items: MenuItem[],
  options: RenderOptions,
): MessageActionRowComponentBuilder[] {
  if (options.plain) {
    return items.map((item) =>
      'url' in item
        ? linkButton(item.label, item.url)
        : button(item.id, item.label, item.danger ? 'danger' : 'secondary'),
    );
  }
  return [
    new OverflowMenuBuilder().addGroups({
      components: items.map((item) =>
        'url' in item
          ? { type: 26 as const, style: 3 as const, label: item.label, url: item.url }
          : {
              type: 26 as const,
              style: item.danger ? (2 as const) : (1 as const),
              custom_id: item.id,
              label: item.label,
              ...(item.description ? { description: item.description } : {}),
            },
      ),
    }),
  ];
}

export interface FoldItem {
  label: string;
  description?: string;
  expanded?: boolean;
  components: InFold[];
}

/** A collapsible, or each item written out under its label. */
export function fold(items: FoldItem[], options: RenderOptions): InContainer[] {
  if (options.plain) {
    return items.flatMap((item) => [
      text(`**${item.label}**${item.description ? `\n-# ${item.description}` : ''}`),
      ...item.components,
    ]);
  }
  return [
    new CollapsibleBuilder().addItems(
      items.map((item) => {
        const built = new CollapsibleItemBuilder().setLabel(item.label);
        if (item.description) built.setDescription(item.description);
        if (item.expanded) built.setExpanded(true);
        return built.spliceComponents(0, 0, ...item.components);
      }),
    ),
  ];
}

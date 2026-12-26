import {
  CheckboxBuilder,
  CheckboxGroupBuilder,
  ChannelSelectMenuBuilder,
  ChannelType,
  LabelBuilder,
  ModalBuilder,
  RadioGroupBuilder,
  RoleSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type StringSelectMenuBuilder,
  type TextDisplayBuilder,
} from 'discord.js';
import { z } from 'zod';

export function modal(
  id: string,
  title: string,
  parts: (LabelBuilder | TextDisplayBuilder)[],
): ModalBuilder {
  const built = new ModalBuilder().setCustomId(id).setTitle(title);
  for (const part of parts) {
    if (part instanceof LabelBuilder) built.addLabelComponents(part);
    else built.addTextDisplayComponents(part);
  }
  return built;
}

type Control =
  | StringSelectMenuBuilder
  | RoleSelectMenuBuilder
  | ChannelSelectMenuBuilder
  | TextInputBuilder
  | RadioGroupBuilder
  | CheckboxGroupBuilder
  | CheckboxBuilder;

export function label(name: string, control: Control, description?: string): LabelBuilder {
  const built = new LabelBuilder().setLabel(name);
  if (description) built.setDescription(description);
  if (control instanceof TextInputBuilder) built.setTextInputComponent(control);
  else if (control instanceof RoleSelectMenuBuilder) built.setRoleSelectMenuComponent(control);
  else if (control instanceof ChannelSelectMenuBuilder)
    built.setChannelSelectMenuComponent(control);
  else if (control instanceof RadioGroupBuilder) built.setRadioGroupComponent(control);
  else if (control instanceof CheckboxGroupBuilder) built.setCheckboxGroupComponent(control);
  else if (control instanceof CheckboxBuilder) built.setCheckboxComponent(control);
  else built.setStringSelectMenuComponent(control);
  return built;
}

export function textInput(
  id: string,
  options: {
    paragraph?: boolean;
    value?: string;
    max: number;
    placeholder?: string;
    required?: boolean;
  },
): TextInputBuilder {
  const input = new TextInputBuilder()
    .setCustomId(id)
    .setStyle(options.paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setMaxLength(options.max)
    .setRequired(options.required ?? true);
  if (options.value) input.setValue(options.value);
  if (options.placeholder) input.setPlaceholder(options.placeholder);
  return input;
}

/** An optional pick of up to 10 roles, where none means everyone. */
export function roleFilter(id: string, roleIds: string[]): RoleSelectMenuBuilder {
  const select = new RoleSelectMenuBuilder()
    .setCustomId(id)
    .setPlaceholder('Everyone')
    .setRequired(false)
    .setMinValues(0)
    .setMaxValues(10);
  if (roleIds.length) select.setDefaultRoles(roleIds.slice(0, 10));
  return select;
}

export function textChannelSelect(
  id: string,
  options: { channelId?: string | null; required?: boolean; placeholder?: string } = {},
): ChannelSelectMenuBuilder {
  const select = new ChannelSelectMenuBuilder()
    .setCustomId(id)
    .setChannelTypes(ChannelType.GuildText);
  if (options.channelId) select.setDefaultChannels(options.channelId);
  if (options.required === false) select.setRequired(false).setMinValues(0);
  if (options.placeholder) select.setPlaceholder(options.placeholder);
  return select;
}

// --- Reading a submission ---

/** `interaction.fields.fields` of a modal submission. */
export type SubmittedFields = ReadonlyMap<string, { value?: unknown; values?: readonly unknown[] }>;

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

export const OUT_OF_DATE = 'This is out of date. Run the command again.';

export const snowflake = z.string().regex(/^\d{17,20}$/);
export const databaseId = z
  .string()
  .regex(/^[1-9]\d{0,14}$/)
  .transform(Number);
export const roleIds = z.array(snowflake).max(10);
/** A channel or role select that may be left empty. */
export const optionalId = z
  .array(snowflake)
  .max(1)
  .default([])
  .transform((ids) => ids[0] ?? null);

export const value = (fields: SubmittedFields, id: string) => fields.get(id)?.value;
export const values = (fields: SubmittedFields, id: string) => fields.get(id)?.values;

/** Validates a submission. A problem not covered by `messages` means the form is stale. */
export function parse<S extends z.ZodTypeAny>(
  schema: S,
  input: unknown,
  messages: Record<string, string> = {},
): Parsed<z.output<S>> {
  const result = schema.safeParse(input);
  if (result.success) return { ok: true, value: result.data as z.output<S> };
  const field = String(result.error.issues[0]?.path[0] ?? '');
  return { ok: false, message: messages[field] ?? OUT_OF_DATE };
}

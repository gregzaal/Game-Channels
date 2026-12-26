import { MessageFlags } from 'discord.js';
import { UserFacingError, type Handler, type HandlerContext } from '../../interactions/router.js';
import type { RepliableInteraction } from '../../interactions/responder.js';
import { message, text, type MessageView } from '../../ui/components.js';
import { databaseId, OUT_OF_DATE } from '../../ui/modals/shared.js';
import type { CardPermissions } from './permissions.js';
import type { ManageService, ManageSettings, SpaceDashboard } from './types.js';

export interface ManageDeps {
  service: ManageService;
  settings: ManageSettings;
  permissions: CardPermissions;
  dashboard: SpaceDashboard;
  /** True to leave out components older Discord apps can't show. */
  plain?: () => Promise<boolean>;
}

export const say = (content: string): MessageView => message([text(content)]);

export const GONE = 'That game is not here any more.';

export function idFrom(raw: string | undefined): number {
  const parsed = databaseId.safeParse(raw);
  if (!parsed.success) throw new UserFacingError(OUT_OF_DATE);
  return parsed.data;
}

/** A message only one person sees needs no check: they were allowed to open it. */
function isPrivate(interaction: RepliableInteraction): boolean {
  const source =
    interaction.isMessageComponent() || interaction.isModalSubmit() ? interaction.message : null;
  return source?.flags.has(MessageFlags.Ephemeral) ?? false;
}

/** Wraps a handler so that a public card only works for people who may manage games. */
export function guarded<I extends RepliableInteraction>(
  deps: { permissions: Pick<CardPermissions, 'allows'> },
  handler: Handler<I>,
): Handler<I> {
  return {
    ...handler,
    run: async (ctx: HandlerContext<I>) => {
      const { interaction, guildId } = ctx;
      if (!isPrivate(interaction) && !(await deps.permissions.allows(interaction, guildId))) {
        throw new UserFacingError("You don't have permission to do that.");
      }
      await handler.run(ctx);
    },
  };
}

export function guardAll<I extends RepliableInteraction>(
  deps: { permissions: Pick<CardPermissions, 'allows'> },
  handlers: Record<string, Handler<I>>,
): Record<string, Handler<I>> {
  return Object.fromEntries(
    Object.entries(handlers).map(([name, handler]) => [name, guarded(deps, handler)]),
  );
}

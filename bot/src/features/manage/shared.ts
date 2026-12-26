import { UserFacingError, type Handler, type HandlerContext } from '../../interactions/router.js';
import type { RepliableInteraction } from '../../interactions/responder.js';
import { message, text, type MessageView } from '../../ui/components.js';
import { databaseId, OUT_OF_DATE } from '../../ui/modals/shared.js';
import { CARD_RULE, type CardPermissions, type Rule } from './permissions.js';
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

/** Wraps a handler so that it only works for people the rule allows, checked every time. */
export function guarded<I extends RepliableInteraction>(
  deps: { permissions: Pick<CardPermissions, 'allows'> },
  handler: Handler<I>,
  rule: Rule = CARD_RULE,
): Handler<I> {
  return {
    ...handler,
    run: async (ctx: HandlerContext<I>) => {
      if (!(await deps.permissions.allows(ctx.interaction, ctx.guildId, rule))) {
        throw new UserFacingError("You don't have permission to do that.");
      }
      await handler.run(ctx);
    },
  };
}

export function guardAll<I extends RepliableInteraction>(
  deps: { permissions: Pick<CardPermissions, 'allows'> },
  handlers: Record<string, Handler<I>>,
  rule: Rule = CARD_RULE,
): Record<string, Handler<I>> {
  return Object.fromEntries(
    Object.entries(handlers).map(([name, handler]) => [name, guarded(deps, handler, rule)]),
  );
}

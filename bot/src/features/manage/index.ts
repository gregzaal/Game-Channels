/**
 * `/managegame`, the public cards, the Space section and the Old archives form.
 *
 * To wire it up: register `features` with the router, spread `setup` into the `setup`
 * feature's buttons, selects and modals, and call `permissions.invalidate` on
 * `applicationCommandPermissionsUpdate`.
 */
import { cardFeatures } from './cards.js';
import { manageFeature } from './manageGame.js';
import { CardPermissions, type PermissionSource } from './permissions.js';
import type { Feature } from '../../interactions/router.js';
import type { ManageDeps } from './shared.js';
import { setupHandlers } from './space.js';
import type { ManageService } from './types.js';

export {
  ADD_GAME_RULE,
  CardPermissions,
  SETUP_RULE,
  WELCOME_RULE,
  type CommandPermissions,
  type PermissionSource,
} from './permissions.js';
export { MANAGING } from './ready.js';
export type * from './types.js';

export interface CreateManageDeps extends Omit<ManageDeps, 'permissions' | 'service'> {
  service: Pick<ManageService, 'resolveRemoved'> & Partial<ManageService>;
  source: PermissionSource;
  /** See `ready.ts`. Without it, only what `resolveRemoved` and the dashboard need is here. */
  managing: boolean;
}

export function createManage(deps: CreateManageDeps): {
  features: Feature[];
  setup: Pick<Feature, 'buttons' | 'selects' | 'modals'>;
  permissions: CardPermissions;
} {
  const permissions = new CardPermissions(deps.source);
  const all = { ...deps, permissions, service: deps.service as ManageService };
  const cards = cardFeatures(all);
  const setup = setupHandlers(all);
  if (!deps.managing) {
    return {
      features: cards.filter((f) => f.name === 'problem'),
      setup: { buttons: { space: setup.buttons.space } },
      permissions,
    };
  }
  return { features: [manageFeature(all), ...cards], setup: { ...setup }, permissions };
}

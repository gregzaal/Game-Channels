/**
 * The Space section and the Old archives form. Their custom IDs belong to the `setup`
 * feature, so these handlers are spread into it rather than registered on their own.
 */
import type {
  AnySelectMenuInteraction,
  ButtonInteraction,
  ModalSubmitInteraction,
} from 'discord.js';
import type { Handler } from '../../interactions/router.js';
import { oldArchivesModal, parseOldArchives } from '../../ui/modals/oldArchives.js';
import { panel } from './manageGame.js';
import { SETUP_RULE } from './permissions.js';
import { GONE, guardAll, idFrom, say, type ManageDeps } from './shared.js';

const SAVED = {
  never: 'Archives are kept for good.',
  365: 'Archived channels are deleted after 1 year. Nothing is deleted in the first 30 days.',
  730: 'Archived channels are deleted after 2 years. Nothing is deleted in the first 30 days.',
};

export interface SetupHandlers {
  buttons: Record<'space' | 'purge', Handler<ButtonInteraction>>;
  selects: Record<'manage', Handler<AnySelectMenuInteraction>>;
  modals: Record<'save-purge', Handler<ModalSubmitInteraction>>;
}

export function setupHandlers(deps: ManageDeps): SetupHandlers {
  const buttons: SetupHandlers['buttons'] = {
    // "See space" on a card, so the answer is a new message for whoever pressed.
    space: {
      run: async ({ guildId, respond }) => respond.reply(await deps.dashboard(guildId)),
    },
    purge: {
      immediate: true,
      run: async ({ guildId, interaction }) => {
        await interaction.showModal(oldArchivesModal(await deps.settings.get(guildId)));
      },
    },
  };
  const selects: SetupHandlers['selects'] = {
    manage: {
      run: async ({ guildId, interaction, respond }) => {
        if (!interaction.isStringSelectMenu()) return;
        const id = idFrom(interaction.values[0]);
        await respond.reply((await panel(deps, guildId, id)) ?? say(GONE));
      },
    },
  };
  const modals: SetupHandlers['modals'] = {
    'save-purge': {
      run: async ({ guildId, interaction, respond }) => {
        const parsed = parseOldArchives(interaction.fields.fields);
        if (!parsed.ok) return respond.reply(say(parsed.message));
        await deps.settings.change(guildId, parsed.value);
        await respond.reply(say(SAVED[parsed.value.deleteArchivedAfterDays ?? 'never']));
      },
    },
  };
  return {
    buttons: guardAll(deps, buttons, SETUP_RULE) as SetupHandlers['buttons'],
    selects: guardAll(deps, selects, SETUP_RULE) as SetupHandlers['selects'],
    modals: guardAll(deps, modals, SETUP_RULE) as SetupHandlers['modals'],
  };
}

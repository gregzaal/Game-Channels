import {
  parseGuildSettings,
  planPreview,
  type Catalogue,
  type GuildSettings,
  type GuildSettingsPatch,
  type GuildSettingsReader,
  type SettingsRepository,
} from '@game-channels/core';
import {
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ButtonInteraction,
  type Message,
  type ModalBuilder,
  type ModalSubmitInteraction,
} from 'discord.js';
import { z } from 'zod';
import type { PresenceReader } from '../../gateway/presence.js';
import type { RepliableInteraction } from '../../interactions/responder.js';
import {
  UserFacingError,
  type Feature,
  type Handler,
  type HandlerContext,
} from '../../interactions/router.js';
import type { MessageView } from '../../ui/components.js';
import { ids } from '../../ui/ids.js';
import { introModal, parseIntro } from '../../ui/modals/intro.js';
import { membersModal, parseMembers } from '../../ui/modals/members.js';
import { parseQuiet, quietModal } from '../../ui/modals/quiet.js';
import { parseRules, rulesModal } from '../../ui/modals/rules.js';
import type { Parsed, SubmittedFields } from '../../ui/modals/shared.js';
import { parseWelcome, welcomeModal } from '../../ui/modals/welcome.js';
import {
  setupPreviewView,
  setupWorkingView,
  type SetupPreviewInput,
} from '../../ui/views/setup.js';
import { problemView } from '../../ui/views/updates.js';
import { welcomeCardView } from '../../ui/views/welcomeMessage.js';
import type { Detector } from '../detection/index.js';
import type { GamesService } from '../games/service.js';
import { ADD_GAME_RULE, SETUP_RULE, WELCOME_RULE, type CardPermissions } from '../manage/index.js';
import { guardAll } from '../manage/shared.js';
import { addGameParts, type AddGameDeps } from './addGame.js';
import { setupHome, type DashboardDeps } from './dashboard.js';

export interface SetupDeps extends DashboardDeps, AddGameDeps {
  settings: GuildSettingsReader;
  changes: Pick<SettingsRepository, 'change'>;
  catalogue: Pick<Catalogue, 'common' | 'get'> & AddGameDeps['catalogue'];
  presence: Pick<PresenceReader, 'isSynced'>;
  detector: Pick<Detector, 'playingNow'>;
  games: Pick<GamesService, 'switchOn' | 'setPaused' | 'updateIntroductions'> & {
    /** Does nothing if it isn't off. */
    bringBackDirectory(guildId: string): Promise<void>;
  } & DashboardDeps['games'] &
    AddGameDeps['games'];
  /** Who may press a button that everyone can see, such as "Set up" on the greeting. */
  permissions: Pick<CardPermissions, 'allows'>;
}

/** What one admin is looking at. */
interface Session {
  /** What they ticked, once they changed anything. Until then the threshold decides. */
  chosen: Set<number> | null;
  shown: SetupPreviewInput;
}

const MAX_SESSIONS = 1_000;
/** Each is a message of its own under the dashboard. */
const MAX_PROBLEMS = 3;
/**
 * The default for the commands. Buttons don't check it, because a server can let anyone use
 * a command under Integrations: see `guarded`.
 */
const permissions = PermissionFlagsBits.ManageGuild;

/** `/setup`, `/welcome-message` and `/addgame`, which share their buttons and forms. */
export function setupFeatures(deps: SetupDeps): { setup: Feature; welcome: Feature } {
  /** Per admin. Lost on a restart, after which the message itself still has the ticks. */
  const sessions = new Map<string, Session>();
  const keyOf = (guildId: string, i: RepliableInteraction): string => `${guildId}:${i.user.id}`;
  const remember = (key: string, session: Session): void => {
    sessions.delete(key);
    sessions.set(key, session);
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
  };

  const read = async (guildId: string): Promise<GuildSettings> =>
    parseGuildSettings((await deps.settings.ensure(guildId)).settings);
  const home = (guildId: string): Promise<MessageView> => setupHome(deps, guildId);
  const adding = addGameParts(deps);

  /** `/setup` and `/welcome-message` share buttons, so each redraws what it is on. */
  const screen = async (
    interaction: ButtonInteraction | ModalSubmitInteraction,
    guildId: string,
  ): Promise<MessageView> => {
    if (!interaction.message || hasComponent(interaction.message, ids.setup.rules())) {
      return home(guildId);
    }
    const { welcome } = await read(guildId);
    return welcomeCardView({ welcome, userId: interaction.user.id });
  };

  const preview = async (guildId: string, key: string, chosen: Set<number> | null) => {
    if (!deps.presence.isSynced(guildId)) {
      throw new UserFacingError('Still reading who is playing what here. Try again in a minute.');
    }
    const { threshold } = await read(guildId);
    const playing = await deps.detector.playingNow(guildId).catch(() => {
      throw new UserFacingError('Discord did not say who has which role. Try again in a minute.');
    });
    const plan = planPreview({
      playing: playing.map(({ gameId, userId }) => ({
        gameId,
        userId,
        name: deps.catalogue.get(gameId)?.name ?? 'Unknown',
        memberRoleIds: null,
      })),
      common: deps.catalogue.common,
      threshold,
      // The detector has already left out everyone who isn't tracked.
      tracking: { kind: 'everyone' },
      chosen,
    });
    const shown: SetupPreviewInput = {
      threshold,
      now: plan.playing.map(({ gameId, ...rest }) => ({ id: gameId, ...rest })),
      common: plan.common.map(({ gameId, ...rest }) => ({ id: gameId, ...rest })),
    };
    remember(key, { chosen, shown });
    return setupPreviewView(shown);
  };

  const opens = (build: (settings: GuildSettings) => ModalBuilder): Handler<ButtonInteraction> => ({
    immediate: true,
    run: async ({ interaction, guildId }) => interaction.showModal(build(await read(guildId))),
  });
  const saves = <T>(
    parse: (fields: SubmittedFields) => Parsed<T>,
    patch: (value: T) => GuildSettingsPatch,
  ): Handler<ModalSubmitInteraction> => ({
    run: async ({ interaction, guildId, respond }) => {
      const parsed = parse(interaction.fields.fields);
      if (!parsed.ok) throw new UserFacingError(parsed.message);
      await deps.changes.change(guildId, patch(parsed.value));
      // Its own text, or whether people are added automatically.
      deps.games.updateIntroductions(guildId);
      await respond.update(await screen(interaction, guildId));
    },
  });
  /** Open problems follow, because there may be no updates channel to post them in. */
  const opened = async <I extends RepliableInteraction>({
    guildId,
    respond,
  }: HandlerContext<I>) => {
    await respond.reply(await home(guildId));
    const { problems } = await deps.games.status(guildId);
    for (const problem of problems.slice(0, MAX_PROBLEMS))
      await respond.reply(problemView(problem));
  };

  const setup: Feature = {
    name: 'setup',
    commands: [
      {
        definition: new SlashCommandBuilder()
          .setName('setup')
          .setDescription('Set up Game Channels and change how it works')
          .setContexts(InteractionContextType.Guild)
          .setDefaultMemberPermissions(permissions)
          .toJSON(),
        run: opened,
      },
      adding.command,
    ],
    buttons: {
      ...guardAll(deps, adding.buttons, ADD_GAME_RULE),
      ...guardAll(
        deps,
        {
          open: { run: opened },
          back: { run: async ({ guildId, respond }) => respond.update(await home(guildId)) },
          rules: opens(rulesModal),
          members: opens(membersModal),
          quiet: opens(quietModal),
          intro: opens(introModal),
          pause: {
            run: async ({ guildId, args, respond }) => {
              await deps.games.setPaused(guildId, args[0] === 'on');
              await respond.update(await home(guildId));
            },
          },
          directory: {
            run: async ({ guildId, respond }) => {
              await deps.games.bringBackDirectory(guildId);
              await respond.update(await home(guildId));
            },
          },
          preview: {
            run: async ({ interaction, guildId, respond }) => {
              const key = keyOf(guildId, interaction);
              await respond.update(await preview(guildId, key, sessions.get(key)?.chosen ?? null));
            },
          },
          on: {
            run: async ({ interaction, guildId, respond, logger }) => {
              const show = async (progress: { done: number; total: number }): Promise<void> => {
                try {
                  const working = progress.done < progress.total;
                  await respond.update(working ? setupWorkingView(progress) : await home(guildId));
                } catch (err) {
                  // Mostly because the message was closed. The channels are made all the same.
                  logger.debug({ err }, 'could not show progress');
                }
              };
              const progress = await deps.games.switchOn({
                guildId,
                // From the message, so that what is created is what the admin sees.
                catalogueIds: [...tickedIn(interaction.message)].flatMap(([, games]) => [...games]),
                onProgress: (now) => void show(now),
              });
              sessions.delete(keyOf(guildId, interaction));
              await show(progress);
            },
          },
        },
        SETUP_RULE,
      ),
      // Also on the card of /welcome-message.
      ...guardAll(
        deps,
        {
          customize: opens((settings) => welcomeModal(settings.welcome)),
          welcome: {
            run: async ({ interaction, guildId, args, respond }) => {
              await deps.changes.change(guildId, { welcome: { enabled: args[0] === 'on' } });
              await respond.update(await screen(interaction, guildId));
            },
          },
        },
        WELCOME_RULE,
      ),
    },
    selects: guardAll(
      deps,
      Object.fromEntries(
        (['now', 'common'] as const).map((which) => [
          which,
          {
            run: async ({ interaction, guildId, respond }) => {
              const key = keyOf(guildId, interaction);
              const ticked = tickedIn(interaction.message);
              ticked.set(ids.setup[which](), new Set(interaction.values.map(Number)));
              const chosen = new Set([...ticked.values()].flatMap((games) => [...games]));
              const session = sessions.get(key);
              if (!session) return respond.update(await preview(guildId, key, chosen));
              // The same list as before: a game must not vanish because someone just closed it.
              const tick = <G extends { id: number }>(games: G[]) =>
                games.map((g) => ({ ...g, ticked: chosen.has(g.id) }));
              const { threshold, now, common } = session.shown;
              const shown = { threshold, now: tick(now), common: tick(common) };
              remember(key, { chosen, shown });
              await respond.update(setupPreviewView(shown));
            },
          } satisfies NonNullable<Feature['selects']>[string],
        ]),
      ),
      SETUP_RULE,
    ),
    modals: {
      ...guardAll(deps, adding.modals, ADD_GAME_RULE),
      ...guardAll(
        deps,
        {
          'save-rules': saves(parseRules, (rules) => rules),
          'save-members': saves(parseMembers, (members) => members),
          'save-quiet': saves(parseQuiet, (quiet) => quiet),
          'save-intro': saves(parseIntro, (intro) => intro),
        },
        SETUP_RULE,
      ),
    },
  };
  const welcome: Feature = {
    name: 'welcome',
    commands: [
      {
        definition: new SlashCommandBuilder()
          .setName('welcome-message')
          .setDescription('Change the message for people who are added to a channel')
          .setContexts(InteractionContextType.Guild)
          .setDefaultMemberPermissions(permissions)
          .toJSON(),
        run: async ({ interaction, guildId, respond }) => {
          const { welcome } = await read(guildId);
          await respond.reply(welcomeCardView({ welcome, userId: interaction.user.id }));
        },
      },
    ],
    modals: guardAll(
      deps,
      { save: saves(parseWelcome, (changed) => ({ welcome: changed })) },
      WELCOME_RULE,
    ),
  };
  return { setup, welcome };
}

const optionSchema = z.object({ value: z.coerce.number().int(), default: z.boolean().optional() });

type Shown = Pick<Message, 'components'>;

/** Calls `visit` with every component of a message, at any depth. */
function eachComponent(message: Shown, visit: (node: object) => void): void {
  const walk = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    visit(node);
    if ('components' in node && Array.isArray(node.components)) node.components.forEach(walk);
    if ('accessory' in node) walk(node.accessory);
  };
  for (const component of message.components) walk(component.toJSON());
}

function hasComponent(message: Shown, customId: string): boolean {
  let found = false;
  eachComponent(message, (node) => {
    if ('custom_id' in node && node.custom_id === customId) found = true;
  });
  return found;
}

/** The games ticked in a preview message, per select. */
export function tickedIn(message: Shown): Map<string, Set<number>> {
  const ticked = new Map<string, Set<number>>();
  const selects: string[] = [ids.setup.now(), ids.setup.common()];
  eachComponent(message, (node) => {
    if ('custom_id' in node && 'options' in node && selects.includes(String(node.custom_id))) {
      const options = z.array(optionSchema).parse(node.options);
      ticked.set(
        String(node.custom_id),
        new Set(options.filter((o) => o.default).map((o) => o.value)),
      );
    }
  });
  return ticked;
}

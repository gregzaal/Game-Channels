import { randomBytes } from 'node:crypto';
import type { Logger } from '@game-channels/core';
import {
  DiscordAPIError,
  Events,
  type AnySelectMenuInteraction,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
  type Interaction,
  type ModalSubmitInteraction,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import { describeError } from '../ops/describeError.js';
import { CircuitOpenError } from '../runtime/circuitBreaker.js';
import type { GuildDispatcher } from '../runtime/dispatcher.js';
import { runInteractive } from '../runtime/requestContext.js';
import { parseCustomId } from './customId.js';
import { Responder, type RepliableInteraction } from './responder.js';

export interface HandlerContext<I extends RepliableInteraction> {
  interaction: I;
  guildId: string;
  /** What followed the action in the custom ID. Always empty for a command. */
  args: string[];
  /** Use this instead of the interaction's own reply methods. */
  respond: Responder;
  logger: Logger;
}

export interface Handler<I extends RepliableInteraction> {
  run: (ctx: HandlerContext<I>) => Promise<void>;
  /** Permissions the person must have, checked on every use. */
  permissions?: bigint;
  /** Replies are shown to everyone. By default only the person sees them. */
  public?: boolean;
  /**
   * Skip the server's queue and the automatic acknowledgement. Needed to open a modal,
   * which must be the first answer. Such a handler must not change anything in the server.
   */
  immediate?: boolean;
}

export interface CommandHandler extends Handler<ChatInputCommandInteraction> {
  definition: RESTPostAPIChatInputApplicationCommandsJSONBody;
  autocomplete?: (interaction: AutocompleteInteraction, guildId: string) => Promise<void>;
}

/**
 * One feature's commands and components. Component handlers are keyed by the action in
 * `gc:<feature>:<action>`.
 */
export interface Feature {
  /** Lower-case letters, digits and hyphens. Posted messages keep it, so never rename it. */
  name: string;
  commands?: CommandHandler[];
  buttons?: Record<string, Handler<ButtonInteraction>>;
  selects?: Record<string, Handler<AnySelectMenuInteraction>>;
  modals?: Record<string, Handler<ModalSubmitInteraction>>;
}

/** Something the person can put right. Its message is shown as it is, and isn't a failure. */
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingError';
  }
}

export interface RouterDeps {
  dispatcher: GuildDispatcher;
  logger: Logger;
  /** False for a server the operator has blocked. */
  isAllowed?: (guildId: string) => Promise<boolean>;
  /** False while another process may be answering for this one, so silence is right. */
  isServing?: () => boolean;
  onCommand?: (name: string, locale: string) => void;
}

const TEXT = {
  notInServer: 'Use this in a server.',
  outdated: 'This is out of date. Run the command again.',
  noPermission: "You don't have permission to do that.",
  notAllowed: "Game Channels isn't available in this server.",
  paused:
    'There were repeated errors in this server, so commands are paused for a moment. Try again in a minute.',
};

export class InteractionRouter {
  private readonly features = new Map<string, Feature>();
  private readonly commands = new Map<string, CommandHandler>();

  constructor(private readonly deps: RouterDeps) {}

  register(feature: Feature): void {
    if (!/^[a-z0-9-]+$/.test(feature.name)) throw new Error(`Bad feature name: ${feature.name}`);
    if (this.features.has(feature.name)) throw new Error(`Feature ${feature.name} already exists`);
    for (const command of feature.commands ?? []) {
      const { name } = command.definition;
      if (this.commands.has(name)) throw new Error(`Command /${name} already exists`);
      this.commands.set(name, command);
    }
    this.features.set(feature.name, feature);
  }

  /** What to register with Discord. */
  get definitions(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
    return [...this.commands.values()].map((c) => c.definition);
  }

  attach(client: Client): () => void {
    const listener = (interaction: Interaction): void => void this.handle(interaction);
    client.on(Events.InteractionCreate, listener);
    return () => void client.off(Events.InteractionCreate, listener);
  }

  /** Never rejects. */
  async handle(interaction: Interaction): Promise<void> {
    if (this.deps.isServing?.() === false) return;
    if (interaction.isAutocomplete()) return this.autocomplete(interaction);
    if (interaction.isChatInputCommand()) {
      const command = this.commands.get(interaction.commandName);
      if (command) this.deps.onCommand?.(interaction.commandName, interaction.locale);
      return this.run(interaction, command, `/${interaction.commandName}`, []);
    }
    if (!interaction.isMessageComponent() && !interaction.isModalSubmit()) return;

    const id = parseCustomId(interaction.customId);
    const feature = id && this.features.get(id.feature);
    const name = id ? `${id.feature}:${id.action}` : 'unknown';
    const args = id?.args ?? [];
    const find = <T>(map: Record<string, T> | undefined): T | undefined =>
      id && map && Object.hasOwn(map, id.action) ? map[id.action] : undefined;
    // An item of an overflow menu has a type of its own, and all that a handler needs of a button.
    if (interaction.isButton() || interaction.isMenuActionItem()) {
      return this.run(interaction as ButtonInteraction, find(feature?.buttons), name, args);
    }
    if (interaction.isModalSubmit()) {
      return this.run(interaction, find(feature?.modals), name, args);
    }
    if (interaction.isAnySelectMenu()) {
      return this.run(interaction, find(feature?.selects), name, args);
    }
  }

  private async run<I extends RepliableInteraction>(
    interaction: I,
    handler: Handler<I> | undefined,
    name: string,
    args: string[],
  ): Promise<void> {
    const { guildId } = interaction;
    const logger = this.deps.logger.child({ guildId, interaction: name });
    const unanswered = (err: unknown): void =>
      logger.warn({ err }, 'could not answer an interaction');
    const respond = new Responder(interaction, handler?.public ?? false, unanswered);
    const refuse = (content: string): Promise<void> => respond.reply({ content }).catch(unanswered);

    if (!guildId) return refuse(TEXT.notInServer);
    if (!handler) return refuse(TEXT.outdated);
    if (handler.permissions && !interaction.memberPermissions?.has(handler.permissions)) {
      return refuse(TEXT.noPermission);
    }

    if (!handler.immediate) respond.startTimer();
    /**
     * Marked as interactive from the inside. Marking it out here would carry over to
     * whatever else the queue runs next.
     */
    const task = (): Promise<string | undefined> =>
      runInteractive(async () => {
        // It may have waited in the queue for a while.
        if (this.deps.isServing?.() === false) return undefined;
        if (!(await this.allowed(guildId, logger))) return TEXT.notAllowed;
        try {
          await handler.run({ interaction, guildId, args, respond, logger });
          return undefined;
        } catch (err) {
          // Caught here, so that it doesn't count towards the server's circuit breaker.
          if (err instanceof UserFacingError) return err.message;
          throw err;
        }
      });
    try {
      const refusal = await (handler.immediate
        ? task()
        : this.deps.dispatcher.dispatch(guildId, name, task, { urgent: true }));
      if (refusal) await refuse(refusal);
    } catch (err) {
      await refuse(this.explain(err, logger));
    } finally {
      respond.stopTimer();
    }
  }

  /** Only a block shuts a server out, so a failed lookup lets people through. */
  private async allowed(guildId: string, logger: Logger): Promise<boolean> {
    try {
      return (await this.deps.isAllowed?.(guildId)) ?? true;
    } catch (err) {
      logger.warn({ err }, 'could not check whether the server is blocked');
      return true;
    }
  }

  /** What to tell the person. The details stay in the log, found by the reference. */
  private explain(err: unknown, logger: Logger): string {
    if (err instanceof CircuitOpenError) return TEXT.paused;
    const reference = randomBytes(4).toString('hex');
    logger.error({ err, reference }, 'interaction failed');
    if (err instanceof DiscordAPIError) {
      return `That didn't work. Discord's answer: ${describeError(err)}. Reference: ${reference}`;
    }
    return `Something went wrong. Try again in a moment. Reference: ${reference}`;
  }

  private async autocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const handler = this.commands.get(interaction.commandName)?.autocomplete;
    const { guildId } = interaction;
    try {
      if (handler && guildId) await runInteractive(() => handler(interaction, guildId));
      else await interaction.respond([]);
    } catch (err) {
      this.deps.logger.warn({ err, command: interaction.commandName }, 'autocomplete failed');
      if (!interaction.responded) await interaction.respond([]).catch(() => undefined);
    }
  }
}

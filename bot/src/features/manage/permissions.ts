/**
 * Who may press a button or send a form. Discord applies the Integrations settings to
 * commands only, so everything else is checked here, on every use. That a message is only
 * seen by one person says nothing: members have such messages too.
 */
import { PermissionFlagsBits } from 'discord.js';
import type { RepliableInteraction } from '../../interactions/responder.js';
import { UserFacingError } from '../../interactions/router.js';

export interface CommandPermissions {
  /** A command's ID, or the application's for what applies to all of its commands. */
  id: string;
  /** 1 a role, 2 a user, 3 a channel. */
  permissions: { id: string; type: number; permission: boolean }[];
}

export interface PermissionSource {
  /** Undefined until the commands are registered. */
  commandId(name: string): string | undefined;
  /** The server's overrides for this bot's commands, from the Discord actions module. */
  fetch(guildId: string): Promise<CommandPermissions[]>;
}

/** A missed change event must not keep a removed grant for good. */
const KEPT_MS = 60 * 60_000;

/** A permission that is enough by itself, or a grant for one of the commands. */
export interface Rule {
  base: bigint;
  commands: readonly string[];
}

const { ManageChannels, ManageGuild } = PermissionFlagsBits;

/** The public cards. */
export const CARD_RULE: Rule = { base: ManageChannels, commands: ['setup'] };
/** The panel of one game. */
export const PANEL_RULE: Rule = { base: ManageChannels, commands: ['setup', 'managegame'] };
/** The parts of `/setup`. */
export const SETUP_RULE: Rule = { base: ManageGuild, commands: ['setup'] };
/** The parts `/welcome-message` shares with it. */
export const WELCOME_RULE: Rule = { base: ManageGuild, commands: ['setup', 'welcome-message'] };
/**
 * Creating a channel with `/addgame`. The command itself is open to everyone, so a grant for
 * it only lets someone ask, and must never be listed here.
 */
export const ADD_GAME_RULE: Rule = { base: ManageChannels, commands: ['setup', 'managegame'] };

const ROLE = 1;
const USER = 2;

export class CardPermissions {
  private readonly cache = new Map<string, { at: number; value: CommandPermissions[] }>();

  constructor(
    private readonly source: PermissionSource,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** On `applicationCommandPermissionsUpdate`. */
  invalidate(guildId: string): void {
    // Kept, but old, in case the next look fails.
    const kept = this.cache.get(guildId);
    if (kept) kept.at = -Infinity;
  }

  async allows(
    interaction: RepliableInteraction,
    guildId: string,
    rule: Rule = CARD_RULE,
  ): Promise<boolean> {
    if (interaction.memberPermissions?.has(rule.base)) return true;
    const overrides = await this.load(guildId);
    return rule.commands.some((name) => this.granted(interaction, guildId, overrides, name));
  }

  private granted(
    interaction: RepliableInteraction,
    guildId: string,
    overrides: CommandPermissions[],
    name: string,
  ): boolean {
    // Only the command's own overrides. Allowing the whole bot for a role lets it use /games
    // and /addgame, and must not make admins of everyone in it.
    const command = this.source.commandId(name);
    const entry = overrides.find((o) => o.id === command);
    if (!entry) return false;

    const userId = interaction.user.id;
    const own = entry.permissions.find((p) => p.type === USER && p.id === userId);
    if (own) return own.permission;

    const roles = interaction.member?.roles;
    const held = new Set(!roles ? [] : Array.isArray(roles) ? roles : roles.cache.keys());
    // The everyone role has the server's ID, and counts only if nothing else does.
    const byRole = entry.permissions.filter(
      (p) => p.type === ROLE && p.id !== guildId && held.has(p.id),
    );
    if (byRole.length) return byRole.some((p) => p.permission);
    return entry.permissions.some((p) => p.type === ROLE && p.id === guildId && p.permission);
  }

  private async load(guildId: string): Promise<CommandPermissions[]> {
    const kept = this.cache.get(guildId);
    if (kept && this.now() - kept.at < KEPT_MS) return kept.value;
    try {
      const value = await this.source.fetch(guildId);
      this.cache.set(guildId, { at: this.now(), value });
      return value;
    } catch {
      // An old answer is better than none. With none, this is said to the person and
      // doesn't count as a failure of the server, or presses could pause it.
      if (kept) return kept.value;
      throw new UserFacingError('Your permissions could not be checked. Try again in a moment.');
    }
  }
}

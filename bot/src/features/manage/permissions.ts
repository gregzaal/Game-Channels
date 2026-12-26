/**
 * Who may press the buttons on a public card: anyone with Manage Channels, or anyone the
 * server has granted `/setup` in Integrations. Discord applies those grants to commands
 * only, so buttons have to be checked here.
 */
import { PermissionFlagsBits } from 'discord.js';
import type { RepliableInteraction } from '../../interactions/responder.js';

export interface CommandPermissions {
  /** A command's ID, or the application's for what applies to all of its commands. */
  id: string;
  /** 1 a role, 2 a user, 3 a channel. */
  permissions: { id: string; type: number; permission: boolean }[];
}

export interface PermissionSource {
  applicationId: string;
  /** Undefined until the commands are registered. */
  setupCommandId(): string | undefined;
  /** The server's overrides for this bot's commands, from the Discord actions module. */
  fetch(guildId: string): Promise<CommandPermissions[]>;
}

/** A missed change event must not keep a removed grant for good. */
const KEPT_MS = 60 * 60_000;

const ROLE = 1;
const USER = 2;

export class CardPermissions {
  private readonly cache = new Map<string, { at: number; value: CommandPermissions[] }>();

  constructor(
    private readonly source: PermissionSource,
    private readonly now: () => number = Date.now,
  ) {}

  /** On `applicationCommandPermissionsUpdate`. */
  invalidate(guildId: string): void {
    this.cache.delete(guildId);
  }

  async allows(interaction: RepliableInteraction, guildId: string): Promise<boolean> {
    if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels)) return true;
    const overrides = await this.load(guildId);
    const command = this.source.setupCommandId();
    // A command's own overrides replace the application's, they don't add to them.
    const entry =
      overrides.find((o) => o.id === command) ??
      overrides.find((o) => o.id === this.source.applicationId);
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
    const value = await this.source.fetch(guildId);
    this.cache.set(guildId, { at: this.now(), value });
    return value;
  }
}

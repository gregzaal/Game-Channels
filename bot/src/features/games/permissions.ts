import { subjects, type Cards } from './cards.js';
import type { GamesContext } from './context.js';
import { missingEssentials } from './discordActions.js';
import type { StepResult } from './engine.js';

const RECHECK_MS = 10 * 60_000;

/** Holds a server's changes back while the bot lacks a permission, with one card about it. */
export class PermissionCheck {
  /** Servers with a card that this process knows of. */
  private readonly short = new Set<string>();

  constructor(
    private readonly ctx: GamesContext,
    private readonly cards: Cards,
  ) {}

  isShort(guildId: string): boolean {
    return this.short.has(guildId);
  }

  /** Null when everything is there. */
  async hold(guildId: string): Promise<Extract<StepResult, { kind: 'wait' }> | null> {
    const held = this.ctx.deps.discord.botPermissions(guildId);
    if (held === null) return { kind: 'wait', reason: 'server unavailable', ms: RECHECK_MS };
    const missing = missingEssentials(held);
    if (missing.length === 0) {
      if (this.short.delete(guildId)) await this.cards.solved(guildId, subjects.permissions);
      return null;
    }
    this.short.add(guildId);
    await this.cards.problem({
      guildId,
      subject: subjects.permissions,
      text: `The bot is missing ${missing.length === 1 ? 'a permission' : 'permissions'} in this server: **${missing.join(', ')}**. No channels are changed until ${missing.length === 1 ? 'it is' : 'they are'} back, and then everything carries on by itself.`,
    });
    return { kind: 'wait', reason: `missing ${missing.join(', ')}`, ms: RECHECK_MS };
  }

  /** After a restart, a card may be open although all is well. */
  async clear(guildId: string): Promise<void> {
    this.short.delete(guildId);
    await this.cards.solved(guildId, subjects.permissions);
  }
}

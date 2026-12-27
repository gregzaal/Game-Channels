import { z } from 'zod';
import { PLACED_BY, type AccessMode, type PlacedBy } from './gameTypes.js';
import type { Overwrite, OverwriteChange } from './overwrites.js';

const bits = z
  .string()
  .regex(/^\d+$/)
  .transform((s) => BigInt(s));

/**
 * `guild_games.pre_archive`: what to put back when an archived game returns. Unknown keys
 * are kept, so an older build that copies the value doesn't lose a newer one's.
 */
export const preArchiveSchema = z
  .object({
    /** Who archived it. A game a person archived never comes back by itself. */
    by: z.enum(['quiet', 'person']),
    /** The category it came from, and goes back to. */
    categoryId: z.string().nullable(),
    /** Who chose that category. Missing in what older builds saved. */
    placedBy: z.enum(PLACED_BY).optional(),
    overwrites: z.array(
      z.object({
        id: z.string(),
        type: z.union([z.literal(0), z.literal(1)]),
        allow: bits,
        deny: bits,
      }),
    ),
  })
  .passthrough();

export type PreArchive = z.output<typeof preArchiveSchema>;

/** The JSON to store. Bits are strings, because JSON has no bigint. */
export function serialisePreArchive(value: {
  by: 'quiet' | 'person';
  categoryId: string | null;
  placedBy?: PlacedBy | undefined;
  overwrites: readonly Overwrite[];
}): z.input<typeof preArchiveSchema> {
  return {
    by: value.by,
    categoryId: value.categoryId,
    ...(value.placedBy ? { placedBy: value.placedBy } : {}),
    overwrites: value.overwrites.map((o) => ({
      id: o.id,
      type: o.type,
      allow: o.allow.toString(),
      deny: o.deny.toString(),
    })),
  };
}

export type ArchiveStep =
  /** Run `planDemotion` to its end first, so an archive holds no role. */
  | { kind: 'demote' }
  /** Save `preArchiveSchema` data and the state `archiving`, before anything changes. */
  | { kind: 'save' }
  /**
   * Make it read-only and move it. When `planOverwrites` answers with a single
   * `replace_all`, send both in one request. Otherwise send its writes first, then the
   * move, so the channel is never in the archive and still open.
   */
  | { kind: 'close'; change: OverwriteChange };

export interface ArchivableGame {
  accessMode: AccessMode;
  members: number;
  /** Overwrites on the channel that aren't a member's own entry. */
  otherEntries: number;
}

/**
 * How to archive a game. Its members can still read it.
 *
 * A game too large for overwrites keeps its role. Every channel moves, also from a category
 * a person chose, because it goes back there when it returns.
 */
export function planArchive(game: ArchivableGame, limits: { directMax: number }): ArchiveStep[] {
  const hasRole = game.accessMode !== 'direct' && game.accessMode !== 'thread';
  const fits = game.members + game.otherEntries <= limits.directMax;
  return [
    ...(hasRole && fits ? [{ kind: 'demote' as const }] : []),
    { kind: 'save' },
    { kind: 'close', change: { lock: true } },
  ];
}

/**
 * The overwrite change that reopens an archived channel.
 *
 * It starts from what the channel holds now and gives back only the bits archiving took.
 * Writing the saved list back as a whole would undo every leave, join and hand-made
 * change since. The saved list is there for `@everyone`'s old bits.
 *
 * @param members everyone `joining` or `joined` now
 * @param ownEntries people with View through their own overwrite now
 */
export function planRestoreAccess(input: {
  saved: PreArchive | null;
  members: readonly string[];
  ownEntries: ReadonlySet<string>;
  /** The game's role if it kept one, or null. */
  roleId: string | null;
}): OverwriteChange {
  const members = new Set(input.members);
  return {
    unlock: { before: input.saved?.overwrites ?? null },
    showRole: input.roleId,
    show: input.roleId === null ? input.members.filter((id) => !input.ownEntries.has(id)) : [],
    hide: [...input.ownEntries].filter((id) => !members.has(id)),
  };
}

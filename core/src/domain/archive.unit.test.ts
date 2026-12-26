import { describe, expect, it } from 'vitest';
import {
  planArchive,
  planRestoreAccess,
  preArchiveSchema,
  serialisePreArchive,
  type ArchivableGame,
} from './archive.js';
import { BOT_ACCESS, PERMISSIONS, planOverwrites, type Overwrite } from './overwrites.js';

const VIEW = PERMISSIONS.viewChannel;
const member = (id: string): Overwrite => ({ id, type: 1, allow: VIEW, deny: 0n });

describe('pre_archive', () => {
  it('survives JSON, with bits beyond what a number can hold and keys it does not know', () => {
    const value = {
      by: 'quiet' as const,
      categoryId: '5',
      overwrites: [{ id: '1', type: 0 as const, allow: 1n << 60n, deny: VIEW }],
    };
    const stored = JSON.parse(JSON.stringify({ ...serialisePreArchive(value), later: 1 }));
    expect(preArchiveSchema.parse(stored)).toEqual({ ...value, later: 1 });
  });
});

describe('planArchive', () => {
  const game = (over: Partial<ArchivableGame> = {}): ArchivableGame => ({
    accessMode: 'direct',
    placedBy: 'bot',
    members: 20,
    otherEntries: 2,
    ...over,
  });
  const kinds = (over: Partial<ArchivableGame>) =>
    planArchive(game(over), { directMax: 900 }).map((s) => s.kind);

  it('saves, then closes and moves', () => {
    expect(planArchive(game(), { directMax: 900 })).toEqual([
      { kind: 'save' },
      { kind: 'close', change: { lock: true }, move: true },
    ]);
  });

  it('gives a role back first, unless there are too many members for overwrites', () => {
    expect(kinds({ accessMode: 'role', members: 200 })).toEqual(['demote', 'save', 'close']);
    expect(kinds({ accessMode: 'demoting' })).toEqual(['demote', 'save', 'close']);
    expect(kinds({ accessMode: 'role', members: 899 })).toEqual(['save', 'close']);
  });

  it('closes a channel a person placed without moving it', () => {
    expect(planArchive(game({ placedBy: 'person' }), { directMax: 900 }).at(-1)).toMatchObject({
      kind: 'close',
      move: false,
    });
  });
});

describe('planRestoreAccess', () => {
  const base = { guildId: 'g', botId: 'b', botPermissions: PERMISSIONS.administrator };
  const before: Overwrite[] = [
    { id: 'b', type: 1, allow: BOT_ACCESS, deny: 0n },
    { id: 'g', type: 0, allow: 0n, deny: VIEW | PERMISSIONS.addReactions },
    member('stays'),
    member('leaves'),
  ];

  it('reopens the channel for the members it has now', () => {
    const locked = planOverwrites({ ...base, current: before, change: { lock: true } });
    if (!locked.ok) throw new Error('unexpected');
    // Changed by an admin while it was archived.
    const current = [...locked.desired, { id: 'mods', type: 0 as const, allow: VIEW, deny: 0n }];
    const saved = preArchiveSchema.parse(
      serialisePreArchive({ by: 'quiet', categoryId: null, overwrites: before }),
    );
    const change = planRestoreAccess({
      saved,
      members: ['stays', 'joins'],
      ownEntries: new Set(['stays', 'leaves']),
      roleId: null,
    });
    const restored = planOverwrites({ ...base, current, change });
    if (!restored.ok) throw new Error('unexpected');
    expect(restored.desired.map((o) => o.id).sort()).toEqual(['b', 'g', 'joins', 'mods', 'stays']);
    expect(restored.desired.find((o) => o.id === 'g')).toEqual(before[1]);
  });

  it('keeps using the role of a game that kept one', () => {
    expect(
      planRestoreAccess({ saved: null, members: ['a'], ownEntries: new Set(), roleId: 'r' }),
    ).toEqual({ unlock: { before: null }, showRole: 'r', show: [], hide: [] });
  });
});

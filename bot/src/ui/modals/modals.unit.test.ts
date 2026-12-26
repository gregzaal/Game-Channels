import { describe, expect, it } from 'vitest';
import {
  COUNTS,
  HOSTILE,
  ROLES,
  checkModal,
  fields,
  list,
  longName,
  snowflake,
} from '../testUtils.js';
import { addGameModal, parseAddGame } from './addGame.js';
import { chooserModal, leavableIds, parseChooser } from './chooser.js';
import { deleteModal, parseDelete } from './delete.js';
import { editGameModal, parseEditGame } from './editGame.js';
import { membersModal, parseMembers } from './members.js';
import { mergeModal, parseMerge } from './merge.js';
import { oldArchivesModal, parseOldArchives } from './oldArchives.js';
import { parseQuiet, quietModal } from './quiet.js';
import { parseRules, rulesModal } from './rules.js';
import { parseWelcome, welcomeModal } from './welcome.js';

const games = (n: number) => list(n, (i) => ({ id: i + 1, name: longName(i), week: i % 9 }));

describe('game picker', () => {
  it('is not opened with nothing to choose', () => {
    expect(chooserModal({ games: [], joinedIds: [], openedAt: 1 })).toBeNull();
  });

  it.each([1, 5, 25, 26, 50, 51, 88, 100, 101, 125, 126, 480])('fits %i games', (n) => {
    const joinedIds = list(Math.min(n, 30), (i) => n - i);
    const json = checkModal(chooserModal({ games: games(n), joinedIds, openedAt: Date.now() }));
    const text = JSON.stringify(json);
    const offered = new Set([...text.matchAll(/"value":"(\d+)"/g)].map((m) => Number(m[1])));
    expect(offered.size).toBe(n > 125 ? 100 : n);
    for (const id of joinedIds) expect(offered.has(id)).toBe(true);
    expect(text.includes('Use /join')).toBe(n > 125);
  });

  it('reads every group, and bounds what can be read as leaving', () => {
    expect(parseChooser(fields({ g0: { values: ['1'] }, g1: { values: ['2', '3'] } }))).toEqual({
      ok: true,
      value: { selected: [1, 2, 3] },
    });
    expect(parseChooser(fields({ g0: { values: ['x'] } })).ok).toBe(false);
    expect(leavableIds(list(300, (i) => 300 - i))).toEqual(list(100, (i) => i + 1));
  });
});

describe('forms', () => {
  it('rules round trip, including an unusual threshold', () => {
    checkModal(rulesModal({ createMode: 'ask', threshold: 7, updatesChannelId: null }));
    checkModal(
      rulesModal({
        createMode: 'auto',
        threshold: 4,
        updatesChannelId: snowflake(1),
      }),
    );
    expect(
      parseRules(
        fields({
          mode: { value: 'manual' },
          need: { values: ['7'] },
          updates: { values: [snowflake(1)] },
        }),
      ),
    ).toEqual({
      ok: true,
      value: {
        createMode: 'manual',
        threshold: 7,
        updatesChannelId: snowflake(1),
      },
    });
    expect(parseRules(fields({})).ok).toBe(false);
  });

  it('quiet channels round trip', () => {
    for (const quietDays of [null, 30, 60, 90]) {
      checkModal(quietModal({ quietDays }));
      const quiet = { values: [String(quietDays ?? 'never')] };
      expect(parseQuiet(fields({ quiet }))).toEqual({ ok: true, value: { quietDays } });
    }
    // Neither of these may read as "never".
    expect(parseQuiet(fields({})).ok).toBe(false);
    expect(parseQuiet(fields({ quiet: { values: ['7'] } })).ok).toBe(false);
  });

  it('members round trip, and a missing role field is refused', () => {
    checkModal(membersModal({ autoJoin: true, trackRoleIds: ROLES }));
    checkModal(membersModal({ autoJoin: false, trackRoleIds: [] }));
    expect(parseMembers(fields({ add: { value: false }, roles: { values: [] } }))).toEqual({
      ok: true,
      value: { autoJoin: false, trackRoleIds: [] },
    });
    expect(parseMembers(fields({ add: { value: true } })).ok).toBe(false);
  });

  it('welcome round trip', () => {
    checkModal(welcomeModal({ text: 'w'.repeat(500), ping: true, roleIds: ROLES }));
    const input = { msg: { value: 'Hi {user}' }, how: { value: 'ping' }, wroles: { values: [] } };
    expect(parseWelcome(fields(input))).toEqual({
      ok: true,
      value: { text: 'Hi {user}', ping: true, roleIds: [] },
    });
    expect(parseWelcome(fields({ ...input, msg: { value: '  ' } })).ok).toBe(false);
  });

  it('edit round trip', () => {
    for (const n of COUNTS.slice(1)) {
      checkModal(
        editGameModal({
          id: 1,
          name: longName(1),
          matchNames: list(n, longName),
          channelId: n > 25 ? null : snowflake(1),
        }),
      );
    }
    expect(
      parseEditGame(
        fields({
          name: { value: HOSTILE },
          names: { value: 'A\n\n B \nA' },
          channel: { values: [] },
        }),
      ),
    ).toEqual({ ok: true, value: { name: 'everyone **x**', names: ['A', 'B'], channelId: null } });
    expect(parseEditGame(fields({ name: { value: ' ' }, names: { value: 'A' } }))).toMatchObject({
      ok: false,
      message: 'A display name and at least one name to look for are needed.',
    });
  });

  it.each(COUNTS)('merge round trip with %i other games', (n) => {
    const built = mergeModal({
      customId: 'gc:mg:save-merge:1',
      name: longName(1),
      others: games(n),
      intoId: n,
      channelName: 'w'.repeat(100),
    });
    if (!n) return expect(built).toBeNull();
    checkModal(built);
    expect(JSON.stringify(built!.toJSON())).toContain(`"value":"${n}"`);
  });

  it('merge reads exactly one choice', () => {
    expect(
      parseMerge(
        fields({ into0: { values: [] }, into1: { values: ['4'] }, old: { value: 'delete' } }),
      ),
    ).toEqual({ ok: true, value: { into: 4, old: 'delete' } });
    expect(parseMerge(fields({ into0: { values: ['4'] } }))).toEqual({
      ok: true,
      value: { into: 4, old: null },
    });
    expect(parseMerge(fields({ into0: { values: ['4'] }, into1: { values: ['5'] } })).ok).toBe(
      false,
    );
    expect(parseMerge(fields({})).ok).toBe(false);
  });

  it('delete needs the box ticked', () => {
    checkModal(deleteModal({ id: 1, name: longName(1), channelName: longName(2), hasRole: true }));
    expect(parseDelete(fields({ sure: { values: ['yes'] } })).ok).toBe(true);
    expect(parseDelete(fields({ sure: { values: [] } }))).toEqual({
      ok: false,
      message: 'Tick the box to confirm.',
    });
  });

  it('add a game round trip', () => {
    checkModal(addGameModal());
    checkModal(addGameModal({ role: true }));
    expect(parseAddGame(fields({ name: { value: 'Hades II' }, channel: { values: [] } }))).toEqual({
      ok: true,
      value: { name: 'Hades II', channelId: null, roleId: null },
    });
    expect(parseAddGame(fields({ name: { value: '<@1>' } })).ok).toBe(false);
  });

  it('old archives round trip', () => {
    checkModal(oldArchivesModal({ deleteArchivedAfterDays: null }));
    expect(parseOldArchives(fields({ purge: { values: ['730'] } }))).toEqual({
      ok: true,
      value: { deleteArchivedAfterDays: 730 },
    });
  });
});

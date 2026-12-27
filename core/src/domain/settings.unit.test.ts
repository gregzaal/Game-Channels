import { describe, expect, it } from 'vitest';
import {
  applySettingsPatch,
  DEFAULT_WELCOME_TEXT,
  defaultIntroText,
  parseGuildSettings,
  type GuildSettingsPatch,
} from './settings.js';

const NOW = new Date('2026-12-26T12:00:00.000Z');
const ROLE = '123456789012345678';

describe('parseGuildSettings', () => {
  it('fills in every default', () => {
    expect(parseGuildSettings({})).toEqual({
      enabled: false,
      createMode: 'auto',
      threshold: 4,
      autoJoin: true,
      trackRoleIds: [],
      introText: null,
      welcome: { enabled: false, ping: false, text: DEFAULT_WELCOME_TEXT, roleIds: [] },
      updatesChannelId: null,
      channelOrder: 'active',
      quietDays: 60,
      deleteArchivedAfterDays: null,
      deleteArchivedSetAt: null,
      trackingSince: null,
      switchedOnAt: null,
    });
    expect(DEFAULT_WELCOME_TEXT).toBe('Hey {user}! Welcome to the **{game}** channel!');
  });

  it('promises adding in the introduction only where everyone is added', () => {
    const intro = (patch: object) => defaultIntroText(parseGuildSettings(patch));
    expect(intro({})).toBe(
      '# {game}\nWelcome to the **{game}** channel!\n\nThere are `{num}` players here.\n\nAnyone who plays it is added automatically. Have fun!',
    );
    for (const patch of [{ autoJoin: false }, { trackRoleIds: [ROLE] }]) {
      expect(intro(patch)).toBe(
        '# {game}\nWelcome to the **{game}** channel!\n\nThere are `{num}` players here.\n\nHave fun!',
      );
    }
  });

  it('fills in the rest of a partial welcome', () => {
    expect(parseGuildSettings({ welcome: { enabled: true } }).welcome).toEqual({
      enabled: true,
      ping: false,
      text: DEFAULT_WELCOME_TEXT,
      roleIds: [],
    });
  });

  it('keeps null apart from missing for quiet channels', () => {
    expect(parseGuildSettings({ quietDays: null }).quietDays).toBeNull();
    expect(parseGuildSettings({}).quietDays).toBe(60);
  });

  it('refuses a corrupt role filter instead of tracking everyone', () => {
    expect(() => parseGuildSettings({ trackRoleIds: 'members' })).toThrow();
    expect(() => parseGuildSettings({ trackRoleIds: ['members'] })).toThrow();
  });

  it.each([
    { threshold: 1 },
    { threshold: 21 },
    { threshold: 4.5 },
    { quietDays: 45 },
    { deleteArchivedAfterDays: 30 },
    { createMode: 'sometimes' },
    { welcome: { text: 'x'.repeat(501) } },
    { welcome: { text: '  ' } },
    { trackRoleIds: Array.from({ length: 11 }, () => ROLE) },
  ])('refuses %j', (raw) => {
    expect(() => parseGuildSettings(raw)).toThrow();
  });
});

describe('applySettingsPatch', () => {
  it('writes only what changed', () => {
    expect(applySettingsPatch({}, { threshold: 6 }, NOW)).toEqual({ threshold: 6 });
  });

  it('keeps keys it does not know, at both levels', () => {
    const stored = { future: { a: 1 }, threshold: 3, welcome: { colour: 'lime', ping: true } };
    expect(applySettingsPatch(stored, { threshold: 5, welcome: { enabled: true } }, NOW)).toEqual({
      future: { a: 1 },
      threshold: 5,
      welcome: { colour: 'lime', ping: true, enabled: true },
    });
    expect(stored.threshold).toBe(3);
    expect(stored.welcome).toEqual({ colour: 'lime', ping: true });
  });

  it('refuses unknown keys in the change itself', () => {
    expect(() => applySettingsPatch({}, { nope: 1 } as GuildSettingsPatch, NOW)).toThrow();
    expect(() =>
      applySettingsPatch({}, { deleteArchivedSetAt: null } as GuildSettingsPatch, NOW),
    ).toThrow();
  });

  it('refuses to write over settings it cannot read', () => {
    expect(() => applySettingsPatch({ threshold: 'x' }, { enabled: true }, NOW)).toThrow();
  });

  it('stamps when deleting old archives was switched on, changed or off', () => {
    const on = applySettingsPatch({}, { deleteArchivedAfterDays: 730 }, NOW);
    expect(on.deleteArchivedSetAt).toBe(NOW.toISOString());

    const later = new Date('2027-02-01T00:00:00.000Z');
    const same = applySettingsPatch(on, { deleteArchivedAfterDays: 730 }, later);
    expect(same.deleteArchivedSetAt).toBe(NOW.toISOString());

    const shorter = applySettingsPatch(on, { deleteArchivedAfterDays: 365 }, later);
    expect(shorter.deleteArchivedSetAt).toBe(later.toISOString());

    const off = applySettingsPatch(on, { deleteArchivedAfterDays: null }, later);
    expect(off.deleteArchivedSetAt).toBeNull();
  });

  it('is the same when repeated', () => {
    const patch: GuildSettingsPatch = { welcome: { ping: true }, trackRoleIds: [ROLE] };
    const once = applySettingsPatch({}, patch, NOW);
    expect(applySettingsPatch(once, patch, NOW)).toEqual(once);
  });
});

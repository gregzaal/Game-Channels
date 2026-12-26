import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GuildRepository } from './guilds.js';
import type { PgTestEnv } from '../test/pgContainer.js';
import { startPostgres } from '../test/pgContainer.js';

describe('GuildRepository (integration)', () => {
  let env: PgTestEnv;
  let repo: GuildRepository;

  beforeAll(async () => {
    env = await startPostgres();
    repo = new GuildRepository(env.handle.db);
  });

  afterAll(async () => {
    await env?.stop();
  });

  it('ensure() is idempotent and creates a trial guild', async () => {
    const a = await repo.ensure('g-1');
    const b = await repo.ensure('g-1');
    expect(a.guildId).toBe('g-1');
    expect(a.authStatus).toBe('trial');
    expect(b.guildId).toBe('g-1');
    expect(b.createdAt.getTime()).toBe(a.createdAt.getTime());
  });

  it('isEntitled reflects auth status and SELF_HOSTED bypass', async () => {
    await repo.ensure('g-2');
    expect(await repo.isEntitled('g-2', false)).toBe(true); // trial
    await repo.transitionAuth({ guildId: 'g-2', toStatus: 'expired' });
    expect(await repo.isEntitled('g-2', false)).toBe(false);
    expect(await repo.isEntitled('g-2', true)).toBe(true); // self-hosted bypass
    await repo.transitionAuth({ guildId: 'g-2', toStatus: 'blocked' });
    expect(await repo.isEntitled('g-2', true)).toBe(false); // kill-switch wins
  });

  it('unknown guilds default to entitled trial', async () => {
    expect(await repo.isEntitled('never-seen', false)).toBe(true);
  });

  it('transitionAuth writes the guild and an audit event atomically', async () => {
    await repo.ensure('g-3');
    const updated = await repo.transitionAuth({
      guildId: 'g-3',
      toStatus: 'active',
      reason: 'payment',
      actor: 'agent',
    });
    expect(updated.authStatus).toBe('active');

    const ops = await env.handle.db.query.opsAudit.findMany({
      where: (o, { eq }) => eq(o.target, 'g-3'),
    });
    expect(ops).toHaveLength(1);
    expect(ops[0]?.action).toBe('guild.auth.active');
    expect(ops[0]?.actor).toBe('agent');
    expect(ops[0]?.details).toMatchObject({ from: 'trial', to: 'active', reason: 'payment' });
  });

  it('updateSettings merges into the settings jsonb', async () => {
    await repo.ensure('g-4');
    await repo.updateSettings('g-4', { prefix: '!', limit: 5 });
    const after = await repo.updateSettings('g-4', { limit: 10 });
    expect(after.settings).toMatchObject({ prefix: '!', limit: 10 });
  });

  /**
   * A game alias is keyed by the game's name as Discord reported it, which can hold half of a
   * surrogate pair, and Postgres refuses that in jsonb (22P02), so the alias was never saved.
   */
  it('stores settings text holding half of a surrogate pair, with the half replaced', async () => {
    await repo.ensure('g-sur');
    await repo.updateSettings('g-sur', { aliases: { 'Game \uD83C': 'G' } });
    await repo.fillSettingsGaps('g-sur', { general: 'Voice \uDC00' });
    await repo.mergeSettings('g-sur', () => ({
      patch: { aliases: { 'Game \uD83C': 'G', 'Other \uD83D': 'O' } },
      result: null,
    }));
    expect((await repo.ensure('g-sur')).settings).toEqual({
      aliases: { 'Game \uFFFD': 'G', 'Other \uFFFD': 'O' },
      general: 'Voice \uFFFD',
    });
  });

  describe('mergeSettings key removal', () => {
    /** Concat can add and overwrite but cannot delete, so removal is its own step. */
    it('removes the named keys and leaves the rest alone', async () => {
      await repo.ensure('g-rm-1');
      await repo.updateSettings('g-rm-1', {
        general: 'Voice',
        channel_name_template: 'Room ##',
        enabled: true,
      });

      await repo.mergeSettings('g-rm-1', () => ({
        patch: { enabled: false },
        remove: ['general', 'channel_name_template'],
        result: null,
      }));

      const row = await repo.ensure('g-rm-1');
      expect(Object.keys(row.settings).sort()).toEqual(['enabled']);
      expect(row.settings.enabled).toBe(false);
    });

    it('is a no-op for a key that was not there', async () => {
      await repo.ensure('g-rm-2');
      await repo.updateSettings('g-rm-2', { enabled: true });

      await repo.mergeSettings('g-rm-2', () => ({
        patch: {},
        remove: ['general', 'problem_alerts'],
        result: null,
      }));

      expect((await repo.ensure('g-rm-2')).settings).toEqual({ enabled: true });
    });

    /** The existing shape has to keep working, since every other caller uses it. */
    it('still merges when nothing is removed', async () => {
      await repo.ensure('g-rm-3');
      await repo.mergeSettings('g-rm-3', () => ({ patch: { general: 'Voice' }, result: null }));
      await repo.mergeSettings('g-rm-3', () => ({ patch: { enabled: true }, result: null }));
      expect((await repo.ensure('g-rm-3')).settings).toEqual({ general: 'Voice', enabled: true });
    });

    /** Sees what is stored, so a caller can decide what to remove from it. */
    it('hands the decide callback the stored blob', async () => {
      await repo.ensure('g-rm-4');
      await repo.updateSettings('g-rm-4', { general: 'Voice', log_level: 3 });
      const seen = await repo.mergeSettings('g-rm-4', (existing) => ({
        patch: {},
        result: Object.keys(existing?.settings ?? {}).sort(),
      }));
      expect(seen).toEqual(['general', 'log_level']);
    });
  });

  it('recordMemberCount writes only when the count changes', async () => {
    await repo.recordMemberCount('g-count', 10, new Date('2026-01-01T00:00:00Z'));
    await repo.recordMemberCount('g-count', 10, new Date('2026-01-02T00:00:00Z'));
    const same = await repo.getOrThrow('g-count');
    expect(same.memberCount).toBe(10);
    expect(same.memberCountUpdatedAt?.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    await repo.recordMemberCount('g-count', 11, new Date('2026-01-03T00:00:00Z'));
    expect((await repo.getOrThrow('g-count')).memberCount).toBe(11);
  });

  describe('guild locale telemetry', () => {
    const PAST = new Date('2025-01-01T00:00:00.000Z');

    it('recordIdentity stores preferredLocale, skips no-op writes, trims/caps, and updates changes', async () => {
      await repo.recordIdentity('g-loc-1', {
        name: 'Alpha',
        iconHash: null,
        ownerId: '100',
        preferredLocale: ' de ',
      });
      const first = await repo.getOrThrow('g-loc-1');
      expect(first.preferredLocale).toBe('de');

      // Backdate updated_at so a spurious UPDATE would visibly move it.
      await env.handle.pool.query('UPDATE guilds SET updated_at = $1 WHERE guild_id = $2', [
        PAST,
        'g-loc-1',
      ]);

      // Identical values are a no-op (updatedAt must stay at PAST).
      await repo.recordIdentity('g-loc-1', {
        name: 'Alpha',
        iconHash: null,
        ownerId: '100',
        preferredLocale: 'de',
      });
      const unchanged = await repo.getOrThrow('g-loc-1');
      expect(unchanged.updatedAt.getTime()).toBe(PAST.getTime());

      // Changing only preferredLocale writes the new value (capped at 32 chars).
      const longLocale = 'x'.repeat(40);
      await repo.recordIdentity('g-loc-1', {
        name: 'Alpha',
        iconHash: null,
        ownerId: '100',
        preferredLocale: longLocale,
      });
      const capped = await repo.getOrThrow('g-loc-1');
      expect(capped.preferredLocale).toBe('x'.repeat(32));
      expect(capped.updatedAt.getTime()).toBeGreaterThan(PAST.getTime());

      // Blank string normalizes to null.
      await repo.recordIdentity('g-loc-1', {
        name: 'Alpha',
        iconHash: null,
        ownerId: '100',
        preferredLocale: '   ',
      });
      expect((await repo.getOrThrow('g-loc-1')).preferredLocale).toBeNull();

      await repo.recordIdentity('g-loc-1', {
        name: 'Alpha',
        iconHash: null,
        ownerId: '100',
        preferredLocale: 'ja',
      });

      // Omitting preferredLocale leaves the existing value untouched.
      await repo.recordIdentity('g-loc-1', {
        name: 'Alpha Renamed',
        iconHash: null,
        ownerId: '100',
      });
      const renamed = await repo.getOrThrow('g-loc-1');
      expect(renamed.name).toBe('Alpha Renamed');
      expect(renamed.preferredLocale).toBe('ja');
    });

    it('recordFirstCommandLocale creates a row if absent and is strictly write-once', async () => {
      await repo.recordFirstCommandLocale('g-loc-new', 'pt-BR');
      const created = await repo.getOrThrow('g-loc-new');
      expect(created.firstCommandLocale).toBe('pt-BR');

      await env.handle.pool.query('UPDATE guilds SET updated_at = $1 WHERE guild_id = $2', [
        PAST,
        'g-loc-new',
      ]);

      // A second call with a different locale must NOT overwrite it or touch updatedAt.
      await repo.recordFirstCommandLocale('g-loc-new', 'en-US');
      const after = await repo.getOrThrow('g-loc-new');
      expect(after.firstCommandLocale).toBe('pt-BR');
      expect(after.updatedAt.getTime()).toBe(PAST.getTime());
    });

    it('recordFirstCommandLocale stamps an existing row once, trims/caps, and ignores blanks', async () => {
      await repo.ensure('g-loc-existing');
      await repo.recordFirstCommandLocale('g-loc-existing', '   ');
      expect((await repo.getOrThrow('g-loc-existing')).firstCommandLocale).toBeNull();

      await repo.recordFirstCommandLocale('g-loc-existing', ` ${'y'.repeat(40)} `);
      expect((await repo.getOrThrow('g-loc-existing')).firstCommandLocale).toBe('y'.repeat(32));

      await repo.recordFirstCommandLocale('g-loc-existing', 'de');
      expect((await repo.getOrThrow('g-loc-existing')).firstCommandLocale).toBe('y'.repeat(32));
    });

    it('recordFirstCommandLocale settles cleanly under concurrent first commands', async () => {
      await repo.ensure('g-loc-race');
      const candidates = ['de', 'fr', 'ja', 'ko', 'pl'];
      await Promise.all(
        candidates.map((locale) => repo.recordFirstCommandLocale('g-loc-race', locale)),
      );
      const winner = (await repo.getOrThrow('g-loc-race')).firstCommandLocale;
      expect(candidates).toContain(winner);

      // Once settled, later writes still cannot replace the winner.
      await repo.recordFirstCommandLocale('g-loc-race', 'en-US');
      expect((await repo.getOrThrow('g-loc-race')).firstCommandLocale).toBe(winner);
    });
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { RuntimeFlagsRepository } from './runtimeFlags.js';
import { OpsAuditRepository } from './opsAudit.js';
import type { PgTestEnv } from '../test/pgContainer.js';
import { startPostgres } from '../test/pgContainer.js';

describe('RuntimeFlags + OpsAudit (integration)', () => {
  let env: PgTestEnv;
  let flags: RuntimeFlagsRepository;
  let audit: OpsAuditRepository;

  beforeAll(async () => {
    env = await startPostgres();
    flags = new RuntimeFlagsRepository(env.handle.db);
    audit = new OpsAuditRepository(env.handle.db);
  });

  afterAll(async () => {
    await env?.stop();
  });

  it('set() upserts a flag and records an ops_audit entry atomically', async () => {
    await flags.set('global.pause', true, { actor: 'agent', reason: 'incident' });
    expect(await flags.getBool('global.pause')).toBe(true);

    const recent = await audit.recent(10);
    const entry = recent.find((e) => e.action === 'flag.set' && e.target === 'global.pause');
    expect(entry).toBeDefined();
    expect(entry?.actor).toBe('agent');
    expect(entry?.details).toMatchObject({ value: true, reason: 'incident' });
  });

  describe('audit retention', () => {
    it('drops entries past the window and keeps the rest', async () => {
      await env.handle.db.execute('DELETE FROM ops_audit');
      const now = new Date('2026-09-01T00:00:00Z');
      const old = new Date('2025-08-01T00:00:00Z');
      await env.handle.db.execute(
        `INSERT INTO ops_audit (actor, action, target, created_at) VALUES
           ('t', 'old.action', 'a', '${old.toISOString()}'),
           ('t', 'new.action', 'b', '${now.toISOString()}')`,
      );

      const removed = await audit.prune(now);

      expect(removed).toBe(1);
      const left = await audit.recent(10);
      expect(left.map((r) => r.action)).toEqual(['new.action']);
    });

    it('is a no-op when nothing is old enough', async () => {
      await env.handle.db.execute('DELETE FROM ops_audit');
      await audit.record({ actor: 't', action: 'fresh', target: 'x' });
      expect(await audit.prune(new Date())).toBe(0);
      expect(await audit.recent(10)).toHaveLength(1);
    });

    it('honours a shorter window when one is asked for', async () => {
      await env.handle.db.execute('DELETE FROM ops_audit');
      await audit.record({ actor: 't', action: 'fresh', target: 'x' });
      // Everything is older than a zero-day window.
      expect(await audit.prune(new Date(Date.now() + 86_400_000), 0)).toBe(1);
    });
  });

  /**
   * **The durable rate limit behind `GatewaySupervisor`.**
   *
   * `recent(50)` shares its slots with every other writer, so the row can be pushed
   * off the page. Then nothing bounds a restart loop.
   */
  describe('hasActionSince', () => {
    const HOUR = 60 * 60_000;

    it('finds the row however many unrelated rows were written after it', async () => {
      await env.handle.db.execute('DELETE FROM ops_audit');
      await audit.record({ actor: 'i1', action: 'instance.self_restart', target: 'i1' });
      for (let i = 0; i < 60; i += 1) {
        await audit.record({ actor: 'agent', action: 'guild.auth.blocked', target: `g${i}` });
      }

      const found = await audit.hasActionSince(
        'instance.self_restart',
        'i1',
        new Date(Date.now() - HOUR),
      );
      expect(found).toBe(true);
      // The shape that used to be relied on, for contrast: 50 newest rows no
      // longer contain it at all.
      const page = await audit.recent(50);
      expect(page.some((r) => r.action === 'instance.self_restart')).toBe(false);
    });

    it('is false past the window', async () => {
      await env.handle.db.execute('DELETE FROM ops_audit');
      await env.handle.db.execute(
        `INSERT INTO ops_audit (actor, action, target, created_at) VALUES
           ('i1', 'instance.self_restart', 'i1', '2026-08-01T00:00:00Z')`,
      );
      expect(
        await audit.hasActionSince('instance.self_restart', 'i1', new Date(Date.now() - HOUR)),
      ).toBe(false);
    });

    it('does not confuse one instance with another', async () => {
      await env.handle.db.execute('DELETE FROM ops_audit');
      await audit.record({ actor: 'i2', action: 'instance.self_restart', target: 'i2' });
      expect(
        await audit.hasActionSince('instance.self_restart', 'i1', new Date(Date.now() - HOUR)),
      ).toBe(false);
      expect(
        await audit.hasActionSince('instance.self_restart', 'i2', new Date(Date.now() - HOUR)),
      ).toBe(true);
    });

    it('does not match a different action by the same instance', async () => {
      await env.handle.db.execute('DELETE FROM ops_audit');
      await audit.record({ actor: 'i1', action: 'flag.set', target: 'i1' });
      expect(
        await audit.hasActionSince('instance.self_restart', 'i1', new Date(Date.now() - HOUR)),
      ).toBe(false);
    });
  });

  it('overwrites an existing flag value', async () => {
    await flags.set('throttle.create', 5, { actor: 'agent' });
    await flags.set('throttle.create', 10, { actor: 'agent' });
    expect(await flags.get('throttle.create')).toBe(10);
  });

  it('getBool returns the fallback for missing/non-bool flags', async () => {
    expect(await flags.getBool('does.not.exist', true)).toBe(true);
    await flags.set('not.a.bool', 'string', { actor: 'agent' });
    expect(await flags.getBool('not.a.bool', false)).toBe(false);
  });

  it('getAll returns every flag', async () => {
    await flags.set('a.flag', 1, { actor: 'agent' });
    const all = await flags.getAll();
    expect(all).toHaveProperty('a.flag', 1);
  });

  it('audit.record appends and recent() returns newest first', async () => {
    await audit.record({ actor: 'agent', action: 'guild.block', target: 'g-99' });
    const recent = await audit.recent(1);
    expect(recent[0]?.action).toBe('guild.block');
  });
  /**
   * `value` is NOT NULL, so the obvious way to clear a flag raises a
   * constraint violation. The backup scheduler did exactly that on every
   * success, inside a catch that swallowed it, so a recovered fleet kept
   * showing the failure that was already over.
   */
  it('clears a flag by removing it, and records the removal', async () => {
    await flags.set('backup.last_error', 'pg_dump exited 1', { actor: 'test' });
    expect(await flags.get('backup.last_error')).toBe('pg_dump exited 1');

    await flags.clear('backup.last_error', { actor: 'test' });
    expect(await flags.get('backup.last_error')).toBeUndefined();

    const rows = await env.handle.db.execute<{ action: string }>(
      sql`SELECT action FROM ops_audit WHERE target = 'backup.last_error' ORDER BY created_at DESC LIMIT 1`,
    );
    expect(rows.rows[0]?.action).toBe('flag.clear');
  });

  it('is a no-op on a flag that was never set', async () => {
    await expect(flags.clear('backup.never_set', { actor: 'test' })).resolves.toBeUndefined();
  });
});

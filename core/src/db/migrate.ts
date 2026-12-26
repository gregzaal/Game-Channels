import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Database } from './client.js';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Absolute path to the generated SQL migrations folder.
 *
 * At runtime this file lives in `dist/db/`, and migrations are emitted to
 * `core/drizzle` at the package root, i.e. two levels up from `dist/db`.
 */
export const MIGRATIONS_FOLDER = resolve(here, '..', '..', 'drizzle');

const MIGRATION_ADVISORY_LOCK = 0x5a7c_0007;

/**
 * Applies all pending migrations. Run automatically on boot. Idempotent: a
 * migration already applied is skipped.
 *
 * Processes that start together take turns. The lock is held on a connection of its own,
 * because the migrator takes one from the pool.
 */
export async function runMigrations(
  db: Database,
  migrationsFolder = MIGRATIONS_FOLDER,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${MIGRATION_ADVISORY_LOCK})`);
    await migrate(db, { migrationsFolder });
  });
}

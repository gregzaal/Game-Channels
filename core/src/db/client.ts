import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export type Database = NodePgDatabase<typeof schema>;

/** A database handle or an open transaction, for queries that can run in either. */
export type Executor = Pick<Database, 'select' | 'insert' | 'update' | 'delete' | 'execute'>;

/**
 * The connection pool behind a {@link Database}.
 *
 * Exported because a few things genuinely need a *connection* rather than a
 * query runner: session-scoped advisory locks and `LISTEN` both belong to one
 * client and break silently when each statement gets whichever client is free.
 */
export type DbPool = pg.Pool;

export interface DbHandle {
  db: Database;
  pool: pg.Pool;
  close: () => Promise<void>;
}

export interface CreateDatabaseOptions {
  connectionString: string;
  /**
   * Called when an IDLE pooled client errors. Without a handler the pool's
   * 'error' event is unhandled and Node throws, so a dropped socket becomes a
   * crash. Log it and move on: the pool discards the client and the next
   * checkout opens a fresh one.
   */
  onPoolError?: (err: Error) => void;
  /** Max pool size. Keep modest; Postgres connections are finite. */
  max?: number;
  /**
   * `application_name`, which shows up in `pg_stat_activity`. Worth setting
   * whenever more than one pool talks to the same database: without it, "what is
   * running this query" has no answer.
   */
  applicationName?: string;
}

/**
 * Creates a Drizzle database handle backed by a `pg.Pool`. Callers own the
 * lifecycle and must call {@link DbHandle.close} on shutdown.
 *
 * **Do not add `statement_timeout` (or other GUCs) here.** node-postgres sends
 * any such option in the connection STARTUP packet, and a transaction-pooling
 * proxy - which is what the hosted Postgres sits behind - rejects the
 * connection outright with `unsupported startup parameter: statement_timeout`.
 * It cannot track a per-session GUC across pooled backends, so it refuses
 * rather than lie about it.
 *
 * This is invisible in development, where Postgres is connected to directly and
 * the same option works fine. It shipped once and took the operator console
 * down in production while every local check stayed green.
 *
 * To bound a query, issue `SET LOCAL statement_timeout` inside an explicit
 * transaction, which is scoped to that transaction and therefore safe through a
 * pooler.
 */
export function createDatabase(options: CreateDatabaseOptions): DbHandle {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.max ?? 10,
    /**
     * TCP keepalive, and it is load-bearing rather than a nicety.
     *
     * Postgres never closes an idle connection by default, but the network path can: a private
     * mesh or a NAT may drop a quiet flow after about ten minutes. The socket then looks open, and
     * the application only finds out on its next query. It happens in quiet hours, not busy ones,
     * so a load test won't find it.
     */
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    /**
     * Fail rather than hang.
     *
     * With no timeout, a checkout during a network partition queues forever, so
     * the INSERT recording "the database is unreachable" never settles: no row,
     * and no rejection to log either. Silent under exactly the condition it
     * exists for. It also means each 15s health tick leaves another pending
     * promise, all of which would stampede the primary on recovery.
     */
    connectionTimeoutMillis: 10_000,
    ...(options.applicationName !== undefined ? { application_name: options.applicationName } : {}),
  });
  /**
   * An idle client that errors emits on the POOL, not on any query. Node's
   * default for an unhandled 'error' on an EventEmitter is to throw, which
   * would turn a dropped socket into a process crash.
   */
  pool.on('error', (err) => {
    options.onPoolError?.(err);
  });
  const db = drizzle(pool, { schema });
  return {
    db,
    pool,
    close: async () => {
      await pool.end();
    },
  };
}

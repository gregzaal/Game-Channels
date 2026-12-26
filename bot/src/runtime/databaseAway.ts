/** Classes of Postgres errors: connection, resources, and a server that starts or stops. */
const CODES = /^(08|53|57P0)/;
const NETWORK = /^(ECONN|ENOTFOUND|EAI_|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH)/;
/** What the `pg` library throws without a code. */
const MESSAGES =
  /^(Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error)/;

/**
 * Nobody could reach the database, or it is full or restarting. That says nothing about the
 * server the work was for.
 */
export function isDatabaseAway(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { code } = err as { code?: unknown };
  if (typeof code === 'string' && (CODES.test(code) || NETWORK.test(code))) return true;
  return MESSAGES.test(err.message) || (err.cause !== err && isDatabaseAway(err.cause));
}

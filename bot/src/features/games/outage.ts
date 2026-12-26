import { DiscordAPIError, HTTPError, RateLimitError } from 'discord.js';
import { BackgroundHaltedError } from '../../runtime/backgroundGate.js';
import { isDatabaseAway } from '../../runtime/databaseAway.js';
import { NotServingError } from '../../runtime/leaseGuard.js';

/** Discord gave no complete answer about who is in a server. */
export class LookupFailedError extends Error {
  constructor(cause: unknown) {
    super('Could not look up members', { cause });
    this.name = 'LookupFailedError';
  }
}

/** Discord, the database or the network is at fault, so trying again later is right however long it takes. */
export function isOutage(err: unknown): boolean {
  if (err instanceof DiscordAPIError) return err.status >= 500 || err.status === 429;
  if (err instanceof HTTPError || err instanceof RateLimitError) return true;
  if (err instanceof BackgroundHaltedError || err instanceof LookupFailedError) return true;
  if (err instanceof NotServingError) return true;
  if (isDatabaseAway(err)) return true;
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  return (
    err.name === 'AbortError' ||
    err.name === 'TimeoutError' ||
    (typeof code === 'string' && code.startsWith('UND_ERR'))
  );
}

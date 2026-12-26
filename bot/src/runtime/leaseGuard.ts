import type { RESTOptions } from 'discord.js';
import { isOperator } from './requestContext.js';

type MakeRequest = RESTOptions['makeRequest'];

/** Reads change nothing, and an answer to an interaction can only be given once anyway. */
const HARMLESS = /^\/api\/(?:v\d+\/)?(?:interactions|webhooks)(?:\/|$)/;

/** Another process may be looking after these servers by now, so nothing was done. */
export class NotServingError extends Error {
  constructor() {
    super('This process can not show that it still holds its shards');
    this.name = 'NotServingError';
  }
}

/**
 * Refuses every request that would change something once this process may have lost its
 * shards. Looked at right before sending, because a request can wait for a long time first.
 */
export function guardChanges(mayChange: () => boolean, send: MakeRequest): MakeRequest {
  return async (url, init) => {
    const harmless = (init.method ?? 'GET').toUpperCase() === 'GET' || isOperator();
    if (!harmless && !mayChange() && !HARMLESS.test(new URL(url).pathname)) {
      throw new NotServingError();
    }
    return send(url, init);
  };
}

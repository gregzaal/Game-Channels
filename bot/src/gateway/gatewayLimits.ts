import { Routes, type REST } from 'discord.js';
import { z } from 'zod';
import type { GatewayLimits } from '../runtime/metricsCollector.js';

const schema = z.object({
  shards: z.number().int().nonnegative(),
  session_start_limit: z.object({
    max_concurrency: z.number().int().positive(),
    remaining: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
});

/**
 * How many shards Discord recommends, and how many times this bot may still connect today.
 *
 * Throws when Discord can't be asked. The caller decides what an unknown means: boot can
 * assume the lowest concurrency, but storing that assumption as a measurement would look
 * like a real drop.
 */
export async function fetchGatewayLimits(rest: Pick<REST, 'get'>): Promise<GatewayLimits> {
  const info = schema.parse(await rest.get(Routes.gatewayBot()));
  const limit = info.session_start_limit;
  return {
    recommendedShards: info.shards,
    maxConcurrency: limit.max_concurrency,
    // Used, not remaining, so that the daily peak is the worst moment of the day.
    sessionUsed: Math.max(0, limit.total - limit.remaining),
    sessionTotal: limit.total,
  };
}

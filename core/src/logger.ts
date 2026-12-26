import { randomUUID } from 'node:crypto';
import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export type { Logger };

/**
 * Structured logging (pino/JSON). Logs should always carry a correlation id and,
 * where applicable, a guild id so a single operation is traceable end-to-end.
 */
export interface LoggerConfig {
  level?: LoggerOptions['level'];
  /** Pretty-print for local dev; JSON otherwise. */
  pretty?: boolean;
  base?: Record<string, unknown>;
}

/** Discord ids. Which server and channel it was is logged on its own, or kept in `path`. */
const SNOWFLAKE = /\d{17,20}/g;

/** A request's path, without the ids of people and without an interaction's token. */
function pathOf(url: string): string {
  return url
    .replace(/^https?:\/\/[^/]+(?:\/api)?(?:\/v\d+)?/, '')
    .replace(/\?.*$/, '')
    .replace(/\/(webhooks|interactions)\/\d+\/[^/]+/, '/$1/:id/:token')
    .replace(/(\/(?:guilds|channels))?\/\d{17,20}/g, (all, kept?: string) => (kept ? all : '/:id'));
}

/**
 * What is logged of an error. Only known fields, because Discord's errors carry the whole
 * request, with member ids, game names and message text, and Postgres quotes the row.
 */
export function safeError(value: unknown): unknown {
  if (!(value instanceof Error)) return value;
  const { code, status, method, url, constraint, table } = value as unknown as Record<
    string,
    unknown
  >;
  const plain = { code, status, method, constraint, table };
  return {
    type: value.name,
    message: value.message.replace(SNOWFLAKE, ':id'),
    stack: value.stack?.replace(SNOWFLAKE, ':id'),
    ...Object.fromEntries(
      Object.entries(plain).filter(([, v]) => typeof v === 'string' || typeof v === 'number'),
    ),
    ...(typeof url === 'string' ? { path: pathOf(url) } : {}),
    ...(value.cause instanceof Error ? { cause: safeError(value.cause) } : {}),
  };
}

/** @param destination instead of standard output, for tests */
export function createLogger(config: LoggerConfig = {}, destination?: DestinationStream): Logger {
  const options: LoggerOptions = {
    level: config.level ?? 'info',
    base: { ...config.base },
    formatters: {
      level: (label) => ({ level: label }),
      // Under whatever key an error is logged.
      log: (fields) =>
        Object.fromEntries(Object.entries(fields).map(([key, v]) => [key, safeError(v)])),
    },
    serializers: { err: safeError },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  if (config.pretty) {
    return pino({
      ...options,
      transport: { target: 'pino-pretty', options: { colorize: true } },
    });
  }
  return destination ? pino(options, destination) : pino(options);
}

/** Generates a new correlation id for threading through an operation. */
export function newCorrelationId(): string {
  return randomUUID();
}

/**
 * Returns a child logger bound to a correlation id (and optional guild id) so
 * every downstream log line for one operation can be filtered together.
 */
export function withCorrelation(logger: Logger, correlationId: string, guildId?: string): Logger {
  const bindings: Record<string, unknown> = { correlationId };
  if (guildId !== undefined) bindings.guildId = guildId;
  return logger.child(bindings);
}

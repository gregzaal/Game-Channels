import { z } from 'zod';
import { DEFAULT_FLEET, FLEETS } from './domain/fleets.js';

/** What a process is called when nobody named it. */
const DEFAULT_INSTANCE_ID = 'local';
const REPOSITORY_URL = 'https://github.com/gregzaal/Game-Channels';
/**
 * Application configuration, validated with zod at startup. The process should
 * fail fast on invalid/missing config (see {@link loadConfig}).
 *
 * One codebase, config-driven: the scaled hosted service and a self-hosted
 * instance differ only by the values here.
 */
const booleanish = z
  .union([z.boolean(), z.string()])
  .transform((v) =>
    typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase()),
  );

/**
 * A Discord snowflake, as a string. Validated rather than taken on trust
 * because every consumer of one is a REST call: a typo'd role id is a 404 from
 * Discord at write time, per member, forever, instead of a boot failure naming
 * the variable.
 */
const snowflake = z.string().regex(/^\d{17,20}$/, 'must be a Discord snowflake (17-20 digits)');

export const configSchema = z
  .object({
    /** Discord bot token. Never commit this; supply via env / secrets. */
    discordToken: z
      .string({ required_error: 'DISCORD_TOKEN is required' })
      .min(1, 'DISCORD_TOKEN is required'),
    /** Discord application (client) id, used for slash-command registration. */
    clientId: z.string({ required_error: 'CLIENT_ID is required' }).min(1, 'CLIENT_ID is required'),
    /**
     * Optional dev/test guild id. When set, slash commands are registered to this
     * guild only (they appear instantly, vs. up to ~1h for global). Leave unset in
     * production for global registration.
     */
    testGuildId: snowflake.optional(),
    /** Postgres connection string (source of truth). */
    databaseUrl: z
      .string({ required_error: 'DATABASE_URL is required' })
      .min(1, 'DATABASE_URL is required'),

    /**
     * Whether this is a self-hosted bot. Defaults to **true**, so that a self-hoster never has to
     * set it. The hosted bot sets `SELF_HOSTED=false`, which also stores alerts in the database.
     */
    selfHosted: booleanish.default(true),

    /**
     * Which hosted fleet this process belongs to.
     *
     * Multiple bot applications can share one database. Server settings are
     * shared between them;
     * everything about a bot's own operation is scoped by this value — shard
     * leases, identify buckets, runtime flags, the channels it manages, and the
     * advisory-lock keys it coordinates on.
     *
     * Self-host is always `prod` and never notices any of this: it is the only
     * fleet in its own database, so the scoping is a no-op there.
     *
     * Optional here rather than `.default()` so the refinement below can tell an
     * unset FLEET from an explicit `FLEET=prod`. The default is applied after
     * validation, so callers still see a concrete {@link Fleet}.
     */
    fleet: z.enum(FLEETS).optional(),

    /** Total shard count across all instances. A managed config value. */
    totalShards: z.coerce.number().int().positive().default(1),

    /**
     * Expected number of instances in the fleet. Each instance claims free shards
     * up to `ceil(totalShards / expectedInstances)` (see {@link shardCapFor}), so the
     * shards spread across the fleet instead of the first instance grabbing them all.
     * Self-host leaves this at 1 → one instance claims every shard (unchanged).
     */
    expectedInstances: z.coerce.number().int().positive().default(1),

    /**
     * Stable identifier for this running instance (used for shard leases). MUST be
     * unique per running process — two instances sharing an id corrupt the shard
     * leases (each thinks it owns the other's shards). Compose sets it; else `local`.
     */
    instanceId: z.string().min(1).default(DEFAULT_INSTANCE_ID),

    /** HTTP port for the health / diagnostics endpoint. */
    httpPort: z.coerce.number().int().min(0).max(65535).default(8080),

    /** Optional Discord channel id to report significant errors to. */
    adminChannelId: z.string().optional(),

    /**
     * Who to mention when a critical condition is STILL open half an hour later.
     *
     * A message in a channel nobody is looking at is not a notification, and an
     * unfixed outage has already proven nobody was looking. Used only by the
     * reminder pass, never by first reports: a mention on every alert is how
     * mentions get muted, and then the one that matters is muted too.
     *
     * A whole mention string rather than a bare id, so a role works as well as
     * a person (`<@&...>`), and the shape is checked here so a typo fails at
     * boot rather than posting `@nobody` during an incident.
     *
     * **Hosted only in effect, which is why it is not in `.env.example`.**
     * Reminders are driven by the `alerts` table, and a self-host has no alert
     * repository at all (`index.ts` passes `undefined` when `SELF_HOSTED`), so
     * documenting it to self-hosters would promise a ping that never arrives.
     */
    adminMention: z
      .string()
      .regex(/^<@&?\d{17,20}>$/, 'ADMIN_MENTION must look like <@123...> or <@&123...>')
      .optional(),

    /** Where the links in the bot's messages go. */
    docsUrl: z.string().url().default(`${REPOSITORY_URL}#readme`),
    supportUrl: z.string().url().default(`${REPOSITORY_URL}/issues`),
    privacyUrl: z.string().url().default(`${REPOSITORY_URL}#what-it-stores`),

    /**
     * Dead-man's switch. The in-process watcher GETs here on every healthy
     * tick, and something outside notices when the pings stop.
     *
     * Optional and unset by default, so nothing changes for a self-hoster who
     * does not want it -- but it is the one piece of down-detection a
     * self-hoster can have at all. Everything else in this system is pull-based
     * and needs an observer we do not run for them. A push to any free
     * heartbeat service costs us nothing and gives them the signal that matters
     * most: the bot stopped.
     *
     * https over the public internet, so a health signal is not a plaintext
     * beacon announcing the deployment exists. **`http://` is allowed to a
     * loopback or private address**, because the self-hoster running
     * uptime-kuma on their own LAN is exactly who this option is for, and
     * config is fail-fast: refusing that URL does not warn them, it stops the
     * bot from booting at all.
     */
    watchdogPingUrl: z
      .string()
      .url()
      .refine(isSafePingUrl, {
        message:
          'WATCHDOG_PING_URL must use https, or http to a loopback or private address ' +
          '(localhost, 10.x, 172.16-31.x, 192.168.x, or a .local/.internal host).',
      })
      .optional(),

    /**
     * Bearer token guarding `GET /diagnostics`.
     *
     * The endpoint discloses shard and instance topology, every runtime flag,
     * and the state of every background job.
     * That is fine on a self-host (one operator, usually not even exposed) and
     * not fine on the hosted fleet, so it is **required when `SELF_HOSTED=false`**
     * and optional otherwise. Enforced below, so a hosted instance cannot boot
     * without one rather than failing open.
     */
    diagnosticsToken: z.string().min(16).optional(),
    /**
     * Data backups, optional and **all-or-nothing**.
     *
     * Absent unless every required S3 field is present; partial config fails
     * fast in the superRefine below rather than silently running unprotected,
     * which is the failure mode that matters here (you find out at restore
     * time). `config.backup !== undefined` is the enabled flag the rest of the
     * code reads.
     *
     * Provider-agnostic on purpose: one S3 API covers Backblaze B2, Cloudflare
     * R2, AWS S3 and MinIO, so a self-hoster picks a provider rather than
     * waiting for an adapter.
     */
    backup: z
      .object({
        endpoint: z.string().url(),
        region: z.string().min(1),
        bucket: z.string().min(1),
        accessKeyId: z.string().min(1),
        secretAccessKey: z.string().min(1),
        /**
         * 32 bytes, base64 or hex. Optional, and strongly recommended: without
         * it the storage provider can read every row in the dump. **Losing it loses the backups** — there is no recovery
         * path and the loss only surfaces during a restore.
         */
        encryptionKey: z.string().min(1).optional(),
        intervalHours: z.coerce.number().int().positive().default(24),
        preferredHourUtc: z.coerce.number().int().min(0).max(23).default(3),
        retention: z.object({
          daily: z.coerce.number().int().nonnegative().default(7),
          weekly: z.coerce.number().int().nonnegative().default(4),
          monthly: z.coerce.number().int().nonnegative().default(6),
        }),
        /** Object-key namespace, so one bucket can hold unrelated backup sets. */
        prefix: z.string().optional(),
        /** How often the restore drill runs. Weekly. */
        drillIntervalHours: z.coerce.number().int().positive().default(168),
        /**
         * A scratch database the drill may restore into and then wipe.
         *
         * Optional, and unset is the sane default: without it the drill still
         * re-downloads, decrypts, checksums and parses the archive, which is
         * what catches storage-side rot. With it, the drill also proves the
         * dump loads. Never point this at the live database. The drill checks
         * that you have not, and refuses, but a check is not a reason to try.
         */
        drillDatabaseUrl: z.string().min(1).optional(),
      })
      .optional(),

    /** Log level for pino. */
    logLevel: z
      .enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'])
      .default('info'),

    /** Runtime environment label. */
    nodeEnv: z.enum(['development', 'test', 'production']).default('development'),
  })
  .superRefine((cfg, ctx) => {
    // Fail fast rather than fail open: the hosted fleet must never serve an
    // unauthenticated /diagnostics, and the only safe place to catch that is
    // startup. Self-host is exempt, so nothing changes for self-hosters.
    if (!cfg.selfHosted && !cfg.diagnosticsToken) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['diagnosticsToken'],
        message:
          'DIAGNOSTICS_TOKEN is required when SELF_HOSTED=false (>=16 chars). ' +
          'Generate one with `openssl rand -hex 32` and set it in the environment.',
      });
    }

    /**
     * A hosted instance must not be able to boot with alerting silently switched
     * off. Self-host stays exempt: a self-hoster who does not want Discord alerts
     * should not be forced to configure one.
     */
    if (!cfg.selfHosted && !cfg.adminChannelId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['adminChannelId'],
        message:
          'ADMIN_CHANNEL_ID is required when SELF_HOSTED=false. Without it every operational ' +
          'alert is silently discarded. Set it to a private text channel the bot can post in.',
      });
    }

    /** Two processes with one name would each take the other's shards for their own. */
    if (cfg.expectedInstances > 1 && cfg.instanceId === DEFAULT_INSTANCE_ID) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['instanceId'],
        message:
          'INSTANCE_ID is required when EXPECTED_INSTANCES is above 1. ' +
          'Give every process a different one.',
      });
    }

    /**
     * There is one fleet today. A hosted instance still names it, so that adding a
     * second one later cannot let it claim this one's shard leases by default.
     */
    if (!cfg.selfHosted && cfg.fleet === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['fleet'],
        message:
          `FLEET is required when SELF_HOSTED=false (one of: ${FLEETS.join(', ')}). ` +
          'A hosted instance must say which one it is.',
      });
    }
  })
  // Applied after validation so the refinement above could distinguish an unset
  // FLEET from an explicit one. Self-host gets `prod` and never thinks about it.
  .transform((cfg) => ({ ...cfg, fleet: cfg.fleet ?? DEFAULT_FLEET }));

/**
 * Whether a watchdog ping URL is safe to send over.
 *
 * https anywhere, or http only to somewhere that cannot leave the operator's
 * own network. The point is not to protect a secret (the URL is the secret, and
 * it is in their env either way) but to avoid announcing over the open internet,
 * in cleartext, that this deployment exists and is currently healthy.
 */
function isSafePingUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal')) return true;
  // IPv6 loopback and unique-local (fc00::/7), which is what a private v6
  // network uses.
  if (host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host)) return true;

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

export type Config = z.infer<typeof configSchema>;

/**
 * Per-instance shard cap: the most shards one instance will claim, given the total
 * shard count and the expected fleet size. `ceil(total / expected)`, floored at 1.
 * Self-host (`expected = 1`) → the cap is the full total, so it claims every shard.
 */
export function shardCapFor(totalShards: number, expectedInstances: number): number {
  return Math.max(1, Math.ceil(totalShards / Math.max(1, expectedInstances)));
}

/**
 * An env var that was set to the empty string, treated as absent.
 *
 * Every optional key below relies on `.default()` or `.optional()`, and zod only
 * applies either to `undefined`. An empty string is a present value, so it
 * reaches `.min(1)` and fails.
 *
 * Compose files often forward an optional var as `${NAME:-}`, which sets it to the
 * empty string. Normalising here rather than per key fixes the whole class.
 *
 * Required keys still fail, and still name the env var: each carries a
 * `required_error` as well as its `.min(1)` message, because normalising a blank
 * to `undefined` otherwise swaps "DISCORD_TOKEN is required" for the useless
 * "discordToken: Required", which names an internal key the user never typed.
 */
function blankToUndefined(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value;
}

/** Maps process env to the config schema's input shape. */
function envToInput(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const e = new Proxy(env, {
    get: (target, key: string) => blankToUndefined(target[key]),
  }) as NodeJS.ProcessEnv;
  return {
    discordToken: e.DISCORD_TOKEN,
    clientId: e.CLIENT_ID,
    testGuildId: e.TEST_GUILD_ID,
    databaseUrl: e.DATABASE_URL,
    selfHosted: e.SELF_HOSTED,
    fleet: e.FLEET,
    totalShards: e.TOTAL_SHARDS,
    expectedInstances: e.EXPECTED_INSTANCES,
    instanceId: e.INSTANCE_ID,
    httpPort: e.HTTP_PORT,
    adminChannelId: e.ADMIN_CHANNEL_ID,
    adminMention: e.ADMIN_MENTION,
    docsUrl: e.DOCS_URL,
    supportUrl: e.SUPPORT_URL,
    privacyUrl: e.PRIVACY_URL,
    watchdogPingUrl: e.WATCHDOG_PING_URL,
    diagnosticsToken: e.DIAGNOSTICS_TOKEN,
    logLevel: e.LOG_LEVEL,
    nodeEnv: e.NODE_ENV,
    backup: backupInput(e),
  };
}

/**
 * The backup group, or `undefined` when the operator has not configured one.
 *
 * All-or-nothing is enforced by *shape*, not by a hand-written check: if any
 * `BACKUP_*` var is set we hand zod a partial object and let its own required
 * fields produce the error, naming exactly which key is missing. If none are
 * set we hand it `undefined` and backups are simply off.
 *
 * The alternative -- returning undefined unless all five are present -- would
 * make a typo'd endpoint silently disable backups, and nobody discovers that
 * until a restore.
 */
function backupInput(e: NodeJS.ProcessEnv): Record<string, unknown> | undefined {
  const keys = [
    'BACKUP_S3_ENDPOINT',
    'BACKUP_S3_REGION',
    'BACKUP_S3_BUCKET',
    'BACKUP_S3_ACCESS_KEY_ID',
    'BACKUP_S3_SECRET_ACCESS_KEY',
    'BACKUP_ENCRYPTION_KEY',
    'BACKUP_INTERVAL_HOURS',
    'BACKUP_PREFERRED_HOUR_UTC',
    'BACKUP_RETENTION_DAILY',
    'BACKUP_RETENTION_WEEKLY',
    'BACKUP_RETENTION_MONTHLY',
    'BACKUP_PREFIX',
    'BACKUP_DRILL_INTERVAL_HOURS',
    'BACKUP_DRILL_DATABASE_URL',
  ] as const;
  if (!keys.some((k) => e[k] !== undefined)) return undefined;
  return {
    endpoint: e.BACKUP_S3_ENDPOINT,
    region: e.BACKUP_S3_REGION,
    bucket: e.BACKUP_S3_BUCKET,
    accessKeyId: e.BACKUP_S3_ACCESS_KEY_ID,
    secretAccessKey: e.BACKUP_S3_SECRET_ACCESS_KEY,
    encryptionKey: e.BACKUP_ENCRYPTION_KEY,
    intervalHours: e.BACKUP_INTERVAL_HOURS,
    preferredHourUtc: e.BACKUP_PREFERRED_HOUR_UTC,
    retention: {
      daily: e.BACKUP_RETENTION_DAILY,
      weekly: e.BACKUP_RETENTION_WEEKLY,
      monthly: e.BACKUP_RETENTION_MONTHLY,
    },
    prefix: e.BACKUP_PREFIX,
    drillIntervalHours: e.BACKUP_DRILL_INTERVAL_HOURS,
    drillDatabaseUrl: e.BACKUP_DRILL_DATABASE_URL,
  };
}

export class ConfigError extends Error {
  constructor(public readonly issues: z.ZodIssue[]) {
    super(
      `Invalid configuration:\n${issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n')}`,
    );
    this.name = 'ConfigError';
  }
}

/**
 * Loads and validates configuration from the given environment (defaults to
 * `process.env`). Throws {@link ConfigError} with all issues on failure.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(envToInput(env));
  if (!result.success) {
    throw new ConfigError(result.error.issues);
  }
  return result.data;
}

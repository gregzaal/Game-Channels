# Where the runtime comes from

The generic parts of this bot (process, shards, queues, database access, backups, metrics, alerts and tests) were copied from [Auto Voice Channels](https://github.com/gregzaal/Auto-Voice-Channels) at commit `b3122df`. Both projects have the same owner and the same licence. Copied files keep their path and name, so a fix can be carried across with a plain diff.

There is no automatic sync. When you carry a fix across, update this file if it changes what is listed here.

## Renamed or replaced throughout

- The package `@avc/core` is `@game-channels/core`.
- The table that records hourly jobs is `job_runs`, with `JobRunRepository`. Upstream names it after billing, which this bot doesn't have.
- Comments about upstream's own hosting and history are shortened to the reason behind the code.

## Left out

Voice channels and everything built on them, name templates, AI, the support server, billing, member pools, bot list publishing, the shard fence, and `ops/permissionProblemNotifier.ts`. The updates channel reports permission problems here instead.

`bot/src/index.ts` follows the order of upstream's entry point but was written for this bot.

## Copied unchanged

- `.dockerignore`
- `bot/src/runtime/circuitBreaker.unit.test.ts`
- `bot/src/runtime/eventLoopDelay.ts`
- `bot/src/runtime/eventLoopDelay.unit.test.ts`
- `bot/src/runtime/invalidRequests.unit.test.ts`
- `bot/tsconfig.json`
- `core/src/backup/cli.ts`
- `core/src/backup/restore.integration.test.ts`
- `core/src/backup/restore.ts`
- `core/src/backup/scheduler.unit.test.ts`
- `core/src/backup/storage.integration.test.ts`
- `core/src/db/index.ts`
- `core/src/db/migrate.ts`
- `core/src/db/migrations.unit.test.ts`
- `core/src/db/notify.integration.test.ts`
- `core/src/domain/auth.ts`
- `core/src/domain/auth.unit.test.ts`
- `core/src/domain/settingsCache.unit.test.ts`
- `core/src/logger.ts`
- `core/src/test/racing.ts`
- `core/src/version.ts`
- `core/tsconfig.json`
- `pnpm-workspace.yaml`
- `scripts/checkVersionModule.mjs`
- `tsconfig.base.json`
- `tsconfig.json`

## Copied, with only the package name changed

- `bot/src/runtime/backupScheduler.ts`
- `bot/src/runtime/backupScheduler.unit.test.ts`
- `bot/src/runtime/identifyThrottler.ts`
- `bot/src/runtime/identifyThrottler.unit.test.ts`
- `bot/src/runtime/invalidRequests.ts`
- `bot/src/runtime/testUtils.ts`
- `bot/src/version.ts`
- `core/src/db/migrate-cli.ts`

## Copied and edited

| File | What changed |
| --- | --- |
| `.prettierignore` | Paths that exist here. |
| `.prettierrc.json` | Line endings are always LF. |
| `Dockerfile` | Runs as the `node` user and includes the catalogue seed. |
| `bot/package.json` | Name, scripts and dependencies. |
| `bot/src/gateway/client.ts` | Three intents, members and presences uncached, no pings by default, replaceable REST request function. |
| `bot/src/gateway/client.unit.test.ts` | Follows the changes above. |
| `bot/src/gateway/gatewayHealth.ts` | Comments only. |
| `bot/src/gateway/gatewayHealth.unit.test.ts` | Comments only. |
| `bot/src/ops/describeError.ts` | Hint for the role limit, new `background_halted` category, voice hints cut. |
| `bot/src/ops/describeError.unit.test.ts` | Follows the changes above. |
| `bot/src/ops/errorReporter.ts` | Comments only. |
| `bot/src/ops/errorReporter.unit.test.ts` | Comments only. |
| `bot/src/ops/health.ts` | Diagnostics report trimmed to what exists here, plus presence and background request counts. |
| `bot/src/ops/health.unit.test.ts` | Follows the changes above. |
| `bot/src/runtime/alertScheduler.ts` | Comments only. |
| `bot/src/runtime/alertScheduler.unit.test.ts` | Comments only. |
| `bot/src/runtime/circuitBreaker.ts` | Says whether it holds any failures (`isPristine`). Measures how long things last with a clock that can't be set back. |
| `bot/src/runtime/creationGate.ts` | Own gate type, voice levers cut. Measures how long things last with a clock that can't be set back. |
| `bot/src/runtime/creationGate.unit.test.ts` | Follows the changes above. |
| `bot/src/runtime/dispatcher.ts` | Tasks run as background work. Keeps an idle queue whose breaker has counted failures, so a quiet server that always fails still trips. |
| `bot/src/runtime/dispatcher.unit.test.ts` | Follows the changes above. |
| `bot/src/runtime/gatewayLogin.ts` | Comments only. |
| `bot/src/runtime/gatewayLogin.unit.test.ts` | Comments only. |
| `bot/src/runtime/gatewaySupervisor.ts` | Measures how long things last with a clock that can't be set back. |
| `bot/src/runtime/gatewaySupervisor.unit.test.ts` | Comments only. |
| `bot/src/runtime/guildQueue.ts` | A halted background request does not count towards the breaker. Exposes whether failures are counted. A database that is away does not count either. One of the waiting tasks runs after ten urgent ones in a row. Measures how long things last with a clock that can't be set back. |
| `bot/src/runtime/guildQueue.unit.test.ts` | Follows the changes above. |
| `bot/src/runtime/idle.ts` | Fence cut. |
| `bot/src/runtime/idle.unit.test.ts` | Follows the changes above. |
| `bot/src/runtime/metricsCollector.integration.test.ts` | Follows the changes above. |
| `bot/src/runtime/metricsCollector.ts` | Uses `job_runs`, channel metrics instead of room metrics. |
| `bot/src/runtime/metricsCollector.unit.test.ts` | Follows the changes above. |
| `bot/src/runtime/shardLeaseManager.ts` | Ages a lease by two clocks and believes whichever says longer. |
| `bot/src/runtime/shardLeaseManager.unit.test.ts` | Follows the changes above. |
| `bot/src/runtime/shutdown.ts` | Takes a list of disposers. Steps for cut features removed. |
| `bot/src/runtime/shutdown.unit.test.ts` | Follows the changes above. |
| `bot/src/runtime/watchChecks.ts` | Voice permission check cut. |
| `bot/src/runtime/watchChecks.unit.test.ts` | Follows the changes above. |
| `bot/src/test/pgContainer.ts` | Database name. |
| `core/drizzle.config.ts` | Names. |
| `core/package.json` | Name, scripts and exports. |
| `core/src/backup/drill.integration.test.ts` | Comments only. |
| `core/src/backup/drill.ts` | Scratch table and file names. |
| `core/src/backup/drill.unit.test.ts` | Follows the changes above. |
| `core/src/backup/encryption.ts` | Magic bytes are `GCHB1`. |
| `core/src/backup/encryption.unit.test.ts` | Follows the changes above. |
| `core/src/backup/manifest.ts` | File name prefix. |
| `core/src/backup/manifest.unit.test.ts` | Follows the changes above. |
| `core/src/backup/restore.unit.test.ts` | Comments only. |
| `core/src/backup/runBackup.integration.test.ts` | Follows the changes above. |
| `core/src/backup/runBackup.ts` | File names, counted tables, and the rows of `play_activity` are never dumped. |
| `core/src/backup/runBackup.unit.test.ts` | Follows the changes above. |
| `core/src/backup/scheduler.integration.test.ts` | Comments only. |
| `core/src/backup/scheduler.ts` | Comments only. |
| `core/src/backup/storage.ts` | Comments only. |
| `core/src/config.ts` | `TEST_GUILD_ID` added. AI, listing site, fence, tier and supporter settings cut. |
| `core/src/config.unit.test.ts` | Follows the changes above. |
| `core/src/db/client.ts` | Comments only. |
| `core/src/db/notify.ts` | Channel renamed to `gc_settings_invalidate`, supporter channel cut. |
| `core/src/domain/fleets.ts` | One fleet, `prod`. The column and types stay. |
| `core/src/domain/fleets.unit.test.ts` | Follows the changes above. |
| `core/src/domain/metrics.ts` | Metric names for games, memberships and channels. |
| `core/src/domain/metrics.unit.test.ts` | Follows the changes above. |
| `core/src/domain/runtimeFlags.ts` | Rewritten list of flags, with the `limits.*` keys and their defaults. |
| `core/src/domain/settingsCache.ts` | Billing tier cut. Measures how long things last with a clock that can't be set back. |
| `core/src/domain/wellFormed.ts` | Moved from `core/src/template`. Comments only. |
| `core/src/domain/wellFormed.unit.test.ts` | Comments only. |
| `core/src/index.ts` | Exports what exists here. |
| `core/src/repositories/alerts.integration.test.ts` | Comments only. |
| `core/src/repositories/alerts.ts` | Comments only. |
| `core/src/repositories/guildFleetPresence.integration.test.ts` | Comments only. |
| `core/src/repositories/guildFleetPresence.ts` | Comments only. |
| `core/src/repositories/guilds.integration.test.ts` | Follows the changes above. |
| `core/src/repositories/guilds.ts` | Billing, tiers, member pools, sign-in events and announcements cut. `recordMemberCount` added. |
| `core/src/repositories/metrics.integration.test.ts` | Follows the changes above. |
| `core/src/repositories/metrics.ts` | Gauges come from `guild_games` and `memberships`. |
| `core/src/repositories/opsAudit.ts` | Comments only. |
| `core/src/repositories/opsRuntime.integration.test.ts` | Follows the changes above. |
| `core/src/repositories/runtimeFlags.ts` | Cross-fleet read cut. |
| `core/src/repositories/shardLeases.integration.test.ts` | Follows the changes below. |
| `core/src/repositories/shardLeases.ts` | Goes by the clock of the database, not of the process. |
| `core/src/test/minioContainer.ts` | Names. |
| `core/src/test/pgContainer.ts` | Database name. |
| `eslint.config.js` | Ignores scratch folders. |
| `package.json` | Name, version, description and scripts. |
| `vitest.workspace.ts` | Tests use the source of `core`, so they need no build first. |

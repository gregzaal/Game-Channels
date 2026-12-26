import { fileURLToPath } from 'node:url';
import { defineWorkspace } from 'vitest/config';

// Tests read `core` from source, so a stale `core/dist` can never hide or cause a failure.
const alias = [
  {
    find: /^@game-channels\/core$/,
    replacement: fileURLToPath(new URL('./core/src/index.ts', import.meta.url)),
  },
  {
    find: /^@game-channels\/core\/db$/,
    replacement: fileURLToPath(new URL('./core/src/db/index.ts', import.meta.url)),
  },
];

export default defineWorkspace([
  {
    resolve: { alias },
    test: {
      name: 'unit',
      include: ['{core,bot}/**/*.unit.test.ts'],
      environment: 'node',
    },
  },
  {
    resolve: { alias },
    test: {
      name: 'integration',
      include: ['{core,bot}/**/*.integration.test.ts'],
      environment: 'node',
      // Integration tests spin up real Postgres via Testcontainers; allow generous timeouts.
      testTimeout: 120_000,
      hookTimeout: 120_000,
      // Each file starts its own container. Unbounded, that exhausts a small Docker host.
      poolOptions: { forks: { maxForks: 8, minForks: 1 } },
    },
  },
]);

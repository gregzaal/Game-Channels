# Runs the backup tests where `pg_dump` exists, for machines that do not have it (they skip
# there). `pnpm run test:backup` builds and runs this.
FROM node:22-alpine@sha256:9385cd9f3001dfc3431e8ead12c43e9e1f87cc1b9b5c6cfd0f73865d405b27c4
# The same client series as the server, as in the main Dockerfile.
RUN apk add --no-cache postgresql16-client
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY core/package.json core/package.json
COPY bot/package.json bot/package.json
RUN pnpm install --frozen-lockfile
COPY . .
CMD ["pnpm", "exec", "vitest", "run", "--workspace", "./vitest.workspace.ts", "--reporter=verbose", "core/src/backup"]

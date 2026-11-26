FROM node:24-bookworm-slim AS workspace

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/core/package.json packages/core/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
RUN pnpm install --frozen-lockfile

COPY . .

FROM workspace AS backend
ENV FIXTURES_DIR=/app/fixtures
RUN pnpm build --filter=@lomi/api --filter=@lomi/worker

FROM workspace AS web
RUN pnpm build --filter=@lomi/web
CMD ["pnpm", "--filter", "@lomi/web", "preview"]

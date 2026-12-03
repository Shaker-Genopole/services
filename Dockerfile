# syntax=docker/dockerfile:1.7
# One image recipe for every service:  docker build --build-arg SERVICE=api-gateway .
ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /repo

FROM base AS build
# git fetches the private @zk-sla/circuits dependency.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
# Pass a read token for zk-circuits as the zk_circuits_token build secret; it never lands in a layer.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store --mount=type=secret,id=zk_circuits_token     if [ -s /run/secrets/zk_circuits_token ]; then       git config --global url."https://x-access-token:$(cat /run/secrets/zk_circuits_token)@github.com/Shaker-Genopole/zk-circuits".insteadOf "https://github.com/Shaker-Genopole/zk-circuits";     fi     && pnpm install --frozen-lockfile     && rm -f /root/.gitconfig
RUN pnpm build
ARG SERVICE
RUN test -n "$SERVICE" || (echo "--build-arg SERVICE=<app> is required" && exit 1)
RUN pnpm --filter "@zk-sla/${SERVICE}" deploy --prod --legacy /out

FROM node:${NODE_VERSION}-slim AS runtime
ARG SERVICE
ENV NODE_ENV=production SERVICE_NAME=${SERVICE}
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
CMD ["node", "dist/index.js"]

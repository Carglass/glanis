# Multi-stage Node 26 OCI image for the Glanis Provider Node (`@glanis/core`, ADR-0008 §8).
# Build from the monorepo root:
#   docker build -f services/core/Dockerfile -t glanis-core .

FROM node:26-slim AS builder
WORKDIR /workspace

# Node 26 no longer bundles Corepack; pin pnpm to the version mise.toml pins.
RUN npm install -g pnpm@12.25.1

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages packages
COPY services/core services/core

# The workspace root brings esbuild; `@glanis/core...` brings the core and the packages it bundles.
RUN pnpm install --frozen-lockfile --filter . --filter "@glanis/core..."
RUN pnpm --filter @glanis/core build
# Runtime dependencies only. Workspace packages are already bundled into dist/main.mjs.
RUN pnpm --filter @glanis/core deploy --prod /prod \
  && rm -rf /prod/src /prod/scripts /prod/tsconfig.json /prod/Dockerfile

FROM node:26-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=4000

COPY --from=builder --chown=node:node /prod/package.json ./package.json
COPY --from=builder --chown=node:node /prod/node_modules ./node_modules
COPY --from=builder --chown=node:node /workspace/services/core/dist ./dist

USER node
EXPOSE 4000

# No image HEALTHCHECK: with the built-in TLS listener (and mutual TLS for node-to-node) a fixed probe
# cannot reach the port. Orchestrators probe GET /v1/health on the configured listener (docs/deployment.md).
CMD ["node", "dist/main.mjs"]

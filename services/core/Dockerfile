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

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/v1/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/main.mjs"]

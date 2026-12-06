FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS base

WORKDIR /app

# Upgrade on top of the pinned digest so fixed bookworm packages (libpam, libzstd) are installed.
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci

FROM base AS prod-deps
COPY package.json package-lock.json ./
# The runtime uses the generated client and the pg driver adapter.
# @prisma/debug stays: @prisma/adapter-pg loads it.
# The CLI, schema engine, and the parser packages they pull in (effect, mysql2, postgres.js) do not.
RUN npm ci --omit=dev && npm cache clean --force \
  && rm -rf \
    node_modules/prisma \
    node_modules/@prisma/config \
    node_modules/@prisma/engines \
    node_modules/@prisma/engines-version \
    node_modules/@prisma/fetch-engine \
    node_modules/@prisma/get-platform \
    node_modules/@prisma/dev \
    node_modules/@prisma/studio-core \
    node_modules/effect \
    node_modules/deepmerge-ts \
    node_modules/c12 \
    node_modules/empathic \
    node_modules/mysql2 \
    node_modules/postgres

FROM base AS builder
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npx prisma generate && npm run build

FROM builder AS migrate
CMD ["npx", "prisma", "migrate", "deploy"]

FROM base AS runner
ENV NODE_ENV=production
ENV PORT=3000
# next start is invoked with node. The npm CLI and its dependency tree are not needed at runtime.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=prod-deps /app/node_modules ./node_modules
# Prisma 7 generates the client into the repo, not node_modules/.prisma.
COPY --from=builder /app/generated ./generated
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY package.json next.config.mjs ./
COPY prisma ./prisma
COPY scripts/docker-start.mjs scripts/init-dev-secrets.mjs ./scripts/
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "scripts/docker-start.mjs"]

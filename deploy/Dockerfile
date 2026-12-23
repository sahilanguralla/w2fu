FROM node:24-slim AS builder
WORKDIR /build
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN npm ci --ignore-scripts
COPY tsconfig.base.json tsconfig.json ./
COPY packages/shared/ ./packages/shared/
COPY apps/api/ ./apps/api/
COPY apps/web/ ./apps/web/
RUN npm run build

FROM node:24-slim
ARG OCI_SOURCE="https://github.com/sahilanguralla/w2fu"
LABEL org.opencontainers.image.source="${OCI_SOURCE}" \
      org.opencontainers.image.description="w2fu - self-hosted US Federal & multi-state tax workspace" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN npm ci --omit=dev --ignore-scripts \
    && mkdir -p /data/cache /app/dist/src \
    && printf "import '../../apps/api/dist/webapp.js';\n" > /app/dist/src/webapp.js \
    && printf "import '../../apps/api/dist/db-migrate.js';\n" > /app/dist/src/db-migrate.js \
    && chown -R node:node /data \
    && chmod 0700 /data/cache

COPY --from=builder /build/packages/shared/dist ./packages/shared/dist
COPY --from=builder /build/apps/api/dist ./apps/api/dist
COPY --from=builder /build/apps/web/dist ./apps/web/dist
COPY apps/api/migrations/ ./apps/api/migrations/

EXPOSE 8080

USER node

CMD ["node", "apps/api/dist/webapp.js"]

FROM node:24-slim AS builder
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.base.json tsconfig.server.json tsconfig.frontend.json ./
COPY shared/ ./shared/
COPY scripts/build-fomantic.mjs ./scripts/build-fomantic.mjs
COPY src/ ./src/
COPY frontend/ ./frontend/
COPY static/ ./static/
RUN npm run build

FROM node:24-slim
ARG OCI_SOURCE="https://github.com/sahilanguralla/w2fu"
LABEL org.opencontainers.image.source="${OCI_SOURCE}" \
      org.opencontainers.image.description="w2fu - self-hosted US Federal & multi-state tax workspace" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
    && mkdir -p /data/cache \
    && chown -R node:node /data \
    && chmod 0700 /data/cache

COPY --from=builder /build/dist ./dist
COPY static/ ./static/
COPY --from=builder /build/static/ui.js ./static/ui.js
COPY --from=builder /build/static/fomantic.css ./static/fomantic.css
COPY --from=builder /build/static/fonts ./static/fonts
COPY src/migrations/ ./src/migrations/

EXPOSE 8080

USER node

CMD ["node", "dist/src/webapp.js"]

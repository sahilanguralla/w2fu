FROM node:24-alpine AS frontend
WORKDIR /build/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/src ./src
RUN npm run build

FROM python:3.12-slim
LABEL org.opencontainers.image.source="https://github.com/sahilanguralla/w2fu" \
      org.opencontainers.image.description="w2fu - self-hosted US Federal & multi-state tax workspace" \
      org.opencontainers.image.licenses="MIT"
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    && useradd --uid 1000 --create-home app \
    && mkdir -p /data/cache \
    && chown -R app:app /data \
    && chmod 0700 /data/cache

COPY src/ ./src/
COPY static/ ./static/
COPY --from=frontend /build/static/ui.js ./static/ui.js

EXPOSE 8080

USER app

ENTRYPOINT ["python"]
CMD ["-m", "src.webapp"]

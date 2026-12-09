# syntax=docker/dockerfile:1

FROM oven/bun:1 AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN bun install

COPY tsconfig.json vite.config.ts ./
COPY src ./src
RUN bun run build:web

FROM oven/bun:1-slim AS runtime
WORKDIR /app

ARG GIT_COMMIT=unknown
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=20128 \
    DATA_DIR=/app/data \
    GIT_COMMIT=${GIT_COMMIT}

COPY package.json ./
COPY --from=build /app/bun.lock ./
RUN bun install --production --frozen-lockfile

COPY src/server ./src/server
COPY src/version.ts ./src/version.ts
COPY --from=build /app/dist ./dist
COPY docker-entrypoint.sh /usr/local/bin/9r-entrypoint.sh
RUN chmod +x /usr/local/bin/9r-entrypoint.sh

RUN mkdir -p /app/data && chown -R bun:bun /app/data
USER bun

EXPOSE 20128
VOLUME ["/app/data"]

ENTRYPOINT ["/usr/local/bin/9r-entrypoint.sh"]
CMD ["bun", "src/server/index.ts"]

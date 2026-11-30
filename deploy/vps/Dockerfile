# MemoFlow Self-Hosted VPS Sync Server (Node 24 LTS, Non-Root, Multi-Stage)
FROM node:24-slim AS builder

WORKDIR /src
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/tsconfig.json ./packages/core/
COPY packages/db/package.json packages/db/tsconfig.json ./packages/db/
COPY apps/server/package.json apps/server/tsconfig.json ./apps/server/

RUN npm ci --workspace @memoflow/core --workspace @memoflow/db --workspace @memoflow/server --include-workspace-root=false

COPY packages/core/src ./packages/core/src
COPY packages/db/src ./packages/db/src
COPY packages/db/scripts ./packages/db/scripts
COPY apps/server/src ./apps/server/src
COPY apps/server/scripts ./apps/server/scripts

RUN npm run build:core && npm run build:db && npm run build:server && npm run build:server:bundle

FROM node:24-slim AS runtime

RUN groupadd --system memoflow && useradd --system --gid memoflow --home /data --shell /usr/sbin/nologin memoflow
WORKDIR /app

COPY --from=builder /src/apps/server/dist-bundle ./
RUN mkdir -p /data && chown -R memoflow:memoflow /app /data

USER memoflow
ENV NODE_ENV=production
ENV MEMOFLOW_DATA_DIR=/data
ENV MEMOFLOW_SYNC_HOST=0.0.0.0
ENV MEMOFLOW_SYNC_PORT=8787

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "/app/engine.mjs"]
CMD ["--mode=sync"]

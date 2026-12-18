FROM node:24-bookworm-slim

WORKDIR /app

# Static viewer + the self-hosted Node server. No npm install is needed: the local
# server uses only Node built-ins (node:sqlite, node:http, node:crypto).
COPY server/package.json ./server/
COPY server/local-server.mjs ./server/
COPY server/src ./server/src
COPY server/migrations ./server/migrations
COPY graph_viewer.html ./
COPY vendor ./vendor

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8788 \
    DATA_DIR=/data \
    LOCAL_USER=local@tracedeck

RUN mkdir -p /data && chown -R node:node /data
USER node

VOLUME ["/data"]
EXPOSE 8788

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8788/api/v2/limits').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/local-server.mjs"]

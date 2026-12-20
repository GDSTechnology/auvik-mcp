# GDS build: everything comes from the public npm registry. The Auvik client
# library is vendored as the workspace package packages/node-auvik
# (see CHANGELOG.GDS.md), so no GitHub Packages token is needed.
FROM node:26.15.1-alpine AS builder
WORKDIR /app
COPY package*.json ./
COPY packages/node-auvik/package.json ./packages/node-auvik/package.json
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

FROM node:26.15.1-alpine AS production
ARG VERSION=dev
ARG COMMIT_SHA=unknown
ARG BUILD_DATE=unknown

# Pull patched busybox (1.38.0-r13+) for CVE-2026-124747, CVE-2026-38753,
# CVE-2026-38755 and CVE-2025-60876.
RUN apk upgrade --no-cache busybox busybox-binsh
LABEL org.opencontainers.image.source="https://github.com/GDSTechnology/auvik-mcp" \
      org.opencontainers.image.title="auvik-mcp" \
      org.opencontainers.image.vendor="GDS Technology, LLC" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${COMMIT_SHA}" \
      org.opencontainers.image.created="${BUILD_DATE}"
LABEL io.modelcontextprotocol.server.name="io.github.GDSTechnology/auvik-mcp"
RUN addgroup -g 1001 -S appuser && adduser -S appuser -u 1001 -G appuser
WORKDIR /app
COPY package*.json ./
COPY --from=builder /app/packages/node-auvik/package.json ./packages/node-auvik/package.json
COPY --from=builder /app/packages/node-auvik/dist ./packages/node-auvik/dist
COPY --from=builder /app/packages/node-auvik/LICENSE /app/packages/node-auvik/NOTICE ./packages/node-auvik/
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force \
 && if [ "$VERSION" != "dev" ]; then node -e "const f='package.json',p=require('./'+f);p.version=process.argv[1];require('fs').writeFileSync(f,JSON.stringify(p,null,2)+'\n')" "$VERSION"; fi
COPY --from=builder /app/dist ./dist
USER appuser
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8080/health || exit 1
# MCP_HTTP_HOST=0.0.0.0: publish the port on loopback on the host.
# AUTH_MODE is not set here on purpose: it defaults to gateway when
# CONDUIT_S2S_SECRET is set (upstream behaviour) and to env when it is not
# (GDS compatibility mode, one startup warning). See CHANGELOG.GDS.md.
ENV NODE_ENV=production MCP_TRANSPORT=http MCP_HTTP_PORT=8080 MCP_HTTP_HOST=0.0.0.0 LOG_LEVEL=info \
    GDS_VERSION=${VERSION} GDS_COMMIT_SHA=${COMMIT_SHA} GDS_BUILD_DATE=${BUILD_DATE}
CMD ["node", "dist/index.js"]

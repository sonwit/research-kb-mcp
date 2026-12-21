# syntax=docker/dockerfile:1
#
# Shelf (shelf-mcp) in HTTP mode. Built in CI and published to ghcr.io/<owner>/<repo>.
#
# Runs as non-root and works with a read-only root filesystem: everything written goes to /data (database, file
# copies, the embedding model) and /tmp. Secrets are given as files with MCP_TOKEN_FILE, OPENALEX_API_KEY_FILE etc.
# The network guard (src/kb/netGuard.ts) applies as before. The container should also sit on a network without
# access to the LAN or a VPN such as Tailscale.

ARG NODE_IMAGE=node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54

# ── Build: TypeScript and native modules (better-sqlite3) ──────────────────
FROM ${NODE_IMAGE} AS bygg
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY config ./config
RUN npm run build && npm prune --omit=dev --no-audit --no-fund
# onnxruntime-node (for the embedding model) ships prebuilt binaries for every platform and GPU, about 550 MB.
# The image is only built for linux/amd64 and runs on CPU, so the rest is removed.
RUN ort=node_modules/onnxruntime-node/bin/napi-v6 \
 && rm -rf "$ort/darwin" "$ort/win32" "$ort/linux/arm64" \
 && rm -f "$ort/linux/x64/libonnxruntime_providers_cuda.so" "$ort/linux/x64/libonnxruntime_providers_tensorrt.so" \
 && test -f "$ort/linux/x64/onnxruntime_binding.node"

# ── Runtime: only Node, dist, config and production dependencies ───────────
FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    HOME=/tmp \
    KB_DATA_DIR=/data \
    IMPORT_ALLOWED_DIRS=/import \
    MCP_TRANSPORT=http \
    MCP_HOST=0.0.0.0 \
    MCP_PORT=3335
WORKDIR /app
COPY --from=bygg /app/package.json ./
COPY --from=bygg /app/node_modules ./node_modules
COPY --from=bygg /app/dist ./dist
COPY --from=bygg /app/config ./config
# The default user in the node image (1000:1000). Compose overrides it with `user:` so files on the host keep their owner.
USER node
EXPOSE 3335
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.MCP_PORT||3335)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/index.js"]

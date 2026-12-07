# Swarm: the web app and API server in one container.
# Build:  docker build -t swarm .
# Run:    docker run -p 8787:8787 -v swarm-data:/data -e SESSION_SECRET=... swarm

ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE} AS build
ARG DEBIAN_SNAPSHOT=""
WORKDIR /app
# better-sqlite3 compiles from source; ffmpeg-static downloads its binary on install.
RUN if [ -n "$DEBIAN_SNAPSHOT" ]; then \
      rm -f /etc/apt/sources.list.d/debian.sources \
      && printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/%s trixie main\ndeb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/%s trixie-security main\n' "$DEBIAN_SNAPSHOT" "$DEBIAN_SNAPSHOT" > /etc/apt/sources.list; \
    fi \
 && apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund
COPY . .
ARG SWARM_BUILD_REVISION=""
RUN SWARM_BUILD_REVISION="$SWARM_BUILD_REVISION" npm run build \
 && npm prune --omit=dev --no-audit --no-fund

FROM ${NODE_IMAGE}
ARG DEBIAN_SNAPSHOT=""
ARG ZLIB_VERSION=""
ARG OPENSSL_VERSION=""
ARG ZSTD_VERSION=""
ARG KRB5_VERSION=""
WORKDIR /app
# Tenant builds (DEBIAN_SNAPSHOT set) upgrade already installed libraries to the fixed security versions in images.lock.json.
RUN if [ -n "$DEBIAN_SNAPSHOT" ]; then \
      rm -f /etc/apt/sources.list.d/debian.sources \
      && printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/%s trixie main\ndeb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/%s trixie-security main\n' "$DEBIAN_SNAPSHOT" "$DEBIAN_SNAPSHOT" > /etc/apt/sources.list; \
    fi \
 && apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 ${ZLIB_VERSION:+"zlib1g=$ZLIB_VERSION"} \
 && if [ -n "$DEBIAN_SNAPSHOT" ]; then \
      apt-get install -y --no-install-recommends --only-upgrade \
      "libssl3t64=$OPENSSL_VERSION" "openssl=$OPENSSL_VERSION" "openssl-provider-legacy=$OPENSSL_VERSION" "libzstd1=$ZSTD_VERSION" \
      "libkrb5-3=$KRB5_VERSION" "libgssapi-krb5-2=$KRB5_VERSION" "libk5crypto3=$KRB5_VERSION" "libkrb5support0=$KRB5_VERSION"; \
    fi \
 && rm -rf /var/lib/apt/lists/*
# Tenant builds (DEBIAN_SNAPSHOT set) ship no package manager, as in the host and desktop bases: npm's bundled tar
# has HIGH findings fixed only in tar 8, which no npm release supports. The standalone image keeps Node's npm.
RUN if [ -n "$DEBIAN_SNAPSHOT" ]; then \
      rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg; \
    fi
ENV NODE_ENV=production \
    PORT=8787 \
    DB_PATH=/data/swarm.db \
    FILES_DIR=/data/files
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/server/package.json server/
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/web/dist web/dist
COPY companion companion
COPY scripts/browser-latency-probe.mjs scripts/browser-latency-probe.mjs
COPY infra/tenant-host/worker.mjs infra/tenant-host/worker.mjs
EXPOSE 8787
VOLUME ["/data"]
CMD ["node", "server/dist/index.js"]

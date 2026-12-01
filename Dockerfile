FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json tsconfig*.json ./
RUN npm ci --no-fund --no-audit
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM mcr.microsoft.com/dotnet/sdk:10.0-noble AS native-build
ARG BUILD_COMMIT=""
WORKDIR /src
COPY native/YukinoBridge.QQ/YukinoBridge.QQ.csproj native/YukinoBridge.QQ/packages.lock.json ./
RUN dotnet restore --locked-mode
COPY native/YukinoBridge.QQ/ ./
RUN dotnet publish -c Release --no-restore --self-contained false -p:UseAppHost=false -p:SourceRevisionId="$BUILD_COMMIT" -o /publish \
    && dotnet /publish/YukinoBridge.QQ.dll --self-test

FROM mcr.microsoft.com/dotnet/runtime:10.0-noble
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=native-build /publish ./native/qq
COPY package.json ./
COPY web ./web
COPY examples ./examples
COPY scripts/container-smoke.mjs ./scripts/container-smoke.mjs
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libatomic1 iputils-ping \
    && install -m 0755 /usr/bin/ping /usr/bin/ping.unprivileged \
    && mv -f /usr/bin/ping.unprivileged /usr/bin/ping \
    && rm -rf /var/lib/apt/lists/* \
    && node --version && dotnet --list-runtimes \
    && mkdir -p /app/data /media/core /media/video /media/manga \
    && chown -R "$APP_UID:$APP_UID" /app/data /media
USER $APP_UID
EXPOSE 5700
VOLUME ["/app/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:5700/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/cli.js", "--config", "/app/yukinobridge.json"]

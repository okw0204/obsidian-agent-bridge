FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY bridge/package.json bridge/package-lock.json bridge/tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY bridge/src/ ./src/
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund
ADD --checksum=sha256:f77b6dfc8c040214f2febad2b1b9b051b6a838a47b0f4fb90a31cfcb79b8fcec \
    https://github.com/obsidianmd/obsidian-releases/releases/download/v1.15.1/obsidian_1.15.1_amd64.deb /obsidian.deb

FROM node:26-bookworm-slim
RUN --mount=type=bind,from=build,source=/obsidian.deb,target=/obsidian.deb \
    apt-get update && apt-get install -y --no-install-recommends \
        xvfb xauth dbus-x11 libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/* \
    && dpkg-deb --extract /obsidian.deb / \
    && ln -s /opt/Obsidian/obsidian-cli /usr/local/bin/obsidian
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/dist/ ./dist/
COPY --from=build /app/node_modules/ ./node_modules/
COPY --chmod=0755 deploy/isolated-worker-start /usr/local/bin/isolated-worker-start
ENV HOME=/tmp/home
USER 1000:1000
ENTRYPOINT ["/usr/bin/timeout", "--kill-after=2s", "95s", "/usr/bin/xvfb-run", "-a", "-s", "-nolisten tcp -screen 0 1024x768x24", "/usr/local/bin/isolated-worker-start"]

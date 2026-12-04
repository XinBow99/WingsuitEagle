# syntax=docker/dockerfile:1
#
# Two-stage image for the LINEJS CLI (`line`), including the interactive
# terminal client `line tui`.
#
#   docker build -t linejs-cli .
#   docker run --rm -it -v linejs-data:/data linejs-cli auth login   # QR login once
#   docker run --rm -it -v linejs-data:/data linejs-cli               # chat (line tui)
#
# Stage 1 builds @evex-dev/linejs-types, @evex-dev/linejs and the CLI from this
# workspace, packs them exactly as they would be published (publishConfig
# points the exports at dist/), and installs the tarballs with production
# dependencies only. Stage 2 copies that install into a small runtime image.

ARG NODE_VERSION=24
ARG PNPM_VERSION=12.16.1

# ---------------------------------------------------------------------------
# Stage 1: build
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS builder
ARG PNPM_VERSION
ENV CI=true
RUN npm install --global --no-audit --no-fund "pnpm@${PNPM_VERSION}"

WORKDIR /src

# Manifests first so the dependency layer is cached until they change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY docs/package.json docs/
COPY packages/types/package.json packages/types/
COPY packages/linejs/package.json packages/linejs/
COPY packages/agent/package.json packages/agent/
COPY packages/cli/package.json packages/cli/
RUN pnpm install --frozen-lockfile --filter "@evex-dev/linejs-cli..."

COPY tsconfig.base.json vite.config.ts ./
COPY packages ./packages
RUN pnpm --filter "@evex-dev/linejs-cli..." run build

# Pack like `npm publish` would, then install the tarballs together so the CLI
# resolves the freshly built @evex-dev/linejs instead of the registry copy.
RUN mkdir /tarballs \
	&& for pkg in types linejs cli; do \
		(cd "packages/${pkg}" && pnpm pack --pack-destination /tarballs); \
	done
WORKDIR /opt/line
RUN npm init --yes > /dev/null \
	&& npm install --omit=dev --no-audit --no-fund /tarballs/*.tgz \
	&& npm cache clean --force \
	&& node node_modules/.bin/line --version

# ---------------------------------------------------------------------------
# Stage 2: runtime
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-alpine AS runtime

LABEL org.opencontainers.image.title="linejs-cli" \
	org.opencontainers.image.description="LINE in the terminal: LINEJS CLI with the interactive 'line tui' client" \
	org.opencontainers.image.source="https://github.com/evex-dev/linejs" \
	org.opencontainers.image.licenses="MIT"

# tini forwards signals and reaps children, so Ctrl+C and `docker stop` work.
RUN apk add --no-cache tini

COPY --from=builder /opt/line /opt/line

# Profiles (auth token + E2EE keys) live in /data; mount a volume to keep them.
ENV NODE_ENV=production \
	LINEJS_HOME=/data \
	PATH=/opt/line/node_modules/.bin:${PATH}
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
VOLUME ["/data"]

USER node
WORKDIR /home/node

# `line serve --host 0.0.0.0` (the web client backend) listens on 8787;
# `--mcp-host 0.0.0.0` makes the MCP endpoint on 8788 reachable (publish it on
# the host's 127.0.0.1 only, on the same port).
EXPOSE 8787 8788

ENTRYPOINT ["/sbin/tini", "--", "line"]
CMD ["tui"]

# Exact Node 20 release, pinned by tag and multi-arch index digest.
ARG NODE_IMAGE=node:20.20.2-bookworm-slim@sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0

# --- Build stage: dev dependencies and TypeScript sources stay here ---
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# --- Runtime stage: production dependencies and compiled output only ---
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist

# Unprivileged user shipped with the base image; /app stays root-owned.
USER node

# No EXPOSE: the admin API is off unless ADMIN_API_PORT is set at run time.
# No HEALTHCHECK: the service has no health endpoint.
# All configuration, including secrets, is supplied via environment variables.

# Exec form, so node receives SIGTERM from `docker stop` directly.
CMD ["node", "dist/index.js"]

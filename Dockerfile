# syntax=docker/dockerfile:1
#
# QueueLess API. Node 26 runs the TypeScript sources directly (built-in type
# stripping), so there is no compile step and no build output to copy around.
#
#   docker build -t queueless-api .
#   docker run --env-file .env -e NODE_ENV=production -p 4000:4000 queueless-api

ARG NODE_VERSION=26

# ---- check: install everything and typecheck, so a broken commit can't make an image
FROM node:${NODE_VERSION}-slim AS check
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run typecheck

# ---- deps: production dependencies only
FROM node:${NODE_VERSION}-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- runtime
FROM node:${NODE_VERSION}-slim AS runtime
ENV NODE_ENV=production \
    PORT=4000
WORKDIR /app
# Run as the image's unprivileged user, with the app files read-only to it
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
# Copying from the check stage makes the typecheck a required step of the build
COPY --from=check /app/src ./src
USER node
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# exec form: node is PID 1 and receives SIGTERM for the graceful shutdown
CMD ["node", "src/server.ts"]

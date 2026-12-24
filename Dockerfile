FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/provider-whatsapp/package.json packages/provider-whatsapp/
COPY apps/api/package.json apps/api/
COPY apps/mcp/package.json apps/mcp/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev
# Some hosts (NAS shares) create files nobody else can read, and the app runs as a different user
RUN chmod -R a+rX /app

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NODE_OPTIONS=--disable-warning=ExperimentalWarning
COPY --from=build /app /app
USER node

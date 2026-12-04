# syntax=docker/dockerfile:1.7
# jetwall: multi-stage build producing a small, non-root Next.js standalone image.
#   docker build -t jetwall .
#   docker run -p 3000:3000 --env-file .env.local jetwall

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:22-alpine AS build
WORKDIR /app
# e.g. --build-arg NEXT_PUBLIC_BASE_PATH=/jetwall (baked into the bundle).
ARG NEXT_PUBLIC_BASE_PATH=""
ENV NEXT_TELEMETRY_DISABLED=1 JETWALL_STANDALONE=1 NEXT_PUBLIC_BASE_PATH=$NEXT_PUBLIC_BASE_PATH
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ARG NEXT_PUBLIC_BASE_PATH=""
ENV NEXT_PUBLIC_BASE_PATH=$NEXT_PUBLIC_BASE_PATH
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 \
    # NextAuth behind a proxy / ingress: trust the forwarded host.
    AUTH_TRUST_HOST=true
RUN addgroup -S -g 10001 jetwall && adduser -S -u 10001 -G jetwall jetwall \
 && mkdir -p /data && chown jetwall:jetwall /data
COPY --from=build --chown=jetwall:jetwall /app/.next/standalone ./
COPY --from=build --chown=jetwall:jetwall /app/.next/static ./.next/static
COPY --from=build --chown=jetwall:jetwall /app/public ./public
USER 10001
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:3000${NEXT_PUBLIC_BASE_PATH}/api/healthz" >/dev/null || exit 1
CMD ["node", "server.js"]

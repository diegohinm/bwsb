# Build stage
FROM node:22 AS builder

WORKDIR /app

COPY package*.json ./

RUN npm ci

COPY ./prisma /app/prisma
COPY ./scripts/prisma-generate.mjs /app/scripts/

RUN npm run prisma:generate

COPY . /app

ARG GIT_COMMIT=unknown
ARG APP_VERSION=dev

RUN npm run build
RUN npm prune --omit=dev


# Runtime stage
FROM node:22-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/dist /app/dist
COPY --from=builder /app/node_modules /app/node_modules
COPY --from=builder /app/package.json /app/package.json

USER node

EXPOSE 3000

CMD ["node", "dist/server.js"]
FROM node:24-alpine
WORKDIR /app
RUN apk add --no-cache openssl
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
RUN npm ci
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN npm run db:generate -w @marketplace/api && npm run build -w @marketplace/shared && npm run build -w @marketplace/api && npm run demo:typecheck -w @marketplace/api
RUN mkdir -p /app/data/uploads /app/data/demo-state && chown node:node /app/data/uploads /app/data/demo-state
USER node
WORKDIR /app/apps/api
EXPOSE 4000
CMD ["node", "dist/server.js"]

# Build context: repo root. Bundle first on the host: pnpm --filter @app/server build
FROM node:22-alpine

WORKDIR /app
COPY apps/server/dist/main.js ./main.js

RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production \
    DB_PATH=/data/trips.db \
    PORT=8787
VOLUME /data
USER node

EXPOSE 8787
CMD ["node", "--disable-warning=ExperimentalWarning", "main.js"]

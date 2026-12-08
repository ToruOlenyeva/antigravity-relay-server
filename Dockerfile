FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production \
    UI_PORT=8089 \
    PROXY_PORT=8091 \
    DATA_DIR=/data \
    AUTH_MODE=password

COPY package.json ./
COPY src ./src
COPY web ./web
COPY assets ./assets

RUN mkdir -p /data && chmod 700 /data

EXPOSE 8089 8091

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.UI_PORT || 8089) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/main.mjs"]

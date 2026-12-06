FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
COPY server/package.json ./server/package.json
COPY web/app/package.json ./web/app/package.json
COPY web/shared/package.json ./web/shared/package.json

RUN npm ci --include=dev

COPY . .

RUN npm run build && mkdir -p /data && chmod 755 /data

ENV NODE_ENV=production
ENV PORT=3000
ENV BASA_DATA_DIR=/data
ENV BASA_DB_PATH=/data/basa.db
ENV JAM_TRUST_PROXY=true

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/index.js"]

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    MULTICUT_MODE=cloud \
    MULTICUT_HOST=0.0.0.0 \
    MULTICUT_PORT=3210 \
    MULTICUT_DATA_DIR=/data

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public

RUN mkdir -p /data && chown node:node /data

USER node

VOLUME ["/data"]
EXPOSE 3210

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "const host=(process.env.MULTICUT_ALLOWED_HOSTS||'').split(',')[0]||'127.0.0.1';fetch('http://127.0.0.1:3210/api/health',{headers:{host}}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]

CMD ["node", "src/server.js"]

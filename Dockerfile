FROM node:lts-alpine AS builder

WORKDIR /app
RUN apk add --update python3 make g++ && rm -rf /var/cache/apk/*

COPY . .

RUN npm i
RUN npm run build


FROM node:lts-alpine AS runtime
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist

# Docker healthcheck op GET /Health: gezond zolang de heartbeat STATUS_GOED is (src/mqtt/health.controller.ts)
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3000/Health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

ENTRYPOINT ["node", "./dist/main.js"]

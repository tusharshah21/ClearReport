FROM node:22-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY index.html vite.config.ts tsconfig*.json ./
COPY public/ ./public/
COPY src/ ./src/
COPY server/ ./server/
COPY scripts/copy-ocr.mjs scripts/check-dist.mjs ./scripts/
COPY test-data/reports/demo.pdf test-data/reports/demo-lab2.pdf ./test-data/reports/

RUN npm run build && npm run build:server

RUN mkdir -p /prod \
  && printf '%s\n' '{"name":"clearreport-server","private":true,"type":"module","dependencies":{"@google/genai":"^3.12.0"}}' > /prod/package.json \
  && cd /prod \
  && npm install --omit=dev --no-audit --no-fund

FROM node:22-slim
ENV NODE_ENV=production \
    PORT=8080
WORKDIR /app

COPY --from=build /prod/package.json ./package.json
COPY --from=build /prod/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server

USER node
EXPOSE 8080
CMD ["node", "dist-server/index.js"]

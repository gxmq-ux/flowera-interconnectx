FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json* ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/agent/package.json apps/agent/package.json

RUN npm install --no-audit --no-fund

COPY packages ./packages
COPY apps ./apps

RUN npm run build

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4000
ENV TRUST_PROXY=true

EXPOSE 4000

CMD ["npm", "run", "start"]

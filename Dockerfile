FROM node:24-slim AS builder
WORKDIR /app

RUN npm install -g pnpm

COPY package.json pnpm-workspace.yaml ./
RUN pnpm install

COPY . .
RUN pnpm run build
RUN pnpm prune --prod

FROM node:24-slim AS production
WORKDIR /app

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/db ./db
COPY --from=builder /app/CHANGELOG.md ./CHANGELOG.md
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/public ./public

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=2 \
    CMD node -e "fetch('http://127.0.0.1:55914/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

EXPOSE 55914
ENV NODE_ENV=production
ENV PORT=55914

LABEL description="Yet Another Web (OpenAgentWeb) — SQLite action index for the web"

CMD ["node", "dist/server.js"]

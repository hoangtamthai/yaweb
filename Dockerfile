FROM ubuntu:24.04 AS builder
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl clang git \
    && rm -rf /var/lib/apt/lists/*

# Install Blood toolchain and blood-browser
RUN curl -fsSL https://blood-lang.org/install.sh | sh
RUN curl -fsSL https://bloodbrowser.context.dev/install.sh | sh
ENV PATH="/root/.blood/bin:/root/.local/bin:${PATH}"

COPY package.blood package.lock ./
COPY db ./db
COPY public ./public
COPY src ./src

RUN mkdir -p bin \
    && blood check --all-errors \
    && blood build --release yaweb.server.main -o bin/yaweb-server \
    && blood build --release yaweb.cli.main -o bin/yaweb-cli \
    && blood build --release yaweb.mcp.main -o bin/yaweb-mcp \
    && blood build --release yaweb.auth_mcp.main -o bin/yaweb-auth-mcp

FROM ubuntu:24.04 AS production
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/bin ./bin
COPY --from=builder /root/.local/bin/blood-browser /usr/local/bin/blood-browser
COPY --from=builder /app/db ./db
COPY --from=builder /app/public ./public

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=2 \
    CMD curl -fsS http://127.0.0.1:55915/health || exit 1

EXPOSE 55915
ENV PORT=55915
ENV DATABASE_PATH=/app/data/openagentweb.db
ENV BLOOD_BROWSER_BIN=/usr/local/bin/blood-browser

LABEL description="Yet Another Web (OpenAgentWeb) — Native Blood SQLite action index for the web"

CMD ["./bin/yaweb-server"]

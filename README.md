# yaweb (Blood Edition)

**Yet Another Web** (*OpenAgentWeb*) — an open-source **action index for the web** rewritten natively in **[Blood](https://blood-lang.org)** and powered by **[Blood Browser](https://bloodbrowser.context.dev/)** and pure-Blood **bsqlite** (SQLite 3 WAL mode).

Preserves the exact 1:1 folder structure and warm charcoal aesthetic of `yastream` while compiling to zero-dependency native binaries.

## Architecture

| Layer | Technology | Responsibility |
| :--- | :--- | :--- |
| **Data & State** | Pure-Blood `bsqlite` + WAL mode | Single-file `./data/openagentweb.db` storing sites, route templates with request-level metadata (`fetch_level`, `needs_cookie`, `needs_authorization`, `needs_browser`, `curl_viable`), versioned manifests, AES-256-GCM encrypted `site_credentials`, `IMMEDIATE` transactional idempotency locks, signed receipts, and drift telemetry. |
| **Manifest Contract** | `src/lib/manifest_schema.blood` | Strict structural validation for `FetchLevel` (`http_public` → `http_cookie` → `http_auth` → `browser_public` → `browser_auth`), `input_schema`, `execution_plan` (`http` with optional browser fallback, or `playwright`), and `verify_rules`. |
| **Browser, Indexer & Prober** | `blood-browser` + `pkg/zip` + `prober.blood` (`src/service/indexer/`) | Launches lightweight `blood-browser` (26 MB, zero Chromium) to capture DOM/forms/interactive elements, bundles HAR + accessibility snapshot into `.trace.zip`, probes routes for fastest direct HTTP/cURL vs cookie/auth/browser requirements, and compiles `draft` manifests. |
| **Execution Runtime** | `pkg/http` + `blood-browser` (`src/service/runner/`) | Fastest-path direct HTTP/cURL execution with automatic encrypted cookie/authorization injection from `site_credentials`, pre-execution auth checks pointing to Auth MCP, `blood-browser` fallback, transactional idempotency locks, `write_irreversible` approval gates, and HMAC-SHA256 signed receipts. |
| **Agent Interface** | Native `pkg/mcp` + `pkg/mcp.stdio` + `pkg/http` | Exposes published manifests as `<domain>.<action_name>` Action MCP tools (stdio & `/mcp`), dedicated **Auth / Cookie MCP** (`yaweb-auth-mcp` & `/mcp/auth`), REST API (`/api/*`, `/api/sites/overview`), visual Indexed Sites & Route Request-Level Explorer (`/`), and admin dashboard (`/dashboard?key=debug-key`). |
| **Drift Detection** | Canary Worker (`src/service/canary/`) | Runs read-only actions against an isolated temp copy of `./data/openagentweb.db`, logs `drift_checks`, and updates rolling `drift_score` + site status. |
| **Live Perf Monitor** | `PerfMonitor` (`src/service/monitor/`) | Tracks live per-module p50/p95/p99/max latency, SQLite mutex wait, in-flight calls, and slow events across every module; exposed via `/monitor?key=debug-key`, `/api/monitor`, `yaweb-cli monitor`, `yaweb://monitor` MCP resource, and `Server-Timing` HTTP headers. |

## Quick Start

```bash
# Build native release binaries
blood build --release yaweb.server.main   -o bin/yaweb-server
blood build --release yaweb.cli.main      -o bin/yaweb-cli
blood build --release yaweb.mcp.main      -o bin/yaweb-mcp
blood build --release yaweb.auth_mcp.main -o bin/yaweb-auth-mcp

# Seed ./data/openagentweb.db
./bin/yaweb-cli seed

# Probe indexed sites for fastest HTTP/cURL vs Cookie/Auth/Browser level
./bin/yaweb-cli probe

# Start HTTP server on 0.0.0.0:55915
./bin/yaweb-server

# Monitor live per-module latency & slowest bottlenecks while running
./bin/yaweb-cli monitor            # live refreshing terminal view (or --once / --json)

# Run stdio Action MCP server or Auth / Cookie MCP server
./bin/yaweb-mcp
./bin/yaweb-auth-mcp

# Run all Blood unit & integration tests
blood test

# Build & test Chrome / Firefox Flow Recorder extension
node extension/scripts/build.mjs
node --test extension/test/extension.test.mjs
```

## Browser Extension (Chrome & Firefox)

Capture real user interaction flows, standard **HAR 1.2** network traces, DOM form/accessibility snapshots, and verification rules directly from Chrome or Firefox into `.trace.zip`, `.har`, or straight into a running `yaweb-server` via `POST /api/traces/compile`. See [`extension/README.md`](extension/README.md) for load and usage instructions.

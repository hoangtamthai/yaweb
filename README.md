# yaweb (Blood Edition)

**Yet Another Web** (*OpenAgentWeb*) — an open-source **action index for the web** rewritten natively in **[Blood](https://blood-lang.org)** and powered by **[Blood Browser](https://bloodbrowser.context.dev/)** and pure-Blood **bsqlite** (SQLite 3 WAL mode).

Preserves the exact 1:1 folder structure and warm charcoal aesthetic of `yastream` while compiling to zero-dependency native binaries.

## Architecture

| Layer | Technology | Responsibility |
| :--- | :--- | :--- |
| **Data & State** | Pure-Blood `bsqlite` + WAL mode | Single-file `./data/openagentweb.db` storing sites, route templates, versioned manifests, `IMMEDIATE` transactional idempotency locks, signed receipts, and drift telemetry. |
| **Manifest Contract** | `src/lib/manifest_schema.blood` | Strict structural validation for `input_schema`, `execution_plan` (`http` with optional browser fallback, or `playwright`), and `verify_rules` (`http_status`, `json_path_equals`, `dom_selector_visible`, `url_matches`). |
| **Browser & Indexer** | `blood-browser` + `pkg/zip` (`src/service/indexer/`) | Launches lightweight `blood-browser` (26 MB, zero Chromium) to capture DOM/forms/interactive elements, bundles HAR + accessibility snapshot into `.trace.zip`, clusters URLs into `route_templates`, and compiles `draft` manifests. |
| **Execution Runtime** | `pkg/http` + `blood-browser` (`src/service/runner/`) | API-first HTTP execution with automatic `blood-browser` fallback, transactional idempotency locks, `write_irreversible` approval gates, deterministic verification, and HMAC-SHA256 signed receipts (`std.crypto`). |
| **Agent Interface** | Native `pkg/mcp` + `pkg/mcp.stdio` + `pkg/http` | Exposes published manifests as `<domain>.<action_name>` MCP tools (stdio & `/mcp` HTTP), REST API (`/api/*`), landing UI (`/`), and admin dashboard (`/dashboard?key=debug-key`). |
| **Drift Detection** | Canary Worker (`src/service/canary/`) | Runs read-only actions against an isolated temp copy of `./data/openagentweb.db`, logs `drift_checks`, and updates rolling `drift_score` + site status. |

## Quick Start

```bash
# Build native release binaries
blood build --release yaweb.server.main -o bin/yaweb-server
blood build --release yaweb.cli.main    -o bin/yaweb-cli
blood build --release yaweb.mcp.main    -o bin/yaweb-mcp

# Seed ./data/openagentweb.db
./bin/yaweb-cli seed

# Start HTTP server on 0.0.0.0:55915
./bin/yaweb-server

# Run stdio MCP server
./bin/yaweb-mcp

# Run all Blood unit & integration tests
blood test
```

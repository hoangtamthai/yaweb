# Changelog

## 0.1.0

- Native **Blood** implementation of **yaweb** (OpenAgentWeb) — local-first SQLite action index for the web
- Pure-Blood `bsqlite` storage in WAL mode with `foreign_keys = ON`, `busy_timeout = 5000`, and encrypted `site_credentials` vault (AES-256-GCM)
- Strict `ActionManifest` contract validation (`FetchLevel` L1–L5, `input_schema`, `execution_plan`, `verify_rules`)
- Blood Browser (`blood-browser`) recorder, HAR/ZIP trace compiler (`compile` CLI + `POST /api/traces/compile`), fast-path HTTP prober, and Chrome/Firefox MV3 Flow Recorder extension
- Execution runtime with direct HTTP/cURL fast-path, `blood-browser` fallback, `IMMEDIATE` transactional idempotency locks, `write_irreversible` approval gates, and HMAC-SHA256 signed receipts
- Action MCP (`/mcp`, `yaweb-mcp`) + Auth / Cookie MCP (`/mcp/auth`, `yaweb-auth-mcp`), REST API (`/api/*`), Site & Route Request-Level Explorer (`/`), and Admin Dashboard (`/dashboard?key=...`)
- Isolated temp-DB canary drift worker with rolling `drift_score`
- Real-time runtime module latency monitor (`/monitor?key=...`, `/api/monitor`, `yaweb-cli monitor`, `yaweb://monitor`, `Server-Timing` headers) pinpointing slow modules and source files live

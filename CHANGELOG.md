# Changelog

## 0.1.0

- Initial release of **yaweb** (OpenAgentWeb) — SQLite-backed Action Index for the Web
- SQLite (`better-sqlite3` + Drizzle ORM) with WAL mode, foreign keys, and `busy_timeout = 5000`
- Strict Zod `ActionManifest` schema, runtime argument validator, and SQLite serialization helpers
- Playwright + HAR indexer CLI (`record`, `compile`, `list`, `publish`) with URL route template clustering
- Execution runtime with API-first HTTP execution, Playwright fallback, transactional idempotency locks, deterministic post-condition verification, and HMAC-signed receipts
- MCP server (`@modelcontextprotocol/sdk`) exposing `<domain>.<action_name>` tools over stdio & Streamable HTTP with `write_irreversible` approval gates
- Hono REST API, yastream-styled landing page (`/`), and Hono JSX + Tailwind admin dashboard (`/dashboard`)
- Canary drift detection runner executing read-only manifests against an isolated DB copy and updating rolling `drift_score`

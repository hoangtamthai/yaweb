# yaweb

**Yet Another Web** (*OpenAgentWeb*) — an open-source **action index for the web** that compiles websites into versioned, typed, verifiable actions exposed over **MCP** and **REST**, powered by local-first **SQLite (WAL mode)**.

Built with the same clean TypeScript, Hono, Drizzle ORM, Zod, and dark warm aesthetic as `yastream`.

## Architecture

| Layer | Technology | Responsibility |
| :--- | :--- | :--- |
| **Data & State** | SQLite (`better-sqlite3` + Drizzle ORM) + WAL mode | Single-file `./data/openagentweb.db` storing sites, route templates, versioned manifests, transactional idempotency locks, signed receipts, and drift telemetry. |
| **Manifest Contract** | Zod v4 (`src/lib/manifest-schema.ts`) | Strict schemas for `input_schema`, `execution_plan` (`http` with optional Playwright fallback, or `playwright`), and `verify_rules` (`http_status`, `json_path_equals`, `dom_selector_visible`, `url_matches`). |
| **Indexer CLI** | Playwright + HAR (`src/service/indexer/`, `src/cli.ts`) | Records HAR + Playwright traces + accessibility/form snapshots, clusters URLs into parameterized route templates, and compiles draft `ActionManifest` rows into SQLite. |
| **Execution Runtime** | `ActionRunner` (`src/service/runner/`) | API-first HTTP execution with automatic Playwright fallback, SQLite `IMMEDIATE` transactional idempotency locks, approval gates for `write_irreversible`, deterministic post-condition verification, and HMAC-SHA256 signed receipts. |
| **Agent Interface** | `@modelcontextprotocol/sdk` + Hono REST + Dashboard | Exposes published manifests as `<domain>.<action_name>` MCP tools (stdio & Streamable HTTP `/mcp`), REST API (`/api/*`), landing UI (`/`), and Hono JSX + Tailwind admin dashboard (`/dashboard?key=debug-key`). |
| **Drift Detection** | Canary Worker (`src/service/canary/`, `scripts/canary.ts`) | Runs read-only actions against an isolated temp copy of the SQLite DB, logs results to `drift_checks`, and updates rolling `drift_score`. |

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Seed local SQLite database (./data/openagentweb.db) with demo site & actions
npm run seed

# 3. Start HTTP server (Landing UI, REST API, Streamable HTTP MCP, Dashboard, Demo endpoints)
npm run dev
```

Visit:
- Landing UI: `http://localhost:55914/`
- Admin Dashboard: `http://localhost:55914/dashboard?key=debug-key`
- REST API: `http://localhost:55914/api/manifests`
- Streamable HTTP MCP: `http://localhost:55914/mcp`

## CLI Usage

### Record & Compile a Website into a Draft Manifest

```bash
# Record HAR + Playwright trace + accessibility snapshot
npm run indexer -- record https://example.com --site example.com --out ./recordings

# Compile trace archive into route_templates + draft action_manifest in SQLite
npm run indexer -- compile ./recordings/<file>.trace.zip --site example.com

# List and publish manifests
npm run indexer -- list
npm run indexer -- publish <manifest-id>
```

### Run Stdio MCP Server (Claude Desktop / Cursor / Antigravity)

```bash
npm run mcp
```

Example MCP client config:
```json
{
  "mcpServers": {
    "yaweb": {
      "command": "npx",
      "args": ["tsx", "src/mcp.ts"]
    }
  }
}
```

### Run Canary Drift Checks

```bash
npm run canary
```

## Testing

```bash
npm test                 # Run all Vitest projects
npm run test:schema      # ActionManifest schema & validator
npm run test:db          # SQLite WAL, pragmas, seed & idempotency transactions
npm run test:indexer     # Route clustering, live Playwright record & trace compiler
npm run test:runner      # Execution runtime, idempotency replay, fallback & signed receipts
npm run test:mcp         # MCP client/server tool listing, execution, approval gates & refresh
npm run test:api         # Hono REST API, Streamable HTTP MCP, landing UI & dashboard
npm run test:canary      # Drift detection against temp DB copy & broken DOM selector score bump
```

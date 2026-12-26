# Agent Guide for yaweb

## Project Overview

**yaweb** (*Yet Another Web* / OpenAgentWeb) is an open-source **action index for the web** that compiles websites into versioned, typed, verifiable actions exposed over **MCP** and **REST**, backed by local-first **SQLite** in WAL mode.

- **Version**: 0.1.0
- **Node.js**: >=22.0.0
- **Style**: Follows the `yastream` folder structure, Hono + Hono JSX + Tailwind v4 stack, strict ESM TypeScript (`nodenext`), Zod v4 validation, and dark warm charcoal UI theme.

## Quick Commands

```bash
npm install      # Install dependencies (or pnpm i)
npm run build    # Build TypeScript -> dist/
npm run seed     # Seed SQLite DB (./data/openagentweb.db) with demo site & actions
npm run dev      # Build and run HTTP server (REST + MCP HTTP + Dashboard + UI)
npm run mcp      # Start standalone stdio MCP server
npm run indexer  # Run Playwright + HAR indexer CLI (record | compile | list | publish)
npm run canary   # Run read-only canary drift checks against a temp DB copy
npm test         # Run full Vitest project suite
```

## Project Structure

```text
yaweb/
├── data/                            # Git-ignored SQLite WAL database (openagentweb.db)
├── db/
│   └── schema.sql                   # Canonical SQLite DDL (6 tables + indexes)
├── public/
│   ├── css/
│   │   ├── style.css                # yastream-aligned warm charcoal landing theme
│   │   └── tailwind.css             # Tailwind v4 @theme tokens for dashboard
│   ├── js/
│   │   └── landing.js               # Interactive MCP/REST config builder & action explorer
│   ├── icons.svg
│   └── landing.html                 # Landing page served at /
├── scripts/
│   ├── seed.ts                      # Seeds demo.yaweb.local site + read/write/irreversible manifests
│   └── canary.ts                    # Runs read-only drift checks against temp DB copy
└── src/
    ├── server.ts                    # Hono HTTP entrypoint (REST, /mcp, /demo, /dashboard, /)
    ├── app.ts                       # Hono app factory (shared by server & tests)
    ├── mcp.ts                       # Stdio MCP server entrypoint
    ├── cli.ts                       # Indexer CLI (record, compile, list, publish)
    ├── api/
    │   ├── controller/
    │   │   └── actions-api.ts       # REST handlers for sites, manifests, execute, receipts, drift
    │   └── router/
    │       ├── api.ts               # /api/* routes
    │       ├── mcp.ts               # /mcp Streamable HTTP MCP route
    │       ├── demo.ts              # /demo/* local target routes for seeded actions
    │       ├── dashboard.tsx        # Hono JSX + Tailwind admin dashboard (/dashboard?key=...)
    │       └── public.ts            # Landing page & static assets
    ├── db/
    │   ├── client.ts                # better-sqlite3 init + WAL pragmas + schema.sql bootstrap
    │   ├── queries.ts               # Typed queries, transactional idempotency locks, drift score
    │   └── schema/                  # Drizzle ORM SQLite table definitions
    ├── lib/
    │   └── manifest-schema.ts       # Zod ActionManifest contract, validators, SQLite JSON helpers
    ├── service/
    │   ├── indexer/                 # Playwright recorder, URL route clusterer, HAR/DOM compiler
    │   ├── runner/                  # HTTP executor, Playwright executor, verifier, ActionRunner
    │   ├── mcp/                     # YawebMcpServer exposing <domain>.<action_name> tools
    │   └── canary/                  # Temp-copy canary runner & rolling drift_score updater
    └── utils/
        ├── browser.ts               # Playwright Chromium launcher + cached binary discovery
        ├── constant.ts              # Constants
        ├── crypto.ts                # SHA-256 canonical hashing, HMAC receipt signing, AES-256-GCM vault
        ├── env.ts                   # Zod-validated environment configuration
        ├── error.ts                 # Typed error hierarchy & handleError()
        └── logger.ts                # Structured Logger (supports stderr-only mode for stdio MCP)
```

## Code Conventions

- Use `Logger` from `src/utils/logger.ts` for logging (never write logs to stdout in `src/mcp.ts`)
- Use `ENV` from `src/utils/env.ts` for configuration defaults
- Use typed errors from `src/utils/error.ts` and `handleError()` for consistent API error responses
- All source files are strict TypeScript (`.ts` / `.tsx`) with ESM imports using `.js` extensions
- Keep `db/schema.sql` and `src/db/schema/*.ts` aligned 1:1

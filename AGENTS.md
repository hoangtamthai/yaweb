# Agent Guide for yaweb (Blood Edition)

## Project Overview

**yaweb** (*Yet Another Web* / OpenAgentWeb) is an open-source **action index for the web** written in **Blood** (`blood-lang.org`), compiling websites into versioned, typed, verifiable actions exposed over **MCP** and **REST**, backed by pure-Blood **bsqlite** (SQLite 3 WAL mode) and **Blood Browser** (`bloodbrowser.context.dev`).

- **Version**: 0.1.0
- **Toolchain**: Blood 0.0.23 + Clang 16+ + `blood-browser`
- **Structure**: 1:1 mirror of `yastream`'s folder layout (`src/{server,app,mcp,cli,api/{router,controller},db/{schema,client,queries,seed},lib,service/{indexer,runner,mcp,canary},utils}`, `db/schema.sql`, `public/*`).

## Quick Commands

```bash
blood check                                     # Type & ownership check entire workspace
blood test                                      # Run all native Blood tests
blood build --release yaweb.server.main   -o bin/yaweb-server
blood build --release yaweb.cli.main      -o bin/yaweb-cli
blood build --release yaweb.mcp.main      -o bin/yaweb-mcp
blood build --release yaweb.auth_mcp.main -o bin/yaweb-auth-mcp
./bin/yaweb-cli seed                            # Seed ./data/openagentweb.db
./bin/yaweb-cli probe                           # Probe indexed routes for fastest HTTP/cURL vs browser & auth level
./bin/yaweb-server                              # Start HTTP server (0.0.0.0:55915)
./bin/yaweb-mcp                                 # Start standalone stdio Action MCP server
./bin/yaweb-auth-mcp                            # Start standalone stdio Auth / Cookie MCP server
./bin/yaweb-cli record <url> --site <domain>    # Record site via blood-browser -> .trace.zip
./bin/yaweb-cli compile <trace.zip>             # Compile HAR/DOM trace -> SQLite draft manifest
./bin/yaweb-cli canary                          # Run isolated temp-DB canary drift checks
./bin/yaweb-cli monitor [--once] [--json]       # Live per-module latency monitor against running server
```

## Project Structure

```text
yaweb/
├── package.blood                    # Blood manifest (bsqlite, http, mcp, mcp.stdio, zip, regex)
├── package.lock                     # Locked first-party Blood dependencies
├── bin/                             # Compiled native binaries (git-ignored)
├── data/                            # SQLite WAL database (openagentweb.db, git-ignored)
├── db/
│   └── schema.sql                   # Canonical SQLite DDL (7 tables + indexes, incl. site_credentials & fetch_level)
├── public/                          # yastream-styled dark warm landing page (Indexed Sites & Route Level Explorer)
└── src/
    ├── server.blood                 # HTTP server entrypoint (0.0.0.0:PORT)
    ├── app.blood                    # http.App layer + route registry + CORS
    ├── mcp.blood                    # Standalone stdio Action MCP entrypoint
    ├── auth_mcp.blood               # Standalone stdio Auth / Cookie MCP entrypoint
    ├── cli.blood                    # CLI (record | compile | list | probe | publish | seed | canary | monitor)
    ├── api/
    │   ├── controller/
    │   │   └── actions_api.blood    # REST handlers (sites/overview, probe, auth vault, manifests, receipts)
    │   └── router/
    │       ├── api.blood            # /api/* routes
    │       ├── mcp.blood            # /mcp & /mcp/auth HTTP JSON-RPC MCP routes
    │       ├── monitor.blood        # /monitor live UI + /api/monitor JSON/reset/config routes
    │       ├── demo.blood           # /demo/* local target endpoints (L1-L5)
    │       ├── dashboard.blood      # yastream-styled admin dashboard (/dashboard?key=...)
    │       └── public.blood         # Landing page + static files
    ├── db/
    │   ├── client.blood             # bsqlite init + WAL + foreign_keys + schema.sql & auto-migration
    │   ├── queries.blood            # Typed SQL queries, IMMEDIATE tx idempotency, credential vault, drift score
    │   ├── seed.blood               # Idempotent seed_database()
    │   └── schema/                  # Row structs matching db/schema.sql 1:1 (incl. site_credentials)
    ├── lib/
    │   └── manifest_schema.blood    # FetchLevel, RequestProfile, ActionManifest validation, JSON helpers
    ├── service/
    │   ├── indexer/                 # route_clusterer, recorder, compiler, fast-path HTTP prober
    │   ├── runner/                  # template, verifier, http_executor, browser_executor, action_runner
    │   ├── mcp/                     # Action MCP (<domain>.<action_name>) + Auth MCP (cookie/auth vault)
    │   ├── monitor/                 # Live per-module latency profiler (PerfMonitor service + bottleneck hints)
    │   └── canary/                  # Isolated temp-DB canary runner + rolling drift_score
    └── utils/
        ├── browser.blood            # blood-browser binary resolver & Process runner
        ├── constant.blood
        ├── crypto.blood             # SHA-256, canonical JSON hash, HMAC-SHA256, AES-256-GCM, UUIDv4
        ├── env.blood                # .env + EnvConfig loader
        ├── error.blood              # Typed YawebError enum
        ├── logger.blood             # yastream-style [NAME  ][L] logger
        └── text.blood               # Shared ASCII text helpers
```

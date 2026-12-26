-- Recommended connection pragmas (run on every startup):
-- PRAGMA journal_mode = WAL;
-- PRAGMA foreign_keys = ON;
-- PRAGMA busy_timeout = 5000;

-- 1. Indexed domains / sites
CREATE TABLE IF NOT EXISTS sites (
  id              TEXT PRIMARY KEY, -- UUID generated in app code
  domain          TEXT UNIQUE NOT NULL,
  display_name    TEXT NOT NULL,
  auth_type       TEXT NOT NULL DEFAULT 'none' CHECK (auth_type IN ('none', 'oauth', 'cookie_vault', 'api_key')),
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'degraded', 'paused')),
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 2. Parameterized route templates discovered during crawling
CREATE TABLE IF NOT EXISTS route_templates (
  id              TEXT PRIMARY KEY,
  site_id         TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  pattern         TEXT NOT NULL, -- e.g. '/items/{id}/checkout'
  sample_url      TEXT NOT NULL,
  requires_auth   INTEGER NOT NULL DEFAULT 0 CHECK (requires_auth IN (0, 1)),
  last_crawled_at TEXT,
  UNIQUE (site_id, pattern)
);

-- 3. Versioned ActionManifests (immutable once published)
CREATE TABLE IF NOT EXISTS action_manifests (
  id              TEXT PRIMARY KEY,
  site_id         TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  action_name     TEXT NOT NULL, -- e.g. 'create_booking'
  version         INTEGER NOT NULL,
  side_effect     TEXT NOT NULL CHECK (side_effect IN ('read', 'write_reversible', 'write_irreversible')),
  requires_auth   INTEGER NOT NULL DEFAULT 0 CHECK (requires_auth IN (0, 1)),
  status          TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'verified', 'published', 'deprecated')),
  input_schema    TEXT NOT NULL, -- JSON string (JSON Schema for agent arguments)
  execution_plan  TEXT NOT NULL, -- JSON string (HTTP template OR Playwright locator steps)
  verify_rules    TEXT NOT NULL, -- JSON string (Post-condition assertions)
  drift_score     REAL NOT NULL DEFAULT 0.0, -- 0.0 (rock solid) to 100.0 (broken)
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (site_id, action_name, version)
);

CREATE INDEX IF NOT EXISTS idx_manifests_lookup
  ON action_manifests(site_id, action_name, status);

-- 4. Idempotency keys (prevents duplicate writes)
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key             TEXT PRIMARY KEY,
  manifest_id     TEXT NOT NULL REFERENCES action_manifests(id),
  request_hash    TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'failed')),
  response_json   TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at      TEXT NOT NULL
);

-- 5. Append-only execution & verification receipts
CREATE TABLE IF NOT EXISTS execution_receipts (
  id              TEXT PRIMARY KEY,
  manifest_id     TEXT NOT NULL REFERENCES action_manifests(id),
  manifest_ver    INTEGER NOT NULL,
  idempotency_key TEXT,
  actor_id        TEXT NOT NULL, -- agent or user ID
  input_hash      TEXT NOT NULL,
  execution_mode  TEXT NOT NULL CHECK (execution_mode IN ('api', 'browser')),
  verified        INTEGER NOT NULL CHECK (verified IN (0, 1)),
  verify_details  TEXT NOT NULL, -- JSON string
  duration_ms     INTEGER NOT NULL,
  error_message   TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_receipts_manifest
  ON execution_receipts(manifest_id, created_at DESC);

-- 6. Canary drift checks
CREATE TABLE IF NOT EXISTS drift_checks (
  id              TEXT PRIMARY KEY,
  manifest_id     TEXT NOT NULL REFERENCES action_manifests(id) ON DELETE CASCADE,
  passed          INTEGER NOT NULL CHECK (passed IN (0, 1)),
  failure_reason  TEXT,
  snapshot_diff   TEXT, -- JSON string
  checked_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

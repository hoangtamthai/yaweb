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
  id                  TEXT PRIMARY KEY,
  site_id             TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  pattern             TEXT NOT NULL, -- e.g. '/items/{id}/checkout'
  sample_url          TEXT NOT NULL,
  http_method         TEXT NOT NULL DEFAULT 'GET',
  requires_auth       INTEGER NOT NULL DEFAULT 0 CHECK (requires_auth IN (0, 1)),
  fetch_level         TEXT NOT NULL DEFAULT 'http_public' CHECK (fetch_level IN ('http_public', 'http_cookie', 'http_auth', 'browser_public', 'browser_auth')),
  needs_browser       INTEGER NOT NULL DEFAULT 0 CHECK (needs_browser IN (0, 1)),
  needs_cookie        INTEGER NOT NULL DEFAULT 0 CHECK (needs_cookie IN (0, 1)),
  needs_authorization INTEGER NOT NULL DEFAULT 0 CHECK (needs_authorization IN (0, 1)),
  auth_header_name    TEXT,
  auth_scheme         TEXT,
  cookie_names        TEXT NOT NULL DEFAULT '[]', -- JSON array of required/observed cookie names
  curl_viable         INTEGER NOT NULL DEFAULT 1 CHECK (curl_viable IN (0, 1)),
  http_probe_status   INTEGER,
  browser_reason      TEXT,
  last_probed_at      TEXT,
  last_crawled_at     TEXT,
  UNIQUE (site_id, pattern)
);

-- 3. Versioned ActionManifests (immutable once published)
CREATE TABLE IF NOT EXISTS action_manifests (
  id                  TEXT PRIMARY KEY,
  site_id             TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  route_template_id   TEXT REFERENCES route_templates(id) ON DELETE SET NULL,
  action_name         TEXT NOT NULL, -- e.g. 'create_booking'
  version             INTEGER NOT NULL,
  side_effect         TEXT NOT NULL CHECK (side_effect IN ('read', 'write_reversible', 'write_irreversible')),
  requires_auth       INTEGER NOT NULL DEFAULT 0 CHECK (requires_auth IN (0, 1)),
  fetch_level         TEXT NOT NULL DEFAULT 'http_public' CHECK (fetch_level IN ('http_public', 'http_cookie', 'http_auth', 'browser_public', 'browser_auth')),
  needs_browser       INTEGER NOT NULL DEFAULT 0 CHECK (needs_browser IN (0, 1)),
  needs_cookie        INTEGER NOT NULL DEFAULT 0 CHECK (needs_cookie IN (0, 1)),
  needs_authorization INTEGER NOT NULL DEFAULT 0 CHECK (needs_authorization IN (0, 1)),
  auth_header_name    TEXT,
  auth_scheme         TEXT,
  cookie_names        TEXT NOT NULL DEFAULT '[]', -- JSON array of required cookie names
  curl_viable         INTEGER NOT NULL DEFAULT 1 CHECK (curl_viable IN (0, 1)),
  preferred_executor  TEXT NOT NULL DEFAULT 'http' CHECK (preferred_executor IN ('http', 'browser')),
  browser_reason      TEXT,
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'verified', 'published', 'deprecated')),
  input_schema        TEXT NOT NULL, -- JSON string (JSON Schema for agent arguments)
  execution_plan      TEXT NOT NULL, -- JSON string (HTTP template OR Playwright locator steps)
  verify_rules        TEXT NOT NULL, -- JSON string (Post-condition assertions)
  drift_score         REAL NOT NULL DEFAULT 0.0, -- 0.0 (rock solid) to 100.0 (broken)
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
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

-- 7. Encrypted per-site credentials (cookies / authorization tokens / API keys)
CREATE TABLE IF NOT EXISTS site_credentials (
  id               TEXT PRIMARY KEY,
  site_id          TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  credential_type  TEXT NOT NULL CHECK (credential_type IN ('cookie', 'authorization', 'api_key')),
  header_name      TEXT NOT NULL DEFAULT 'Cookie',
  auth_scheme      TEXT,
  encrypted_value  TEXT NOT NULL, -- AES-256-GCM ciphertext (iv.tag.ct)
  cookie_names     TEXT NOT NULL DEFAULT '[]',
  source           TEXT NOT NULL DEFAULT 'manual', -- 'manual' | 'browser_capture' | 'mcp_auth' | 'http_login'
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'revoked')),
  expires_at       TEXT,
  last_verified_at TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (site_id, credential_type)
);

CREATE INDEX IF NOT EXISTS idx_site_credentials_site
  ON site_credentials(site_id, status);

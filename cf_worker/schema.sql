-- One User per uninterrupted period of access. The opaque key names the VoiceSession and Sandbox.
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  identity_hash TEXT NOT NULL UNIQUE,
  registered_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  home_phone TEXT UNIQUE,
  home_used_at INTEGER,
  reaped_at INTEGER,
  registered_call_sid TEXT,
  forgotten_at INTEGER
);

-- Cutover archives all former identities, including the former operator.
CREATE TABLE IF NOT EXISTS archived_users AS SELECT * FROM users WHERE 0;
CREATE UNIQUE INDEX IF NOT EXISTS archived_users_id ON archived_users(id);
CREATE TABLE IF NOT EXISTS pending_sandbox_creates (
  name TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  next_check INTEGER NOT NULL DEFAULT 0,
  checks INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS access_root (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id)
);
CREATE TRIGGER IF NOT EXISTS immutable_root_update BEFORE UPDATE ON access_root
BEGIN SELECT RAISE(ABORT, 'immutable root'); END;
CREATE TRIGGER IF NOT EXISTS immutable_root_delete BEFORE DELETE ON access_root
BEGIN SELECT RAISE(ABORT, 'immutable root'); END;
CREATE TRIGGER IF NOT EXISTS immutable_root_insert BEFORE INSERT ON access_root
WHEN EXISTS (SELECT 1 FROM access_root)
  OR NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND home_phone IS NOT NULL AND reaped_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'invalid root'); END;
CREATE TRIGGER IF NOT EXISTS immutable_root_user BEFORE UPDATE OF id, home_phone, reaped_at, identity_hash ON users
WHEN OLD.id = (SELECT user_id FROM access_root)
BEGIN SELECT RAISE(ABORT, 'immutable root identity'); END;
CREATE TRIGGER IF NOT EXISTS no_root_replacement BEFORE INSERT ON users
WHEN EXISTS (SELECT 1 FROM users u JOIN access_root r ON u.id=r.user_id
  WHERE u.id=NEW.id OR u.home_phone=NEW.home_phone OR u.identity_hash=NEW.identity_hash)
BEGIN SELECT RAISE(ABORT, 'immutable root identity'); END;

-- Edges reference one lifetime of a number. Re-admission creates a new User.
CREATE TABLE IF NOT EXISTS vouches (
  sponsor_id INTEGER NOT NULL REFERENCES users(id),
  recipient_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (sponsor_id, recipient_id),
  CHECK (sponsor_id <> recipient_id)
);

-- UNION visits each User once, including in a cycle. No root means no access.
CREATE VIEW IF NOT EXISTS active_users AS
WITH RECURSIVE reachable(id) AS (
  SELECT u.id FROM access_root r JOIN users u ON u.id = r.user_id
    WHERE u.reaped_at IS NULL AND u.home_phone IS NOT NULL
  UNION
  SELECT u.id FROM reachable r JOIN vouches v ON v.sponsor_id = r.id
    JOIN users u ON u.id = v.recipient_id
    WHERE u.reaped_at IS NULL AND u.home_phone IS NOT NULL
)
SELECT u.* FROM users u JOIN reachable r ON r.id = u.id;

CREATE TRIGGER IF NOT EXISTS valid_vouch BEFORE INSERT ON vouches
WHEN NOT EXISTS (SELECT 1 FROM active_users WHERE id = NEW.sponsor_id)
  OR NEW.recipient_id = (SELECT user_id FROM access_root)
  OR NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.recipient_id AND home_phone IS NOT NULL AND reaped_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'invalid vouch'); END;
CREATE TRIGGER IF NOT EXISTS immutable_vouch BEFORE UPDATE ON vouches
BEGIN SELECT RAISE(ABORT, 'retract a vouch before replacing it'); END;

-- Agent Hosting projection, separate from Registration. provider_id is NULL while one caller
-- owns provisioning; the provider label derives from users.identity_hash.
CREATE TABLE IF NOT EXISTS sandbox_assignments (
  work_until INTEGER NOT NULL DEFAULT 0,
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  provider TEXT NOT NULL DEFAULT 'daytona' CHECK (provider = 'daytona'),
  provider_id TEXT UNIQUE,
  state TEXT NOT NULL DEFAULT 'provisioning',
  error TEXT,
  provisioning_started_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_checked_at INTEGER
);

-- Sandboxes taken out of service by reaping (index.ts, reapSandboxes). The pass records a row
-- and clears the Sandbox Assignment in one transaction; only the pass ever deletes the Sandbox at
-- the provider, retrying failures with backoff (attempts, next_attempt_at). The row stays after
-- deleted_at as a tombstone, so a stale label listing is never adopted, and as the notice the
-- User's next Opening consumes (noticed_at).
CREATE TABLE IF NOT EXISTS sandbox_deletions (
  superseded INTEGER NOT NULL DEFAULT 0,
  provider_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  reaped_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  deleted_at INTEGER,
  noticed_at INTEGER
);

CREATE TABLE IF NOT EXISTS pending_live_hangups (
  session_id TEXT PRIMARY KEY, retry_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS audit_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           INTEGER NOT NULL,
  event        TEXT NOT NULL,
  phone_number TEXT,
  call_sid     TEXT,
  detail       TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
CREATE INDEX IF NOT EXISTS idx_audit_phone ON audit_log(phone_number);

CREATE TABLE IF NOT EXISTS voice_calls (
  call_sid TEXT PRIMARY KEY,
  phone_number TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_seconds INTEGER,
  -- W3C trace context minted when the call begins; see migrations/2026-11-10-voice-call-trace.sql.
  trace_id TEXT,
  span_id TEXT,
  user_id INTEGER REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_voice_calls_user ON voice_calls(user_id, started_at);
CREATE INDEX IF NOT EXISTS idx_voice_calls_live
  ON voice_calls(ended_at, last_activity_at);

CREATE VIEW IF NOT EXISTS diagnostic_calls AS SELECT * FROM voice_calls c
 WHERE NOT EXISTS (SELECT 1 FROM archived_users a WHERE a.id=c.user_id OR a.registered_call_sid=c.call_sid);

CREATE TABLE IF NOT EXISTS call_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_sid TEXT NOT NULL,
  ts INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('voice', 'access', 'hosting', 'menu', 'agent')),
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound', 'internal')),
  event TEXT NOT NULL,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS idx_call_activity_call
  ON call_activity(call_sid, id);
-- Lets the OTLP export complete spans whose end was observed under a later call.
CREATE INDEX IF NOT EXISTS idx_call_activity_span
  ON call_activity(json_extract(detail, '$.span_id'))
  WHERE json_extract(detail, '$.span_id') IS NOT NULL;

-- Kept in provider_timing.sql as an idempotent addition for deployed databases.
-- This queue enriches diagnostics only, never operational call state.
CREATE TABLE IF NOT EXISTS provider_call_jobs (
  account_sid TEXT NOT NULL,
  provider_call_sid TEXT NOT NULL,
  root_call_sid TEXT NOT NULL,
  parent_call_sid TEXT,
  leg TEXT NOT NULL CHECK (leg IN ('pstn', 'sip')),
  next_metadata_at INTEGER,
  metadata_generation INTEGER NOT NULL DEFAULT 0,
  events_after INTEGER,
  events_done INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_sid, provider_call_sid)
);
CREATE INDEX IF NOT EXISTS idx_provider_call_jobs_due
  ON provider_call_jobs(lease_until, next_metadata_at, events_after);
CREATE UNIQUE INDEX IF NOT EXISTS idx_call_activity_twilio_event_key
  ON call_activity(json_extract(detail, '$.provider_event_key'))
  WHERE event LIKE 'provider.twilio.%';

-- One-shot instruction consumed when Twilio resumes after the GPT-Live SIP leg.
CREATE TABLE IF NOT EXISTS call_handoffs (
  call_sid TEXT PRIMARY KEY,
  phone_number TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('hangup', 'recovery')),
  created_at INTEGER NOT NULL
);

-- Spoken Pairing Code: public rendezvous, hashed secret, bounded online guesses.
CREATE TABLE IF NOT EXISTS pairing_codes (
  code_hash TEXT PRIMARY KEY,
  nameplate TEXT NOT NULL UNIQUE,
  identity_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

-- Global fixed-minute budget, shared across Worker isolates and source addresses.
CREATE TABLE IF NOT EXISTS pairing_claim_budget (
  minute INTEGER PRIMARY KEY,
  attempts INTEGER NOT NULL
);

-- Spend accounting (issue #57, spend.ts): an estimate per architectural component, priced by the
-- Worker from what it sees. call_sid is null for Agent work while no call is attached.
CREATE TABLE IF NOT EXISTS spend (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  component TEXT NOT NULL CHECK (component IN ('voice_frontend', 'orchestrator', 'sandbox_agents', 'baseline')),
  usd REAL NOT NULL,
  sandbox_id TEXT,
  call_sid TEXT,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS idx_spend_ts ON spend(ts);
CREATE INDEX IF NOT EXISTS idx_spend_call ON spend(call_sid) WHERE call_sid IS NOT NULL;

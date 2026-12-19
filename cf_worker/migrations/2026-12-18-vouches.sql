-- One-shot cutover. Run only as a single transaction while calls and old
-- writers are stopped. Supply the independently verified number in
-- cutover_root(phone) and confirmed deletion receipts in
-- cutover_retired(user_id, identity_hash, provider_id). Fail on inventory drift.
CREATE TABLE cutover_check (ok INTEGER NOT NULL CHECK (ok = 1));
INSERT INTO cutover_check SELECT
  (SELECT count(*) FROM cutover_root) = 1
  AND (SELECT phone GLOB '+[1-9]*' AND length(phone) BETWEEN 9 AND 16
       AND substr(phone,2) NOT GLOB '*[^0-9]*' FROM cutover_root)
  AND (SELECT count(*) FROM sandbox_assignments WHERE provider_id IS NOT NULL) = (SELECT count(*) FROM cutover_retired)
  AND NOT EXISTS (SELECT 1 FROM sandbox_assignments WHERE provider_id IS NULL AND state NOT IN ('missing','reaped'))
  AND NOT EXISTS (SELECT 1 FROM sandbox_assignments s
    WHERE s.provider_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cutover_retired r JOIN users u ON u.id=r.user_id
      WHERE s.user_id=r.user_id AND u.identity_hash=r.identity_hash
        AND s.provider_id=r.provider_id AND length(r.provider_id)>0))
  AND NOT EXISTS (SELECT 1 FROM sandbox_deletions WHERE deleted_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM voice_calls WHERE ended_at IS NULL AND started_at > unixepoch()-86400);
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

-- Keep former bindings separately for offline operator recovery. No cron
-- may forget these objects. No call can restore a former binding by number.
CREATE TABLE archived_users AS SELECT * FROM users;
CREATE UNIQUE INDEX archived_users_id ON archived_users(id);
ALTER TABLE sandbox_deletions ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0;
CREATE TABLE pending_live_hangups (
  session_id TEXT PRIMARY KEY, retry_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE pending_sandbox_creates (
  name TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  next_check INTEGER NOT NULL DEFAULT 0,
  checks INTEGER NOT NULL DEFAULT 0
);
DELETE FROM pairing_codes;
INSERT INTO sandbox_deletions(provider_id,user_id,reaped_at,next_attempt_at,deleted_at,noticed_at)
  SELECT provider_id,user_id,unixepoch(),unixepoch(),unixepoch(),unixepoch() FROM cutover_retired;
DELETE FROM sandbox_assignments;
ALTER TABLE sandbox_assignments ADD COLUMN work_until INTEGER NOT NULL DEFAULT 0;
DROP TABLE cutover_retired;
UPDATE users SET home_phone=NULL, home_used_at=NULL, reaped_at=unixepoch()
  WHERE reaped_at IS NULL;
DROP TABLE invitations;
DROP TABLE retired_handles;
DROP TABLE voice_references;
DROP TABLE claim_attempt;
DROP TABLE challenge_rounds;
DROP TABLE roaming_attempts;
DROP INDEX IF EXISTS idx_users_invite;
DROP INDEX IF EXISTS idx_users_registered_from;
ALTER TABLE users DROP COLUMN invite_code;
UPDATE users SET handle = NULL;
ALTER TABLE users DROP COLUMN challenges_completed;
ALTER TABLE users DROP COLUMN registered_from;
DROP TABLE invite_codes;
-- No old object, browser credential, label or workspace follows even the root.
INSERT INTO users(identity_hash,registered_at,home_phone)
  SELECT lower(hex(randomblob(32))),unixepoch(),phone FROM cutover_root;
INSERT INTO access_root(singleton,user_id)
  SELECT 1,id FROM users WHERE home_phone=(SELECT phone FROM cutover_root);
DROP TABLE cutover_root;
DROP TABLE cutover_check;
-- Rebuild once: DROP COLUMN on successive trailing, commented columns
-- fails on some versions of SQLite. Keep call history and trace context.
CREATE TABLE calls_new (
  call_sid TEXT PRIMARY KEY,
  phone_number TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_seconds INTEGER,
  trace_id TEXT,
  span_id TEXT,
  user_id INTEGER REFERENCES users(id)
);
INSERT INTO calls_new SELECT call_sid, phone_number, status, started_at, last_activity_at,
  ended_at, duration_seconds, trace_id, span_id, user_id FROM voice_calls;
DROP TABLE voice_calls;
ALTER TABLE calls_new RENAME TO voice_calls;
CREATE INDEX idx_voice_calls_user ON voice_calls(user_id, started_at);
CREATE INDEX idx_voice_calls_live ON voice_calls(ended_at, last_activity_at);
CREATE VIEW diagnostic_calls AS SELECT * FROM voice_calls c
 WHERE NOT EXISTS (SELECT 1 FROM archived_users a WHERE a.id=c.user_id OR a.registered_call_sid=c.call_sid);
DROP TABLE call_handoffs;
-- One-shot instruction consumed when Twilio resumes after the GPT-Live SIP leg.
CREATE TABLE IF NOT EXISTS call_handoffs (
  call_sid TEXT PRIMARY KEY,
  phone_number TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('hangup', 'recovery')),
  created_at INTEGER NOT NULL
);

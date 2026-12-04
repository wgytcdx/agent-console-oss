ALTER TABLE tasks ADD COLUMN status_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN repository TEXT;
ALTER TABLE tasks ADD COLUMN worktree_path TEXT;

CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  idempotency_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('reserved','launched','reconciling','settled')),
  provider TEXT,
  model TEXT,
  account TEXT,
  token_limit INTEGER,
  cost_limit_usd REAL,
  gateway_key_id TEXT,
  session_id TEXT,
  request_count INTEGER NOT NULL DEFAULT 0,
  outcome TEXT CHECK(outcome IN ('complete','failed','cancelled','unknown')),
  tokens INTEGER,
  actual_cost_usd REAL,
  attribution_mode TEXT CHECK(attribution_mode IN ('exact','approx','unknown')),
  revoked_at TEXT,
  launched_at TEXT,
  reserved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS task_runs_idempotency ON task_runs(task_id,idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS task_runs_active ON task_runs(task_id) WHERE state <> 'settled';
PRAGMA user_version = 1;

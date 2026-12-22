-- Phase 4 initial schema (docs/PHASE4_DB_SCHEMA.md §2, §3).
-- All tables are created up front (including T4-T6 tables) so later
-- tasks do not need schema churn for already-designed entities.
--
-- Additions beyond the design tables, needed by T1-T3 and recorded in
-- docs/PHASE4_T1_T3_NOTES.md:
--   users.username_lower / display_name, sessions.csrf_token_hash,
--   invites.created_at, draft_files (the design's initial proposal),
--   login_attempts (login rate limiting).
-- Datetimes are UTC ISO 8601 strings. IDs are UUIDs.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  display_name TEXT,
  email TEXT,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'posting_suspended', 'deleted')),
  posting_suspended_at TEXT,
  posting_suspended_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE TABLE invites (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT,
  used_by TEXT REFERENCES users(id),
  used_at TEXT,
  revoked_at TEXT
);

-- id is the SHA-256 hash of the cookie token, never the token itself.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  csrf_token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE blobs (
  hash TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_referenced_at TEXT
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  format_id TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('public', 'unlisted', 'private')),
  moderation_state TEXT NOT NULL DEFAULT 'normal'
    CHECK (moderation_state IN ('normal', 'hidden_by_admin', 'deleted_by_admin')),
  work_kind TEXT NOT NULL
    CHECK (work_kind IN ('original', 'arrangement', 'ear_copy')),
  source_download_enabled INTEGER NOT NULL DEFAULT 1
    CHECK (source_download_enabled IN (0, 1)),
  -- Whether artifact download is a separate setting is undecided
  -- (PHASE4_DECISIONS A7); the column is reserved as designed.
  artifact_download_enabled INTEGER
    CHECK (artifact_download_enabled IS NULL OR artifact_download_enabled IN (0, 1)),
  unlisted_token_hash TEXT,
  latest_version_id TEXT REFERENCES project_versions(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT,
  deleted_at TEXT,
  purge_after TEXT
);
CREATE INDEX idx_projects_public
  ON projects(visibility, moderation_state, published_at DESC);
CREATE INDEX idx_projects_owner ON projects(owner_id, updated_at DESC);

CREATE TABLE project_drafts (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  source_blob_ref TEXT REFERENCES blobs(hash),
  source_encoding TEXT NOT NULL DEFAULT 'utf-8',
  license_id TEXT NOT NULL DEFAULT 'all-rights-reserved',
  updated_at TEXT NOT NULL,
  last_compile_job_id TEXT REFERENCES compile_jobs(id)
);

CREATE TABLE project_versions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  version_number INTEGER NOT NULL,
  source_blob_ref TEXT NOT NULL REFERENCES blobs(hash),
  source_hash TEXT NOT NULL,
  source_encoding TEXT NOT NULL,
  dependency_manifest TEXT NOT NULL DEFAULT '[]',
  dependency_manifest_hash TEXT,
  license_id TEXT NOT NULL,
  backend_id TEXT,
  backend_version TEXT,
  compile_status TEXT NOT NULL DEFAULT 'succeeded',
  changelog TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, version_number)
);
CREATE INDEX idx_versions_project
  ON project_versions(project_id, version_number DESC);

CREATE TABLE project_files (
  id TEXT PRIMARY KEY,
  project_version_id TEXT NOT NULL REFERENCES project_versions(id),
  relative_path TEXT NOT NULL,
  blob_ref TEXT NOT NULL REFERENCES blobs(hash),
  size_bytes INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  detected_type TEXT,
  UNIQUE (project_version_id, relative_path)
);
CREATE INDEX idx_project_files_blob ON project_files(blob_ref);

-- Draft attachments, same shape as project_files (design's initial
-- proposal: drafts are overwritten, so they get their own table).
CREATE TABLE draft_files (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  relative_path TEXT NOT NULL,
  blob_ref TEXT NOT NULL REFERENCES blobs(hash),
  size_bytes INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  detected_type TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, relative_path)
);
CREATE INDEX idx_draft_files_blob ON draft_files(blob_ref);
CREATE INDEX idx_drafts_blob ON project_drafts(source_blob_ref);
CREATE INDEX idx_versions_blob ON project_versions(source_blob_ref);

CREATE TABLE compile_jobs (
  id TEXT PRIMARY KEY,
  project_version_id TEXT REFERENCES project_versions(id),
  draft_project_id TEXT REFERENCES projects(id),
  requested_by TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  backend_id TEXT,
  backend_version TEXT,
  source_hash TEXT,
  dependency_manifest_hash TEXT,
  options_hash TEXT,
  diagnostics TEXT,
  error_code TEXT,
  queued_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  CHECK ((project_version_id IS NULL) <> (draft_project_id IS NULL))
);
CREATE INDEX idx_compile_jobs_queue ON compile_jobs(status, queued_at);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  compile_job_id TEXT NOT NULL REFERENCES compile_jobs(id),
  kind TEXT NOT NULL CHECK (kind IN ('mub', 'vgm', 'wav', 'trace', 'other')),
  media_type TEXT,
  filename TEXT,
  blob_ref TEXT NOT NULL REFERENCES blobs(hash),
  size_bytes INTEGER NOT NULL,
  metadata TEXT
);
CREATE INDEX idx_artifacts_job ON artifacts(compile_job_id);
CREATE INDEX idx_artifacts_blob ON artifacts(blob_ref);

CREATE TABLE trace_documents (
  id TEXT PRIMARY KEY,
  compile_job_id TEXT NOT NULL REFERENCES compile_jobs(id),
  source_hash TEXT NOT NULL,
  sample_rate INTEGER,
  duration_samples INTEGER,
  events_blob_ref TEXT NOT NULL REFERENCES blobs(hash),
  precision TEXT NOT NULL
    CHECK (precision IN ('source-accurate', 'approximate', 'none'))
);
CREATE INDEX idx_trace_job ON trace_documents(compile_job_id);
CREATE INDEX idx_trace_blob ON trace_documents(events_blob_ref);

CREATE TABLE artifact_cache (
  cache_key TEXT PRIMARY KEY,
  source_hash TEXT NOT NULL,
  dependency_manifest_hash TEXT,
  backend_id TEXT NOT NULL,
  backend_version TEXT NOT NULL,
  options_hash TEXT NOT NULL,
  output_kind TEXT NOT NULL,
  output_format TEXT NOT NULL,
  blob_ref TEXT NOT NULL REFERENCES blobs(hash),
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  last_accessed_at TEXT
);
CREATE INDEX idx_artifact_cache_blob ON artifact_cache(blob_ref);

CREATE TABLE tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE project_tags (
  project_id TEXT NOT NULL REFERENCES projects(id),
  tag_id TEXT NOT NULL REFERENCES tags(id),
  PRIMARY KEY (project_id, tag_id)
);

CREATE TABLE rights_claims (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  claimant_contact TEXT NOT NULL,
  claim_detail TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'under_review', 'action_taken', 'rejected', 'restored')),
  provisional_hidden_at TEXT,
  decided_by TEXT REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_rights_claims_project ON rights_claims(project_id, status);

-- Append-only in the application layer (no UPDATE/DELETE paths).
CREATE TABLE admin_actions (
  id TEXT PRIMARY KEY,
  admin_user_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  related_claim_id TEXT REFERENCES rights_claims(id),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_admin_actions_target
  ON admin_actions(target_type, target_id, created_at);

-- Login failure accounting for rate limiting. Stores no passwords;
-- username_lower is what was attempted, ip is the peer address.
CREATE TABLE login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username_lower TEXT NOT NULL,
  ip TEXT NOT NULL,
  succeeded INTEGER NOT NULL CHECK (succeeded IN (0, 1)),
  attempted_at TEXT NOT NULL
);
CREATE INDEX idx_login_attempts_user
  ON login_attempts(username_lower, attempted_at);
CREATE INDEX idx_login_attempts_ip ON login_attempts(ip, attempted_at);

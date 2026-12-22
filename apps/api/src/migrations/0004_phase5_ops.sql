-- mml:foreign-keys-off
-- Phase 5 core (S1 role separation / S3 rate limits / S5 health):
--
-- 1. compile_jobs.purpose gains 'wav': in the app role a WAV
--    on-demand render is enqueued as a job for a worker instead of
--    rendering in the HTTP process. The job points at the published
--    version via project_version_id (draft_project_id stays NULL, so
--    the existing exactly-one-of CHECK still holds) and carries the
--    artifact_cache composite key it must fill (wav_cache_key).
--    A partial unique index prevents duplicate queued/running WAV
--    jobs for the same cache key across processes.
--    requested_by becomes nullable because a WAV render can be
--    requested by an anonymous viewer of a public work; draft and
--    publish jobs always set it in the application layer.
--    requested_ip records the client IP (socket address, or
--    X-Forwarded-For only when MML_TRUST_PROXY=1) for rate-limit
--    accounting/audit. Widening the purpose CHECK and dropping the
--    NOT NULL requires the SQLite table-rebuild procedure, hence the
--    foreign-keys-off directive (same as 0003); the migration runner
--    verifies PRAGMA foreign_key_check before committing.
--
-- 2. worker_heartbeats: one row per live worker/all process,
--    refreshed on each queue poll. /readyz in the app role uses it
--    (plus recent job activity) to detect a missing worker, and a
--    starting worker uses it to avoid stealing 'running' jobs from
--    a live peer during crash recovery.
--
-- 3. rate_limit_buckets: persisted token buckets for compile rate
--    limiting (per user / per IP), so limits hold across app
--    processes sharing one database. Keys are 'user:<id>' / 'ip:<ip>'.

CREATE TABLE compile_jobs_new (
  id TEXT PRIMARY KEY,
  project_version_id TEXT REFERENCES project_versions(id),
  draft_project_id TEXT REFERENCES projects(id),
  requested_by TEXT REFERENCES users(id),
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
  purpose TEXT NOT NULL DEFAULT 'draft'
    CHECK (purpose IN ('draft', 'publish', 'wav')),
  format_id TEXT,
  source_blob_ref TEXT REFERENCES blobs(hash),
  source_encoding TEXT,
  dependency_manifest TEXT,
  options_json TEXT,
  publish_visibility TEXT
    CHECK (publish_visibility IS NULL
      OR publish_visibility IN ('public', 'unlisted', 'private')),
  publish_unlisted_token_hash TEXT,
  license_id TEXT,
  changelog TEXT,
  wav_cache_key TEXT,
  requested_ip TEXT,
  CHECK ((project_version_id IS NULL) <> (draft_project_id IS NULL))
);
INSERT INTO compile_jobs_new
  (id, project_version_id, draft_project_id, requested_by, status,
   backend_id, backend_version, source_hash, dependency_manifest_hash,
   options_hash, diagnostics, error_code, queued_at, started_at,
   finished_at, purpose, format_id, source_blob_ref, source_encoding,
   dependency_manifest, options_json, publish_visibility,
   publish_unlisted_token_hash, license_id, changelog,
   wav_cache_key, requested_ip)
  SELECT id, project_version_id, draft_project_id, requested_by, status,
         backend_id, backend_version, source_hash, dependency_manifest_hash,
         options_hash, diagnostics, error_code, queued_at, started_at,
         finished_at, purpose, format_id, source_blob_ref, source_encoding,
         dependency_manifest, options_json, publish_visibility,
         publish_unlisted_token_hash, license_id, changelog,
         NULL, NULL
  FROM compile_jobs;
DROP TABLE compile_jobs;
ALTER TABLE compile_jobs_new RENAME TO compile_jobs;
CREATE INDEX idx_compile_jobs_queue ON compile_jobs(status, queued_at);
CREATE INDEX idx_compile_jobs_project
  ON compile_jobs(draft_project_id, status, queued_at);
CREATE INDEX idx_compile_jobs_requester
  ON compile_jobs(requested_by, queued_at);
-- At most one active WAV render per artifact-cache key.
CREATE UNIQUE INDEX idx_compile_jobs_wav_active
  ON compile_jobs(wav_cache_key)
  WHERE purpose = 'wav' AND status IN ('queued', 'running')
    AND wav_cache_key IS NOT NULL;

CREATE TABLE worker_heartbeats (
  worker_id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('all', 'worker')),
  started_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  active_jobs INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_worker_heartbeats_seen ON worker_heartbeats(last_seen_at);

CREATE TABLE rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY,
  tokens REAL NOT NULL,
  updated_at TEXT NOT NULL
);

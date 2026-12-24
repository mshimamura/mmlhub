-- mml:foreign-keys-off
-- Browser preview compile jobs (editor "コンパイル" button):
--
-- The Phase 3 editor preview used to execute the adapter in the HTTP
-- process (POST /api/compile), which the Phase 5 app role forbids, so
-- preview compile always failed in the Docker app/worker deployment.
-- Preview now goes through the same DB queue as draft/publish/WAV
-- jobs with purpose='preview'. A preview job is not tied to a project
-- or a published version: it carries only the immutable input
-- snapshot (source blob + dependency manifest + options), so both
-- draft_project_id and project_version_id stay NULL. requested_by is
-- NULL for anonymous previews (same policy as anonymous WAV renders;
-- the per-IP rate limit still applies, logged-in previews also
-- consume the per-user bucket). Widening the purpose CHECK and the
-- exactly-one-of CHECK requires the SQLite table-rebuild procedure,
-- hence the foreign-keys-off directive (same as 0003/0004); the
-- migration runner verifies PRAGMA foreign_key_check before
-- committing.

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
    CHECK (purpose IN ('draft', 'publish', 'wav', 'preview')),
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
  CHECK (
    (purpose = 'preview'
      AND project_version_id IS NULL AND draft_project_id IS NULL)
    OR (purpose <> 'preview'
      AND (project_version_id IS NULL) <> (draft_project_id IS NULL))
  )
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
         wav_cache_key, requested_ip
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

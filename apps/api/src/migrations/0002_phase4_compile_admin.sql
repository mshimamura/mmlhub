-- Phase 4 T4/T6 additions (docs/PHASE4_T4_T6_NOTES.md).
--
-- compile_jobs gains an immutable input snapshot so a queued job
-- compiles exactly what was requested even if the draft changes while
-- it waits, and so a publish job can create the version (A10) with
-- the visibility / license / changelog chosen at request time.
-- project_versions records which compile job produced it (artifacts
-- and trace_documents hang off that job) and the normalized compile
-- options, which are part of the WAV cache key (A5).

ALTER TABLE compile_jobs ADD COLUMN purpose TEXT NOT NULL DEFAULT 'draft'
  CHECK (purpose IN ('draft', 'publish'));
ALTER TABLE compile_jobs ADD COLUMN format_id TEXT;
ALTER TABLE compile_jobs ADD COLUMN source_blob_ref TEXT REFERENCES blobs(hash);
ALTER TABLE compile_jobs ADD COLUMN source_encoding TEXT;
-- JSON: [{path, contentHash, sizeBytes, detectedType}] snapshot.
ALTER TABLE compile_jobs ADD COLUMN dependency_manifest TEXT;
-- JSON: normalized compile options (e.g. {"vgmLoopCount":2}).
ALTER TABLE compile_jobs ADD COLUMN options_json TEXT;
ALTER TABLE compile_jobs ADD COLUMN publish_visibility TEXT
  CHECK (publish_visibility IS NULL
    OR publish_visibility IN ('public', 'unlisted', 'private'));
-- Hash only; the plaintext token is shown once in the publish response.
ALTER TABLE compile_jobs ADD COLUMN publish_unlisted_token_hash TEXT;
ALTER TABLE compile_jobs ADD COLUMN license_id TEXT;
ALTER TABLE compile_jobs ADD COLUMN changelog TEXT;

ALTER TABLE project_versions ADD COLUMN compile_job_id
  TEXT REFERENCES compile_jobs(id);
ALTER TABLE project_versions ADD COLUMN options_json TEXT;
ALTER TABLE project_versions ADD COLUMN options_hash TEXT;

CREATE INDEX idx_compile_jobs_project
  ON compile_jobs(draft_project_id, status, queued_at);
CREATE INDEX idx_versions_compile_job ON project_versions(compile_job_id);
CREATE INDEX idx_rights_claims_status ON rights_claims(status, created_at);
CREATE INDEX idx_admin_actions_created ON admin_actions(created_at);

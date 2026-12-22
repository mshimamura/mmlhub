-- mml:foreign-keys-off
-- Phase 4 T7 additions (docs/PHASE4_T7_NOTES.md).
--
-- 1. blobs.unreferenced_since: when a blob was first observed to have
--    no references (set by purge / blob GC marking). Blob GC deletes
--    only blobs unreferenced for at least the configured grace period
--    (PHASE4_DB_SCHEMA §6; the period itself is undecided).
--
-- 2. rights_claims.project_id loses its FOREIGN KEY to projects.
--    Design §6 requires claim records (and admin_actions) to be kept
--    after a work is physically deleted, for audit. With the FK in
--    place the project row could never be removed while a claim
--    exists. The project_id value is retained as a historical
--    identifier (like admin_actions.target_id, which never had an
--    FK); new claims are still validated against an existing project
--    in the application layer. decided_by keeps its FK to users.
--    Recreating the table requires foreign_keys=OFF during the
--    migration (SQLite 12-step procedure); the migration runner
--    honors the directive on the first line and verifies
--    PRAGMA foreign_key_check before committing.

ALTER TABLE blobs ADD COLUMN unreferenced_since TEXT;

CREATE TABLE rights_claims_new (
  id TEXT PRIMARY KEY,
  -- Historical identifier after physical deletion; no FK (see above).
  project_id TEXT NOT NULL,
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
INSERT INTO rights_claims_new
  (id, project_id, claimant_contact, claim_detail, status,
   provisional_hidden_at, decided_by, decided_at, decision_note,
   created_at, updated_at)
  SELECT id, project_id, claimant_contact, claim_detail, status,
         provisional_hidden_at, decided_by, decided_at, decision_note,
         created_at, updated_at
  FROM rights_claims;
DROP TABLE rights_claims;
ALTER TABLE rights_claims_new RENAME TO rights_claims;
CREATE INDEX idx_rights_claims_project ON rights_claims(project_id, status);
CREATE INDEX idx_rights_claims_status ON rights_claims(status, created_at);

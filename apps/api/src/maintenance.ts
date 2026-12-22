/**
 * Deletion / blob GC / backup / restore (Phase 4 T7,
 * PHASE4_DB_SCHEMA §6-§7, PHASE4_SECURITY_AND_RIGHTS §4-§5).
 *
 * Everything here is operator-invoked through scripts/; there is no
 * scheduler (automation is Phase 5). Destructive operations are
 * plan/apply pairs so the CLIs can default to dry-run:
 *
 * - planPurge / applyPurge: physically delete soft-deleted or
 *   admin-deleted projects whose grace period has elapsed. Works
 *   with an unfinished rights claim are held (evidence retention),
 *   as are works with queued/running compile jobs. admin_actions
 *   and rights_claims rows are never deleted here (audit retention;
 *   retention period undecided). Blob files are NOT deleted by
 *   purge: affected blobs are stamped unreferenced_since and blob
 *   GC removes them after its own grace period.
 * - planGc / applyGc: delete blobs nothing references (reverse
 *   lookup over every referencing table) once they have been
 *   unreferenced for the grace period, plus orphan files (no DB
 *   row) older than the grace period at their hash location.
 *   Referenced blobs are never deleted; misplaced or non-hash
 *   files are reported, never deleted.
 * - createBackup: VACUUM INTO snapshot + blob copy + manifest
 *   (hash/size per blob), verified before the backup set is moved
 *   into place. A backup that cannot verify fails and leaves no
 *   (partial) set behind.
 * - verifyBackup: manifest vs files (existence, size, SHA-256),
 *   DB integrity_check / foreign_key_check, manifest vs DB rows.
 * - planRestore / applyRestore: dry-run by default at the CLI;
 *   apply stages and verifies the restored tree, then swaps it in,
 *   keeping the previous DB/blob dir aside (never deleting them).
 *
 * Grace periods are undecided in the design; they are configuration
 * (MML_DELETE_RETENTION_DAYS / MML_BLOB_GC_GRACE_DAYS) with
 * provisional defaults, overridable per invocation. See
 * docs/PHASE4_T7_NOTES.md.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BLOB_REFERENCE_COLUMNS, BlobStore, listBlobDiskFiles } from "./blob.ts";
import type { Phase4Config } from "./config.ts";
import { listMigrations, transaction, type Db } from "./db.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const HASH_RE = /^[0-9a-f]{64}$/;

/** Rights-claim statuses that block physical deletion. Terminal
 *  statuses are `rejected` / `restored` (T6 state machine);
 *  `action_taken` can still move to `restored`, so it counts as
 *  unfinished (provisional interpretation, legal review pending). */
export const OPEN_CLAIM_STATUSES = ["received", "under_review", "action_taken"] as const;

export function parseNow(value: string | undefined): Date {
  if (value === undefined) return new Date();
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`invalid --now value: ${value}`);
  return d;
}

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * DAY_MS);
}

/* ------------------------------------------------------------------ */
/* Purge (physical deletion of projects)                               */
/* ------------------------------------------------------------------ */

export interface PurgeCandidate {
  projectId: string;
  ownerId: string;
  deletedAt: string | null;
  moderationState: string;
  /** When physical deletion becomes allowed, and how it was derived. */
  purgeAfter: string;
  purgeAfterBasis: "purge_after" | "deleted_at+retention" | "admin_delete_action+retention" | "updated_at+retention";
  graceElapsed: boolean;
  /** Reasons this project must not be purged yet (empty = eligible
   *  once grace has elapsed). */
  holds: string[];
  openClaimIds: string[];
  activeJobIds: string[];
  counts: {
    drafts: number;
    draftFiles: number;
    versions: number;
    projectFiles: number;
    compileJobs: number;
    artifacts: number;
    traceDocuments: number;
    artifactCache: number;
    projectTags: number;
  };
  eligible: boolean;
}

interface ProjectPurgeRow {
  id: string;
  owner_id: string;
  moderation_state: string;
  deleted_at: string | null;
  purge_after: string | null;
  updated_at: string;
}

function referenceCount(db: Db, hash: string): number {
  let total = 0;
  for (const [table, column] of BLOB_REFERENCE_COLUMNS) {
    total += countWhere(db, `SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, [hash]);
  }
  return total;
}

function countWhere(db: Db, sql: string, params: unknown[]): number {
  const row = db.prepare(sql).get(...(params as never[])) as unknown as { n: number };
  return row.n;
}

function projectCounts(db: Db, projectId: string): PurgeCandidate["counts"] {
  const versionSub = "SELECT id FROM project_versions WHERE project_id = ?";
  const jobSub =
    "SELECT id FROM compile_jobs WHERE draft_project_id = ? OR project_version_id IN (" +
    versionSub +
    ")";
  return {
    drafts: countWhere(db, "SELECT COUNT(*) AS n FROM project_drafts WHERE project_id = ?", [projectId]),
    draftFiles: countWhere(db, "SELECT COUNT(*) AS n FROM draft_files WHERE project_id = ?", [projectId]),
    versions: countWhere(db, "SELECT COUNT(*) AS n FROM project_versions WHERE project_id = ?", [projectId]),
    projectFiles: countWhere(
      db,
      `SELECT COUNT(*) AS n FROM project_files WHERE project_version_id IN (${versionSub})`,
      [projectId],
    ),
    compileJobs: countWhere(db, `SELECT COUNT(*) AS n FROM compile_jobs WHERE id IN (${jobSub})`, [
      projectId,
      projectId,
    ]),
    artifacts: countWhere(
      db,
      `SELECT COUNT(*) AS n FROM artifacts WHERE compile_job_id IN (${jobSub})`,
      [projectId, projectId],
    ),
    traceDocuments: countWhere(
      db,
      `SELECT COUNT(*) AS n FROM trace_documents WHERE compile_job_id IN (${jobSub})`,
      [projectId, projectId],
    ),
    artifactCache: cacheKeysForProject(db, projectId).length,
    projectTags: countWhere(db, "SELECT COUNT(*) AS n FROM project_tags WHERE project_id = ?", [projectId]),
  };
}

/**
 * artifact_cache rows derived from this project's sources. A cache
 * row is only claimed when no version/job outside this project has
 * the same (source_hash, dependency_manifest_hash) pair, so purging
 * one work cannot drop another work's cached WAV (it would only be
 * regenerated, but the blob must not be orphaned under it either).
 */
export function cacheKeysForProject(db: Db, projectId: string): string[] {
  const pairs = db
    .prepare(
      `SELECT source_hash, dependency_manifest_hash FROM project_versions WHERE project_id = ?
       UNION
       SELECT source_hash, dependency_manifest_hash FROM compile_jobs
        WHERE draft_project_id = ? AND source_hash IS NOT NULL`,
    )
    .all(projectId, projectId) as unknown as Array<{
    source_hash: string;
    dependency_manifest_hash: string | null;
  }>;
  const keys = new Set<string>();
  for (const pair of pairs) {
    const sharedElsewhere = countWhere(
      db,
      `SELECT COUNT(*) AS n FROM (
         SELECT 1 FROM project_versions
          WHERE project_id <> ? AND source_hash = ?
            AND dependency_manifest_hash IS ?
         UNION ALL
         SELECT 1 FROM compile_jobs
          WHERE (draft_project_id IS NULL OR draft_project_id <> ?)
            AND (project_version_id IS NULL OR project_version_id NOT IN
                   (SELECT id FROM project_versions WHERE project_id = ?))
            AND source_hash = ? AND dependency_manifest_hash IS ?
       )`,
      [
        projectId,
        pair.source_hash,
        pair.dependency_manifest_hash,
        projectId,
        projectId,
        pair.source_hash,
        pair.dependency_manifest_hash,
      ],
    );
    if (sharedElsewhere > 0) continue;
    const rows = db
      .prepare(
        `SELECT cache_key FROM artifact_cache
          WHERE source_hash = ? AND dependency_manifest_hash IS ?`,
      )
      .all(pair.source_hash, pair.dependency_manifest_hash) as unknown as Array<{
      cache_key: string;
    }>;
    for (const r of rows) keys.add(r.cache_key);
  }
  return [...keys];
}

export function planPurge(
  db: Db,
  opts: { now: Date; retentionDays: number; projectId?: string },
): PurgeCandidate[] {
  const rows = (
    opts.projectId
      ? db.prepare("SELECT * FROM projects WHERE id = ?").all(opts.projectId)
      : db
          .prepare(
            `SELECT * FROM projects
              WHERE deleted_at IS NOT NULL OR moderation_state = 'deleted_by_admin'
              ORDER BY COALESCE(purge_after, deleted_at, updated_at), id`,
          )
          .all()
  ) as unknown as ProjectPurgeRow[];

  return rows.map((row) => {
    const holds: string[] = [];
    const isDeleted = row.deleted_at !== null || row.moderation_state === "deleted_by_admin";
    if (!isDeleted) holds.push("not deleted (neither soft-deleted nor admin-deleted)");

    let purgeAfter: string;
    let basis: PurgeCandidate["purgeAfterBasis"];
    if (row.purge_after) {
      purgeAfter = row.purge_after;
      basis = "purge_after";
    } else if (row.deleted_at) {
      purgeAfter = addDays(new Date(row.deleted_at), opts.retentionDays).toISOString();
      basis = "deleted_at+retention";
    } else {
      // Admin-deleted without purge_after (should not happen via the
      // API, which sets it): derive from the audit record.
      const action = db
        .prepare(
          `SELECT created_at FROM admin_actions
            WHERE target_type = 'project' AND target_id = ? AND action = 'delete_project'
            ORDER BY created_at DESC LIMIT 1`,
        )
        .get(row.id) as unknown as { created_at: string } | undefined;
      if (action) {
        purgeAfter = addDays(new Date(action.created_at), opts.retentionDays).toISOString();
        basis = "admin_delete_action+retention";
      } else {
        purgeAfter = addDays(new Date(row.updated_at), opts.retentionDays).toISOString();
        basis = "updated_at+retention";
      }
    }

    const openClaims = db
      .prepare(
        `SELECT id, status FROM rights_claims
          WHERE project_id = ? AND status IN (${OPEN_CLAIM_STATUSES.map(() => "?").join(",")})
          ORDER BY created_at`,
      )
      .all(row.id, ...OPEN_CLAIM_STATUSES) as unknown as Array<{ id: string; status: string }>;
    if (openClaims.length > 0) {
      holds.push(
        `unfinished rights claim(s): ${openClaims.map((c) => `${c.id} (${c.status})`).join(", ")}`,
      );
    }
    const activeJobs = db
      .prepare(
        `SELECT id, status FROM compile_jobs
          WHERE draft_project_id = ? AND status IN ('queued', 'running')
          ORDER BY queued_at`,
      )
      .all(row.id) as unknown as Array<{ id: string; status: string }>;
    if (activeJobs.length > 0) {
      holds.push(
        `compile job(s) still active: ${activeJobs.map((j) => `${j.id} (${j.status})`).join(", ")}`,
      );
    }

    const graceElapsed = new Date(purgeAfter).getTime() <= opts.now.getTime();
    return {
      projectId: row.id,
      ownerId: row.owner_id,
      deletedAt: row.deleted_at,
      moderationState: row.moderation_state,
      purgeAfter,
      purgeAfterBasis: basis,
      graceElapsed,
      holds,
      openClaimIds: openClaims.map((c) => c.id),
      activeJobIds: activeJobs.map((j) => j.id),
      counts: projectCounts(db, row.id),
      eligible: isDeleted && graceElapsed && holds.length === 0,
    };
  });
}

export interface PurgeResult {
  projectId: string;
  deleted: PurgeCandidate["counts"] & { projects: number };
  /** Blobs that lost their last reference and were stamped for GC. */
  blobsMarkedUnreferenced: string[];
  retainedClaims: number;
  retainedAdminActions: number;
}

/**
 * Physically delete one eligible project. Eligibility is re-checked
 * inside the transaction (grace, open claims, active jobs), so a
 * claim recorded between planning and applying still holds the work.
 * admin_actions / rights_claims are retained untouched.
 */
export function applyPurge(
  db: Db,
  candidate: PurgeCandidate,
  opts: { now: Date; retentionDays: number },
): PurgeResult {
  return transaction(db, () => {
    const [fresh] = planPurge(db, { ...opts, projectId: candidate.projectId });
    if (!fresh) throw new Error(`project ${candidate.projectId} no longer exists`);
    if (!fresh.eligible) {
      throw new Error(
        `project ${candidate.projectId} is not eligible for purge ` +
          `(graceElapsed=${fresh.graceElapsed}, holds: ${fresh.holds.join("; ") || "none"})`,
      );
    }
    const projectId = candidate.projectId;
    const versionIds = (
      db.prepare("SELECT id FROM project_versions WHERE project_id = ?").all(projectId) as unknown as Array<{ id: string }>
    ).map((r) => r.id);
    const jobIds = (
      db
        .prepare(
          `SELECT id FROM compile_jobs
            WHERE draft_project_id = ?
               OR project_version_id IN (SELECT id FROM project_versions WHERE project_id = ?)`,
        )
        .all(projectId, projectId) as unknown as Array<{ id: string }>
    ).map((r) => r.id);
    const cacheKeys = cacheKeysForProject(db, projectId);

    // Blob hashes this project references, to stamp the ones that
    // become unreferenced (GC grace starts at purge time).
    const blobHashes = new Set<string>();
    const collect = (sql: string, params: unknown[]) => {
      const rows = db.prepare(sql).all(...(params as never[])) as unknown as Array<{
        hash: string | null;
      }>;
      for (const r of rows) if (r.hash) blobHashes.add(r.hash);
    };
    collect("SELECT source_blob_ref AS hash FROM project_drafts WHERE project_id = ?", [projectId]);
    collect("SELECT blob_ref AS hash FROM draft_files WHERE project_id = ?", [projectId]);
    collect("SELECT source_blob_ref AS hash FROM project_versions WHERE project_id = ?", [projectId]);
    collect(
      `SELECT blob_ref AS hash FROM project_files
        WHERE project_version_id IN (SELECT id FROM project_versions WHERE project_id = ?)`,
      [projectId],
    );
    if (jobIds.length > 0) {
      const ph = jobIds.map(() => "?").join(",");
      collect(`SELECT source_blob_ref AS hash FROM compile_jobs WHERE id IN (${ph})`, jobIds);
      collect(`SELECT blob_ref AS hash FROM artifacts WHERE compile_job_id IN (${ph})`, jobIds);
      collect(`SELECT events_blob_ref AS hash FROM trace_documents WHERE compile_job_id IN (${ph})`, jobIds);
    }
    if (cacheKeys.length > 0) {
      const ph = cacheKeys.map(() => "?").join(",");
      collect(`SELECT blob_ref AS hash FROM artifact_cache WHERE cache_key IN (${ph})`, cacheKeys);
    }

    const del = (sql: string, params: unknown[] = []): number =>
      Number(db.prepare(sql).run(...(params as never[])).changes);
    const inList = (ids: string[]) => ids.map(() => "?").join(",");

    const deleted: PurgeResult["deleted"] = {
      drafts: 0,
      draftFiles: 0,
      versions: 0,
      projectFiles: 0,
      compileJobs: 0,
      artifacts: 0,
      traceDocuments: 0,
      artifactCache: 0,
      projectTags: 0,
      projects: 0,
    };
    if (jobIds.length > 0) {
      deleted.artifacts = del(`DELETE FROM artifacts WHERE compile_job_id IN (${inList(jobIds)})`, jobIds);
      deleted.traceDocuments = del(
        `DELETE FROM trace_documents WHERE compile_job_id IN (${inList(jobIds)})`,
        jobIds,
      );
    }
    if (cacheKeys.length > 0) {
      deleted.artifactCache = del(
        `DELETE FROM artifact_cache WHERE cache_key IN (${inList(cacheKeys)})`,
        cacheKeys,
      );
    }
    if (versionIds.length > 0) {
      deleted.projectFiles = del(
        `DELETE FROM project_files WHERE project_version_id IN (${inList(versionIds)})`,
        versionIds,
      );
    }
    deleted.draftFiles = del("DELETE FROM draft_files WHERE project_id = ?", [projectId]);
    deleted.drafts = del("DELETE FROM project_drafts WHERE project_id = ?", [projectId]);
    deleted.projectTags = del("DELETE FROM project_tags WHERE project_id = ?", [projectId]);
    // Break the versions <-> compile_jobs reference cycle, then the
    // project's latest-version pointer, before deleting either side.
    del("UPDATE project_versions SET compile_job_id = NULL WHERE project_id = ?", [projectId]);
    if (jobIds.length > 0) {
      del(`UPDATE compile_jobs SET project_version_id = NULL WHERE id IN (${inList(jobIds)})`, jobIds);
    }
    del("UPDATE projects SET latest_version_id = NULL WHERE id = ?", [projectId]);
    deleted.versions = del("DELETE FROM project_versions WHERE project_id = ?", [projectId]);
    if (jobIds.length > 0) {
      deleted.compileJobs = del(`DELETE FROM compile_jobs WHERE id IN (${inList(jobIds)})`, jobIds);
    }
    deleted.projects = del("DELETE FROM projects WHERE id = ?", [projectId]);

    const violations = db.prepare("PRAGMA foreign_key_check").all() as unknown as unknown[];
    if (violations.length > 0) {
      throw new Error(
        `purge of ${projectId} would leave ${violations.length} foreign key violation(s); rolling back`,
      );
    }

    const marked: string[] = [];
    for (const hash of blobHashes) {
      if (referenceCount(db, hash) === 0) {
        db.prepare(
          "UPDATE blobs SET unreferenced_since = COALESCE(unreferenced_since, ?) WHERE hash = ?",
        ).run(opts.now.toISOString(), hash);
        marked.push(hash);
      }
    }

    return {
      projectId,
      deleted,
      blobsMarkedUnreferenced: marked.sort(),
      retainedClaims: countWhere(db, "SELECT COUNT(*) AS n FROM rights_claims WHERE project_id = ?", [projectId]),
      retainedAdminActions: countWhere(
        db,
        "SELECT COUNT(*) AS n FROM admin_actions WHERE target_type = 'project' AND target_id = ?",
        [projectId],
      ),
    };
  });
}

/* ------------------------------------------------------------------ */
/* Blob GC                                                             */
/* ------------------------------------------------------------------ */

export interface GcPlan {
  graceDays: number;
  now: string;
  /** Unreferenced, grace elapsed: row + file will be deleted. */
  deleteBlobs: Array<{ hash: string; sizeBytes: number; unreferencedSince: string | null }>;
  /** Unreferenced but not yet stamped: apply stamps them; deletion
   *  happens on a later run after the grace period (unless the
   *  grace period is explicitly 0, when they are in deleteBlobs). */
  markUnreferenced: string[];
  /** Unreferenced, stamped, grace not yet elapsed. */
  keepInGrace: Array<{ hash: string; unreferencedSince: string; deleteAfter: string }>;
  /** Referenced again after being stamped: stamp will be cleared. */
  clearMarks: string[];
  /** Files with no DB row, at their hash location, older than grace. */
  deleteOrphanFiles: Array<{ hash: string; relativePath: string; sizeBytes: number }>;
  /** Orphan files still within grace (by mtime). */
  keepOrphanFiles: Array<{ hash: string; relativePath: string; deleteAfter: string }>;
  /** Files GC will never touch (non-hash names / wrong location). */
  ignoredFiles: string[];
  referencedBlobCount: number;
}

export function planGc(
  db: Db,
  blobs: BlobStore,
  opts: { now: Date; graceDays: number },
): GcPlan {
  const referenced = blobs.referencedHashes();
  const rows = db
    .prepare("SELECT hash, size_bytes, unreferenced_since FROM blobs ORDER BY hash")
    .all() as unknown as Array<{
    hash: string;
    size_bytes: number;
    unreferenced_since: string | null;
  }>;
  const plan: GcPlan = {
    graceDays: opts.graceDays,
    now: opts.now.toISOString(),
    deleteBlobs: [],
    markUnreferenced: [],
    keepInGrace: [],
    clearMarks: [],
    deleteOrphanFiles: [],
    keepOrphanFiles: [],
    ignoredFiles: [],
    referencedBlobCount: 0,
  };
  const inDb = new Set<string>();
  for (const row of rows) {
    inDb.add(row.hash);
    if (referenced.has(row.hash)) {
      plan.referencedBlobCount += 1;
      if (row.unreferenced_since !== null) plan.clearMarks.push(row.hash);
      continue;
    }
    if (row.unreferenced_since === null) {
      if (opts.graceDays === 0) {
        plan.deleteBlobs.push({ hash: row.hash, sizeBytes: row.size_bytes, unreferencedSince: null });
      } else {
        plan.markUnreferenced.push(row.hash);
      }
      continue;
    }
    const deleteAfter = addDays(new Date(row.unreferenced_since), opts.graceDays);
    if (deleteAfter.getTime() <= opts.now.getTime()) {
      plan.deleteBlobs.push({
        hash: row.hash,
        sizeBytes: row.size_bytes,
        unreferencedSince: row.unreferenced_since,
      });
    } else {
      plan.keepInGrace.push({
        hash: row.hash,
        unreferencedSince: row.unreferenced_since,
        deleteAfter: deleteAfter.toISOString(),
      });
    }
  }
  for (const file of blobs.listDiskFiles()) {
    if (file.hash === null || !file.atHashLocation) {
      plan.ignoredFiles.push(file.relativePath);
      continue;
    }
    if (inDb.has(file.hash)) continue;
    const deleteAfter = new Date(file.mtimeMs + opts.graceDays * DAY_MS);
    if (deleteAfter.getTime() <= opts.now.getTime()) {
      plan.deleteOrphanFiles.push({
        hash: file.hash,
        relativePath: file.relativePath,
        sizeBytes: file.sizeBytes,
      });
    } else {
      plan.keepOrphanFiles.push({
        hash: file.hash,
        relativePath: file.relativePath,
        deleteAfter: deleteAfter.toISOString(),
      });
    }
  }
  return plan;
}

export interface GcResult {
  markedUnreferenced: string[];
  clearedMarks: string[];
  deletedBlobs: string[];
  deletedOrphanFiles: string[];
  /** Planned deletions skipped because state changed under us. */
  skipped: Array<{ hash: string; reason: string }>;
  /** DB rows deleted but the file could not be removed (the file is
   *  now an orphan and a later GC run will collect it). */
  fileRemovalFailures: Array<{ hash: string; error: string }>;
  bytesReclaimed: number;
}

export function applyGc(
  db: Db,
  blobs: BlobStore,
  plan: GcPlan,
  opts: { now: Date; graceDays: number },
): GcResult {
  const result: GcResult = {
    markedUnreferenced: [],
    clearedMarks: [],
    deletedBlobs: [],
    deletedOrphanFiles: [],
    skipped: [],
    fileRemovalFailures: [],
    bytesReclaimed: 0,
  };

  transaction(db, () => {
    for (const hash of plan.markUnreferenced) {
      // Only stamp if still unreferenced at apply time.
      if (referenceCount(db, hash) > 0) {
        result.skipped.push({ hash, reason: "referenced again before marking" });
        continue;
      }
      db.prepare(
        "UPDATE blobs SET unreferenced_since = COALESCE(unreferenced_since, ?) WHERE hash = ?",
      ).run(opts.now.toISOString(), hash);
      result.markedUnreferenced.push(hash);
    }
    for (const hash of plan.clearMarks) {
      if (referenceCount(db, hash) === 0) continue;
      db.prepare("UPDATE blobs SET unreferenced_since = NULL WHERE hash = ?").run(hash);
      result.clearedMarks.push(hash);
    }
  });

  for (const target of plan.deleteBlobs) {
    // Re-check inside a write transaction immediately before deleting
    // the row: a blob that gained a reference since planning (e.g. a
    // draft saved with identical content) must survive.
    const rowDeleted = transaction(db, () => {
      if (referenceCount(db, target.hash) > 0) return false;
      const row = db
        .prepare("SELECT unreferenced_since FROM blobs WHERE hash = ?")
        .get(target.hash) as unknown as { unreferenced_since: string | null } | undefined;
      if (!row) return false;
      if (row.unreferenced_since !== null) {
        const deleteAfter = addDays(new Date(row.unreferenced_since), opts.graceDays);
        if (deleteAfter.getTime() > opts.now.getTime()) return false;
      } else if (opts.graceDays !== 0) {
        return false;
      }
      db.prepare("DELETE FROM blobs WHERE hash = ?").run(target.hash);
      return true;
    });
    if (!rowDeleted) {
      result.skipped.push({ hash: target.hash, reason: "referenced or back in grace at apply time" });
      continue;
    }
    try {
      blobs.removeFile(target.hash);
      result.deletedBlobs.push(target.hash);
      result.bytesReclaimed += target.sizeBytes;
    } catch (err) {
      result.fileRemovalFailures.push({
        hash: target.hash,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  for (const orphan of plan.deleteOrphanFiles) {
    // A DB row may have appeared since planning (same content put
    // again); then the file is a live blob, not an orphan.
    const row = db.prepare("SELECT hash FROM blobs WHERE hash = ?").get(orphan.hash);
    if (row) {
      result.skipped.push({ hash: orphan.hash, reason: "blob row appeared before orphan deletion" });
      continue;
    }
    try {
      blobs.removeFile(orphan.hash);
      result.deletedOrphanFiles.push(orphan.hash);
      result.bytesReclaimed += orphan.sizeBytes;
    } catch (err) {
      result.fileRemovalFailures.push({
        hash: orphan.hash,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Backup / verify / restore                                           */
/* ------------------------------------------------------------------ */

export const BACKUP_FORMAT = "mml-community-backup";
export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_DB_FILE = "app.sqlite";
export const BACKUP_MANIFEST_FILE = "manifest.json";

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  createdAt: string;
  database: {
    file: string;
    sizeBytes: number;
    sha256: string;
    schemaMigrations: Array<{ version: number; name: string }>;
  };
  /** Every blobs row in the snapshot (referenced or not, so the
   *  restored set passes the integrity check exactly). `referenced`
   *  records whether anything pointed at it at snapshot time. */
  blobs: Array<{ hash: string; sizeBytes: number; path: string; referenced: boolean }>;
  counts: { blobs: number; referencedBlobs: number; orphanFilesIgnored: number };
}

export function blobRelativePath(hash: string): string {
  return `blobs/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`;
}

export function hashFileSync(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function fsyncFile(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function copyVerified(src: string, dest: string, expectedHash: string, expectedSize: number): void {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  const size = statSync(dest).size;
  if (size !== expectedSize) {
    throw new Error(`size mismatch copying ${src}: expected ${expectedSize}, got ${size}`);
  }
  const actual = hashFileSync(dest);
  if (actual !== expectedHash) {
    throw new Error(`hash mismatch copying ${src}: expected ${expectedHash}, got ${actual}`);
  }
  fsyncFile(dest);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== "..";
}

function tableColumns(db: Db, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

/** Referenced hashes, tolerating older schemas (backup must work
 *  before a migration is applied, so missing tables/columns of a
 *  newer schema are skipped rather than fatal). */
function referencedHashesTolerant(db: Db): Set<string> {
  const referenced = new Set<string>();
  for (const [table, column] of BLOB_REFERENCE_COLUMNS) {
    if (!tableColumns(db, table).has(column)) continue;
    const refs = db
      .prepare(`SELECT DISTINCT ${column} AS hash FROM ${table} WHERE ${column} IS NOT NULL`)
      .all() as unknown as Array<{ hash: string }>;
    for (const { hash } of refs) referenced.add(hash);
  }
  return referenced;
}

function schemaMigrationsOf(db: Db): Array<{ version: number; name: string }> {
  if (tableColumns(db, "schema_migrations").size === 0) return [];
  return db
    .prepare("SELECT version, name FROM schema_migrations ORDER BY version")
    .all() as unknown as Array<{ version: number; name: string }>;
}

export function databaseHealthProblems(db: Db): string[] {
  const problems: string[] = [];
  const integrity = db.prepare("PRAGMA integrity_check").all() as unknown as Array<
    Record<string, unknown>
  >;
  const integrityValues = integrity.map((r) => String(Object.values(r)[0]));
  if (!(integrityValues.length === 1 && integrityValues[0] === "ok")) {
    problems.push(`integrity_check: ${integrityValues.join("; ")}`);
  }
  const fk = db.prepare("PRAGMA foreign_key_check").all() as unknown as unknown[];
  if (fk.length > 0) problems.push(`foreign_key_check: ${fk.length} violation(s)`);
  return problems;
}

export interface BackupPlan {
  outDir: string;
  dbPath: string;
  blobDir: string;
  blobRows: number;
  referencedBlobs: number;
  orphanFilesIgnored: number;
  schemaMigrations: Array<{ version: number; name: string }>;
  warnings: string[];
}

export function defaultBackupDir(config: Phase4Config, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-").replace("T", "_").replace("Z", "");
  return join(config.backupDir, `backup-${stamp}`);
}

export function planBackup(
  db: Db,
  config: Phase4Config,
  outDir: string,
): BackupPlan {
  const out = resolve(outDir);
  if (existsSync(out)) {
    throw new Error(`backup destination already exists, refusing to overwrite: ${out}`);
  }
  if (isInside(config.blobDir, out) || out === resolve(config.blobDir)) {
    throw new Error("backup destination must not be inside the blob directory");
  }
  if (isInside(out, config.dbPath) || isInside(out, config.blobDir)) {
    throw new Error("backup destination must not contain the live database or blob directory");
  }
  if (tableColumns(db, "blobs").size === 0) {
    throw new Error(
      "database has no Phase 4 schema yet; run scripts/migrate.ts before backing up",
    );
  }
  const blobRows = countWhere(db, "SELECT COUNT(*) AS n FROM blobs", []);
  const referenced = referencedHashesTolerant(db);
  const blobs = new BlobStore(db, config.blobDir);
  const inDb = new Set(
    (db.prepare("SELECT hash FROM blobs").all() as unknown as Array<{ hash: string }>).map((r) => r.hash),
  );
  const orphanFilesIgnored = blobs
    .listDiskFiles()
    .filter((f) => f.hash === null || !inDb.has(f.hash)).length;
  const warnings: string[] = [];
  const migrations = schemaMigrationsOf(db);
  const known = listMigrations().map((m) => m.version);
  const applied = migrations.map((m) => m.version);
  const pending = known.filter((v) => !applied.includes(v));
  if (pending.length > 0) {
    warnings.push(
      `database has unapplied migration(s) ${pending.join(", ")}; backup captures the current schema as-is`,
    );
  }
  const unknown = applied.filter((v) => !known.includes(v));
  if (unknown.length > 0) {
    warnings.push(`database schema is newer than this code (migration(s) ${unknown.join(", ")})`);
  }
  if (orphanFilesIgnored > 0) {
    warnings.push(
      `${orphanFilesIgnored} orphan file(s) in the blob directory have no DB row and are not backed up`,
    );
  }
  return {
    outDir: out,
    dbPath: config.dbPath,
    blobDir: config.blobDir,
    blobRows,
    referencedBlobs: referenced.size,
    orphanFilesIgnored,
    schemaMigrations: migrations,
    warnings,
  };
}

/**
 * Create a backup set: DB snapshot (VACUUM INTO) first, then the
 * blob set recorded in that snapshot, each copy hash-verified, then
 * the manifest. Built in a staging directory and renamed into place
 * only after verifyBackup passes; on any failure the staging
 * directory is removed and no partial set remains.
 */
export function createBackup(
  db: Db,
  config: Phase4Config,
  outDir: string,
  opts: { now?: Date } = {},
): { manifest: BackupManifest; outDir: string; warnings: string[] } {
  const plan = planBackup(db, config, outDir);
  const now = opts.now ?? new Date();
  const staging = `${plan.outDir}.partial-${randomBytes(6).toString("hex")}`;
  mkdirSync(dirname(plan.outDir), { recursive: true });
  mkdirSync(join(staging, "blobs"), { recursive: true });
  try {
    const snapshotPath = join(staging, BACKUP_DB_FILE);
    // VACUUM INTO produces a consistent standalone snapshot even in
    // WAL mode; the target must not exist yet.
    db.prepare("VACUUM INTO ?").run(snapshotPath);
    fsyncFile(snapshotPath);

    const snapshot = new DatabaseSync(snapshotPath, { readOnly: true });
    let manifestBlobs: BackupManifest["blobs"];
    let migrations: BackupManifest["database"]["schemaMigrations"];
    try {
      const problems = databaseHealthProblems(snapshot);
      if (problems.length > 0) {
        throw new Error(`snapshot failed health check: ${problems.join("; ")}`);
      }
      migrations = schemaMigrationsOf(snapshot);
      const referenced = referencedHashesTolerant(snapshot);
      const rows = snapshot
        .prepare("SELECT hash, size_bytes FROM blobs ORDER BY hash")
        .all() as unknown as Array<{ hash: string; size_bytes: number }>;
      manifestBlobs = rows.map((r) => ({
        hash: r.hash,
        sizeBytes: r.size_bytes,
        path: blobRelativePath(r.hash),
        referenced: referenced.has(r.hash),
      }));
    } finally {
      snapshot.close();
    }

    const liveBlobs = new BlobStore(db, config.blobDir);
    for (const entry of manifestBlobs) {
      const src = liveBlobs.pathFor(entry.hash);
      if (!existsSync(src)) {
        throw new Error(
          `blob ${entry.hash} is in the DB snapshot but its file is missing; ` +
            `run scripts/check-blobs.ts and fix integrity before backing up`,
        );
      }
      copyVerified(src, join(staging, entry.path), entry.hash, entry.sizeBytes);
    }

    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      createdAt: now.toISOString(),
      database: {
        file: BACKUP_DB_FILE,
        sizeBytes: statSync(snapshotPath).size,
        sha256: hashFileSync(snapshotPath),
        schemaMigrations: migrations,
      },
      blobs: manifestBlobs,
      counts: {
        blobs: manifestBlobs.length,
        referencedBlobs: manifestBlobs.filter((b) => b.referenced).length,
        orphanFilesIgnored: plan.orphanFilesIgnored,
      },
    };
    writeFileSync(join(staging, BACKUP_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    fsyncFile(join(staging, BACKUP_MANIFEST_FILE));

    const verification = verifyBackup(staging);
    if (!verification.ok) {
      throw new Error(`backup failed self-verification: ${verification.problems.join("; ")}`);
    }
    renameSync(staging, plan.outDir);
    return { manifest, outDir: plan.outDir, warnings: plan.warnings };
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

export interface BackupVerification {
  ok: boolean;
  backupDir: string;
  problems: string[];
  warnings: string[];
  manifest: BackupManifest | null;
  /** Migrations this code knows but the backup predates. */
  pendingMigrations: string[];
  /** Migrations in the backup this code does not know. */
  unknownMigrations: number[];
}

export function readManifest(backupDir: string): BackupManifest {
  const path = join(resolve(backupDir), BACKUP_MANIFEST_FILE);
  if (!existsSync(path)) throw new Error(`no ${BACKUP_MANIFEST_FILE} in ${backupDir}`);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as BackupManifest;
  if (parsed.format !== BACKUP_FORMAT) {
    throw new Error(`not a ${BACKUP_FORMAT} backup (format=${String(parsed.format)})`);
  }
  if (parsed.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new Error(`unsupported backup formatVersion ${String(parsed.formatVersion)}`);
  }
  if (
    !Array.isArray(parsed.blobs) ||
    typeof parsed.database !== "object" ||
    parsed.database === null ||
    typeof parsed.database.sha256 !== "string" ||
    typeof parsed.database.sizeBytes !== "number" ||
    typeof parsed.counts !== "object" ||
    parsed.counts === null
  ) {
    throw new Error("manifest is malformed");
  }
  return parsed;
}

export function verifyBackup(backupDir: string): BackupVerification {
  const dir = resolve(backupDir);
  const problems: string[] = [];
  const warnings: string[] = [];
  let manifest: BackupManifest | null = null;
  try {
    manifest = readManifest(dir);
  } catch (err) {
    return {
      ok: false,
      backupDir: dir,
      problems: [err instanceof Error ? err.message : String(err)],
      warnings,
      manifest: null,
      pendingMigrations: [],
      unknownMigrations: [],
    };
  }

  // Database file: fixed name (a crafted manifest must not point the
  // restore at arbitrary paths), size + hash, then health checks.
  if (manifest.database.file !== BACKUP_DB_FILE) {
    problems.push(`manifest database.file must be ${BACKUP_DB_FILE}`);
  }
  const dbPath = join(dir, BACKUP_DB_FILE);
  let dbBlobRows = new Map<string, number>();
  if (!existsSync(dbPath)) {
    problems.push(`database file missing: ${BACKUP_DB_FILE}`);
  } else {
    if (statSync(dbPath).size !== manifest.database.sizeBytes) {
      problems.push("database size does not match manifest");
    }
    if (hashFileSync(dbPath) !== manifest.database.sha256) {
      problems.push("database sha256 does not match manifest");
    }
    const snapshot = new DatabaseSync(dbPath, { readOnly: true });
    try {
      problems.push(...databaseHealthProblems(snapshot).map((p) => `database ${p}`));
      const rows = snapshot
        .prepare("SELECT hash, size_bytes FROM blobs")
        .all() as unknown as Array<{ hash: string; size_bytes: number }>;
      dbBlobRows = new Map(rows.map((r) => [r.hash, r.size_bytes]));
      const referenced = referencedHashesTolerant(snapshot);
      for (const entry of manifest.blobs) {
        if (entry.referenced !== referenced.has(entry.hash)) {
          problems.push(`blob ${entry.hash}: referenced flag does not match database`);
        }
      }
    } catch (err) {
      problems.push(`database unreadable: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      snapshot.close();
    }
  }

  const manifestHashes = new Set<string>();
  for (const entry of manifest.blobs) {
    if (!HASH_RE.test(entry.hash)) {
      problems.push(`manifest blob hash is invalid: ${String(entry.hash)}`);
      continue;
    }
    if (manifestHashes.has(entry.hash)) problems.push(`manifest lists blob ${entry.hash} twice`);
    manifestHashes.add(entry.hash);
    if (entry.path !== blobRelativePath(entry.hash)) {
      problems.push(`blob ${entry.hash}: manifest path ${entry.path} is not its hash location`);
      continue;
    }
    const dbSize = dbBlobRows.get(entry.hash);
    if (dbSize === undefined) {
      problems.push(`blob ${entry.hash} is in the manifest but not in the database`);
    } else if (dbSize !== entry.sizeBytes) {
      problems.push(`blob ${entry.hash}: manifest size ${entry.sizeBytes} != database size ${dbSize}`);
    }
    const filePath = join(dir, entry.path);
    if (!existsSync(filePath)) {
      problems.push(`blob file missing: ${entry.path}`);
      continue;
    }
    if (statSync(filePath).size !== entry.sizeBytes) {
      problems.push(`blob ${entry.hash}: file size does not match manifest`);
      continue;
    }
    if (hashFileSync(filePath) !== entry.hash) {
      problems.push(`blob ${entry.hash}: file content hash does not match its name`);
    }
  }
  for (const hash of dbBlobRows.keys()) {
    if (!manifestHashes.has(hash)) {
      problems.push(`blob ${hash} is in the database but not in the manifest`);
    }
  }
  // Extra hash-named files under blobs/ that the manifest does not
  // list: the set is not exactly what the manifest describes.
  const blobsRoot = join(dir, "blobs");
  if (existsSync(blobsRoot)) {
    for (const level1 of readdirSync(blobsRoot, { withFileTypes: true })) {
      if (!level1.isDirectory()) continue;
      for (const level2 of readdirSync(join(blobsRoot, level1.name), { withFileTypes: true })) {
        if (!level2.isDirectory()) continue;
        for (const entry of readdirSync(join(blobsRoot, level1.name, level2.name), {
          withFileTypes: true,
        })) {
          if (!entry.isFile()) continue;
          if (HASH_RE.test(entry.name) && !manifestHashes.has(entry.name)) {
            problems.push(`extra blob file not in manifest: blobs/${level1.name}/${level2.name}/${entry.name}`);
          } else if (!HASH_RE.test(entry.name)) {
            warnings.push(`stray file ignored: blobs/${level1.name}/${level2.name}/${entry.name}`);
          }
        }
      }
    }
  }

  const known = listMigrations();
  const appliedVersions = (manifest.database.schemaMigrations ?? []).map((m) => m.version);
  const pendingMigrations = known
    .filter((m) => !appliedVersions.includes(m.version))
    .map((m) => m.name);
  const unknownMigrations = appliedVersions.filter(
    (v) => !known.some((m) => m.version === v),
  );
  if (pendingMigrations.length > 0) {
    warnings.push(
      `backup predates migration(s) ${pendingMigrations.join(", ")}; run scripts/migrate.ts after restore, before starting the server`,
    );
  }
  if (unknownMigrations.length > 0) {
    problems.push(
      `backup schema is newer than this code (migration(s) ${unknownMigrations.join(", ")}); restore with matching code`,
    );
  }

  return {
    ok: problems.length === 0,
    backupDir: dir,
    problems,
    warnings,
    manifest,
    pendingMigrations,
    unknownMigrations,
  };
}

export interface RestorePlan {
  backupDir: string;
  verification: BackupVerification;
  targetDbPath: string;
  targetBlobDir: string;
  targetDbExists: boolean;
  targetBlobFileCount: number;
  /** True when applying would replace existing data (needs --force). */
  requiresForce: boolean;
  warnings: string[];
}

export function planRestore(config: Phase4Config, backupDir: string): RestorePlan {
  const dir = resolve(backupDir);
  if (isInside(config.blobDir, dir) || dir === resolve(config.blobDir)) {
    throw new Error("backup directory must not be inside the target blob directory");
  }
  if (isInside(dir, config.dbPath) || isInside(dir, config.blobDir)) {
    throw new Error("restore target must not be inside the backup directory");
  }
  const verification = verifyBackup(dir);
  const targetDbExists = existsSync(config.dbPath);
  const targetBlobFileCount = listBlobDiskFiles(config.blobDir).length;
  const warnings = [...verification.warnings];
  const walPath = `${config.dbPath}-wal`;
  if (existsSync(walPath) && statSync(walPath).size > 0) {
    warnings.push(
      "a non-empty WAL file exists next to the target database; " +
        "make sure the server is stopped before applying a restore",
    );
  }
  return {
    backupDir: dir,
    verification,
    targetDbPath: config.dbPath,
    targetBlobDir: config.blobDir,
    targetDbExists,
    targetBlobFileCount,
    requiresForce: targetDbExists || targetBlobFileCount > 0,
    warnings,
  };
}

export interface RestoreResult {
  backupDir: string;
  targetDbPath: string;
  targetBlobDir: string;
  /** Previous data kept aside (null when the target was empty).
   *  Never deleted automatically; remove manually after checking. */
  previousDbAside: string | null;
  previousBlobDirAside: string | null;
  restoredBlobs: number;
  pendingMigrations: string[];
  integrityOk: boolean | null;
  warnings: string[];
}

/**
 * Apply a restore. The backup is verified first; the restored tree
 * is staged next to the targets and hash-verified, then swapped in
 * with renames. Previous data is renamed aside, never deleted.
 * The server must be stopped: a running server keeps the old files
 * open and would not see (and could overwrite) the restored ones.
 */
export function applyRestore(
  config: Phase4Config,
  backupDir: string,
  opts: { force: boolean; now?: Date },
): RestoreResult {
  const plan = planRestore(config, backupDir);
  if (!plan.verification.ok || !plan.verification.manifest) {
    throw new Error(
      `backup verification failed, refusing to restore: ${plan.verification.problems.join("; ")}`,
    );
  }
  if (plan.requiresForce && !opts.force) {
    throw new Error(
      "restore target already contains data; re-run with --force to replace it " +
        "(the previous data is kept aside, not deleted)",
    );
  }
  const manifest = plan.verification.manifest;
  const now = opts.now ?? new Date();
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const suffix = `.restore-${randomBytes(6).toString("hex")}`;
  const stagedDb = `${config.dbPath}${suffix}.tmp`;
  const stagedBlobs = `${config.blobDir}${suffix}.tmp`;
  const asideDb = `${config.dbPath}.pre-restore-${stamp}`;
  const asideBlobs = `${config.blobDir}.pre-restore-${stamp}`;
  for (const p of [stagedDb, stagedBlobs, asideDb, asideBlobs]) {
    if (existsSync(p)) throw new Error(`restore staging path already exists: ${p}`);
  }

  try {
    mkdirSync(dirname(config.dbPath), { recursive: true });
    mkdirSync(dirname(config.blobDir), { recursive: true });
    copyFileSync(join(plan.backupDir, BACKUP_DB_FILE), stagedDb);
    if (hashFileSync(stagedDb) !== manifest.database.sha256) {
      throw new Error("staged database hash does not match the manifest");
    }
    fsyncFile(stagedDb);
    mkdirSync(join(stagedBlobs, "tmp"), { recursive: true });
    for (const entry of manifest.blobs) {
      const rel = entry.path.replace(/^blobs\//, "");
      copyVerified(join(plan.backupDir, entry.path), join(stagedBlobs, rel), entry.hash, entry.sizeBytes);
    }
  } catch (err) {
    rmSync(stagedDb, { force: true });
    rmSync(stagedBlobs, { recursive: true, force: true });
    throw err;
  }

  let previousDbAside: string | null = null;
  let previousBlobDirAside: string | null = null;
  let dbSwapped = false;
  try {
    if (existsSync(config.dbPath)) {
      renameSync(config.dbPath, asideDb);
      previousDbAside = asideDb;
      for (const ext of ["-wal", "-shm"]) {
        if (existsSync(`${config.dbPath}${ext}`)) {
          renameSync(`${config.dbPath}${ext}`, `${asideDb}${ext}`);
        }
      }
    }
    renameSync(stagedDb, config.dbPath);
    dbSwapped = true;
    if (existsSync(config.blobDir)) {
      renameSync(config.blobDir, asideBlobs);
      previousBlobDirAside = asideBlobs;
    }
    renameSync(stagedBlobs, config.blobDir);
  } catch (err) {
    // Best-effort rollback to the previous data.
    try {
      if (dbSwapped) rmSync(config.dbPath, { force: true });
      if (previousDbAside && existsSync(previousDbAside)) {
        renameSync(previousDbAside, config.dbPath);
        for (const ext of ["-wal", "-shm"]) {
          if (existsSync(`${previousDbAside}${ext}`)) {
            renameSync(`${previousDbAside}${ext}`, `${config.dbPath}${ext}`);
          }
        }
      }
      if (previousBlobDirAside && existsSync(previousBlobDirAside) && !existsSync(config.blobDir)) {
        renameSync(previousBlobDirAside, config.blobDir);
      }
    } catch {
      /* report the original failure; aside paths are in the message */
    }
    rmSync(stagedDb, { force: true });
    rmSync(stagedBlobs, { recursive: true, force: true });
    throw new Error(
      `restore swap failed (${err instanceof Error ? err.message : String(err)}); ` +
        `previous data aside: db=${previousDbAside ?? "none"}, blobs=${previousBlobDirAside ?? "none"}`,
    );
  }

  // Post-restore integrity: only meaningful once the schema matches
  // this code; an older backup needs scripts/migrate.ts first.
  let integrityOk: boolean | null = null;
  const warnings = [...plan.warnings];
  if (plan.verification.pendingMigrations.length === 0) {
    const db = new DatabaseSync(config.dbPath);
    try {
      db.exec("PRAGMA foreign_keys = ON");
      const report = new BlobStore(db, config.blobDir).checkIntegrity();
      integrityOk = report.ok && databaseHealthProblems(db).length === 0;
      if (!integrityOk) {
        warnings.push(
          "post-restore integrity check reported problems; run scripts/check-blobs.ts. " +
            "Previous data was kept aside and can be put back manually.",
        );
      }
    } finally {
      db.close();
    }
  } else {
    warnings.push("post-restore integrity check skipped until migrations are applied");
  }

  return {
    backupDir: plan.backupDir,
    targetDbPath: config.dbPath,
    targetBlobDir: config.blobDir,
    previousDbAside,
    previousBlobDirAside,
    restoredBlobs: manifest.blobs.length,
    pendingMigrations: plan.verification.pendingMigrations,
    integrityOk,
    warnings,
  };
}

/* ------------------------------------------------------------------ */
/* CLI argument parsing shared by scripts/                             */
/* ------------------------------------------------------------------ */

export interface CliArgs {
  flags: Set<string>;
  values: Map<string, string>;
}

/** Parse `--flag` / `--name value` / `--name=value`. Unknown or
 *  malformed arguments are errors, never silently ignored. */
export function parseCliArgs(
  argv: string[],
  spec: { flags: string[]; values: string[] },
): CliArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (spec.flags.includes(name)) {
      if (eq >= 0) throw new Error(`--${name} does not take a value`);
      flags.add(name);
    } else if (spec.values.includes(name)) {
      const value = eq >= 0 ? arg.slice(eq + 1) : argv[i + 1];
      if (value === undefined || (eq < 0 && value.startsWith("--"))) {
        throw new Error(`--${name} requires a value`);
      }
      if (eq < 0) i += 1;
      values.set(name, value);
    } else {
      throw new Error(`unknown option: --${name}`);
    }
  }
  return { flags, values };
}

export function nonNegativeIntArg(args: CliArgs, name: string): number | undefined {
  const raw = args.values.get(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`--${name} must be a non-negative integer`);
  }
  return n;
}


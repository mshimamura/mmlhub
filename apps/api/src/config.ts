/**
 * Phase 4 runtime configuration.
 *
 * Values the design leaves undecided (PHASE4_DECISIONS / PHASE4_API /
 * PHASE4_DB_SCHEMA "未確定" items) are exposed here as settings with
 * provisional defaults instead of being hard-coded as decisions:
 * session lifetime, invite lifetime, login rate limits, upload limits
 * (A11 initial values), soft-delete retention, suspended-user draft
 * editing, cookie Secure flag. See docs/PHASE4_T1_T3_NOTES.md.
 */
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Phase4Config {
  dataDir: string;
  dbPath: string;
  blobDir: string;
  /** "invite" (A1 initial) or "open" (free registration). */
  registrationMode: "invite" | "open";
  sessionTtlDays: number;
  /** 0 = invites do not expire by default. */
  inviteTtlDays: number;
  cookieSecure: boolean;
  cookieSameSite: "Lax" | "Strict";
  passwordMinLength: number;
  loginMaxFailures: number;
  loginIpMaxFailures: number;
  loginWindowMinutes: number;
  /** A11 initial values, configurable. */
  sourceMaxBytes: number;
  attachmentsTotalMaxBytes: number;
  attachmentsMaxFiles: number;
  attachmentPathMaxDepth: number;
  /** Soft-delete grace before physical deletion (days, undecided;
   *  provisional default, PHASE4_DB_SCHEMA §6). */
  deleteRetentionDays: number;
  /** Days a blob must stay unreferenced before GC may delete it
   *  (undecided; provisional default, PHASE4_DB_SCHEMA §6). */
  blobGcGraceDays: number;
  /** Default parent directory for backup sets (scripts/backup.ts). */
  backupDir: string;
  /** Whether a posting-suspended owner may still edit drafts (undecided). */
  suspendedDraftEdit: "allow" | "deny";
  /** Compile jobs / WAV renders running at once (B2, undecided;
   *  initial value 1). */
  compileConcurrency: number;
  /** Per-tool compile timeout passed to the backend adapter. */
  compileTimeoutMs: number;
  /** Largest single generated artifact (e.g. WAV) accepted. */
  artifactMaxBytes: number;
}

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return Math.floor(n);
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<Phase4Config> = {},
): Phase4Config {
  const dataDir = resolve(env.MML_DATA_DIR ?? join(repoRoot, "data"));
  const registrationMode = env.MML_REGISTRATION_MODE ?? "invite";
  if (registrationMode !== "invite" && registrationMode !== "open") {
    throw new Error("MML_REGISTRATION_MODE must be 'invite' or 'open'");
  }
  const suspendedDraftEdit = env.MML_SUSPENDED_DRAFT_EDIT ?? "allow";
  if (suspendedDraftEdit !== "allow" && suspendedDraftEdit !== "deny") {
    throw new Error("MML_SUSPENDED_DRAFT_EDIT must be 'allow' or 'deny'");
  }
  const sameSite = env.MML_COOKIE_SAMESITE ?? "Lax";
  if (sameSite !== "Lax" && sameSite !== "Strict") {
    throw new Error("MML_COOKIE_SAMESITE must be 'Lax' or 'Strict'");
  }
  const config: Phase4Config = {
    dataDir,
    dbPath: resolve(env.MML_DB_PATH ?? join(dataDir, "app.sqlite")),
    blobDir: resolve(env.MML_BLOB_DIR ?? join(dataDir, "blobs")),
    registrationMode,
    sessionTtlDays: intEnv(env, "MML_SESSION_TTL_DAYS", 30),
    inviteTtlDays: intEnv(env, "MML_INVITE_TTL_DAYS", 30),
    // Secure cookies need HTTPS; local development is plain HTTP on
    // 127.0.0.1, so default off unless production or explicitly set.
    cookieSecure:
      env.MML_COOKIE_SECURE !== undefined
        ? env.MML_COOKIE_SECURE === "1" || env.MML_COOKIE_SECURE === "true"
        : env.NODE_ENV === "production",
    cookieSameSite: sameSite,
    passwordMinLength: intEnv(env, "MML_PASSWORD_MIN_LENGTH", 8),
    loginMaxFailures: intEnv(env, "MML_LOGIN_MAX_FAILURES", 10),
    loginIpMaxFailures: intEnv(env, "MML_LOGIN_IP_MAX_FAILURES", 50),
    loginWindowMinutes: intEnv(env, "MML_LOGIN_WINDOW_MINUTES", 15),
    sourceMaxBytes: intEnv(env, "MML_SOURCE_MAX_BYTES", 1024 * 1024),
    attachmentsTotalMaxBytes: intEnv(
      env,
      "MML_ATTACHMENTS_TOTAL_MAX_BYTES",
      16 * 1024 * 1024,
    ),
    attachmentsMaxFiles: intEnv(env, "MML_ATTACHMENTS_MAX_FILES", 32),
    attachmentPathMaxDepth: intEnv(env, "MML_ATTACHMENT_PATH_MAX_DEPTH", 8),
    deleteRetentionDays: intEnv(env, "MML_DELETE_RETENTION_DAYS", 30),
    blobGcGraceDays: intEnv(env, "MML_BLOB_GC_GRACE_DAYS", 7),
    backupDir: resolve(env.MML_BACKUP_DIR ?? join(dataDir, "backups")),
    suspendedDraftEdit,
    compileConcurrency: intEnv(env, "MML_COMPILE_CONCURRENCY", 1),
    compileTimeoutMs: intEnv(env, "MML_COMPILE_TIMEOUT_MS", 15_000),
    artifactMaxBytes: intEnv(env, "MML_ARTIFACT_MAX_BYTES", 256 * 1024 * 1024),
  };
  const merged = { ...config, ...overrides };
  if (!Number.isInteger(merged.compileConcurrency) || merged.compileConcurrency < 1) {
    throw new Error("compileConcurrency must be a positive integer");
  }
  if (merged.compileTimeoutMs < 1) {
    throw new Error("compileTimeoutMs must be positive");
  }
  for (const key of ["deleteRetentionDays", "blobGcGraceDays"] as const) {
    if (!Number.isInteger(merged[key]) || merged[key] < 0) {
      throw new Error(`${key} must be a non-negative integer`);
    }
  }
  return merged;
}

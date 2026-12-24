/**
 * Phase 4/5 runtime configuration.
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

/** Process role (Phase 5 S1, PHASE5_DECISIONS P5-1): "all" serves
 *  HTTP and executes compile jobs in-process (the Phase 4 behaviour),
 *  "app" serves HTTP only and never executes the backend adapter
 *  (jobs/WAV renders go to the DB queue for a worker), "worker"
 *  executes DB-queue jobs only and serves no HTTP. */
export type MmlRole = "all" | "app" | "worker";

export interface Phase4Config {
  role: MmlRole;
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
  /** Ear-copy policy (adopted 2026-12-24, docs/EARCOPY_POLICY_OPTIONS.md
   *  plan D): initially arrangement/ear_copy works may not be public
   *  (unlisted/private only). Set MML_DERIVATIVE_PUBLIC_ALLOWED=1 only
   *  after the expansion conditions (still undecided) are settled;
   *  that single switch is the plan-B migration. Default: restricted. */
  derivativePublicAllowed: boolean;
  /** Compile jobs / WAV renders running at once (B2, undecided;
   *  initial value 1). */
  compileConcurrency: number;
  /** Per-tool compile timeout passed to the backend adapter. */
  compileTimeoutMs: number;
  /** Largest single generated artifact (e.g. WAV) accepted. */
  artifactMaxBytes: number;
  /** Trust X-Forwarded-For for client-IP purposes (rate limits,
   *  login accounting). Only enable behind a reverse proxy that
   *  overwrites the header; default uses the socket address. */
  trustProxy: boolean;
  /** Phase 5 S3 compile rate limits (P5-6 initial values are
   *  provisional / undecided, hence settings): sustained token-bucket
   *  refill of N compile requests (draft job / publish / WAV render)
   *  per window, per user and per IP. 0 disables that bucket.
   *  Bucket capacity is limit * compileRateBurstFactor so a normal
   *  draft-compile -> publish -> WAV sequence is not throttled while
   *  the sustained rate stays at the configured value. */
  compileRateUserPerWindow: number;
  compileRateIpPerWindow: number;
  compileRateWindowSeconds: number;
  compileRateBurstFactor: number;
  /** Max pending (queued + running) compile jobs; beyond this new
   *  compile/publish/WAV requests get 503 + Retry-After (P5-6
   *  example: 32). */
  compileQueueMax: number;
  /** Retry-After seconds sent with queue-full / job-wait timeouts. */
  queueRetryAfterSeconds: number;
  /** How long an "app" role request waits (DB polling) for a worker
   *  to finish a publish/WAV job before answering 503 + Retry-After
   *  with the job to poll. "all" keeps the Phase 4 wait-forever
   *  behaviour. */
  jobWaitTimeoutMs: number;
  /** Same bound for app-role WAV render waits (audio playback). */
  wavWaitTimeoutMs: number;
  /** DB polling interval for job completion waits (app role). */
  jobPollIntervalMs: number;
  /** Worker DB-queue polling interval (also the heartbeat cadence). */
  workerPollIntervalMs: number;
  /** A job left 'running' longer than this is assumed abandoned
   *  (worker crash) and re-queued by a worker. 0 disables. Must
   *  exceed the longest legitimate job (main + VGM compiles). */
  staleRunningSeconds: number;
  /** /readyz worker-liveness criteria (app role): a worker heartbeat
   *  or job activity newer than this counts as a live worker. */
  readyzWorkerStaleSeconds: number;
  /** /readyz: oldest queued job age reported / used with the worker
   *  check to flag a stalled queue. */
  readyzQueueStaleSeconds: number;
  /** /readyz in app role fails when no live worker is seen. Set
   *  MML_READYZ_REQUIRE_WORKER=0 for an intentionally worker-less
   *  (read-only) deployment. */
  readyzRequireWorker: boolean;
  /** Structured JSON log lines to stdout. MML_STRUCTURED_LOG=0 off. */
  structuredLog: boolean;
  /** Test hook: receives each structured log line instead of stdout. */
  logSink?: (line: string) => void;
}

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

function boolEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new Error(`${name} must be 1/true or 0/false`);
}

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
  const role = env.MML_ROLE ?? "all";
  if (role !== "all" && role !== "app" && role !== "worker") {
    throw new Error("MML_ROLE must be 'all', 'app' or 'worker'");
  }
  const compileTimeoutMs = intEnv(env, "MML_COMPILE_TIMEOUT_MS", 15_000);
  const config: Phase4Config = {
    role,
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
    derivativePublicAllowed: boolEnv(
      env,
      "MML_DERIVATIVE_PUBLIC_ALLOWED",
      false,
    ),
    // P5-6's example is simultaneous 2, but the Phase 4 default of 1
    // is kept: each compile spawns .NET tool processes whose memory
    // footprint has not been measured for parallel runs (S2), and
    // raising the default would double peak load on existing
    // single-host installs. Set MML_COMPILE_CONCURRENCY=2 (or run
    // more worker processes) after measuring.
    compileConcurrency: intEnv(env, "MML_COMPILE_CONCURRENCY", 1),
    compileTimeoutMs,
    artifactMaxBytes: intEnv(env, "MML_ARTIFACT_MAX_BYTES", 256 * 1024 * 1024),
    trustProxy: boolEnv(env, "MML_TRUST_PROXY", false),
    compileRateUserPerWindow: intEnv(env, "MML_COMPILE_RATE_USER_PER_MINUTE", 10),
    compileRateIpPerWindow: intEnv(env, "MML_COMPILE_RATE_IP_PER_MINUTE", 60),
    compileRateWindowSeconds: intEnv(env, "MML_COMPILE_RATE_WINDOW_SECONDS", 60),
    compileRateBurstFactor: intEnv(env, "MML_COMPILE_RATE_BURST_FACTOR", 2),
    compileQueueMax: intEnv(env, "MML_COMPILE_QUEUE_MAX", 32),
    queueRetryAfterSeconds: intEnv(env, "MML_QUEUE_RETRY_AFTER_SECONDS", 5),
    jobWaitTimeoutMs: intEnv(env, "MML_JOB_WAIT_TIMEOUT_MS", 120_000),
    wavWaitTimeoutMs: intEnv(env, "MML_WAV_WAIT_TIMEOUT_MS", 120_000),
    jobPollIntervalMs: intEnv(env, "MML_JOB_POLL_INTERVAL_MS", 250),
    workerPollIntervalMs: intEnv(env, "MML_WORKER_POLL_INTERVAL_MS", 500),
    // Default comfortably above a worst-case job (2 compiles at the
    // configured timeout plus artifact handling).
    staleRunningSeconds: intEnv(
      env,
      "MML_STALE_RUNNING_SECONDS",
      Math.max(300, Math.ceil((compileTimeoutMs * 4) / 1000)),
    ),
    readyzWorkerStaleSeconds: intEnv(env, "MML_READYZ_WORKER_STALE_SECONDS", 120),
    readyzQueueStaleSeconds: intEnv(env, "MML_READYZ_QUEUE_STALE_SECONDS", 60),
    readyzRequireWorker: boolEnv(env, "MML_READYZ_REQUIRE_WORKER", true),
    structuredLog: boolEnv(env, "MML_STRUCTURED_LOG", true),
  };
  const merged = { ...config, ...overrides };
  if (!Number.isInteger(merged.compileConcurrency) || merged.compileConcurrency < 1) {
    throw new Error("compileConcurrency must be a positive integer");
  }
  if (merged.compileTimeoutMs < 1) {
    throw new Error("compileTimeoutMs must be positive");
  }
  if (typeof merged.derivativePublicAllowed !== "boolean") {
    throw new Error("derivativePublicAllowed must be a boolean");
  }
  if (merged.role !== "all" && merged.role !== "app" && merged.role !== "worker") {
    throw new Error("role must be 'all', 'app' or 'worker'");
  }
  for (const key of [
    "compileRateWindowSeconds",
    "compileRateBurstFactor",
    "compileQueueMax",
    "jobWaitTimeoutMs",
    "wavWaitTimeoutMs",
    "jobPollIntervalMs",
    "workerPollIntervalMs",
    "readyzWorkerStaleSeconds",
    "readyzQueueStaleSeconds",
  ] as const) {
    if (!Number.isInteger(merged[key]) || merged[key] < 1) {
      throw new Error(`${key} must be a positive integer`);
    }
  }
  for (const key of [
    "compileRateUserPerWindow",
    "compileRateIpPerWindow",
    "queueRetryAfterSeconds",
    "staleRunningSeconds",
  ] as const) {
    if (!Number.isInteger(merged[key]) || merged[key] < 0) {
      throw new Error(`${key} must be a non-negative integer`);
    }
  }
  for (const key of ["deleteRetentionDays", "blobGcGraceDays"] as const) {
    if (!Number.isInteger(merged[key]) || merged[key] < 0) {
      throw new Error(`${key} must be a non-negative integer`);
    }
  }
  return merged;
}

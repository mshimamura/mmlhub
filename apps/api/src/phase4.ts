/**
 * Phase 4 API: auth/invites/sessions (T2), projects/drafts/
 * attachments (T3), compile jobs / publish / artifacts / WAV cache
 * (T4) and admin operations / rights claims (T6). Routes live under
 * /api/v1/ (PHASE4_API.md); the Phase 3 local API in server.ts is
 * untouched. The Backend Adapter contract and trace format are used
 * as-is (sourceHash + backendVersion binding preserved).
 *
 * Authorization follows PHASE4_API §4: other people's private,
 * unlisted-without-token, admin-hidden and deleted projects answer
 * 404, indistinguishable from nonexistent. Drafts are owner-only
 * (admins do not proxy-post). Visibility is the owner's intended
 * audience; it takes effect for non-owners only once a version has
 * been published (compile success required, A8), so an unpublished
 * or compile-failing work is never publicly visible, not even its
 * metadata. See docs/PHASE4_T4_T6_NOTES.md for provisional choices
 * where the design is undecided.
 *
 * Phase 5 core (S1/S2/S3/S5): process roles (MML_ROLE=all|app|worker),
 * DB-queue WAV render jobs for the app role, compile rate limits and
 * queue caps, /healthz + /readyz + admin metrics, structured JSON
 * logs without secrets. The adapter contract, trace format and
 * sourceHash + backendVersion binding are unchanged.
 *
 * Security (PHASE4_SECURITY_AND_RIGHTS §3): session cookie HttpOnly +
 * SameSite (+ Secure when configured), only token hashes in the DB,
 * CSRF token (hash in DB, value in a non-HttpOnly cookie + header)
 * required on state-changing authenticated requests, JSON
 * content-type required on mutations (blocks simple-request CSRF on
 * anonymous endpoints), login failure rate limiting, invite codes
 * hashed / single-use / revocable. Passwords use scrypt — see
 * security.ts for the Argon2id deviation note.
 */
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  MucomDotNetAdapter,
  decodeShiftJis,
  type MucomCompileInput,
} from "../../../backends/mucomdotnet/src/index.ts";
import type {
  ArtifactKind,
  CompileResult,
  Diagnostic,
} from "../../../packages/backend-contract/src/index.ts";
import { BlobStore } from "./blob.ts";
import type { Phase4Config } from "./config.ts";
import {
  assertMigrated,
  openDatabase,
  pendingMigrations,
  transaction,
  type Db,
} from "./db.ts";
import {
  getDummyHash,
  hashPassword,
  hashToken,
  isoAfterDays,
  needsRehash,
  newId,
  newToken,
  nowIso,
  tokenHashEquals,
  verifyPassword,
} from "./security.ts";

export const LICENSE_IDS = [
  "all-rights-reserved",
  "cc-by-4.0",
  "cc-by-sa-4.0",
  "cc-by-nc-4.0",
  "cc-by-nc-sa-4.0",
  "cc0-1.0",
] as const;
export const WORK_KINDS = ["original", "arrangement", "ear_copy"] as const;
/** Work kinds based on a third party's original work. Under the
 *  ear-copy policy adopted 2026-12-24 (plan D, initial stage = plan C;
 *  docs/EARCOPY_POLICY_OPTIONS.md) these may not be "public" unless
 *  config.derivativePublicAllowed is enabled after the (undecided)
 *  expansion conditions are settled. Unlisted/private stay allowed;
 *  that does not by itself resolve the underlying rights. */
export const DERIVATIVE_WORK_KINDS = ["arrangement", "ear_copy"] as const;
export function isDerivativeWorkKind(workKind: string): boolean {
  return (DERIVATIVE_WORK_KINDS as readonly string[]).includes(workKind);
}
export const VISIBILITIES = ["public", "unlisted", "private"] as const;
const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$/;
const SESSION_COOKIE = "mml_session";
const CSRF_COOKIE = "mml_csrf";
/** The only backend registered so far (Phase 6 adds formats). */
export const SUPPORTED_FORMAT_ID = "mucom88-muc";
/** WAV render format of the mucomDotNET tools (measured, PHASE0 §2:
 *  55467Hz/16bit/stereo). Part of the artifact cache key (A5). */
export const WAV_OUTPUT_FORMAT = "wav:55467hz:16bit:stereo";
export const DEFAULT_COMPILE_OPTIONS = { vgmLoopCount: 2 } as const;
export type CompileOptions = { vgmLoopCount: number };
export const CLAIM_STATUSES = [
  "received",
  "under_review",
  "action_taken",
  "rejected",
  "restored",
] as const;
/** Allowed rights-claim transitions (PHASE4_SECURITY_AND_RIGHTS §1).
 *  rejected/restored are terminal in the initial implementation. */
export const CLAIM_TRANSITIONS: Record<string, readonly string[]> = {
  received: ["under_review", "action_taken", "rejected"],
  under_review: ["action_taken", "rejected", "restored"],
  action_taken: ["restored"],
  rejected: [],
  restored: [],
};

export class ApiError extends Error {
  status: number;
  code: string;
  /** Extra top-level response fields (e.g. {job} on publish failure). */
  details?: Record<string, unknown>;
  /** Extra response headers (e.g. Retry-After on 429/503). */
  headers?: Record<string, string>;
  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
    headers?: Record<string, string>,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

/* ------------------------------------------------------------------ */
/* Canonical hashing / cache keys / zip (pure, unit-tested)            */
/* ------------------------------------------------------------------ */

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(",")}}`;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export interface DependencyEntry {
  path: string;
  contentHash: string;
  sizeBytes: number;
  detectedType: string | null;
}

/** Hash of the dependency set (paths + content hashes, order-free).
 *  Changing any attachment changes this hash (A5). */
export function dependencyManifestHash(manifest: DependencyEntry[]): string {
  const normalized = [...manifest]
    .map((e) => ({ path: e.path, contentHash: e.contentHash }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha256Hex(canonicalJson(normalized));
}

export function compileOptionsHash(options: CompileOptions): string {
  return sha256Hex(canonicalJson(options));
}

export interface ArtifactCacheKeyInput {
  sourceHash: string;
  dependencyManifestHash: string;
  backendId: string;
  backendVersion: string;
  optionsHash: string;
  outputKind: string;
  outputFormat: string;
}

/**
 * WAV (on-demand artifact) cache identity (PHASE4_DB_SCHEMA
 * artifact_cache, A5 + amendment 5): source hash alone never
 * identifies a render — dependency set, backend id/version, compile
 * options and output format are all part of the key, so a backend
 * upgrade or an option change yields a different entry instead of
 * silently serving a stale render.
 */
export function artifactCacheKey(input: ArtifactCacheKeyInput): string {
  return sha256Hex(canonicalJson(input));
}

/** Parse a WAV header (fmt + data chunks); null when invalid/empty. */
export function parseWavHeader(
  buf: Buffer,
): { sampleRate: number; channels: number; bitsPerSample: number; durationSamples: number } | null {
  if (
    buf.length < 44 ||
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WAVE"
  ) {
    return null;
  }
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (id === "data") {
      const bytesPerFrame = Math.max(1, channels * (bitsPerSample / 8));
      const durationSamples = Math.floor(size / bytesPerFrame);
      if (!sampleRate || !channels || durationSamples === 0) return null;
      return { sampleRate, channels, bitsPerSample, durationSamples };
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Minimal ZIP writer (stored entries, no compression) for source
 * downloads with attachments. The download format is undecided in the
 * design (PHASE4_API §5); zip is the provisional choice and needs no
 * external dependency. Entry paths are already validated relative
 * paths; timestamps are fixed for reproducibility.
 */
export function buildZip(entries: Array<{ path: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8");
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + entry.data.length;
  }
  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

function badRequest(code: string, message: string): ApiError {
  return new ApiError(400, code, message);
}
function notFound(message = "not found"): ApiError {
  return new ApiError(404, "not_found", message);
}

/* ------------------------------------------------------------------ */
/* Row shapes                                                          */
/* ------------------------------------------------------------------ */

interface UserRow {
  id: string;
  username: string;
  username_lower: string;
  display_name: string | null;
  email: string | null;
  password_hash: string;
  role: string;
  status: string;
  posting_suspended_at: string | null;
  posting_suspended_reason: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface SessionRow {
  id: string;
  user_id: string;
  csrf_token_hash: string;
  expires_at: string;
  last_seen_at: string;
  revoked_at: string | null;
}

interface ProjectRow {
  id: string;
  owner_id: string;
  owner_username: string;
  owner_display_name: string | null;
  title: string;
  description: string;
  format_id: string;
  visibility: string;
  moderation_state: string;
  work_kind: string;
  source_download_enabled: number;
  artifact_download_enabled: number | null;
  unlisted_token_hash: string | null;
  latest_version_id: string | null;
  latest_license_id: string | null;
  latest_version_number: number | null;
  draft_license_id: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  deleted_at: string | null;
  purge_after: string | null;
}

interface Viewer {
  user: UserRow;
  session: SessionRow;
}

interface VersionRow {
  id: string;
  project_id: string;
  version_number: number;
  source_blob_ref: string;
  source_hash: string;
  source_encoding: string;
  dependency_manifest: string;
  dependency_manifest_hash: string | null;
  license_id: string;
  backend_id: string | null;
  backend_version: string | null;
  compile_status: string;
  changelog: string | null;
  compile_job_id: string | null;
  options_json: string | null;
  options_hash: string | null;
  created_at: string;
}

interface JobRow {
  id: string;
  project_version_id: string | null;
  draft_project_id: string | null;
  /** Null only for anonymous WAV render jobs (migration 0004). */
  requested_by: string | null;
  status: string;
  backend_id: string | null;
  backend_version: string | null;
  source_hash: string | null;
  dependency_manifest_hash: string | null;
  options_hash: string | null;
  diagnostics: string | null;
  error_code: string | null;
  queued_at: string;
  started_at: string | null;
  finished_at: string | null;
  purpose: string;
  format_id: string | null;
  source_blob_ref: string | null;
  source_encoding: string | null;
  dependency_manifest: string | null;
  options_json: string | null;
  publish_visibility: string | null;
  publish_unlisted_token_hash: string | null;
  license_id: string | null;
  changelog: string | null;
  /** Phase 5 (migration 0004): WAV render jobs + requester IP. */
  wav_cache_key: string | null;
  requested_ip: string | null;
}

interface WavRender {
  cacheKey: string;
  blobHash: string;
  sizeBytes: number;
  cacheHit: boolean;
}

interface ClaimRow {
  id: string;
  project_id: string;
  claimant_contact: string;
  claim_detail: string;
  status: string;
  provisional_hidden_at: string | null;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  created_at: string;
  updated_at: string;
}

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

function asObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("invalid_body", "JSON object body is required");
  }
  return body as Record<string, unknown>;
}

function reqString(
  body: Record<string, unknown>,
  field: string,
  maxLength: number,
): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw badRequest("validation_failed", `${field} (non-empty string) is required`);
  }
  if (value.length > maxLength) {
    throw badRequest("validation_failed", `${field} exceeds ${maxLength} characters`);
  }
  return value;
}

function optString(
  body: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw badRequest("validation_failed", `${field} must be a string`);
  }
  if (value.length > maxLength) {
    throw badRequest("validation_failed", `${field} exceeds ${maxLength} characters`);
  }
  return value;
}

function validateUsername(username: string): void {
  if (!USERNAME_RE.test(username)) {
    throw badRequest(
      "invalid_username",
      "username must be 3-32 characters of letters, digits, '_', '.', '-' and start with a letter or digit",
    );
  }
}

function validateEmail(email: string): void {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw badRequest("invalid_email", "email address is invalid");
  }
}

function validateLicenseId(value: unknown): string {
  if (typeof value !== "string" || !(LICENSE_IDS as readonly string[]).includes(value)) {
    throw badRequest(
      "invalid_license_id",
      `licenseId must be one of: ${LICENSE_IDS.join(", ")}`,
    );
  }
  return value;
}

// Linear-time validation: a grouped-repetition regex overflows the
// stack on multi-MB inputs (measured: ~4MiB payload -> RangeError ->
// HTTP 500, breaking legitimate large attachment uploads).
const BASE64_CHARS_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeBase64(value: unknown, field: string): Buffer {
  if (
    typeof value !== "string" ||
    value.length % 4 !== 0 ||
    !BASE64_CHARS_RE.test(value) ||
    (value.includes("=") && value.indexOf("=") < value.length - 2)
  ) {
    throw badRequest("invalid_base64", `${field} must be valid base64`);
  }
  return Buffer.from(value, "base64");
}

/**
 * Validate and normalize a project-relative attachment path
 * (PHASE4_DB_SCHEMA project_files, 06 §3, PHASE0 §9): backslashes and
 * a leading "./" are normalized the same way append-file references
 * are, then traversal / absolute / drive / empty or reserved segments
 * are rejected. Returns the normalized path.
 */
export function normalizeAttachmentPath(raw: unknown, maxDepth: number): string {
  if (typeof raw !== "string" || raw === "") {
    throw badRequest("invalid_path", "path (non-empty string) is required");
  }
  if (raw.includes("\0") || /[\x00-\x1f\x7f]/.test(raw)) {
    throw badRequest("invalid_path", "path contains control characters");
  }
  let path = raw.replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    throw badRequest("invalid_path", "absolute paths are not allowed");
  }
  if (path.length > 512) {
    throw badRequest("invalid_path", "path exceeds 512 characters");
  }
  const segments = path.split("/");
  if (segments.length > maxDepth) {
    throw badRequest("invalid_path", `path exceeds ${maxDepth} directory levels`);
  }
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw badRequest("invalid_path", "path traversal or empty segment");
    }
    if (segment.length > 255 || /[<>:"|?*]/.test(segment)) {
      throw badRequest("invalid_path", `invalid path segment: ${segment}`);
    }
    if (segment.endsWith(".") || segment.endsWith(" ") || segment.startsWith(" ")) {
      throw badRequest("invalid_path", `invalid path segment: ${segment}`);
    }
  }
  return segments.join("/");
}

/** Sniff a content type from magic bytes; the declared MIME of an
 *  upload is never trusted (06 §3). */
export function detectType(data: Buffer): string {
  if (data.length >= 12 && data.toString("latin1", 0, 4) === "RIFF" &&
      data.toString("latin1", 8, 12) === "WAVE") return "audio/wav";
  if (data.length >= 8 && data[0] === 0x89 && data.toString("latin1", 1, 4) === "PNG")
    return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)
    return "image/jpeg";
  if (data.length >= 6 && data.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b &&
      (data[2] === 0x03 || data[2] === 0x05 || data[2] === 0x07))
    return "application/zip";
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b)
    return "application/gzip";
  const sample = data.subarray(0, 1024);
  if (sample.length > 0 && !sample.includes(0)) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(sample);
      return "text/plain";
    } catch {
      /* not UTF-8 text */
    }
  }
  return "application/octet-stream";
}

/* ------------------------------------------------------------------ */
/* Shared user / invite creation (API + CLI scripts)                   */
/* ------------------------------------------------------------------ */

export interface CreateUserInput {
  username: string;
  password: string;
  email?: string | null;
  displayName?: string | null;
  role?: "user" | "admin";
}

/** Insert a user row. Caller supplies the already-hashed password via
 *  hashPassword; this helper hashes so CLI and API cannot diverge. */
export async function createUser(db: Db, input: CreateUserInput): Promise<UserRow> {
  validateUsername(input.username);
  if (input.email) validateEmail(input.email);
  const passwordHash = await hashPassword(input.password);
  const now = nowIso();
  const id = newId();
  try {
    db.prepare(
      `INSERT INTO users (id, username, username_lower, display_name, email,
         password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    ).run(
      id,
      input.username,
      input.username.toLowerCase(),
      input.displayName ?? null,
      input.email ?? null,
      passwordHash,
      input.role ?? "user",
      now,
      now,
    );
  } catch (err) {
    if (String(err).includes("UNIQUE")) {
      throw new ApiError(409, "username_taken", "username is already taken");
    }
    throw err;
  }
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id) as unknown as UserRow;
}

/** Issue an invite; the plaintext code is returned once and only its
 *  hash is stored. expiresInDays 0/null means no expiry. */
export function issueInvite(
  db: Db,
  createdBy: string | null,
  expiresInDays: number | null,
): { id: string; code: string; expiresAt: string | null } {
  const code = newToken(24);
  const id = newId();
  const expiresAt =
    expiresInDays && expiresInDays > 0 ? isoAfterDays(expiresInDays) : null;
  db.prepare(
    "INSERT INTO invites (id, code_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, hashToken(code), createdBy, nowIso(), expiresAt);
  return { id, code, expiresAt };
}

export function recordAdminAction(
  db: Db,
  adminUserId: string,
  action: string,
  targetType: string,
  targetId: string,
  reason: string,
  relatedClaimId: string | null = null,
): void {
  db.prepare(
    `INSERT INTO admin_actions (id, admin_user_id, action, target_type, target_id,
       reason, related_claim_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(newId(), adminUserId, action, targetType, targetId, reason, relatedClaimId, nowIso());
}

/* ------------------------------------------------------------------ */
/* HTTP application                                                    */
/* ------------------------------------------------------------------ */

export class Phase4App {
  readonly config: Phase4Config;
  readonly db: Db;
  readonly blobs: BlobStore;
  readonly adapter: MucomDotNetAdapter;
  private readonly compileTmpDir: string;
  private closed = false;
  private activeJobs = 0;
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly wavInFlight = new Map<string, Promise<WavRender>>();
  /** Jobs this process is executing (stale-reclaim must skip them). */
  private readonly activeJobIds = new Set<string>();
  /** This process's worker_heartbeats row id (worker/all roles). */
  private readonly workerId = newId();
  private readonly startedAtMs = Date.now();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  /** In-process API counters for admin metrics (since process start;
   *  compile/queue/storage aggregates come from the DB). */
  private httpRequests = 0;
  private httpErrors = 0;
  private readonly httpErrorsByStatus = new Map<number, number>();
  /** Adapter-compile slots (jobs + WAV renders share the limit). */
  private compileSlotsInUse = 0;
  private readonly compileSlotWaiters: Array<() => void> = [];

  constructor(config: Phase4Config) {
    this.config = config;
    this.db = openDatabase(config.dbPath);
    try {
      assertMigrated(this.db);
    } catch (err) {
      this.db.close();
      throw err;
    }
    this.blobs = new BlobStore(this.db, config.blobDir);
    this.compileTmpDir = join(config.dataDir, "compile-tmp");
    mkdirSync(this.compileTmpDir, { recursive: true });
    this.adapter = new MucomDotNetAdapter({
      artifactDir: this.compileTmpDir,
      timeoutMs: config.compileTimeoutMs,
      maxSourceBytes: config.sourceMaxBytes,
      maxTotalFileBytes: config.attachmentsTotalMaxBytes,
      maxOutputBytes: config.artifactMaxBytes,
    });
    if (config.role !== "app") {
      // Crash recovery is a worker responsibility: an app-role
      // process must never steal jobs a worker is running. When no
      // peer worker heartbeat is fresh, jobs left 'running' by a
      // dead process are re-queued immediately (Phase 4 behaviour;
      // version creation is guarded by compile_job_id so a re-run
      // cannot duplicate a version). With a live peer, only stale
      // 'running' jobs are reclaimed (see reclaimStaleRunning).
      const peerAlive = this.freshHeartbeatCount(
        Math.max(5, Math.ceil(config.workerPollIntervalMs / 250)),
      ) > 0;
      if (!peerAlive) {
        const recovered = this.db
          .prepare(
            "UPDATE compile_jobs SET status = 'queued', started_at = NULL WHERE status = 'running'",
          )
          .run();
        if (Number(recovered.changes) > 0) {
          this.logEvent("info", "crash_recovery_requeued", {
            jobs: Number(recovered.changes),
          });
        }
      } else {
        this.reclaimStaleRunning();
      }
      this.writeHeartbeat();
      this.kickWorker();
      // Poll the DB queue: in the split deployment jobs are enqueued
      // by a separate app process, so enqueue-time kicking is not
      // enough. The tick also refreshes the heartbeat and reclaims
      // stale running jobs.
      this.pollTimer = setInterval(() => {
        if (this.closed) return;
        try {
          this.writeHeartbeat();
          this.reclaimStaleRunning();
          this.kickWorker();
        } catch (err) {
          this.logEvent("error", "worker_poll_failed", {
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }, config.workerPollIntervalMs);
      // Deliberately ref'd: in a worker-only process this timer is
      // what keeps the event loop (and thus the worker) alive.
      // close() clears it.
    }
    this.logEvent("info", "process_started", { role: config.role });
  }

  /** Structured JSON log line (06 §7). Callers must only pass
   *  non-secret fields: never passwords, session/CSRF tokens, invite
   *  codes, unlisted tokens, or source bodies. */
  logEvent(
    level: "info" | "warn" | "error",
    event: string,
    fields: Record<string, unknown> = {},
  ): void {
    if (!this.config.structuredLog && !this.config.logSink) return;
    const line = JSON.stringify({
      ts: nowIso(),
      level,
      event,
      role: this.config.role,
      ...fields,
    });
    if (this.config.logSink) this.config.logSink(line);
    else console.log(line);
  }

  /** Record one HTTP response for metrics + structured log. Path is
   *  logged without its query string (unlisted tokens travel there). */
  recordHttp(method: string, path: string, status: number, durationMs: number): void {
    this.httpRequests++;
    if (status >= 400) {
      this.httpErrors++;
      this.httpErrorsByStatus.set(
        status,
        (this.httpErrorsByStatus.get(status) ?? 0) + 1,
      );
    }
    // Health probes would drown the log; metrics still count them.
    if (path !== "/healthz" && path !== "/readyz") {
      this.logEvent(status >= 500 ? "error" : "info", "http_request", {
        method,
        path,
        status,
        durationMs: Math.round(durationMs),
      });
    }
  }

  /** Client IP for rate limiting / login accounting. X-Forwarded-For
   *  is honored only with MML_TRUST_PROXY=1 (a proxy that overwrites
   *  the header); otherwise the socket address is authoritative. */
  clientIp(req: IncomingMessage): string {
    if (this.config.trustProxy) {
      const forwarded = req.headers["x-forwarded-for"];
      const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)
        ?.split(",")[0]
        ?.trim();
      if (first && first.length <= 64 && !/[\s]/.test(first)) return first;
    }
    return req.socket.remoteAddress ?? "unknown";
  }

  private freshHeartbeatCount(withinSeconds: number): number {
    const since = new Date(Date.now() - withinSeconds * 1000).toISOString();
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM worker_heartbeats WHERE last_seen_at > ? AND worker_id <> ?",
      )
      .get(since, this.workerId) as unknown as { n: number };
    return row.n;
  }

  private writeHeartbeat(): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO worker_heartbeats (worker_id, role, started_at, last_seen_at, active_jobs)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(worker_id) DO UPDATE SET
           last_seen_at = excluded.last_seen_at,
           active_jobs = excluded.active_jobs`,
      )
      .run(this.workerId, this.config.role, now, now, this.activeJobs);
    // Prune long-dead heartbeats so the table stays tiny.
    const cutoff = new Date(
      Date.now() - Math.max(this.config.readyzWorkerStaleSeconds, 3600) * 1000,
    ).toISOString();
    this.db
      .prepare("DELETE FROM worker_heartbeats WHERE last_seen_at <= ?")
      .run(cutoff);
  }

  /** Re-queue 'running' jobs abandoned by a crashed worker (worker
   *  roles only). Jobs this process is executing are excluded; the
   *  conditional UPDATE keeps concurrent reclaimers safe. */
  private reclaimStaleRunning(): void {
    if (this.config.role === "app" || this.config.staleRunningSeconds === 0) return;
    const cutoff = new Date(
      Date.now() - this.config.staleRunningSeconds * 1000,
    ).toISOString();
    const stale = this.db
      .prepare(
        `SELECT id FROM compile_jobs
         WHERE status = 'running' AND started_at IS NOT NULL AND started_at <= ?`,
      )
      .all(cutoff) as unknown as Array<{ id: string }>;
    let reclaimed = 0;
    for (const row of stale) {
      if (this.activeJobIds.has(row.id)) continue;
      const updated = this.db
        .prepare(
          `UPDATE compile_jobs SET status = 'queued', started_at = NULL
           WHERE id = ? AND status = 'running' AND started_at <= ?`,
        )
        .run(row.id, cutoff);
      reclaimed += Number(updated.changes);
    }
    if (reclaimed > 0) {
      this.logEvent("warn", "stale_running_reclaimed", { jobs: reclaimed });
    }
  }

  /** Stop the worker and close the DB once in-flight jobs/renders
   *  finish. Returns a promise; existing fire-and-forget callers keep
   *  working because the DB closes after pending work drains. */
  /** Stop claiming new jobs and close the DB once in-flight
   *  jobs/renders finish (worker SIGTERM path: the running job
   *  completes, queued jobs stay queued for the next worker).
   *  Returns a promise; existing fire-and-forget callers keep
   *  working because the DB closes after pending work drains. */
  close(): Promise<void> {
    this.closed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const finish = () => {
      try {
        this.db
          .prepare("DELETE FROM worker_heartbeats WHERE worker_id = ?")
          .run(this.workerId);
      } catch {
        /* DB already closed */
      }
      this.logEvent("info", "process_stopping", { role: this.config.role });
      this.db.close();
    };
    const pending = [...this.inFlight];
    if (pending.length === 0) {
      finish();
      return Promise.resolve();
    }
    return Promise.allSettled(pending).then(finish);
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.inFlight.add(promise);
    void promise.then(
      () => this.inFlight.delete(promise),
      () => this.inFlight.delete(promise),
    );
    return promise;
  }

  private async acquireCompileSlot(): Promise<void> {
    if (this.compileSlotsInUse < this.config.compileConcurrency) {
      this.compileSlotsInUse++;
      return;
    }
    await new Promise<void>((resolvePromise) =>
      this.compileSlotWaiters.push(resolvePromise),
    );
    // Slot ownership transfers from the releaser; count stays.
  }

  private releaseCompileSlot(): void {
    const next = this.compileSlotWaiters.shift();
    if (next) next();
    else this.compileSlotsInUse--;
  }

  /** All adapter compiles (job worker + WAV on-demand) go through
   *  here so compileConcurrency bounds total backend load. The
   *  adapter itself runs the compiler in its isolated runner. */
  private async runAdapterCompile(
    input: MucomCompileInput,
  ): Promise<CompileResult> {
    if (this.config.role === "app") {
      // Defense in depth: the app role must never execute the
      // backend, even if a future route forgets to enqueue a job.
      throw new ApiError(
        503,
        "compile_unavailable_in_app_role",
        "compilation runs in the worker role; this app process only enqueues jobs",
      );
    }
    await this.acquireCompileSlot();
    try {
      return await this.adapter.compile(input);
    } finally {
      this.releaseCompileSlot();
    }
  }

  /* ------------- Phase 5 S3: rate limits / queue cap ------------- */

  /** Pending (queued + running) job count; the queue-length cap. */
  private pendingJobCount(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM compile_jobs WHERE status IN ('queued', 'running')",
      )
      .get() as unknown as { n: number };
    return row.n;
  }

  /** Throw 503 + Retry-After when the queue is full. Call inside the
   *  enqueue transaction so concurrent app processes cannot both
   *  pass the check (SQLite BEGIN IMMEDIATE serializes writers). */
  private assertQueueCapacity(): void {
    if (this.pendingJobCount() >= this.config.compileQueueMax) {
      this.logEvent("warn", "queue_full", {
        pending: this.pendingJobCount(),
        max: this.config.compileQueueMax,
      });
      throw new ApiError(
        503,
        "compile_queue_full",
        "compile queue is full; retry later",
        undefined,
        { "retry-after": String(Math.max(1, this.config.queueRetryAfterSeconds)) },
      );
    }
  }

  /**
   * Consume one compile token from the per-user and per-IP buckets
   * (persisted token buckets, migration 0004). Must be called inside
   * a transaction; throws 429 + Retry-After without consuming from
   * either bucket when one is empty. A limit of 0 disables a bucket;
   * anonymous WAV renders only consume the IP bucket.
   */
  private consumeCompileRateLimitTx(userId: string | null, ip: string): void {
    const buckets: Array<{ key: string; limit: number }> = [];
    if (userId && this.config.compileRateUserPerWindow > 0) {
      buckets.push({ key: `user:${userId}`, limit: this.config.compileRateUserPerWindow });
    }
    if (this.config.compileRateIpPerWindow > 0) {
      buckets.push({ key: `ip:${ip}`, limit: this.config.compileRateIpPerWindow });
    }
    if (buckets.length === 0) return;
    const nowMs = Date.now();
    const windowMs = this.config.compileRateWindowSeconds * 1000;
    const evaluated = buckets.map(({ key, limit }) => {
      const capacity = limit * this.config.compileRateBurstFactor;
      const refillPerMs = limit / windowMs;
      const row = this.db
        .prepare("SELECT tokens, updated_at FROM rate_limit_buckets WHERE bucket_key = ?")
        .get(key) as unknown as { tokens: number; updated_at: string } | undefined;
      const tokens = row
        ? Math.min(
            capacity,
            row.tokens + Math.max(0, nowMs - Date.parse(row.updated_at)) * refillPerMs,
          )
        : capacity;
      return { key, capacity, refillPerMs, tokens };
    });
    const empty = evaluated.find((b) => b.tokens < 1);
    if (empty) {
      const retryAfter = Math.max(
        1,
        Math.ceil((1 - empty.tokens) / (empty.refillPerMs * 1000)),
      );
      this.logEvent("warn", "compile_rate_limited", {
        bucket: empty.key.startsWith("user:") ? "user" : "ip",
        retryAfterSeconds: retryAfter,
      });
      throw new ApiError(
        429,
        "compile_rate_limited",
        "too many compile requests; retry later",
        undefined,
        { "retry-after": String(retryAfter) },
      );
    }
    const now = nowIso();
    for (const bucket of evaluated) {
      this.db
        .prepare(
          `INSERT INTO rate_limit_buckets (bucket_key, tokens, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET
             tokens = excluded.tokens, updated_at = excluded.updated_at`,
        )
        .run(bucket.key, bucket.tokens - 1, now);
    }
    // Opportunistic prune: a bucket idle longer than its full-refill
    // time is indistinguishable from a fresh one.
    const pruneBefore = new Date(
      nowMs - windowMs * this.config.compileRateBurstFactor,
    ).toISOString();
    this.db
      .prepare("DELETE FROM rate_limit_buckets WHERE updated_at <= ?")
      .run(pruneBefore);
  }

  /** Rate-limit + queue-cap check for compile work that does not
   *  create a job row (direct WAV render in all role, Phase 3
   *  /api/compile when Phase 4 is mounted). */
  assertDirectCompileAllowed(userId: string | null, ip: string): void {
    transaction(this.db, () => {
      this.assertQueueCapacity();
      this.consumeCompileRateLimitTx(userId, ip);
    });
  }

  /* ------------------------- plumbing ------------------------- */

  private sendJson(
    res: ServerResponse,
    status: number,
    body: unknown,
    extraHeaders: Record<string, string | string[]> = {},
  ): void {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(data),
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    });
    res.end(data);
  }

  private async readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
    const contentType = req.headers["content-type"] ?? "";
    if (!/^application\/json\b/i.test(contentType)) {
      throw new ApiError(
        415,
        "unsupported_media_type",
        "content-type must be application/json",
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      total += (chunk as Buffer).length;
      if (total > maxBytes) {
        throw new ApiError(413, "body_too_large", "request body too large");
      }
      chunks.push(chunk as Buffer);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (text.trim() === "") return {};
    try {
      return JSON.parse(text);
    } catch {
      throw badRequest("invalid_json", "request body is not valid JSON");
    }
  }

  private cookies(req: IncomingMessage): Map<string, string> {
    const out = new Map<string, string>();
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) out.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
    return out;
  }

  private cookieHeaders(sessionToken: string, csrfToken: string): string[] {
    const attrs = [
      "Path=/",
      `SameSite=${this.config.cookieSameSite}`,
      `Max-Age=${this.config.sessionTtlDays * 24 * 60 * 60}`,
      ...(this.config.cookieSecure ? ["Secure"] : []),
    ];
    return [
      `${SESSION_COOKIE}=${sessionToken}; HttpOnly; ${attrs.join("; ")}`,
      // CSRF cookie is readable by the page's JS (double-submit);
      // the session cookie above stays HttpOnly.
      `${CSRF_COOKIE}=${csrfToken}; ${attrs.join("; ")}`,
    ];
  }

  private clearCookieHeaders(): string[] {
    const attrs = [
      "Path=/",
      `SameSite=${this.config.cookieSameSite}`,
      "Max-Age=0",
      ...(this.config.cookieSecure ? ["Secure"] : []),
    ];
    return [
      `${SESSION_COOKIE}=; HttpOnly; ${attrs.join("; ")}`,
      `${CSRF_COOKIE}=; ${attrs.join("; ")}`,
    ];
  }

  private createSession(userId: string): { token: string; csrfToken: string } {
    const token = newToken();
    const csrfToken = newToken();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO sessions (id, user_id, csrf_token_hash, created_at, expires_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        hashToken(token),
        userId,
        hashToken(csrfToken),
        now,
        isoAfterDays(this.config.sessionTtlDays),
        now,
      );
    return { token, csrfToken };
  }

  /** Resolve the session cookie to a viewer, or null. Expired,
   *  revoked and deleted-user sessions are invalid. */
  private authenticate(req: IncomingMessage): Viewer | null {
    const token = this.cookies(req).get(SESSION_COOKIE);
    if (!token) return null;
    const session = this.db
      .prepare("SELECT * FROM sessions WHERE id = ?")
      .get(hashToken(token)) as unknown as SessionRow | undefined;
    if (!session || session.revoked_at || session.expires_at <= nowIso()) return null;
    const user = this.db
      .prepare("SELECT * FROM users WHERE id = ?")
      .get(session.user_id) as unknown as UserRow | undefined;
    if (!user || user.status === "deleted" || user.deleted_at) return null;
    if (Date.now() - Date.parse(session.last_seen_at) > 60 * 60 * 1000) {
      this.db
        .prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?")
        .run(nowIso(), session.id);
    }
    return { user, session };
  }

  private requireViewer(req: IncomingMessage): Viewer {
    const viewer = this.authenticate(req);
    if (!viewer) throw new ApiError(401, "unauthorized", "login required");
    return viewer;
  }

  /** State-changing authenticated requests must present the CSRF
   *  token (header) matching the hash stored for the session. */
  private requireCsrf(req: IncomingMessage, viewer: Viewer): void {
    const presented = req.headers["x-csrf-token"];
    if (
      typeof presented !== "string" ||
      !tokenHashEquals(viewer.session.csrf_token_hash, presented)
    ) {
      throw new ApiError(403, "csrf_failed", "missing or invalid CSRF token");
    }
  }

  private publicUser(user: UserRow): Record<string, unknown> {
    return {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      email: user.email,
      role: user.role,
      status: user.status,
      createdAt: user.created_at,
    };
  }

  /* ------------------------- auth routes ------------------------- */

  private checkLoginRateLimit(usernameLower: string, ip: string): void {
    const since = new Date(
      Date.now() - this.config.loginWindowMinutes * 60 * 1000,
    ).toISOString();
    const byUser = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM login_attempts
         WHERE username_lower = ? AND succeeded = 0 AND attempted_at > ?`,
      )
      .get(usernameLower, since) as unknown as { n: number };
    const byIp = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM login_attempts
         WHERE ip = ? AND succeeded = 0 AND attempted_at > ?`,
      )
      .get(ip, since) as unknown as { n: number };
    if (
      byUser.n >= this.config.loginMaxFailures ||
      byIp.n >= this.config.loginIpMaxFailures
    ) {
      throw new ApiError(
        429,
        "too_many_login_attempts",
        "too many failed login attempts; try again later",
      );
    }
  }

  private recordLoginAttempt(usernameLower: string, ip: string, ok: boolean): void {
    const since = new Date(
      Date.now() - this.config.loginWindowMinutes * 60 * 1000,
    ).toISOString();
    this.db.prepare("DELETE FROM login_attempts WHERE attempted_at <= ?").run(since);
    this.db
      .prepare(
        "INSERT INTO login_attempts (username_lower, ip, succeeded, attempted_at) VALUES (?, ?, ?, ?)",
      )
      .run(usernameLower, ip, ok ? 1 : 0, nowIso());
    if (ok) {
      this.db
        .prepare("DELETE FROM login_attempts WHERE username_lower = ? AND succeeded = 0")
        .run(usernameLower);
    }
  }

  private async handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = asObject(await this.readJson(req, 64 * 1024));
    const username = reqString(body, "username", 32);
    validateUsername(username);
    const password = reqString(body, "password", 1024);
    if (password.length < this.config.passwordMinLength) {
      throw badRequest(
        "weak_password",
        `password must be at least ${this.config.passwordMinLength} characters`,
      );
    }
    const email = optString(body, "email", 254) ?? null;
    if (email) validateEmail(email);
    const displayName = optString(body, "displayName", 100) ?? null;

    let inviteId: string | null = null;
    if (this.config.registrationMode === "invite") {
      const code = body.inviteCode;
      if (typeof code !== "string" || code === "") {
        throw badRequest("invite_required", "an invite code is required to register");
      }
      const invite = this.db
        .prepare("SELECT * FROM invites WHERE code_hash = ?")
        .get(hashToken(code)) as unknown as
        | { id: string; used_by: string | null; revoked_at: string | null; expires_at: string | null }
        | undefined;
      if (!invite) throw badRequest("invite_invalid", "invite code is invalid");
      if (invite.revoked_at) throw badRequest("invite_revoked", "invite code was revoked");
      if (invite.used_by) throw badRequest("invite_used", "invite code was already used");
      if (invite.expires_at && invite.expires_at <= nowIso()) {
        throw badRequest("invite_expired", "invite code has expired");
      }
      inviteId = invite.id;
    }

    const passwordHash = await hashPassword(password);
    const now = nowIso();
    const userId = newId();
    // Consume the invite and create the user atomically; the invite
    // is re-checked inside the transaction so it cannot be spent twice.
    transaction(this.db, () => {
      if (inviteId) {
        const fresh = this.db
          .prepare("SELECT used_by, revoked_at FROM invites WHERE id = ?")
          .get(inviteId) as unknown as { used_by: string | null; revoked_at: string | null };
        if (fresh.used_by || fresh.revoked_at) {
          throw badRequest("invite_used", "invite code was already used");
        }
      }
      try {
        this.db
          .prepare(
            `INSERT INTO users (id, username, username_lower, display_name, email,
               password_hash, role, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'user', 'active', ?, ?)`,
          )
          .run(userId, username, username.toLowerCase(), displayName, email, passwordHash, now, now);
      } catch (err) {
        if (String(err).includes("UNIQUE")) {
          throw new ApiError(409, "username_taken", "username is already taken");
        }
        throw err;
      }
      if (inviteId) {
        this.db
          .prepare("UPDATE invites SET used_by = ?, used_at = ? WHERE id = ?")
          .run(userId, now, inviteId);
      }
    });
    const user = this.db
      .prepare("SELECT * FROM users WHERE id = ?")
      .get(userId) as unknown as UserRow;
    const session = this.createSession(userId);
    this.sendJson(
      res,
      201,
      { user: this.publicUser(user), csrfToken: session.csrfToken },
      { "set-cookie": this.cookieHeaders(session.token, session.csrfToken) },
    );
  }

  private async handleLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = asObject(await this.readJson(req, 64 * 1024));
    const username = reqString(body, "username", 32);
    const password = reqString(body, "password", 1024);
    const usernameLower = username.toLowerCase();
    const ip = this.clientIp(req);
    this.checkLoginRateLimit(usernameLower, ip);
    const user = this.db
      .prepare("SELECT * FROM users WHERE username_lower = ?")
      .get(usernameLower) as unknown as UserRow | undefined;
    const usable = user && user.status !== "deleted" && !user.deleted_at;
    // Verify against a dummy hash for unknown users so response
    // timing does not reveal whether the username exists.
    const ok = await verifyPassword(
      password,
      usable ? user.password_hash : await getDummyHash(),
    );
    this.recordLoginAttempt(usernameLower, ip, Boolean(ok && usable));
    if (!ok || !usable) {
      throw new ApiError(401, "invalid_credentials", "username or password is incorrect");
    }
    if (needsRehash(user.password_hash)) {
      this.db
        .prepare("UPDATE users SET password_hash = ? WHERE id = ?")
        .run(await hashPassword(password), user.id);
    }
    const session = this.createSession(user.id);
    this.sendJson(
      res,
      200,
      { user: this.publicUser(user), csrfToken: session.csrfToken },
      { "set-cookie": this.cookieHeaders(session.token, session.csrfToken) },
    );
  }

  private handleLogout(req: IncomingMessage, res: ServerResponse): void {
    const viewer = this.requireViewer(req);
    this.requireCsrf(req, viewer);
    this.db
      .prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?")
      .run(nowIso(), viewer.session.id);
    this.sendJson(res, 200, { ok: true }, { "set-cookie": this.clearCookieHeaders() });
  }

  private handleMe(req: IncomingMessage, res: ServerResponse): void {
    const viewer = this.requireViewer(req);
    this.sendJson(res, 200, {
      user: this.publicUser(viewer.user),
      // Posting policy for UI affordances; the server re-enforces it
      // on every write regardless of what the UI shows.
      postingPolicy: {
        derivativePublicAllowed: this.config.derivativePublicAllowed,
        derivativeWorkKinds: [...DERIVATIVE_WORK_KINDS],
      },
    });
  }

  private async handlePatchMe(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const viewer = this.requireViewer(req);
    this.requireCsrf(req, viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    if (
      body.username !== undefined &&
      body.username !== viewer.user.username
    ) {
      throw badRequest("username_immutable", "username cannot be changed");
    }
    let displayName = viewer.user.display_name;
    let email = viewer.user.email;
    if ("displayName" in body) {
      displayName =
        body.displayName === null ? null : (optString(body, "displayName", 100) ?? null);
    }
    if ("email" in body) {
      email = body.email === null ? null : (optString(body, "email", 254) ?? null);
      if (email) validateEmail(email);
    }
    this.db
      .prepare("UPDATE users SET display_name = ?, email = ?, updated_at = ? WHERE id = ?")
      .run(displayName, email, nowIso(), viewer.user.id);
    const user = this.db
      .prepare("SELECT * FROM users WHERE id = ?")
      .get(viewer.user.id) as unknown as UserRow;
    this.sendJson(res, 200, { user: this.publicUser(user) });
  }

  private async handleChangePassword(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const viewer = this.requireViewer(req);
    this.requireCsrf(req, viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    const current = reqString(body, "currentPassword", 1024);
    const next = reqString(body, "newPassword", 1024);
    if (next.length < this.config.passwordMinLength) {
      throw badRequest(
        "weak_password",
        `password must be at least ${this.config.passwordMinLength} characters`,
      );
    }
    if (!(await verifyPassword(current, viewer.user.password_hash))) {
      throw new ApiError(401, "invalid_credentials", "current password is incorrect");
    }
    const passwordHash = await hashPassword(next);
    transaction(this.db, () => {
      this.db
        .prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
        .run(passwordHash, nowIso(), viewer.user.id);
      // Revoke every existing session, then issue a fresh one below.
      this.db
        .prepare(
          "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
        )
        .run(nowIso(), viewer.user.id);
    });
    const session = this.createSession(viewer.user.id);
    this.sendJson(
      res,
      200,
      { ok: true, csrfToken: session.csrfToken },
      { "set-cookie": this.cookieHeaders(session.token, session.csrfToken) },
    );
  }

  /* ------------------- admin invite routes (T2 part) ------------------- */
  /* Full admin operations (hide/suspend/claims) are T6; invite issue
   * and revocation live here because registration depends on them. */

  private requireAdmin(req: IncomingMessage): Viewer {
    const viewer = this.requireViewer(req);
    if (viewer.user.role !== "admin") {
      throw new ApiError(403, "forbidden", "admin role required");
    }
    return viewer;
  }

  private async handleCreateInvite(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const viewer = this.requireAdmin(req);
    this.requireCsrf(req, viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    let expiresInDays: number | null = this.config.inviteTtlDays;
    if (body.expiresInDays !== undefined) {
      if (
        typeof body.expiresInDays !== "number" ||
        !Number.isInteger(body.expiresInDays) ||
        body.expiresInDays < 0
      ) {
        throw badRequest("validation_failed", "expiresInDays must be a non-negative integer");
      }
      expiresInDays = body.expiresInDays;
    }
    const reason = optString(body, "reason", 500) ?? "invite issued by admin";
    const invite = transaction(this.db, () => {
      const issued = issueInvite(this.db, viewer.user.id, expiresInDays);
      recordAdminAction(this.db, viewer.user.id, "create_invite", "invite", issued.id, reason);
      return issued;
    });
    // The plaintext code is shown exactly once, in this response.
    this.sendJson(res, 201, {
      id: invite.id,
      code: invite.code,
      expiresAt: invite.expiresAt,
    });
  }

  private handleListInvites(req: IncomingMessage, res: ServerResponse): void {
    this.requireAdmin(req);
    const rows = this.db
      .prepare(
        `SELECT i.id, i.created_at, i.expires_at, i.used_at, i.revoked_at,
                cu.username AS created_by_username,
                uu.username AS used_by_username
         FROM invites i
         LEFT JOIN users cu ON cu.id = i.created_by
         LEFT JOIN users uu ON uu.id = i.used_by
         ORDER BY i.created_at DESC LIMIT 200`,
      )
      .all() as unknown as Array<Record<string, unknown>>;
    const now = nowIso();
    this.sendJson(res, 200, {
      invites: rows.map((r) => ({
        id: r.id,
        createdBy: r.created_by_username,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        usedBy: r.used_by_username,
        usedAt: r.used_at,
        revokedAt: r.revoked_at,
        status: r.revoked_at
          ? "revoked"
          : r.used_at
            ? "used"
            : r.expires_at && String(r.expires_at) <= now
              ? "expired"
              : "active",
      })),
    });
  }

  private async handleRevokeInvite(
    req: IncomingMessage,
    res: ServerResponse,
    inviteId: string,
  ): Promise<void> {
    const viewer = this.requireAdmin(req);
    this.requireCsrf(req, viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    const reason = reqString(body, "reason", 500);
    const invite = this.db
      .prepare("SELECT * FROM invites WHERE id = ?")
      .get(inviteId) as unknown as
      | { id: string; used_by: string | null; revoked_at: string | null }
      | undefined;
    if (!invite) throw notFound("invite not found");
    if (invite.used_by) throw new ApiError(409, "invite_used", "invite was already used");
    if (invite.revoked_at) {
      throw new ApiError(409, "invite_revoked", "invite was already revoked");
    }
    transaction(this.db, () => {
      this.db
        .prepare("UPDATE invites SET revoked_at = ? WHERE id = ?")
        .run(nowIso(), inviteId);
      recordAdminAction(this.db, viewer.user.id, "revoke_invite", "invite", inviteId, reason);
    });
    this.sendJson(res, 200, { ok: true });
  }

  /* ------------------------- project routes ------------------------- */

  private projectSelect(): string {
    return `SELECT p.*, ou.username AS owner_username,
              ou.display_name AS owner_display_name,
              pv.license_id AS latest_license_id,
              pv.version_number AS latest_version_number,
              d.license_id AS draft_license_id
            FROM projects p
            JOIN users ou ON ou.id = p.owner_id
            LEFT JOIN project_versions pv ON pv.id = p.latest_version_id
            LEFT JOIN project_drafts d ON d.project_id = p.id`;
  }

  private getProjectRow(id: string): ProjectRow | undefined {
    return this.db
      .prepare(`${this.projectSelect()} WHERE p.id = ?`)
      .get(id) as unknown as ProjectRow | undefined;
  }

  private serializeProject(
    row: ProjectRow,
    viewer: Viewer | null,
  ): Record<string, unknown> {
    const isOwner = viewer?.user.id === row.owner_id;
    const isAdmin = viewer?.user.role === "admin";
    const out: Record<string, unknown> = {
      id: row.id,
      title: row.title,
      description: row.description,
      formatId: row.format_id,
      visibility: row.visibility,
      workKind: row.work_kind,
      // True when the ear-copy policy bars this work from public
      // visibility (plan D initial stage). A pre-existing public
      // derivative work is suppressed for non-owners (see
      // projectForView) until the owner narrows visibility or the
      // policy is relaxed; its stored visibility is not rewritten.
      publicVisibilityRestricted:
        !this.config.derivativePublicAllowed &&
        isDerivativeWorkKind(row.work_kind),
      derivativePublicAllowed: this.config.derivativePublicAllowed,
      sourceDownloadEnabled: row.source_download_enabled === 1,
      artifactDownloadEnabled:
        row.artifact_download_enabled === null
          ? null
          : row.artifact_download_enabled === 1,
      // Non-owners see the published version's license; the draft
      // license choice is the owner's until publication (T4).
      licenseId: isOwner || isAdmin ? row.draft_license_id : row.latest_license_id,
      owner: { username: row.owner_username, displayName: row.owner_display_name },
      latestVersionId: row.latest_version_id,
      latestVersionNumber: row.latest_version_number,
      publishedAt: row.published_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    if (isOwner || isAdmin) {
      out.moderationState = row.moderation_state;
      out.deletedAt = row.deleted_at;
      out.isOwner = isOwner;
    }
    return out;
  }

  /** Unlisted token from header (preferred) or ?token= (PHASE4_API). */
  private unlistedToken(req: IncomingMessage, url: URL): string | null {
    return (
      (typeof req.headers["x-unlisted-token"] === "string"
        ? req.headers["x-unlisted-token"]
        : null) ?? url.searchParams.get("token")
    );
  }

  /**
   * View access per PHASE4_API §4. Anything the viewer may not see is
   * a 404, including admin-hidden and deleted projects (owner sees
   * admin-hidden state; deleted is gone for everyone but admins).
   * Non-owners additionally need a published version: visibility is
   * the intended audience and only takes effect at publish (A8), so
   * unpublished metadata is not visible either.
   */
  private projectForView(
    id: string,
    viewer: Viewer | null,
    unlistedToken: string | null,
  ): ProjectRow {
    const row = this.getProjectRow(id);
    if (!row) throw notFound("project not found");
    const isOwner = viewer?.user.id === row.owner_id;
    const isAdmin = viewer?.user.role === "admin";
    if (row.deleted_at && !isAdmin) throw notFound("project not found");
    if (isOwner || isAdmin) return row;
    if (row.moderation_state !== "normal") throw notFound("project not found");
    if (!row.published_at || !row.latest_version_id) {
      throw notFound("project not found");
    }
    // Pre-existing public derivative work under the restricted
    // ear-copy policy: treated as not publicly exposed (404, same
    // as private) without rewriting the owner's stored visibility,
    // so relaxing the policy restores it. Owner/admin returned above.
    if (this.publicExposureRestricted(row)) {
      throw notFound("project not found");
    }
    if (row.visibility === "public") return row;
    if (
      row.visibility === "unlisted" &&
      unlistedToken &&
      row.unlisted_token_hash &&
      tokenHashEquals(row.unlisted_token_hash, unlistedToken)
    ) {
      return row;
    }
    throw notFound("project not found");
  }

  /**
   * Content access (version/source/artifacts/trace/audio): view
   * access plus, for admin-deleted works, admin-only. The owner of
   * an admin-hidden work keeps access to their own content (state
   * display, PHASE4_API §4); after admin deletion the owner sees
   * only the project metadata/state (provisional, undecided in the
   * design — see PHASE4_T4_T6_NOTES.md).
   */
  private projectForContent(
    id: string,
    viewer: Viewer | null,
    unlistedToken: string | null,
  ): ProjectRow {
    const row = this.projectForView(id, viewer, unlistedToken);
    if (
      row.moderation_state === "deleted_by_admin" &&
      viewer?.user.role !== "admin"
    ) {
      throw notFound("project not found");
    }
    return row;
  }

  /** Owner-only access for edits/drafts. Non-owners (including
   *  admins) get 404 so existence is not leaked. */
  private projectForOwner(id: string, viewer: Viewer): ProjectRow {
    const row = this.getProjectRow(id);
    if (!row || row.deleted_at || row.owner_id !== viewer.user.id) {
      throw notFound("project not found");
    }
    return row;
  }

  private requireNotSuspended(viewer: Viewer): void {
    if (viewer.user.status === "posting_suspended") {
      throw new ApiError(
        403,
        "posting_suspended",
        "posting is suspended for this account",
      );
    }
  }

  private requireDraftEditAllowed(viewer: Viewer): void {
    if (
      viewer.user.status === "posting_suspended" &&
      this.config.suspendedDraftEdit === "deny"
    ) {
      throw new ApiError(
        403,
        "posting_suspended",
        "posting is suspended for this account",
      );
    }
  }

  /** Ear-copy policy (plan D initial stage): derivative works
   *  (arrangement/ear_copy) cannot be public. Enforced server-side
   *  on create / patch / publish; read paths additionally suppress
   *  pre-existing public derivative works for non-owners. */
  private assertVisibilityAllowed(workKind: string, visibility: string): void {
    if (
      !this.config.derivativePublicAllowed &&
      visibility === "public" &&
      isDerivativeWorkKind(workKind)
    ) {
      throw new ApiError(
        403,
        "derivative_public_restricted",
        "arrangement/ear_copy works cannot be public under the current " +
          "posting policy; use unlisted or private",
      );
    }
  }

  private publicExposureRestricted(row: ProjectRow): boolean {
    return (
      !this.config.derivativePublicAllowed &&
      row.visibility === "public" &&
      isDerivativeWorkKind(row.work_kind)
    );
  }

  private async handleCreateProject(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const viewer = this.requireViewer(req);
    this.requireCsrf(req, viewer);
    this.requireNotSuspended(viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    const title = reqString(body, "title", 200);
    const description = optString(body, "description", 5000) ?? "";
    const formatId = optString(body, "formatId", 64) ?? "mucom88-muc";
    if (!/^[a-z0-9][a-z0-9-]*$/.test(formatId)) {
      throw badRequest("invalid_format_id", "formatId must be a lowercase slug");
    }
    const visibility = body.visibility ?? "private";
    if (!(VISIBILITIES as readonly unknown[]).includes(visibility)) {
      throw badRequest("invalid_visibility", `visibility must be one of: ${VISIBILITIES.join(", ")}`);
    }
    // Work-kind declaration is mandatory (A12); no silent default.
    if (!(WORK_KINDS as readonly unknown[]).includes(body.workKind)) {
      throw badRequest(
        "invalid_work_kind",
        `workKind is required and must be one of: ${WORK_KINDS.join(", ")}`,
      );
    }
    this.assertVisibilityAllowed(body.workKind as string, visibility as string);
    const licenseId =
      body.licenseId === undefined
        ? "all-rights-reserved"
        : validateLicenseId(body.licenseId);
    const sourceDownloadEnabled =
      body.sourceDownloadEnabled === undefined ? true : body.sourceDownloadEnabled;
    if (typeof sourceDownloadEnabled !== "boolean") {
      throw badRequest("validation_failed", "sourceDownloadEnabled must be a boolean");
    }
    const id = newId();
    const now = nowIso();
    let unlistedToken: string | null = null;
    let unlistedTokenHash: string | null = null;
    if (visibility === "unlisted") {
      unlistedToken = newToken();
      unlistedTokenHash = hashToken(unlistedToken);
    }
    transaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO projects (id, owner_id, title, description, format_id,
             visibility, work_kind, source_download_enabled, unlisted_token_hash,
             created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          viewer.user.id,
          title,
          description,
          formatId,
          visibility as string,
          body.workKind as string,
          sourceDownloadEnabled ? 1 : 0,
          unlistedTokenHash,
          now,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO project_drafts (project_id, source_blob_ref, source_encoding,
             license_id, updated_at) VALUES (?, NULL, 'utf-8', ?, ?)`,
        )
        .run(id, licenseId, now);
    });
    const row = this.getProjectRow(id) as ProjectRow;
    this.sendJson(res, 201, {
      project: this.serializeProject(row, viewer),
      ...(unlistedToken ? { unlistedToken } : {}),
    });
  }

  private pagination(url: URL): { limit: number; offset: number } {
    const limitRaw = Number(url.searchParams.get("limit") ?? 20);
    const offsetRaw = Number(url.searchParams.get("offset") ?? 0);
    const limit =
      Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 20;
    const offset = Number.isInteger(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
    return { limit, offset };
  }

  /** Public list (basic form; search/listing polish is T5). Only
   *  published, public, non-hidden projects are listed. */
  private handleListProjects(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): void {
    const viewer = this.authenticate(req);
    const { limit, offset } = this.pagination(url);
    const q = (url.searchParams.get("q") ?? "").trim();
    const where = [
      "p.visibility = 'public'",
      "p.moderation_state = 'normal'",
      "p.deleted_at IS NULL",
      "p.published_at IS NOT NULL",
      // Ear-copy policy: pre-existing public derivative works are
      // not listed while public derivative posting is restricted.
      ...(this.config.derivativePublicAllowed
        ? []
        : ["p.work_kind NOT IN ('arrangement', 'ear_copy')"]),
    ];
    const params: unknown[] = [];
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(
        "(p.title LIKE ? ESCAPE '\\' OR p.description LIKE ? ESCAPE '\\' OR ou.username LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like);
    }
    const total = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM projects p JOIN users ou ON ou.id = p.owner_id
         WHERE ${where.join(" AND ")}`,
      )
      .get(...(params as never[])) as unknown as { n: number };
    const rows = this.db
      .prepare(
        `${this.projectSelect()} WHERE ${where.join(" AND ")}
         ORDER BY p.published_at DESC, p.created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...([...params, limit, offset] as never[])) as unknown as ProjectRow[];
    this.sendJson(res, 200, {
      projects: rows.map((r) => this.serializeProject(r, viewer)),
      total: total.n,
      limit,
      offset,
    });
  }

  private handleMyProjects(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): void {
    const viewer = this.requireViewer(req);
    const { limit, offset } = this.pagination(url);
    const includeDeleted = url.searchParams.get("includeDeleted") === "1";
    const rows = this.db
      .prepare(
        `${this.projectSelect()}
         WHERE p.owner_id = ? ${includeDeleted ? "" : "AND p.deleted_at IS NULL"}
         ORDER BY p.updated_at DESC LIMIT ? OFFSET ?`,
      )
      .all(viewer.user.id, limit, offset) as unknown as ProjectRow[];
    this.sendJson(res, 200, {
      projects: rows.map((r) => this.serializeProject(r, viewer)),
      limit,
      offset,
    });
  }

  private handleGetProject(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: string,
  ): void {
    const viewer = this.authenticate(req);
    const row = this.projectForView(id, viewer, this.unlistedToken(req, url));
    this.sendJson(res, 200, { project: this.serializeProject(row, viewer) });
  }

  private async handlePatchProject(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    const viewer = this.requireViewer(req);
    this.requireCsrf(req, viewer);
    const row = this.projectForOwner(id, viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    const allowed = new Set([
      "title",
      "description",
      "visibility",
      "workKind",
      "sourceDownloadEnabled",
      "licenseId",
    ]);
    for (const key of Object.keys(body)) {
      if (!allowed.has(key)) {
        throw badRequest("unknown_field", `field is not editable: ${key}`);
      }
    }
    const title = body.title === undefined ? row.title : reqString(body, "title", 200);
    const description =
      body.description === undefined
        ? row.description
        : (optString(body, "description", 5000) ?? "");
    let visibility = row.visibility;
    if (body.visibility !== undefined) {
      if (!(VISIBILITIES as readonly unknown[]).includes(body.visibility)) {
        throw badRequest("invalid_visibility", `visibility must be one of: ${VISIBILITIES.join(", ")}`);
      }
      visibility = body.visibility as string;
      const rank: Record<string, number> = { private: 0, unlisted: 1, public: 2 };
      if (rank[visibility] > rank[row.visibility]) {
        // Widening visibility is a publishing act; suspended users
        // may only narrow it.
        this.requireNotSuspended(viewer);
      }
    }
    let workKind = row.work_kind;
    if (body.workKind !== undefined) {
      if (!(WORK_KINDS as readonly unknown[]).includes(body.workKind)) {
        throw badRequest("invalid_work_kind", `workKind must be one of: ${WORK_KINDS.join(", ")}`);
      }
      workKind = body.workKind as string;
    }
    // Resulting combination must satisfy the ear-copy policy. This
    // also means a pre-existing public derivative work cannot be
    // saved as-is; the owner must narrow visibility (or re-declare
    // as original) in the same update. Narrowing always passes.
    this.assertVisibilityAllowed(workKind, visibility);
    let sourceDownloadEnabled = row.source_download_enabled;
    if (body.sourceDownloadEnabled !== undefined) {
      if (typeof body.sourceDownloadEnabled !== "boolean") {
        throw badRequest("validation_failed", "sourceDownloadEnabled must be a boolean");
      }
      sourceDownloadEnabled = body.sourceDownloadEnabled ? 1 : 0;
    }
    const licenseId =
      body.licenseId === undefined ? null : validateLicenseId(body.licenseId);

    let unlistedToken: string | null = null;
    let unlistedTokenHash = row.unlisted_token_hash;
    if (visibility === "unlisted" && !unlistedTokenHash) {
      unlistedToken = newToken();
      unlistedTokenHash = hashToken(unlistedToken);
    }
    const now = nowIso();
    transaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE projects SET title = ?, description = ?, visibility = ?,
             work_kind = ?, source_download_enabled = ?, unlisted_token_hash = ?,
             updated_at = ? WHERE id = ?`,
        )
        .run(
          title,
          description,
          visibility,
          workKind,
          sourceDownloadEnabled,
          unlistedTokenHash,
          now,
          id,
        );
      if (licenseId !== null) {
        this.db
          .prepare(
            "UPDATE project_drafts SET license_id = ?, updated_at = ? WHERE project_id = ?",
          )
          .run(licenseId, now, id);
      }
    });
    const updated = this.getProjectRow(id) as ProjectRow;
    this.sendJson(res, 200, {
      project: this.serializeProject(updated, viewer),
      ...(unlistedToken ? { unlistedToken } : {}),
    });
  }

  private handleDeleteProject(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): void {
    const viewer = this.requireViewer(req);
    this.requireCsrf(req, viewer);
    this.projectForOwner(id, viewer);
    const now = nowIso();
    const purgeAfter = isoAfterDays(this.config.deleteRetentionDays);
    this.db
      .prepare(
        "UPDATE projects SET deleted_at = ?, purge_after = ?, updated_at = ? WHERE id = ?",
      )
      .run(now, purgeAfter, now, id);
    this.sendJson(res, 200, { ok: true, deletedAt: now, purgeAfter });
  }

  private handleRotateUnlistedToken(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): void {
    const viewer = this.requireViewer(req);
    this.requireCsrf(req, viewer);
    this.projectForOwner(id, viewer);
    this.requireNotSuspended(viewer);
    const token = newToken();
    this.db
      .prepare(
        "UPDATE projects SET unlisted_token_hash = ?, updated_at = ? WHERE id = ?",
      )
      .run(hashToken(token), nowIso(), id);
    // Plaintext shown once; the previous token stops working now.
    this.sendJson(res, 200, { unlistedToken: token });
  }

  /* ------------------------- draft routes ------------------------- */

  private draftFiles(projectId: string): Array<Record<string, unknown>> {
    const rows = this.db
      .prepare(
        `SELECT relative_path, size_bytes, content_hash, detected_type, updated_at
         FROM draft_files WHERE project_id = ? ORDER BY relative_path`,
      )
      .all(projectId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      path: r.relative_path,
      sizeBytes: r.size_bytes,
      contentHash: r.content_hash,
      detectedType: r.detected_type,
      updatedAt: r.updated_at,
    }));
  }

  private handleGetDraft(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): void {
    const viewer = this.requireViewer(req);
    this.projectForOwner(id, viewer);
    const draft = this.db
      .prepare("SELECT * FROM project_drafts WHERE project_id = ?")
      .get(id) as unknown as {
      source_blob_ref: string | null;
      source_encoding: string;
      license_id: string;
      updated_at: string;
    };
    const bytes = draft.source_blob_ref
      ? this.blobs.get(draft.source_blob_ref)
      : Buffer.alloc(0);
    this.sendJson(res, 200, {
      draft: {
        projectId: id,
        source: draft.source_encoding === "utf-8" ? bytes.toString("utf8") : null,
        sourceBase64: bytes.toString("base64"),
        sourceEncoding: draft.source_encoding,
        licenseId: draft.license_id,
        updatedAt: draft.updated_at,
        files: this.draftFiles(id),
      },
    });
  }

  private async handlePutDraft(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    const viewer = this.requireViewer(req);
    this.requireCsrf(req, viewer);
    this.projectForOwner(id, viewer);
    this.requireDraftEditAllowed(viewer);
    const maxBody = Math.ceil(this.config.sourceMaxBytes * 1.4) + 64 * 1024;
    const body = asObject(await this.readJson(req, maxBody));
    const licenseId =
      body.licenseId === undefined ? null : validateLicenseId(body.licenseId);

    let bytes: Buffer | null = null;
    let encoding: string | null = null;
    if (body.source !== undefined && body.sourceBase64 !== undefined) {
      throw badRequest("validation_failed", "send either source or sourceBase64, not both");
    }
    if (body.source !== undefined) {
      if (typeof body.source !== "string") {
        throw badRequest("validation_failed", "source must be a string");
      }
      if (
        body.sourceEncoding !== undefined &&
        body.sourceEncoding !== "utf-8"
      ) {
        throw badRequest(
          "validation_failed",
          "source (string) is UTF-8; use sourceBase64 for other encodings",
        );
      }
      bytes = Buffer.from(body.source, "utf8");
      encoding = "utf-8";
    } else if (body.sourceBase64 !== undefined) {
      bytes = decodeBase64(body.sourceBase64, "sourceBase64");
      const rawEncoding = body.sourceEncoding ?? "utf-8";
      if (rawEncoding === "utf-8") encoding = "utf-8";
      else if (rawEncoding === "shift_jis" || rawEncoding === "shift-jis")
        encoding = "shift_jis";
      else {
        throw badRequest(
          "invalid_source_encoding",
          "sourceEncoding must be 'utf-8' or 'shift_jis'",
        );
      }
    }
    if (bytes === null && licenseId === null) {
      throw badRequest("validation_failed", "nothing to update");
    }
    if (bytes !== null && bytes.length > this.config.sourceMaxBytes) {
      throw new ApiError(
        413,
        "source_too_large",
        `source exceeds ${this.config.sourceMaxBytes} bytes`,
      );
    }
    const blob = bytes !== null ? this.blobs.put(bytes) : null;
    const now = nowIso();
    transaction(this.db, () => {
      if (blob && encoding) {
        this.db
          .prepare(
            `UPDATE project_drafts SET source_blob_ref = ?, source_encoding = ?,
               updated_at = ? WHERE project_id = ?`,
          )
          .run(blob.hash, encoding, now, id);
      }
      if (licenseId !== null) {
        this.db
          .prepare(
            "UPDATE project_drafts SET license_id = ?, updated_at = ? WHERE project_id = ?",
          )
          .run(licenseId, now, id);
      }
      this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, id);
    });
    this.handleGetDraft(req, res, id);
  }

  private async handleUploadDraftFile(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    const viewer = this.requireViewer(req);
    this.requireCsrf(req, viewer);
    this.projectForOwner(id, viewer);
    this.requireDraftEditAllowed(viewer);
    const maxBody =
      Math.ceil(this.config.attachmentsTotalMaxBytes * 1.4) + 64 * 1024;
    const body = asObject(await this.readJson(req, maxBody));
    const path = normalizeAttachmentPath(body.path, this.config.attachmentPathMaxDepth);
    const data = decodeBase64(body.contentBase64, "contentBase64");

    const existing = this.db
      .prepare(
        "SELECT relative_path, size_bytes FROM draft_files WHERE project_id = ?",
      )
      .all(id) as unknown as Array<{ relative_path: string; size_bytes: number }>;
    const replaced = existing.find((f) => f.relative_path === path);
    if (!replaced && existing.length + 1 > this.config.attachmentsMaxFiles) {
      throw new ApiError(
        413,
        "too_many_files",
        `at most ${this.config.attachmentsMaxFiles} attachment files`,
      );
    }
    const totalAfter =
      existing.reduce((sum, f) => sum + f.size_bytes, 0) -
      (replaced?.size_bytes ?? 0) +
      data.length;
    if (totalAfter > this.config.attachmentsTotalMaxBytes) {
      throw new ApiError(
        413,
        "attachments_too_large",
        `attachments exceed ${this.config.attachmentsTotalMaxBytes} bytes in total`,
      );
    }
    const blob = this.blobs.put(data);
    const detectedType = detectType(data);
    const now = nowIso();
    transaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO draft_files (id, project_id, relative_path, blob_ref,
             size_bytes, content_hash, detected_type, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id, relative_path) DO UPDATE SET
             blob_ref = excluded.blob_ref, size_bytes = excluded.size_bytes,
             content_hash = excluded.content_hash,
             detected_type = excluded.detected_type,
             updated_at = excluded.updated_at`,
        )
        .run(newId(), id, path, blob.hash, data.length, blob.hash, detectedType, now);
      this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, id);
    });
    this.sendJson(res, replaced ? 200 : 201, {
      file: {
        path,
        sizeBytes: data.length,
        contentHash: blob.hash,
        detectedType,
        updatedAt: now,
      },
    });
  }

  private handleGetDraftFile(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
    rawPath: string,
  ): void {
    const viewer = this.requireViewer(req);
    this.projectForOwner(id, viewer);
    const path = normalizeAttachmentPath(rawPath, this.config.attachmentPathMaxDepth);
    const file = this.db
      .prepare(
        "SELECT * FROM draft_files WHERE project_id = ? AND relative_path = ?",
      )
      .get(id, path) as unknown as
      | { blob_ref: string; detected_type: string | null; size_bytes: number }
      | undefined;
    if (!file) throw notFound("file not found");
    const data = this.blobs.get(file.blob_ref);
    const basename = path.split("/").pop() ?? "file";
    const safeName = basename.replace(/["\r\n]/g, "_");
    res.writeHead(200, {
      "content-type": file.detected_type ?? "application/octet-stream",
      "content-length": data.length,
      "content-disposition": `attachment; filename="${safeName}"`,
      "x-content-type-options": "nosniff",
    });
    res.end(data);
  }

  private handleDeleteDraftFile(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
    rawPath: string,
  ): void {
    const viewer = this.requireViewer(req);
    this.requireCsrf(req, viewer);
    this.projectForOwner(id, viewer);
    this.requireDraftEditAllowed(viewer);
    const path = normalizeAttachmentPath(rawPath, this.config.attachmentPathMaxDepth);
    const result = this.db
      .prepare("DELETE FROM draft_files WHERE project_id = ? AND relative_path = ?")
      .run(id, path);
    if (Number(result.changes) === 0) throw notFound("file not found");
    this.db
      .prepare("UPDATE projects SET updated_at = ? WHERE id = ?")
      .run(nowIso(), id);
    this.sendJson(res, 200, { ok: true });
  }

  /* ------------------- compile jobs + publish (T4) ------------------- */

  /** Validate/normalize compile options. Unknown options are an
   *  error, never silently ignored (Adapter contract). */
  private parseCompileOptions(body: Record<string, unknown>): CompileOptions {
    const raw = body.options;
    if (raw === undefined) return { ...DEFAULT_COMPILE_OPTIONS };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw badRequest("invalid_options", "options must be an object");
    }
    const options = raw as Record<string, unknown>;
    for (const key of Object.keys(options)) {
      if (key !== "vgmLoopCount") {
        throw badRequest("unknown_option", `unknown compile option: ${key}`);
      }
    }
    const loop = options.vgmLoopCount ?? DEFAULT_COMPILE_OPTIONS.vgmLoopCount;
    if (!Number.isInteger(loop) || (loop as number) < 1 || (loop as number) > 16) {
      throw badRequest(
        "invalid_options",
        "options.vgmLoopCount must be an integer between 1 and 16",
      );
    }
    return { vgmLoopCount: loop as number };
  }

  private draftSnapshot(projectId: string): {
    sourceBlobRef: string;
    sourceEncoding: string;
    licenseId: string;
    manifest: DependencyEntry[];
  } {
    const draft = this.db
      .prepare("SELECT * FROM project_drafts WHERE project_id = ?")
      .get(projectId) as unknown as {
      source_blob_ref: string | null;
      source_encoding: string;
      license_id: string;
    };
    if (!draft.source_blob_ref) {
      throw new ApiError(422, "draft_empty", "draft has no source to compile");
    }
    const files = this.db
      .prepare(
        `SELECT relative_path, content_hash, size_bytes, detected_type
         FROM draft_files WHERE project_id = ? ORDER BY relative_path`,
      )
      .all(projectId) as unknown as Array<Record<string, unknown>>;
    return {
      sourceBlobRef: draft.source_blob_ref,
      sourceEncoding: draft.source_encoding,
      licenseId: draft.license_id,
      manifest: files.map((f) => ({
        path: String(f.relative_path),
        contentHash: String(f.content_hash),
        sizeBytes: Number(f.size_bytes),
        detectedType: (f.detected_type as string | null) ?? null,
      })),
    };
  }

  /** Enqueue a draft-compile or publish job with an immutable input
   *  snapshot (source blob + dependency manifest + options), so the
   *  job compiles exactly what was requested. */
  private enqueueJob(input: {
    project: ProjectRow;
    requestedBy: string;
    requestedIp: string;
    purpose: "draft" | "publish";
    options: CompileOptions;
    publishVisibility?: string | null;
    publishUnlistedTokenHash?: string | null;
    licenseId?: string | null;
    changelog?: string | null;
  }): JobRow {
    if (input.project.format_id !== SUPPORTED_FORMAT_ID) {
      throw new ApiError(
        422,
        "unsupported_format",
        `format "${input.project.format_id}" has no registered backend yet`,
      );
    }
    const snapshot = this.draftSnapshot(input.project.id);
    const id = newId();
    const now = nowIso();
    const manifestHash = dependencyManifestHash(snapshot.manifest);
    transaction(this.db, () => {
      // S3 limits inside the enqueue transaction: queue cap first
      // (a full queue must not consume rate tokens), then rate.
      this.assertQueueCapacity();
      this.consumeCompileRateLimitTx(input.requestedBy, input.requestedIp);
      this.db
        .prepare(
          `INSERT INTO compile_jobs (id, draft_project_id, requested_by, status,
             dependency_manifest_hash, options_hash, queued_at, purpose, format_id,
             source_blob_ref, source_encoding, dependency_manifest, options_json,
             publish_visibility, publish_unlisted_token_hash, license_id, changelog,
             requested_ip)
           VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.project.id,
          input.requestedBy,
          manifestHash,
          compileOptionsHash(input.options),
          now,
          input.purpose,
          input.project.format_id,
          snapshot.sourceBlobRef,
          snapshot.sourceEncoding,
          JSON.stringify(snapshot.manifest),
          JSON.stringify(input.options),
          input.publishVisibility ?? null,
          input.publishUnlistedTokenHash ?? null,
          input.licenseId ?? snapshot.licenseId,
          input.changelog ?? null,
          input.requestedIp,
        );
      this.db
        .prepare(
          "UPDATE project_drafts SET last_compile_job_id = ? WHERE project_id = ?",
        )
        .run(id, input.project.id);
    });
    this.logEvent("info", "job_enqueued", {
      jobId: id,
      purpose: input.purpose,
      projectId: input.project.id,
    });
    // App role only enqueues; a worker process claims the job.
    if (this.config.role !== "app") this.kickWorker();
    return this.getJobRow(id) as JobRow;
  }

  private getJobRow(id: string): JobRow | undefined {
    return this.db
      .prepare("SELECT * FROM compile_jobs WHERE id = ?")
      .get(id) as unknown as JobRow | undefined;
  }

  /** Claim queued jobs up to compileConcurrency (default 1). The
   *  conditional UPDATE makes concurrent workers safe: exactly one
   *  claim wins. Never runs in the app role. */
  private kickWorker(): void {
    if (this.closed || this.config.role === "app") return;
    while (this.activeJobs < this.config.compileConcurrency) {
      const next = this.db
        .prepare(
          `SELECT id FROM compile_jobs WHERE status = 'queued'
           ORDER BY queued_at, id LIMIT 1`,
        )
        .get() as unknown as { id: string } | undefined;
      if (!next) return;
      const claimed = this.db
        .prepare(
          `UPDATE compile_jobs SET status = 'running', started_at = ?
           WHERE id = ? AND status = 'queued'`,
        )
        .run(nowIso(), next.id);
      if (Number(claimed.changes) === 0) continue;
      this.activeJobs++;
      this.activeJobIds.add(next.id);
      const startedMs = Date.now();
      const run = this.executeJob(next.id)
        .catch((err) => {
          // executeJob records failures itself; this is a last resort
          // so a worker bug cannot wedge the queue silently.
          this.logEvent("error", "worker_crash", {
            jobId: next.id,
            message: err instanceof Error ? err.message : String(err),
          });
          try {
            this.finishJob(next.id, "failed", "worker-crash", [
              {
                severity: "error",
                code: "worker-crash",
                message: "compile worker failed unexpectedly",
                sourceLocation: null,
              },
            ]);
          } catch {
            /* DB already closed */
          }
        })
        .finally(() => {
          this.activeJobs--;
          this.activeJobIds.delete(next.id);
          try {
            const finished = this.getJobRow(next.id);
            if (finished) {
              this.logEvent("info", "job_completed", {
                jobId: finished.id,
                purpose: finished.purpose,
                status: finished.status,
                errorCode: finished.error_code,
                backendId: finished.backend_id,
                backendVersion: finished.backend_version,
                durationMs: Date.now() - startedMs,
              });
            }
            this.writeHeartbeat();
          } catch {
            /* DB closing */
          }
          this.kickWorker();
        });
      this.track(run);
    }
  }

  /**
   * Wait for a job to reach a terminal state by DB polling, so it
   * works when another process (worker role) executes the job.
   * In the app role the wait is bounded by jobWaitTimeoutMs: on
   * timeout the caller gets 503 + Retry-After with the job snapshot
   * to poll via GET /compile-jobs/:id (the job itself keeps
   * running/queued; publish still completes in the worker). The
   * all role keeps the Phase 4 unbounded wait.
   */
  private async waitForJob(
    id: string,
    timeoutMs: number = this.config.jobWaitTimeoutMs,
  ): Promise<JobRow> {
    const deadline =
      this.config.role === "app"
        ? Date.now() + timeoutMs
        : Number.POSITIVE_INFINITY;
    for (;;) {
      const row = this.getJobRow(id);
      if (!row) throw notFound("compile job not found");
      if (["succeeded", "failed", "cancelled"].includes(row.status)) return row;
      if (Date.now() >= deadline) {
        throw new ApiError(
          503,
          "compile_job_timeout",
          "compile job is still queued or running in the worker; poll the job for completion",
          { job: this.serializeJob(row) },
          { "retry-after": String(Math.max(1, this.config.queueRetryAfterSeconds)) },
        );
      }
      await new Promise((resolvePromise) =>
        setTimeout(resolvePromise, this.config.jobPollIntervalMs),
      );
    }
  }

  private finishJob(
    id: string,
    status: "succeeded" | "failed" | "cancelled",
    errorCode: string | null,
    diagnostics: Diagnostic[],
    extra: { sourceHash?: string } = {},
  ): void {
    this.db
      .prepare(
        `UPDATE compile_jobs SET status = ?, error_code = ?, diagnostics = ?,
           backend_id = ?, backend_version = ?,
           source_hash = COALESCE(?, source_hash), finished_at = ?
         WHERE id = ?`,
      )
      .run(
        status,
        errorCode,
        JSON.stringify(diagnostics),
        this.adapter.id,
        this.adapter.version,
        extra.sourceHash ?? null,
        nowIso(),
        id,
      );
  }

  private decodeSource(bytes: Buffer, encoding: string): string {
    if (encoding === "shift_jis") return decodeShiftJis(bytes);
    // Fatal UTF-8: invalid bytes are a diagnostic, not replacement
    // characters silently compiled (sourceHash must match content).
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }

  private compileInputFor(
    formatId: string,
    source: string,
    encoding: string,
    manifest: DependencyEntry[],
    options: CompileOptions,
    outputKinds: ArtifactKind[],
  ): MucomCompileInput {
    const fileContents: Record<string, Uint8Array> = {};
    for (const entry of manifest) {
      fileContents[entry.contentHash] = this.blobs.get(entry.contentHash);
    }
    return {
      formatId,
      source,
      sourceEncoding: encoding === "shift_jis" ? "shift-jis" : "utf-8",
      files: manifest.map((e) => ({ path: e.path, contentRef: e.contentHash })),
      fileContents,
      options: { ...options },
      outputKinds,
    };
  }

  /** Read + validate one adapter artifact file, then remove the
   *  adapter's output directory. Broken artifacts (empty, bad
   *  header, trace/sourceHash mismatch) are rejected here so they
   *  are never stored or published (A5). */
  private async readArtifact(
    result: CompileResult,
    kind: ArtifactKind,
  ): Promise<{ data: Buffer; mediaType: string; filename: string } | null> {
    const descriptor = result.artifacts.find((a) => a.kind === kind);
    if (!descriptor) return null;
    const path = join(this.compileTmpDir, descriptor.storageRef);
    const data = await readFile(path);
    if (data.length === 0 || data.length !== descriptor.sizeBytes) return null;
    if (data.length > this.config.artifactMaxBytes) return null;
    if (kind === "vgm") {
      if (
        data.length < 0x24 ||
        data.toString("ascii", 0, 4) !== "Vgm " ||
        data.readUInt32LE(0x18) === 0
      ) {
        return null;
      }
    }
    if (kind === "wav" && !parseWavHeader(data)) return null;
    if (kind === "trace") {
      try {
        const trace = JSON.parse(data.toString("utf8")) as {
          sourceHash?: unknown;
        };
        // Hash guard (04 §6): a trace is only valid for its source.
        if (trace.sourceHash !== result.sourceHash) return null;
      } catch {
        return null;
      }
    }
    return { data, mediaType: descriptor.mediaType, filename: descriptor.filename };
  }

  private async cleanupArtifacts(result: CompileResult): Promise<void> {
    const dirs = new Set(
      result.artifacts.map((a) =>
        join(this.compileTmpDir, a.storageRef.split("/")[0]),
      ),
    );
    for (const dir of dirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async executeJob(jobId: string): Promise<void> {
    const job = this.getJobRow(jobId);
    if (!job) return;
    if (job.purpose === "wav") {
      await this.executeWavJob(job);
      return;
    }
    if (job.purpose === "preview") {
      await this.executePreviewJob(job);
      return;
    }
    if (!job.draft_project_id || !job.source_blob_ref) return;
    const project = this.getProjectRow(job.draft_project_id);
    if (!project || project.deleted_at) {
      this.finishJob(jobId, "cancelled", "project-deleted", [
        {
          severity: "error",
          code: "project-deleted",
          message: "project was deleted before the compile ran",
          sourceLocation: null,
        },
      ]);
      return;
    }
    const manifest = JSON.parse(
      job.dependency_manifest ?? "[]",
    ) as DependencyEntry[];
    const options = JSON.parse(
      job.options_json ?? JSON.stringify(DEFAULT_COMPILE_OPTIONS),
    ) as CompileOptions;
    const encoding = job.source_encoding ?? "utf-8";

    let source: string;
    try {
      source = this.decodeSource(this.blobs.get(job.source_blob_ref), encoding);
    } catch {
      this.finishJob(jobId, "failed", "invalid-input", [
        {
          severity: "error",
          code: "invalid-input",
          message: `source is not valid ${encoding}`,
          sourceLocation: null,
        },
      ]);
      return;
    }
    const sourceHash = sha256Hex(source);

    // Main compile: MUB + trace must succeed for publish (A8).
    // VGM is attempted separately below because a known upstream
    // defect (single ADPCM entry, PHASE0 §9.2) makes VGM generation
    // fail for otherwise valid songs; that must not block publishing
    // a playable work, and the broken VGM must not be stored (A5).
    const main = await this.runAdapterCompile(
      this.compileInputFor(
        job.format_id ?? SUPPORTED_FORMAT_ID,
        source,
        encoding,
        manifest,
        options,
        ["mub", "trace"],
      ),
    );
    const diagnostics: Diagnostic[] = [...main.diagnostics];
    try {
      if (main.status === "error" || main.sourceHash !== sourceHash) {
        const firstError = diagnostics.find((d) => d.severity === "error");
        this.finishJob(
          jobId,
          "failed",
          firstError?.code ?? "compile-error",
          diagnostics.length > 0
            ? diagnostics
            : [
                {
                  severity: "error",
                  code: "compile-error",
                  message: "compilation failed",
                  sourceLocation: null,
                },
              ],
          { sourceHash },
        );
        return;
      }
      const mub = await this.readArtifact(main, "mub");
      const traceArtifact = await this.readArtifact(main, "trace");
      if (!mub || !traceArtifact || !main.trace) {
        this.finishJob(
          jobId,
          "failed",
          "compile-error",
          [
            ...diagnostics,
            {
              severity: "error",
              code: "compile-error",
              message: "compilation produced no valid MUB/trace artifact",
              sourceLocation: null,
            },
          ],
          { sourceHash },
        );
        return;
      }

      // Best-effort VGM (see above): failure is a warning diagnostic
      // and no artifact row, never a broken stored file.
      let vgm: { data: Buffer; mediaType: string; filename: string } | null =
        null;
      const vgmResult = await this.runAdapterCompile(
        this.compileInputFor(
          job.format_id ?? SUPPORTED_FORMAT_ID,
          source,
          encoding,
          manifest,
          options,
          ["vgm"],
        ),
      );
      try {
        if (vgmResult.status !== "error") {
          vgm = await this.readArtifact(vgmResult, "vgm");
        }
        if (!vgm) {
          const codes = vgmResult.diagnostics
            .filter((d) => d.severity === "error")
            .map((d) => d.code ?? "compile-error")
            .join(", ");
          diagnostics.push({
            severity: "warning",
            code: "artifact-unavailable",
            message:
              "VGM artifact could not be generated for this song " +
              `(known mucomDotNET limitation, e.g. a single ADPCM sample); ` +
              `no VGM is stored or published${codes ? ` (${codes})` : ""}`,
            sourceLocation: null,
          });
        }
      } finally {
        await this.cleanupArtifacts(vgmResult);
      }

      // Re-check state that may have changed while compiling.
      const freshProject = this.getProjectRow(job.draft_project_id);
      if (!freshProject || freshProject.deleted_at) {
        this.finishJob(jobId, "cancelled", "project-deleted", diagnostics, {
          sourceHash,
        });
        return;
      }
      if (job.purpose === "publish") {
        const owner = this.db
          .prepare("SELECT status FROM users WHERE id = ?")
          .get(freshProject.owner_id) as unknown as { status: string };
        if (owner.status === "posting_suspended") {
          this.finishJob(
            jobId,
            "failed",
            "posting-suspended",
            [
              ...diagnostics,
              {
                severity: "error",
                code: "posting-suspended",
                message: "posting is suspended for this account",
                sourceLocation: null,
              },
            ],
            { sourceHash },
          );
          return;
        }
        if (freshProject.moderation_state === "deleted_by_admin") {
          this.finishJob(jobId, "failed", "moderation-deleted", diagnostics, {
            sourceHash,
          });
          return;
        }
      }

      const mubBlob = this.blobs.put(mub.data);
      const traceBlob = this.blobs.put(traceArtifact.data);
      const vgmBlob = vgm ? this.blobs.put(vgm.data) : null;
      const manifestHash =
        job.dependency_manifest_hash ?? dependencyManifestHash(manifest);
      const now = nowIso();

      transaction(this.db, () => {
        const insertArtifact = (
          kind: string,
          mediaType: string,
          filename: string,
          blobHash: string,
          sizeBytes: number,
        ) => {
          this.db
            .prepare(
              `INSERT INTO artifacts (id, compile_job_id, kind, media_type,
                 filename, blob_ref, size_bytes, metadata)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              newId(),
              jobId,
              kind,
              mediaType,
              filename,
              blobHash,
              sizeBytes,
              JSON.stringify({
                sourceHash,
                backendId: main.backend.id,
                backendVersion: main.backend.version,
                dependencyManifestHash: manifestHash,
                optionsHash: compileOptionsHash(options),
              }),
            );
        };
        insertArtifact("mub", mub.mediaType, mub.filename, mubBlob.hash, mub.data.length);
        if (vgm && vgmBlob) {
          insertArtifact("vgm", vgm.mediaType, vgm.filename, vgmBlob.hash, vgm.data.length);
        }
        insertArtifact(
          "trace",
          traceArtifact.mediaType,
          traceArtifact.filename,
          traceBlob.hash,
          traceArtifact.data.length,
        );
        this.db
          .prepare(
            `INSERT INTO trace_documents (id, compile_job_id, source_hash,
               sample_rate, duration_samples, events_blob_ref, precision)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            newId(),
            jobId,
            main.trace!.sourceHash,
            main.trace!.sampleRate,
            main.trace!.durationSamples,
            traceBlob.hash,
            main.trace!.precision,
          );

        if (job.purpose === "publish") {
          // Idempotent: a re-run after crash recovery must not
          // create a second version for the same job.
          const existing = this.db
            .prepare(
              "SELECT id FROM project_versions WHERE compile_job_id = ?",
            )
            .get(jobId) as unknown as { id: string } | undefined;
          if (!existing) {
            const maxRow = this.db
              .prepare(
                `SELECT COALESCE(MAX(version_number), 0) AS n
                 FROM project_versions WHERE project_id = ?`,
              )
              .get(job.draft_project_id) as unknown as { n: number };
            const versionId = newId();
            this.db
              .prepare(
                `INSERT INTO project_versions (id, project_id, version_number,
                   source_blob_ref, source_hash, source_encoding,
                   dependency_manifest, dependency_manifest_hash, license_id,
                   backend_id, backend_version, compile_status, changelog,
                   created_at, compile_job_id, options_json, options_hash)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, ?, ?)`,
              )
              .run(
                versionId,
                job.draft_project_id,
                maxRow.n + 1,
                job.source_blob_ref,
                sourceHash,
                encoding,
                JSON.stringify(manifest),
                manifestHash,
                job.license_id ?? "all-rights-reserved",
                main.backend.id,
                main.backend.version,
                job.changelog,
                now,
                jobId,
                JSON.stringify(options),
                compileOptionsHash(options),
              );
            for (const entry of manifest) {
              this.db
                .prepare(
                  `INSERT INTO project_files (id, project_version_id,
                     relative_path, blob_ref, size_bytes, content_hash, detected_type)
                   VALUES (?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                  newId(),
                  versionId,
                  entry.path,
                  entry.contentHash,
                  entry.sizeBytes,
                  entry.contentHash,
                  entry.detectedType,
                );
            }
            let visibility =
              job.publish_visibility ?? freshProject.visibility;
            // The work kind may have changed while the job was
            // queued; never let completion apply a public visibility
            // the ear-copy policy now bars. Fall back to private
            // (safe side); the version itself is still created.
            if (
              !this.config.derivativePublicAllowed &&
              visibility === "public" &&
              isDerivativeWorkKind(freshProject.work_kind)
            ) {
              visibility = "private";
            }
            this.db
              .prepare(
                `UPDATE projects SET latest_version_id = ?,
                   published_at = COALESCE(published_at, ?),
                   visibility = ?,
                   unlisted_token_hash = COALESCE(?, unlisted_token_hash),
                   updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                versionId,
                now,
                visibility,
                job.publish_unlisted_token_hash,
                now,
                job.draft_project_id,
              );
          }
        }
        this.finishJob(jobId, "succeeded", null, diagnostics, { sourceHash });
      });
    } finally {
      await this.cleanupArtifacts(main);
    }
  }

  private serializeJob(job: JobRow): Record<string, unknown> {
    const artifacts = this.db
      .prepare(
        `SELECT kind, media_type, filename, size_bytes FROM artifacts
         WHERE compile_job_id = ? ORDER BY kind`,
      )
      .all(job.id) as unknown as Array<Record<string, unknown>>;
    const version = this.db
      .prepare(
        `SELECT id, version_number FROM project_versions
         WHERE compile_job_id = ?`,
      )
      .get(job.id) as unknown as
      | { id: string; version_number: number }
      | undefined;
    return {
      id: job.id,
      projectId: job.draft_project_id,
      purpose: job.purpose,
      status: job.status,
      backendId: job.backend_id,
      backendVersion: job.backend_version,
      sourceHash: job.source_hash,
      dependencyManifestHash: job.dependency_manifest_hash,
      options: job.options_json ? JSON.parse(job.options_json) : null,
      diagnostics: job.diagnostics ? JSON.parse(job.diagnostics) : [],
      errorCode: job.error_code,
      queuedAt: job.queued_at,
      startedAt: job.started_at,
      finishedAt: job.finished_at,
      artifacts: artifacts.map((a) => ({
        kind: a.kind,
        mediaType: a.media_type,
        filename: a.filename,
        sizeBytes: a.size_bytes,
      })),
      versionId: version?.id ?? job.project_version_id ?? null,
      versionNumber: version?.version_number ?? null,
    };
  }

  private async handleCreateCompileJob(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const viewer = this.requireViewer(req);
    this.requireCsrf(req, viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    const projectId = reqString(body, "projectId", 128);
    // Drafts are owner-only; non-owners (incl. admins) get 404.
    const project = this.projectForOwner(projectId, viewer);
    const options = this.parseCompileOptions(body);
    const job = this.enqueueJob({
      project,
      requestedBy: viewer.user.id,
      requestedIp: this.clientIp(req),
      purpose: "draft",
      options,
    });
    this.sendJson(res, 202, { job: this.serializeJob(job) });
  }

  private handleGetCompileJob(
    req: IncomingMessage,
    res: ServerResponse,
    jobId: string,
  ): void {
    const viewer = this.requireViewer(req);
    const job = this.getJobRow(jobId);
    if (
      !job ||
      (job.requested_by !== viewer.user.id && viewer.user.role !== "admin")
    ) {
      throw notFound("compile job not found");
    }
    this.sendJson(res, 200, { job: this.serializeJob(job) });
  }


  /* ------------- browser preview compile (editor button) ------------- */

  /**
   * POST /api/compile with Phase 4 mounted: the editor preview compile
   * is enqueued as a purpose='preview' job so it works in the app
   * role too (the adapter never runs in the HTTP process). Anonymous
   * previews stay allowed (the Phase 3 policy) and consume the per-IP
   * compile budget; a logged-in preview additionally requires the
   * CSRF token and consumes the per-user budget. The queue cap is the
   * same as for draft/publish/WAV jobs. Waits for the job like
   * publish does; on wait timeout answers 202 + job id to poll via
   * GET /api/compile/:jobId.
   */
  async handlePreviewCompile(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (this.config.role === "worker") {
      throw new ApiError(
        503,
        "worker_role_no_http",
        "this process runs in the worker role and serves no HTTP API",
      );
    }
    const viewer = this.authenticate(req);
    if (viewer) this.requireCsrf(req, viewer);
    const maxBody =
      Math.ceil(
        (this.config.sourceMaxBytes + this.config.attachmentsTotalMaxBytes) *
          1.4,
      ) +
      64 * 1024;
    const body = asObject(await this.readJson(req, maxBody));
    for (const key of Object.keys(body)) {
      if (key !== "source" && key !== "files") {
        throw badRequest("unknown_field", `field is not accepted: ${key}`);
      }
    }
    if (typeof body.source !== "string") {
      throw badRequest("invalid_source", "source (string) is required");
    }
    const sourceBytes = Buffer.from(body.source, "utf8");
    if (sourceBytes.length > this.config.sourceMaxBytes) {
      throw new ApiError(
        413,
        "source_too_large",
        `source exceeds ${this.config.sourceMaxBytes} bytes`,
      );
    }
    const rawFiles = body.files === undefined ? [] : body.files;
    if (!Array.isArray(rawFiles)) {
      throw badRequest("invalid_files", "files must be an array");
    }
    if (rawFiles.length > this.config.attachmentsMaxFiles) {
      throw new ApiError(
        413,
        "too_many_files",
        `at most ${this.config.attachmentsMaxFiles} attachment files`,
      );
    }
    const seenPaths = new Set<string>();
    const attachments: Array<{ path: string; data: Buffer }> = [];
    let attachmentsTotal = 0;
    for (const [i, entry] of rawFiles.entries()) {
      const file = asObject(entry);
      const path = normalizeAttachmentPath(
        file.path,
        this.config.attachmentPathMaxDepth,
      );
      if (seenPaths.has(path)) {
        throw badRequest("duplicate_path", `duplicate attachment path: ${path}`);
      }
      seenPaths.add(path);
      const data = decodeBase64(file.contentBase64, `files[${i}].contentBase64`);
      attachmentsTotal += data.length;
      if (attachmentsTotal > this.config.attachmentsTotalMaxBytes) {
        throw new ApiError(
          413,
          "attachments_too_large",
          `attachments exceed ${this.config.attachmentsTotalMaxBytes} bytes in total`,
        );
      }
      attachments.push({ path, data });
    }
    // Store the immutable input snapshot as blobs (same model as draft
    // compile jobs). If the enqueue below is rejected by the queue cap
    // or rate limit, the blobs are unreferenced and blob GC reclaims
    // them after the grace period.
    const sourceBlob = this.blobs.put(sourceBytes);
    const manifest: DependencyEntry[] = attachments.map((f) => {
      const blob = this.blobs.put(f.data);
      return {
        path: f.path,
        contentHash: blob.hash,
        sizeBytes: f.data.length,
        detectedType: detectType(f.data),
      };
    });
    const options: CompileOptions = { ...DEFAULT_COMPILE_OPTIONS };
    const id = newId();
    const now = nowIso();
    transaction(this.db, () => {
      // Same S3 limits as every other compile job, inside the enqueue
      // transaction: queue cap first, then rate tokens.
      this.assertQueueCapacity();
      this.consumeCompileRateLimitTx(
        viewer?.user.id ?? null,
        this.clientIp(req),
      );
      this.db
        .prepare(
          `INSERT INTO compile_jobs (id, draft_project_id, project_version_id,
             requested_by, status, dependency_manifest_hash, options_hash,
             queued_at, purpose, format_id, source_blob_ref, source_encoding,
             dependency_manifest, options_json, requested_ip)
           VALUES (?, NULL, NULL, ?, 'queued', ?, ?, ?, 'preview', ?, ?, 'utf-8',
             ?, ?, ?)`,
        )
        .run(
          id,
          viewer?.user.id ?? null,
          dependencyManifestHash(manifest),
          compileOptionsHash(options),
          now,
          SUPPORTED_FORMAT_ID,
          sourceBlob.hash,
          JSON.stringify(manifest),
          JSON.stringify(options),
          this.clientIp(req),
        );
    });
    this.logEvent("info", "job_enqueued", { jobId: id, purpose: "preview" });
    if (this.config.role !== "app") this.kickWorker();
    try {
      const finished = await this.waitForJob(id);
      this.sendJson(res, 200, this.previewResult(finished));
    } catch (err) {
      if (err instanceof ApiError && err.code === "compile_job_timeout") {
        // Still queued/running in the worker: the editor polls
        // GET /api/compile/:jobId instead of treating this as failure.
        this.sendJson(res, 202, {
          job: { id, status: this.getJobRow(id)?.status ?? "queued" },
        });
        return;
      }
      throw err;
    }
  }

  /** Preview job lookup with the result/artifact access rule: a
   *  logged-in requester's preview is visible only to them (or an
   *  admin); an anonymous preview is a capability URL — knowing the
   *  unguessable job id is the credential, like an unlisted token. */
  private previewJobForRequest(req: IncomingMessage, jobId: string): JobRow {
    if (this.config.role === "worker") {
      throw new ApiError(
        503,
        "worker_role_no_http",
        "this process runs in the worker role and serves no HTTP API",
      );
    }
    const job = this.getJobRow(jobId);
    if (!job || job.purpose !== "preview") {
      throw notFound("preview compile job not found");
    }
    if (job.requested_by !== null) {
      const viewer = this.authenticate(req);
      if (
        !viewer ||
        (viewer.user.id !== job.requested_by && viewer.user.role !== "admin")
      ) {
        throw notFound("preview compile job not found");
      }
    }
    return job;
  }

  /** GET /api/compile/:jobId — poll a preview job that outlived the
   *  POST wait. 202 while queued/running, else the CompileResult
   *  shape the editor consumes. */
  handlePreviewCompileResult(
    req: IncomingMessage,
    res: ServerResponse,
    jobId: string,
  ): void {
    const job = this.previewJobForRequest(req, jobId);
    if (job.status === "queued" || job.status === "running") {
      this.sendJson(res, 202, { job: { id: job.id, status: job.status } });
      return;
    }
    this.sendJson(res, 200, this.previewResult(job));
  }

  /** GET /api/compile/:jobId/artifacts/:kind — preview artifact
   *  download/playback (WAV is streamed with Range support). */
  handlePreviewArtifact(
    req: IncomingMessage,
    res: ServerResponse,
    jobId: string,
    kind: string,
  ): void {
    const job = this.previewJobForRequest(req, jobId);
    const artifact = this.db
      .prepare(
        `SELECT kind, media_type, filename, blob_ref FROM artifacts
         WHERE compile_job_id = ? AND kind = ?`,
      )
      .get(job.id, kind) as unknown as
      | { kind: string; media_type: string | null; filename: string | null; blob_ref: string }
      | undefined;
    if (!artifact) throw notFound("preview artifact not found");
    this.sendBlobFile(
      req,
      res,
      artifact.blob_ref,
      artifact.media_type ?? "application/octet-stream",
      kind === "wav" ? "inline" : "attachment",
      this.safeDownloadName(artifact.filename ?? "", `main.${kind}`),
    );
  }

  /** CompileResult-shaped view of a finished preview job, matching
   *  what the Phase 3 editor consumed from the direct compile. A
   *  compile error is a result (status "error" + diagnostics), not an
   *  HTTP error, so the editor can show the diagnostics. */
  private previewResult(job: JobRow): Record<string, unknown> {
    const diagnostics = (
      job.diagnostics ? JSON.parse(job.diagnostics) : []
    ) as Diagnostic[];
    const artifacts = this.db
      .prepare(
        `SELECT kind, media_type, filename, size_bytes, blob_ref
         FROM artifacts WHERE compile_job_id = ? ORDER BY kind`,
      )
      .all(job.id) as unknown as Array<Record<string, unknown>>;
    let trace: unknown = null;
    const traceRow = artifacts.find((a) => a.kind === "trace");
    if (traceRow) {
      try {
        const parsed = JSON.parse(
          this.blobs.get(String(traceRow.blob_ref)).toString("utf8"),
        ) as { sourceHash?: unknown };
        // Hash guard (04 §6): never hand out a trace for another source.
        if (parsed.sourceHash === job.source_hash) trace = parsed;
      } catch {
        trace = null;
      }
    }
    const status =
      job.status === "succeeded"
        ? diagnostics.some((d) => d.severity === "warning")
          ? "warning"
          : "success"
        : "error";
    return {
      jobId: job.id,
      jobStatus: job.status,
      status,
      diagnostics,
      artifacts: artifacts.map((a) => ({
        kind: a.kind,
        mediaType: a.media_type,
        filename: a.filename,
        sizeBytes: a.size_bytes,
        url: `/api/compile/${job.id}/artifacts/${a.kind}`,
      })),
      trace,
      sourceHash: job.source_hash,
      backend: {
        id: job.backend_id ?? this.adapter.id,
        version: job.backend_version ?? this.adapter.version,
      },
    };
  }

  /** Execute a purpose='preview' job (worker/all): compile the input
   *  snapshot to MUB + trace + WAV, with VGM best-effort like draft
   *  compile (a broken VGM must not fail an otherwise playable
   *  preview). Artifacts are stored as blobs so the app process can
   *  serve them after the worker finishes. */
  private async executePreviewJob(job: JobRow): Promise<void> {
    if (!job.source_blob_ref) {
      this.finishJob(job.id, "failed", "invalid-input", [
        {
          severity: "error",
          code: "invalid-input",
          message: "preview job has no source snapshot",
          sourceLocation: null,
        },
      ]);
      return;
    }
    const manifest = JSON.parse(
      job.dependency_manifest ?? "[]",
    ) as DependencyEntry[];
    const options = JSON.parse(
      job.options_json ?? JSON.stringify(DEFAULT_COMPILE_OPTIONS),
    ) as CompileOptions;
    const encoding = job.source_encoding ?? "utf-8";
    let source: string;
    try {
      source = this.decodeSource(this.blobs.get(job.source_blob_ref), encoding);
    } catch {
      this.finishJob(job.id, "failed", "invalid-input", [
        {
          severity: "error",
          code: "invalid-input",
          message: `source is not valid ${encoding}`,
          sourceLocation: null,
        },
      ]);
      return;
    }
    const sourceHash = sha256Hex(source);
    const main = await this.runAdapterCompile(
      this.compileInputFor(
        job.format_id ?? SUPPORTED_FORMAT_ID,
        source,
        encoding,
        manifest,
        options,
        ["mub", "trace", "wav"],
      ),
    );
    const diagnostics: Diagnostic[] = [...main.diagnostics];
    try {
      if (main.status === "error" || main.sourceHash !== sourceHash) {
        const firstError = diagnostics.find((d) => d.severity === "error");
        this.finishJob(
          job.id,
          "failed",
          firstError?.code ?? "compile-error",
          diagnostics.length > 0
            ? diagnostics
            : [
                {
                  severity: "error",
                  code: "compile-error",
                  message: "compilation failed",
                  sourceLocation: null,
                },
              ],
          { sourceHash },
        );
        return;
      }
      const stored: Array<{
        kind: ArtifactKind;
        data: Buffer;
        mediaType: string;
        filename: string;
      }> = [];
      for (const kind of ["mub", "trace", "wav"] as const) {
        const artifact = await this.readArtifact(main, kind);
        if (!artifact) {
          this.finishJob(
            job.id,
            "failed",
            "compile-error",
            [
              ...diagnostics,
              {
                severity: "error",
                code: "compile-error",
                message: `compilation produced no valid ${kind} artifact`,
                sourceLocation: null,
              },
            ],
            { sourceHash },
          );
          return;
        }
        stored.push({ kind, ...artifact });
      }
      if (!main.trace) {
        this.finishJob(job.id, "failed", "compile-error", diagnostics, {
          sourceHash,
        });
        return;
      }
      // Best-effort VGM, same policy as draft compile.
      const vgmResult = await this.runAdapterCompile(
        this.compileInputFor(
          job.format_id ?? SUPPORTED_FORMAT_ID,
          source,
          encoding,
          manifest,
          options,
          ["vgm"],
        ),
      );
      try {
        const vgm =
          vgmResult.status !== "error"
            ? await this.readArtifact(vgmResult, "vgm")
            : null;
        if (vgm) {
          stored.push({ kind: "vgm", ...vgm });
        } else {
          diagnostics.push({
            severity: "warning",
            code: "artifact-unavailable",
            message:
              "VGM artifact could not be generated for this song " +
              "(known mucomDotNET limitation, e.g. a single ADPCM sample); " +
              "the preview itself is unaffected",
            sourceLocation: null,
          });
        }
      } finally {
        await this.cleanupArtifacts(vgmResult);
      }
      const manifestHash =
        job.dependency_manifest_hash ?? dependencyManifestHash(manifest);
      transaction(this.db, () => {
        for (const artifact of stored) {
          const blob = this.blobs.put(artifact.data);
          this.db
            .prepare(
              `INSERT INTO artifacts (id, compile_job_id, kind, media_type,
                 filename, blob_ref, size_bytes, metadata)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              newId(),
              job.id,
              artifact.kind,
              artifact.mediaType,
              artifact.filename,
              blob.hash,
              artifact.data.length,
              JSON.stringify({
                sourceHash,
                backendId: main.backend.id,
                backendVersion: main.backend.version,
                dependencyManifestHash: manifestHash,
                optionsHash: compileOptionsHash(options),
              }),
            );
          if (artifact.kind === "trace") {
            this.db
              .prepare(
                `INSERT INTO trace_documents (id, compile_job_id, source_hash,
                   sample_rate, duration_samples, events_blob_ref, precision)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                newId(),
                job.id,
                main.trace!.sourceHash,
                main.trace!.sampleRate,
                main.trace!.durationSamples,
                blob.hash,
                main.trace!.precision,
              );
          }
        }
        this.finishJob(job.id, "succeeded", null, diagnostics, { sourceHash });
      });
    } finally {
      await this.cleanupArtifacts(main);
    }
  }

  private handleBackends(res: ServerResponse): void {
    this.sendJson(res, 200, {
      backends: [
        {
          id: this.adapter.id,
          version: this.adapter.version,
          formats: this.adapter.supportedFormats(),
          capabilities: this.adapter.capabilities(),
        },
      ],
    });
  }

  private handleFormats(res: ServerResponse): void {
    this.sendJson(res, 200, {
      formats: this.adapter
        .supportedFormats()
        .map((f) => ({ ...f, backendId: this.adapter.id })),
    });
  }

  /**
   * Publish (A8/A10): compile the current draft snapshot; only on
   * success is an immutable version created and the intended
   * visibility applied. By default the request waits for the job and
   * returns 201 with the version, or 422 with diagnostics and no
   * version/visibility change. {wait:false} returns 202 + job to
   * poll (provisional API shape, design does not fix it).
   */
  private async handlePublish(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    const viewer = this.requireViewer(req);
    this.requireCsrf(req, viewer);
    const project = this.projectForOwner(id, viewer);
    this.requireNotSuspended(viewer);
    if (project.moderation_state === "deleted_by_admin") {
      throw new ApiError(
        409,
        "moderation_deleted",
        "this project was deleted by an administrator",
      );
    }
    const body = asObject(await this.readJson(req, 64 * 1024));
    const allowed = new Set(["visibility", "changelog", "licenseId", "options", "wait"]);
    for (const key of Object.keys(body)) {
      if (!allowed.has(key)) {
        throw badRequest("unknown_field", `field is not accepted: ${key}`);
      }
    }
    let visibility: string | null = null;
    if (body.visibility !== undefined) {
      if (!(VISIBILITIES as readonly unknown[]).includes(body.visibility)) {
        throw badRequest(
          "invalid_visibility",
          `visibility must be one of: ${VISIBILITIES.join(", ")}`,
        );
      }
      visibility = body.visibility as string;
    }
    const changelog =
      body.changelog === undefined
        ? null
        : (optString(body, "changelog", 2000) ?? null);
    const licenseId =
      body.licenseId === undefined ? null : validateLicenseId(body.licenseId);
    const options = this.parseCompileOptions(body);
    const wait = body.wait === undefined ? true : body.wait;
    if (typeof wait !== "boolean") {
      throw badRequest("validation_failed", "wait must be a boolean");
    }
    const inProgress = this.db
      .prepare(
        `SELECT id FROM compile_jobs WHERE draft_project_id = ?
           AND purpose = 'publish' AND status IN ('queued', 'running')`,
      )
      .get(id) as unknown as { id: string } | undefined;
    if (inProgress) {
      throw new ApiError(
        409,
        "publish_in_progress",
        "a publish job is already queued or running for this project",
        { jobId: inProgress.id },
      );
    }
    // Unlisted token: keep the existing one if there is one (owner
    // can rotate); otherwise issue now so the plaintext can be
    // returned once, and store only its hash on the job.
    const targetVisibility = visibility ?? project.visibility;
    this.assertVisibilityAllowed(project.work_kind, targetVisibility);
    let unlistedToken: string | null = null;
    let unlistedTokenHash: string | null = null;
    if (targetVisibility === "unlisted" && !project.unlisted_token_hash) {
      unlistedToken = newToken();
      unlistedTokenHash = hashToken(unlistedToken);
    }
    if (licenseId !== null) {
      this.db
        .prepare(
          "UPDATE project_drafts SET license_id = ?, updated_at = ? WHERE project_id = ?",
        )
        .run(licenseId, nowIso(), id);
    }
    const job = this.enqueueJob({
      project,
      requestedBy: viewer.user.id,
      requestedIp: this.clientIp(req),
      purpose: "publish",
      options,
      publishVisibility: visibility,
      publishUnlistedTokenHash: unlistedTokenHash,
      licenseId,
      changelog,
    });
    if (!wait) {
      this.sendJson(res, 202, {
        job: this.serializeJob(this.getJobRow(job.id) as JobRow),
        ...(unlistedToken ? { unlistedToken } : {}),
      });
      return;
    }
    const finished = await this.waitForJob(job.id);
    if (finished.status !== "succeeded") {
      throw new ApiError(
        422,
        finished.error_code ?? "compile_failed",
        "compilation failed; the work was not published",
        { job: this.serializeJob(finished) },
      );
    }
    const updated = this.getProjectRow(id) as ProjectRow;
    const version = this.db
      .prepare("SELECT * FROM project_versions WHERE compile_job_id = ?")
      .get(job.id) as unknown as VersionRow;
    this.sendJson(res, 201, {
      project: this.serializeProject(updated, viewer),
      version: this.serializeVersion(version),
      job: this.serializeJob(finished),
      ...(unlistedToken ? { unlistedToken } : {}),
    });
  }

  /* ------------------- versions / artifacts (T4) ------------------- */

  private serializeVersion(
    row: VersionRow,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      id: row.id,
      projectId: row.project_id,
      versionNumber: row.version_number,
      sourceHash: row.source_hash,
      sourceEncoding: row.source_encoding,
      dependencyManifestHash: row.dependency_manifest_hash,
      licenseId: row.license_id,
      backendId: row.backend_id,
      backendVersion: row.backend_version,
      compileStatus: row.compile_status,
      changelog: row.changelog,
      options: row.options_json ? JSON.parse(row.options_json) : null,
      createdAt: row.created_at,
      ...extra,
    };
  }

  private versionFiles(versionId: string): DependencyEntry[] {
    const rows = this.db
      .prepare(
        `SELECT relative_path, content_hash, size_bytes, detected_type
         FROM project_files WHERE project_version_id = ? ORDER BY relative_path`,
      )
      .all(versionId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      path: String(r.relative_path),
      contentHash: String(r.content_hash),
      sizeBytes: Number(r.size_bytes),
      detectedType: (r.detected_type as string | null) ?? null,
    }));
  }

  /** Resolve project (content gate) + version number, else 404. */
  private versionForContent(
    req: IncomingMessage,
    url: URL,
    projectId: string,
    versionNumberRaw: string,
  ): { project: ProjectRow; version: VersionRow; viewer: Viewer | null } {
    const viewer = this.authenticate(req);
    const project = this.projectForContent(
      projectId,
      viewer,
      this.unlistedToken(req, url),
    );
    const versionNumber = Number(versionNumberRaw);
    if (!Number.isInteger(versionNumber) || versionNumber < 1) {
      throw notFound("version not found");
    }
    const version = this.db
      .prepare(
        `SELECT * FROM project_versions
         WHERE project_id = ? AND version_number = ?`,
      )
      .get(projectId, versionNumber) as unknown as VersionRow | undefined;
    if (!version) throw notFound("version not found");
    return { project, version, viewer };
  }

  /**
   * Download gate (viewing / download / reuse separation, A7):
   * source viewing, trace and audio playback follow visibility;
   * downloads additionally require source_download_enabled for
   * non-owners. Artifact download following the same setting is
   * provisional — separating it is undecided (A7), the reserved
   * artifact_download_enabled column is not used yet. Reuse rights
   * are the version's license, not this gate.
   */
  private requireDownloadAllowed(
    project: ProjectRow,
    viewer: Viewer | null,
  ): void {
    const isOwner = viewer?.user.id === project.owner_id;
    const isAdmin = viewer?.user.role === "admin";
    if (!isOwner && !isAdmin && project.source_download_enabled !== 1) {
      throw new ApiError(
        403,
        "download_disabled",
        "downloads are disabled for this work by its owner",
      );
    }
  }

  private handleListVersions(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: string,
  ): void {
    const viewer = this.authenticate(req);
    this.projectForContent(id, viewer, this.unlistedToken(req, url));
    const rows = this.db
      .prepare(
        `SELECT * FROM project_versions WHERE project_id = ?
         ORDER BY version_number DESC`,
      )
      .all(id) as unknown as VersionRow[];
    this.sendJson(res, 200, {
      versions: rows.map((r) => this.serializeVersion(r)),
    });
  }

  private handleGetVersion(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: string,
    n: string,
  ): void {
    const { project, version, viewer } = this.versionForContent(req, url, id, n);
    this.sendJson(res, 200, {
      project: this.serializeProject(project, viewer),
      version: this.serializeVersion(version, {
        files: this.versionFiles(version.id),
        artifacts: this.artifactList(project, version, viewer),
      }),
    });
  }

  /** Source viewing (trace display). Independent of download setting. */
  private handleVersionSource(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: string,
    n: string,
  ): void {
    const { version } = this.versionForContent(req, url, id, n);
    const bytes = this.blobs.get(version.source_blob_ref);
    let source: string | null = null;
    try {
      source = this.decodeSource(bytes, version.source_encoding);
    } catch {
      source = null;
    }
    this.sendJson(res, 200, {
      versionNumber: version.version_number,
      source,
      sourceBase64: bytes.toString("base64"),
      sourceEncoding: version.source_encoding,
      sourceHash: version.source_hash,
      licenseId: version.license_id,
      files: this.versionFiles(version.id),
    });
  }

  private safeDownloadName(name: string, fallback: string): string {
    const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "");
    return cleaned && cleaned !== "_" ? cleaned : fallback;
  }

  private sendBytes(
    res: ServerResponse,
    data: Buffer,
    contentType: string,
    filename: string,
  ): void {
    res.writeHead(200, {
      "content-type": contentType,
      "content-length": data.length,
      "content-disposition": `attachment; filename="${filename}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-cache",
    });
    res.end(data);
  }

  /** Stream a blob file, honoring a single Range request (audio
   *  seeking). Authorization has already happened before this. */
  private sendBlobFile(
    req: IncomingMessage,
    res: ServerResponse,
    blobHash: string,
    contentType: string,
    disposition: "inline" | "attachment",
    filename: string,
    extraHeaders: Record<string, string> = {},
  ): void {
    const path = this.blobs.pathFor(blobHash);
    if (!existsSync(path)) {
      throw new ApiError(500, "blob_missing", "stored file is missing");
    }
    const size = statSync(path).size;
    const headers: Record<string, string> = {
      "content-type": contentType,
      "content-disposition": `${disposition}; filename="${filename}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-cache",
      "accept-ranges": "bytes",
      ...extraHeaders,
    };
    const range = req.headers.range;
    const match =
      typeof range === "string" ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
    if (match && (match[1] !== "" || match[2] !== "")) {
      let start: number;
      let end: number;
      if (match[1] === "") {
        const suffix = Number(match[2]);
        start = Math.max(0, size - suffix);
        end = size - 1;
      } else {
        start = Number(match[1]);
        end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
      }
      if (start > end || start >= size) {
        res.writeHead(416, { "content-range": `bytes */${size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...headers,
        "content-length": String(end - start + 1),
        "content-range": `bytes ${start}-${end}/${size}`,
      });
      createReadStream(path, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...headers, "content-length": String(size) });
    createReadStream(path).pipe(res);
  }

  /**
   * Source download: original source bytes, plus attachments.
   * Format is undecided in the design; provisional: a plain .muc
   * when there are no attachments, otherwise a zip containing
   * main.muc and the attachment relative paths.
   */
  private handleVersionSourceDownload(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: string,
    n: string,
  ): void {
    const { project, version, viewer } = this.versionForContent(req, url, id, n);
    this.requireDownloadAllowed(project, viewer);
    const sourceBytes = this.blobs.get(version.source_blob_ref);
    const files = this.versionFiles(version.id);
    if (files.length === 0) {
      this.sendBytes(res, sourceBytes, "text/plain; charset=utf-8", "main.muc");
      return;
    }
    const zip = buildZip([
      { path: "main.muc", data: sourceBytes },
      ...files.map((f) => ({ path: f.path, data: this.blobs.get(f.contentHash) })),
    ]);
    const name = this.safeDownloadName(
      `${project.title}-v${version.version_number}`,
      `project-${project.id.slice(0, 8)}-v${version.version_number}`,
    );
    this.sendBytes(res, zip, "application/zip", `${name}.zip`);
  }

  private storedArtifacts(version: VersionRow): Array<Record<string, unknown>> {
    if (!version.compile_job_id) return [];
    return this.db
      .prepare(
        `SELECT kind, media_type, filename, blob_ref, size_bytes, metadata
         FROM artifacts WHERE compile_job_id = ? ORDER BY kind`,
      )
      .all(version.compile_job_id) as unknown as Array<Record<string, unknown>>;
  }

  private wavCacheKeyFor(version: VersionRow): {
    cacheKey: string;
    options: CompileOptions;
    optionsHash: string;
    manifestHash: string;
  } {
    const options = (
      version.options_json
        ? JSON.parse(version.options_json)
        : { ...DEFAULT_COMPILE_OPTIONS }
    ) as CompileOptions;
    const optionsHash = version.options_hash ?? compileOptionsHash(options);
    const manifestHash =
      version.dependency_manifest_hash ??
      dependencyManifestHash(this.versionFiles(version.id));
    return {
      options,
      optionsHash,
      manifestHash,
      cacheKey: artifactCacheKey({
        sourceHash: version.source_hash,
        dependencyManifestHash: manifestHash,
        backendId: this.adapter.id,
        // The rendering backend's current version: after a backend
        // upgrade the render may differ, so it must not hit the old
        // cache entry.
        backendVersion: this.adapter.version,
        optionsHash,
        outputKind: "wav",
        outputFormat: WAV_OUTPUT_FORMAT,
      }),
    };
  }

  private artifactList(
    project: ProjectRow,
    version: VersionRow,
    viewer: Viewer | null,
  ): Array<Record<string, unknown>> {
    const isOwner = viewer?.user.id === project.owner_id;
    const isAdmin = viewer?.user.role === "admin";
    const downloadEnabled =
      isOwner || isAdmin || project.source_download_enabled === 1;
    const out: Array<Record<string, unknown>> = this.storedArtifacts(version).map(
      (a) => ({
        kind: a.kind,
        mediaType: a.media_type,
        filename: a.filename,
        sizeBytes: a.size_bytes,
        available: true,
        downloadEnabled,
        generation: a.metadata ? JSON.parse(String(a.metadata)) : null,
      }),
    );
    const { cacheKey } = this.wavCacheKeyFor(version);
    const cached = this.db
      .prepare(
        "SELECT size_bytes FROM artifact_cache WHERE cache_key = ?",
      )
      .get(cacheKey) as unknown as { size_bytes: number } | undefined;
    out.push({
      kind: "wav",
      mediaType: "audio/wav",
      filename: "main.wav",
      sizeBytes: cached?.size_bytes ?? null,
      available: true,
      cached: Boolean(cached),
      onDemand: true,
      downloadEnabled,
      generation: {
        sourceHash: version.source_hash,
        backendId: this.adapter.id,
        backendVersion: this.adapter.version,
        outputFormat: WAV_OUTPUT_FORMAT,
      },
    });
    return out;
  }

  private handleVersionArtifacts(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: string,
    n: string,
  ): void {
    const { project, version, viewer } = this.versionForContent(req, url, id, n);
    this.sendJson(res, 200, {
      artifacts: this.artifactList(project, version, viewer),
    });
  }

  private cachedWav(cacheKey: string): WavRender | null {
    const cached = this.db
      .prepare("SELECT * FROM artifact_cache WHERE cache_key = ?")
      .get(cacheKey) as unknown as
      | { blob_ref: string; size_bytes: number }
      | undefined;
    if (!cached || !this.blobs.exists(cached.blob_ref)) return null;
    this.db
      .prepare(
        "UPDATE artifact_cache SET last_accessed_at = ? WHERE cache_key = ?",
      )
      .run(nowIso(), cacheKey);
    return {
      cacheKey,
      blobHash: cached.blob_ref,
      sizeBytes: cached.size_bytes,
      cacheHit: true,
    };
  }

  /** Render one WAV via the adapter and store it in artifact_cache
   *  under the composite key (A5). Worker/all roles only; broken or
   *  unexpected-format renders are never cached. Throws ApiError 502
   *  with diagnostics on failure. */
  private async renderWavToCache(version: VersionRow): Promise<WavRender> {
    const { cacheKey, options, optionsHash, manifestHash } =
      this.wavCacheKeyFor(version);
    const source = this.decodeSource(
      this.blobs.get(version.source_blob_ref),
      version.source_encoding,
    );
    const manifest = this.versionFiles(version.id);
    const result = await this.runAdapterCompile(
      this.compileInputFor(
        SUPPORTED_FORMAT_ID,
        source,
        version.source_encoding,
        manifest,
        options,
        ["wav"],
      ),
    );
    try {
      const wav =
        result.status === "error"
          ? null
          : await this.readArtifact(result, "wav");
      const header = wav ? parseWavHeader(wav.data) : null;
      if (
        !wav ||
        !header ||
        header.sampleRate !== 55467 ||
        header.channels !== 2 ||
        header.bitsPerSample !== 16 ||
        result.sourceHash !== version.source_hash
      ) {
        throw new ApiError(
          502,
          "artifact_generation_failed",
          "WAV rendering failed for this version",
          { diagnostics: result.diagnostics },
        );
      }
      const blob = this.blobs.put(wav.data);
      const now = nowIso();
      this.db
        .prepare(
          `INSERT INTO artifact_cache (cache_key, source_hash,
             dependency_manifest_hash, backend_id, backend_version,
             options_hash, output_kind, output_format, blob_ref,
             size_bytes, created_at, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, 'wav', ?, ?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET
             blob_ref = excluded.blob_ref,
             size_bytes = excluded.size_bytes,
             last_accessed_at = excluded.last_accessed_at`,
        )
        .run(
          cacheKey,
          version.source_hash,
          manifestHash,
          this.adapter.id,
          this.adapter.version,
          optionsHash,
          WAV_OUTPUT_FORMAT,
          blob.hash,
          wav.data.length,
          now,
          now,
        );
      return {
        cacheKey,
        blobHash: blob.hash,
        sizeBytes: wav.data.length,
        cacheHit: false,
      };
    } finally {
      await this.cleanupArtifacts(result);
    }
  }

  /** Execute a purpose='wav' job (worker/all): fill artifact_cache
   *  for the job's composite key. Idempotent when the cache was
   *  filled meanwhile. */
  private async executeWavJob(job: JobRow): Promise<void> {
    const version = job.project_version_id
      ? (this.db
          .prepare("SELECT * FROM project_versions WHERE id = ?")
          .get(job.project_version_id) as unknown as VersionRow | undefined)
      : undefined;
    if (!version) {
      this.finishJob(job.id, "failed", "version-not-found", [
        {
          severity: "error",
          code: "version-not-found",
          message: "published version no longer exists",
          sourceLocation: null,
        },
      ]);
      return;
    }
    const { cacheKey } = this.wavCacheKeyFor(version);
    if (job.wav_cache_key && job.wav_cache_key !== cacheKey) {
      // Backend version changed between enqueue and execution: the
      // requested key can no longer be produced by this worker.
      this.finishJob(job.id, "failed", "backend-version-changed", [
        {
          severity: "error",
          code: "backend-version-changed",
          message: "backend version changed since the WAV job was queued; retry the request",
          sourceLocation: null,
        },
      ], { sourceHash: version.source_hash });
      return;
    }
    if (this.cachedWav(cacheKey)) {
      this.finishJob(job.id, "succeeded", null, [], {
        sourceHash: version.source_hash,
      });
      return;
    }
    try {
      await this.renderWavToCache(version);
      this.finishJob(job.id, "succeeded", null, [], {
        sourceHash: version.source_hash,
      });
    } catch (err) {
      const diagnostics =
        err instanceof ApiError &&
        Array.isArray((err.details as { diagnostics?: unknown })?.diagnostics)
          ? ((err.details as { diagnostics: Diagnostic[] }).diagnostics)
          : [
              {
                severity: "error" as const,
                code: "artifact-generation-failed",
                message: "WAV rendering failed for this version",
                sourceLocation: null,
              },
            ];
      const firstError = diagnostics.find((d) => d.severity === "error");
      this.finishJob(
        job.id,
        "failed",
        firstError?.code ?? "artifact-generation-failed",
        diagnostics,
        { sourceHash: version.source_hash },
      );
    }
  }

  /**
   * Enqueue (or join) the WAV render job for a cache key. Duplicate
   * active jobs for the same key are prevented by the partial unique
   * index (migration 0004) plus a check inside the enqueue
   * transaction; joining an existing job consumes no rate token and
   * no queue slot. Returns the job id and whether it was created.
   */
  private enqueueWavJob(
    version: VersionRow,
    cacheKey: string,
    requester: { userId: string | null; ip: string },
  ): { jobId: string; created: boolean } {
    const { options, optionsHash, manifestHash } = this.wavCacheKeyFor(version);
    let result: { jobId: string; created: boolean } | null = null;
    transaction(this.db, () => {
      const active = this.db
        .prepare(
          `SELECT id FROM compile_jobs WHERE purpose = 'wav'
             AND wav_cache_key = ? AND status IN ('queued', 'running')
           ORDER BY queued_at LIMIT 1`,
        )
        .get(cacheKey) as unknown as { id: string } | undefined;
      if (active) {
        result = { jobId: active.id, created: false };
        return;
      }
      this.assertQueueCapacity();
      this.consumeCompileRateLimitTx(requester.userId, requester.ip);
      const id = newId();
      this.db
        .prepare(
          `INSERT INTO compile_jobs (id, project_version_id, requested_by, status,
             dependency_manifest_hash, options_hash, queued_at, purpose, format_id,
             source_blob_ref, source_encoding, dependency_manifest, options_json,
             wav_cache_key, requested_ip, source_hash)
           VALUES (?, ?, ?, 'queued', ?, ?, ?, 'wav', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          version.id,
          requester.userId,
          manifestHash,
          optionsHash,
          nowIso(),
          SUPPORTED_FORMAT_ID,
          version.source_blob_ref,
          version.source_encoding,
          version.dependency_manifest,
          JSON.stringify(options),
          cacheKey,
          requester.ip,
          version.source_hash,
        );
      result = { jobId: id, created: true };
    });
    const enqueued = result as { jobId: string; created: boolean };
    if (enqueued.created) {
      this.logEvent("info", "job_enqueued", {
        jobId: enqueued.jobId,
        purpose: "wav",
        versionId: version.id,
      });
    }
    return enqueued;
  }

  /**
   * WAV on-demand generation + cache (A5). Cache hits are never
   * rate-limited. On a miss: the app role enqueues a purpose='wav'
   * job and polls for the worker to fill artifact_cache (bounded by
   * jobWaitTimeoutMs, then 503 + Retry-After); all/worker render
   * directly, sharing one in-flight render per cache key. New
   * renders consume compile rate tokens and respect the queue cap.
   */
  private async getOrRenderWav(
    version: VersionRow,
    requester: { userId: string | null; ip: string },
  ): Promise<WavRender> {
    const { cacheKey } = this.wavCacheKeyFor(version);
    const hit = this.cachedWav(cacheKey);
    if (hit) return hit;

    if (this.config.role === "app") {
      const { jobId } = this.enqueueWavJob(version, cacheKey, requester);
      const finished = await this.waitForJob(jobId, this.config.wavWaitTimeoutMs);
      const rendered = this.cachedWav(cacheKey);
      if (finished.status === "succeeded" && rendered) {
        return { ...rendered, cacheHit: false };
      }
      throw new ApiError(
        502,
        "artifact_generation_failed",
        "WAV rendering failed for this version",
        {
          diagnostics: finished.diagnostics
            ? JSON.parse(finished.diagnostics)
            : [],
          job: this.serializeJob(finished),
        },
      );
    }

    const existing = this.wavInFlight.get(cacheKey);
    if (existing) return existing;
    this.assertDirectCompileAllowed(requester.userId, requester.ip);
    const render = this.track(this.renderWavToCache(version));
    this.wavInFlight.set(cacheKey, render);
    try {
      return await render;
    } finally {
      this.wavInFlight.delete(cacheKey);
    }
  }

  private async handleVersionArtifactDownload(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: string,
    n: string,
    kind: string,
  ): Promise<void> {
    const { project, version, viewer } = this.versionForContent(req, url, id, n);
    if (!["mub", "vgm", "wav", "trace"].includes(kind)) {
      throw notFound("artifact not found");
    }
    this.requireDownloadAllowed(project, viewer);
    if (kind === "wav") {
      const wav = await this.getOrRenderWav(version, {
        userId: viewer?.user.id ?? null,
        ip: this.clientIp(req),
      });
      this.sendBlobFile(req, res, wav.blobHash, "audio/wav", "attachment", "main.wav", {
        "x-artifact-cache": wav.cacheHit ? "hit" : "miss",
      });
      return;
    }
    const artifact = this.storedArtifacts(version).find((a) => a.kind === kind);
    if (!artifact) throw notFound("artifact not available for this version");
    this.sendBlobFile(
      req,
      res,
      String(artifact.blob_ref),
      String(artifact.media_type ?? "application/octet-stream"),
      "attachment",
      this.safeDownloadName(String(artifact.filename ?? `main.${kind}`), `main.${kind}`),
    );
  }

  /** TraceDocument viewing. Independent of download setting. */
  private handleVersionTrace(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: string,
    n: string,
  ): void {
    const { version } = this.versionForContent(req, url, id, n);
    if (!version.compile_job_id) throw notFound("trace not available");
    const trace = this.db
      .prepare(
        `SELECT events_blob_ref, precision, source_hash FROM trace_documents
         WHERE compile_job_id = ? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(version.compile_job_id) as unknown as
      | { events_blob_ref: string; precision: string; source_hash: string }
      | undefined;
    if (!trace) throw notFound("trace not available");
    // Stored document already carries precision + sourceHash; serve
    // it verbatim (approximate is never relabeled source-accurate).
    this.sendBlobFile(
      req,
      res,
      trace.events_blob_ref,
      "application/json; charset=utf-8",
      "inline",
      "trace.json",
    );
  }

  /** Playback WAV (streaming, Range). Independent of download setting. */
  private async handleVersionAudio(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: string,
    n: string,
  ): Promise<void> {
    const { version, viewer } = this.versionForContent(req, url, id, n);
    const wav = await this.getOrRenderWav(version, {
      userId: viewer?.user.id ?? null,
      ip: this.clientIp(req),
    });
    this.sendBlobFile(req, res, wav.blobHash, "audio/wav", "inline", "main.wav", {
      "x-artifact-cache": wav.cacheHit ? "hit" : "miss",
    });
  }

  /* ------------------- admin operations + claims (T6) ------------------- */
  /* Every mutation requires a reason and appends to admin_actions.
   * There is deliberately no API to edit or delete admin_actions
   * (append-only audit, PHASE4_SECURITY_AND_RIGHTS §2), and no
   * user-facing report endpoint (amendment 3). Rights-claim intake
   * is undecided, so claims are recorded by an admin only; no public
   * claim form exists. Provisional hiding is an admin decision,
   * never automatic on claim receipt. */

  private requireReason(body: Record<string, unknown>): string {
    const reason = reqString(body, "reason", 1000);
    if (reason.trim() === "") {
      throw badRequest("reason_required", "a reason is required for admin actions");
    }
    return reason;
  }

  private adminProjectRow(id: string): ProjectRow {
    const row = this.getProjectRow(id);
    if (!row) throw notFound("project not found");
    return row;
  }

  private handleAdminListProjects(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): void {
    const viewer = this.requireAdmin(req);
    const { limit, offset } = this.pagination(url);
    const where: string[] = [];
    const params: unknown[] = [];
    const q = (url.searchParams.get("q") ?? "").trim();
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(
        "(p.title LIKE ? ESCAPE '\\' OR p.description LIKE ? ESCAPE '\\' OR ou.username LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like);
    }
    const moderation = url.searchParams.get("moderationState");
    if (moderation) {
      if (!["normal", "hidden_by_admin", "deleted_by_admin"].includes(moderation)) {
        throw badRequest("invalid_moderation_state", "unknown moderationState");
      }
      where.push("p.moderation_state = ?");
      params.push(moderation);
    }
    const visibility = url.searchParams.get("visibility");
    if (visibility) {
      if (!(VISIBILITIES as readonly string[]).includes(visibility)) {
        throw badRequest("invalid_visibility", "unknown visibility");
      }
      where.push("p.visibility = ?");
      params.push(visibility);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const total = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM projects p JOIN users ou ON ou.id = p.owner_id ${whereSql}`,
      )
      .get(...(params as never[])) as unknown as { n: number };
    const rows = this.db
      .prepare(
        `${this.projectSelect()} ${whereSql}
         ORDER BY p.updated_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...([...params, limit, offset] as never[])) as unknown as ProjectRow[];
    this.sendJson(res, 200, {
      projects: rows.map((r) => ({
        ...this.serializeProject(r, viewer),
        ownerId: r.owner_id,
      })),
      total: total.n,
      limit,
      offset,
    });
  }

  /** Validate an optional relatedClaimId against the project. */
  private relatedClaim(
    body: Record<string, unknown>,
    projectId: string,
  ): ClaimRow | null {
    if (body.relatedClaimId === undefined || body.relatedClaimId === null) {
      return null;
    }
    if (typeof body.relatedClaimId !== "string") {
      throw badRequest("validation_failed", "relatedClaimId must be a string");
    }
    const claim = this.db
      .prepare("SELECT * FROM rights_claims WHERE id = ?")
      .get(body.relatedClaimId) as unknown as ClaimRow | undefined;
    if (!claim || claim.project_id !== projectId) {
      throw badRequest(
        "invalid_related_claim",
        "relatedClaimId does not reference a claim for this project",
      );
    }
    return claim;
  }

  private async handleAdminHideProject(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    const viewer = this.requireAdmin(req);
    this.requireCsrf(req, viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    const reason = this.requireReason(body);
    const row = this.adminProjectRow(id);
    const claim = this.relatedClaim(body, id);
    if (row.moderation_state === "hidden_by_admin") {
      throw new ApiError(409, "already_hidden", "project is already hidden by an admin");
    }
    if (row.moderation_state === "deleted_by_admin" || row.deleted_at) {
      throw new ApiError(409, "already_deleted", "project is already deleted");
    }
    const now = nowIso();
    transaction(this.db, () => {
      // Owner visibility is untouched: restore returns the work to
      // exactly its previous audience.
      this.db
        .prepare(
          "UPDATE projects SET moderation_state = 'hidden_by_admin', updated_at = ? WHERE id = ?",
        )
        .run(now, id);
      if (claim) {
        this.db
          .prepare(
            `UPDATE rights_claims SET
               provisional_hidden_at = COALESCE(provisional_hidden_at, ?),
               status = CASE WHEN status = 'received' THEN 'under_review' ELSE status END,
               updated_at = ?
             WHERE id = ?`,
          )
          .run(now, now, claim.id);
      }
      recordAdminAction(
        this.db,
        viewer.user.id,
        "hide_project",
        "project",
        id,
        reason,
        claim?.id ?? null,
      );
    });
    const updated = this.getProjectRow(id) as ProjectRow;
    this.sendJson(res, 200, { project: this.serializeProject(updated, viewer) });
  }

  private async handleAdminRestoreProject(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    const viewer = this.requireAdmin(req);
    this.requireCsrf(req, viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    const reason = this.requireReason(body);
    const row = this.adminProjectRow(id);
    const claim = this.relatedClaim(body, id);
    if (row.moderation_state !== "hidden_by_admin") {
      throw new ApiError(
        409,
        "not_hidden",
        "only an admin-hidden project can be restored",
      );
    }
    const now = nowIso();
    transaction(this.db, () => {
      this.db
        .prepare(
          "UPDATE projects SET moderation_state = 'normal', updated_at = ? WHERE id = ?",
        )
        .run(now, id);
      recordAdminAction(
        this.db,
        viewer.user.id,
        "restore_project",
        "project",
        id,
        reason,
        claim?.id ?? null,
      );
    });
    const updated = this.getProjectRow(id) as ProjectRow;
    this.sendJson(res, 200, { project: this.serializeProject(updated, viewer) });
  }

  private async handleAdminDeleteProject(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    const viewer = this.requireAdmin(req);
    this.requireCsrf(req, viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    const reason = this.requireReason(body);
    const row = this.adminProjectRow(id);
    const claim = this.relatedClaim(body, id);
    if (row.moderation_state === "deleted_by_admin") {
      throw new ApiError(409, "already_deleted", "project is already deleted by an admin");
    }
    const now = nowIso();
    // Admin deletion is distinct from owner soft-delete (deleted_at
    // stays as-is): the owner still sees the state, everyone else
    // gets 404 on every route. Physical deletion is T7 and must
    // respect claim retention; purge_after is only a schedule hint.
    const purgeAfter = isoAfterDays(this.config.deleteRetentionDays);
    transaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE projects SET moderation_state = 'deleted_by_admin',
             purge_after = COALESCE(purge_after, ?), updated_at = ?
           WHERE id = ?`,
        )
        .run(purgeAfter, now, id);
      recordAdminAction(
        this.db,
        viewer.user.id,
        "delete_project",
        "project",
        id,
        reason,
        claim?.id ?? null,
      );
    });
    const updated = this.getProjectRow(id) as ProjectRow;
    this.sendJson(res, 200, { project: this.serializeProject(updated, viewer) });
  }

  private serializeAdminUser(user: UserRow): Record<string, unknown> {
    return {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      email: user.email,
      role: user.role,
      status: user.status,
      postingSuspendedAt: user.posting_suspended_at,
      postingSuspendedReason: user.posting_suspended_reason,
      createdAt: user.created_at,
      deletedAt: user.deleted_at,
    };
  }

  private handleAdminListUsers(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): void {
    this.requireAdmin(req);
    const { limit, offset } = this.pagination(url);
    const q = (url.searchParams.get("q") ?? "").trim();
    const where: string[] = [];
    const params: unknown[] = [];
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push("(username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')");
      params.push(like, like);
    }
    const status = url.searchParams.get("status");
    if (status) {
      if (!["active", "posting_suspended", "deleted"].includes(status)) {
        throw badRequest("invalid_status", "unknown status");
      }
      where.push("status = ?");
      params.push(status);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const total = this.db
      .prepare(`SELECT COUNT(*) AS n FROM users ${whereSql}`)
      .get(...(params as never[])) as unknown as { n: number };
    const rows = this.db
      .prepare(
        `SELECT * FROM users ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...([...params, limit, offset] as never[])) as unknown as UserRow[];
    this.sendJson(res, 200, {
      users: rows.map((u) => this.serializeAdminUser(u)),
      total: total.n,
      limit,
      offset,
    });
  }

  private async handleAdminSuspendPosting(
    req: IncomingMessage,
    res: ServerResponse,
    userId: string,
    suspend: boolean,
  ): Promise<void> {
    const viewer = this.requireAdmin(req);
    this.requireCsrf(req, viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    const reason = this.requireReason(body);
    const target = this.db
      .prepare("SELECT * FROM users WHERE id = ?")
      .get(userId) as unknown as UserRow | undefined;
    if (!target || target.status === "deleted" || target.deleted_at) {
      throw notFound("user not found");
    }
    const now = nowIso();
    if (suspend) {
      if (target.id === viewer.user.id) {
        throw new ApiError(409, "cannot_suspend_self", "admins cannot suspend themselves");
      }
      if (target.role === "admin") {
        throw new ApiError(409, "cannot_suspend_admin", "admin accounts cannot be posting-suspended");
      }
      if (target.status === "posting_suspended") {
        throw new ApiError(409, "already_suspended", "user is already posting-suspended");
      }
      transaction(this.db, () => {
        // Login stays possible and existing works stay as they are
        // (initial proposal; bulk-hiding them is undecided).
        this.db
          .prepare(
            `UPDATE users SET status = 'posting_suspended',
               posting_suspended_at = ?, posting_suspended_reason = ?,
               updated_at = ? WHERE id = ?`,
          )
          .run(now, reason, now, userId);
        recordAdminAction(
          this.db,
          viewer.user.id,
          "suspend_posting",
          "user",
          userId,
          reason,
        );
      });
    } else {
      if (target.status !== "posting_suspended") {
        throw new ApiError(409, "not_suspended", "user is not posting-suspended");
      }
      transaction(this.db, () => {
        this.db
          .prepare(
            `UPDATE users SET status = 'active',
               posting_suspended_at = NULL, posting_suspended_reason = NULL,
               updated_at = ? WHERE id = ?`,
          )
          .run(now, userId);
        recordAdminAction(
          this.db,
          viewer.user.id,
          "unsuspend_posting",
          "user",
          userId,
          reason,
        );
      });
    }
    const updated = this.db
      .prepare("SELECT * FROM users WHERE id = ?")
      .get(userId) as unknown as UserRow;
    this.sendJson(res, 200, { user: this.serializeAdminUser(updated) });
  }

  private handleAdminListActions(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): void {
    this.requireAdmin(req);
    const { limit, offset } = this.pagination(url);
    const where: string[] = [];
    const params: unknown[] = [];
    for (const [param, column] of [
      ["targetType", "target_type"],
      ["targetId", "target_id"],
      ["action", "action"],
      ["adminUserId", "admin_user_id"],
    ] as const) {
      const value = url.searchParams.get(param);
      if (value) {
        where.push(`a.${column} = ?`);
        params.push(value);
      }
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const total = this.db
      .prepare(`SELECT COUNT(*) AS n FROM admin_actions a ${whereSql}`)
      .get(...(params as never[])) as unknown as { n: number };
    const rows = this.db
      .prepare(
        `SELECT a.*, u.username AS admin_username
         FROM admin_actions a JOIN users u ON u.id = a.admin_user_id
         ${whereSql} ORDER BY a.created_at DESC, a.rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...([...params, limit, offset] as never[])) as unknown as Array<
      Record<string, unknown>
    >;
    this.sendJson(res, 200, {
      actions: rows.map((r) => ({
        id: r.id,
        adminUserId: r.admin_user_id,
        adminUsername: r.admin_username,
        action: r.action,
        targetType: r.target_type,
        targetId: r.target_id,
        reason: r.reason,
        relatedClaimId: r.related_claim_id,
        createdAt: r.created_at,
      })),
      total: total.n,
      limit,
      offset,
    });
  }

  private serializeClaim(claim: ClaimRow): Record<string, unknown> {
    // Admin-only serialization: claimantContact is never exposed
    // outside admin endpoints.
    const project = this.getProjectRow(claim.project_id);
    return {
      id: claim.id,
      projectId: claim.project_id,
      projectTitle: project?.title ?? null,
      projectModerationState: project?.moderation_state ?? null,
      claimantContact: claim.claimant_contact,
      claimDetail: claim.claim_detail,
      status: claim.status,
      provisionalHiddenAt: claim.provisional_hidden_at,
      decidedBy: claim.decided_by,
      decidedAt: claim.decided_at,
      decisionNote: claim.decision_note,
      createdAt: claim.created_at,
      updatedAt: claim.updated_at,
    };
  }

  /** Record a rights claim received out-of-band (intake undecided;
   *  no public form). Recording alone hides nothing. */
  private async handleAdminCreateClaim(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const viewer = this.requireAdmin(req);
    this.requireCsrf(req, viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    const reason = this.requireReason(body);
    const projectId = reqString(body, "projectId", 128);
    this.adminProjectRow(projectId);
    const claimantContact = reqString(body, "claimantContact", 500);
    const claimDetail = reqString(body, "claimDetail", 10000);
    const id = newId();
    const now = nowIso();
    transaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO rights_claims (id, project_id, claimant_contact,
             claim_detail, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'received', ?, ?)`,
        )
        .run(id, projectId, claimantContact, claimDetail, now, now);
      recordAdminAction(
        this.db,
        viewer.user.id,
        "create_rights_claim",
        "rights_claim",
        id,
        reason,
        id,
      );
    });
    const claim = this.db
      .prepare("SELECT * FROM rights_claims WHERE id = ?")
      .get(id) as unknown as ClaimRow;
    this.sendJson(res, 201, { claim: this.serializeClaim(claim) });
  }

  private handleAdminListClaims(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): void {
    this.requireAdmin(req);
    const { limit, offset } = this.pagination(url);
    const where: string[] = [];
    const params: unknown[] = [];
    const status = url.searchParams.get("status");
    if (status) {
      if (!(CLAIM_STATUSES as readonly string[]).includes(status)) {
        throw badRequest("invalid_status", "unknown claim status");
      }
      where.push("status = ?");
      params.push(status);
    }
    const projectId = url.searchParams.get("projectId");
    if (projectId) {
      where.push("project_id = ?");
      params.push(projectId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const total = this.db
      .prepare(`SELECT COUNT(*) AS n FROM rights_claims ${whereSql}`)
      .get(...(params as never[])) as unknown as { n: number };
    const rows = this.db
      .prepare(
        `SELECT * FROM rights_claims ${whereSql}
         ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...([...params, limit, offset] as never[])) as unknown as ClaimRow[];
    this.sendJson(res, 200, {
      claims: rows.map((c) => this.serializeClaim(c)),
      total: total.n,
      limit,
      offset,
    });
  }

  private handleAdminGetClaim(
    req: IncomingMessage,
    res: ServerResponse,
    claimId: string,
  ): void {
    this.requireAdmin(req);
    const claim = this.db
      .prepare("SELECT * FROM rights_claims WHERE id = ?")
      .get(claimId) as unknown as ClaimRow | undefined;
    if (!claim) throw notFound("rights claim not found");
    this.sendJson(res, 200, { claim: this.serializeClaim(claim) });
  }

  /**
   * Claim state transition + decision record. Optional explicit
   * provisionalHide / restoreProject flags perform the linked
   * moderation change in the same transaction; nothing is hidden or
   * restored automatically (admin judgment).
   */
  private async handleAdminPatchClaim(
    req: IncomingMessage,
    res: ServerResponse,
    claimId: string,
  ): Promise<void> {
    const viewer = this.requireAdmin(req);
    this.requireCsrf(req, viewer);
    const body = asObject(await this.readJson(req, 64 * 1024));
    const reason = this.requireReason(body);
    const claim = this.db
      .prepare("SELECT * FROM rights_claims WHERE id = ?")
      .get(claimId) as unknown as ClaimRow | undefined;
    if (!claim) throw notFound("rights claim not found");
    const allowed = new Set([
      "status",
      "decisionNote",
      "provisionalHide",
      "restoreProject",
      "reason",
    ]);
    for (const key of Object.keys(body)) {
      if (!allowed.has(key)) {
        throw badRequest("unknown_field", `field is not accepted: ${key}`);
      }
    }
    let status = claim.status;
    if (body.status !== undefined) {
      if (!(CLAIM_STATUSES as readonly unknown[]).includes(body.status)) {
        throw badRequest(
          "invalid_status",
          `status must be one of: ${CLAIM_STATUSES.join(", ")}`,
        );
      }
      status = body.status as string;
      if (
        status !== claim.status &&
        !CLAIM_TRANSITIONS[claim.status].includes(status)
      ) {
        throw new ApiError(
          409,
          "invalid_claim_transition",
          `claim cannot move from ${claim.status} to ${status}`,
        );
      }
    }
    const decisionNote =
      body.decisionNote === undefined
        ? claim.decision_note
        : body.decisionNote === null
          ? null
          : (optString(body, "decisionNote", 10000) ?? null);
    const provisionalHide = body.provisionalHide === true;
    const restoreProject = body.restoreProject === true;
    if (body.provisionalHide !== undefined && typeof body.provisionalHide !== "boolean") {
      throw badRequest("validation_failed", "provisionalHide must be a boolean");
    }
    if (body.restoreProject !== undefined && typeof body.restoreProject !== "boolean") {
      throw badRequest("validation_failed", "restoreProject must be a boolean");
    }
    if (provisionalHide && restoreProject) {
      throw badRequest(
        "validation_failed",
        "provisionalHide and restoreProject cannot both be true",
      );
    }
    // The project may have been physically deleted after the claim
    // reached a terminal status (T7 purge retains claim records);
    // the record itself stays editable, hide/restore do not apply.
    const project = this.getProjectRow(claim.project_id);
    if ((provisionalHide || restoreProject) && !project) {
      throw new ApiError(
        409,
        "project_purged",
        "the project has been physically deleted; only the claim record remains",
      );
    }
    if (provisionalHide && project) {
      if (project.moderation_state === "deleted_by_admin" || project.deleted_at) {
        throw new ApiError(409, "already_deleted", "project is already deleted");
      }
      if (status === "received") status = "under_review";
      if (!["under_review", "action_taken"].includes(status)) {
        throw new ApiError(
          409,
          "invalid_claim_transition",
          "provisional hiding requires the claim to be under review or action taken",
        );
      }
    }
    if (restoreProject && !["rejected", "restored"].includes(status)) {
      throw new ApiError(
        409,
        "invalid_claim_transition",
        "restoring the project requires the claim to be rejected or restored",
      );
    }
    const decided = ["action_taken", "rejected", "restored"].includes(status);
    const now = nowIso();
    transaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE rights_claims SET status = ?, decision_note = ?,
             decided_by = CASE WHEN ? THEN ? ELSE decided_by END,
             decided_at = CASE WHEN ? THEN ? ELSE decided_at END,
             provisional_hidden_at = CASE WHEN ?
               THEN COALESCE(provisional_hidden_at, ?) ELSE provisional_hidden_at END,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(
          status,
          decisionNote,
          decided ? 1 : 0,
          viewer.user.id,
          decided ? 1 : 0,
          now,
          provisionalHide ? 1 : 0,
          now,
          now,
          claimId,
        );
      if (provisionalHide && project && project.moderation_state === "normal") {
        this.db
          .prepare(
            "UPDATE projects SET moderation_state = 'hidden_by_admin', updated_at = ? WHERE id = ?",
          )
          .run(now, project.id);
        recordAdminAction(
          this.db,
          viewer.user.id,
          "hide_project",
          "project",
          project.id,
          reason,
          claimId,
        );
      }
      if (restoreProject && project && project.moderation_state === "hidden_by_admin") {
        this.db
          .prepare(
            "UPDATE projects SET moderation_state = 'normal', updated_at = ? WHERE id = ?",
          )
          .run(now, project.id);
        recordAdminAction(
          this.db,
          viewer.user.id,
          "restore_project",
          "project",
          project.id,
          reason,
          claimId,
        );
      }
      recordAdminAction(
        this.db,
        viewer.user.id,
        "update_rights_claim",
        "rights_claim",
        claimId,
        reason,
        claimId,
      );
    });
    const updated = this.db
      .prepare("SELECT * FROM rights_claims WHERE id = ?")
      .get(claimId) as unknown as ClaimRow;
    this.sendJson(res, 200, { claim: this.serializeClaim(updated) });
  }

  private handlePublicUser(
    req: IncomingMessage,
    res: ServerResponse,
    username: string,
  ): void {
    const viewer = this.authenticate(req);
    const user = this.db
      .prepare("SELECT * FROM users WHERE username_lower = ?")
      .get(username.toLowerCase()) as unknown as UserRow | undefined;
    if (!user || user.status === "deleted" || user.deleted_at) {
      throw notFound("user not found");
    }
    const rows = this.db
      .prepare(
        `${this.projectSelect()}
         WHERE p.owner_id = ? AND p.visibility = 'public'
           AND p.moderation_state = 'normal' AND p.deleted_at IS NULL
           AND p.published_at IS NOT NULL
           ${this.config.derivativePublicAllowed
             ? ""
             : "AND p.work_kind NOT IN ('arrangement', 'ear_copy')"}
         ORDER BY p.published_at DESC LIMIT 100`,
      )
      .all(user.id) as unknown as ProjectRow[];
    this.sendJson(res, 200, {
      user: {
        username: user.username,
        displayName: user.display_name,
        createdAt: user.created_at,
      },
      projects: rows.map((r) => this.serializeProject(r, viewer)),
    });
  }

  /* ------------- Phase 5 S5: health / readiness / metrics ------------- */

  /** Liveness: the process is up and answering. No dependency checks. */
  health(): { status: number; body: Record<string, unknown> } {
    return {
      status: 200,
      body: {
        status: "ok",
        role: this.config.role,
        uptimeSeconds: Math.floor((Date.now() - this.startedAtMs) / 1000),
      },
    };
  }

  private workerLiveness(): {
    freshHeartbeats: number;
    lastHeartbeatAt: string | null;
    lastJobActivityAt: string | null;
    queued: number;
    running: number;
    oldestQueuedAgeSeconds: number | null;
    live: boolean;
  } {
    const staleSeconds = this.config.readyzWorkerStaleSeconds;
    const since = new Date(Date.now() - staleSeconds * 1000).toISOString();
    const heartbeats = this.db
      .prepare(
        `SELECT COUNT(*) AS fresh, MAX(last_seen_at) AS last_seen
         FROM worker_heartbeats WHERE last_seen_at > ?`,
      )
      .get(since) as unknown as { fresh: number; last_seen: string | null };
    const activity = this.db
      .prepare(
        `SELECT MAX(COALESCE(finished_at, started_at)) AS last_activity
         FROM compile_jobs WHERE started_at IS NOT NULL`,
      )
      .get() as unknown as { last_activity: string | null };
    const queue = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
           SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
           MIN(CASE WHEN status = 'queued' THEN queued_at END) AS oldest_queued
         FROM compile_jobs WHERE status IN ('queued', 'running')`,
      )
      .get() as unknown as {
      queued: number | null;
      running: number | null;
      oldest_queued: string | null;
    };
    const recentActivity =
      activity.last_activity !== null && activity.last_activity > since;
    return {
      freshHeartbeats: heartbeats.fresh,
      lastHeartbeatAt: heartbeats.last_seen,
      lastJobActivityAt: activity.last_activity,
      queued: queue.queued ?? 0,
      running: queue.running ?? 0,
      oldestQueuedAgeSeconds: queue.oldest_queued
        ? Math.max(0, Math.floor((Date.now() - Date.parse(queue.oldest_queued)) / 1000))
        : null,
      // A live worker either heartbeats or has visibly processed a
      // job recently (covers workers predating heartbeats).
      live: heartbeats.fresh > 0 || recentActivity,
    };
  }

  /**
   * Readiness: DB reachable, migrations applied, blob storage
   * writable, and (app role) a live worker present. Criteria are
   * settings (readyzWorkerStaleSeconds / readyzQueueStaleSeconds /
   * readyzRequireWorker). 200 when ready, 503 otherwise, with the
   * per-check detail either way.
   */
  readiness(): { status: number; body: Record<string, unknown> } {
    const checks: Record<string, Record<string, unknown>> = {};
    let ready = true;
    try {
      this.db.prepare("SELECT 1").get();
      checks.database = { ok: true };
    } catch (err) {
      ready = false;
      checks.database = {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
    try {
      const pending = pendingMigrations(this.db).map((m) => m.name);
      checks.migrations = { ok: pending.length === 0, pending };
      if (pending.length > 0) ready = false;
    } catch (err) {
      ready = false;
      checks.migrations = {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
    try {
      const probe = join(this.config.blobDir, "tmp", `.readyz-${newId()}`);
      writeFileSync(probe, "ok");
      unlinkSync(probe);
      checks.blobStorage = { ok: true };
    } catch (err) {
      ready = false;
      checks.blobStorage = {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
    try {
      const worker = this.workerLiveness();
      const required =
        this.config.role === "app" && this.config.readyzRequireWorker;
      const queueStalled =
        worker.oldestQueuedAgeSeconds !== null &&
        worker.oldestQueuedAgeSeconds > this.config.readyzQueueStaleSeconds &&
        !worker.live;
      const ok = !required || (worker.live && !queueStalled);
      if (!ok) ready = false;
      checks.worker = {
        ok,
        required,
        live: worker.live,
        freshHeartbeats: worker.freshHeartbeats,
        lastHeartbeatAt: worker.lastHeartbeatAt,
        lastJobActivityAt: worker.lastJobActivityAt,
        queued: worker.queued,
        running: worker.running,
        oldestQueuedAgeSeconds: worker.oldestQueuedAgeSeconds,
        queueStalled,
      };
    } catch (err) {
      ready = false;
      checks.worker = {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
    return {
      status: ready ? 200 : 503,
      body: {
        status: ready ? "ready" : "not_ready",
        role: this.config.role,
        checks,
      },
    };
  }

  /** Admin metrics (06 §7): compile success/failure/timeout and
   *  processing time by backend, queue length, storage usage, API
   *  error counts. Compile/queue/storage are DB aggregates over all
   *  time; API counters are since this process started. */
  private handleAdminMetrics(req: IncomingMessage, res: ServerResponse): void {
    this.requireAdmin(req);
    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
           SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
           SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
           SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
           SUM(CASE WHEN error_code = 'timeout' THEN 1 ELSE 0 END) AS timeout,
           SUM(CASE WHEN error_code = 'worker-crash' THEN 1 ELSE 0 END) AS worker_crash
         FROM compile_jobs`,
      )
      .get() as unknown as Record<string, number | null>;
    const byPurpose = this.db
      .prepare(
        `SELECT purpose, COUNT(*) AS total,
           SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM compile_jobs GROUP BY purpose ORDER BY purpose`,
      )
      .all() as unknown as Array<Record<string, unknown>>;
    const byBackend = this.db
      .prepare(
        `SELECT backend_id, backend_version, COUNT(*) AS total,
           SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN error_code = 'timeout' THEN 1 ELSE 0 END) AS timeout,
           AVG(CASE WHEN started_at IS NOT NULL AND finished_at IS NOT NULL
                 THEN (julianday(finished_at) - julianday(started_at)) * 86400000 END)
             AS avg_duration_ms,
           MAX(CASE WHEN started_at IS NOT NULL AND finished_at IS NOT NULL
                 THEN (julianday(finished_at) - julianday(started_at)) * 86400000 END)
             AS max_duration_ms,
           SUM(CASE WHEN started_at IS NOT NULL AND finished_at IS NOT NULL
                 THEN (julianday(finished_at) - julianday(started_at)) * 86400000 END)
             AS total_duration_ms
         FROM compile_jobs
         WHERE backend_id IS NOT NULL
         GROUP BY backend_id, backend_version
         ORDER BY backend_id, backend_version`,
      )
      .all() as unknown as Array<Record<string, unknown>>;
    const storage = this.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM blobs) AS blob_count,
                (SELECT COALESCE(SUM(size_bytes), 0) FROM blobs) AS blob_bytes,
                (SELECT COUNT(*) FROM artifact_cache) AS cache_count,
                (SELECT COALESCE(SUM(size_bytes), 0) FROM artifact_cache) AS cache_bytes`,
      )
      .get() as unknown as Record<string, number>;
    const worker = this.workerLiveness();
    let dbBytes: number | null = null;
    try {
      dbBytes = statSync(this.config.dbPath).size;
    } catch {
      dbBytes = null;
    }
    const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
    this.sendJson(res, 200, {
      generatedAt: nowIso(),
      role: this.config.role,
      uptimeSeconds: Math.floor((Date.now() - this.startedAtMs) / 1000),
      compile: {
        total: num(totals.total),
        succeeded: num(totals.succeeded),
        failed: num(totals.failed),
        cancelled: num(totals.cancelled),
        timeout: num(totals.timeout),
        workerCrash: num(totals.worker_crash),
        byPurpose: byPurpose.map((row) => ({
          purpose: row.purpose,
          total: num(row.total),
          succeeded: num(row.succeeded),
          failed: num(row.failed),
        })),
        byBackend: byBackend.map((row) => ({
          backendId: row.backend_id,
          backendVersion: row.backend_version,
          total: num(row.total),
          succeeded: num(row.succeeded),
          failed: num(row.failed),
          timeout: num(row.timeout),
          avgDurationMs:
            row.avg_duration_ms === null ? null : Math.round(Number(row.avg_duration_ms)),
          maxDurationMs:
            row.max_duration_ms === null ? null : Math.round(Number(row.max_duration_ms)),
          totalDurationMs:
            row.total_duration_ms === null
              ? null
              : Math.round(Number(row.total_duration_ms)),
        })),
      },
      queue: {
        queued: worker.queued,
        running: worker.running,
        pending: worker.queued + worker.running,
        max: this.config.compileQueueMax,
        oldestQueuedAgeSeconds: worker.oldestQueuedAgeSeconds,
      },
      storage: {
        blobCount: num(storage.blob_count),
        blobBytes: num(storage.blob_bytes),
        artifactCacheCount: num(storage.cache_count),
        artifactCacheBytes: num(storage.cache_bytes),
        dbBytes,
      },
      api: {
        requests: this.httpRequests,
        errors: this.httpErrors,
        errorsByStatus: Object.fromEntries(this.httpErrorsByStatus),
      },
      worker: {
        live: worker.live,
        freshHeartbeats: worker.freshHeartbeats,
        lastHeartbeatAt: worker.lastHeartbeatAt,
        lastJobActivityAt: worker.lastJobActivityAt,
        activeJobsLocal: this.activeJobs,
      },
    });
  }

  /* ------------------------- router ------------------------- */

  /** Handle a /api/v1/* request. Returns true when handled. */
  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const path = url.pathname;
    if (path !== "/api/v1" && !path.startsWith("/api/v1/")) return false;
    const startedMs = Date.now();
    res.once("finish", () =>
      this.recordHttp(req.method ?? "GET", path, res.statusCode, Date.now() - startedMs),
    );
    try {
      if (this.config.role === "worker") {
        throw new ApiError(
          503,
          "worker_role_no_http",
          "this process runs in the worker role and serves no HTTP API",
        );
      }
      const method = req.method ?? "GET";
      const seg = path.split("/").filter((s) => s !== "");
      // seg: ["api", "v1", ...]
      const rest = seg.slice(2).map((s) => decodeURIComponent(s));

      if (method === "GET" && rest.join("/") === "health") {
        this.sendJson(res, 200, { ok: true });
      } else if (method === "POST" && rest.join("/") === "auth/register") {
        await this.handleRegister(req, res);
      } else if (method === "POST" && rest.join("/") === "auth/login") {
        await this.handleLogin(req, res);
      } else if (method === "POST" && rest.join("/") === "auth/logout") {
        this.handleLogout(req, res);
      } else if (method === "GET" && rest.join("/") === "me") {
        this.handleMe(req, res);
      } else if (method === "PATCH" && rest.join("/") === "me") {
        await this.handlePatchMe(req, res);
      } else if (method === "POST" && rest.join("/") === "me/password") {
        await this.handleChangePassword(req, res);
      } else if (method === "GET" && rest.join("/") === "me/projects") {
        this.handleMyProjects(req, res, url);
      } else if (method === "GET" && rest.length === 2 && rest[0] === "users") {
        this.handlePublicUser(req, res, rest[1]);
      } else if (method === "POST" && rest.join("/") === "admin/invites") {
        await this.handleCreateInvite(req, res);
      } else if (method === "GET" && rest.join("/") === "admin/invites") {
        this.handleListInvites(req, res);
      } else if (
        method === "DELETE" &&
        rest.length === 3 &&
        rest[0] === "admin" &&
        rest[1] === "invites"
      ) {
        await this.handleRevokeInvite(req, res, rest[2]);
      } else if (method === "GET" && rest.join("/") === "backends") {
        this.handleBackends(res);
      } else if (method === "GET" && rest.join("/") === "formats") {
        this.handleFormats(res);
      } else if (method === "POST" && rest.join("/") === "compile-jobs") {
        await this.handleCreateCompileJob(req, res);
      } else if (
        method === "GET" &&
        rest.length === 2 &&
        rest[0] === "compile-jobs"
      ) {
        this.handleGetCompileJob(req, res, rest[1]);
      } else if (rest[0] === "admin") {
        // Admin operations (T6). Note: no PATCH/DELETE route exists
        // for admin/actions — the audit log is append-only.
        if (method === "GET" && rest.join("/") === "admin/metrics") {
          this.handleAdminMetrics(req, res);
        } else if (method === "GET" && rest.join("/") === "admin/projects") {
          this.handleAdminListProjects(req, res, url);
        } else if (
          method === "POST" &&
          rest.length === 4 &&
          rest[1] === "projects" &&
          rest[3] === "hide"
        ) {
          await this.handleAdminHideProject(req, res, rest[2]);
        } else if (
          method === "POST" &&
          rest.length === 4 &&
          rest[1] === "projects" &&
          rest[3] === "restore"
        ) {
          await this.handleAdminRestoreProject(req, res, rest[2]);
        } else if (
          method === "POST" &&
          rest.length === 4 &&
          rest[1] === "projects" &&
          rest[3] === "delete"
        ) {
          await this.handleAdminDeleteProject(req, res, rest[2]);
        } else if (method === "GET" && rest.join("/") === "admin/users") {
          this.handleAdminListUsers(req, res, url);
        } else if (
          method === "POST" &&
          rest.length === 4 &&
          rest[1] === "users" &&
          rest[3] === "suspend-posting"
        ) {
          await this.handleAdminSuspendPosting(req, res, rest[2], true);
        } else if (
          method === "POST" &&
          rest.length === 4 &&
          rest[1] === "users" &&
          rest[3] === "unsuspend-posting"
        ) {
          await this.handleAdminSuspendPosting(req, res, rest[2], false);
        } else if (method === "GET" && rest.join("/") === "admin/actions") {
          this.handleAdminListActions(req, res, url);
        } else if (method === "POST" && rest.join("/") === "admin/rights-claims") {
          await this.handleAdminCreateClaim(req, res);
        } else if (method === "GET" && rest.join("/") === "admin/rights-claims") {
          this.handleAdminListClaims(req, res, url);
        } else if (
          method === "GET" &&
          rest.length === 3 &&
          rest[1] === "rights-claims"
        ) {
          this.handleAdminGetClaim(req, res, rest[2]);
        } else if (
          method === "PATCH" &&
          rest.length === 3 &&
          rest[1] === "rights-claims"
        ) {
          await this.handleAdminPatchClaim(req, res, rest[2]);
        } else {
          throw notFound();
        }
      } else if (method === "POST" && rest.join("/") === "projects") {
        await this.handleCreateProject(req, res);
      } else if (method === "GET" && rest.join("/") === "projects") {
        this.handleListProjects(req, res, url);
      } else if (rest.length >= 2 && rest[0] === "projects") {
        const id = rest[1];
        if (rest.length === 2 && method === "GET") {
          this.handleGetProject(req, res, url, id);
        } else if (rest.length === 2 && method === "PATCH") {
          await this.handlePatchProject(req, res, id);
        } else if (rest.length === 2 && method === "DELETE") {
          this.handleDeleteProject(req, res, id);
        } else if (
          rest.length === 3 &&
          rest[2] === "unlisted-token" &&
          method === "POST"
        ) {
          this.handleRotateUnlistedToken(req, res, id);
        } else if (rest.length === 3 && rest[2] === "draft" && method === "GET") {
          this.handleGetDraft(req, res, id);
        } else if (rest.length === 3 && rest[2] === "draft" && method === "PUT") {
          await this.handlePutDraft(req, res, id);
        } else if (
          rest.length === 4 &&
          rest[2] === "draft" &&
          rest[3] === "files" &&
          method === "POST"
        ) {
          await this.handleUploadDraftFile(req, res, id);
        } else if (
          rest.length >= 5 &&
          rest[2] === "draft" &&
          rest[3] === "files" &&
          method === "GET"
        ) {
          this.handleGetDraftFile(req, res, id, rest.slice(4).join("/"));
        } else if (
          rest.length >= 5 &&
          rest[2] === "draft" &&
          rest[3] === "files" &&
          method === "DELETE"
        ) {
          this.handleDeleteDraftFile(req, res, id, rest.slice(4).join("/"));
        } else if (
          rest.length === 3 &&
          rest[2] === "publish" &&
          method === "POST"
        ) {
          await this.handlePublish(req, res, id);
        } else if (rest.length === 3 && rest[2] === "versions" && method === "GET") {
          this.handleListVersions(req, res, url, id);
        } else if (
          rest.length === 4 &&
          rest[2] === "versions" &&
          method === "GET"
        ) {
          this.handleGetVersion(req, res, url, id, rest[3]);
        } else if (
          rest.length === 5 &&
          rest[2] === "versions" &&
          rest[4] === "source" &&
          method === "GET"
        ) {
          this.handleVersionSource(req, res, url, id, rest[3]);
        } else if (
          rest.length === 6 &&
          rest[2] === "versions" &&
          rest[4] === "source" &&
          rest[5] === "download" &&
          method === "GET"
        ) {
          this.handleVersionSourceDownload(req, res, url, id, rest[3]);
        } else if (
          rest.length === 5 &&
          rest[2] === "versions" &&
          rest[4] === "artifacts" &&
          method === "GET"
        ) {
          this.handleVersionArtifacts(req, res, url, id, rest[3]);
        } else if (
          rest.length === 6 &&
          rest[2] === "versions" &&
          rest[4] === "artifacts" &&
          method === "GET"
        ) {
          await this.handleVersionArtifactDownload(req, res, url, id, rest[3], rest[5]);
        } else if (
          rest.length === 5 &&
          rest[2] === "versions" &&
          rest[4] === "trace" &&
          method === "GET"
        ) {
          this.handleVersionTrace(req, res, url, id, rest[3]);
        } else if (
          rest.length === 5 &&
          rest[2] === "versions" &&
          rest[4] === "audio" &&
          method === "GET"
        ) {
          await this.handleVersionAudio(req, res, url, id, rest[3]);
        } else {
          throw notFound();
        }
      } else {
        throw notFound();
      }
    } catch (err) {
      if (err instanceof ApiError) {
        this.sendJson(
          res,
          err.status,
          {
            error: { code: err.code, message: err.message },
            ...(err.details ?? {}),
          },
          err.headers ?? {},
        );
      } else {
        // Never leak internals (or request data) in error responses.
        this.logEvent("error", "api_internal_error", {
          method: req.method ?? "GET",
          path,
          message: err instanceof Error ? err.message : String(err),
        });
        this.sendJson(res, 500, {
          error: { code: "internal_error", message: "internal error" },
        });
      }
    }
    return true;
  }
}

/**
 * Run as a compile worker process (scripts/worker.ts, or server.ts
 * with MML_ROLE=worker): no HTTP listener, DB-queue polling only.
 * SIGTERM/SIGINT stop claiming new jobs and wait for the running
 * job to finish before resolving; a second signal exits immediately.
 */
export async function runWorkerProcess(
  config: Phase4Config,
): Promise<void> {
  if (config.role === "app") {
    throw new Error("worker process requires MML_ROLE=worker (or all)");
  }
  const app = new Phase4App(config);
  await new Promise<void>((resolvePromise) => {
    let stopping = false;
    const onSignal = (signal: NodeJS.Signals) => {
      if (stopping) {
        app.logEvent("warn", "worker_force_exit", { signal });
        process.exit(1);
      }
      stopping = true;
      app.logEvent("info", "worker_stopping", { signal });
      void app.close().then(() => resolvePromise());
    };
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
  });
}

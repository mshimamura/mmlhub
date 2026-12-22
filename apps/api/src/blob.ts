/**
 * Content-addressed blob store (Phase 4 T1, PHASE4_DB_SCHEMA §5).
 *
 * Write order is fixed: temp file -> fsync -> rename to the hash path
 * -> DB row. The DB therefore never references a blob whose file was
 * not fully written; the reverse (a file with no DB row, e.g. after a
 * crash between rename and INSERT) is reported by the integrity
 * check and is GC's job (T7), never auto-repaired here.
 *
 * Layout: <blobDir>/<hash[0:2]>/<hash[2:4]>/<hash>  (SHA-256 hex).
 * Reference counts are not stored; references() reverse-looks-up every
 * table that can point at a blob.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { Db } from "./db.ts";
import { nowIso } from "./security.ts";

/** Every (table, column) that can reference blobs.hash. Keep in sync
 *  with migrations; the integrity check and GC rely on this list. */
export const BLOB_REFERENCE_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["project_drafts", "source_blob_ref"],
  ["draft_files", "blob_ref"],
  ["project_versions", "source_blob_ref"],
  ["project_files", "blob_ref"],
  ["artifacts", "blob_ref"],
  ["trace_documents", "events_blob_ref"],
  ["artifact_cache", "blob_ref"],
  // Compile-job input snapshot (migration 0002). Missing this column
  // would let GC delete a queued job's source blob (found in T7).
  ["compile_jobs", "source_blob_ref"],
];

export interface BlobRef {
  hash: string;
  sizeBytes: number;
}

export interface IntegrityReport {
  ok: boolean;
  /** DB rows whose file is missing. */
  missingFiles: string[];
  /** Files on disk with no DB row. */
  orphanFiles: string[];
  /** DB size_bytes disagrees with the file size. */
  sizeMismatches: Array<{ hash: string; dbSize: number; fileSize: number }>;
  /** Referencing rows pointing at a hash with no blobs row
   *  (foreign keys should prevent this; checked anyway). */
  danglingReferences: Array<{ table: string; column: string; hash: string }>;
  /** Blobs in the DB that nothing references (GC candidates, not an error). */
  unreferencedBlobs: string[];
}

const HASH_RE = /^[0-9a-f]{64}$/;

/**
 * Every file under the shard directories. `hash` is set only for
 * hash-named files; `atHashLocation` is true only when the file sits
 * exactly where its hash says it should (GC deletes nothing else).
 */
export function listBlobDiskFiles(dir: string): Array<{
  hash: string | null;
  relativePath: string;
  sizeBytes: number;
  mtimeMs: number;
  atHashLocation: boolean;
}> {
  const found: ReturnType<typeof listBlobDiskFiles> = [];
  if (!existsSync(dir)) return found;
  for (const level1 of readdirSync(dir, { withFileTypes: true })) {
    if (!level1.isDirectory() || level1.name === "tmp") continue;
    const dir1 = join(dir, level1.name);
    for (const level2 of readdirSync(dir1, { withFileTypes: true })) {
      if (!level2.isDirectory()) continue;
      const dir2 = join(dir1, level2.name);
      for (const entry of readdirSync(dir2, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const rel = relative(dir, join(dir2, entry.name))
          .split(sep)
          .join("/");
        const hash = HASH_RE.test(entry.name) ? entry.name : null;
        const st = statSync(join(dir2, entry.name));
        found.push({
          hash,
          relativePath: rel,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
          atHashLocation:
            hash !== null &&
            rel === `${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`,
        });
      }
    }
  }
  return found;
}


export class BlobStore {
  readonly dir: string;
  private readonly db: Db;

  constructor(db: Db, dir: string) {
    this.db = db;
    this.dir = dir;
    mkdirSync(join(dir, "tmp"), { recursive: true });
  }

  static hashOf(data: Buffer): string {
    return createHash("sha256").update(data).digest("hex");
  }

  /** Path of a blob file, derived from the hash only. */
  pathFor(hash: string): string {
    if (!HASH_RE.test(hash)) throw new Error(`invalid blob hash: ${hash}`);
    return join(this.dir, hash.slice(0, 2), hash.slice(2, 4), hash);
  }

  private relativePathFor(hash: string): string {
    return relative(this.dir, this.pathFor(hash)).split(sep).join("/");
  }

  /**
   * Store bytes and record the blob row. Idempotent for identical
   * content. Safe to call inside a caller transaction for the DB part;
   * the file write itself happens first either way.
   */
  put(data: Buffer): BlobRef {
    const hash = BlobStore.hashOf(data);
    const dest = this.pathFor(hash);
    if (!existsSync(dest)) {
      mkdirSync(dirname(dest), { recursive: true });
      const tmp = join(
        this.dir,
        "tmp",
        `${hash}.${randomBytes(8).toString("hex")}.tmp`,
      );
      try {
        writeFileSync(tmp, data);
        const fd = openSync(tmp, "r");
        try {
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(tmp, dest);
      } catch (err) {
        try {
          unlinkSync(tmp);
        } catch {
          /* already gone */
        }
        throw err;
      }
      // Best-effort directory fsync so the rename itself is durable.
      try {
        const dfd = openSync(dirname(dest), "r");
        try {
          fsyncSync(dfd);
        } finally {
          closeSync(dfd);
        }
      } catch {
        /* some filesystems do not support directory fsync */
      }
    }
    this.db
      .prepare(
        `INSERT INTO blobs (hash, size_bytes, storage_path, created_at, last_referenced_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(hash) DO UPDATE SET
           last_referenced_at = excluded.last_referenced_at,
           unreferenced_since = NULL`,
      )
      .run(hash, data.length, this.relativePathFor(hash), nowIso(), nowIso());
    return { hash, sizeBytes: data.length };
  }

  get(hash: string): Buffer {
    return readFileSync(this.pathFor(hash));
  }

  exists(hash: string): boolean {
    return HASH_RE.test(hash) && existsSync(this.pathFor(hash));
  }

  /** Reverse lookup: which tables reference this blob, and how often. */
  references(hash: string): Array<{ table: string; column: string; count: number }> {
    const out: Array<{ table: string; column: string; count: number }> = [];
    for (const [table, column] of BLOB_REFERENCE_COLUMNS) {
      const row = this.db
        .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`)
        .get(hash) as unknown as { n: number };
      if (row.n > 0) out.push({ table, column, count: row.n });
    }
    return out;
  }

  referenceCount(hash: string): number {
    return this.references(hash).reduce((sum, r) => sum + r.count, 0);
  }

  listDiskFiles(): ReturnType<typeof listBlobDiskFiles> {
    return listBlobDiskFiles(this.dir);
  }

  private listFilesOnDisk(): Map<string, number> {
    const found = new Map<string, number>();
    for (const f of this.listDiskFiles()) {
      // A file counts as a blob only at its hash-derived location;
      // anything else is reported as an orphan by name.
      found.set(f.hash ?? f.relativePath, f.sizeBytes);
    }
    return found;
  }

  /** All blob hashes referenced from any table (reverse lookup). */
  referencedHashes(): Set<string> {
    const referenced = new Set<string>();
    for (const [table, column] of BLOB_REFERENCE_COLUMNS) {
      const refs = this.db
        .prepare(
          `SELECT DISTINCT ${column} AS hash FROM ${table} WHERE ${column} IS NOT NULL`,
        )
        .all() as unknown as Array<{ hash: string }>;
      for (const { hash } of refs) referenced.add(hash);
    }
    return referenced;
  }

  /**
   * Delete a blob file and prune its now-empty shard directories
   * (best effort). Callers (GC) must have removed the DB row first
   * and re-checked that nothing references the hash.
   */
  removeFile(hash: string): void {
    const path = this.pathFor(hash);
    try {
      unlinkSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return;
    }
    for (const dir of [dirname(path), dirname(dirname(path))]) {
      try {
        if (dir !== this.dir && readdirSync(dir).length === 0) {
          rmdirSync(dir);
        }
      } catch {
        /* non-empty or already gone: leave it */
      }
    }
  }

  /**
   * Both-direction integrity check (DB -> FS and FS -> DB).
   * Report only; never repairs (design initial proposal).
   */
  checkIntegrity(): IntegrityReport {
    const rows = this.db
      .prepare("SELECT hash, size_bytes FROM blobs")
      .all() as unknown as Array<{ hash: string; size_bytes: number }>;
    const onDisk = this.listFilesOnDisk();
    const inDb = new Map(rows.map((r) => [r.hash, r.size_bytes]));

    const missingFiles: string[] = [];
    const sizeMismatches: IntegrityReport["sizeMismatches"] = [];
    for (const [hash, dbSize] of inDb) {
      const fileSize = onDisk.get(hash);
      if (fileSize === undefined) missingFiles.push(hash);
      else if (fileSize !== dbSize) sizeMismatches.push({ hash, dbSize, fileSize });
    }
    const orphanFiles = [...onDisk.keys()].filter((h) => !inDb.has(h));

    const danglingReferences: IntegrityReport["danglingReferences"] = [];
    const referenced = new Set<string>();
    for (const [table, column] of BLOB_REFERENCE_COLUMNS) {
      const refs = this.db
        .prepare(
          `SELECT DISTINCT ${column} AS hash FROM ${table} WHERE ${column} IS NOT NULL`,
        )
        .all() as unknown as Array<{ hash: string }>;
      for (const { hash } of refs) {
        referenced.add(hash);
        if (!inDb.has(hash)) danglingReferences.push({ table, column, hash });
      }
    }
    const unreferencedBlobs = [...inDb.keys()].filter((h) => !referenced.has(h));

    return {
      ok:
        missingFiles.length === 0 &&
        orphanFiles.length === 0 &&
        sizeMismatches.length === 0 &&
        danglingReferences.length === 0,
      missingFiles,
      orphanFiles,
      sizeMismatches,
      danglingReferences,
      unreferencedBlobs,
    };
  }
}

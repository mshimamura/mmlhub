/**
 * SQLite connection + migration mechanism (Phase 4 T1,
 * PHASE4_DB_SCHEMA §4).
 *
 * - node:sqlite (Node >= 22.5; verified on Node 24). No dependencies.
 * - Migrations are numbered SQL files in ./migrations/, applied only
 *   by an explicit command (scripts/migrate.ts), never implicitly at
 *   server startup. Startup refuses to run with pending migrations
 *   (assertMigrated) per the design's initial proposal.
 * - Each migration runs in one transaction and is recorded in
 *   schema_migrations with a SHA-256 checksum of the file, so editing
 *   an already-applied migration is detected instead of silently
 *   diverging between hosts.
 * - No down-migrations: recovery is backup restore (undecided in the
 *   design; this keeps the initial proposal).
 */
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nowIso } from "./security.ts";

export type Db = DatabaseSync;

export const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "migrations",
);

export interface Migration {
  version: number;
  name: string;
  path: string;
  sql: string;
  checksum: string;
}

export function openDatabase(dbPath: string): Db {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

/** Run fn inside a transaction; roll back on throw. Synchronous:
 *  node:sqlite is synchronous, so no await may happen inside fn. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function listMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();
  const migrations = files.map((file) => {
    const sql = readFileSync(join(dir, file), "utf8");
    return {
      version: Number(file.slice(0, 4)),
      name: file,
      path: join(dir, file),
      sql,
      checksum: createHash("sha256").update(sql, "utf8").digest("hex"),
    };
  });
  const seen = new Set<number>();
  for (const m of migrations) {
    if (seen.has(m.version)) {
      throw new Error(`duplicate migration version ${m.version} (${m.name})`);
    }
    seen.add(m.version);
  }
  return migrations;
}

function ensureSchemaMigrations(db: Db): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version INTEGER PRIMARY KEY,
       name TEXT NOT NULL,
       checksum TEXT NOT NULL,
       applied_at TEXT NOT NULL
     )`,
  );
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string;
  applied_at: string;
}

function appliedMigrations(db: Db): AppliedRow[] {
  ensureSchemaMigrations(db);
  return db
    .prepare("SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version")
    .all() as unknown as AppliedRow[];
}

/** Migrations not yet applied. Throws if an applied migration's file
 *  changed (checksum mismatch) or the DB is newer than this code. */
export function pendingMigrations(db: Db, dir: string = MIGRATIONS_DIR): Migration[] {
  const all = listMigrations(dir);
  const applied = appliedMigrations(db);
  const byVersion = new Map(all.map((m) => [m.version, m]));
  for (const row of applied) {
    const file = byVersion.get(row.version);
    if (!file) {
      throw new Error(
        `database has migration ${row.version} (${row.name}) which this code does not know; refusing to run against a newer schema`,
      );
    }
    if (file.checksum !== row.checksum) {
      throw new Error(
        `migration ${row.name} was modified after being applied (checksum mismatch); add a new migration instead`,
      );
    }
  }
  const appliedVersions = new Set(applied.map((r) => r.version));
  return all.filter((m) => !appliedVersions.has(m.version));
}

/**
 * A migration whose first line is `-- mml:foreign-keys-off` runs with
 * PRAGMA foreign_keys=OFF (SQLite's documented table-rebuild
 * procedure: the pragma is a no-op inside a transaction, so it must
 * be set before BEGIN). PRAGMA foreign_key_check must pass before
 * the transaction commits, and enforcement is restored afterwards.
 */
function needsForeignKeysOff(migration: Migration): boolean {
  return migration.sql.startsWith("-- mml:foreign-keys-off");
}

/** Apply all pending migrations in order. Returns applied names. */
export function applyMigrations(db: Db, dir: string = MIGRATIONS_DIR): string[] {
  const pending = pendingMigrations(db, dir);
  const appliedNames: string[] = [];
  for (const migration of pending) {
    const fkOff = needsForeignKeysOff(migration);
    if (fkOff) db.exec("PRAGMA foreign_keys = OFF");
    try {
      transaction(db, () => {
        db.exec(migration.sql);
        if (fkOff) {
          const violations = db
            .prepare("PRAGMA foreign_key_check")
            .all() as unknown as Array<Record<string, unknown>>;
          if (violations.length > 0) {
            throw new Error(
              `migration ${migration.name} left ${violations.length} foreign key violation(s); rolling back`,
            );
          }
        }
        db.prepare(
          "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
        ).run(migration.version, migration.name, migration.checksum, nowIso());
      });
    } finally {
      if (fkOff) db.exec("PRAGMA foreign_keys = ON");
    }
    appliedNames.push(migration.name);
  }
  return appliedNames;
}

/** Startup guard: stop instead of running against an unmigrated DB. */
export function assertMigrated(db: Db, dir: string = MIGRATIONS_DIR): void {
  const pending = pendingMigrations(db, dir);
  if (pending.length > 0) {
    throw new Error(
      `unapplied database migrations: ${pending.map((m) => m.name).join(", ")}. ` +
        `Run the explicit migration command first: node scripts/migrate.ts`,
    );
  }
}

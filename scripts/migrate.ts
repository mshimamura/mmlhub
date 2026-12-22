/**
 * Apply pending Phase 4 database migrations (explicit command;
 * PHASE4_DB_SCHEMA §4). Usage:
 *   node scripts/migrate.ts [--status]
 * Data location: MML_DATA_DIR (default <repo>/data), MML_DB_PATH,
 * MML_BLOB_DIR. See docs/PHASE4_T1_T3_NOTES.md.
 */
import { loadConfig } from "../apps/api/src/config.ts";
import {
  applyMigrations,
  openDatabase,
  pendingMigrations,
} from "../apps/api/src/db.ts";

const config = loadConfig();
const db = openDatabase(config.dbPath);
try {
  if (process.argv.includes("--status")) {
    const pending = pendingMigrations(db);
    console.log(`database: ${config.dbPath}`);
    if (pending.length === 0) console.log("migrations: up to date");
    else {
      console.log(`pending migrations (${pending.length}):`);
      for (const m of pending) console.log(`  ${m.name}`);
    }
  } else {
    const applied = applyMigrations(db);
    console.log(`database: ${config.dbPath}`);
    if (applied.length === 0) console.log("migrations: already up to date");
    else for (const name of applied) console.log(`applied: ${name}`);
  }
} finally {
  db.close();
}

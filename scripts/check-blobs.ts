/**
 * Blob integrity check (PHASE4_DB_SCHEMA §5): DB -> FS and FS -> DB.
 * Also runs PRAGMA integrity_check / foreign_key_check on the DB.
 * Report only; nothing is repaired or deleted. Exit code 1 when
 * problems are found. Usage: node scripts/check-blobs.ts
 */
import { BlobStore } from "../apps/api/src/blob.ts";
import { loadConfig } from "../apps/api/src/config.ts";
import { assertMigrated, openDatabase } from "../apps/api/src/db.ts";
import { databaseHealthProblems } from "../apps/api/src/maintenance.ts";

const config = loadConfig();
const db = openDatabase(config.dbPath);
try {
  assertMigrated(db);
  const report = new BlobStore(db, config.blobDir).checkIntegrity();
  console.log(`database: ${config.dbPath}`);
  console.log(`blob dir: ${config.blobDir}`);
  console.log(`missing files (DB row, no file): ${report.missingFiles.length}`);
  for (const h of report.missingFiles) console.log(`  ${h}`);
  console.log(`orphan files (file, no DB row): ${report.orphanFiles.length}`);
  for (const h of report.orphanFiles) console.log(`  ${h}`);
  console.log(`size mismatches: ${report.sizeMismatches.length}`);
  for (const m of report.sizeMismatches) {
    console.log(`  ${m.hash}: db=${m.dbSize} file=${m.fileSize}`);
  }
  console.log(`dangling references: ${report.danglingReferences.length}`);
  for (const d of report.danglingReferences) {
    console.log(`  ${d.table}.${d.column} -> ${d.hash}`);
  }
  console.log(
    `unreferenced blobs (GC candidates, not an error): ${report.unreferencedBlobs.length}`,
  );
  const dbProblems = databaseHealthProblems(db);
  for (const p of dbProblems) console.log(`database problem: ${p}`);
  const ok = report.ok && dbProblems.length === 0;
  console.log(ok ? "integrity: OK" : "integrity: PROBLEMS FOUND");
  if (!ok) process.exit(1);
} finally {
  db.close();
}

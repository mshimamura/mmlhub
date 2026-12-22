/**
 * Create a backup set (Phase 4 T7, PHASE4_DB_SCHEMA §7): a
 * consistent DB snapshot (VACUUM INTO) plus every blob recorded in
 * that snapshot, hash-verified, with a manifest.json describing the
 * set. The set is built in a staging directory and moved into place
 * only after self-verification; a failed backup leaves nothing
 * behind and never overwrites an existing destination.
 *
 *   node scripts/backup.ts [--out <dir>] [--dry-run] [--json]
 *
 * Without --out, the set goes to <MML_BACKUP_DIR or
 * <dataDir>/backups>/backup-<timestamp>. Backup is non-destructive,
 * so it runs for real unless --dry-run is given. Do not run purge/GC
 * concurrently with a backup. Frequency / generations / destination
 * / encryption are undecided (B4); automation is Phase 5.
 * Verify a set with scripts/verify-backup.ts, restore with
 * scripts/restore-backup.ts.
 */
import { loadConfig } from "../apps/api/src/config.ts";
import { openDatabase } from "../apps/api/src/db.ts";
import {
  createBackup,
  defaultBackupDir,
  parseCliArgs,
  planBackup,
} from "../apps/api/src/maintenance.ts";

const HELP = `usage: backup.ts [--out <dir>] [--dry-run] [--json]
Creates a verified backup set (DB snapshot + blobs + manifest).`;

let args;
try {
  args = parseCliArgs(process.argv.slice(2), {
    flags: ["dry-run", "json", "help"],
    values: ["out"],
  });
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  console.error(HELP);
  process.exit(2);
}
if (args.flags.has("help")) {
  console.log(HELP);
  process.exit(0);
}

const config = loadConfig();
const outDir = args.values.get("out") ?? defaultBackupDir(config, new Date());
const db = openDatabase(config.dbPath);
try {
  // Deliberately no assertMigrated: backing up must also work before
  // applying a migration. planBackup warns about schema state.
  if (args.flags.has("dry-run")) {
    const plan = planBackup(db, config, outDir);
    if (args.flags.has("json")) {
      console.log(JSON.stringify({ dryRun: true, plan }, null, 2));
    } else {
      console.log("mode: dry-run (nothing written)");
      console.log(`would create backup at: ${plan.outDir}`);
      console.log(`database: ${plan.dbPath}`);
      console.log(`blob dir: ${plan.blobDir}`);
      console.log(
        `blobs: ${plan.blobRows} (${plan.referencedBlobs} referenced), ` +
          `orphan files ignored: ${plan.orphanFilesIgnored}`,
      );
      for (const w of plan.warnings) console.log(`warning: ${w}`);
    }
  } else {
    const { manifest, outDir: created, warnings } = createBackup(db, config, outDir);
    if (args.flags.has("json")) {
      console.log(JSON.stringify({ dryRun: false, outDir: created, manifest, warnings }, null, 2));
    } else {
      console.log(`backup created: ${created}`);
      console.log(
        `database: ${manifest.database.sizeBytes} bytes, sha256=${manifest.database.sha256}`,
      );
      console.log(
        `blobs: ${manifest.counts.blobs} (${manifest.counts.referencedBlobs} referenced), ` +
          `orphan files ignored: ${manifest.counts.orphanFilesIgnored}`,
      );
      for (const w of warnings) console.log(`warning: ${w}`);
      console.log(`verify with: node scripts/verify-backup.ts --from ${created}`);
    }
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
} finally {
  db.close();
}

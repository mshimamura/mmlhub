/**
 * Restore a backup set into the configured data location
 * (Phase 4 T7, PHASE4_DB_SCHEMA §7). DRY-RUN BY DEFAULT: the backup
 * is verified and the plan printed; nothing is replaced without
 * --apply, and replacing existing data additionally needs --force.
 *
 *   node scripts/restore-backup.ts --from <dir> [--apply] [--force]
 *                                  [--json]
 *
 * STOP THE SERVER before --apply: a running server keeps the old
 * files open and must not write during the swap. The restored tree
 * is staged and hash-verified before swapping; the previous
 * database and blob directory are renamed aside
 * (*.pre-restore-<timestamp>), never deleted — remove them manually
 * after confirming the restore. If the backup predates migrations,
 * run scripts/migrate.ts before starting the server, then
 * scripts/check-blobs.ts.
 * Target: MML_DATA_DIR / MML_DB_PATH / MML_BLOB_DIR.
 */
import { loadConfig } from "../apps/api/src/config.ts";
import { applyRestore, parseCliArgs, planRestore } from "../apps/api/src/maintenance.ts";

const HELP = `usage: restore-backup.ts --from <dir> [--apply] [--force] [--json]
Dry-run by default. Stop the server before --apply.`;

let args;
try {
  args = parseCliArgs(process.argv.slice(2), {
    flags: ["apply", "force", "json", "help"],
    values: ["from"],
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
const from = args.values.get("from");
if (!from) {
  console.error(HELP);
  process.exit(2);
}

const config = loadConfig();
const apply = args.flags.has("apply");
try {
  if (!apply) {
    const plan = planRestore(config, from);
    if (args.flags.has("json")) {
      console.log(JSON.stringify({ dryRun: true, plan }, null, 2));
    } else {
      console.log("mode: dry-run (pass --apply to restore; stop the server first)");
      console.log(`backup: ${plan.backupDir}`);
      console.log(
        `backup verification: ${plan.verification.ok ? "OK" : "PROBLEMS FOUND"}`,
      );
      for (const p of plan.verification.problems) console.log(`  problem: ${p}`);
      console.log(`target database: ${plan.targetDbPath} (${plan.targetDbExists ? "exists" : "absent"})`);
      console.log(
        `target blob dir: ${plan.targetBlobDir} (${plan.targetBlobFileCount} file(s))`,
      );
      if (plan.requiresForce) {
        console.log("target already contains data: --apply will also need --force");
        console.log("previous data will be renamed aside (*.pre-restore-*), not deleted");
      }
      for (const w of plan.warnings) console.log(`warning: ${w}`);
    }
    if (!plan.verification.ok) process.exit(1);
  } else {
    const result = applyRestore(config, from, { force: args.flags.has("force") });
    if (args.flags.has("json")) {
      console.log(JSON.stringify({ dryRun: false, result }, null, 2));
    } else {
      console.log(`restored from: ${result.backupDir}`);
      console.log(`database: ${result.targetDbPath}`);
      console.log(`blob dir: ${result.targetBlobDir} (${result.restoredBlobs} blob(s))`);
      console.log(`previous database kept aside: ${result.previousDbAside ?? "none (target was empty)"}`);
      console.log(
        `previous blob dir kept aside: ${result.previousBlobDirAside ?? "none (target was empty)"}`,
      );
      if (result.pendingMigrations.length > 0) {
        console.log(
          `next: node scripts/migrate.ts (pending: ${result.pendingMigrations.join(", ")}), ` +
            `then node scripts/check-blobs.ts, then start the server`,
        );
      } else {
        console.log(
          `post-restore integrity: ${result.integrityOk ? "OK" : "PROBLEMS (see warnings)"}`,
        );
        console.log("next: node scripts/check-blobs.ts, then start the server");
      }
      for (const w of result.warnings) console.log(`warning: ${w}`);
    }
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

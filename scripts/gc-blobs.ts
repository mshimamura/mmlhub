/**
 * Blob garbage collection (Phase 4 T7, PHASE4_DB_SCHEMA §6).
 * DRY-RUN BY DEFAULT: nothing is deleted or stamped without --apply.
 *
 *   node scripts/gc-blobs.ts [--apply] [--grace-days <n>]
 *                            [--now <ISO>] [--json]
 *
 * A blob is deleted only when nothing references it (reverse lookup
 * over every referencing table) AND it has been unreferenced for at
 * least the grace period. The first --apply run stamps newly
 * unreferenced blobs (unreferenced_since); a later run deletes them
 * once the grace period has passed. Blobs orphaned by purge are
 * already stamped at purge time. Orphan files (no DB row) at their
 * hash location are deleted by mtime + grace; anything else on disk
 * is reported and never touched. Referenced blobs are never deleted.
 * Grace days are undecided in the design: MML_BLOB_GC_GRACE_DAYS
 * (provisional default 7) or --grace-days (0 = no grace, explicit).
 * Run with the server stopped if possible; references are re-checked
 * immediately before each deletion either way.
 */
import { BlobStore } from "../apps/api/src/blob.ts";
import { loadConfig } from "../apps/api/src/config.ts";
import { assertMigrated, openDatabase } from "../apps/api/src/db.ts";
import {
  applyGc,
  nonNegativeIntArg,
  parseCliArgs,
  parseNow,
  planGc,
} from "../apps/api/src/maintenance.ts";

const HELP = `usage: gc-blobs.ts [--apply] [--grace-days <n>] [--now <ISO>] [--json]
Dry-run by default. --apply stamps unreferenced blobs and deletes
those past the grace period.`;

let args;
try {
  args = parseCliArgs(process.argv.slice(2), {
    flags: ["apply", "json", "help"],
    values: ["grace-days", "now"],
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
let now;
try {
  now = parseNow(args.values.get("now"));
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(2);
}
let graceDays;
try {
  graceDays = nonNegativeIntArg(args, "grace-days") ?? config.blobGcGraceDays;
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(2);
}
const apply = args.flags.has("apply");
const db = openDatabase(config.dbPath);
try {
  assertMigrated(db);
  const blobs = new BlobStore(db, config.blobDir);
  const plan = planGc(db, blobs, { now, graceDays });
  const result = apply ? applyGc(db, blobs, plan, { now, graceDays }) : null;
  if (args.flags.has("json")) {
    console.log(JSON.stringify({ dryRun: !apply, plan, result }, null, 2));
  } else {
    console.log(`database: ${config.dbPath}`);
    console.log(`blob dir: ${config.blobDir}`);
    console.log(`mode: ${apply ? "APPLY" : "dry-run (pass --apply to delete)"}`);
    console.log(`grace days: ${graceDays} (undecided; provisional)`);
    console.log(`referenced blobs (never deleted): ${plan.referencedBlobCount}`);
    console.log(`unreferenced, to stamp: ${plan.markUnreferenced.length}`);
    for (const h of plan.markUnreferenced) console.log(`  stamp ${h}`);
    console.log(`unreferenced, in grace: ${plan.keepInGrace.length}`);
    for (const k of plan.keepInGrace) {
      console.log(`  keep ${k.hash} until ${k.deleteAfter}`);
    }
    console.log(`unreferenced, past grace (delete): ${plan.deleteBlobs.length}`);
    for (const d of plan.deleteBlobs) console.log(`  delete ${d.hash} (${d.sizeBytes} bytes)`);
    console.log(`orphan files past grace (delete): ${plan.deleteOrphanFiles.length}`);
    for (const o of plan.deleteOrphanFiles) console.log(`  delete orphan ${o.relativePath}`);
    console.log(`orphan files in grace: ${plan.keepOrphanFiles.length}`);
    for (const o of plan.keepOrphanFiles) {
      console.log(`  keep orphan ${o.relativePath} until ${o.deleteAfter}`);
    }
    if (plan.ignoredFiles.length > 0) {
      console.log(`ignored files (never deleted by GC): ${plan.ignoredFiles.length}`);
      for (const f of plan.ignoredFiles) console.log(`  ${f}`);
    }
    if (result) {
      console.log(
        `applied: stamped=${result.markedUnreferenced.length}, ` +
          `cleared=${result.clearedMarks.length}, deletedBlobs=${result.deletedBlobs.length}, ` +
          `deletedOrphans=${result.deletedOrphanFiles.length}, ` +
          `bytesReclaimed=${result.bytesReclaimed}`,
      );
      for (const s of result.skipped) console.log(`  skipped ${s.hash}: ${s.reason}`);
      for (const f of result.fileRemovalFailures) {
        console.log(`  file removal failed ${f.hash}: ${f.error} (orphan; next GC run collects it)`);
      }
    }
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
} finally {
  db.close();
}

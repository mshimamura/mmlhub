/**
 * Physically delete soft-deleted / admin-deleted projects whose
 * grace period has elapsed (Phase 4 T7, PHASE4_DB_SCHEMA §6).
 * DRY-RUN BY DEFAULT: nothing is deleted without --apply.
 *
 *   node scripts/purge-deleted.ts [--apply] [--project-id <id>]
 *                                 [--retention-days <n>] [--now <ISO>]
 *                                 [--json]
 *
 * Works with an unfinished rights claim (received / under_review /
 * action_taken) or an active compile job are held and reported.
 * admin_actions and rights_claims are retained. Blob files are not
 * deleted here; run scripts/gc-blobs.ts after its grace period.
 * Grace days are undecided in the design: MML_DELETE_RETENTION_DAYS
 * (provisional default 30) or --retention-days. --now overrides the
 * clock (testing / reproducible ops); using a future --now with
 * --apply purges early, so treat it as a deliberate override.
 * Data location: MML_DATA_DIR / MML_DB_PATH / MML_BLOB_DIR.
 */
import { loadConfig } from "../apps/api/src/config.ts";
import { assertMigrated, openDatabase } from "../apps/api/src/db.ts";
import {
  applyPurge,
  nonNegativeIntArg,
  parseCliArgs,
  parseNow,
  planPurge,
} from "../apps/api/src/maintenance.ts";

const HELP = `usage: purge-deleted.ts [--apply] [--project-id <id>]
                        [--retention-days <n>] [--now <ISO>] [--json]
Dry-run by default. --apply physically deletes eligible projects.`;

let args;
try {
  args = parseCliArgs(process.argv.slice(2), {
    flags: ["apply", "json", "help"],
    values: ["project-id", "retention-days", "now"],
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
let retentionDays;
try {
  retentionDays = nonNegativeIntArg(args, "retention-days") ?? config.deleteRetentionDays;
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(2);
}
const apply = args.flags.has("apply");
const db = openDatabase(config.dbPath);
try {
  assertMigrated(db);
  const candidates = planPurge(db, {
    now,
    retentionDays,
    projectId: args.values.get("project-id"),
  });
  if (args.values.get("project-id") && candidates.length === 0) {
    console.error(`project not found: ${args.values.get("project-id")}`);
    process.exit(1);
  }
  const results = [];
  if (apply) {
    for (const candidate of candidates.filter((c) => c.eligible)) {
      results.push(applyPurge(db, candidate, { now, retentionDays }));
    }
  }
  if (args.flags.has("json")) {
    console.log(
      JSON.stringify(
        { dryRun: !apply, now: now.toISOString(), retentionDays, candidates, results },
        null,
        2,
      ),
    );
  } else {
    console.log(`database: ${config.dbPath}`);
    console.log(`mode: ${apply ? "APPLY" : "dry-run (pass --apply to delete)"}`);
    console.log(`retention days: ${retentionDays} (undecided; provisional)`);
    if (candidates.length === 0) console.log("no deleted projects");
    for (const c of candidates) {
      const state = c.eligible
        ? apply
          ? "PURGED"
          : "eligible"
        : !c.graceElapsed
          ? "in grace period"
          : "HELD";
      console.log(
        `${c.projectId}: ${state}, purgeAfter=${c.purgeAfter} (${c.purgeAfterBasis}), ` +
          `deletedAt=${c.deletedAt ?? "-"}, moderation=${c.moderationState}, ` +
          `versions=${c.counts.versions}, jobs=${c.counts.compileJobs}, ` +
          `artifacts=${c.counts.artifacts}, cache=${c.counts.artifactCache}`,
      );
      for (const hold of c.holds) console.log(`  hold: ${hold}`);
    }
    for (const r of results) {
      console.log(
        `purged ${r.projectId}: ${r.blobsMarkedUnreferenced.length} blob(s) marked ` +
          `unreferenced for GC, retained ${r.retainedClaims} claim(s), ` +
          `${r.retainedAdminActions} admin action(s)`,
      );
    }
    if (!apply && candidates.some((c) => c.eligible)) {
      console.log("re-run with --apply to physically delete the eligible project(s)");
    }
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
} finally {
  db.close();
}

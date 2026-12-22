/**
 * Verify a backup set against its manifest (Phase 4 T7,
 * PHASE4_DB_SCHEMA §7): database size/SHA-256, integrity_check,
 * foreign_key_check, every manifest blob present with matching
 * size and content hash, no unlisted blob files, manifest rows in
 * agreement with the snapshot DB. Read-only. Exit code 1 on any
 * problem.
 *
 *   node scripts/verify-backup.ts --from <dir> [--json]
 */
import { parseCliArgs, verifyBackup } from "../apps/api/src/maintenance.ts";

const HELP = `usage: verify-backup.ts --from <dir> [--json]`;

let args;
try {
  args = parseCliArgs(process.argv.slice(2), {
    flags: ["json", "help"],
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

const verification = verifyBackup(from);
if (args.flags.has("json")) {
  console.log(JSON.stringify(verification, null, 2));
} else {
  console.log(`backup: ${verification.backupDir}`);
  if (verification.manifest) {
    console.log(`created: ${verification.manifest.createdAt}`);
    console.log(
      `blobs: ${verification.manifest.counts.blobs} ` +
        `(${verification.manifest.counts.referencedBlobs} referenced)`,
    );
    console.log(
      `schema migrations: ${verification.manifest.database.schemaMigrations
        .map((m) => m.version)
        .join(", ") || "none"}`,
    );
  }
  for (const w of verification.warnings) console.log(`warning: ${w}`);
  for (const p of verification.problems) console.log(`problem: ${p}`);
  console.log(verification.ok ? "backup verification: OK" : "backup verification: PROBLEMS FOUND");
}
if (!verification.ok) process.exit(1);

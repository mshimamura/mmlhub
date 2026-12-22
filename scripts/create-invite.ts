/**
 * Issue a registration invite code from the CLI (the same operation
 * as POST /api/v1/admin/invites, for bootstrap/ops without a logged-in
 * admin session). The plaintext code is printed once; only its hash
 * is stored.
 *
 * Usage: node scripts/create-invite.ts [--expires-in-days N] [--created-by USERNAME]
 * N=0 means no expiry. Default expiry is MML_INVITE_TTL_DAYS (30).
 */
import { loadConfig } from "../apps/api/src/config.ts";
import { assertMigrated, openDatabase, transaction } from "../apps/api/src/db.ts";
import { issueInvite, recordAdminAction } from "../apps/api/src/phase4.ts";

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const config = loadConfig();
const expiresArg = arg("--expires-in-days");
const expiresInDays =
  expiresArg === undefined ? config.inviteTtlDays : Number(expiresArg);
if (!Number.isInteger(expiresInDays) || expiresInDays < 0) {
  console.error("--expires-in-days must be a non-negative integer (0 = no expiry)");
  process.exit(2);
}

const db = openDatabase(config.dbPath);
try {
  assertMigrated(db);
  let createdBy: string | null = null;
  const createdByName = arg("--created-by");
  if (createdByName) {
    const row = db
      .prepare("SELECT id, role FROM users WHERE username_lower = ?")
      .get(createdByName.toLowerCase()) as unknown as
      | { id: string; role: string }
      | undefined;
    if (!row) {
      console.error(`user not found: ${createdByName}`);
      process.exit(1);
    }
    createdBy = row.id;
  }
  const invite = transaction(db, () => {
    const issued = issueInvite(db, createdBy, expiresInDays);
    if (createdBy) {
      recordAdminAction(
        db,
        createdBy,
        "create_invite",
        "invite",
        issued.id,
        "invite issued via CLI",
      );
    }
    return issued;
  });
  console.log(`invite id: ${invite.id}`);
  console.log(`invite code (shown once): ${invite.code}`);
  console.log(`expires at: ${invite.expiresAt ?? "(no expiry)"}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
} finally {
  db.close();
}

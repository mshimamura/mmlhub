/**
 * Create the initial administrator account (Phase 4 T2 bootstrap).
 *
 * Usage:
 *   node scripts/migrate.ts            # first, if not done
 *   MML_ADMIN_PASSWORD='...' node scripts/create-admin.ts --username admin [--email a@example.com]
 *
 * The password is read from the MML_ADMIN_PASSWORD environment
 * variable by default so it does not land in shell history; passing
 * --password <value> also works but is discouraged for that reason.
 * Only a scrypt hash is stored (see apps/api/src/security.ts for the
 * Argon2id deviation note); the plaintext is never printed or saved.
 *
 * Refuses to run while migrations are unapplied, and refuses to
 * create a second admin unless --allow-additional-admin is given.
 */
import { loadConfig } from "../apps/api/src/config.ts";
import { assertMigrated, openDatabase } from "../apps/api/src/db.ts";
import { createUser } from "../apps/api/src/phase4.ts";

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const username = arg("--username");
const email = arg("--email");
const password = arg("--password") ?? process.env.MML_ADMIN_PASSWORD;
if (!username) {
  console.error("usage: create-admin.ts --username <name> [--email <addr>]");
  console.error("password: set MML_ADMIN_PASSWORD (preferred) or pass --password");
  process.exit(2);
}
if (!password) {
  console.error("no password: set MML_ADMIN_PASSWORD or pass --password");
  process.exit(2);
}

const config = loadConfig();
if (password.length < config.passwordMinLength) {
  console.error(`password must be at least ${config.passwordMinLength} characters`);
  process.exit(2);
}
const db = openDatabase(config.dbPath);
try {
  assertMigrated(db);
  const existing = db
    .prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'")
    .get() as unknown as { n: number };
  if (existing.n > 0 && !process.argv.includes("--allow-additional-admin")) {
    console.error(
      "an admin account already exists; pass --allow-additional-admin to create another",
    );
    process.exit(1);
  }
  const user = await createUser(db, {
    username,
    password,
    email: email ?? null,
    role: "admin",
  });
  console.log(`created admin user: ${user.username} (${user.id})`);
  console.log("next: log in via POST /api/v1/auth/login, then issue invites");
  console.log("      via POST /api/v1/admin/invites or scripts/create-invite.ts");
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
} finally {
  db.close();
}

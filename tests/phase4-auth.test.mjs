// Phase 4 T1/T2 tests: migrations, blob store, auth/invite/session.
// Run: node tests/phase4-auth.test.mjs
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BlobStore } from "../apps/api/src/blob.ts";
import {
  applyMigrations,
  assertMigrated,
  openDatabase,
  pendingMigrations,
} from "../apps/api/src/db.ts";
import { createUser } from "../apps/api/src/phase4.ts";
import { createAppServer } from "../apps/api/src/server.ts";
import {
  Client,
  migrate,
  startServer,
  tempConfig,
  withDb,
} from "./phase4-helpers.mjs";

/* ---------------- T1: migrations ---------------- */
{
  const { config } = tempConfig();
  const db = openDatabase(config.dbPath);
  assert.equal(pendingMigrations(db).length, 5, "pending migrations on empty DB (0001 + 0002 T4/T6 + 0003 T7 + 0004 Phase5 + 0005 preview jobs)");
  assert.throws(() => assertMigrated(db), /unapplied database migrations/);
  assert.deepEqual(applyMigrations(db), [
    "0001_phase4.sql",
    "0002_phase4_compile_admin.sql",
    "0003_phase4_deletion_gc.sql",
    "0004_phase5_ops.sql",
    "0005_preview_compile_jobs.sql",
  ]);
  assert.deepEqual(applyMigrations(db), [], "migration is idempotent");
  assertMigrated(db);
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name);
  for (const expected of [
    "users", "invites", "sessions", "projects", "project_drafts",
    "project_versions", "project_files", "draft_files", "blobs",
    "compile_jobs", "artifacts", "trace_documents", "artifact_cache",
    "tags", "project_tags", "rights_claims", "admin_actions",
    "schema_migrations", "login_attempts",
  ]) {
    assert.ok(tables.includes(expected), `table ${expected} exists`);
  }
  // Editing an applied migration is detected via checksum.
  db.prepare("UPDATE schema_migrations SET checksum = 'tampered'").run();
  assert.throws(() => pendingMigrations(db), /checksum mismatch/);
  db.close();
  console.log("migration ok");
}

/* Unmigrated DB: server startup stops (PHASE4_DB_SCHEMA §4). */
{
  const { config } = tempConfig();
  assert.throws(
    () => createAppServer({ phase4: config }),
    /unapplied database migrations.*scripts\/migrate\.ts/s,
  );
  console.log("unmigrated startup stop ok");
}

/* ---------------- T1: blob store ---------------- */
{
  const { config } = tempConfig();
  migrate(config);
  const db = openDatabase(config.dbPath);
  const blobs = new BlobStore(db, config.blobDir);
  const data = Buffer.from("hello blob");
  const ref = blobs.put(data);
  assert.equal(ref.sizeBytes, data.length);
  assert.deepEqual(blobs.get(ref.hash), data, "blob round trip");
  assert.deepEqual(blobs.put(data), ref, "identical content is idempotent");
  assert.equal(blobs.referenceCount(ref.hash), 0);
  assert.equal(blobs.checkIntegrity().ok, true);
  assert.deepEqual(blobs.checkIntegrity().unreferencedBlobs, [ref.hash]);

  // Reference it from a draft and reverse-lookup.
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, username, username_lower, password_hash, created_at, updated_at)
     VALUES ('u1', 'u1', 'u1', 'x', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO projects (id, owner_id, title, format_id, work_kind, created_at, updated_at)
     VALUES ('p1', 'u1', 't', 'mucom88-muc', 'original', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO project_drafts (project_id, source_blob_ref, updated_at)
     VALUES ('p1', ?, ?)`,
  ).run(ref.hash, now);
  assert.deepEqual(blobs.references(ref.hash), [
    { table: "project_drafts", column: "source_blob_ref", count: 1 },
  ]);
  assert.equal(blobs.checkIntegrity().ok, true);
  assert.deepEqual(blobs.checkIntegrity().unreferencedBlobs, []);

  // Break it three ways; the check must detect each direction.
  const other = blobs.put(Buffer.from("other content"));
  rmSync(blobs.pathFor(ref.hash));
  let report = blobs.checkIntegrity();
  assert.equal(report.ok, false);
  assert.deepEqual(report.missingFiles, [ref.hash], "missing file detected");

  writeFileSync(blobs.pathFor(ref.hash), data); // restore
  const orphanHash = "a".repeat(64);
  const orphanPath = blobs.pathFor(orphanHash);
  execFileSync("mkdir", ["-p", join(config.blobDir, "aa", "aa")]);
  writeFileSync(orphanPath, "orphan");
  report = blobs.checkIntegrity();
  assert.deepEqual(report.orphanFiles, [orphanHash], "orphan file detected");
  rmSync(orphanPath);

  writeFileSync(blobs.pathFor(other.hash), "short");
  report = blobs.checkIntegrity();
  assert.equal(report.sizeMismatches.length, 1, "size mismatch detected");
  assert.equal(report.sizeMismatches[0].hash, other.hash);
  db.close();
  console.log("blob ok");
}

/* ---------------- T2: CLI bootstrap ---------------- */
const cliSecrets = [];
{
  const { dir, config } = tempConfig();
  const env = { ...process.env, MML_DATA_DIR: dir };
  const run = (args, extraEnv = {}) =>
    execFileSync("node", args, { env: { ...env, ...extraEnv }, encoding: "utf8" });
  assert.ok(run(["scripts/migrate.ts"]).includes("applied: 0001_phase4.sql"));
  const adminPassword = "cli-admin-password-9";
  cliSecrets.push(adminPassword);
  const out = run(["scripts/create-admin.ts", "--username", "rootadmin"], {
    MML_ADMIN_PASSWORD: adminPassword,
  });
  assert.ok(out.includes("created admin user: rootadmin"));
  assert.ok(!out.includes(adminPassword), "password not echoed");
  // Second admin is refused without the explicit flag.
  assert.throws(
    () =>
      run(["scripts/create-admin.ts", "--username", "second"], {
        MML_ADMIN_PASSWORD: "another-password-1",
      }),
    /already exists/,
  );
  const inviteOut = run(["scripts/create-invite.ts", "--created-by", "rootadmin"]);
  const code = inviteOut.match(/invite code \(shown once\): (\S+)/)[1];
  cliSecrets.push(code);

  const { server, base } = await startServer(config);
  try {
    const admin = new Client(base);
    const login = await admin.post("/api/v1/auth/login", {
      username: "rootadmin",
      password: adminPassword,
    });
    assert.equal(login.status, 200);
    assert.equal(login.json.user.role, "admin");
    const alice = new Client(base);
    const reg = await alice.post("/api/v1/auth/register", {
      username: "clialice",
      password: "alice-password-1",
      inviteCode: code,
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.json));
  } finally {
    server.close();
  }
  console.log("cli bootstrap ok");
}

/* ---------------- T2: auth API ---------------- */
{
  const { dir, config } = tempConfig({ loginMaxFailures: 3 });
  migrate(config);
  {
    const db = openDatabase(config.dbPath);
    try {
      await createUser(db, {
        username: "admin",
        password: "admin-password-1",
        role: "admin",
      });
    } finally {
      db.close();
    }
  }
  const { server, base } = await startServer(config);
  const secrets = [...cliSecrets, "admin-password-1"];
  try {
    const anon = new Client(base);
    // Registration requires an invite (A1).
    let r = await anon.post("/api/v1/auth/register", {
      username: "alice",
      password: "alice-password-1",
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, "invite_required");
    r = await anon.post("/api/v1/auth/register", {
      username: "alice",
      password: "alice-password-1",
      inviteCode: "bogus-code",
    });
    assert.equal(r.json.error.code, "invite_invalid");
    // Non-JSON mutations are rejected (simple-request CSRF guard).
    r = await anon.request("POST", "/api/v1/auth/register", {
      rawBody: "username=alice",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    assert.equal(r.status, 415);
    // Admin endpoints: anonymous 401, non-admin 403 (checked below).
    assert.equal((await anon.post("/api/v1/admin/invites", {})).status, 401);
    assert.equal((await anon.get("/api/v1/me")).status, 401);

    // Admin login: cookie attributes.
    const admin = new Client(base);
    r = await admin.post("/api/v1/auth/login", {
      username: "admin",
      password: "wrong-password",
    });
    assert.equal(r.status, 401);
    r = await admin.post("/api/v1/auth/login", {
      username: "ADMIN", // username lookup is case-insensitive
      password: "admin-password-1",
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const sessionCookie = admin.lastSetCookies.find((c) =>
      c.startsWith("mml_session="),
    );
    assert.ok(sessionCookie.includes("HttpOnly"), "session cookie HttpOnly");
    assert.ok(sessionCookie.includes("SameSite=Lax"), "session cookie SameSite");
    secrets.push(admin.cookies.get("mml_session"), admin.csrfToken);

    // CSRF: state change without the token is rejected.
    r = await admin.post("/api/v1/admin/invites", {}, { csrf: false });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, "csrf_failed");

    // Issue two invites; revoke one (reason required).
    const invite1 = (await admin.post("/api/v1/admin/invites", {})).json;
    const invite2 = (await admin.post("/api/v1/admin/invites", {})).json;
    assert.ok(invite1.code && invite1.expiresAt);
    secrets.push(invite1.code, invite2.code);
    r = await admin.delete(`/api/v1/admin/invites/${invite2.id}`, {});
    assert.equal(r.status, 400, "revoke requires a reason");
    r = await admin.delete(`/api/v1/admin/invites/${invite2.id}`, {
      reason: "test revocation",
    });
    assert.equal(r.status, 200);
    r = await anon.post("/api/v1/auth/register", {
      username: "mallory",
      password: "mallory-password-1",
      inviteCode: invite2.code,
    });
    assert.equal(r.json.error.code, "invite_revoked");

    // Invite list exposes metadata only, never codes or hashes.
    r = await admin.get("/api/v1/admin/invites");
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes(invite1.code));
    assert.ok(!r.text.includes("code_hash") && !r.text.includes("codeHash"));

    // Register alice with invite1; reuse and duplicate username fail.
    const alice = new Client(base);
    r = await alice.post("/api/v1/auth/register", {
      username: "alice",
      password: "alice-password-1",
      email: "alice@example.com",
      inviteCode: invite1.code,
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(r.json.user.email, "alice@example.com");
    secrets.push("alice-password-1", alice.cookies.get("mml_session"), alice.csrfToken);
    r = await anon.post("/api/v1/auth/register", {
      username: "bob",
      password: "bob-password-1",
      inviteCode: invite1.code,
    });
    assert.equal(r.json.error.code, "invite_used", "invite is single-use");
    const invite3 = (await admin.post("/api/v1/admin/invites", {})).json;
    secrets.push(invite3.code);
    r = await anon.post("/api/v1/auth/register", {
      username: "ALICE",
      password: "alice-password-2",
      inviteCode: invite3.code,
    });
    assert.equal(r.status, 409, "username unique case-insensitively");

    // Non-admin cannot issue invites.
    assert.equal((await alice.post("/api/v1/admin/invites", {})).status, 403);

    // /me, profile patch, username immutability.
    assert.equal((await alice.get("/api/v1/me")).json.user.username, "alice");
    r = await alice.patch("/api/v1/me", { displayName: "Alice A." });
    assert.equal(r.json.user.displayName, "Alice A.");
    r = await alice.patch("/api/v1/me", { username: "alice2" });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, "username_immutable");

    // Logout needs CSRF; afterwards the old cookie is dead.
    const oldSession = alice.cookies.get("mml_session");
    assert.equal(
      (await alice.post("/api/v1/auth/logout", undefined, { csrf: false })).status,
      403,
    );
    assert.equal((await alice.post("/api/v1/auth/logout")).status, 200);
    assert.equal((await alice.get("/api/v1/me")).status, 401);
    const replay = new Client(base);
    replay.cookies.set("mml_session", oldSession);
    assert.equal((await replay.get("/api/v1/me")).status, 401, "revoked session");

    // Login again; password change revokes other sessions.
    r = await alice.post("/api/v1/auth/login", {
      username: "alice",
      password: "alice-password-1",
    });
    assert.equal(r.status, 200);
    const sessionBeforeChange = alice.cookies.get("mml_session");
    secrets.push(sessionBeforeChange);
    r = await alice.post("/api/v1/me/password", {
      currentPassword: "not-the-password",
      newPassword: "alice-password-9",
    });
    assert.equal(r.status, 401);
    r = await alice.post("/api/v1/me/password", {
      currentPassword: "alice-password-1",
      newPassword: "alice-password-9",
    });
    assert.equal(r.status, 200);
    secrets.push("alice-password-9", alice.cookies.get("mml_session"), alice.csrfToken);
    const stale = new Client(base);
    stale.cookies.set("mml_session", sessionBeforeChange);
    assert.equal((await stale.get("/api/v1/me")).status, 401, "old session revoked");
    assert.equal((await alice.get("/api/v1/me")).status, 200, "new session works");
    r = await anon.post("/api/v1/auth/login", {
      username: "alice",
      password: "alice-password-1",
    });
    assert.equal(r.status, 401, "old password no longer works");

    // Expired session is rejected.
    withDb(config, (db) => {
      db.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    });
    assert.equal((await alice.get("/api/v1/me")).status, 401, "expired session");

    // Login rate limiting: 3 failures (config), then even the
    // correct password is refused with 429.
    const invite4 = await (async () => {
      const a = new Client(base);
      await a.post("/api/v1/auth/login", {
        username: "admin",
        password: "admin-password-1",
      });
      secrets.push(a.cookies.get("mml_session"), a.csrfToken);
      return (await a.post("/api/v1/admin/invites", {})).json;
    })();
    secrets.push(invite4.code);
    const bob = new Client(base);
    r = await bob.post("/api/v1/auth/register", {
      username: "bob",
      password: "bob-password-1",
      inviteCode: invite4.code,
    });
    assert.equal(r.status, 201);
    secrets.push("bob-password-1");
    await bob.post("/api/v1/auth/logout");
    for (let i = 0; i < 3; i++) {
      r = await anon.post("/api/v1/auth/login", {
        username: "bob",
        password: "wrong-password",
      });
      assert.equal(r.status, 401);
    }
    r = await anon.post("/api/v1/auth/login", {
      username: "bob",
      password: "bob-password-1",
    });
    assert.equal(r.status, 429, "rate limited after repeated failures");
    assert.equal(r.json.error.code, "too_many_login_attempts");
    console.log("auth api ok");
  } finally {
    server.close();
  }

  // No plaintext password / invite code / session or CSRF token in
  // any file under the data directory.
  await new Promise((r) => setTimeout(r, 50));
  const walk = (d) =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)],
    );
  for (const file of walk(dir)) {
    const bytes = readFileSync(file);
    for (const secret of secrets.filter(Boolean)) {
      assert.ok(
        !bytes.includes(Buffer.from(secret)),
        `plaintext secret leaked into ${file}`,
      );
    }
  }
  console.log("no plaintext secrets ok");
}

/* Expired invite code is rejected. */
{
  const { config } = tempConfig();
  migrate(config);
  let code;
  {
    const { issueInvite } = await import("../apps/api/src/phase4.ts");
    const db = openDatabase(config.dbPath);
    try {
      code = issueInvite(db, null, 30).code;
      db.prepare(
        "UPDATE invites SET expires_at = '2000-01-01T00:00:00.000Z'",
      ).run();
    } finally {
      db.close();
    }
  }
  const { server, base } = await startServer(config);
  try {
    const c = new Client(base);
    const r = await c.post("/api/v1/auth/register", {
      username: "lateuser",
      password: "late-password-1",
      inviteCode: code,
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, "invite_expired");
  } finally {
    server.close();
  }
  console.log("invite expiry ok");
}

/* Open registration mode (A1 setting) needs no invite. */
{
  const { config } = tempConfig({ registrationMode: "open" });
  migrate(config);
  const { server, base } = await startServer(config);
  try {
    const c = new Client(base);
    const r = await c.post("/api/v1/auth/register", {
      username: "openuser",
      password: "open-password-1",
    });
    assert.equal(r.status, 201);
  } finally {
    server.close();
  }
  console.log("open registration ok");
}

console.log("phase4-auth tests passed");

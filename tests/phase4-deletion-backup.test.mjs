// Phase 4 T7 tests: physical deletion (purge), blob GC, backup /
// verify / restore. Exercises the operator CLIs in scripts/ against
// a real server + DB. No mucomDotNET tools needed: versions /
// artifacts / cache rows are fabricated directly, everything else
// goes through the API.
// Run: node tests/phase4-deletion-backup.test.mjs
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { BlobStore } from "../apps/api/src/blob.ts";
import {
  applyMigrations,
  listMigrations,
  openDatabase,
  transaction,
} from "../apps/api/src/db.ts";
import { createUser } from "../apps/api/src/phase4.ts";
import { Client, migrate, startServer, tempConfig, withDb } from "./phase4-helpers.mjs";

const repoRoot = new URL("..", import.meta.url).pathname;
function cli(dataDir, script, args = []) {
  const res = spawnSync("node", [join(repoRoot, "scripts", script), ...args], {
    cwd: repoRoot,
    env: { ...process.env, MML_DATA_DIR: dataDir },
    encoding: "utf8",
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}
function cliOk(dataDir, script, args = []) {
  const res = cli(dataDir, script, args);
  assert.equal(res.status, 0, `${script} ${args.join(" ")}: ${res.stdout} ${res.stderr}`);
  return res.stdout;
}
const pastIso = (days) => new Date(Date.now() - days * 86400000).toISOString();
const futureIso = (days) => new Date(Date.now() + days * 86400000).toISOString();
function count(config, sql, ...params) {
  return withDb(config, (db) => db.prepare(sql).get(...params).n);
}

/* ---- migration 0003 on a populated pre-T7 database ---- */
{
  const { config } = tempConfig();
  const db = openDatabase(config.dbPath);
  const migrations = listMigrations();
  db.exec(
    `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL,
       checksum TEXT NOT NULL, applied_at TEXT NOT NULL)`,
  );
  for (const m of migrations.filter((m) => m.version <= 2)) {
    transaction(db, () => {
      db.exec(m.sql);
      db.prepare(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      ).run(m.version, m.name, m.checksum, new Date().toISOString());
    });
  }
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, username, username_lower, password_hash, role, created_at, updated_at)
     VALUES ('admin1', 'admin1', 'admin1', 'x', 'admin', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO projects (id, owner_id, title, format_id, work_kind, created_at, updated_at)
     VALUES ('p-old', 'admin1', 'old', 'mucom88-muc', 'original', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO rights_claims (id, project_id, claimant_contact, claim_detail, status, created_at, updated_at)
     VALUES ('claim-old', 'p-old', 'c@example.com', 'detail', 'rejected', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO admin_actions (id, admin_user_id, action, target_type, target_id, reason, related_claim_id, created_at)
     VALUES ('act-old', 'admin1', 'delete_project', 'project', 'p-old', 'reason', 'claim-old', ?)`,
  ).run(now);
  assert.deepEqual(applyMigrations(db), ["0003_phase4_deletion_gc.sql", "0004_phase5_ops.sql", "0005_preview_compile_jobs.sql"]);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM rights_claims WHERE id = 'claim-old'").get().n,
    1,
    "claim survives table rebuild",
  );
  assert.ok(
    db.prepare("PRAGMA table_info(blobs)").all().some((c) => c.name === "unreferenced_since"),
    "blobs.unreferenced_since added",
  );
  // The point of 0003: the project row can now be physically deleted
  // while the claim and audit rows stay.
  db.prepare("DELETE FROM projects WHERE id = 'p-old'").run();
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  assert.equal(
    db.prepare("SELECT project_id FROM rights_claims WHERE id = 'claim-old'").get().project_id,
    "p-old",
    "claim keeps historical project_id",
  );
  db.close();
  console.log("migration 0003 ok");
}

/* ---- setup: users, projects A (to purge) and B (survivor) ---- */
const { dir, config } = tempConfig();
migrate(config);
{
  const db = openDatabase(config.dbPath);
  try {
    await createUser(db, { username: "admin", password: "admin-password-1", role: "admin" });
    await createUser(db, { username: "alice", password: "alice-password-1" });
  } finally {
    db.close();
  }
}
const { server, base } = await startServer(config);
const admin = new Client(base);
await admin.post("/api/v1/auth/login", { username: "admin", password: "admin-password-1" });
const alice = new Client(base);
await alice.post("/api/v1/auth/login", { username: "alice", password: "alice-password-1" });
const aliceId = (await alice.get("/api/v1/me")).json.user.id;

async function makeProject(title, source) {
  const created = await alice.post("/api/v1/projects", { title, workKind: "original" });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const pid = created.json.project.id;
  assert.equal((await alice.put(`/api/v1/projects/${pid}/draft`, { source })).status, 200);
  return pid;
}
const sharedSource = "shared source text";
const projectA = await makeProject("Song A", sharedSource);
const projectB = await makeProject("Song B", sharedSource); // same blob as A
const attach = await alice.post(`/api/v1/projects/${projectA}/draft/files`, {
  path: "voice.bin",
  contentBase64: Buffer.from("attachment-bytes-a").toString("base64"),
});
assert.equal(attach.status, 201, JSON.stringify(attach.json));

// Fabricate published versions / artifacts / trace / cache for A and B.
const fabricated = withDb(config, (db) => {
  const blobs = new BlobStore(db, config.blobDir);
  const now = new Date().toISOString();
  const sharedBlob = blobs.put(Buffer.from(sharedSource));
  const artifactBlob = blobs.put(Buffer.from("artifact-bytes-a"));
  const traceBlob = blobs.put(Buffer.from("trace-bytes-a"));
  const cacheOnlyBlob = blobs.put(Buffer.from("wav-cache-a-only"));
  const cacheSharedBlob = blobs.put(Buffer.from("wav-cache-shared"));
  const jobOnlyBlob = blobs.put(Buffer.from("job-snapshot-only-b"));

  function version(projectId, number, sourceHash, manifestHash) {
    const jobId = randomUUID();
    db.prepare(
      `INSERT INTO compile_jobs (id, draft_project_id, requested_by, status, purpose,
         source_blob_ref, source_hash, dependency_manifest_hash, queued_at, finished_at)
       VALUES (?, ?, ?, 'succeeded', 'publish', ?, ?, ?, ?, ?)`,
    ).run(jobId, projectId, aliceId, sharedBlob.hash, sourceHash, manifestHash, now, now);
    const versionId = randomUUID();
    db.prepare(
      `INSERT INTO project_versions (id, project_id, version_number, source_blob_ref,
         source_hash, source_encoding, dependency_manifest, dependency_manifest_hash,
         license_id, compile_job_id, created_at)
       VALUES (?, ?, ?, ?, ?, 'utf-8', '[]', ?, 'all-rights-reserved', ?, ?)`,
    ).run(versionId, projectId, number, sharedBlob.hash, sourceHash, manifestHash, jobId, now);
    db.prepare(
      "UPDATE projects SET latest_version_id = ?, published_at = COALESCE(published_at, ?) WHERE id = ?",
    ).run(versionId, now, projectId);
    return { jobId, versionId };
  }
  const a1 = version(projectA, 1, "src-a-only", "manifest-a");
  version(projectA, 2, "src-shared", "manifest-shared");
  version(projectB, 1, "src-shared", "manifest-shared");
  db.prepare(
    `INSERT INTO artifacts (id, compile_job_id, kind, blob_ref, size_bytes)
     VALUES (?, ?, 'mub', ?, ?)`,
  ).run(randomUUID(), a1.jobId, artifactBlob.hash, artifactBlob.sizeBytes);
  db.prepare(
    `INSERT INTO trace_documents (id, compile_job_id, source_hash, events_blob_ref, precision)
     VALUES (?, ?, 'src-a-only', ?, 'source-accurate')`,
  ).run(randomUUID(), a1.jobId, traceBlob.hash);
  db.prepare(
    `INSERT INTO project_files (id, project_version_id, relative_path, blob_ref, size_bytes, content_hash)
     VALUES (?, ?, 'voice.bin', ?, ?, ?)`,
  ).run(
    randomUUID(),
    a1.versionId,
    blobs.put(Buffer.from("attachment-bytes-a")).hash,
    18,
    "x",
  );
  const cache = (key, sourceHash, manifestHash, blob) =>
    db
      .prepare(
        `INSERT INTO artifact_cache (cache_key, source_hash, dependency_manifest_hash,
           backend_id, backend_version, options_hash, output_kind, output_format,
           blob_ref, size_bytes, created_at)
         VALUES (?, ?, ?, 'mucom', '1', 'opts', 'wav', 'wav:55467hz:16bit:stereo', ?, ?, ?)`,
      )
      .run(key, sourceHash, manifestHash, blob.hash, blob.sizeBytes, now);
  cache("cache-a-only", "src-a-only", "manifest-a", cacheOnlyBlob);
  cache("cache-shared", "src-shared", "manifest-shared", cacheSharedBlob);
  // A blob referenced ONLY by a compile-job snapshot of B: GC must
  // never delete it (regression: compile_jobs.source_blob_ref was
  // missing from the reverse-lookup table list before T7).
  db.prepare(
    `INSERT INTO compile_jobs (id, draft_project_id, requested_by, status, purpose,
       source_blob_ref, queued_at, finished_at)
     VALUES (?, ?, ?, 'succeeded', 'draft', ?, ?, ?)`,
  ).run(randomUUID(), projectB, aliceId, jobOnlyBlob.hash, now, now);
  const tagId = randomUUID();
  db.prepare("INSERT INTO tags (id, name) VALUES (?, 'chiptune')").run(tagId);
  db.prepare("INSERT INTO project_tags (project_id, tag_id) VALUES (?, ?)").run(projectA, tagId);
  return { sharedBlob, artifactBlob, traceBlob, cacheOnlyBlob, cacheSharedBlob, jobOnlyBlob };
});
const attachmentBlobHash = withDb(config, (db) =>
  db.prepare("SELECT blob_ref FROM draft_files WHERE project_id = ?").get(projectA).blob_ref,
);

/* ---- soft delete -> grace -> purge ---- */
{
  // Terminal claim on A before deletion: retained after purge.
  const claim = await admin.post("/api/v1/admin/rights-claims", {
    projectId: projectA,
    claimantContact: "claimer@example.com",
    claimDetail: "alleged copy",
    reason: "record claim",
  });
  assert.equal(claim.status, 201, JSON.stringify(claim.json));
  var claimA = claim.json.claim.id;
  const rejected = await admin.patch(`/api/v1/admin/rights-claims/${claimA}`, {
    status: "rejected",
    reason: "not infringing",
  });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.json));

  const deleted = await alice.delete(`/api/v1/projects/${projectA}`);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
  assert.ok(deleted.json.purgeAfter > new Date().toISOString(), "purge scheduled after grace");
  assert.equal((await alice.get(`/api/v1/projects/${projectA}`)).status, 404);

  // Dry-run and even --apply must not purge during the grace period.
  let out = cliOk(dir, "purge-deleted.ts", ["--json"]);
  let plan = JSON.parse(out);
  assert.equal(plan.dryRun, true);
  const candidateA = plan.candidates.find((c) => c.projectId === projectA);
  assert.ok(candidateA && !candidateA.graceElapsed && !candidateA.eligible);
  cliOk(dir, "purge-deleted.ts", ["--apply"]);
  assert.equal(count(config, "SELECT COUNT(*) AS n FROM projects WHERE id = ?", projectA), 1);

  // Simulate grace elapsed.
  withDb(config, (db) =>
    db.prepare("UPDATE projects SET purge_after = ? WHERE id = ?").run(pastIso(1), projectA),
  );
  out = cliOk(dir, "purge-deleted.ts", ["--json"]);
  plan = JSON.parse(out);
  assert.equal(plan.candidates.find((c) => c.projectId === projectA).eligible, true);
  assert.equal(
    count(config, "SELECT COUNT(*) AS n FROM projects WHERE id = ?", projectA),
    1,
    "dry-run deletes nothing",
  );

  out = cliOk(dir, "purge-deleted.ts", ["--apply", "--json"]);
  const applied = JSON.parse(out);
  assert.equal(applied.results.length, 1);
  assert.equal(applied.results[0].retainedClaims, 1);
  for (const [table, where] of [
    ["projects", "id = ?"],
    ["project_drafts", "project_id = ?"],
    ["draft_files", "project_id = ?"],
    ["project_versions", "project_id = ?"],
    ["project_tags", "project_id = ?"],
    ["compile_jobs", "draft_project_id = ?"],
  ]) {
    assert.equal(
      count(config, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, projectA),
      0,
      `${table} rows purged`,
    );
  }
  assert.equal(count(config, "SELECT COUNT(*) AS n FROM artifacts"), 0);
  assert.equal(count(config, "SELECT COUNT(*) AS n FROM trace_documents"), 0);
  assert.equal(count(config, "SELECT COUNT(*) AS n FROM project_files"), 0);
  // Cache: A-only pair removed, pair shared with B kept.
  assert.equal(
    count(config, "SELECT COUNT(*) AS n FROM artifact_cache WHERE cache_key = 'cache-a-only'"),
    0,
  );
  assert.equal(
    count(config, "SELECT COUNT(*) AS n FROM artifact_cache WHERE cache_key = 'cache-shared'"),
    1,
    "shared cache kept for B",
  );
  // Audit retention: claim + admin actions remain, title is gone.
  assert.equal(
    count(config, "SELECT COUNT(*) AS n FROM rights_claims WHERE id = ?", claimA),
    1,
  );
  const claimAfter = await admin.get(`/api/v1/admin/rights-claims/${claimA}`);
  assert.equal(claimAfter.status, 200);
  assert.equal(claimAfter.json.claim.projectTitle, null);
  assert.ok(
    count(
      config,
      "SELECT COUNT(*) AS n FROM admin_actions WHERE related_claim_id = ?",
      claimA,
    ) >= 2,
  );
  // Survivor B untouched; shared blob still referenced and present.
  assert.equal((await alice.get(`/api/v1/projects/${projectB}`)).status, 200);
  const blobs = new BlobStore(openDatabase(config.dbPath), config.blobDir);
  assert.ok(blobs.exists(fabricated.sharedBlob.hash));
  assert.ok(blobs.referenceCount(fabricated.sharedBlob.hash) > 0);
  // A-only blobs: rows remain, stamped for GC, files still present.
  for (const hash of [attachmentBlobHash, fabricated.artifactBlob.hash, fabricated.cacheOnlyBlob.hash]) {
    const row = withDb(config, (db) =>
      db.prepare("SELECT unreferenced_since FROM blobs WHERE hash = ?").get(hash),
    );
    assert.ok(row?.unreferenced_since, `blob ${hash} stamped unreferenced at purge`);
    assert.ok(existsSync(blobs.pathFor(hash)), "blob file waits for GC grace");
  }
  console.log("purge after grace ok");
}

/* ---- claim hold + active job hold ---- */
{
  const projectC = await makeProject("Song C", "source c");
  const claim = await admin.post("/api/v1/admin/rights-claims", {
    projectId: projectC,
    claimantContact: "rights@example.com",
    claimDetail: "infringing",
    reason: "record claim",
  });
  const claimC = claim.json.claim.id;
  const adminDeleted = await admin.post(`/api/v1/admin/projects/${projectC}/delete`, {
    reason: "rights claim",
    relatedClaimId: claimC,
  });
  assert.equal(adminDeleted.status, 200, JSON.stringify(adminDeleted.json));
  withDb(config, (db) =>
    db.prepare("UPDATE projects SET purge_after = ? WHERE id = ?").run(pastIso(1), projectC),
  );
  let plan = JSON.parse(cliOk(dir, "purge-deleted.ts", ["--apply", "--json"]));
  let candidateC = plan.candidates.find((c) => c.projectId === projectC);
  assert.equal(candidateC.eligible, false);
  assert.ok(candidateC.holds.some((h) => h.includes("rights claim")), JSON.stringify(candidateC));
  assert.equal(count(config, "SELECT COUNT(*) AS n FROM projects WHERE id = ?", projectC), 1);

  // action_taken is still unfinished: still held.
  await admin.patch(`/api/v1/admin/rights-claims/${claimC}`, {
    status: "under_review",
    reason: "reviewing",
  });
  await admin.patch(`/api/v1/admin/rights-claims/${claimC}`, {
    status: "action_taken",
    reason: "deleted by admin",
  });
  plan = JSON.parse(cliOk(dir, "purge-deleted.ts", ["--apply", "--json"]));
  assert.equal(plan.candidates.find((c) => c.projectId === projectC).eligible, false);
  assert.equal(count(config, "SELECT COUNT(*) AS n FROM projects WHERE id = ?", projectC), 1);

  // Terminal status releases the hold; claim + audit rows retained.
  await admin.patch(`/api/v1/admin/rights-claims/${claimC}`, {
    status: "restored",
    reason: "claim withdrawn",
  });
  plan = JSON.parse(cliOk(dir, "purge-deleted.ts", ["--apply", "--json"]));
  assert.equal(plan.candidates.find((c) => c.projectId === projectC).eligible, true);
  assert.equal(count(config, "SELECT COUNT(*) AS n FROM projects WHERE id = ?", projectC), 0);
  assert.equal(count(config, "SELECT COUNT(*) AS n FROM rights_claims WHERE id = ?", claimC), 1);
  assert.ok(
    count(
      config,
      "SELECT COUNT(*) AS n FROM admin_actions WHERE target_id = ? AND action = 'delete_project'",
      projectC,
    ) >= 1,
  );

  // Active compile job holds purge until it finishes.
  const projectD = await makeProject("Song D", "source d");
  await alice.delete(`/api/v1/projects/${projectD}`);
  withDb(config, (db) => {
    db.prepare("UPDATE projects SET purge_after = ? WHERE id = ?").run(pastIso(1), projectD);
    db.prepare(
      `INSERT INTO compile_jobs (id, draft_project_id, requested_by, status, queued_at)
       VALUES (?, ?, ?, 'running', ?)`,
    ).run(randomUUID(), projectD, aliceId, new Date().toISOString());
  });
  plan = JSON.parse(cliOk(dir, "purge-deleted.ts", ["--apply", "--json"]));
  const candidateD = plan.candidates.find((c) => c.projectId === projectD);
  assert.equal(candidateD.eligible, false);
  assert.ok(candidateD.holds.some((h) => h.includes("compile job")));
  withDb(config, (db) =>
    db.prepare("UPDATE compile_jobs SET status = 'cancelled' WHERE draft_project_id = ?").run(projectD),
  );
  cliOk(dir, "purge-deleted.ts", ["--apply"]);
  assert.equal(count(config, "SELECT COUNT(*) AS n FROM projects WHERE id = ?", projectD), 0);
  console.log("claim/job holds ok");
}

/* ---- blob GC ---- */
{
  const blobsDb = openDatabase(config.dbPath);
  const blobs = new BlobStore(blobsDb, config.blobDir);
  const unstamped = blobs.put(Buffer.from("never referenced"));
  // Referenced blob carrying a stale stamp: GC clears, never deletes.
  withDb(config, (db) =>
    db
      .prepare("UPDATE blobs SET unreferenced_since = ? WHERE hash = ?")
      .run(pastIso(365), fabricated.sharedBlob.hash),
  );
  // Orphan files: old (collect), young (keep), stray + misplaced (ignore).
  const oldOrphan = "b".repeat(64);
  const youngOrphan = "c".repeat(64);
  for (const hash of [oldOrphan, youngOrphan]) {
    mkdirSync(join(config.blobDir, hash.slice(0, 2), hash.slice(2, 4)), { recursive: true });
    writeFileSync(blobs.pathFor(hash), "orphan");
  }
  const oldTime = new Date(Date.now() - 30 * 86400000);
  utimesSync(blobs.pathFor(oldOrphan), oldTime, oldTime);
  const strayPath = join(config.blobDir, "bb", "bb", "README-stray");
  writeFileSync(strayPath, "stray");
  const misplaced = "d".repeat(64);
  const misplacedPath = join(config.blobDir, "bb", "bb", misplaced);
  writeFileSync(misplacedPath, "misplaced");
  utimesSync(misplacedPath, oldTime, oldTime);
  blobsDb.close();

  // Dry-run changes nothing (no stamps, no deletions).
  let gc = JSON.parse(cliOk(dir, "gc-blobs.ts", ["--json"]));
  assert.equal(gc.dryRun, true);
  assert.ok(gc.plan.markUnreferenced.includes(unstamped.hash));
  assert.ok(gc.plan.keepInGrace.some((k) => k.hash === attachmentBlobHash));
  assert.ok(!gc.plan.deleteBlobs.some((d) => d.hash === fabricated.sharedBlob.hash));
  assert.ok(!gc.plan.deleteBlobs.some((d) => d.hash === fabricated.jobOnlyBlob.hash));
  assert.ok(gc.plan.clearMarks.includes(fabricated.sharedBlob.hash));
  assert.ok(gc.plan.deleteOrphanFiles.some((o) => o.hash === oldOrphan));
  assert.ok(gc.plan.keepOrphanFiles.some((o) => o.hash === youngOrphan));
  assert.ok(existsSync(blobs.pathFor(oldOrphan)), "dry-run deletes nothing");
  assert.equal(
    withDb(config, (db) =>
      db.prepare("SELECT unreferenced_since FROM blobs WHERE hash = ?").get(unstamped.hash)
        .unreferenced_since,
    ),
    null,
    "dry-run does not stamp",
  );

  // Apply at grace 7: stamp unstamped, clear stale mark, collect old
  // orphan, keep everything referenced / in grace.
  gc = JSON.parse(cliOk(dir, "gc-blobs.ts", ["--apply", "--json"]));
  assert.ok(gc.result.markedUnreferenced.includes(unstamped.hash));
  assert.ok(gc.result.clearedMarks.includes(fabricated.sharedBlob.hash));
  assert.ok(gc.result.deletedOrphanFiles.includes(oldOrphan));
  assert.ok(!existsSync(blobs.pathFor(oldOrphan)));
  assert.ok(existsSync(blobs.pathFor(youngOrphan)));
  assert.ok(existsSync(strayPath) && existsSync(misplacedPath), "stray/misplaced never deleted");
  for (const hash of [
    fabricated.sharedBlob.hash,
    fabricated.jobOnlyBlob.hash,
    fabricated.cacheSharedBlob.hash,
    attachmentBlobHash,
    unstamped.hash,
  ]) {
    assert.ok(existsSync(blobs.pathFor(hash)), `blob kept: ${hash}`);
  }

  // After the grace period, stamped blobs are deleted (row + file);
  // referenced blobs survive regardless of age.
  gc = JSON.parse(
    cliOk(dir, "gc-blobs.ts", ["--apply", "--now", futureIso(8), "--json"]),
  );
  for (const hash of [attachmentBlobHash, fabricated.artifactBlob.hash, unstamped.hash]) {
    assert.ok(gc.result.deletedBlobs.includes(hash), `GC deletes ${hash}`);
    assert.ok(!existsSync(blobs.pathFor(hash)));
    assert.equal(count(config, "SELECT COUNT(*) AS n FROM blobs WHERE hash = ?", hash), 0);
  }
  for (const hash of [fabricated.sharedBlob.hash, fabricated.jobOnlyBlob.hash]) {
    assert.ok(existsSync(blobs.pathFor(hash)), `referenced blob survives GC: ${hash}`);
    assert.equal(count(config, "SELECT COUNT(*) AS n FROM blobs WHERE hash = ?", hash), 1);
  }
  assert.equal((await alice.get(`/api/v1/projects/${projectB}/draft`)).status, 200);
  console.log("blob GC ok");
}

/* ---- backup / verify / restore ---- */
await new Promise((r) => server.close(r));
{
  const backupDir = join(dir, "backup-set-1");
  // Dry-run writes nothing.
  cliOk(dir, "backup.ts", ["--out", backupDir, "--dry-run"]);
  assert.ok(!existsSync(backupDir));
  const out = cliOk(dir, "backup.ts", ["--out", backupDir, "--json"]);
  const created = JSON.parse(out);
  assert.equal(created.outDir, backupDir);
  const manifest = JSON.parse(readFileSync(join(backupDir, "manifest.json"), "utf8"));
  assert.equal(manifest.format, "mml-community-backup");
  assert.ok(manifest.blobs.length > 0);
  assert.ok(manifest.blobs.every((b) => b.path.endsWith(b.hash)));
  assert.equal(
    manifest.blobs.length,
    count(config, "SELECT COUNT(*) AS n FROM blobs"),
    "manifest covers every blob row in the snapshot",
  );
  cliOk(dir, "verify-backup.ts", ["--from", backupDir]);
  // Refuses to overwrite an existing destination.
  assert.notEqual(cli(dir, "backup.ts", ["--out", backupDir]).status, 0);

  // Tampered copy fails verification and cannot be restored.
  const tampered = join(dir, "backup-tampered");
  cpSync(backupDir, tampered, { recursive: true });
  const victim = manifest.blobs[0];
  writeFileSync(join(tampered, victim.path), "corrupted!");
  assert.notEqual(cli(dir, "verify-backup.ts", ["--from", tampered]).status, 0);
  assert.notEqual(
    cli(dir, "restore-backup.ts", ["--from", tampered, "--apply", "--force"]).status,
    0,
  );

  // Restore into a fresh data dir: dry-run first, then apply.
  const { dir: restoreDir, config: restoreConfig } = tempConfig();
  let restoreOut = cliOk(restoreDir, "restore-backup.ts", ["--from", backupDir, "--json"]);
  assert.equal(JSON.parse(restoreOut).dryRun, true);
  assert.ok(!existsSync(restoreConfig.dbPath), "dry-run restore writes nothing");
  restoreOut = cliOk(restoreDir, "restore-backup.ts", [
    "--from",
    backupDir,
    "--apply",
    "--json",
  ]);
  const restored = JSON.parse(restoreOut).result;
  assert.equal(restored.integrityOk, true);
  assert.equal(restored.previousDbAside, null);
  cliOk(restoreDir, "check-blobs.ts");
  assert.equal(
    count(restoreConfig, "SELECT COUNT(*) AS n FROM projects WHERE id = ?", projectB),
    1,
  );
  assert.equal(
    count(restoreConfig, "SELECT COUNT(*) AS n FROM projects WHERE id = ?", projectA),
    0,
    "purged project stays purged in backup",
  );
  assert.ok(
    count(restoreConfig, "SELECT COUNT(*) AS n FROM rights_claims") >= 2,
    "claims retained in backup",
  );

  // Restored instance actually serves: login + draft round trip.
  const restoredServer = await startServer(restoreConfig);
  try {
    const alice2 = new Client(restoredServer.base);
    assert.equal(
      (await alice2.post("/api/v1/auth/login", { username: "alice", password: "alice-password-1" }))
        .status,
      200,
    );
    const draft = await alice2.get(`/api/v1/projects/${projectB}/draft`);
    assert.equal(draft.status, 200);
    assert.equal(draft.json.draft.source, sharedSource);
  } finally {
    await new Promise((r) => restoredServer.server.close(r));
  }

  // Overwriting existing data needs --force; previous data kept aside.
  assert.notEqual(
    cli(restoreDir, "restore-backup.ts", ["--from", backupDir, "--apply"]).status,
    0,
    "restore over existing data refused without --force",
  );
  restoreOut = cliOk(restoreDir, "restore-backup.ts", [
    "--from",
    backupDir,
    "--apply",
    "--force",
    "--json",
  ]);
  const forced = JSON.parse(restoreOut).result;
  assert.ok(forced.previousDbAside && existsSync(forced.previousDbAside));
  assert.ok(forced.previousBlobDirAside && existsSync(forced.previousBlobDirAside));
  cliOk(restoreDir, "check-blobs.ts");
  console.log("backup/verify/restore ok");
}


/* ---- GC grace 0, backup failure cleanliness, old-schema restore ---- */
{
  const { dir: dir2, config: config2 } = tempConfig();
  migrate(config2);
  const db = openDatabase(config2.dbPath);
  const blobs = new BlobStore(db, config2.blobDir);
  const loose = blobs.put(Buffer.from("loose blob"));
  const kept = blobs.put(Buffer.from("kept blob"));
  db.close();
  // Explicit zero grace: unstamped unreferenced blob goes in one run.
  const gc = JSON.parse(cliOk(dir2, "gc-blobs.ts", ["--apply", "--grace-days", "0", "--json"]));
  assert.ok(gc.result.deletedBlobs.includes(loose.hash));
  assert.ok(!existsSync(blobs.pathFor(loose.hash)));

  // A missing blob file fails the backup and leaves no partial set.
  const { rmSync } = await import("node:fs");
  {
    const db2 = openDatabase(config2.dbPath);
    new BlobStore(db2, config2.blobDir).put(Buffer.from("kept blob"));
    db2.close();
  }
  rmSync(blobs.pathFor(kept.hash));
  const failedOut = join(dir2, "should-not-exist");
  assert.notEqual(cli(dir2, "backup.ts", ["--out", failedOut]).status, 0);
  assert.ok(!existsSync(failedOut), "failed backup leaves no destination");
  console.log("gc grace 0 / backup failure ok");
}
{
  // Backup taken before migration 0003 (schema at 0002) restores,
  // reports the pending migration, then migrates + checks clean.
  const { dir: dir3, config: config3 } = tempConfig();
  const db = openDatabase(config3.dbPath);
  db.exec(
    `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL,
       checksum TEXT NOT NULL, applied_at TEXT NOT NULL)`,
  );
  for (const m of listMigrations().filter((m) => m.version <= 2)) {
    transaction(db, () => {
      db.exec(m.sql);
      db.prepare(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      ).run(m.version, m.name, m.checksum, new Date().toISOString());
    });
  }
  // BlobStore.put needs the 0003 column; insert the row/file by hand
  // to simulate a genuine pre-T7 database.
  {
    const data = Buffer.from("old schema blob");
    const hash = BlobStore.hashOf(data);
    const path = join(config3.blobDir, hash.slice(0, 2), hash.slice(2, 4), hash);
    mkdirSync(join(config3.blobDir, hash.slice(0, 2), hash.slice(2, 4)), { recursive: true });
    writeFileSync(path, data);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO blobs (hash, size_bytes, storage_path, created_at, last_referenced_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(hash, data.length, `${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`, now, now);
  }
  db.close();
  const oldBackup = join(dir3, "old-backup");
  cliOk(dir3, "backup.ts", ["--out", oldBackup]);
  const verification = JSON.parse(cliOk(dir3, "verify-backup.ts", ["--from", oldBackup, "--json"]));
  assert.equal(verification.ok, true);
  assert.deepEqual(verification.pendingMigrations, ["0003_phase4_deletion_gc.sql", "0004_phase5_ops.sql", "0005_preview_compile_jobs.sql"]);

  const { dir: dir4 } = tempConfig();
  const restored = JSON.parse(
    cliOk(dir4, "restore-backup.ts", ["--from", oldBackup, "--apply", "--json"]),
  ).result;
  assert.deepEqual(restored.pendingMigrations, ["0003_phase4_deletion_gc.sql", "0004_phase5_ops.sql", "0005_preview_compile_jobs.sql"]);
  assert.equal(restored.integrityOk, null, "integrity check deferred until migrated");
  cliOk(dir4, "migrate.ts");
  cliOk(dir4, "check-blobs.ts");
  console.log("old-schema backup/restore ok");
}

console.log("phase4 deletion/backup tests passed");

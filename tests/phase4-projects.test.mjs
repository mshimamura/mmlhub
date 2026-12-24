// Phase 4 T3 tests: projects, drafts, attachments, visibility,
// unlisted tokens, authorization matrix (PHASE4_API §4).
// Run: node tests/phase4-projects.test.mjs
import assert from "node:assert";
import { BlobStore } from "../apps/api/src/blob.ts";
import { openDatabase } from "../apps/api/src/db.ts";
import { createUser, issueInvite } from "../apps/api/src/phase4.ts";
import { Client, migrate, startServer, tempConfig, withDb } from "./phase4-helpers.mjs";

const { config } = tempConfig({
  sourceMaxBytes: 256,
  attachmentsTotalMaxBytes: 1024,
  attachmentsMaxFiles: 3,
});
migrate(config);
{
  const db = openDatabase(config.dbPath);
  try {
    await createUser(db, { username: "admin", password: "admin-password-1", role: "admin" });
    // Invites for alice and bob, issued directly (admin API is
    // covered by phase4-auth tests).
    globalThis.__invites = [
      issueInvite(db, null, 30).code,
      issueInvite(db, null, 30).code,
    ];
  } finally {
    db.close();
  }
}
const [aliceInvite, bobInvite] = globalThis.__invites;
const { server, base } = await startServer(config);
try {
  const admin = new Client(base);
  await admin.post("/api/v1/auth/login", { username: "admin", password: "admin-password-1" });
  const alice = new Client(base);
  let r = await alice.post("/api/v1/auth/register", {
    username: "alice",
    password: "alice-password-1",
    email: "alice@example.com",
    inviteCode: aliceInvite,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const bob = new Client(base);
  r = await bob.post("/api/v1/auth/register", {
    username: "bob",
    password: "bob-password-1",
    inviteCode: bobInvite,
  });
  assert.equal(r.status, 201);
  const anon = new Client(base);

  /* Creation validation + authorization */
  assert.equal(
    (await anon.post("/api/v1/projects", { title: "x", workKind: "original" })).status,
    401,
  );
  r = await alice.post("/api/v1/projects", { title: "No kind" });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "invalid_work_kind", "work-kind declaration required");
  r = await alice.post("/api/v1/projects", {
    title: "Bad license",
    workKind: "original",
    licenseId: "proprietary-xyz",
  });
  assert.equal(r.json.error.code, "invalid_license_id");
  r = await alice.post(
    "/api/v1/projects",
    { title: "CSRF", workKind: "original" },
    { csrf: false },
  );
  assert.equal(r.status, 403, "CSRF required on creation");

  r = await alice.post("/api/v1/projects", {
    title: "Alice Song",
    description: "a test song",
    workKind: "ear_copy",
    licenseId: "cc-by-4.0",
    sourceDownloadEnabled: false,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const project = r.json.project;
  const id = project.id;
  assert.equal(project.visibility, "private", "default visibility is private");
  assert.equal(project.workKind, "ear_copy");
  assert.equal(project.licenseId, "cc-by-4.0");
  assert.equal(project.sourceDownloadEnabled, false);
  assert.equal(project.moderationState, "normal");

  /* Private project: invisible to everyone but owner/admin (404). */
  assert.equal((await anon.get(`/api/v1/projects/${id}`)).status, 404);
  assert.equal((await bob.get(`/api/v1/projects/${id}`)).status, 404);
  assert.equal((await alice.get(`/api/v1/projects/${id}`)).status, 200);
  assert.equal((await admin.get(`/api/v1/projects/${id}`)).status, 200);
  assert.equal(
    (await bob.patch(`/api/v1/projects/${id}`, { title: "hijack" })).status,
    404,
    "non-owner edit is 404, not 403",
  );
  assert.equal(
    (await admin.patch(`/api/v1/projects/${id}`, { title: "admin edit" })).status,
    404,
    "admins do not proxy-edit",
  );
  assert.equal((await bob.get(`/api/v1/projects/${id}/draft`)).status, 404);
  assert.equal((await admin.get(`/api/v1/projects/${id}/draft`)).status, 404);
  assert.equal((await bob.get(`/api/v1/projects/${id}/versions`)).status, 404);
  assert.equal(
    (await alice.get("/api/v1/projects/does-not-exist")).status,
    404,
    "nonexistent looks the same as private",
  );
  console.log("private authorization ok");

  /* Draft save / reload, encodings, size limit. */
  r = await alice.get(`/api/v1/projects/${id}/draft`);
  assert.equal(r.json.draft.source, "");
  assert.equal(r.json.draft.licenseId, "cc-by-4.0");
  r = await alice.put(`/api/v1/projects/${id}/draft`, {
    source: "#title Alice Song\nA cde\n",
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.draft.source, "#title Alice Song\nA cde\n");
  r = await bob.put(`/api/v1/projects/${id}/draft`, { source: "evil" });
  assert.equal(r.status, 404, "other user's draft write is 404");
  r = await alice.put(`/api/v1/projects/${id}/draft`, { source: "x".repeat(300) });
  assert.equal(r.status, 413);
  assert.equal(r.json.error.code, "source_too_large");
  // Raw Shift_JIS bytes round-trip via base64; source text is null.
  const sjis = Buffer.from([0x82, 0xa0, 0x0a]);
  r = await alice.put(`/api/v1/projects/${id}/draft`, {
    sourceBase64: sjis.toString("base64"),
    sourceEncoding: "shift_jis",
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.draft.source, null);
  assert.equal(r.json.draft.sourceBase64, sjis.toString("base64"));
  assert.equal(r.json.draft.sourceEncoding, "shift_jis");
  await alice.put(`/api/v1/projects/${id}/draft`, { source: "A cde\n" });
  console.log("draft ok");

  /* Attachments: paths, limits, replace, download, delete. */
  const wav = Buffer.concat([
    Buffer.from("RIFF"),
    Buffer.alloc(36),
    Buffer.from("WAVE"),
  ]);
  // Fix RIFF header layout for the sniffer (bytes 8-11 = WAVE).
  wav.write("WAVE", 8, "latin1");
  r = await alice.post(`/api/v1/projects/${id}/draft/files`, {
    path: "pcm/kick.wav",
    contentBase64: wav.toString("base64"),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.file.detectedType, "audio/wav");
  assert.equal(r.json.file.path, "pcm/kick.wav");
  r = await alice.post(`/api/v1/projects/${id}/draft/files`, {
    path: "sub\\voice.dat", // backslash normalized like append refs
    contentBase64: Buffer.from([1, 2, 3]).toString("base64"),
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.file.path, "sub/voice.dat");
  for (const badPath of [
    "../evil.dat",
    "a/../b.dat",
    "/abs.dat",
    "C:\\evil.dat",
    "a//b.dat",
    "./../evil.dat",
    "a/./b.dat",
    "",
    "a/b/c/d/e/f/g/h/i.dat", // depth 9 > 8
  ]) {
    r = await alice.post(`/api/v1/projects/${id}/draft/files`, {
      path: badPath,
      contentBase64: Buffer.from("x").toString("base64"),
    });
    assert.equal(r.status, 400, `path rejected: ${JSON.stringify(badPath)}`);
    assert.equal(r.json.error.code, "invalid_path");
  }
  // Count limit is 3 in this config; two files exist.
  r = await alice.post(`/api/v1/projects/${id}/draft/files`, {
    path: "third.dat",
    contentBase64: Buffer.from("3").toString("base64"),
  });
  assert.equal(r.status, 201);
  r = await alice.post(`/api/v1/projects/${id}/draft/files`, {
    path: "fourth.dat",
    contentBase64: Buffer.from("4").toString("base64"),
  });
  assert.equal(r.status, 413);
  assert.equal(r.json.error.code, "too_many_files");
  // Replacing an existing path does not consume a new slot, but the
  // total-size limit (1024) still applies.
  r = await alice.post(`/api/v1/projects/${id}/draft/files`, {
    path: "third.dat",
    contentBase64: Buffer.alloc(2000).toString("base64"),
  });
  assert.equal(r.status, 413);
  assert.equal(r.json.error.code, "attachments_too_large");
  r = await alice.post(`/api/v1/projects/${id}/draft/files`, {
    path: "third.dat",
    contentBase64: Buffer.from("33").toString("base64"),
  });
  assert.equal(r.status, 200, "replace existing attachment");
  // Download + delete.
  r = await alice.get(`/api/v1/projects/${id}/draft/files/pcm/kick.wav`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "audio/wav");
  assert.ok(
    (r.headers.get("content-disposition") ?? "").includes("kick.wav"),
  );
  assert.equal((await bob.get(`/api/v1/projects/${id}/draft/files/pcm/kick.wav`)).status, 404);
  r = await alice.delete(`/api/v1/projects/${id}/draft/files/third.dat`);
  assert.equal(r.status, 200);
  assert.equal(
    (await alice.delete(`/api/v1/projects/${id}/draft/files/third.dat`)).status,
    404,
  );
  r = await alice.get(`/api/v1/projects/${id}/draft`);
  assert.deepEqual(
    r.json.draft.files.map((f) => f.path),
    ["pcm/kick.wav", "sub/voice.dat"],
  );
  console.log("attachments ok");

  /* Visibility + unlisted token lifecycle. Visibility is the
   * intended audience only: it takes effect for non-owners at
   * publish (T4, A8), so even a valid token sees 404 pre-publish.
   * Token-valid view after publish is covered by phase4-publish. */
  r = await alice.patch(`/api/v1/projects/${id}`, { visibility: "unlisted" });
  assert.equal(r.status, 200);
  const token1 = r.json.unlistedToken;
  assert.ok(token1, "token issued when becoming unlisted");
  assert.equal((await anon.get(`/api/v1/projects/${id}`)).status, 404);
  assert.equal((await bob.get(`/api/v1/projects/${id}`)).status, 404);
  assert.equal(
    (await anon.get(`/api/v1/projects/${id}?token=${token1}`)).status,
    404,
    "unpublished unlisted work is invisible even with token",
  );
  assert.equal(
    (
      await anon.get(`/api/v1/projects/${id}`, {
        headers: { "x-unlisted-token": token1 },
      })
    ).status,
    404,
  );
  assert.equal(
    (await anon.get(`/api/v1/projects/${id}?token=wrong`)).status,
    404,
  );
  // Token holder still cannot see the draft (401 anonymous;
  // authenticated non-owners get 404, checked earlier).
  assert.equal(
    (await anon.get(`/api/v1/projects/${id}/draft?token=${token1}`)).status,
    401,
  );
  assert.equal((await bob.get(`/api/v1/projects/${id}/draft`)).status, 404);
  r = await alice.post(`/api/v1/projects/${id}/unlisted-token`);
  const token2 = r.json.unlistedToken;
  assert.ok(token2 && token2 !== token1);
  assert.equal(
    (await anon.get(`/api/v1/projects/${id}?token=${token1}`)).status,
    404,
    "old token revoked on reissue",
  );
  assert.equal(
    (await anon.get(`/api/v1/projects/${id}?token=${token2}`)).status,
    404,
    "new token also cannot view before publish",
  );
  assert.equal(
    (await bob.post(`/api/v1/projects/${id}/unlisted-token`)).status,
    404,
  );

  /* Public intent before publish: still invisible to non-owners.
   * Publication (version + published_at, set by T4 publish) is
   * simulated in the DB here; the real flow is phase4-publish. */
  // Ear-copy policy (plan D initial stage): a public work must be
  // declared original; arrangement/ear_copy public is rejected
  // (covered in tests/earcopy-policy.test.mjs).
  r = await alice.patch(`/api/v1/projects/${id}`, {
    visibility: "public",
    workKind: "original",
    sourceDownloadEnabled: true,
    licenseId: "all-rights-reserved",
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.project.workKind, "original");
  assert.equal(r.json.project.licenseId, "all-rights-reserved");
  r = await anon.get(`/api/v1/projects/${id}`);
  assert.equal(r.status, 404, "unpublished public-intent work is invisible");
  r = await anon.get("/api/v1/projects");
  assert.equal(r.json.total, 0, "unpublished project not listed");
  withDb(config, (db) => {
    const draft = db
      .prepare("SELECT source_blob_ref FROM project_drafts WHERE project_id = ?")
      .get(id);
    const versionId = "00000000-0000-4000-8000-000000000001";
    db.prepare(
      `INSERT INTO project_versions (id, project_id, version_number,
         source_blob_ref, source_hash, source_encoding, license_id, created_at)
       VALUES (?, ?, 1, ?, 'simulated', 'utf-8', 'all-rights-reserved', ?)`,
    ).run(versionId, id, draft.source_blob_ref, new Date().toISOString());
    db.prepare(
      "UPDATE projects SET published_at = ?, latest_version_id = ? WHERE id = ?",
    ).run(new Date().toISOString(), versionId, id);
  });
  r = await anon.get(`/api/v1/projects/${id}`);
  assert.equal(r.status, 200, "published public work is visible");
  assert.equal(r.json.project.moderationState, undefined, "state hidden from public");
  assert.equal(r.json.project.licenseId, "all-rights-reserved");
  r = await anon.get("/api/v1/projects?q=Alice");
  assert.equal(r.json.total, 1);
  assert.equal(r.json.projects[0].id, id);
  r = await anon.get("/api/v1/projects?q=%25"); // literal % must not match all
  assert.equal(r.json.total, 0, "LIKE wildcards are escaped");
  r = await anon.get("/api/v1/users/alice");
  assert.equal(r.status, 200);
  assert.equal(r.json.user.email, undefined, "email is not public");
  assert.equal(r.json.projects.length, 1);
  assert.equal((await anon.get("/api/v1/users/nobody")).status, 404);
  r = await alice.get("/api/v1/me/projects");
  assert.equal(r.json.projects.length, 1);
  r = await alice.patch(`/api/v1/projects/${id}`, { bogusField: 1 });
  assert.equal(r.status, 400, "unknown PATCH field rejected");
  console.log("visibility/token/list ok");

  /* Admin-hidden (T6 state, arranged in DB): token and public
   * access are cut; owner/admin still see the state. */
  withDb(config, (db) => {
    db.prepare(
      "UPDATE projects SET moderation_state = 'hidden_by_admin' WHERE id = ?",
    ).run(id);
  });
  assert.equal((await anon.get(`/api/v1/projects/${id}`)).status, 404);
  assert.equal(
    (await anon.get(`/api/v1/projects/${id}?token=${token2}`)).status,
    404,
    "unlisted token does not bypass admin hiding",
  );
  r = await alice.get(`/api/v1/projects/${id}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.project.moderationState, "hidden_by_admin");
  assert.equal((await admin.get(`/api/v1/projects/${id}`)).status, 200);
  assert.equal((await anon.get("/api/v1/projects")).json.total, 0);
  withDb(config, (db) => {
    db.prepare(
      "UPDATE projects SET moderation_state = 'normal', visibility = 'private' WHERE id = ?",
    ).run(id);
  });
  console.log("admin-hidden authorization ok");

  /* Posting-suspended owner: cannot create or widen visibility;
   * draft editing follows the (undecided) setting, default allow;
   * deletion is allowed. */
  withDb(config, (db) => {
    db.prepare(
      "UPDATE users SET status = 'posting_suspended' WHERE username_lower = 'alice'",
    ).run();
  });
  r = await alice.post("/api/v1/projects", { title: "New", workKind: "original" });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, "posting_suspended");
  r = await alice.patch(`/api/v1/projects/${id}`, { visibility: "public" });
  assert.equal(r.status, 403, "widening visibility is publishing");
  r = await alice.patch(`/api/v1/projects/${id}`, { title: "Alice Song (edit)" });
  assert.equal(r.status, 200, "metadata edit still allowed");
  r = await alice.put(`/api/v1/projects/${id}/draft`, { source: "B cde\n" });
  assert.equal(r.status, 200, "draft edit allowed by default setting");
  // Login still works while suspended.
  const alice2 = new Client(base);
  r = await alice2.post("/api/v1/auth/login", {
    username: "alice",
    password: "alice-password-1",
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.user.status, "posting_suspended");
  withDb(config, (db) => {
    db.prepare("UPDATE users SET status = 'active' WHERE username_lower = 'alice'").run();
  });
  console.log("posting-suspended ok");

  /* Soft delete: gone for owner/public, visible to admin, excluded
   * from own list unless requested. */
  r = await bob.delete(`/api/v1/projects/${id}`);
  assert.equal(r.status, 404);
  r = await alice.delete(`/api/v1/projects/${id}`);
  assert.equal(r.status, 200);
  assert.ok(r.json.purgeAfter > r.json.deletedAt);
  assert.equal((await alice.get(`/api/v1/projects/${id}`)).status, 404);
  assert.equal((await anon.get(`/api/v1/projects/${id}`)).status, 404);
  r = await admin.get(`/api/v1/projects/${id}`);
  assert.equal(r.status, 200);
  assert.ok(r.json.project.deletedAt);
  assert.equal((await alice.get("/api/v1/me/projects")).json.projects.length, 0);
  assert.equal(
    (await alice.get("/api/v1/me/projects?includeDeleted=1")).json.projects.length,
    1,
  );
  console.log("soft delete ok");

  /* Blob integrity over everything the API stored. */
  withDb(config, (db) => {
    const report = new BlobStore(db, config.blobDir).checkIntegrity();
    assert.equal(report.ok, true, JSON.stringify(report));
  });
  console.log("blob integrity ok");
} finally {
  server.close();
}

/* Suspended draft editing denied when the setting says so. */
{
  const { config: denyConfig } = tempConfig({ suspendedDraftEdit: "deny" });
  migrate(denyConfig);
  let invite;
  {
    const db = openDatabase(denyConfig.dbPath);
    try {
      invite = issueInvite(db, null, 30).code;
    } finally {
      db.close();
    }
  }
  const started = await startServer(denyConfig);
  try {
    const c = new Client(started.base);
    await c.post("/api/v1/auth/register", {
      username: "carol",
      password: "carol-password-1",
      inviteCode: invite,
    });
    const created = await c.post("/api/v1/projects", {
      title: "Carol Song",
      workKind: "original",
    });
    const pid = created.json.project.id;
    withDb(denyConfig, (db) => {
      db.prepare(
        "UPDATE users SET status = 'posting_suspended' WHERE username_lower = 'carol'",
      ).run();
    });
    const r = await c.put(`/api/v1/projects/${pid}/draft`, { source: "A c\n" });
    assert.equal(r.status, 403, "draft edit denied by setting");
  } finally {
    started.server.close();
  }
  console.log("suspended draft deny setting ok");
}

console.log("phase4-projects tests passed");

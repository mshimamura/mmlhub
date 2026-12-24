// Phase 4 T6 tests: admin hide/restore/delete, posting suspension,
// rights claims (admin-recorded only), append-only audit log, and
// complete blocking of hidden works on every route.
// Requires mucomDotNET tools in .tools/ (scripts/setup-mucomdotnet.sh).
// Run: node tests/phase4-admin.test.mjs
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { openDatabase } from "../apps/api/src/db.ts";
import { createUser, issueInvite } from "../apps/api/src/phase4.ts";
import { Client, migrate, startServer, tempConfig, withDb } from "./phase4-helpers.mjs";

const minimal = readFileSync(new URL("./corpus/01-minimal.muc", import.meta.url), "utf8");

const { config } = tempConfig();
migrate(config);
let aliceInvite, bobInvite, aliceId, bobId;
{
  const db = openDatabase(config.dbPath);
  try {
    await createUser(db, { username: "admin", password: "admin-password-1", role: "admin" });
    aliceInvite = issueInvite(db, null, 30).code;
    bobInvite = issueInvite(db, null, 30).code;
  } finally {
    db.close();
  }
}
const { server, base } = await startServer(config);
try {
  const admin = new Client(base);
  await admin.post("/api/v1/auth/login", { username: "admin", password: "admin-password-1" });
  const alice = new Client(base);
  let r = await alice.post("/api/v1/auth/register", {
    username: "alice",
    password: "alice-password-1",
    inviteCode: aliceInvite,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  aliceId = r.json.user.id;
  const bob = new Client(base);
  r = await bob.post("/api/v1/auth/register", {
    username: "bob",
    password: "bob-password-1",
    inviteCode: bobInvite,
  });
  assert.equal(r.status, 201);
  bobId = r.json.user.id;
  const anon = new Client(base);

  async function publishSong(client, title, visibility) {
    const created = await client.post("/api/v1/projects", {
      title,
      // Ear-copy policy (plan D initial stage): public must be
      // original; ear_copy is unlisted/private only.
      workKind: visibility === "public" ? "original" : "ear_copy",
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const pid = created.json.project.id;
    await client.put(`/api/v1/projects/${pid}/draft`, { source: minimal });
    const published = await client.post(`/api/v1/projects/${pid}/publish`, { visibility });
    assert.equal(published.status, 201, JSON.stringify(published.json));
    return { pid, token: published.json.unlistedToken ?? null };
  }

  const pub = await publishSong(alice, "Public Song", "public");
  const unl = await publishSong(alice, "Unlisted Song", "unlisted");
  assert.ok(unl.token);
  // Warm the WAV cache so blocking is tested against cached audio too.
  assert.equal((await anon.get(`/api/v1/projects/${pub.pid}/versions/1/audio`)).status, 200);

  const contentPaths = (pid) => [
    `/api/v1/projects/${pid}`,
    `/api/v1/projects/${pid}/versions`,
    `/api/v1/projects/${pid}/versions/1`,
    `/api/v1/projects/${pid}/versions/1/source`,
    `/api/v1/projects/${pid}/versions/1/source/download`,
    `/api/v1/projects/${pid}/versions/1/artifacts`,
    `/api/v1/projects/${pid}/versions/1/artifacts/mub`,
    `/api/v1/projects/${pid}/versions/1/artifacts/wav`,
    `/api/v1/projects/${pid}/versions/1/trace`,
    `/api/v1/projects/${pid}/versions/1/audio`,
  ];

  /* Non-admins cannot use admin endpoints; no public claim/report
   * endpoints exist (intake undecided, report UI postponed). */
  for (const [method, path, body] of [
    ["GET", "/api/v1/admin/projects", undefined],
    ["POST", `/api/v1/admin/projects/${pub.pid}/hide`, { reason: "x" }],
    ["POST", `/api/v1/admin/projects/${pub.pid}/restore`, { reason: "x" }],
    ["POST", `/api/v1/admin/projects/${pub.pid}/delete`, { reason: "x" }],
    ["GET", "/api/v1/admin/users", undefined],
    ["POST", `/api/v1/admin/users/${bobId}/suspend-posting`, { reason: "x" }],
    ["GET", "/api/v1/admin/actions", undefined],
    ["GET", "/api/v1/admin/rights-claims", undefined],
    ["POST", "/api/v1/admin/rights-claims", { reason: "x" }],
  ]) {
    const asBob = await bob.request(method, path, { body });
    assert.equal(asBob.status, 403, `bob ${method} ${path}`);
    const asAnon = await anon.request(method, path, { body });
    assert.equal(asAnon.status, 401, `anon ${method} ${path}`);
  }
  assert.equal(
    (await anon.post("/api/v1/rights-claims", { projectId: pub.pid })).status,
    404,
    "no public rights-claim form",
  );
  assert.equal(
    (await bob.post(`/api/v1/projects/${pub.pid}/report`, { reason: "x" })).status,
    404,
    "no user report endpoint",
  );
  console.log("admin authorization ok");

  /* Reason is mandatory for every admin mutation. */
  for (const [path, body] of [
    [`/api/v1/admin/projects/${pub.pid}/hide`, {}],
    [`/api/v1/admin/projects/${pub.pid}/hide`, { reason: "  " }],
    [`/api/v1/admin/users/${bobId}/suspend-posting`, {}],
    [
      "/api/v1/admin/rights-claims",
      { projectId: pub.pid, claimantContact: "c@example.com", claimDetail: "d" },
    ],
  ]) {
    r = await admin.post(path, body);
    assert.equal(r.status, 400, `reason required: ${path}`);
  }
  // CSRF is required too.
  r = await admin.post(
    `/api/v1/admin/projects/${pub.pid}/hide`,
    { reason: "no csrf" },
    { csrf: false },
  );
  assert.equal(r.status, 403);
  console.log("reason/csrf ok");

  /* Hide the public work: every route blocks non-owner/non-admin,
   * including list/search/user page and cached audio. */
  r = await admin.post(`/api/v1/admin/projects/${pub.pid}/hide`, {
    reason: "rights review",
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.project.moderationState, "hidden_by_admin");
  assert.equal(r.json.project.visibility, "public", "owner visibility untouched");
  for (const path of contentPaths(pub.pid)) {
    assert.equal((await anon.get(path)).status, 404, `hidden anon: ${path}`);
    assert.equal((await bob.get(path)).status, 404, `hidden bob: ${path}`);
    assert.equal((await alice.get(path)).status, 200, `hidden owner: ${path}`);
    assert.equal((await admin.get(path)).status, 200, `hidden admin: ${path}`);
  }
  r = await anon.get("/api/v1/projects?q=Public");
  assert.equal(r.json.total, 0, "hidden work excluded from search/list");
  r = await anon.get("/api/v1/users/alice");
  assert.equal(r.json.projects.length, 0, "hidden work excluded from user page");
  r = await alice.get(`/api/v1/projects/${pub.pid}`);
  assert.equal(r.json.project.moderationState, "hidden_by_admin", "owner sees state");
  // Double-hide is a conflict, restore of visible is a conflict.
  assert.equal(
    (await admin.post(`/api/v1/admin/projects/${pub.pid}/hide`, { reason: "again" })).status,
    409,
  );
  assert.equal(
    (await admin.post(`/api/v1/admin/projects/${unl.pid}/restore`, { reason: "x" })).status,
    409,
  );
  console.log("hide public ok");

  /* Restore returns exactly the previous visibility. */
  r = await admin.post(`/api/v1/admin/projects/${pub.pid}/restore`, {
    reason: "review cleared",
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.project.moderationState, "normal");
  assert.equal(r.json.project.visibility, "public");
  assert.equal((await anon.get(`/api/v1/projects/${pub.pid}`)).status, 200);
  assert.equal((await anon.get("/api/v1/projects?q=Public")).json.total, 1);

  /* Hide the unlisted work: the token stops working everywhere. */
  r = await admin.post(`/api/v1/admin/projects/${unl.pid}/hide`, { reason: "claim" });
  assert.equal(r.status, 200);
  for (const path of contentPaths(unl.pid)) {
    const withToken = await anon.get(path, {
      headers: { "x-unlisted-token": unl.token },
    });
    assert.equal(withToken.status, 404, `hidden unlisted token: ${path}`);
  }
  r = await admin.post(`/api/v1/admin/projects/${unl.pid}/restore`, { reason: "ok" });
  assert.equal(r.json.project.visibility, "unlisted", "restores to unlisted, not public");
  assert.equal((await anon.get(`/api/v1/projects/${unl.pid}`)).status, 404);
  assert.equal(
    (await anon.get(`/api/v1/projects/${unl.pid}`, {
      headers: { "x-unlisted-token": unl.token },
    })).status,
    200,
    "same token works again after restore",
  );
  console.log("hide/restore unlisted ok");

  /* Admin list/search sees hidden and deleted works. */
  await admin.post(`/api/v1/admin/projects/${pub.pid}/hide`, { reason: "again for list" });
  r = await admin.get("/api/v1/admin/projects?moderationState=hidden_by_admin");
  assert.equal(r.json.total, 1);
  assert.equal(r.json.projects[0].id, pub.pid);
  r = await admin.get("/api/v1/admin/projects?q=Song");
  assert.equal(r.json.total, 2);
  await admin.post(`/api/v1/admin/projects/${pub.pid}/restore`, { reason: "list done" });

  /* Rights claim lifecycle: recorded by admin, nothing auto-hides,
   * provisional hide + restore are explicit admin decisions. */
  r = await admin.post("/api/v1/admin/rights-claims", {
    projectId: pub.pid,
    claimantContact: "rights-holder@example.com",
    claimDetail: "Claims the melody is theirs; received by email.",
    reason: "recorded from email intake",
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const claim = r.json.claim;
  assert.equal(claim.status, "received");
  assert.equal(claim.provisionalHiddenAt, null);
  assert.equal(
    (await anon.get(`/api/v1/projects/${pub.pid}`)).status,
    200,
    "recording a claim does not auto-hide",
  );
  // Claimant contact never leaks outside admin endpoints.
  r = await anon.get(`/api/v1/projects/${pub.pid}`);
  assert.ok(!JSON.stringify(r.json).includes("rights-holder@example.com"));
  r = await alice.get(`/api/v1/projects/${pub.pid}`);
  assert.ok(!JSON.stringify(r.json).includes("rights-holder@example.com"));
  assert.equal((await bob.get(`/api/v1/admin/rights-claims/${claim.id}`)).status, 403);

  // Invalid transition: received -> restored.
  r = await admin.patch(`/api/v1/admin/rights-claims/${claim.id}`, {
    status: "restored",
    reason: "skip review",
  });
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, "invalid_claim_transition");

  // Provisional hide via claim patch (explicit flag).
  r = await admin.patch(`/api/v1/admin/rights-claims/${claim.id}`, {
    provisionalHide: true,
    reason: "prima facie claim; provisional hide pending review",
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.claim.status, "under_review");
  assert.ok(r.json.claim.provisionalHiddenAt);
  assert.equal(r.json.claim.projectModerationState, "hidden_by_admin");
  assert.equal((await anon.get(`/api/v1/projects/${pub.pid}`)).status, 404);
  assert.equal(
    (await anon.get(`/api/v1/projects/${pub.pid}/versions/1/audio`)).status,
    404,
    "provisionally hidden audio blocked",
  );

  // Decide against the claim and restore the project explicitly.
  r = await admin.patch(`/api/v1/admin/rights-claims/${claim.id}`, {
    status: "rejected",
    decisionNote: "Original work; claim not substantiated.",
    restoreProject: true,
    reason: "review complete",
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.claim.status, "rejected");
  assert.ok(r.json.claim.decidedAt);
  assert.ok(r.json.claim.decidedBy);
  assert.equal(r.json.claim.projectModerationState, "normal");
  assert.equal((await anon.get(`/api/v1/projects/${pub.pid}`)).status, 200);
  // Terminal state cannot move again.
  r = await admin.patch(`/api/v1/admin/rights-claims/${claim.id}`, {
    status: "under_review",
    reason: "reopen",
  });
  assert.equal(r.status, 409);
  r = await admin.get(`/api/v1/admin/rights-claims?projectId=${pub.pid}`);
  assert.equal(r.json.total, 1);
  console.log("rights claim lifecycle ok");

  /* Claim accepted path: action_taken keeps the work hidden;
   * restore via claim returns it (status restored). */
  r = await admin.post("/api/v1/admin/rights-claims", {
    projectId: unl.pid,
    claimantContact: "holder2@example.com",
    claimDetail: "Second claim.",
    reason: "recorded",
  });
  const claim2 = r.json.claim;
  r = await admin.patch(`/api/v1/admin/rights-claims/${claim2.id}`, {
    status: "action_taken",
    provisionalHide: true,
    decisionNote: "Claim substantiated; kept hidden.",
    reason: "decision",
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(
    (await anon.get(`/api/v1/projects/${unl.pid}`, {
      headers: { "x-unlisted-token": unl.token },
    })).status,
    404,
  );
  r = await admin.patch(`/api/v1/admin/rights-claims/${claim2.id}`, {
    status: "restored",
    restoreProject: true,
    reason: "license obtained by poster",
  });
  assert.equal(r.status, 200);
  assert.equal(
    (await anon.get(`/api/v1/projects/${unl.pid}`, {
      headers: { "x-unlisted-token": unl.token },
    })).status,
    200,
  );
  console.log("claim action/restore ok");

  /* Posting suspension: login + viewing fine, posting/publishing
   * blocked, existing works remain; unsuspend restores posting. */
  r = await admin.get("/api/v1/admin/users?q=alice");
  assert.equal(r.json.total, 1);
  assert.equal(r.json.users[0].status, "active");
  r = await admin.post(`/api/v1/admin/users/${aliceId}/suspend-posting`, {
    reason: "repeated infringing uploads",
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.user.status, "posting_suspended");
  assert.ok(r.json.user.postingSuspendedAt);
  assert.equal(
    (await admin.post(`/api/v1/admin/users/${aliceId}/suspend-posting`, { reason: "x" })).status,
    409,
    "double suspend conflicts",
  );
  // Existing public work remains visible (initial proposal).
  assert.equal((await anon.get(`/api/v1/projects/${pub.pid}`)).status, 200);
  // Cannot create, publish, or widen visibility.
  assert.equal(
    (await alice.post("/api/v1/projects", { title: "New", workKind: "original" })).status,
    403,
  );
  r = await alice.post(`/api/v1/projects/${pub.pid}/publish`, {});
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, "posting_suspended");
  // Login still works.
  const alice2 = new Client(base);
  r = await alice2.post("/api/v1/auth/login", {
    username: "alice",
    password: "alice-password-1",
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.user.status, "posting_suspended");
  // Admins cannot suspend themselves or other admins.
  const adminId = (await admin.get("/api/v1/me")).json.user.id;
  assert.equal(
    (await admin.post(`/api/v1/admin/users/${adminId}/suspend-posting`, { reason: "x" })).status,
    409,
  );
  r = await admin.post(`/api/v1/admin/users/${aliceId}/unsuspend-posting`, {
    reason: "appeal accepted",
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.user.status, "active");
  assert.equal(r.json.user.postingSuspendedAt, null);
  r = await alice.post(`/api/v1/projects/${pub.pid}/publish`, {});
  assert.equal(r.status, 201, "posting works again after unsuspend");
  assert.equal(r.json.version.versionNumber, 2);
  console.log("posting suspension ok");

  /* Admin delete: all routes blocked for everyone but admin;
   * owner sees only state; restore is not possible. */
  const del = await publishSong(bob, "Doomed Song", "public");
  assert.equal((await anon.get(`/api/v1/projects/${del.pid}`)).status, 200);
  r = await admin.post(`/api/v1/admin/projects/${del.pid}/delete`, {
    reason: "confirmed infringement",
    relatedClaimId: undefined,
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.project.moderationState, "deleted_by_admin");
  for (const path of contentPaths(del.pid)) {
    assert.equal((await anon.get(path)).status, 404, `deleted anon: ${path}`);
    assert.equal((await alice.get(path)).status, 404, `deleted other: ${path}`);
    assert.equal((await admin.get(path)).status, 200, `deleted admin: ${path}`);
  }
  // Owner: metadata/state visible, content blocked.
  r = await bob.get(`/api/v1/projects/${del.pid}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.project.moderationState, "deleted_by_admin");
  assert.equal((await bob.get(`/api/v1/projects/${del.pid}/versions/1/source`)).status, 404);
  assert.equal((await bob.get(`/api/v1/projects/${del.pid}/versions/1/audio`)).status, 404);
  assert.equal((await anon.get("/api/v1/projects?q=Doomed")).json.total, 0);
  assert.equal(
    (await admin.post(`/api/v1/admin/projects/${del.pid}/restore`, { reason: "undo" })).status,
    409,
    "admin-deleted cannot be restored",
  );
  assert.equal(
    (await admin.post(`/api/v1/admin/projects/${del.pid}/delete`, { reason: "again" })).status,
    409,
  );
  assert.equal(
    (await bob.post(`/api/v1/projects/${del.pid}/publish`, {})).status,
    409,
    "owner cannot publish over admin deletion",
  );
  console.log("admin delete ok");

  /* Audit log: every action recorded with reason; append-only
   * (no edit/delete API, records unchanged after attempts). */
  r = await admin.get("/api/v1/admin/actions?limit=100");
  assert.equal(r.status, 200);
  const actions = r.json.actions;
  const kinds = actions.map((a) => a.action);
  for (const expected of [
    "hide_project",
    "restore_project",
    "delete_project",
    "suspend_posting",
    "unsuspend_posting",
    "create_rights_claim",
    "update_rights_claim",
  ]) {
    assert.ok(kinds.includes(expected), `audit contains ${expected}`);
  }
  assert.ok(actions.every((a) => a.reason && a.reason.trim() !== ""));
  assert.ok(actions.every((a) => a.adminUsername === "admin"));
  const claimActions = actions.filter((a) => a.relatedClaimId === claim.id);
  assert.ok(claimActions.length >= 3, "claim-linked actions recorded");
  r = await admin.get(`/api/v1/admin/actions?targetType=project&targetId=${pub.pid}`);
  assert.ok(r.json.total >= 4);
  const firstId = actions[0].id;
  for (const [method, path] of [
    ["PATCH", `/api/v1/admin/actions/${firstId}`],
    ["DELETE", `/api/v1/admin/actions/${firstId}`],
    ["POST", "/api/v1/admin/actions"],
    ["PUT", `/api/v1/admin/actions/${firstId}`],
  ]) {
    const attempt = await admin.request(method, path, { body: { reason: "tamper" } });
    assert.equal(attempt.status, 404, `no audit mutation API: ${method} ${path}`);
  }
  withDb(config, (db) => {
    const row = db.prepare("SELECT * FROM admin_actions WHERE id = ?").get(firstId);
    assert.equal(row.reason, actions[0].reason, "audit record unchanged");
    // Reasons are non-empty at the DB level too.
    assert.throws(() =>
      db
        .prepare(
          `INSERT INTO admin_actions (id, admin_user_id, action, target_type,
             target_id, reason, created_at) VALUES ('x', ?, 'hide_project',
             'project', ?, '   ', ?)`,
        )
        .run(adminId, pub.pid, new Date().toISOString()),
    );
  });
  console.log("audit log ok");
} finally {
  server.close();
}

console.log("phase4-admin tests passed");

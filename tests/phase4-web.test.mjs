// Phase 4 T5 public UI tests (headless).
// Run: node tests/phase4-web.test.mjs
// Covers static delivery of the T5 shell/assets and the exact API
// calls site.js makes (register with invite -> draft -> compile job
// -> publish -> anonymous view/play/trace/download separation ->
// unlisted token -> admin hide/restore/claim/invite).
// Browser rendering/playback itself is NOT verified here (no browser
// in this environment); that remains a manual check.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { openDatabase } from "../apps/api/src/db.ts";
import { createUser, issueInvite } from "../apps/api/src/phase4.ts";
import { Client, migrate, startServer, tempConfig } from "./phase4-helpers.mjs";

const minimal = readFileSync(
  new URL("./corpus/01-minimal.muc", import.meta.url), "utf8",
).replace(/\r\n/g, "\n");

const { config } = tempConfig();
migrate(config);
let inviteCode;
{
  const db = openDatabase(config.dbPath);
  try {
    const admin = await createUser(db, {
      username: "admin",
      password: "admin-password-1",
      role: "admin",
    });
    inviteCode = issueInvite(db, admin.id, 30).code;
  } finally {
    db.close();
  }
}

const { server, base } = await startServer(config);
try {
  /* ---- static delivery of the UI shell + assets ---- */
  const home = await (await fetch(`${base}/`)).text();
  for (const marker of [
    'id="view-home"', 'id="view-work"', 'id="view-draft"', 'id="view-admin"',
    'id="editor"', 'id="trace-highlight"', 'src="/app.js"', 'src="/site.js"',
    "ダウンロードできることは、再利用してよいことを意味しません",
  ]) {
    assert.ok(home.includes(marker), `index.html contains ${marker}`);
  }
  const siteRes = await fetch(`${base}/site.js`);
  assert.equal(siteRes.status, 200);
  assert.match(siteRes.headers.get("content-type"), /javascript/);
  const siteJs = await siteRes.text();
  for (const marker of [
    "/api/v1/auth/register", "inviteCode", "/api/v1/projects",
    "x-unlisted-token", "/api/v1/compile-jobs", "/publish",
    "/api/v1/admin/projects", "/api/v1/admin/rights-claims",
    "/api/v1/admin/invites", "理由の入力が必須です",
    "ダウンロードできることは、再利用してよいことを意味しません",
    "閲覧／ダウンロード／再利用許可について",
    "タグ付けはAPIが未実装",
    "__mmlEditor",
  ]) {
    assert.ok(siteJs.includes(marker), `site.js contains ${marker}`);
  }
  // XSS discipline: user text goes through textContent/DOM APIs only.
  assert.ok(!/\.innerHTML\s*=/.test(siteJs), "site.js never assigns innerHTML");
  assert.ok(!siteJs.includes("document.write"), "site.js never document.write");
  const appJs = await (await fetch(`${base}/app.js`)).text();
  assert.ok(appJs.includes("__mmlRenderStats"), "T0 render stats kept");
  assert.ok(appJs.includes("__mmlEditor"), "editor integration surface");
  assert.ok(appJs.includes("loadPublished"), "published playback loader");
  const css = await (await fetch(`${base}/style.css`)).text();
  assert.ok(css.includes(".rights-box"), "rights box styled");
  assert.ok(css.includes(".trace-active"), "trace highlight styles kept");
  console.log("static ok");

  /* ---- register (invite) -> draft -> compile -> publish, as the UI does ---- */
  const anon = new Client(base);
  assert.equal((await anon.get("/api/v1/projects")).json.total, 0);

  const alice = new Client(base);
  const noInvite = await alice.post("/api/v1/auth/register", {
    username: "alice", password: "alice-password-1",
  });
  assert.equal(noInvite.status, 400, "invite required");
  const registered = await alice.post("/api/v1/auth/register", {
    username: "alice",
    password: "alice-password-1",
    displayName: "Alice <b>test</b>",
    inviteCode,
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.json));
  assert.equal((await alice.get("/api/v1/me")).json.user.username, "alice");

  const xssTitle = `<script>alert("xss")</script> Song`;
  const created = await alice.post("/api/v1/projects", {
    title: xssTitle,
    description: `<img src=x onerror=alert(1)>`,
    workKind: "original",
    visibility: "public",
    licenseId: "cc-by-4.0",
    sourceDownloadEnabled: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const projectId = created.json.project.id;

  const draftPut = await alice.put(`/api/v1/projects/${projectId}/draft`, {
    source: minimal, licenseId: "cc-by-4.0",
  });
  assert.equal(draftPut.status, 200, JSON.stringify(draftPut.json));

  const jobRes = await alice.post("/api/v1/compile-jobs", { projectId });
  assert.equal(jobRes.status, 202, JSON.stringify(jobRes.json));
  let job = jobRes.json.job;
  for (let i = 0; i < 100 && !["succeeded", "failed"].includes(job.status); i++) {
    await new Promise((r) => setTimeout(r, 300));
    job = (await alice.get(`/api/v1/compile-jobs/${job.id}`)).json.job;
  }
  assert.equal(job.status, "succeeded", JSON.stringify(job.diagnostics));

  const publishRes = await alice.post(`/api/v1/projects/${projectId}/publish`, {
    visibility: "public", licenseId: "cc-by-4.0", changelog: "first", wait: false,
  });
  assert.equal(publishRes.status, 202, JSON.stringify(publishRes.json));
  let publishJob = publishRes.json.job;
  for (let i = 0; i < 100 && !["succeeded", "failed"].includes(publishJob.status); i++) {
    await new Promise((r) => setTimeout(r, 300));
    publishJob = (await alice.get(`/api/v1/compile-jobs/${publishJob.id}`)).json.job;
  }
  assert.equal(publishJob.status, "succeeded", JSON.stringify(publishJob.diagnostics));
  assert.equal(publishJob.versionNumber, 1);
  console.log("register/draft/compile/publish ok");

  /* ---- anonymous list/search/work page data ---- */
  const list = await anon.get("/api/v1/projects?limit=20&offset=0");
  assert.equal(list.json.total, 1);
  assert.equal(list.json.projects[0].title, xssTitle, "title stored verbatim (UI escapes)");
  const search = await anon.get(`/api/v1/projects?q=${encodeURIComponent("alice")}`);
  assert.equal(search.json.total, 1, "author search");
  const searchMiss = await anon.get(`/api/v1/projects?q=${encodeURIComponent("no-such")}`);
  assert.equal(searchMiss.json.total, 0);

  const work = await anon.get(`/api/v1/projects/${projectId}`);
  assert.equal(work.status, 200);
  assert.equal(work.json.project.workKind, "original");
  assert.equal(work.json.project.licenseId, "cc-by-4.0");
  const versions = await anon.get(`/api/v1/projects/${projectId}/versions`);
  assert.equal(versions.json.versions.length, 1);
  const detail = await anon.get(`/api/v1/projects/${projectId}/versions/1`);
  assert.equal(detail.json.version.licenseId, "cc-by-4.0");
  assert.ok(detail.json.version.artifacts.some((a) => a.kind === "mub"));
  const source = await anon.get(`/api/v1/projects/${projectId}/versions/1/source`);
  assert.equal(source.json.source, minimal);
  const trace = await anon.get(`/api/v1/projects/${projectId}/versions/1/trace`);
  assert.equal(trace.status, 200);
  assert.equal(trace.json.sourceHash, detail.json.version.sourceHash,
    "trace hash matches version (UI hash guard)");
  assert.ok(trace.json.precision, "precision declared, not assumed");
  const audio = await fetch(`${base}/api/v1/projects/${projectId}/versions/1/audio`);
  assert.equal(audio.status, 200);
  assert.equal(Buffer.from(await audio.arrayBuffer()).subarray(0, 4).toString(), "RIFF");
  const userPage = await anon.get("/api/v1/users/alice");
  assert.equal(userPage.json.projects.length, 1);
  console.log("anonymous view/play/trace ok");

  /* ---- download separation: OFF blocks DL, not viewing/playback ---- */
  const dl = await fetch(`${base}/api/v1/projects/${projectId}/versions/1/source/download`);
  assert.equal(dl.status, 200);
  await alice.patch(`/api/v1/projects/${projectId}`, { sourceDownloadEnabled: false });
  const dlOff = await fetch(`${base}/api/v1/projects/${projectId}/versions/1/source/download`);
  assert.equal(dlOff.status, 403, "download disabled");
  assert.equal((await dlOff.clone().json()).error.code, "download_disabled");
  const artifactOff = await fetch(
    `${base}/api/v1/projects/${projectId}/versions/1/artifacts/mub`,
  );
  assert.equal(artifactOff.status, 403, "artifact download follows same setting");
  assert.equal(
    (await anon.get(`/api/v1/projects/${projectId}/versions/1/source`)).status, 200,
    "source viewing still allowed",
  );
  const audioOff = await fetch(`${base}/api/v1/projects/${projectId}/versions/1/audio`);
  assert.equal(audioOff.status, 200, "playback still allowed");
  await audioOff.arrayBuffer();
  const detailOff = await anon.get(`/api/v1/projects/${projectId}/versions/1`);
  assert.ok(detailOff.json.version.artifacts.every((a) => a.downloadEnabled === false),
    "UI can mirror disabled downloads");
  await alice.patch(`/api/v1/projects/${projectId}`, { sourceDownloadEnabled: true });
  console.log("download separation ok");

  /* ---- unlisted token URL flow (header, as site.js sends it) ---- */
  const unlisted = await alice.post("/api/v1/projects", {
    title: "Secret Song", workKind: "ear_copy", visibility: "unlisted",
  });
  const unlistedId = unlisted.json.project.id;
  await alice.put(`/api/v1/projects/${unlistedId}/draft`, { source: minimal });
  const unlistedPublish = await alice.post(
    `/api/v1/projects/${unlistedId}/publish`,
    { visibility: "unlisted", wait: true },
  );
  assert.equal(unlistedPublish.status, 201, JSON.stringify(unlistedPublish.json));
  const token = unlistedPublish.json.unlistedToken ?? unlisted.json.unlistedToken;
  assert.ok(token, "unlisted token issued once");
  assert.equal((await anon.get(`/api/v1/projects/${unlistedId}`)).status, 404,
    "unlisted invisible without token");
  const withToken = await anon.get(`/api/v1/projects/${unlistedId}`, {
    headers: { "x-unlisted-token": token },
  });
  assert.equal(withToken.status, 200, "unlisted visible with token header");
  assert.equal(withToken.json.project.workKind, "ear_copy");
  const listAfter = await anon.get("/api/v1/projects");
  assert.ok(!listAfter.json.projects.some((p) => p.id === unlistedId),
    "unlisted not in public list");
  console.log("unlisted ok");

  /* ---- admin UI calls: hide/restore, claim, invite, reason required ---- */
  const admin = new Client(base);
  const login = await admin.post("/api/v1/auth/login", {
    username: "admin", password: "admin-password-1",
  });
  assert.equal(login.status, 200);
  assert.equal(login.json.user.role, "admin");

  const noReason = await admin.post(`/api/v1/admin/projects/${projectId}/hide`, {
    reason: "  ",
  });
  assert.equal(noReason.status, 400, "reason required");
  const hide = await admin.post(`/api/v1/admin/projects/${projectId}/hide`, {
    reason: "web test hide",
  });
  assert.equal(hide.status, 200, JSON.stringify(hide.json));
  assert.equal((await anon.get(`/api/v1/projects/${projectId}`)).status, 404,
    "hidden work blocked for anonymous");
  const restore = await admin.post(`/api/v1/admin/projects/${projectId}/restore`, {
    reason: "web test restore",
  });
  assert.equal(restore.status, 200);
  assert.equal((await anon.get(`/api/v1/projects/${projectId}`)).status, 200);

  const claim = await admin.post("/api/v1/admin/rights-claims", {
    projectId,
    claimantContact: "rights@example.invalid",
    claimDetail: "test claim",
    reason: "recorded from web test",
  });
  assert.equal(claim.status, 201, JSON.stringify(claim.json));
  const claimPatch = await admin.patch(
    `/api/v1/admin/rights-claims/${claim.json.claim.id}`,
    { status: "under_review", provisionalHide: true, reason: "provisional" },
  );
  assert.equal(claimPatch.status, 200, JSON.stringify(claimPatch.json));
  assert.equal((await anon.get(`/api/v1/projects/${projectId}`)).status, 404,
    "provisional hide blocks anonymous");
  const claimRestore = await admin.patch(
    `/api/v1/admin/rights-claims/${claim.json.claim.id}`,
    { status: "rejected", restoreProject: true, reason: "claim rejected" },
  );
  assert.equal(claimRestore.status, 200, JSON.stringify(claimRestore.json));
  assert.equal((await anon.get(`/api/v1/projects/${projectId}`)).status, 200);

  const invite = await admin.post("/api/v1/admin/invites", {
    expiresInDays: 7, reason: "web test invite",
  });
  assert.equal(invite.status, 201);
  assert.ok(invite.json.code, "invite code shown once");
  const invites = await admin.get("/api/v1/admin/invites");
  assert.ok(invites.json.invites.some((i) => i.id === invite.json.id));
  const actions = await admin.get("/api/v1/admin/actions?limit=20&offset=0");
  assert.ok(actions.json.actions.length >= 4, "audit log recorded");
  assert.ok(actions.json.actions.every((a) => a.reason), "all actions have reasons");
  console.log("admin ok");
} finally {
  server.close();
}
console.log("phase4-web tests passed");

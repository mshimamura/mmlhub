// Phase 5 S7 E2E test: the whole user journey over real HTTP against
// a real server (createAppServer with Phase 4 enabled, temp data dir).
//
//   admin bootstrap (same createUser the create-admin CLI calls)
//   -> admin login -> invite issue (API) -> register -> logout/login
//   -> project create -> draft save (corpus sample) -> draft compile
//   -> publish -> public list / work page APIs -> artifacts
//   (mub/vgm/trace) -> WAV (RIFF) -> trace sourceHash consistency
//   -> admin hide (gone from public surface) -> restore (back)
//
// This complements, and does not replace, browser verification.
// Requires mucomDotNET tools in .tools/ (scripts/setup-mucomdotnet.sh).
// Run: node tests/e2e.test.mjs
import assert from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { openDatabase } from "../apps/api/src/db.ts";
import { createUser } from "../apps/api/src/phase4.ts";
import { Client, migrate, startServer, tempConfig } from "./phase4-helpers.mjs";

const sample = readFileSync(new URL("./corpus/01-minimal.muc", import.meta.url), "utf8");
const sampleHash = createHash("sha256").update(sample).digest("hex");

let stepNo = 0;
/** Run one named step; a failure names the step so the broken stage
 *  is identifiable from the output alone (S7 completion condition). */
async function step(name, fn) {
  stepNo += 1;
  const label = `[e2e] step ${stepNo}: ${name}`;
  const started = Date.now();
  try {
    const result = await fn();
    console.log(`${label} ok (${Date.now() - started}ms)`);
    return result;
  } catch (err) {
    console.error(`${label} FAILED (${Date.now() - started}ms)`);
    throw new Error(`${label} failed: ${err.message}`, { cause: err });
  }
}

/** Assert an HTTP status, dumping the response body on mismatch. */
function expectStatus(res, status, what) {
  assert.equal(
    res.status,
    status,
    `${what}: expected HTTP ${status}, got ${res.status}: ${res.text?.slice(0, 500)}`,
  );
}

const { config } = tempConfig();
migrate(config);

await step("admin bootstrap (create-admin CLI equivalent)", async () => {
  const db = openDatabase(config.dbPath);
  try {
    const admin = await createUser(db, {
      username: "e2e-admin",
      password: "e2e-admin-password",
      role: "admin",
    });
    assert.equal(admin.role, "admin");
  } finally {
    db.close();
  }
});

const { server, base } = await startServer(config);
const admin = new Client(base);
const anon = new Client(base);
let inviteCode;
let user;
let projectId;

async function rawGet(client, path) {
  const res = await fetch(`${base}${path}`, {
    headers: client.cookies.size ? { cookie: client.cookieHeader() } : {},
  });
  return { status: res.status, buf: Buffer.from(await res.arrayBuffer()), headers: res.headers };
}

async function waitJob(client, jobId) {
  for (let i = 0; i < 160; i++) {
    const r = await client.get(`/api/v1/compile-jobs/${jobId}`);
    expectStatus(r, 200, "poll compile job");
    if (["succeeded", "failed", "cancelled"].includes(r.json.job.status)) {
      return r.json.job;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`compile job ${jobId} did not finish within 40s`);
}

try {
  await step("admin login", async () => {
    const r = await admin.post("/api/v1/auth/login", {
      username: "e2e-admin",
      password: "e2e-admin-password",
    });
    expectStatus(r, 200, "admin login");
    assert.equal(r.json.user.role, "admin");
    assert.ok(admin.csrfToken, "login issues a CSRF token");
  });

  await step("admin issues invite", async () => {
    const r = await admin.post("/api/v1/admin/invites", { reason: "e2e test invite" });
    expectStatus(r, 201, "issue invite");
    assert.ok(r.json.code, "invite code returned once");
    inviteCode = r.json.code;
  });

  user = new Client(base);
  await step("register with invite", async () => {
    const r = await user.post("/api/v1/auth/register", {
      username: "e2e-user",
      password: "e2e-user-password",
      inviteCode,
    });
    expectStatus(r, 201, "register");
    assert.equal(r.json.user.username, "e2e-user");
  });

  await step("logout, then login again", async () => {
    expectStatus(await user.post("/api/v1/auth/logout"), 200, "logout");
    expectStatus(await user.get("/api/v1/me"), 401, "me after logout");
    const r = await user.post("/api/v1/auth/login", {
      username: "e2e-user",
      password: "e2e-user-password",
    });
    expectStatus(r, 200, "login");
    const me = await user.get("/api/v1/me");
    expectStatus(me, 200, "me after login");
    assert.equal(me.json.user.username, "e2e-user");
  });

  await step("create project", async () => {
    const r = await user.post("/api/v1/projects", {
      title: "E2E Sample Song",
      workKind: "original",
      licenseId: "cc-by-4.0",
    });
    expectStatus(r, 201, "create project");
    projectId = r.json.project.id;
    assert.ok(projectId);
    // Not published yet: invisible to the public.
    expectStatus(await anon.get(`/api/v1/projects/${projectId}`), 404, "unpublished project is not public");
  });

  await step("save draft (sample song)", async () => {
    const r = await user.put(`/api/v1/projects/${projectId}/draft`, { source: sample });
    expectStatus(r, 200, "save draft");
    assert.equal(r.json.draft.source, sample, "draft round-trips the exact source");
  });

  await step("draft compile job succeeds", async () => {
    const r = await user.post("/api/v1/compile-jobs", { projectId });
    expectStatus(r, 202, "queue draft compile");
    const job = await waitJob(user, r.json.job.id);
    assert.equal(job.status, "succeeded", `diagnostics: ${JSON.stringify(job.diagnostics)}`);
    assert.equal(job.sourceHash, sampleHash, "job binds the exact source hash");
    assert.deepEqual(job.artifacts.map((a) => a.kind).sort(), ["mub", "trace", "vgm"]);
  });

  await step("publish as public", async () => {
    const r = await user.post(`/api/v1/projects/${projectId}/publish`, {
      visibility: "public",
      changelog: "e2e first release",
    });
    expectStatus(r, 201, "publish");
    assert.equal(r.json.version.versionNumber, 1);
    assert.equal(r.json.version.sourceHash, sampleHash);
    assert.equal(r.json.project.visibility, "public");
  });

  await step("public list and work page APIs", async () => {
    const list = await anon.get("/api/v1/projects?q=E2E%20Sample");
    expectStatus(list, 200, "public list");
    assert.equal(list.json.total, 1, "published work is listed");
    assert.equal(list.json.projects[0].id, projectId);

    const page = await anon.get(`/api/v1/projects/${projectId}`);
    expectStatus(page, 200, "work page");
    assert.equal(page.json.project.title, "E2E Sample Song");

    const versions = await anon.get(`/api/v1/projects/${projectId}/versions`);
    expectStatus(versions, 200, "version list");
    assert.equal(versions.json.versions.length, 1);

    const version = await anon.get(`/api/v1/projects/${projectId}/versions/1`);
    expectStatus(version, 200, "version page");
    assert.equal(version.json.version.sourceHash, sampleHash);
    assert.equal(version.json.version.licenseId, "cc-by-4.0");

    const source = await anon.get(`/api/v1/projects/${projectId}/versions/1/source`);
    expectStatus(source, 200, "source view");
    assert.equal(source.json.source, sample);
  });

  await step("artifacts: list + mub/vgm/trace downloads", async () => {
    const list = await anon.get(`/api/v1/projects/${projectId}/versions/1/artifacts`);
    expectStatus(list, 200, "artifact list");
    assert.deepEqual(
      list.json.artifacts.map((a) => a.kind).sort(),
      ["mub", "trace", "vgm", "wav"],
    );

    const mub = await rawGet(anon, `/api/v1/projects/${projectId}/versions/1/artifacts/mub`);
    assert.equal(mub.status, 200, "mub download");
    assert.ok(mub.buf.length > 0, "mub is non-empty");

    const vgm = await rawGet(anon, `/api/v1/projects/${projectId}/versions/1/artifacts/vgm`);
    assert.equal(vgm.status, 200, "vgm download");
    assert.equal(vgm.buf.toString("ascii", 0, 4), "Vgm ", "vgm header");
    assert.ok(vgm.buf.readUInt32LE(0x18) > 0, "vgm total samples > 0");

    const trace = await rawGet(anon, `/api/v1/projects/${projectId}/versions/1/artifacts/trace`);
    assert.equal(trace.status, 200, "trace download");
    const traceDoc = JSON.parse(trace.buf.toString("utf8"));
    assert.equal(traceDoc.sourceHash, sampleHash, "downloaded trace hash matches source");
  });

  await step("WAV playback (RIFF)", async () => {
    const wav = await rawGet(anon, `/api/v1/projects/${projectId}/versions/1/audio`);
    assert.equal(wav.status, 200, "audio");
    assert.equal(wav.buf.toString("ascii", 0, 4), "RIFF", "WAV RIFF header");
    assert.equal(wav.buf.toString("ascii", 8, 12), "WAVE", "WAV WAVE header");
    assert.ok(wav.buf.length > 44, "WAV has audio data beyond the header");
  });

  await step("trace API sourceHash consistency", async () => {
    const r = await anon.get(`/api/v1/projects/${projectId}/versions/1/trace`);
    expectStatus(r, 200, "trace API");
    assert.equal(r.json.sourceHash, sampleHash, "trace sourceHash == sha256(source)");
    assert.ok(r.json.events.length > 0, "trace has events");
    assert.ok(
      r.json.events.every((e) => e.endSample > e.startSample),
      "every trace event has a positive span",
    );
  });

  await step("admin hide removes the work from the public surface", async () => {
    const r = await admin.post(`/api/v1/admin/projects/${projectId}/hide`, {
      reason: "e2e hide check",
    });
    expectStatus(r, 200, "admin hide");
    assert.equal(r.json.project.moderationState, "hidden_by_admin");

    expectStatus(await anon.get(`/api/v1/projects/${projectId}`), 404, "hidden work page");
    const list = await anon.get("/api/v1/projects?q=E2E%20Sample");
    assert.equal(list.json.total, 0, "hidden work leaves the public list");
    expectStatus(
      await anon.get(`/api/v1/projects/${projectId}/versions/1/trace`),
      404,
      "hidden trace",
    );
    const wav = await rawGet(anon, `/api/v1/projects/${projectId}/versions/1/audio`);
    assert.equal(wav.status, 404, "hidden audio (even though WAV was cached)");
    // Owner and admin still see it.
    expectStatus(await user.get(`/api/v1/projects/${projectId}`), 200, "owner still sees hidden work");
    expectStatus(await admin.get(`/api/v1/projects/${projectId}`), 200, "admin still sees hidden work");
  });

  await step("admin restore brings the work back", async () => {
    const r = await admin.post(`/api/v1/admin/projects/${projectId}/restore`, {
      reason: "e2e restore check",
    });
    expectStatus(r, 200, "admin restore");
    assert.equal(r.json.project.moderationState, "normal");
    assert.equal(r.json.project.visibility, "public", "restores to previous visibility");

    expectStatus(await anon.get(`/api/v1/projects/${projectId}`), 200, "restored work page");
    const list = await anon.get("/api/v1/projects?q=E2E%20Sample");
    assert.equal(list.json.total, 1, "restored work is listed again");
    const wav = await rawGet(anon, `/api/v1/projects/${projectId}/versions/1/audio`);
    assert.equal(wav.status, 200, "restored audio");
    assert.equal(wav.buf.toString("ascii", 0, 4), "RIFF");
  });
} finally {
  server.close();
  server.closeAllConnections?.();
}

console.log(`e2e tests passed (${stepNo} steps)`);

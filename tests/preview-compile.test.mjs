// Browser preview compile tests: POST /api/compile with Phase 4
// mounted is a queued purpose='preview' job, so the editor preview
// works in the app/worker (Docker) deployment where the adapter must
// not run in the HTTP process. Covers app+worker execution, anonymous
// and logged-in (CSRF) previews, result/artifact access rules,
// compile-error diagnostics as a result, validation, rate limit,
// queue cap, migration 0005, and the editor's readable error display.
// Requires mucomDotNET tools in .tools/ (scripts/setup-mucomdotnet.sh).
// Run: node tests/preview-compile.test.mjs
import assert from "node:assert";
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMigrations, openDatabase } from "../apps/api/src/db.ts";
import { Phase4App, createUser, issueInvite } from "../apps/api/src/phase4.ts";
import {
  Client,
  migrate,
  startServer,
  tempConfig,
} from "./phase4-helpers.mjs";

const minimal = readFileSync(
  new URL("./corpus/01-minimal.muc", import.meta.url),
  "utf8",
);
const errorSource = readFileSync(
  new URL("./corpus/02-error.muc", import.meta.url),
  "utf8",
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function closeServer(server) {
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
  await sleep(100);
}

/* Migration 0005: preview jobs allowed, other purposes keep the
 * exactly-one-of project/version rule, existing jobs preserved. */
{
  const { config } = tempConfig();
  const oldMigrations = mkdtempSync(join(tmpdir(), "mml-migrations-old-"));
  for (const name of [
    "0001_phase4.sql",
    "0002_phase4_compile_admin.sql",
    "0003_phase4_deletion_gc.sql",
    "0004_phase5_ops.sql",
  ]) {
    copyFileSync(
      new URL(`../apps/api/src/migrations/${name}`, import.meta.url),
      join(oldMigrations, name),
    );
  }
  const db = openDatabase(config.dbPath);
  applyMigrations(db, oldMigrations);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, username, username_lower, password_hash, role, status, created_at, updated_at)
     VALUES ('u1', 'alice', 'alice', 'x', 'user', 'active', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO projects (id, owner_id, title, format_id, work_kind, created_at, updated_at)
     VALUES ('p1', 'u1', 'Song', 'mucom88-muc', 'original', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO compile_jobs (id, draft_project_id, requested_by, status, queued_at, purpose)
     VALUES ('j1', 'p1', 'u1', 'succeeded', ?, 'draft')`,
  ).run(now);
  assert.deepEqual(applyMigrations(db), ["0005_preview_compile_jobs.sql"]);
  assert.equal(
    db.prepare("SELECT purpose FROM compile_jobs WHERE id = 'j1'").get().purpose,
    "draft",
    "existing job preserved by rebuild",
  );
  // Preview: no project, no version, anonymous requester allowed.
  db.prepare(
    `INSERT INTO compile_jobs (id, requested_by, status, queued_at, purpose)
     VALUES ('pv1', NULL, 'queued', ?, 'preview')`,
  ).run(now);
  // Draft with neither project nor version is still rejected.
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO compile_jobs (id, requested_by, status, queued_at, purpose)
           VALUES ('bad1', 'u1', 'queued', ?, 'draft')`,
        )
        .run(now),
    /CHECK/,
  );
  db.close();
  console.log("migration 0005 ok");
}

/* App role + separate worker: preview compiles end to end. */
{
  const { config } = tempConfig({
    role: "app",
    jobWaitTimeoutMs: 60_000,
    jobPollIntervalMs: 50,
    workerPollIntervalMs: 100,
  });
  migrate(config);
  let inviteCode;
  {
    const db = openDatabase(config.dbPath);
    try {
      await createUser(db, {
        username: "admin",
        password: "admin-password-1",
        role: "admin",
      });
      inviteCode = issueInvite(db, null, 30).code;
    } finally {
      db.close();
    }
  }
  const { server, base } = await startServer(config);
  const worker = new Phase4App({ ...config, role: "worker" });
  try {
    const anon = new Client(base);
    // Anonymous preview (Phase 3 policy) succeeds via the worker.
    let r = await anon.post("/api/compile", { source: minimal });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok(
      r.json.status === "success" || r.json.status === "warning",
      JSON.stringify(r.json.diagnostics),
    );
    assert.ok(r.json.trace?.events?.length > 0, "trace events present");
    assert.equal(r.json.trace.sourceHash, r.json.sourceHash);
    const kinds = r.json.artifacts.map((a) => a.kind).sort();
    assert.deepEqual(kinds, ["mub", "trace", "vgm", "wav"]);
    const wav = r.json.artifacts.find((a) => a.kind === "wav");
    const wavRes = await fetch(`${base}${wav.url}`);
    assert.equal(wavRes.status, 200);
    assert.equal(
      Buffer.from(await wavRes.arrayBuffer()).subarray(0, 4).toString(),
      "RIFF",
    );
    // Polling the finished anonymous job returns the same result
    // (capability URL: the job id is the credential).
    r = await anon.get(`/api/compile/${r.json.jobId}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.jobStatus, "succeeded");
    console.log("anonymous preview via worker ok");

    // Compile error is a result with diagnostics, not an HTTP error.
    r = await anon.post("/api/compile", { source: errorSource });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.status, "error");
    assert.deepEqual(r.json.artifacts, []);
    assert.ok(r.json.diagnostics.some((d) => d.severity === "error"));
    console.log("preview compile error diagnostics ok");

    // Validation errors carry a readable message string.
    r = await anon.post("/api/compile", {
      source: minimal,
      files: [{ path: "../evil.dat", contentBase64: "AA==" }],
    });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.equal(typeof r.json.error.message, "string");
    assert.ok(r.json.error.message.length > 0);
    r = await anon.post("/api/compile", { files: [] });
    assert.equal(r.status, 400);
    assert.match(r.json.error.message, /source/);
    console.log("preview validation ok");

    // Logged-in preview requires CSRF; with it, succeeds, and the
    // result/artifacts are not visible to anonymous or other users.
    const alice = new Client(base);
    r = await alice.post("/api/v1/auth/register", {
      username: "alice",
      password: "alice-password-1",
      inviteCode,
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    r = await alice.post(
      "/api/compile",
      { source: minimal },
      { csrf: false },
    );
    assert.equal(r.status, 403, JSON.stringify(r.json));
    assert.equal(r.json.error.code, "csrf_failed");
    assert.match(r.json.error.message, /CSRF/);
    r = await alice.post("/api/compile", { source: minimal });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const aliceJobId = r.json.jobId;
    const aliceWavUrl = r.json.artifacts.find((a) => a.kind === "wav").url;
    assert.equal((await anon.get(`/api/compile/${aliceJobId}`)).status, 404);
    assert.equal((await fetch(`${base}${aliceWavUrl}`)).status, 404);
    assert.equal((await alice.get(`/api/compile/${aliceJobId}`)).status, 200);
    console.log("logged-in preview + access rules ok");
  } finally {
    await worker.close();
    await closeServer(server);
  }
}

/* Queue cap + rate limit apply to preview jobs (app role, no worker:
 * the first preview stays queued, so the cap is hit deterministically). */
{
  const { config } = tempConfig({
    role: "app",
    jobWaitTimeoutMs: 300,
    jobPollIntervalMs: 50,
    compileQueueMax: 1,
  });
  migrate(config);
  const { server, base } = await startServer(config);
  try {
    const anon = new Client(base);
    let r = await anon.post("/api/compile", { source: minimal });
    assert.equal(r.status, 202, JSON.stringify(r.json));
    assert.ok(r.json.job.id);
    r = await anon.get(`/api/compile/${r.json.job.id}`);
    assert.equal(r.status, 202, "still queued without a worker");
    r = await anon.post("/api/compile", { source: minimal });
    assert.equal(r.status, 503, JSON.stringify(r.json));
    assert.equal(r.json.error.code, "compile_queue_full");
    assert.match(r.json.error.message, /queue is full/);
    assert.ok(Number(r.headers.get("retry-after")) >= 1);
    console.log("preview queue cap ok");
  } finally {
    await closeServer(server);
  }
}
{
  const { config } = tempConfig({
    role: "app",
    jobWaitTimeoutMs: 300,
    jobPollIntervalMs: 50,
    compileRateIpPerWindow: 1,
    compileRateBurstFactor: 1,
  });
  migrate(config);
  const { server, base } = await startServer(config);
  try {
    const anon = new Client(base);
    let r = await anon.post("/api/compile", { source: minimal });
    assert.equal(r.status, 202, JSON.stringify(r.json));
    r = await anon.post("/api/compile", { source: minimal });
    assert.equal(r.status, 429, JSON.stringify(r.json));
    assert.equal(r.json.error.code, "compile_rate_limited");
    assert.match(r.json.error.message, /too many compile requests/);
    console.log("preview rate limit ok");
  } finally {
    await closeServer(server);
  }
}

/* Editor UI: server error objects are shown as readable messages,
 * never "[object Object]", and 202 preview jobs are polled. */
{
  const appJs = readFileSync(
    new URL("../apps/web/app.js", import.meta.url),
    "utf8",
  );
  assert.ok(appJs.includes("result?.error?.message"), "error.message shown");
  assert.ok(!appJs.includes("result.error ??"), "no raw error object stringified");
  assert.ok(appJs.includes("res.status === 202"), "202 preview polling");
  assert.ok(appJs.includes("x-csrf-token"), "CSRF header sent");
  console.log("editor error display ok");
}

console.log("preview-compile tests passed");

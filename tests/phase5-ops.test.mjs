// Phase 5 core tests: role separation (app/worker/all), WAV render
// jobs, compile rate limits + queue cap, /healthz + /readyz, admin
// metrics, structured logs without secrets, migration 0004 upgrade.
// Requires mucomDotNET tools in .tools/ (scripts/setup-mucomdotnet.sh).
// Run: node tests/phase5-ops.test.mjs
import assert from "node:assert";
import { spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../apps/api/src/config.ts";
import { applyMigrations, openDatabase } from "../apps/api/src/db.ts";
import {
  Phase4App,
  createUser,
  issueInvite,
} from "../apps/api/src/phase4.ts";
import {
  Client,
  migrate,
  startServer,
  tempConfig,
  withDb,
} from "./phase4-helpers.mjs";

const minimal = readFileSync(new URL("./corpus/01-minimal.muc", import.meta.url), "utf8");
const SOURCE_MARKER = "SECRET_SOURCE_MARKER_5f3a";
const markedSource = minimal.replace("Minimal Trace Test", SOURCE_MARKER);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitJob(client, jobId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await client.get(`/api/v1/compile-jobs/${jobId}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    if (["succeeded", "failed", "cancelled"].includes(r.json.job.status)) {
      return r.json.job;
    }
    if (Date.now() > deadline) throw new Error(`job ${jobId} stuck: ${r.json.job.status}`);
    await sleep(200);
  }
}

async function makeProject(client, title, source = minimal) {
  const created = await client.post("/api/v1/projects", {
    title,
    workKind: "original",
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const pid = created.json.project.id;
  const put = await client.put(`/api/v1/projects/${pid}/draft`, { source });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  return pid;
}

async function closeServer(server) {
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
  await sleep(100);
}

/* Env contract: role parsing and Phase 5 defaults. */
{
  assert.equal(loadConfig({}).role, "all");
  assert.equal(loadConfig({ MML_ROLE: "app" }).role, "app");
  assert.equal(loadConfig({ MML_ROLE: "worker" }).role, "worker");
  assert.throws(() => loadConfig({ MML_ROLE: "bogus" }), /MML_ROLE/);
  const defaults = loadConfig({});
  assert.equal(defaults.compileRateUserPerWindow, 10);
  assert.equal(defaults.compileQueueMax, 32);
  assert.equal(defaults.trustProxy, false);
  assert.equal(loadConfig({ MML_TRUST_PROXY: "1" }).trustProxy, true);
  console.log("config env contract ok");
}

/* ------------------------------------------------------------------ */
/* Migration 0004 upgrade over a Phase 4 database with existing jobs  */
/* ------------------------------------------------------------------ */
{
  const { dir, config } = tempConfig();
  const oldMigrations = mkdtempSync(join(tmpdir(), "mml-migrations-old-"));
  for (const name of [
    "0001_phase4.sql",
    "0002_phase4_compile_admin.sql",
    "0003_phase4_deletion_gc.sql",
  ]) {
    copyFileSync(
      new URL(`../apps/api/src/migrations/${name}`, import.meta.url),
      join(oldMigrations, name),
    );
  }
  const db = openDatabase(config.dbPath);
  try {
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
    const applied = applyMigrations(db);
    assert.deepEqual(applied, ["0004_phase5_ops.sql", "0005_preview_compile_jobs.sql"]);
    const kept = db.prepare("SELECT * FROM compile_jobs WHERE id = 'j1'").get();
    assert.equal(kept.purpose, "draft", "existing job preserved by rebuild");
    assert.equal(kept.requested_by, "u1");
    // WAV job with anonymous requester is allowed after 0004.
    db.prepare(
      "INSERT INTO blobs (hash, size_bytes, storage_path, created_at) VALUES ('blob-1', 1, 'x', ?)",
    ).run(now);
    db.prepare(
      `INSERT INTO project_versions (id, project_id, version_number, source_blob_ref, source_hash, source_encoding, license_id, created_at)
       VALUES ('v1', 'p1', 1, 'blob-1', 'h', 'utf-8', 'cc0-1.0', ?)`,
    ).run(now);
  } finally {
    // closed below after the duplicate-key check
  }
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO compile_jobs (id, project_version_id, requested_by, status, queued_at, purpose, wav_cache_key)
     VALUES ('w1', 'v1', NULL, 'queued', ?, 'wav', 'key-1')`,
  ).run(now);
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO compile_jobs (id, project_version_id, requested_by, status, queued_at, purpose, wav_cache_key)
           VALUES ('w2', 'v1', NULL, 'queued', ?, 'wav', 'key-1')`,
        )
        .run(now),
    /UNIQUE/,
    "duplicate active WAV job for one cache key is rejected",
  );
  db.close();
  console.log("migration 0004 upgrade ok");
}

/* ------------------------------------------------------------------ */
/* Role separation: app enqueues only, worker executes, WAV via job   */
/* ------------------------------------------------------------------ */
const logLines = [];
const { dir, config } = tempConfig({
  role: "app",
  jobWaitTimeoutMs: 1500,
  wavWaitTimeoutMs: 30_000,
  jobPollIntervalMs: 50,
  workerPollIntervalMs: 100,
  logSink: (line) => logLines.push(line),
});
migrate(config);
let aliceInvite;
{
  const db = openDatabase(config.dbPath);
  try {
    await createUser(db, { username: "admin", password: "admin-password-1", role: "admin" });
    aliceInvite = issueInvite(db, null, 30).code;
  } finally {
    db.close();
  }
}
let { server, base } = await startServer(config);
let worker = null;
let workerProcess = null;
try {
  const anon = new Client(base);
  const admin = new Client(base);
  let r = await admin.post("/api/v1/auth/login", {
    username: "admin",
    password: "admin-password-1",
  });
  assert.equal(r.status, 200);
  const alice = new Client(base);
  r = await alice.post("/api/v1/auth/register", {
    username: "alice",
    password: "alice-password-1",
    inviteCode: aliceInvite,
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));

  // healthz is liveness only; readyz flags the missing worker.
  r = await anon.get("/healthz");
  assert.equal(r.status, 200);
  assert.equal(r.json.status, "ok");
  assert.equal(r.json.role, "app");
  r = await anon.get("/readyz");
  assert.equal(r.status, 503, "readyz must flag worker absence in app role");
  assert.equal(r.json.status, "not_ready");
  assert.equal(r.json.checks.database.ok, true);
  assert.equal(r.json.checks.migrations.ok, true);
  assert.equal(r.json.checks.blobStorage.ok, true);
  assert.equal(r.json.checks.worker.ok, false);
  assert.equal(r.json.checks.worker.live, false);

  // Metrics are admin-only.
  assert.equal((await anon.get("/api/v1/admin/metrics")).status, 401);
  assert.equal((await alice.get("/api/v1/admin/metrics")).status, 403);
  r = await admin.get("/api/v1/admin/metrics");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.role, "app");
  assert.ok("compile" in r.json && "queue" in r.json && "storage" in r.json && "api" in r.json);

  // Editor preview compile is queued as a purpose='preview' job in
  // the app role (never executed in-process): with no worker it waits
  // out jobWaitTimeoutMs and answers 202 + job id to poll.
  r = await anon.post("/api/compile", { source: minimal });
  assert.equal(r.status, 202, JSON.stringify(r.json));
  const previewJobId = r.json.job.id;
  assert.ok(previewJobId);

  const pid = await makeProject(alice, "Role Song", markedSource);
  r = await alice.post("/api/v1/compile-jobs", { projectId: pid });
  assert.equal(r.status, 202, JSON.stringify(r.json));
  const draftJobId = r.json.job.id;
  await sleep(700);
  r = await alice.get(`/api/v1/compile-jobs/${draftJobId}`);
  assert.equal(r.json.job.status, "queued", "app role must not execute jobs");

  // Simulate a job left running by a dead worker; restarting the app
  // must not steal/requeue it (crash recovery is worker-only).
  withDb(config, (db) => {
    db.prepare(
      "UPDATE compile_jobs SET status = 'running', started_at = ? WHERE id = ?",
    ).run(new Date().toISOString(), draftJobId);
  });
  await closeServer(server);
  ({ server, base } = await startServer(config));
  const alice2 = new Client(base);
  r = await alice2.post("/api/v1/auth/login", {
    username: "alice",
    password: "alice-password-1",
  });
  assert.equal(r.status, 200);
  await sleep(500);
  r = await alice2.get(`/api/v1/compile-jobs/${draftJobId}`);
  assert.equal(r.json.job.status, "running", "app startup must not reclaim running jobs");

  // Publish waits by DB polling and times out with 503 + Retry-After
  // + the job to poll, while no worker exists.
  r = await alice2.post(`/api/v1/projects/${pid}/publish`, { visibility: "public" });
  assert.equal(r.status, 503, JSON.stringify(r.json));
  assert.equal(r.json.error.code, "compile_job_timeout");
  assert.ok(Number(r.headers.get("retry-after")) >= 1);
  const publishJobId = r.json.job.id;
  assert.ok(publishJobId);

  // A separate worker instance executes both jobs (crash recovery
  // requeues the abandoned running job first).
  worker = new Phase4App({ ...config, role: "worker", staleRunningSeconds: 2 });
  const draftJob = await waitJob(alice2, draftJobId);
  assert.equal(draftJob.status, "succeeded", JSON.stringify(draftJob.diagnostics));
  const publishJob = await waitJob(alice2, publishJobId);
  assert.equal(publishJob.status, "succeeded", JSON.stringify(publishJob.diagnostics));
  assert.equal(publishJob.versionNumber, 1, "publish completed in worker after app timeout");

  // The queued preview job also completed in the worker; polling it
  // returns the CompileResult shape with trace + artifact URLs.
  const previewAnon = new Client(base); // server restarted since enqueue
  for (let i = 0; i < 100; i++) {
    r = await previewAnon.get(`/api/compile/${previewJobId}`);
    if (r.status !== 202) break;
    await sleep(200);
  }
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.status === "success" || r.json.status === "warning", JSON.stringify(r.json.diagnostics));
  assert.ok(r.json.trace?.events?.length > 0, "preview trace present");
  const previewWav = r.json.artifacts.find((a) => a.kind === "wav");
  assert.ok(previewWav?.url, "preview WAV artifact URL present");
  const previewWavRes = await fetch(`${base}${previewWav.url}`);
  assert.equal(previewWavRes.status, 200);
  assert.equal(Buffer.from(await previewWavRes.arrayBuffer()).subarray(0, 4).toString(), "RIFF");

  const anon2 = new Client(base);
  r = await anon2.get("/readyz");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.checks.worker.live, true);

  // WAV on demand: app enqueues a purpose='wav' job, worker fills
  // artifact_cache. Two concurrent requests share one job.
  const audioUrl = `${base}/api/v1/projects/${pid}/versions/1/audio`;
  const [a1, a2] = await Promise.all([fetch(audioUrl), fetch(audioUrl)]);
  assert.equal(a1.status, 200);
  assert.equal(a2.status, 200);
  const wav1 = Buffer.from(await a1.arrayBuffer());
  await a2.arrayBuffer();
  assert.equal(wav1.toString("ascii", 0, 4), "RIFF");
  assert.equal(a1.headers.get("x-artifact-cache"), "miss");
  const wavJobs = withDb(config, (db) =>
    db.prepare("SELECT * FROM compile_jobs WHERE purpose = 'wav'").all(),
  );
  assert.equal(wavJobs.length, 1, "duplicate WAV requests share one job");
  assert.equal(wavJobs[0].status, "succeeded");
  assert.equal(wavJobs[0].requested_by, null, "anonymous WAV job has no requester");
  assert.ok(wavJobs[0].wav_cache_key);
  const a3 = await fetch(audioUrl);
  assert.equal(a3.status, 200);
  assert.equal(a3.headers.get("x-artifact-cache"), "hit");
  await a3.arrayBuffer();

  // Stale running reclaim by the worker poll loop.
  const staleJobId = "00000000-0000-4000-8000-0000000000bb";
  withDb(config, (db) => {
    const src = db.prepare("SELECT * FROM compile_jobs WHERE id = ?").get(draftJobId);
    db.prepare(
      `INSERT INTO compile_jobs (id, draft_project_id, requested_by, status,
         dependency_manifest_hash, options_hash, queued_at, started_at, purpose,
         format_id, source_blob_ref, source_encoding, dependency_manifest, options_json)
       VALUES (?, ?, ?, 'running', ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`,
    ).run(
      staleJobId, pid, src.requested_by, src.dependency_manifest_hash,
      src.options_hash, new Date(Date.now() - 60_000).toISOString(),
      new Date(Date.now() - 60_000).toISOString(), src.format_id,
      src.source_blob_ref, src.source_encoding, src.dependency_manifest,
      src.options_json,
    );
  });
  const staleJob = await waitJob(alice2, staleJobId);
  assert.equal(staleJob.status, "succeeded", "stale running job reclaimed and executed");

  // Two workers racing on the same queue: each job executes once.
  const worker2 = new Phase4App({ ...config, role: "worker", staleRunningSeconds: 60 });
  try {
    const ids = [];
    for (let i = 0; i < 2; i++) {
      r = await alice2.post("/api/v1/compile-jobs", { projectId: pid });
      assert.equal(r.status, 202);
      ids.push(r.json.job.id);
    }
    for (const id of ids) {
      const job = await waitJob(alice2, id);
      assert.equal(job.status, "succeeded", JSON.stringify(job.diagnostics));
      const traces = withDb(config, (db) =>
        db.prepare("SELECT COUNT(*) AS n FROM trace_documents WHERE compile_job_id = ?").get(id),
      );
      assert.equal(traces.n, 1, "job executed exactly once across workers");
    }
  } finally {
    await worker2.close();
  }

  // Metrics reflect the executed work.
  const admin2 = new Client(base);
  await admin2.post("/api/v1/auth/login", { username: "admin", password: "admin-password-1" });
  r = await admin2.get("/api/v1/admin/metrics");
  assert.equal(r.status, 200);
  assert.ok(r.json.compile.succeeded >= 4, JSON.stringify(r.json.compile));
  assert.equal(r.json.queue.pending, 0);
  assert.ok(r.json.storage.blobBytes > 0);
  assert.ok(r.json.storage.artifactCacheCount >= 1);
  assert.ok(r.json.api.requests > 0);
  assert.ok(r.json.compile.byBackend.length >= 1);
  assert.ok(r.json.compile.byBackend[0].avgDurationMs !== null);
  assert.ok(r.json.compile.byPurpose.some((p) => p.purpose === "wav"));

  // Structured logs: valid JSON, no secrets / source body.
  assert.ok(logLines.length > 0);
  for (const line of logLines) JSON.parse(line);
  const allLogs = logLines.join("\n");
  assert.ok(!allLogs.includes("alice-password-1"), "password must not be logged");
  assert.ok(!allLogs.includes("admin-password-1"), "password must not be logged");
  assert.ok(!allLogs.includes(SOURCE_MARKER), "source body must not be logged");
  assert.ok(!allLogs.includes(aliceInvite), "invite code must not be logged");
  const sessionCookie = alice2.cookies.get("mml_session");
  assert.ok(sessionCookie && !allLogs.includes(sessionCookie), "session token must not be logged");
  assert.ok(allLogs.includes('"event":"job_completed"'));
  assert.ok(allLogs.includes('"event":"http_request"'));

  // Worker as a separate process: executes queued jobs, SIGTERM
  // stops claiming and exits cleanly after the running job.
  await worker.close();
  worker = null;
  r = await alice2.post("/api/v1/compile-jobs", { projectId: pid });
  assert.equal(r.status, 202);
  const processJobId = r.json.job.id;
  const workerStdout = [];
  workerProcess = spawn(process.execPath, ["scripts/worker.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env,
      MML_DATA_DIR: dir,
      MML_DB_PATH: config.dbPath,
      MML_BLOB_DIR: config.blobDir,
      MML_WORKER_POLL_INTERVAL_MS: "100",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  workerProcess.stdout.on("data", (d) => workerStdout.push(d.toString()));
  workerProcess.stderr.on("data", (d) => workerStdout.push(d.toString()));
  const processJob = await waitJob(alice2, processJobId);
  assert.equal(processJob.status, "succeeded", "worker process executed the job");
  const exitPromise = new Promise((resolve) =>
    workerProcess.once("exit", (code, signal) => resolve({ code, signal })),
  );
  workerProcess.kill("SIGTERM");
  const exit = await Promise.race([
    exitPromise,
    sleep(10_000).then(() => ({ code: null, signal: "timeout" })),
  ]);
  assert.equal(exit.code, 0, `worker SIGTERM exit: ${JSON.stringify(exit)}`);
  workerProcess = null;
  const workerLogs = workerStdout.join("");
  assert.ok(workerLogs.includes('"event":"job_completed"'), workerLogs);
  assert.ok(!workerLogs.includes("alice-password-1"));
  console.log("role separation / wav job / health / metrics / logs ok");
} finally {
  if (workerProcess) workerProcess.kill("SIGKILL");
  if (worker) await worker.close();
  await closeServer(server);
}

/* ------------------------------------------------------------------ */
/* Rate limits and queue cap (app role: jobs stay queued, fast)       */
/* ------------------------------------------------------------------ */
async function setupApp(overrides) {
  const { config: cfg } = tempConfig({ role: "app", structuredLog: false, ...overrides });
  migrate(cfg);
  const invites = {};
  const db = openDatabase(cfg.dbPath);
  try {
    await createUser(db, { username: "admin", password: "admin-password-1", role: "admin" });
    invites.alice = issueInvite(db, null, 30).code;
    invites.bob = issueInvite(db, null, 30).code;
  } finally {
    db.close();
  }
  const started = await startServer(cfg);
  const clients = {};
  for (const name of ["alice", "bob"]) {
    const client = new Client(started.base);
    const r = await client.post("/api/v1/auth/register", {
      username: name,
      password: `${name}-password-1`,
      inviteCode: invites[name],
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    clients[name] = client;
  }
  clients.admin = new Client(started.base);
  await clients.admin.post("/api/v1/auth/login", {
    username: "admin",
    password: "admin-password-1",
  });
  const projects = {
    alice: await makeProject(clients.alice, "Alice Song"),
    bob: await makeProject(clients.bob, "Bob Song"),
  };
  return { config: cfg, ...started, clients, projects };
}

{
  // Per-user limit: boundary, independence, recovery after refill.
  const app = await setupApp({
    compileRateUserPerWindow: 2,
    compileRateBurstFactor: 1,
    compileRateWindowSeconds: 2,
    compileRateIpPerWindow: 100,
    compileQueueMax: 32,
  });
  try {
    const { alice, bob } = app.clients;
    assert.equal((await alice.post("/api/v1/compile-jobs", { projectId: app.projects.alice })).status, 202);
    assert.equal((await alice.post("/api/v1/compile-jobs", { projectId: app.projects.alice })).status, 202);
    const limited = await alice.post("/api/v1/compile-jobs", { projectId: app.projects.alice });
    assert.equal(limited.status, 429, JSON.stringify(limited.json));
    assert.equal(limited.json.error.code, "compile_rate_limited");
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
    // Publish is limited too, and bob's bucket is independent.
    assert.equal((await alice.post(`/api/v1/projects/${app.projects.alice}/publish`, {})).status, 429);
    assert.equal((await bob.post("/api/v1/compile-jobs", { projectId: app.projects.bob })).status, 202);
    // Refill is 2 tokens / 2s = 1 per second.
    await sleep(1200);
    assert.equal(
      (await alice.post("/api/v1/compile-jobs", { projectId: app.projects.alice })).status,
      202,
      "rate limit recovers after the window refills",
    );
  } finally {
    await closeServer(app.server);
  }
  console.log("per-user rate limit ok");
}

{
  // Per-IP limit with trusted proxy header, and XFF ignored without it.
  const trusted = await setupApp({
    compileRateUserPerWindow: 0,
    compileRateIpPerWindow: 2,
    compileRateBurstFactor: 1,
    compileRateWindowSeconds: 60,
    trustProxy: true,
  });
  try {
    const { alice } = trusted.clients;
    const from = (ip) => ({ headers: { "x-forwarded-for": ip } });
    assert.equal((await alice.post("/api/v1/compile-jobs", { projectId: trusted.projects.alice }, from("203.0.113.1"))).status, 202);
    assert.equal((await alice.post("/api/v1/compile-jobs", { projectId: trusted.projects.alice }, from("203.0.113.1"))).status, 202);
    assert.equal((await alice.post("/api/v1/compile-jobs", { projectId: trusted.projects.alice }, from("203.0.113.1"))).status, 429);
    assert.equal(
      (await alice.post("/api/v1/compile-jobs", { projectId: trusted.projects.alice }, from("203.0.113.2"))).status,
      202,
      "different forwarded IP has its own bucket when proxy is trusted",
    );
  } finally {
    await closeServer(trusted.server);
  }

  const untrusted = await setupApp({
    compileRateUserPerWindow: 0,
    compileRateIpPerWindow: 2,
    compileRateBurstFactor: 1,
    compileRateWindowSeconds: 60,
    trustProxy: false,
  });
  try {
    const { alice } = untrusted.clients;
    const from = (ip) => ({ headers: { "x-forwarded-for": ip } });
    assert.equal((await alice.post("/api/v1/compile-jobs", { projectId: untrusted.projects.alice }, from("203.0.113.1"))).status, 202);
    assert.equal((await alice.post("/api/v1/compile-jobs", { projectId: untrusted.projects.alice }, from("203.0.113.2"))).status, 202);
    assert.equal(
      (await alice.post("/api/v1/compile-jobs", { projectId: untrusted.projects.alice }, from("203.0.113.3"))).status,
      429,
      "X-Forwarded-For is ignored without MML_TRUST_PROXY",
    );
  } finally {
    await closeServer(untrusted.server);
  }
  console.log("per-IP rate limit / trust proxy ok");
}

{
  // Queue cap: 503 + Retry-After for compile jobs and publish.
  const app = await setupApp({
    compileRateUserPerWindow: 0,
    compileRateIpPerWindow: 0,
    compileQueueMax: 2,
    queueRetryAfterSeconds: 7,
  });
  try {
    const { alice } = app.clients;
    assert.equal((await alice.post("/api/v1/compile-jobs", { projectId: app.projects.alice })).status, 202);
    assert.equal((await alice.post("/api/v1/compile-jobs", { projectId: app.projects.alice })).status, 202);
    const full = await alice.post("/api/v1/compile-jobs", { projectId: app.projects.alice });
    assert.equal(full.status, 503, JSON.stringify(full.json));
    assert.equal(full.json.error.code, "compile_queue_full");
    assert.equal(full.headers.get("retry-after"), "7");
    const publish = await alice.post(`/api/v1/projects/${app.projects.alice}/publish`, { wait: false });
    assert.equal(publish.status, 503);
    assert.equal(publish.json.error.code, "compile_queue_full");
  } finally {
    await closeServer(app.server);
  }
  console.log("queue cap ok");
}

{
  // Compile timeout is recorded and the app keeps answering (S2/S5).
  const app = await setupApp({ role: "all", compileTimeoutMs: 1 });
  try {
    const { alice, admin } = app.clients;
    const r = await alice.post("/api/v1/compile-jobs", { projectId: app.projects.alice });
    assert.equal(r.status, 202);
    const job = await waitJob(alice, r.json.job.id);
    assert.equal(job.status, "failed");
    assert.equal(job.errorCode, "timeout", JSON.stringify(job.diagnostics));
    const health = await alice.get("/healthz");
    assert.equal(health.status, 200, "app stays responsive after a compile timeout");
    const metrics = await admin.get("/api/v1/admin/metrics");
    assert.equal(metrics.status, 200);
    assert.ok(metrics.json.compile.timeout >= 1, JSON.stringify(metrics.json.compile));
    assert.ok(metrics.json.compile.failed >= 1);
  } finally {
    await closeServer(app.server);
  }
  console.log("compile timeout metrics ok");
}

console.log("phase5-ops tests passed");

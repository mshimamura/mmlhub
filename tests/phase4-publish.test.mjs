// Phase 4 T4 tests: draft compile jobs, publish (A8/A10), artifacts,
// trace, WAV on-demand cache (A5 composite key), view/download/reuse
// separation, authorization matrix rows for version content.
// Requires mucomDotNET tools in .tools/ (scripts/setup-mucomdotnet.sh).
// Run: node tests/phase4-publish.test.mjs
import assert from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { BlobStore } from "../apps/api/src/blob.ts";
import { openDatabase } from "../apps/api/src/db.ts";
import {
  artifactCacheKey,
  buildZip,
  createUser,
  dependencyManifestHash,
  issueInvite,
} from "../apps/api/src/phase4.ts";
import { Client, migrate, startServer, tempConfig, withDb } from "./phase4-helpers.mjs";

const corpus = (name) => readFileSync(new URL(`./corpus/${name}`, import.meta.url));
const minimal = corpus("01-minimal.muc").toString("utf8");
const errorSource = corpus("02-error.muc").toString("utf8");
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/* Cache-key unit checks: every composite element matters (A5). */
{
  const base = {
    sourceHash: "a".repeat(64),
    dependencyManifestHash: "b".repeat(64),
    backendId: "mucomdotnet",
    backendVersion: "0.1.0+mucomDotNET.aaaaaaa",
    optionsHash: "c".repeat(64),
    outputKind: "wav",
    outputFormat: "wav:55467hz:16bit:stereo",
  };
  const key = artifactCacheKey(base);
  assert.equal(artifactCacheKey({ ...base }), key, "same inputs, same key");
  for (const change of [
    { sourceHash: "d".repeat(64) },
    { dependencyManifestHash: "d".repeat(64) },
    { backendId: "other" },
    { backendVersion: "0.1.0+mucomDotNET.bbbbbbb" },
    { optionsHash: "d".repeat(64) },
    { outputKind: "vgm" },
    { outputFormat: "wav:44100hz:16bit:stereo" },
  ]) {
    assert.notEqual(
      artifactCacheKey({ ...base, ...change }),
      key,
      `cache key must change with ${Object.keys(change)[0]}`,
    );
  }
  assert.notEqual(
    dependencyManifestHash([{ path: "a.dat", contentHash: "1", sizeBytes: 1, detectedType: null }]),
    dependencyManifestHash([{ path: "a.dat", contentHash: "2", sizeBytes: 1, detectedType: null }]),
    "dependency hash changes with attachment content",
  );
  assert.equal(
    dependencyManifestHash([
      { path: "b.dat", contentHash: "2", sizeBytes: 1, detectedType: null },
      { path: "a.dat", contentHash: "1", sizeBytes: 1, detectedType: null },
    ]),
    dependencyManifestHash([
      { path: "a.dat", contentHash: "1", sizeBytes: 1, detectedType: null },
      { path: "b.dat", contentHash: "2", sizeBytes: 1, detectedType: null },
    ]),
    "dependency hash is order-free",
  );
  const zip = buildZip([
    { path: "main.muc", data: Buffer.from("hello") },
    { path: "sub/voice.dat", data: Buffer.from([1, 2, 3]) },
  ]);
  assert.equal(zip.toString("ascii", 0, 2), "PK");
  assert.ok(zip.includes(Buffer.from("sub/voice.dat")));
  console.log("cache key / zip unit ok");
}

const { config } = tempConfig();
migrate(config);
let aliceInvite, bobInvite;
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
let { server, base } = await startServer(config);

async function rawGet(client, path, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    headers: { ...(client.cookies.size ? { cookie: client.cookieHeader() } : {}), ...headers },
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, headers: res.headers };
}

async function waitJob(client, jobId) {
  for (let i = 0; i < 120; i++) {
    const r = await client.get(`/api/v1/compile-jobs/${jobId}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    if (["succeeded", "failed", "cancelled"].includes(r.json.job.status)) {
      return r.json.job;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`job ${jobId} did not finish`);
}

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
  const bob = new Client(base);
  r = await bob.post("/api/v1/auth/register", {
    username: "bob",
    password: "bob-password-1",
    inviteCode: bobInvite,
  });
  assert.equal(r.status, 201);
  const anon = new Client(base);

  /* Backends / formats are public capability declarations. */
  r = await anon.get("/api/v1/backends");
  assert.equal(r.status, 200);
  assert.equal(r.json.backends[0].id, "mucomdotnet");
  assert.equal(r.json.backends[0].capabilities.trace.precision, "source-accurate");
  r = await anon.get("/api/v1/formats");
  assert.equal(r.json.formats[0].formatId, "mucom88-muc");

  async function makeProject(client, title, source, extra = {}) {
    const created = await client.post("/api/v1/projects", {
      title,
      workKind: "original",
      ...extra,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const pid = created.json.project.id;
    if (source !== null) {
      const put = await client.put(`/api/v1/projects/${pid}/draft`, { source });
      assert.equal(put.status, 200, JSON.stringify(put.json));
    }
    return pid;
  }

  /* Draft compile job: queued -> succeeded, diagnostics + artifacts
   * stored, only requester/admin can read the job. */
  const pid = await makeProject(alice, "Minimal Song", minimal, {
    licenseId: "cc-by-4.0",
  });
  assert.equal((await anon.post("/api/v1/compile-jobs", { projectId: pid })).status, 401);
  assert.equal(
    (await bob.post("/api/v1/compile-jobs", { projectId: pid })).status,
    404,
    "non-owner cannot compile someone else's draft",
  );
  r = await alice.post("/api/v1/compile-jobs", {
    projectId: pid,
    options: { bogus: 1 },
  });
  assert.equal(r.status, 400, "unknown compile option rejected");
  r = await alice.post("/api/v1/compile-jobs", { projectId: pid });
  assert.equal(r.status, 202, JSON.stringify(r.json));
  const draftJob = await waitJob(alice, r.json.job.id);
  assert.equal(draftJob.status, "succeeded", JSON.stringify(draftJob.diagnostics));
  assert.equal(draftJob.purpose, "draft");
  assert.equal(draftJob.sourceHash, sha256(minimal), "sourceHash binds the exact source");
  assert.ok(draftJob.backendVersion.includes("mucomDotNET"));
  assert.deepEqual(
    draftJob.artifacts.map((a) => a.kind).sort(),
    ["mub", "trace", "vgm"],
  );
  assert.equal((await bob.get(`/api/v1/compile-jobs/${draftJob.id}`)).status, 404);
  assert.equal((await admin.get(`/api/v1/compile-jobs/${draftJob.id}`)).status, 200);
  console.log("draft compile job ok");

  /* Publish flow: visibility intent alone exposes nothing; publish
   * success creates immutable v1 and only then public access opens. */
  r = await alice.patch(`/api/v1/projects/${pid}`, { visibility: "public" });
  assert.equal(r.status, 200);
  assert.equal((await anon.get(`/api/v1/projects/${pid}`)).status, 404);
  r = await alice.post(`/api/v1/projects/${pid}/publish`, {
    changelog: "first release",
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.version.versionNumber, 1);
  assert.equal(r.json.version.licenseId, "cc-by-4.0");
  assert.equal(r.json.version.sourceHash, sha256(minimal));
  assert.equal(r.json.version.changelog, "first release");
  assert.ok(r.json.project.publishedAt);
  assert.equal(r.json.project.latestVersionNumber, 1);

  assert.equal((await anon.get(`/api/v1/projects/${pid}`)).status, 200);
  r = await anon.get("/api/v1/projects?q=Minimal");
  assert.equal(r.json.total, 1, "published public work is listed");
  r = await anon.get(`/api/v1/projects/${pid}/versions`);
  assert.equal(r.json.versions.length, 1);
  r = await anon.get(`/api/v1/projects/${pid}/versions/1`);
  assert.equal(r.status, 200);
  assert.equal(r.json.version.licenseId, "cc-by-4.0");
  assert.deepEqual(r.json.version.files, []);
  assert.equal((await anon.get(`/api/v1/projects/${pid}/versions/99`)).status, 404);

  /* Source viewing vs download vs reuse are separate (A7). */
  r = await anon.get(`/api/v1/projects/${pid}/versions/1/source`);
  assert.equal(r.status, 200);
  assert.ok(r.json.source.includes("Minimal Trace Test"));
  assert.equal(r.json.licenseId, "cc-by-4.0", "reuse terms come from the license");
  let raw = await rawGet(anon, `/api/v1/projects/${pid}/versions/1/source/download`);
  assert.equal(raw.status, 200, "download enabled by default");
  assert.equal(raw.buf.toString("utf8"), minimal);

  r = await anon.get(`/api/v1/projects/${pid}/versions/1/trace`);
  assert.equal(r.status, 200);
  assert.equal(r.json.sourceHash, sha256(minimal), "trace hash guard");
  assert.ok(["source-accurate", "approximate"].includes(r.json.precision));
  assert.ok(r.json.events.length > 0);

  r = await anon.get(`/api/v1/projects/${pid}/versions/1/artifacts`);
  assert.deepEqual(
    r.json.artifacts.map((a) => a.kind).sort(),
    ["mub", "trace", "vgm", "wav"],
  );
  const wavEntry = r.json.artifacts.find((a) => a.kind === "wav");
  assert.equal(wavEntry.onDemand, true);
  raw = await rawGet(anon, `/api/v1/projects/${pid}/versions/1/artifacts/mub`);
  assert.equal(raw.status, 200);
  assert.ok(raw.buf.length > 0);
  raw = await rawGet(anon, `/api/v1/projects/${pid}/versions/1/artifacts/vgm`);
  assert.equal(raw.buf.toString("ascii", 0, 4), "Vgm ");
  assert.ok(raw.buf.readUInt32LE(0x18) > 0, "stored VGM is not the broken kind");
  assert.equal(
    (await anon.get(`/api/v1/projects/${pid}/versions/1/artifacts/midi`)).status,
    404,
  );
  console.log("publish + version content ok");

  /* WAV on-demand + cache reuse + Range. */
  raw = await rawGet(anon, `/api/v1/projects/${pid}/versions/1/audio`);
  assert.equal(raw.status, 200);
  assert.equal(raw.buf.toString("ascii", 0, 4), "RIFF");
  assert.equal(raw.headers.get("x-artifact-cache"), "miss");
  const wavSize = raw.buf.length;
  raw = await rawGet(anon, `/api/v1/projects/${pid}/versions/1/audio`);
  assert.equal(raw.headers.get("x-artifact-cache"), "hit", "same conditions reuse cache");
  assert.equal(raw.buf.length, wavSize);
  raw = await rawGet(anon, `/api/v1/projects/${pid}/versions/1/audio`, {
    range: "bytes=0-99",
  });
  assert.equal(raw.status, 206);
  assert.equal(raw.buf.length, 100);
  assert.equal(raw.headers.get("content-range"), `bytes 0-99/${wavSize}`);
  withDb(config, (db) => {
    const rows = db.prepare("SELECT * FROM artifact_cache").all();
    assert.equal(rows.length, 1, "one cache entry for identical conditions");
    assert.equal(rows[0].output_format, "wav:55467hz:16bit:stereo");
    assert.ok(rows[0].backend_version.includes("mucomDotNET"));
  });
  console.log("wav cache ok");

  /* Download OFF: viewing/playback/trace stay, downloads stop. */
  await alice.patch(`/api/v1/projects/${pid}`, { sourceDownloadEnabled: false });
  assert.equal((await anon.get(`/api/v1/projects/${pid}/versions/1/source`)).status, 200);
  assert.equal((await anon.get(`/api/v1/projects/${pid}/versions/1/trace`)).status, 200);
  assert.equal((await anon.get(`/api/v1/projects/${pid}/versions/1/audio`)).status, 200);
  r = await anon.get(`/api/v1/projects/${pid}/versions/1/source/download`);
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, "download_disabled");
  assert.equal(
    (await anon.get(`/api/v1/projects/${pid}/versions/1/artifacts/mub`)).status,
    403,
  );
  assert.equal(
    (await anon.get(`/api/v1/projects/${pid}/versions/1/artifacts/wav`)).status,
    403,
  );
  raw = await rawGet(alice, `/api/v1/projects/${pid}/versions/1/source/download`);
  assert.equal(raw.status, 200, "owner can always download own source");
  await alice.patch(`/api/v1/projects/${pid}`, { sourceDownloadEnabled: true });
  console.log("download separation ok");

  /* Immutability: draft edits do not change v1; re-publish makes v2
   * with its own license, v1 keeps the old one (A6/A10). */
  const changed = minimal.replace("Minimal Trace Test", "Minimal Song v2");
  await alice.put(`/api/v1/projects/${pid}/draft`, { source: changed });
  r = await anon.get(`/api/v1/projects/${pid}/versions/1/source`);
  assert.ok(r.json.source.includes("Minimal Trace Test"), "v1 source is immutable");
  r = await alice.post(`/api/v1/projects/${pid}/publish`, {
    licenseId: "all-rights-reserved",
    options: { vgmLoopCount: 1 },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.version.versionNumber, 2);
  r = await anon.get(`/api/v1/projects/${pid}/versions/1`);
  assert.equal(r.json.version.licenseId, "cc-by-4.0", "v1 license unchanged");
  r = await anon.get(`/api/v1/projects/${pid}/versions/2/source`);
  assert.ok(r.json.source.includes("Minimal Song v2"));
  // Different source + options => different WAV cache entry (miss).
  raw = await rawGet(anon, `/api/v1/projects/${pid}/versions/2/audio`);
  assert.equal(raw.headers.get("x-artifact-cache"), "miss");
  raw = await rawGet(anon, `/api/v1/projects/${pid}/versions/2/audio`);
  assert.equal(raw.headers.get("x-artifact-cache"), "hit");
  withDb(config, (db) => {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM artifact_cache").get().n, 2);
  });
  console.log("version immutability ok");

  /* Compile failure cannot publish (A8): no version, no visibility. */
  const badPid = await makeProject(alice, "Broken Song", errorSource);
  await alice.patch(`/api/v1/projects/${badPid}`, { visibility: "public" });
  r = await alice.post(`/api/v1/projects/${badPid}/publish`, {});
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.ok(r.json.job.diagnostics.some((d) => d.severity === "error"));
  assert.ok(
    r.json.job.diagnostics.some((d) => d.sourceLocation?.line >= 1),
    "diagnostics carry source locations",
  );
  assert.equal((await anon.get(`/api/v1/projects/${badPid}`)).status, 404);
  r = await alice.get(`/api/v1/projects/${badPid}/versions`);
  assert.deepEqual(r.json.versions, [], "failed publish creates no version");
  r = await alice.get(`/api/v1/projects/${badPid}`);
  assert.equal(r.json.project.publishedAt, null);
  // Draft compile of the same broken source also fails with diagnostics.
  r = await alice.post("/api/v1/compile-jobs", { projectId: badPid });
  const badJob = await waitJob(alice, r.json.job.id);
  assert.equal(badJob.status, "failed");
  assert.deepEqual(badJob.artifacts, [], "no artifacts stored for failed compile");
  console.log("compile failure publish block ok");

  /* Missing attachment blocks publish; attaching it unblocks, and
   * the version carries the file (source download becomes a zip). */
  const voiceSource = corpus("10-voice-file.muc").toString("utf8");
  const voicePid = await makeProject(alice, "Voice Song", voiceSource);
  r = await alice.post(`/api/v1/projects/${voicePid}/publish`, { visibility: "public" });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.equal(r.json.error.code, "missing-dependency");
  assert.equal((await anon.get(`/api/v1/projects/${voicePid}`)).status, 404);
  r = await alice.post(`/api/v1/projects/${voicePid}/draft/files`, {
    path: "10-voice.dat",
    contentBase64: corpus("10-voice.dat").toString("base64"),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  r = await alice.post(`/api/v1/projects/${voicePid}/publish`, { visibility: "public" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.project.visibility, "public", "publish applies visibility");
  r = await anon.get(`/api/v1/projects/${voicePid}/versions/1`);
  assert.deepEqual(r.json.version.files.map((f) => f.path), ["10-voice.dat"]);
  raw = await rawGet(anon, `/api/v1/projects/${voicePid}/versions/1/source/download`);
  assert.equal(raw.status, 200);
  assert.equal(raw.buf.toString("ascii", 0, 2), "PK", "attachments => zip download");
  assert.ok(raw.buf.includes(Buffer.from("10-voice.dat")));
  assert.ok(raw.buf.includes(Buffer.from("main.muc")));
  console.log("missing attachment ok");

  /* Single-ADPCM-entry song: VGM generation is broken upstream.
   * Publish succeeds with MUB/trace/WAV; no broken VGM is stored. */
  const adpcmSource =
    "#title Single ADPCM\n#driver mucomDotNET\n" +
    "#@pcm 1 , kick , 11-kick.wav , 100\n" +
    "A C192 T120 o4 l4 cdef\nK C192 T120 v100 l4 @1c @1c\n";
  const adpcmPid = await makeProject(alice, "Single ADPCM", adpcmSource);
  await alice.post(`/api/v1/projects/${adpcmPid}/draft/files`, {
    path: "11-kick.wav",
    contentBase64: corpus("11-kick.wav").toString("base64"),
  });
  r = await alice.post(`/api/v1/projects/${adpcmPid}/publish`, { visibility: "public" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.ok(
    r.json.job.diagnostics.some((d) => d.code === "artifact-unavailable"),
    "VGM unavailability is a warning diagnostic",
  );
  assert.deepEqual(
    r.json.job.artifacts.map((a) => a.kind).sort(),
    ["mub", "trace"],
    "broken VGM is not stored",
  );
  assert.equal(
    (await anon.get(`/api/v1/projects/${adpcmPid}/versions/1/artifacts/vgm`)).status,
    404,
  );
  raw = await rawGet(anon, `/api/v1/projects/${adpcmPid}/versions/1/audio`);
  assert.equal(raw.status, 200, "WAV playback still works");
  assert.equal(raw.buf.toString("ascii", 0, 4), "RIFF");
  console.log("broken vgm handling ok");

  /* Unlisted publish: token gates every content route. */
  const unlistedPid = await makeProject(alice, "Secret Song", minimal);
  r = await alice.post(`/api/v1/projects/${unlistedPid}/publish`, {
    visibility: "unlisted",
    wait: false,
  });
  assert.equal(r.status, 202, JSON.stringify(r.json));
  const token = r.json.unlistedToken;
  assert.ok(token, "token issued at publish");
  const unlistedJob = await waitJob(alice, r.json.job.id);
  assert.equal(unlistedJob.status, "succeeded");
  assert.equal(unlistedJob.versionNumber, 1);
  for (const path of [
    `/api/v1/projects/${unlistedPid}`,
    `/api/v1/projects/${unlistedPid}/versions/1`,
    `/api/v1/projects/${unlistedPid}/versions/1/source`,
    `/api/v1/projects/${unlistedPid}/versions/1/trace`,
    `/api/v1/projects/${unlistedPid}/versions/1/audio`,
    `/api/v1/projects/${unlistedPid}/versions/1/artifacts`,
    `/api/v1/projects/${unlistedPid}/versions/1/artifacts/mub`,
    `/api/v1/projects/${unlistedPid}/versions/1/source/download`,
  ]) {
    assert.equal((await anon.get(path)).status, 404, `no token: ${path}`);
    assert.equal((await bob.get(path)).status, 404, `other user, no token: ${path}`);
    const withToken = await anon.get(path, { headers: { "x-unlisted-token": token } });
    assert.equal(withToken.status, 200, `token holder: ${path}`);
  }
  assert.equal(
    (await anon.get(`/api/v1/projects/${unlistedPid}`, {
      headers: { "x-unlisted-token": "wrong-token" },
    })).status,
    404,
  );
  r = await anon.get("/api/v1/projects?q=Secret");
  assert.equal(r.json.total, 0, "unlisted work is not listed/searched");
  console.log("unlisted publish ok");

  /* Private publish: version exists, owner-only content. */
  const privatePid = await makeProject(alice, "Private Song", minimal);
  r = await alice.post(`/api/v1/projects/${privatePid}/publish`, {});
  assert.equal(r.status, 201);
  assert.equal(r.json.project.visibility, "private");
  assert.equal((await anon.get(`/api/v1/projects/${privatePid}/versions/1/source`)).status, 404);
  assert.equal((await bob.get(`/api/v1/projects/${privatePid}/versions/1/audio`)).status, 404);
  assert.equal((await alice.get(`/api/v1/projects/${privatePid}/versions/1/source`)).status, 200);
  assert.equal((await admin.get(`/api/v1/projects/${privatePid}/versions/1/source`)).status, 200);
  assert.equal(
    (await bob.post(`/api/v1/projects/${privatePid}/publish`, {})).status,
    404,
    "non-owner publish is 404",
  );
  assert.equal(
    (await admin.post(`/api/v1/projects/${privatePid}/publish`, {})).status,
    404,
    "admins do not proxy-publish",
  );
  console.log("private publish ok");

  /* Empty draft cannot compile or publish. */
  const emptyPid = await makeProject(alice, "Empty", null);
  r = await alice.post(`/api/v1/projects/${emptyPid}/publish`, {});
  assert.equal(r.status, 422);
  assert.equal(r.json.error.code, "draft_empty");
  r = await alice.post("/api/v1/compile-jobs", { projectId: emptyPid });
  assert.equal(r.status, 422);


  /* Shift_JIS source: original bytes preserved in the version,
   * decoded for viewing/compiling; sourceHash binds decoded text. */
  const sjisPid = await makeProject(alice, "SJIS Song", null);
  r = await alice.put(`/api/v1/projects/${sjisPid}/draft`, {
    sourceBase64: corpus("03-sjis.muc").toString("base64"),
    sourceEncoding: "shift_jis",
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await alice.post(`/api/v1/projects/${sjisPid}/publish`, { visibility: "public" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.version.sourceEncoding, "shift_jis");
  r = await anon.get(`/api/v1/projects/${sjisPid}/versions/1/source`);
  assert.ok(r.json.source.includes("テスト曲"), "sjis source decoded for viewing");
  assert.equal(
    Buffer.from(r.json.sourceBase64, "base64").equals(corpus("03-sjis.muc")),
    true,
    "original sjis bytes preserved",
  );
  raw = await rawGet(anon, `/api/v1/projects/${sjisPid}/versions/1/source/download`);
  assert.ok(raw.buf.equals(corpus("03-sjis.muc")), "download returns original bytes");
  console.log("sjis publish ok");

  /* Crash recovery: a publish job left 'running' by a dead process
   * is re-queued on startup and completes exactly once. */
  const crashPid = await makeProject(alice, "Crash Song", minimal);
  r = await alice.post("/api/v1/compile-jobs", { projectId: crashPid });
  const crashDraftJob = await waitJob(alice, r.json.job.id);
  assert.equal(crashDraftJob.status, "succeeded");
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
  withDb(config, (db) => {
    const src = db.prepare("SELECT * FROM compile_jobs WHERE id = ?").get(crashDraftJob.id);
    db.prepare(
      `INSERT INTO compile_jobs (id, draft_project_id, requested_by, status,
         dependency_manifest_hash, options_hash, queued_at, started_at, purpose,
         format_id, source_blob_ref, source_encoding, dependency_manifest,
         options_json, publish_visibility, license_id)
       VALUES (?, ?, ?, 'running', ?, ?, ?, ?, 'publish', ?, ?, ?, ?, ?, 'public', ?)`,
    ).run(
      "00000000-0000-4000-8000-0000000000aa",
      crashPid,
      src.requested_by,
      src.dependency_manifest_hash,
      src.options_hash,
      new Date().toISOString(),
      new Date().toISOString(),
      src.format_id,
      src.source_blob_ref,
      src.source_encoding,
      src.dependency_manifest,
      src.options_json,
      src.license_id,
    );
  });
  ({ server, base } = await startServer(config));
  const aliceAgain = new Client(base);
  r = await aliceAgain.post("/api/v1/auth/login", {
    username: "alice",
    password: "alice-password-1",
  });
  assert.equal(r.status, 200);
  const recovered = await waitJob(aliceAgain, "00000000-0000-4000-8000-0000000000aa");
  assert.equal(recovered.status, "succeeded", JSON.stringify(recovered.diagnostics));
  assert.equal(recovered.versionNumber, 1);
  const anonAgain = new Client(base);
  assert.equal((await anonAgain.get(`/api/v1/projects/${crashPid}`)).status, 200);
  r = await anonAgain.get(`/api/v1/projects/${crashPid}/versions`);
  assert.equal(r.json.versions.length, 1, "recovery creates exactly one version");
  console.log("crash recovery ok");

  /* Blob integrity over everything stored (artifacts/trace/cache). */
  withDb(config, (db) => {
    const report = new BlobStore(db, config.blobDir).checkIntegrity();
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.deepEqual(report.unreferencedBlobs, [], "no orphan blobs from compiles");
  });
  console.log("blob integrity ok");
} finally {
  server.close();
}

console.log("phase4-publish tests passed");

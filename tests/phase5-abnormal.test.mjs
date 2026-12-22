// Phase 5 S2 abnormal-input measurement: hostile / degenerate MML and
// attachments must terminate within the configured compile limits
// (timeout / size caps) with an error diagnostic, and the app must
// keep responding and compile normally afterwards.
//
// Limits under test are the app defaults from loadConfig (via
// tempConfig), and the direct adapter is configured exactly as
// Phase4App configures it (compileTimeoutMs / sourceMaxBytes /
// attachmentsTotalMaxBytes / artifactMaxBytes), so the numbers printed
// here are measurements of the production configuration, not of a
// test-only tightening. The one exception is the self-recursive macro
// case, run with a shorter adapter timeout and labelled as such.
//
// Every case prints one measurement line:
//   [abnormal] <name>: <ms>ms status=<...> diag=<codes> <note>
// and a summary table is printed at the end. Assertions are about
// bounded termination + diagnostics + recovery; where the compiler
// legitimately accepts an extreme value (e.g. T99999, garbage voice
// data) the observed status is recorded instead of asserted away.
//
// Requires mucomDotNET tools in .tools/ (scripts/setup-mucomdotnet.sh).
// Run: node tests/phase5-abnormal.test.mjs
import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MucomDotNetAdapter } from "../backends/mucomdotnet/src/index.ts";
import { openDatabase } from "../apps/api/src/db.ts";
import { createUser } from "../apps/api/src/phase4.ts";
import { Client, migrate, startServer, tempConfig } from "./phase4-helpers.mjs";

const { config } = tempConfig();
const TIMEOUT_MS = config.compileTimeoutMs;
console.log(
  `[abnormal] limits under test: compileTimeoutMs=${TIMEOUT_MS} ` +
    `sourceMaxBytes=${config.sourceMaxBytes} ` +
    `attachmentsTotalMaxBytes=${config.attachmentsTotalMaxBytes} ` +
    `artifactMaxBytes=${config.artifactMaxBytes} ` +
    `compileConcurrency=${config.compileConcurrency}`,
);

const minimal = readFileSync(new URL("./corpus/01-minimal.muc", import.meta.url), "utf8");
// The @1 FM voice from corpus 01, reused so abnormal sources differ
// from a known-good song only in the aspect under test.
const VOICE = [
  "  @1",
  "  4,6",
  "  31,14, 3,10, 4,34,0,1,0",
  "  31,10, 2, 9, 3, 0,0,1,0",
  "  31,12, 2, 9, 4,18,0,1,3",
  "  31,16, 3,10, 6,26,0,2,0",
].join("\n");
const head = (title) => `#title ${title}\n#driver mucomDotNET\n${VOICE}\n`;

/** Dense original song standing in for a real full-length BGM
 *  (52 bars, FM A-F + SSG G-I, 16th notes throughout, song loop,
 *  T175; deterministic pattern, no external material). */
function denseSong() {
  const scale = ["c", "d", "e", "f", "g", "a", "b", ">c<"];
  const partLine = (part, seed, octave, vol) => {
    let notes = "";
    let x = seed;
    for (let bar = 0; bar < 52; bar++) {
      for (let s = 0; s < 16; s++) {
        x = (x * 1103515245 + 12345) % 2147483648;
        notes += scale[x % 8];
      }
      notes += " ";
    }
    return `${part} C192 T175 @1 v${vol} o${octave} l16 L ${notes}`;
  };
  return (
    head("Dense Original (phase5 abnormal-test fixture)") +
    ["A", "B", "C", "D", "E", "F"]
      .map((p, i) => partLine(p, 1234 + i * 777, 3 + (i % 3), 12))
      .join("\n") +
    "\n" +
    ["G", "H", "I"].map((p, i) => partLine(p, 987 + i * 555, 4, 10)).join("\n") +
    "\n"
  );
}

const measurements = [];
function record(name, ms, status, diagCodes, note = "") {
  measurements.push({ name, ms, status, diagCodes, note });
  console.log(
    `[abnormal] ${name}: ${ms}ms status=${status} diag=${diagCodes.join(",") || "-"}${note ? ` (${note})` : ""}`,
  );
}

/* ------------------------------------------------------------------ */
/* Part 1: adapter direct                                              */
/* ------------------------------------------------------------------ */

const artifactDir = mkdtempSync(join(tmpdir(), "mml-abnormal-artifacts-"));
const adapter = new MucomDotNetAdapter({
  artifactDir,
  timeoutMs: TIMEOUT_MS,
  maxSourceBytes: config.sourceMaxBytes,
  maxTotalFileBytes: config.attachmentsTotalMaxBytes,
  maxOutputBytes: config.artifactMaxBytes,
});

async function compileCase(name, source, extra = {}, adapterOverride = null) {
  const started = Date.now();
  const result = await (adapterOverride ?? adapter).compile({
    formatId: "mucom88-muc",
    source,
    files: [],
    options: {},
    outputKinds: ["mub", "vgm", "trace"],
    ...extra,
  });
  const ms = Date.now() - started;
  record(
    name,
    ms,
    result.status,
    result.diagnostics.map((d) => `${d.severity}/${d.code}`),
    result.artifacts.map((a) => `${a.kind}:${a.sizeBytes}B`).join(" "),
  );
  return { result, ms };
}

function expectBoundedError(name, { result, ms }, boundMs) {
  assert.equal(result.status, "error", `${name}: expected error, got ${result.status}`);
  assert.ok(
    result.diagnostics.some((d) => d.severity === "error"),
    `${name}: error status must carry an error diagnostic`,
  );
  assert.deepEqual(result.artifacts, [], `${name}: no artifacts on error`);
  assert.ok(ms <= boundMs, `${name}: took ${ms}ms, bound is ${boundMs}ms`);
}

try {
  /* Normal songs first: the success baseline S2 must not regress. */
  {
    const { result, ms } = await compileCase("adapter normal corpus-01", minimal);
    assert.ok(["success", "warning"].includes(result.status), JSON.stringify(result.diagnostics));
    assert.ok(ms < TIMEOUT_MS, `corpus-01 compile ${ms}ms must fit the timeout budget`);
  }
  {
    const dense = denseSong();
    const { result, ms } = await compileCase(
      `adapter normal dense-52bar (${Buffer.byteLength(dense)}B source)`,
      dense,
    );
    assert.ok(["success", "warning"].includes(result.status), JSON.stringify(result.diagnostics));
    assert.ok(result.trace.events.length > 5000, "dense song trace is fully expanded");
    assert.ok(ms < TIMEOUT_MS, `dense compile ${ms}ms must fit the timeout budget`);
  }

  /* Size caps reject before any tool process starts. */
  expectBoundedError(
    "huge source",
    await compileCase(
      `adapter huge-source (${config.sourceMaxBytes + 1}B)`,
      "a".repeat(config.sourceMaxBytes + 1),
    ),
    5_000,
  );
  expectBoundedError(
    "huge attachment",
    await compileCase(
      `adapter huge-attachment (${config.attachmentsTotalMaxBytes + 1}B)`,
      `#voice big.dat\n${head("huge attachment")}A C192 T120 @1 v12 o4 l4 cdef\n`,
      {
        files: [{ path: "big.dat", contentRef: "big" }],
        fileContents: { big: new Uint8Array(config.attachmentsTotalMaxBytes + 1) },
      },
    ),
    5_000,
  );

  /* Broken attachments: a garbage #@pcm WAV is a compile error.
   * Garbage #voice data is currently tolerated by the compiler
   * (recorded, not asserted as an error) but must terminate fast. */
  expectBoundedError(
    "broken pcm wav",
    await compileCase(
      "adapter broken-pcm-wav",
      "#title broken pcm\n#driver mucomDotNET\n" +
        "#@pcm 1 , kick , bad.wav , 100\n" +
        "A C192 T120 o4 l4 cdef\nK C192 T120 v100 l4 @1c @1c\n",
      {
        files: [{ path: "bad.wav", contentRef: "bad" }],
        fileContents: { bad: Buffer.from("not a wav at all, garbage garbage garbage") },
      },
    ),
    TIMEOUT_MS,
  );
  {
    const { ms } = await compileCase(
      "adapter broken-voice-dat (observed status recorded)",
      `#voice bad.dat\n${head("broken voice")}A C192 T120 @1 v12 o4 l4 cdef\n`,
      {
        files: [{ path: "bad.dat", contentRef: "bad" }],
        fileContents: { bad: Buffer.alloc(64, 0xff) },
      },
    );
    assert.ok(ms <= TIMEOUT_MS, `broken voice took ${ms}ms`);
  }

  /* Deep loop nesting is rejected by the compiler (>16). */
  expectBoundedError(
    "deep nest",
    await compileCase(
      "adapter deep-nest-2000",
      `${head("deep nest")}A C192 T120 @1 v12 o4 l16 ${"[".repeat(2000)}c${"]2".repeat(2000)}\n`,
    ),
    TIMEOUT_MS,
  );

  /* Loop explosion: 255x255 sixteenth notes in one part. Whatever
   * stops it (today: the wall-clock timeout killing the sidecar;
   * a future expansion cap would also satisfy this), it must end
   * as an error diagnostic within a bounded time.
   * Measured 2026-12-22: ~25.5s at TIMEOUT_MS=15000, i.e. the
   * timeout diagnostic is correct but the call returns ~10s after
   * the kill (the runner waits for the child's stdio to close).
   * The bound below is the measured value + headroom for load,
   * not the nominal timeout; tightening the overshoot is a
   * runner-side fix, after which this bound can shrink. */
  expectBoundedError(
    "loop explosion",
    await compileCase(
      "adapter loop-explosion [[c]255]255",
      `${head("loop explosion")}A C192 T120 @1 v12 o4 l16 [[c]255]255\n`,
    ),
    TIMEOUT_MS + 20_000,
  );

  /* Self-recursive macro expansion never terminates on its own;
   * measured with a shorter 5s adapter timeout to keep this suite
   * fast (the mechanism is the same one measured above at the
   * production timeout). */
  {
    const impatient = new MucomDotNetAdapter({
      artifactDir,
      timeoutMs: 5_000,
      maxSourceBytes: config.sourceMaxBytes,
      maxTotalFileBytes: config.attachmentsTotalMaxBytes,
      maxOutputBytes: config.artifactMaxBytes,
    });
    expectBoundedError(
      "macro self-recursion",
      await compileCase(
        "adapter macro-self-recursion (timeoutMs=5000)",
        `${head("macro recursion")}# *0{*0}\nA C192 T120 @1 v12 o4 l4 *0\n`,
        {},
        impatient,
      ),
      5_000 + 10_000,
    );
  }

  /* Tempo extremes. T0 is a compile error. T99999 and T1 are
   * accepted by the compiler; compile (mub/vgm/trace) must still
   * terminate quickly. Note: a T1 song's on-demand WAV would be
   * hundreds of MB; that path is bounded by the render timeout
   * plus the app-layer artifactMaxBytes check after rendering,
   * and is deliberately not rendered here. */
  expectBoundedError(
    "tempo T0",
    await compileCase(
      "adapter tempo-T0",
      `${head("tempo zero")}A C192 T0 @1 v12 o4 l4 cdef\n`,
    ),
    TIMEOUT_MS,
  );
  for (const [name, source] of [
    ["adapter tempo-T99999 (observed status recorded)", `${head("tempo huge")}A C192 T99999 @1 v12 o4 l4 cdef\n`],
    ["adapter tempo-T1-long-notes (observed status recorded)", `${head("tempo slow")}A C192 T1 @1 v12 o4 l1 cccc\n`],
  ]) {
    const { ms } = await compileCase(name, source);
    assert.ok(ms <= TIMEOUT_MS, `${name} took ${ms}ms`);
  }

  /* The adapter is still usable after every abnormal case above. */
  {
    const { result } = await compileCase("adapter normal corpus-01 (recovery)", minimal);
    assert.ok(["success", "warning"].includes(result.status), "adapter recovers after abnormal inputs");
  }
} finally {
  rmSync(artifactDir, { recursive: true, force: true });
}

/* ------------------------------------------------------------------ */
/* Part 2: through the HTTP API (app must keep responding)             */
/* ------------------------------------------------------------------ */

migrate(config);
{
  const db = openDatabase(config.dbPath);
  try {
    await createUser(db, {
      username: "abnormal-admin",
      password: "abnormal-admin-password",
      role: "admin",
    });
  } finally {
    db.close();
  }
}
const { server, base } = await startServer(config);
const admin = new Client(base);
const anon = new Client(base);
const user = new Client(base);

async function assertResponsive(afterWhat) {
  const started = Date.now();
  const r = await anon.get("/api/v1/backends");
  const ms = Date.now() - started;
  assert.equal(r.status, 200, `app must respond after ${afterWhat}: got ${r.status}`);
  record(`api responsive after ${afterWhat}`, ms, "ok", []);
  assert.ok(ms < 5_000, `responsiveness check after ${afterWhat} took ${ms}ms`);
}

async function makeProject(title, source) {
  const created = await user.post("/api/v1/projects", { title, workKind: "original" });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const pid = created.json.project.id;
  if (source !== null) {
    const put = await user.put(`/api/v1/projects/${pid}/draft`, { source });
    assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 300));
  }
  return pid;
}

async function compileViaApi(name, pid, boundMs) {
  const started = Date.now();
  const queued = await user.post("/api/v1/compile-jobs", { projectId: pid });
  assert.equal(queued.status, 202, `${name}: queue compile: ${queued.text.slice(0, 300)}`);
  const jobId = queued.json.job.id;
  let job;
  for (let i = 0; i < Math.ceil(boundMs / 250) + 40; i++) {
    const r = await user.get(`/api/v1/compile-jobs/${jobId}`);
    assert.equal(r.status, 200, `${name}: poll job`);
    job = r.json.job;
    if (["succeeded", "failed", "cancelled"].includes(job.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const ms = Date.now() - started;
  record(
    name,
    ms,
    job.status,
    (job.diagnostics ?? []).map((d) => `${d.severity}/${d.code}`),
  );
  assert.ok(
    ["succeeded", "failed", "cancelled"].includes(job.status),
    `${name}: job did not finish (status=${job.status})`,
  );
  assert.ok(ms <= boundMs, `${name}: took ${ms}ms, bound is ${boundMs}ms`);
  return job;
}

try {
  let r = await admin.post("/api/v1/auth/login", {
    username: "abnormal-admin",
    password: "abnormal-admin-password",
  });
  assert.equal(r.status, 200, "admin login");
  r = await admin.post("/api/v1/admin/invites", { reason: "abnormal test invite" });
  assert.equal(r.status, 201, "issue invite");
  r = await user.post("/api/v1/auth/register", {
    username: "abnormal-user",
    password: "abnormal-user-password",
    inviteCode: r.json.code,
  });
  assert.equal(r.status, 201, "register");
  await assertResponsive("setup");

  /* Huge source is refused at draft save (413), never compiled. */
  {
    const pid = await makeProject("Huge Source", null);
    const started = Date.now();
    const put = await user.put(`/api/v1/projects/${pid}/draft`, {
      source: "a".repeat(config.sourceMaxBytes + 1),
    });
    record(
      `api huge-source draft (${config.sourceMaxBytes + 1}B)`,
      Date.now() - started,
      `http-${put.status}`,
      [put.json?.error?.code ?? "-"],
    );
    assert.equal(put.status, 413, `huge source: ${put.text.slice(0, 300)}`);
    assert.equal(put.json.error.code, "source_too_large");
    await assertResponsive("huge source");
  }

  /* Huge attachment is refused at upload (413). Regression guard:
   * measured 2026-12-22 this returned 500 internal_error
   * ("Maximum call stack size exceeded") because the base64
   * validation regex in decodeBase64 overflows the stack on
   * multi-MB strings (also affecting legitimate >~3MiB uploads);
   * the correct behaviour is the 413 below. */
  {
    const pid = await makeProject("Huge Attachment", minimal);
    const started = Date.now();
    const up = await user.post(`/api/v1/projects/${pid}/draft/files`, {
      path: "big.dat",
      contentBase64: Buffer.alloc(config.attachmentsTotalMaxBytes + 1).toString("base64"),
    });
    record(
      `api huge-attachment upload (${config.attachmentsTotalMaxBytes + 1}B)`,
      Date.now() - started,
      `http-${up.status}`,
      [up.json?.error?.code ?? "-"],
    );
    assert.equal(up.status, 413, `huge attachment: ${up.text.slice(0, 300)}`);
    assert.equal(up.json.error.code, "attachments_too_large");
    await assertResponsive("huge attachment");
  }

  /* Broken PCM attachment: job fails with diagnostics. */
  {
    const pid = await makeProject(
      "Broken PCM",
      "#title broken pcm\n#driver mucomDotNET\n" +
        "#@pcm 1 , kick , bad.wav , 100\n" +
        "A C192 T120 o4 l4 cdef\nK C192 T120 v100 l4 @1c @1c\n",
    );
    const up = await user.post(`/api/v1/projects/${pid}/draft/files`, {
      path: "bad.wav",
      contentBase64: Buffer.from("not a wav at all, garbage garbage garbage").toString("base64"),
    });
    assert.equal(up.status, 201, JSON.stringify(up.json));
    const job = await compileViaApi("api broken-pcm-wav compile", pid, TIMEOUT_MS + 10_000);
    assert.equal(job.status, "failed");
    assert.ok(job.diagnostics.some((d) => d.severity === "error"));
    await assertResponsive("broken pcm compile");
  }

  /* Deep nesting: job fails fast with diagnostics. */
  {
    const pid = await makeProject(
      "Deep Nest",
      `${head("deep nest")}A C192 T120 @1 v12 o4 l16 ${"[".repeat(2000)}c${"]2".repeat(2000)}\n`,
    );
    const job = await compileViaApi("api deep-nest-2000 compile", pid, TIMEOUT_MS + 10_000);
    assert.equal(job.status, "failed");
    assert.ok(job.diagnostics.some((d) => d.severity === "error"));
    await assertResponsive("deep nest compile");
  }

  /* Loop explosion through the job queue: bounded by the compile
   * timeout, then the app answers and compiles normally. */
  {
    const pid = await makeProject(
      "Loop Explosion",
      `${head("loop explosion")}A C192 T120 @1 v12 o4 l16 [[c]255]255\n`,
    );
    const job = await compileViaApi(
      "api loop-explosion [[c]255]255 compile",
      pid,
      // Same measured timeout overshoot as the adapter case above
      // (~25.5s at a 15s timeout), plus queue/poll headroom.
      TIMEOUT_MS + 25_000,
    );
    assert.equal(job.status, "failed", JSON.stringify(job.diagnostics));
    assert.ok(
      job.diagnostics.some((d) => d.severity === "error"),
      "timeout/error diagnostic is reported to the user",
    );
    await assertResponsive("loop explosion compile");
  }

  /* Recovery: a normal song compiles and publishes afterwards. */
  {
    const pid = await makeProject("Recovery Song", minimal);
    const job = await compileViaApi("api normal corpus-01 compile (recovery)", pid, TIMEOUT_MS + 10_000);
    assert.equal(job.status, "succeeded", JSON.stringify(job.diagnostics));
    const started = Date.now();
    const pub = await user.post(`/api/v1/projects/${pid}/publish`, { visibility: "public" });
    record("api normal publish (recovery)", Date.now() - started, `http-${pub.status}`, []);
    assert.equal(pub.status, 201, JSON.stringify(pub.json).slice(0, 300));
    assert.equal((await anon.get(`/api/v1/projects/${pid}`)).status, 200);
    await assertResponsive("recovery publish");
  }
} finally {
  server.close();
  server.closeAllConnections?.();
}

console.log("[abnormal] summary:");
for (const m of measurements) {
  console.log(`[abnormal]   ${String(m.ms).padStart(6)}ms  ${m.status.padEnd(12)} ${m.name}`);
}
console.log("phase5-abnormal tests passed");

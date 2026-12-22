// Phase 3 Editor/Player server tests (headless).
// Requires tools built by scripts/setup-mucomdotnet.sh into .tools/.
// Run: node tests/web-editor.test.mjs
// Browser rendering/playback itself is NOT verified here (no browser in
// this environment); this covers the HTTP surface the UI depends on.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert";

process.env.MML_ARTIFACT_DIR = mkdtempSync(join(tmpdir(), "mml-web-test-"));
const { createAppServer } = await import("../apps/api/src/server.ts");
const { buildTraceIndex, activeEventsAt, traceMatchesSource } =
  await import("../packages/trace/src/sync.ts");
import { createHash } from "node:crypto";

const server = createAppServer();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
try {
  // Static UI shell + assets.
  const home = await (await fetch(`${base}/`)).text();
  assert.ok(home.includes("MML Editor / Player"));
  assert.ok(home.includes('id="editor"'));
  const appJs = await (await fetch(`${base}/app.js`)).text();
  assert.ok(appJs.includes("/vendor/trace-sync.js"));
  assert.ok(appJs.includes("macro-definition"), "macro disclosure wiring");
  const syncJs = await (await fetch(`${base}/vendor/trace-sync.js`)).text();
  assert.ok(syncJs.includes("export function activeEventsAt"), "sync.ts served type-stripped");
  assert.ok(!syncJs.includes("interface TraceIndex"), "types stripped");
  console.log("static ok");

  // Path traversal is rejected.
  assert.equal((await fetch(`${base}/../docs/09_ROADMAP.md`)).status, 404);
  assert.equal((await fetch(`${base}/api/artifacts/..%2f..%2fdocs%2f09_ROADMAP.md`)).status, 404);
  console.log("traversal ok");

  // Samples list + load.
  const { samples } = await (await fetch(`${base}/api/samples`)).json();
  assert.ok(samples.includes("06-loop-song.muc"));
  const sample = await (await fetch(`${base}/api/samples/06-loop-song.muc`)).json();
  assert.ok(sample.source.includes("#title Loop Song"));
  assert.equal((await fetch(`${base}/api/samples/nope.muc`)).status, 404);
  console.log("samples ok");

  // Compile the loop sample exactly as the UI does (LF source).
  const source = sample.source.replace(/\r\n/g, "\n");
  const res = await fetch(`${base}/api/compile`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source }),
  });
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.ok(result.status === "success" || result.status === "warning", JSON.stringify(result.diagnostics));
  const kinds = result.artifacts.map((a) => a.kind).sort();
  assert.deepEqual(kinds, ["mub", "trace", "vgm", "wav"]);
  assert.equal(result.trace.precision, "source-accurate");
  assert.equal(result.trace.locationSemantics, "macro-definition");
  assert.ok(result.trace.partLoops?.length >= 1, "per-part loops declared");
  assert.equal(result.trace.loop, undefined, "no fabricated global loop for 06");

  // Hash guard the UI applies before rendering a trace.
  const hash = createHash("sha256").update(source).digest("hex");
  assert.equal(result.sourceHash, hash);
  assert.ok(traceMatchesSource(result.trace, hash));
  assert.ok(!traceMatchesSource(result.trace, createHash("sha256").update(source + " ").digest("hex")));
  console.log("compile ok");

  // WAV artifact is downloadable and a real RIFF file.
  const wav = result.artifacts.find((a) => a.kind === "wav");
  const wavRes = await fetch(`${base}${wav.url}`);
  assert.equal(wavRes.status, 200);
  const wavBytes = Buffer.from(await wavRes.arrayBuffer());
  assert.equal(wavBytes.subarray(0, 4).toString(), "RIFF");
  assert.equal(wavBytes.length, wav.sizeBytes);
  console.log("wav artifact ok");

  // Trace sync at a playback position inside the song loop's 2nd pass:
  // part A/D keep highlighting, non-looping part B stays silent.
  const index = buildTraceIndex(result.trace);
  const loopingParts = new Set(result.trace.partLoops.map((p) => p.partId));
  const allParts = new Set(result.trace.events.map((e) => e.partId));
  assert.ok([...allParts].some((p) => !loopingParts.has(p)), "06 has a non-looping part");
  const loopA = result.trace.partLoops[0];
  const secondPass = loopA.endSample + Math.floor((loopA.endSample - loopA.startSample) / 2);
  const { events, iterationByPart } = activeEventsAt(index, secondPass);
  assert.ok(events.length > 0, "active events in 2nd pass");
  assert.ok(events.every((e) => loopingParts.has(e.partId)), "non-looping part silent in 2nd pass");
  assert.ok((iterationByPart[loopA.partId] ?? 0) >= 1, "loop iteration >= 1");
  assert.ok(events.every((e) => e.sourceLocation), "locations present");
  console.log("trace sync ok");

  // Compile error surfaces structured diagnostics, no artifacts.
  const errSample = await (await fetch(`${base}/api/samples/02-error.muc`)).json();
  const errResult = await (await fetch(`${base}/api/compile`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source: errSample.source.replace(/\r\n/g, "\n") }),
  })).json();
  assert.equal(errResult.status, "error");
  assert.deepEqual(errResult.artifacts, []);
  const err = errResult.diagnostics.find((d) => d.severity === "error");
  assert.equal(err.sourceLocation.line, 3);
  assert.equal(err.sourceLocation.column, 16);
  console.log("diagnostics ok");

  // Attached append files (#voice) through the API, as the UI sends
  // them (base64). Without the attachment this source cannot compile.
  const { readFileSync } = await import("node:fs");
  const voiceSample = await (await fetch(`${base}/api/samples/10-voice-file.muc`)).json();
  const voiceBytes = readFileSync(new URL("./corpus/10-voice.dat", import.meta.url));
  const attachResult = await (await fetch(`${base}/api/compile`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      source: voiceSample.source.replace(/\r\n/g, "\n"),
      files: [{ path: "10-voice.dat", contentBase64: voiceBytes.toString("base64") }],
    }),
  })).json();
  assert.ok(attachResult.status === "success" || attachResult.status === "warning",
    JSON.stringify(attachResult.diagnostics));
  assert.equal(attachResult.trace.precision, "source-accurate");
  const noAttach = await (await fetch(`${base}/api/compile`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source: voiceSample.source }),
  })).json();
  assert.equal(noAttach.status, "error");
  assert.ok(noAttach.diagnostics.some((d) => d.code === "missing-dependency"));
  console.log("attachment compile ok");

  // Bad requests.
  assert.equal((await fetch(`${base}/api/compile`, { method: "POST", body: "{}" })).status, 400);
  assert.equal((await fetch(`${base}/api/compile`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source: "A c", files: [{ path: 1 }] }),
  })).status, 400);
  console.log("bad request ok");
} finally {
  server.close();
}
console.log("web-editor tests passed");

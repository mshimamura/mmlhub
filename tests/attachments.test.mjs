// #voice / #pcm / #@pcm attachment measurement tests (2026-12-22).
// Requires tools built by scripts/setup-mucomdotnet.sh into .tools/.
// Run: node tests/attachments.test.mjs
// Fixtures are synthesized by tests/corpus/gen-attachments.mjs.
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert";
import { MucomDotNetAdapter, decodeShiftJis } from "../backends/mucomdotnet/src/index.ts";
import { explicitAppendFiles } from "../backends/mucomdotnet/src/normalize.ts";

const artifactDir = mkdtempSync(join(tmpdir(), "mml-artifacts-"));
const adapter = new MucomDotNetAdapter({ artifactDir });

function corpus(name) {
  return readFileSync(new URL(`./corpus/${name}`, import.meta.url));
}
function input(source, extra = {}) {
  return {
    formatId: "mucom88-muc",
    source,
    files: [],
    options: {},
    outputKinds: ["mub", "vgm", "wav", "trace"],
    ...extra,
  };
}
function attach(path, content) {
  return { files: [{ path, contentRef: path }], fileContents: { [path]: content } };
}
function wavStats(r) {
  const w = r.artifacts.find((a) => a.kind === "wav");
  assert.ok(w, "wav artifact");
  const b = readFileSync(join(artifactDir, w.storageRef));
  let s = 0, n = 0, mx = 0;
  for (let i = 44; i + 1 < b.length; i += 2) {
    const v = b.readInt16LE(i);
    s += v * v; n++; mx = Math.max(mx, Math.abs(v));
  }
  return { rms: Math.sqrt(s / n), max: mx, hash: createHash("sha256").update(b).digest("hex") };
}

// Capability: adpcm event kind is now measured and declared.
{
  const caps = adapter.capabilities();
  assert.ok(caps.trace.eventKinds.includes("adpcm"));
  assert.equal(caps.externalFiles, true);
  console.log("capabilities ok");
}

// explicitAppendFiles covers #@pcm* WAV fields and normalizes
// backslash / ./ references (upstream sample style).
{
  const src = "#voice sub\\v.dat\r\n#@pcm 1 , kick , .\\pcm\\kick.wav , 100\r\n#pcm packed.bin\r\n";
  assert.deepEqual(explicitAppendFiles(src).sort(), ["packed.bin", "pcm/kick.wav", "sub/v.dat"]);
  console.log("explicitAppendFiles ok");
}

// 10-voice-file: #voice bank, @1 (record 1) + @"CCC" (record 2).
{
  const source = decodeShiftJis(corpus("10-voice-file.muc"));
  const r = await adapter.compile(input(source, attach("10-voice.dat", corpus("10-voice.dat"))));
  assert.ok(r.status === "success" || r.status === "warning", JSON.stringify(r.diagnostics));
  assert.deepEqual(r.artifacts.map((a) => a.kind).sort(), ["mub", "trace", "vgm", "wav"]);
  assert.ok(wavStats(r).rms > 1000, "voice file song is audible");
  assert.equal(r.trace.precision, "source-accurate", JSON.stringify(r.trace.precisionNotes));
  console.log("10-voice-file ok");
}

// Voice data actually drives the timbre: AR=0 record is silent, and a
// different MUL produces a different waveform (not just a different MUB).
{
  const voice = corpus("10-voice.dat");
  const song = (inst) => `#voice 10-voice.dat\r\n#driver mucomDotNET\r\nA C192 T120 ${inst} v12 o4 l4 cdef\r\n`;
  const loud = await adapter.compile(input(song("@1"), { ...attach("10-voice.dat", voice), outputKinds: ["wav"] }));
  const mute = await adapter.compile(input(song("@3"), { ...attach("10-voice.dat", voice), outputKinds: ["wav"] }));
  const mul3 = await adapter.compile(input(song("@2"), { ...attach("10-voice.dat", voice), outputKinds: ["wav"] }));
  assert.ok(wavStats(loud).rms > 1000);
  assert.equal(wavStats(mute).rms, 0, "AR=0 voice record renders silence");
  assert.notEqual(wavStats(loud).hash, wavStats(mul3).hash, "MUL difference changes waveform");
  console.log("voice timbre differential ok");
}

// Voice resolution: subdirectory, quoted name, backslash reference,
// default voice.dat; missing explicit file is a diagnostic, and a
// missing default with @n used is a compile error (not silence).
{
  const voice = corpus("10-voice.dat");
  const cases = [
    ["#voice sub/v.dat\r\nA C192 T120 @1 v12 o4 l4 cdef\r\n", attach("sub/v.dat", voice), true],
    ['#voice "v.dat"\r\nA C192 T120 @1 v12 o4 l4 cdef\r\n', attach("v.dat", voice), true],
    ["#voice sub\\v.dat\r\nA C192 T120 @1 v12 o4 l4 cdef\r\n", attach("sub/v.dat", voice), true],
    ["A C192 T120 @1 v12 o4 l4 cdef\r\n", attach("voice.dat", voice), true],
    ["#voice nosuch.dat\r\nA C192 T120 @1 v12 o4 l4 cdef\r\n", {}, false],
    ["A C192 T120 @1 v12 o4 l4 cdef\r\n", {}, false],
  ];
  for (const [src, extra, ok] of cases) {
    const r = await adapter.compile(input(src, { ...extra, outputKinds: ["wav"] }));
    assert.equal(r.status !== "error", ok, `${src.split("\r\n")[0]} -> ${JSON.stringify(r.diagnostics)}`);
    if (ok) assert.ok(wavStats(r).rms > 1000, src);
  }
  console.log("voice resolution ok");
}

// 11-adpcm: #@pcm WAV samples on the K part, finite loop + song loop.
{
  const source = decodeShiftJis(corpus("11-adpcm.muc"));
  const files = [
    { path: "11-kick.wav", contentRef: "k" },
    { path: "11-snare.wav", contentRef: "s" },
  ];
  const r = await adapter.compile(input(source, {
    files,
    fileContents: { k: corpus("11-kick.wav"), s: corpus("11-snare.wav") },
  }));
  assert.ok(r.status === "success" || r.status === "warning", JSON.stringify(r.diagnostics));
  assert.ok(wavStats(r).rms > 500, "ADPCM song is audible");
  assert.equal(r.trace.precision, "source-accurate", JSON.stringify(r.trace.precisionNotes));

  const adpcm = r.trace.events.filter((e) => e.eventKind === "adpcm");
  // [ @1c @2c ]2 @1c expands to 5 triggers with PCM numbers 1,2,1,2,1.
  assert.deepEqual(adpcm.map((e) => e.metadata.pcmNumber), [1, 2, 1, 2, 1]);
  assert.ok(adpcm.every((e) => e.partId === "YM2608:100"));
  assert.ok(adpcm.every((e) => e.pitch === undefined), "dummy pitch 80 is not reported");
  assert.ok(adpcm.every((e) => e.sourceLocation?.line === 7 && e.endSample > e.startSample));
  assert.deepEqual(adpcm.map((e) => e.metadata.loopIterations), [[0], [0], [1], [1], []]);
  const kLoop = (r.trace.partLoops ?? []).find((p) => p.partId === "YM2608:100");
  assert.ok(kLoop && kLoop.startSample === 0 && kLoop.endSample > 0, "K part song loop");
  console.log("11-adpcm ok");
}

// ADPCM audibility is from the samples: same song with silent WAVs is
// (near-)silent on the K part. FM part removed to isolate.
{
  const silentWav = Buffer.from(corpus("11-kick.wav"));
  silentWav.fill(0, 44);
  const src = "#driver mucomDotNET\r\n#@pcm 1 , kick , k.wav , 100\r\n#@pcm 2 , snare , s.wav , 100\r\n" +
    "K C192 T120 v100 l4 @1c @2c @1c @2c\r\n";
  const mk = (k, s) => adapter.compile(input(src, {
    files: [{ path: "k.wav", contentRef: "k" }, { path: "s.wav", contentRef: "s" }],
    fileContents: { k, s },
    outputKinds: ["wav"],
  }));
  const loud = await mk(corpus("11-kick.wav"), corpus("11-snare.wav"));
  const quiet = await mk(silentWav, silentWav);
  assert.ok(wavStats(loud).rms > 500, `loud rms ${wavStats(loud).rms}`);
  assert.ok(wavStats(quiet).rms < 50, `quiet rms ${wavStats(quiet).rms}`);
  console.log("adpcm sample differential ok");
}

// #pcm packed data (single entry): WAV + trace work; the VGM artifact
// request fails honestly (upstream VGM tool emits no waits when the
// ADPCM entry count is 1 — measured defect, not published broken).
{
  const src = "#driver mucomDotNET\r\n#pcm 11-packed.bin\r\n" +
    "A C192 T120 o4 l4 cdef\r\nK C192 T120 v100 l4 @1c @1c\r\n";
  const extra = attach("11-packed.bin", corpus("11-packed.bin"));
  const r = await adapter.compile(input(src, { ...extra, outputKinds: ["mub", "wav", "trace"] }));
  assert.ok(r.status === "success" || r.status === "warning", JSON.stringify(r.diagnostics));
  assert.ok(wavStats(r).rms > 500, "packed ADPCM is audible");
  assert.equal(r.trace.precision, "source-accurate", JSON.stringify(r.trace.precisionNotes));
  assert.ok(r.diagnostics.some((d) => d.code === "trace-reference-unavailable"));
  assert.equal(r.trace.events.filter((e) => e.eventKind === "adpcm").length, 2);

  const withVgm = await adapter.compile(input(src, { ...extra, outputKinds: ["mub", "vgm"] }));
  assert.equal(withVgm.status, "error", "broken single-entry VGM is not published");
  console.log("packed pcm ok");
}

// Missing #@pcm WAV is a missing-dependency error (previously silent
// success), and a traversal reference is refused as an error.
{
  const missing = await adapter.compile(input(
    "#driver mucomDotNET\r\n#@pcm 1 , kick , nosuch.wav , 100\r\nK C192 T120 v100 l4 @1c\r\n",
    { outputKinds: ["mub"] },
  ));
  assert.equal(missing.status, "error");
  assert.ok(missing.diagnostics.some((d) => d.code === "missing-dependency"));

  const traversal = await adapter.compile(input(
    "#driver mucomDotNET\r\n#@pcm 1 , kick , ../kick.wav , 100\r\nK C192 T120 v100 l4 @1c\r\n",
    { outputKinds: ["mub"] },
  ));
  assert.equal(traversal.status, "error");
  // Caught at validation (unattached explicit file); the sidecar also
  // refuses traversal at read time if it ever gets that far.
  assert.ok(traversal.diagnostics.some(
    (d) => d.code === "invalid-file-path" || d.code === "missing-dependency"));
  console.log("missing/traversal diagnostics ok");
}

console.log("attachments.test.mjs: all ok");

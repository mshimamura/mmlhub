// MUCOM88 backend adapter tests (Phase 1).
// Requires tools built by scripts/setup-mucomdotnet.sh into .tools/.
// Run: node tests/backend-mucom.test.mjs
import { readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert";
import { MucomDotNetAdapter, decodeShiftJis } from "../backends/mucomdotnet/src/index.ts";
import { buildTraceIndex, activeEventsAt } from "../packages/trace/src/sync.ts";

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
    outputKinds: ["mub"],
    ...extra,
  };
}
const kinds = (r) => r.artifacts.map((a) => a.kind).sort();

// Capability declaration: only verified items. Trace precision is
// source-accurate as verified in Phase 2 (Driver tick timing); individual
// compiles may downgrade per docs/04 §7.
{
  const caps = adapter.capabilities();
  assert.equal(caps.compile, true);
  assert.equal(caps.renderAudio, true);
  assert.equal(caps.trace.precision, "source-accurate");
  assert.ok(caps.trace.eventKinds.includes("adpcm")); // measured 2026-12-22, tests/attachments.test.mjs
  assert.deepEqual(adapter.supportedFormats().map((f) => f.formatId), ["mucom88-muc"]);
  console.log("capabilities ok");
}

// 01 minimal: mub+vgm+wav+trace, headers and trace sanity.
{
  const source = decodeShiftJis(corpus("01-minimal.muc"));
  const r = await adapter.compile(input(source, { outputKinds: ["mub", "vgm", "wav", "trace"] }));
  assert.ok(r.status === "success" || r.status === "warning", JSON.stringify(r.diagnostics));
  assert.deepEqual(kinds(r), ["mub", "trace", "vgm", "wav"]);
  const vgm = r.artifacts.find((a) => a.kind === "vgm");
  const wav = r.artifacts.find((a) => a.kind === "wav");
  assert.equal(vgm.sampleRate, 44100);
  assert.ok(vgm.durationSamples > 0);
  assert.equal(wav.sampleRate, 55467);
  assert.ok(wav.durationSamples > 0);
  for (const a of r.artifacts) {
    assert.ok(existsSync(join(artifactDir, a.storageRef)), a.storageRef);
    assert.ok(a.sizeBytes > 0);
  }
  assert.equal(r.trace.precision, "source-accurate");
  assert.equal(r.trace.locationSemantics, "macro-definition");
  assert.equal(r.trace.durationSamples, vgm.durationSamples);
  assert.equal(r.trace.sourceHash, r.sourceHash);
  const notes = r.trace.events.filter((e) => e.eventKind === "note");
  assert.ok(notes.length >= 8);
  assert.ok(notes.every((e) => e.sourceLocation && e.endSample > e.startSample));
  console.log("01-minimal ok");
}

// LF-only source must be normalized (not silently empty MUB).
{
  const source = decodeShiftJis(corpus("01-minimal.muc")).replace(/\r\n/g, "\n");
  const r = await adapter.compile(input(source));
  assert.ok(r.status === "success" || r.status === "warning", JSON.stringify(r.diagnostics));
  assert.deepEqual(kinds(r), ["mub"]);
  console.log("LF normalization ok");
}

// 02 error: structured diagnostic with row/col, no artifacts.
{
  const source = decodeShiftJis(corpus("02-error.muc"));
  const r = await adapter.compile(input(source));
  assert.equal(r.status, "error");
  assert.deepEqual(r.artifacts, []);
  const err = r.diagnostics.find((d) => d.severity === "error");
  assert.ok(err, JSON.stringify(r.diagnostics));
  assert.equal(err.sourceLocation.line, 3);
  assert.equal(err.sourceLocation.column, 16);
  console.log("02-error ok");
}

// 03 Shift_JIS title roundtrip.
{
  const source = decodeShiftJis(corpus("03-sjis.muc"));
  assert.ok(source.includes("テスト曲"));
  const r = await adapter.compile(input(source, { sourceEncoding: "shift-jis" }));
  assert.ok(r.status === "success" || r.status === "warning", JSON.stringify(r.diagnostics));
  console.log("03-sjis ok");
}

// Unencodable character is a diagnostic, not silently dropped.
{
  const r = await adapter.compile(input("#title test 🎵\r\nA C192 o4 l4 c\r\n"));
  assert.equal(r.status, "error");
  assert.ok(r.diagnostics.some((d) => d.code === "unencodable-character"));
  console.log("unencodable ok");
}

// 04-07 corpus compiles; trace loop/macro behavior.
for (const name of ["04-trace-probe.muc", "05-loop-finite.muc", "06-loop-song.muc", "07-loop-macro.muc", "08-tempo-change.muc", "09-loop-tempo.muc"]) {
  const source = decodeShiftJis(corpus(name));
  const r = await adapter.compile(input(source, { outputKinds: ["mub", "trace"] }));
  assert.ok(r.status === "success" || r.status === "warning", `${name}: ${JSON.stringify(r.diagnostics)}`);
  assert.ok(r.trace.events.length > 0, name);
  assert.equal(r.trace.precision, "source-accurate", `${name}: ${JSON.stringify(r.trace.precisionNotes)}`);
  console.log(`${name} ok (${r.trace.events.length} events, status=${r.status})`);
}

// 05 finite loop expansion reaches trace (A part: 8 notes).
{
  const source = decodeShiftJis(corpus("05-loop-finite.muc"));
  const r = await adapter.compile(input(source, { outputKinds: ["trace"] }));
  const aNotes = r.trace.events.filter((e) => e.eventKind === "note" && e.partId === "YM2608:0");
  assert.deepEqual(aNotes.map((e) => e.pitch), [48, 50, 52, 50, 52, 50, 52, 53]);
  console.log("05 trace expansion ok");
}

// rep=0 / ]256 ambiguity diagnosed at input stage.
for (const rep of ["0", "256"]) {
  const r = await adapter.compile(input(`A C192 o4 l4 [cd]${rep} e\r\n`));
  assert.equal(r.status, "error");
  assert.ok(r.diagnostics.some((d) => d.code === "ambiguous-loop-repeat"), rep);
}
console.log("rep ambiguity ok");

// Validation: traversal, unknown option, wrong format, missing #voice file.
{
  const base = "#title t\r\nA C192 o4 l4 c\r\n";
  let r = await adapter.compile(input(base, { files: [{ path: "../evil.dat", contentRef: "x" }], fileContents: { x: new Uint8Array([1]) } }));
  assert.equal(r.status, "error");
  assert.ok(r.diagnostics.some((d) => d.code === "invalid-file-path"));

  r = await adapter.compile(input(base, { options: { bogus: true } }));
  assert.equal(r.status, "error");
  assert.ok(r.diagnostics.some((d) => d.code === "unknown-option"));

  r = await adapter.compile(input(base, { formatId: "mml2vgm-gwi" }));
  assert.equal(r.status, "error");
  assert.ok(r.diagnostics.some((d) => d.code === "unsupported-format"));

  r = await adapter.compile(input("#voice myvoice.dat\r\n" + base));
  assert.equal(r.status, "error");
  assert.ok(r.diagnostics.some((d) => d.code === "missing-dependency"));
  console.log("validation ok");
}

// Attached file present: #voice with dummy voice.dat attached compiles
// (or fails only for content reasons, not missing-dependency).
{
  const source = "#voice myvoice.dat\r\n#title t\r\nA C192 o4 l4 c\r\n";
  const r = await adapter.compile(input(source, {
    files: [{ path: "myvoice.dat", contentRef: "v1" }],
    fileContents: { v1: new Uint8Array(256) },
  }));
  assert.ok(!r.diagnostics.some((d) => d.code === "missing-dependency"), JSON.stringify(r.diagnostics));
  console.log(`attached file ok (status=${r.status})`);
}

// Timeout is distinguished.
{
  const impatient = new MucomDotNetAdapter({ artifactDir, timeoutMs: 1 });
  const r = await impatient.compile(input(decodeShiftJis(corpus("01-minimal.muc"))));
  assert.equal(r.status, "error");
  assert.ok(r.diagnostics.some((d) => d.code === "timeout"), JSON.stringify(r.diagnostics));
  console.log("timeout ok");
}

// Backend unavailable when tools are missing.
{
  const broken = new MucomDotNetAdapter({ artifactDir, toolsDir: join(artifactDir, "no-tools") });
  const r = await broken.compile(input("A C192 o4 l4 c\r\n"));
  assert.equal(r.status, "error");
  assert.ok(r.diagnostics.some((d) => d.code === "backend-unavailable"));
  console.log("backend-unavailable ok");
}


// --- Phase 2: Driver tick timing / source-accurate trace ---

// Parse VGM wait commands + YM2608 key-on writes (reg 0x28) as an
// independent timing reference.
function vgmKeyOns(buf) {
  let pos = 0x100;
  let sample = 0;
  const keyOns = [];
  while (pos < buf.length) {
    const c = buf[pos++];
    if (c === 0x66) break;
    else if (c === 0x61) { sample += buf.readUInt16LE(pos); pos += 2; }
    else if (c === 0x62) sample += 735;
    else if (c === 0x63) sample += 882;
    else if (c >= 0x70 && c <= 0x7f) sample += (c & 0x0f) + 1;
    else if (c === 0x56 || c === 0x57 || c === 0xa6 || c === 0xa7) {
      const addr = buf[pos]; const data = buf[pos + 1]; pos += 2;
      if (addr === 0x28 && (data & 0xf0) !== 0) keyOns.push({ sample, data });
    } else if (c === 0x58 || c === 0x59 || c === 0xa8 || c === 0xa9 || c === 0x54 || c === 0xa4) {
      pos += 2;
    } else {
      throw new Error(`unknown VGM command 0x${c.toString(16)} at ${pos - 1}`);
    }
  }
  return { keyOns, totalSamples: sample };
}

// 08 tempo change: trace note starts match VGM key-on samples exactly,
// and segment durations reflect T120 -> T60 -> T240 (not a constant
// samples-per-clock ratio).
{
  const source = decodeShiftJis(corpus("08-tempo-change.muc"));
  const r = await adapter.compile(input(source, {
    options: { vgmLoopCount: 1 },
    outputKinds: ["vgm", "trace"],
  }));
  assert.equal(r.trace.precision, "source-accurate", JSON.stringify(r.diagnostics));
  const vgmArt = r.artifacts.find((a) => a.kind === "vgm");
  const vgmBuf = readFileSync(join(artifactDir, vgmArt.storageRef));
  const { keyOns, totalSamples } = vgmKeyOns(vgmBuf);
  assert.equal(totalSamples, vgmBuf.readUInt32LE(0x18));
  assert.equal(r.trace.durationSamples, totalSamples);
  const aNotes = r.trace.events.filter((e) => e.eventKind === "note" && e.partId === "YM2608:0");
  const aKeyOns = keyOns.filter((k) => (k.data & 0x07) === 0).map((k) => k.sample);
  assert.deepEqual(aNotes.map((e) => e.startSample), aKeyOns);
  const seg = (i) => aNotes[i].endSample - aNotes[i].startSample;
  // c,d at T120 (~23814); e,f at T60 (much longer); g,a at T240 (shorter).
  assert.ok(seg(2) > seg(0) * 1.5, `T60 segment ${seg(2)} vs T120 ${seg(0)}`);
  assert.ok(seg(4) < seg(0) * 0.75, `T240 segment ${seg(4)} vs T120 ${seg(0)}`);
  console.log("08 tempo-change driver timing ok");
}

// 06 song loop: per-part loop regions, no fabricated global loop.
{
  const source = decodeShiftJis(corpus("06-loop-song.muc"));
  const r = await adapter.compile(input(source, { outputKinds: ["trace"] }));
  assert.equal(r.trace.precision, "source-accurate", JSON.stringify(r.diagnostics));
  assert.equal(r.trace.loop, undefined);
  const byPart = Object.fromEntries(r.trace.partLoops.map((p) => [p.partId, p]));
  assert.ok(byPart["YM2608:0"].startSample > 0);
  assert.equal(byPart["YM2608:30"].startSample, 0);
  assert.ok(!byPart["YM2608:10"], "non-looping part B must have no loop region");
  console.log("06 part loops ok");
}

// 09 song loop with tempo reset at loop start: global loop declared,
// second pass duration verified equal by the backend.
{
  const source = decodeShiftJis(corpus("09-loop-tempo.muc"));
  const r = await adapter.compile(input(source, { outputKinds: ["trace"] }));
  assert.equal(r.trace.precision, "source-accurate", JSON.stringify(r.diagnostics));
  assert.ok(r.trace.loop && r.trace.loop.endSample > r.trace.loop.startSample);
  assert.equal(r.trace.partLoops.length, 2);
  // Second-pass sync: a playback position one loop length after a
  // first-pass position inside the loop must highlight the same notes.
  const idx = buildTraceIndex(r.trace);
  const loopLen = r.trace.loop.endSample - r.trace.loop.startSample;
  const firstPos = r.trace.loop.startSample + 10000;
  const loopingParts = new Set(r.trace.partLoops.map((p) => p.partId));
  const first = activeEventsAt(idx, firstPos).events
    .filter((e) => loopingParts.has(e.partId)).map((e) => e.id).sort();
  const second = activeEventsAt(idx, firstPos + loopLen);
  assert.deepEqual(second.events.map((e) => e.id).sort(), first);
  assert.ok(second.events.every((e) => loopingParts.has(e.partId)),
    "non-looping part must stay silent on the second pass");
  assert.equal(second.iterationByPart["YM2608:0"], 1);
  console.log("09 loop+tempo ok");
}

// Downgrade honesty: an unmeasured typed datum (Pan) must not be
// presented as source-accurate.
{
  const r = await adapter.compile(input(
    "#driver mucomDotNET\r\nA C192 T120 o4 l4 c p1 d\r\n",
    { outputKinds: ["trace"] },
  ));
  assert.ok(r.status === "success" || r.status === "warning", JSON.stringify(r.diagnostics));
  assert.equal(r.trace.precision, "approximate");
  assert.ok(r.trace.precisionNotes?.some((n) => n.includes("Pan")));
  assert.ok(r.diagnostics.some((d) => d.code === "trace-approximate"));
  console.log("precision downgrade ok");
}

rmSync(artifactDir, { recursive: true, force: true });
console.log("all backend-mucom tests passed");

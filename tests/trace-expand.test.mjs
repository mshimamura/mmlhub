// Loop-expansion prototype test (Phase 0). Fixtures are MmlDatum[] dumps
// produced by .tools/probe-loop from tests/corpus/05..07 (original MML).
// Run: node tests/trace-expand.test.mjs
import { readFileSync } from "node:fs";
import assert from "node:assert";
import {
  expandMucomDatums,
  globalSongLoop,
  correctSongLoopClock,
} from "../packages/trace/src/expand-mucom.ts";

function load(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.datums.json`, import.meta.url)));
}
const notes = (r, part) =>
  r.events.filter((e) => e.eventKind === "note" && (!part || e.partId === part));

// 05: finite / nested / exit. Compiler totals A384 B528 C432.
{
  const f = load("05-loop-finite");
  const r = expandMucomDatums(f.datums, { totalCount: f.totalCount, loopCount: f.loopCount });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.parts.map((p) => p.totalClock), [384, 528, 432]);
  // A: c [de]3 f -> pitches 48,50,52,50,52,50,52,53 at 48-clock steps
  assert.deepEqual(notes(r, "YM2608:0").map((e) => e.pitch), [48, 50, 52, 50, 52, 50, 52, 53]);
  assert.deepEqual(notes(r, "YM2608:0").map((e) => e.startClock), [0, 48, 96, 144, 192, 240, 288, 336]);
  assert.deepEqual(notes(r, "YM2608:0").map((e) => e.loopIterations), [[], [0], [0], [1], [1], [2], [2], []]);
  // B: [c[de]2]2 g -> 11 notes
  assert.equal(notes(r, "YM2608:10").length, 11);
  assert.deepEqual(notes(r, "YM2608:10").at(1).loopIterations, [0, 0]);
  // C: [cd/e]3 f -> cde cde cd f (e skipped on last iteration)
  assert.deepEqual(notes(r, "YM2608:20").map((e) => e.pitch), [48, 50, 52, 48, 50, 52, 48, 50, 53]);
  // VGM check (measured): max total 528 clocks * 496.125 samples/clock
  // (T120/C192 TimerB period 11.25ms at 44100Hz) = 261954 = VGM totalSamples.
  assert.equal(Math.max(...r.parts.map((p) => p.totalClock)) * 496.125, 261954);
  console.log("05-loop-finite ok");
}

// 06: song loop L. A total384 loop288 (start96), B no loop, D total240 loop240 (start0).
{
  const f = load("06-loop-song");
  const r = expandMucomDatums(f.datums, { totalCount: f.totalCount, loopCount: f.loopCount });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.parts.map((p) => [p.totalClock, p.songLoop]), [
    [384, { startClock: 96, endClock: 384 }],
    [144, null],
    [240, { startClock: 0, endClock: 240 }],
  ]);
  // Parts disagree on loop region -> no single global loop.
  assert.equal(globalSongLoop(r.parts), null);
  // Playback correction: 2nd iteration of A's loop.
  assert.deepEqual(correctSongLoopClock(384 + 48, { startClock: 96, endClock: 384 }),
    { clock: 144, iteration: 1 });
  assert.deepEqual(correctSongLoopClock(96 + 288 * 5 + 10, { startClock: 96, endClock: 384 }),
    { clock: 106, iteration: 5 });
  // VGM check (measured): -L=1 totalSamples 190512 = 384*496.125;
  // each extra song loop adds 142884 = 288*496.125 (A loop length).
  assert.equal(384 * 496.125, 190512);
  assert.equal(288 * 496.125, 142884);
  console.log("06-loop-song ok");
}

// 07: macro containing loop + loop containing macro call; [] = 2, [fg]1.
{
  const f = load("07-loop-macro");
  const r = expandMucomDatums(f.datums, { totalCount: f.totalCount, loopCount: f.loopCount });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.parts.map((p) => p.totalClock), [768, 384]);
  // Macro notes keep definition location (row 9), not invocation (row 10).
  const a = notes(r, "YM2608:0");
  assert.ok(a.slice(0, -1).every((e) => e.sourceLocation.line === 9));
  assert.equal(a.at(-1).sourceLocation.line, 10); // trailing f
  console.log("07-loop-macro ok");
}

// rep=0 ambiguity must be an error, not a guess.
{
  const datums = [
    { type: "Note", dat: 0x30, args: [48, 48], linePos: { row: 1, col: 1, length: 1, part: "FM", chip: "YM2608", ch: 0 } },
    { type: "unknown", dat: 0x30, args: [], linePos: null },
  ];
  const loop = [
    // Typed datum first: loop bytes before it are header bytes (corpus 04).
    { type: "Instrument", dat: 0xf0, args: [0, 1], linePos: { row: 1, col: 1, length: 2, part: "FM", chip: "YM2608", ch: 0 } },
    { type: "unknown", dat: 0x00, args: [], linePos: null },
    { type: "unknown", dat: 0xf5, args: [], linePos: null },
    { type: "unknown", dat: 0x05, args: [], linePos: null },
    { type: "unknown", dat: 0x00, args: [], linePos: null },
    ...datums,
    { type: "unknown", dat: 0xf6, args: [], linePos: null },
    { type: "unknown", dat: 0x00, args: [], linePos: null },
    { type: "unknown", dat: 0x00, args: [], linePos: null },
    { type: "unknown", dat: 0x05, args: [], linePos: null },
    { type: "unknown", dat: 0x00, args: [], linePos: null },
  ];
  const r = expandMucomDatums(loop);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /rep=0 is ambiguous/);
  assert.equal(r.finiteLoopPrecision, "approximate");
  console.log("rep=0 ambiguity ok");
}

console.log("all trace-expand tests passed");

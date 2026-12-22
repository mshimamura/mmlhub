// Trace playback synchronization tests (Phase 2, docs/04 §5.3/§6).
// Pure logic: no .tools required. Run: node tests/trace-sync.test.mjs
import assert from "node:assert";
import {
  buildTraceIndex,
  activeEventsAt,
  correctLoopSample,
  traceMatchesSource,
} from "../packages/trace/src/sync.ts";

function ev(id, partId, startSample, endSample) {
  return {
    id, partId, eventKind: "note", startSample, endSample,
    sourceLocation: { file: "main.muc", line: 1, column: 1 },
  };
}

// Multi-cursor: simultaneous events in different parts are all active.
{
  const trace = {
    sourceHash: "h1", sampleRate: 44100, durationSamples: 1000,
    precision: "source-accurate",
    events: [ev("a", "FM:0", 0, 500), ev("b", "FM:1", 100, 300), ev("c", "FM:0", 500, 1000)],
  };
  const idx = buildTraceIndex(trace);
  assert.deepEqual(activeEventsAt(idx, 0).events.map((e) => e.id), ["a"]);
  assert.deepEqual(activeEventsAt(idx, 150).events.map((e) => e.id), ["a", "b"]);
  // Seek: jumping straight to a later position gives that position's set.
  assert.deepEqual(activeEventsAt(idx, 600).events.map((e) => e.id), ["c"]);
  // End boundary: endSample is exclusive; nothing active at duration.
  assert.deepEqual(activeEventsAt(idx, 1000).events, []);
  assert.deepEqual(activeEventsAt(idx, -1).events, []);
  console.log("multi-cursor/seek ok");
}

// Song loop correction: second and third passes map back into the loop
// region with iteration numbers; intro is not repeated.
{
  const loop = { startSample: 400, endSample: 1000 };
  assert.deepEqual(correctLoopSample(399, loop), { sample: 399, iteration: 0 });
  assert.deepEqual(correctLoopSample(1000, loop), { sample: 400, iteration: 1 });
  assert.deepEqual(correctLoopSample(1750, loop), { sample: 550, iteration: 2 });

  const trace = {
    sourceHash: "h1", sampleRate: 44100, durationSamples: 1000,
    precision: "source-accurate",
    loop,
    partLoops: [{ partId: "FM:0", ...loop }],
    events: [ev("intro", "FM:0", 0, 400), ev("loopNote", "FM:0", 400, 1000)],
  };
  const idx = buildTraceIndex(trace);
  assert.deepEqual(activeEventsAt(idx, 200).events.map((e) => e.id), ["intro"]);
  const second = activeEventsAt(idx, 1200);
  assert.deepEqual(second.events.map((e) => e.id), ["loopNote"]);
  assert.equal(second.iterationByPart["FM:0"], 1);
  const third = activeEventsAt(idx, 1800);
  assert.deepEqual(third.events.map((e) => e.id), ["loopNote"]);
  assert.equal(third.iterationByPart["FM:0"], 2);
  console.log("song loop correction ok");
}

// Per-part loops with different lengths + a non-looping part: the
// non-looping part is not resurrected while others keep looping.
{
  const trace = {
    sourceHash: "h1", sampleRate: 44100, durationSamples: 1000,
    precision: "source-accurate",
    partLoops: [
      { partId: "FM:0", startSample: 400, endSample: 1000 }, // len 600
      { partId: "SSG:0", startSample: 0, endSample: 500 },   // len 500
    ],
    events: [
      ev("aIntro", "FM:0", 0, 400),
      ev("aLoop", "FM:0", 400, 1000),
      ev("dLoop", "SSG:0", 0, 500),
      ev("bOnce", "FM:1", 0, 300),
    ],
  };
  const idx = buildTraceIndex(trace);
  // t=1100: FM:0 -> 500 (aLoop, iter1); SSG:0 -> 100 (dLoop, iter2);
  // FM:1 ended at 300 and must stay silent.
  const at = activeEventsAt(idx, 1100);
  assert.deepEqual(at.events.map((e) => e.id).sort(), ["aLoop", "dLoop"]);
  assert.equal(at.iterationByPart["FM:0"], 1);
  assert.equal(at.iterationByPart["SSG:0"], 2);
  console.log("per-part loops ok");
}

// Stale trace guard: edited source (different hash) must not render.
{
  const trace = {
    sourceHash: "before", sampleRate: 44100, durationSamples: 10,
    precision: "approximate", events: [],
  };
  assert.equal(traceMatchesSource(trace, "before"), true);
  assert.equal(traceMatchesSource(trace, "after-edit"), false);
  console.log("stale trace guard ok");
}

console.log("all trace-sync tests passed");

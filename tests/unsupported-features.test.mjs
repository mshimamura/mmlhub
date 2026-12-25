// Unsupported-feature detection tests (A11, 2026-12-25).
// Second chip / OPNB ADPCM-A/B and #artwork display are unmeasured and
// undeclared in capabilities; they must warn instead of compiling
// silently as if supported. #artwork attachments are still resolved,
// so a missing file stays a missing-dependency error.
// Run: node tests/unsupported-features.test.mjs
import assert from "node:assert";
import { MucomDotNetAdapter } from "../backends/mucomdotnet/src/index.ts";
import { scanUnsupportedFeatures } from "../backends/mucomdotnet/src/normalize.ts";

const adapter = new MucomDotNetAdapter({ artifactDir: "/tmp" });
function validate(source, files = []) {
  return adapter.validateProject({
    formatId: "mucom88-muc",
    source,
    files,
    options: {},
    outputKinds: ["mub"],
  });
}
const codes = (ds) => ds.map((d) => d.code);

// Normal single-chip source: no unsupported-feature warning.
assert.deepEqual(codes(scanUnsupportedFeatures("A o4cdefg\nK @1c\n")), []);
// Commented-out mentions do not warn.
assert.deepEqual(codes(scanUnsupportedFeatures("; #pcm_2nd foo\nA o4c ; V part\n")), []);

// Second-chip tags and parts warn (but do not block compilation).
for (const src of ["#pcm_2nd pcm2.bin\nA o4c\n", "#@pcm_2nd 1,x,k.wav,100\nA o4c\n",
                   "V o4c\n", "k @1c\n", "v @1c\n"]) {
  const ds = scanUnsupportedFeatures(src);
  assert.equal(ds.length, 1, src);
  assert.equal(ds[0].severity, "warning");
  assert.equal(ds[0].code, "unsupported-feature");
  assert.equal(ds[0].sourceLocation.line, 1);
}
const v = validate("#pcm_2nd pcm2.bin\nA o4c\n", [{ path: "pcm2.bin" }]);
assert.equal(v.ok, true);
assert.ok(v.diagnostics.some((d) => d.code === "unsupported-feature"));

// #artwork: display unsupported (warning); attachment still resolved.
const missing = validate("#artwork cover.bmp\nA o4c\n");
assert.equal(missing.ok, false);
assert.ok(missing.diagnostics.some((d) => d.code === "unsupported-feature"));
assert.ok(missing.diagnostics.some((d) => d.code === "missing-dependency"));
const attached = validate("#artwork cover.bmp\nA o4c\n", [{ path: "cover.bmp" }]);
assert.equal(attached.ok, true);
assert.ok(attached.diagnostics.some((d) => d.code === "unsupported-feature"));
assert.ok(!attached.diagnostics.some((d) => d.code === "missing-dependency"));

console.log("unsupported-features: all assertions passed");

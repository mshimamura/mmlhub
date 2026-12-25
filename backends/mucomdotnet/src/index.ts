/**
 * MUCOM88 backend adapter (Phase 1 prototype + Phase 2 trace).
 *
 * Implements packages/backend-contract MmlBackendAdapter for formatId
 * "mucom88-muc" using mucomDotNET (GPL-3.0; musicDriverInterface MIT,
 * MDSound GPL-3.0 — author answer 2026-12-22, mucomDotNET issue #21).
 * The upstream tree is not bundled: scripts/setup-mucomdotnet.sh fetches
 * the pinned revision into .tools/ and builds the tools + sidecar.
 *
 * Compile flow (docs/03, 06, ADR-0002/0003):
 *   validate -> normalize (CRLF + Shift_JIS) -> isolated job dir ->
 *   sidecar process (diagnostics + datums + MUB) -> artifact inspection
 *   (exit codes are never trusted) -> optional VGM/WAV tool processes ->
 *   trace generation from datums (precision per docs/04 §7).
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  ArtifactDescriptor,
  ArtifactKind,
  BackendCapabilities,
  CompileInput,
  CompileResult,
  Diagnostic,
  FormatDescriptor,
  MmlBackendAdapter,
  ProjectInput,
  ValidationResult,
} from "../../../packages/backend-contract/src/index.ts";
import {
  expandMucomDatums,
  globalSongLoop,
  type MucomDatum,
} from "../../../packages/trace/src/expand-mucom.ts";
import type { TraceDocument, TraceEvent } from "../../../packages/trace/src/index.ts";
import {
  encodeShiftJis,
  explicitAppendFiles,
  normalizeAppendPath,
  scanLoopRepeats,
  scanUnsupportedFeatures,
  toCrlf,
  validateProjectPath,
} from "./normalize.ts";
import { runIsolated } from "./runner.ts";

export const MUCOM88_FORMAT_ID = "mucom88-muc";
export const MUCOMDOTNET_REVISION = "f0403762a37028c77afe23193bd674d7bf6efaf7";

const KNOWN_OPTIONS = new Set(["vgmLoopCount"]);
const SUPPORTED_OUTPUTS: ArtifactKind[] = ["mub", "vgm", "wav", "trace"];

export interface MucomAdapterConfig {
  /** Directory containing dotnet/ and mucomDotNET/ (default: repo .tools). */
  toolsDir?: string;
  /** dotnet executable (default: <toolsDir>/dotnet/dotnet, else "dotnet"). */
  dotnetPath?: string;
  /** Where finished artifacts are copied; storageRef is relative to it.
   *  Caller owns cleanup. Default: os tmpdir. */
  artifactDir?: string;
  timeoutMs?: number;
  maxSourceBytes?: number;
  maxTotalFileBytes?: number;
  maxOutputBytes?: number;
}

/** Prototype extension: attached-file contents keyed by contentRef.
 *  Production resolves contentRef via server storage (docs/03 §4). */
export type MucomCompileInput = CompileInput & {
  fileContents?: Record<string, Uint8Array>;
};

interface SidecarTiming {
  sampleRate: number;
  loopCountUsed: number;
  /** tickSamples[k] = sample position where driver clock tick k starts.
   *  Length is maxTotalClock+1 for one pass, plus one extra song-loop
   *  pass of the longest looping part when loopCountUsed is 2. */
  tickSamples: number[];
  totalSamples: number;
}

interface SidecarResult {
  success: boolean;
  timing: SidecarTiming | null;
  timingError: string | null;
  errors: Array<{ row: number; col: number; message: string }>;
  warnings: Array<{ row: number; col: number; message: string }>;
  totalCount: number[];
  loopCount: number[];
  partName: string[];
  requestedFiles: string[];
  missingFiles: string[];
  refusedFiles: string[];
  datums: MucomDatum[];
}

function repoRoot(): string {
  // backends/mucomdotnet/src/index.ts -> repo root
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function diagFromSidecar(
  severity: "error" | "warning",
  d: { row: number; col: number; message: string },
): Diagnostic {
  return {
    severity,
    code: severity === "error" ? "compile-error" : "compile-warning",
    message: d.message,
    sourceLocation:
      d.row >= 1
        ? { file: "main.muc", line: d.row, column: d.col >= 1 ? d.col : undefined }
        : null,
  };
}

/** Parse VGM header: totalSamples at 0x18 (44100 Hz), loop samples 0x20. */
function parseVgmHeader(buf: Buffer): { totalSamples: number; loopSamples: number } | null {
  if (buf.length < 0x24 || buf.toString("ascii", 0, 4) !== "Vgm ") return null;
  return { totalSamples: buf.readUInt32LE(0x18), loopSamples: buf.readUInt32LE(0x20) };
}

/** Parse WAV header (fmt + data chunk sizes). */
function parseWavHeader(buf: Buffer): { sampleRate: number; durationSamples: number } | null {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (id === "data") {
      const bytesPerFrame = Math.max(1, channels * (bitsPerSample / 8));
      return { sampleRate, durationSamples: Math.floor(size / bytesPerFrame) };
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

export class MucomDotNetAdapter implements MmlBackendAdapter {
  readonly id = "mucomdotnet";
  readonly version = `0.1.0+mucomDotNET.${MUCOMDOTNET_REVISION.slice(0, 7)}`;

  private toolsDir: string;
  private dotnetPath: string;
  private artifactDir: string;
  private timeoutMs: number;
  private maxSourceBytes: number;
  private maxTotalFileBytes: number;
  private maxOutputBytes: number;

  constructor(config: MucomAdapterConfig = {}) {
    this.toolsDir = config.toolsDir ?? join(repoRoot(), ".tools");
    const bundledDotnet = join(this.toolsDir, "dotnet", "dotnet");
    this.dotnetPath = config.dotnetPath ?? (existsSync(bundledDotnet) ? bundledDotnet : "dotnet");
    this.artifactDir = config.artifactDir ?? tmpdir();
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.maxSourceBytes = config.maxSourceBytes ?? 256 * 1024;
    this.maxTotalFileBytes = config.maxTotalFileBytes ?? 4 * 1024 * 1024;
    this.maxOutputBytes = config.maxOutputBytes ?? 16 * 1024 * 1024;
  }

  supportedFormats(): FormatDescriptor[] {
    return [{ formatId: MUCOM88_FORMAT_ID, displayName: "MUCOM88 (.muc)", extensions: [".muc"] }];
  }

  capabilities(): BackendCapabilities {
    // Only measured/verified capabilities (docs/03 §7). Trace precision
    // is "source-accurate" as verified on the test corpus including
    // tempo changes, finite/song loops and macros (Phase 2): source
    // locations and loop expansion are compiler-derived and the
    // clock->sample map comes from Driver tick (Wait) records.
    // Individual compiles that cannot meet docs/04 §7 conditions
    // downgrade TraceDocument.precision to "approximate" with a
    // diagnostic; the capability declares the verified best case.
    // ADPCM events verified 2026-12-22 (K part, #@pcm WAV samples and
    // #pcm packed data, finite/song loops; docs/PHASE0_VERIFICATION.md
    // §9). #voice external FM voice files also verified there.
    return {
      compile: true,
      renderAudio: true,
      playbackArtifactKinds: ["vgm", "wav"],
      trace: {
        supported: true,
        precision: "source-accurate",
        eventKinds: ["note", "rest", "rhythm", "adpcm", "command"],
        multiCursor: true,
        loopAware: true,
      },
      externalFiles: true,
      exportKinds: [...SUPPORTED_OUTPUTS],
      chips: [{ chip: "YM2608", clockHz: 7_987_200, count: 1 }],
    };
  }

  validateProject(input: ProjectInput): ValidationResult {
    const diagnostics: Diagnostic[] = [];
    if (input.formatId !== MUCOM88_FORMAT_ID) {
      diagnostics.push({
        severity: "error",
        code: "unsupported-format",
        message: `formatId "${input.formatId}" is not supported by this backend (expected "${MUCOM88_FORMAT_ID}"); .muc and .gwi are distinct formats`,
        sourceLocation: null,
      });
    }
    const sourceBytes = Buffer.byteLength(input.source, "utf8");
    if (sourceBytes > this.maxSourceBytes) {
      diagnostics.push({
        severity: "error",
        code: "input-too-large",
        message: `Source is ${sourceBytes} bytes (limit ${this.maxSourceBytes})`,
        sourceLocation: null,
      });
    }
    for (const key of Object.keys(input.options ?? {})) {
      if (!KNOWN_OPTIONS.has(key)) {
        diagnostics.push({
          severity: "error",
          code: "unknown-option",
          message: `Unknown option "${key}"`,
          sourceLocation: null,
        });
      }
    }
    const loopOpt = input.options?.vgmLoopCount;
    if (loopOpt !== undefined && (!Number.isInteger(loopOpt) || (loopOpt as number) < 1 || (loopOpt as number) > 16)) {
      diagnostics.push({
        severity: "error",
        code: "invalid-option",
        message: "vgmLoopCount must be an integer between 1 and 16",
        sourceLocation: null,
      });
    }
    for (const f of input.files ?? []) {
      const problem = validateProjectPath(f.path);
      if (problem) {
        diagnostics.push({
          severity: "error",
          code: "invalid-file-path",
          message: `Attached file path "${f.path}": ${problem}`,
          sourceLocation: null,
        });
      }
    }
    diagnostics.push(...scanLoopRepeats(input.source));
    diagnostics.push(...scanUnsupportedFeatures(input.source));
    // Explicitly named append files must be attached (defaults are optional).
    const attached = new Set((input.files ?? []).map((f) => f.path));
    for (const name of explicitAppendFiles(input.source)) {
      if (!attached.has(name)) {
        diagnostics.push({
          severity: "error",
          code: "missing-dependency",
          message: `Source references append file "${name}" but it is not attached to the project`,
          sourceLocation: null,
        });
      }
    }
    return { ok: !diagnostics.some((d) => d.severity === "error"), diagnostics };
  }

  private toolDll(relative: string): string {
    return join(this.toolsDir, relative);
  }

  private backendAvailable(): string | null {
    const required = [
      "mucomDotNET/Vgm_NET5/bin/Release/net6.0/mucomDotNET2vgm.dll",
      "mucomDotNET/Wav_NET5/bin/Release/net6.0/mucomDotNET2wav.dll",
      "sidecar/mucom-sidecar.dll",
    ];
    for (const rel of required) {
      if (!existsSync(this.toolDll(rel))) return rel;
    }
    return null;
  }

  async compile(input: MucomCompileInput): Promise<CompileResult> {
    const started = Date.now();
    const sourceHash = sha256(input.source);
    const backend = { id: this.id, version: this.version };
    const fail = (diagnostics: Diagnostic[]): CompileResult => ({
      status: "error",
      diagnostics,
      artifacts: [],
      sourceHash,
      backend,
      durationMs: Date.now() - started,
    });

    const validation = this.validateProject(input);
    if (!validation.ok) return fail(validation.diagnostics);

    const outputKinds = input.outputKinds?.length ? input.outputKinds : (["mub"] as ArtifactKind[]);
    for (const kind of outputKinds) {
      if (!SUPPORTED_OUTPUTS.includes(kind)) {
        return fail([{
          severity: "error",
          code: "unsupported-output",
          message: `Output kind "${kind}" is not supported by this backend`,
          sourceLocation: null,
        }]);
      }
    }

    const missingTool = this.backendAvailable();
    if (missingTool) {
      return fail([{
        severity: "error",
        code: "backend-unavailable",
        message: `mucomDotNET tools not built (missing ${missingTool}); run scripts/setup-mucomdotnet.sh`,
        sourceLocation: null,
      }]);
    }

    // Normalize source: CRLF + Shift_JIS.
    const normalized = toCrlf(input.source);
    const encoded = encodeShiftJis(normalized);
    if (encoded.diagnostics.length > 0) return fail(encoded.diagnostics);

    const jobId = randomUUID();
    const jobDir = await mkdtemp(join(tmpdir(), "mml-mucom-job-"));
    const diagnostics: Diagnostic[] = [...validation.diagnostics];
    try {
      await writeFile(join(jobDir, "main.muc"), encoded.bytes);

      // Attached files: contents via fileContents (prototype) keyed by
      // contentRef; paths already validated. Enforce total size.
      let totalFileBytes = 0;
      for (const f of input.files ?? []) {
        const content = input.fileContents?.[f.contentRef];
        if (!content) {
          return fail([{
            severity: "error",
            code: "missing-dependency",
            message: `Attached file "${f.path}" has no resolvable content (contentRef "${f.contentRef}")`,
            sourceLocation: null,
          }]);
        }
        totalFileBytes += content.byteLength;
        if (totalFileBytes > this.maxTotalFileBytes) {
          return fail([{
            severity: "error",
            code: "input-too-large",
            message: `Attached files exceed ${this.maxTotalFileBytes} bytes in total`,
            sourceLocation: null,
          }]);
        }
        const dest = join(jobDir, f.path);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, content);
      }

      const runOpts = {
        cwd: jobDir,
        timeoutMs: this.timeoutMs,
        cpuSeconds: Math.ceil(this.timeoutMs / 1000) + 5,
        // NOTE: prlimit --as/--fsize kill the .NET runtime (measured:
        // CoreCLR GC heap init fails under --as=4GB). Memory/file-size
        // limits belong to the production container; output size is
        // enforced by post-hoc artifact inspection.
      };

      // 1) Compile via sidecar.
      const sidecarRun = await runIsolated(
        this.dotnetPath,
        [this.toolDll("sidecar/mucom-sidecar.dll"), "main.muc", "main.mub", "result.json"],
        runOpts,
      );
      if (sidecarRun.timedOut) {
        return fail([{ severity: "error", code: "timeout", message: `Compile timed out after ${this.timeoutMs}ms`, sourceLocation: null }]);
      }
      let sidecar: SidecarResult;
      try {
        sidecar = JSON.parse(await readFile(join(jobDir, "result.json"), "utf8")) as SidecarResult;
      } catch {
        return fail([{
          severity: "error",
          code: "worker-crash",
          message: `Compile worker crashed (exit ${sidecarRun.exitCode}) without producing a result`,
          sourceLocation: null,
        }]);
      }
      diagnostics.push(...sidecar.errors.map((e) => diagFromSidecar("error", e)));
      diagnostics.push(...sidecar.warnings.map((w) => diagFromSidecar("warning", w)));
      // The sidecar compiles twice (datums + MUB), so file lists can
      // contain duplicates; dedupe before diagnosing.
      for (const refused of new Set(sidecar.refusedFiles)) {
        diagnostics.push({
          severity: "error",
          code: "invalid-file-path",
          message: `Append file reference "${refused}" escapes the project directory and was refused`,
          sourceLocation: null,
        });
      }
      // An explicitly referenced append file that the compiler could
      // not read must not silently produce e.g. a silent ADPCM part
      // (measured: missing #@pcm WAV compiled with no diagnostic).
      // validateProject already rejects unattached explicit files;
      // this catches resolution failures despite attachment (case
      // mismatch, unreadable content, ...). Default files
      // (voice.dat/mucompcm*.bin) stay optional.
      const explicit = new Set(explicitAppendFiles(input.source));
      for (const missing of new Set(sidecar.missingFiles)) {
        if (explicit.has(normalizeAppendPath(missing))) {
          diagnostics.push({
            severity: "error",
            code: "missing-dependency",
            message: `Append file "${missing}" referenced by the source could not be read`,
            sourceLocation: null,
          });
        }
      }

      // Success is judged by diagnostics + artifact inspection, never by
      // exit code (mucomDotNET exits 0 on compile errors).
      const mubPath = join(jobDir, "main.mub");
      const mubStat = existsSync(mubPath) ? await stat(mubPath) : null;
      const totalClocks = (sidecar.totalCount ?? []).reduce((a, b) => a + b, 0);
      if (
        sidecar.errors.length > 0 ||
        diagnostics.some((d) => d.severity === "error") ||
        !sidecar.success || !mubStat || mubStat.size === 0
      ) {
        if (diagnostics.every((d) => d.severity !== "error")) {
          diagnostics.push({
            severity: "error",
            code: "compile-error",
            message: "Compilation produced no valid MUB artifact",
            sourceLocation: null,
          });
        }
        return fail(diagnostics);
      }
      if (totalClocks === 0) {
        return fail([{
          severity: "error",
          code: "empty-output",
          message: "Compilation succeeded but total clock count is 0 (empty song?)",
          sourceLocation: null,
        }]);
      }
      if (mubStat.size > this.maxOutputBytes) {
        return fail([{ severity: "error", code: "output-too-large", message: "MUB artifact exceeds size limit", sourceLocation: null }]);
      }

      // 2) Optional VGM / WAV via upstream tools. VGM is also generated
      //    internally when only trace is requested (duration reference).
      const wantVgm = outputKinds.includes("vgm");
      const wantWav = outputKinds.includes("wav");
      const wantTrace = outputKinds.includes("trace");
      let vgmInfo: { totalSamples: number; loopSamples: number } | null = null;
      let wavInfo: { sampleRate: number; durationSamples: number } | null = null;

      // Trace duration reference always uses a single-pass VGM (-L=1) so
      // samples-per-clock is not skewed by song-loop expansion.
      let traceRefInfo: { totalSamples: number; loopSamples: number } | null = null;
      const runVgm = async (loopCount: number) => {
        const run = await runIsolated(
          this.dotnetPath,
          [this.toolDll("mucomDotNET/Vgm_NET5/bin/Release/net6.0/mucomDotNET2vgm.dll"), `-L=${loopCount}`, "main.mub"],
          runOpts,
        );
        if (run.timedOut) return { error: "timeout" as const };
        const vgmPath = join(jobDir, "main.vgm");
        if (!existsSync(vgmPath)) return { error: "worker-crash" as const, exitCode: run.exitCode };
        const info = parseVgmHeader(await readFile(vgmPath));
        if (!info || info.totalSamples === 0) return { error: "compile-error" as const };
        return { info };
      };
      if (wantTrace) {
        const ref = await runVgm(1);
        if ("error" in ref) {
          // Measured upstream defect: with exactly one ADPCM sample
          // (#@pcm/#pcm entry count 1) the VGM tool emits a stream
          // with no waits and totalSamples=0. The Driver tick map is
          // the primary timing source (docs/04 §7 condition 5) and
          // the VGM total is only a cross-check, so trace generation
          // proceeds on ticks alone when they exist. Requesting the
          // VGM artifact itself still fails below rather than
          // publishing a broken file.
          if (!sidecar.timing) {
            return fail([{ severity: "error", code: ref.error, message: "VGM conversion for trace reference failed", sourceLocation: null }]);
          }
          diagnostics.push({
            severity: "warning",
            code: "trace-reference-unavailable",
            message: "Single-pass VGM reference is unavailable/broken (known mucomDotNET defect with a single ADPCM sample); trace timing uses the Driver tick map without the VGM cross-check",
            sourceLocation: null,
          });
        } else {
          traceRefInfo = ref.info;
        }
      }
      if (wantVgm) {
        const loopCount = (input.options?.vgmLoopCount as number | undefined) ?? 2;
        if (loopCount === 1 && traceRefInfo) {
          vgmInfo = traceRefInfo;
        } else {
          const run = await runVgm(loopCount);
          if ("error" in run) {
            return fail([{ severity: "error", code: run.error, message: "VGM conversion failed", sourceLocation: null }]);
          }
          vgmInfo = run.info;
        }
      }
      if (wantWav) {
        const loopCount = (input.options?.vgmLoopCount as number | undefined) ?? 2;
        const run = await runIsolated(
          this.dotnetPath,
          [this.toolDll("mucomDotNET/Wav_NET5/bin/Release/net6.0/mucomDotNET2wav.dll"), `-L=${loopCount}`, "main.mub"],
          runOpts,
        );
        if (run.timedOut) {
          return fail([{ severity: "error", code: "timeout", message: "WAV rendering timed out", sourceLocation: null }]);
        }
        const wavPath = join(jobDir, "main.wav");
        if (!existsSync(wavPath)) {
          return fail([{ severity: "error", code: "worker-crash", message: `WAV rendering produced no artifact (exit ${run.exitCode})`, sourceLocation: null }]);
        }
        wavInfo = parseWavHeader(await readFile(wavPath));
        if (!wavInfo || wavInfo.durationSamples === 0) {
          return fail([{ severity: "error", code: "compile-error", message: "WAV artifact header is invalid or empty", sourceLocation: null }]);
        }
      }

      // 3) Trace generation from datums.
      let trace: TraceDocument | undefined;
      if (wantTrace) {
        const unsupported = diagnostics
          .filter((d) => d.code === "unsupported-feature")
          .map((d) => d.message);
        const built = this.buildTrace(sidecar, sourceHash, traceRefInfo, unsupported);
        trace = built.trace;
        diagnostics.push(...built.diagnostics);
      }

      // 4) Publish artifacts to artifactDir/<jobId>/.
      const outDir = join(this.artifactDir, jobId);
      await mkdir(outDir, { recursive: true });
      const artifacts: ArtifactDescriptor[] = [];
      const publish = async (
        kind: ArtifactKind,
        srcName: string,
        filename: string,
        mediaType: string,
        extra: Partial<ArtifactDescriptor> = {},
      ) => {
        const dest = join(outDir, filename);
        await copyFile(join(jobDir, srcName), dest);
        const s = await stat(dest);
        artifacts.push({
          kind,
          mediaType,
          filename,
          sizeBytes: s.size,
          storageRef: join(jobId, filename),
          chipMetadata: [{ chip: "YM2608", clockHz: 7_987_200, count: 1 }],
          ...extra,
        });
      };
      if (outputKinds.includes("mub")) {
        await publish("mub", "main.mub", "main.mub", "application/octet-stream");
      }
      if (wantVgm && vgmInfo) {
        await publish("vgm", "main.vgm", "main.vgm", "audio/x-vgm", {
          durationSamples: vgmInfo.totalSamples,
          sampleRate: 44100,
        });
      }
      if (wantWav && wavInfo) {
        await publish("wav", "main.wav", "main.wav", "audio/wav", {
          durationSamples: wavInfo.durationSamples,
          sampleRate: wavInfo.sampleRate,
        });
      }
      if (wantTrace && trace) {
        const traceJson = JSON.stringify(trace);
        await writeFile(join(outDir, "trace.json"), traceJson);
        artifacts.push({
          kind: "trace",
          mediaType: "application/json",
          filename: "trace.json",
          sizeBytes: Buffer.byteLength(traceJson),
          durationSamples: trace.durationSamples,
          sampleRate: trace.sampleRate,
          storageRef: join(jobId, "trace.json"),
        });
      }

      return {
        status: diagnostics.some((d) => d.severity === "warning") ? "warning" : "success",
        diagnostics,
        artifacts,
        trace,
        sourceHash,
        backend,
        durationMs: Date.now() - started,
      };
    } finally {
      await rm(jobDir, { recursive: true, force: true });
    }
  }

  /**
   * Build a TraceDocument from sidecar datums + Driver timing.
   *
   * Precision follows docs/04 §7: "source-accurate" only when all five
   * conditions hold for this compile:
   *  1. expanded part totals match CompilerInfo.totalCount
   *     (expandMucomDatums reports mismatches as errors),
   *  2. finite loops all expanded (no rep=0 ambiguity, no unmeasured
   *     typed datum, no expansion-cap overflow),
   *  3. song-loop regions are determined per part and the second pass
   *     has the same duration as the first (verified against the
   *     2-iteration Driver timing run),
   *  4. macro notes carry definition-location semantics, declared in
   *     trace.locationSemantics for the UI to state,
   *  5. clock->sample conversion uses the Driver tick (Wait) record
   *     from the sidecar, cross-checked against the single-pass VGM
   *     total duration.
   * Otherwise precision is "approximate" with diagnostics explaining
   * why; the fallback conversion is the VGM duration ratio. Approximate
   * trace is never presented as source-accurate.
   */
  private buildTrace(
    sidecar: SidecarResult,
    sourceHash: string,
    vgmInfo: { totalSamples: number; loopSamples: number } | null,
    unsupportedFeatures: string[] = [],
  ): { trace: TraceDocument; diagnostics: Diagnostic[] } {
    const diagnostics: Diagnostic[] = [];
    const precisionNotes: string[] = [];
    const note = (message: string) => {
      precisionNotes.push(message);
      diagnostics.push({
        severity: "warning",
        code: "trace-approximate",
        message,
        sourceLocation: null,
      });
    };

    let expanded;
    try {
      expanded = expandMucomDatums(sidecar.datums, {
        file: "main.muc",
        totalCount: sidecar.totalCount,
        loopCount: sidecar.loopCount,
      });
    } catch (err) {
      // Expansion cap overflow etc.: no events, honest "none" precision.
      note(`Trace expansion failed: ${err instanceof Error ? err.message : String(err)}`);
      return {
        trace: {
          sourceHash,
          sampleRate: 44100,
          durationSamples: vgmInfo?.totalSamples ?? 0,
          precision: "none",
          locationSemantics: "macro-definition",
          precisionNotes,
          events: [],
        },
        diagnostics,
      };
    }
    for (const err of expanded.errors) {
      note(`Trace expansion: ${err}`);
    }
    // Unmeasured second-chip/artwork features: part->chip mapping is
    // unverified, so never claim source-accurate precision for them.
    for (const message of unsupportedFeatures) {
      note(`Unsupported feature present: ${message}`);
    }

    const maxClock = Math.max(0, ...expanded.parts.map((p) => p.totalClock));
    const sampleRate = 44100;

    // --- Driver tick map validation (condition 5) ---
    const timing = sidecar.timing;
    let tickSamples: number[] | null = null;
    if (!timing) {
      note(
        `Driver timing unavailable (${sidecar.timingError ?? "no timing record"}); ` +
          "clock->sample conversion falls back to the VGM duration ratio",
      );
    } else if (timing.sampleRate !== sampleRate) {
      note(`Driver timing sample rate ${timing.sampleRate} != ${sampleRate}`);
    } else if (timing.tickSamples.length < maxClock + 1) {
      note(
        `Driver tick count ${timing.tickSamples.length} is less than max part clock + 1 (${maxClock + 1})`,
      );
    } else if (
      timing.tickSamples[0] !== 0 ||
      timing.tickSamples.some((s, i) => i > 0 && s <= timing.tickSamples[i - 1])
    ) {
      note("Driver tick samples are not strictly increasing from 0");
    } else if (
      vgmInfo &&
      Math.abs(timing.tickSamples[maxClock] + 1 - vgmInfo.totalSamples) > 1
    ) {
      // Single-pass VGM total must agree with the tick map end.
      note(
        `Driver tick map end ${timing.tickSamples[maxClock] + 1} disagrees with ` +
          `single-pass VGM total ${vgmInfo.totalSamples}`,
      );
    } else {
      tickSamples = timing.tickSamples;
    }

    // --- Song-loop second-pass duration check (condition 3) ---
    // The timing run renders 2 loop iterations. For each looping part,
    // the segment [total, total+loopLen] in driver clocks is its second
    // pass; its sample duration must match the first pass segment
    // [loopStart, total], otherwise modulo correction would drift
    // (e.g. a tempo change inside the loop without a reset).
    if (tickSamples) {
      for (const part of expanded.parts) {
        if (!part.songLoop) continue;
        const loopLen = part.songLoop.endClock - part.songLoop.startClock;
        const secondEnd = part.totalClock + loopLen;
        if (secondEnd >= tickSamples.length) {
          note(
            `Part ${part.partId}: driver timing does not cover the second song-loop pass`,
          );
          continue;
        }
        const firstDur =
          tickSamples[part.totalClock] - tickSamples[part.songLoop.startClock];
        const secondDur = tickSamples[secondEnd] - tickSamples[part.totalClock];
        if (Math.abs(firstDur - secondDur) > 2) {
          note(
            `Part ${part.partId}: song-loop second pass duration ${secondDur} samples ` +
              `differs from first pass ${firstDur} (tempo state carried over?); ` +
              "loop correction would drift",
          );
        }
      }
    }

    const samplesPerClock =
      vgmInfo && maxClock > 0 ? vgmInfo.totalSamples / maxClock : 0;
    const toSample = (clock: number): number => {
      if (tickSamples) {
        if (clock <= maxClock) return tickSamples[clock];
        // Beyond one pass (should not happen for events): extrapolate
        // from the last tick interval rather than guessing a tempo.
        const last = tickSamples[maxClock];
        const prev = maxClock > 0 ? tickSamples[maxClock - 1] : 0;
        return last + (clock - maxClock) * Math.max(1, last - prev);
      }
      return Math.round(clock * samplesPerClock);
    };

    const events: TraceEvent[] = expanded.events.map((ev, i) => {
      const startSample = toSample(ev.startClock);
      const endSample = Math.max(startSample + 1, toSample(ev.endClock));
      return {
        id: `ev-${i}`,
        partId: ev.partId,
        eventKind: ev.eventKind,
        startSample,
        endSample,
        sourceLocation: ev.sourceLocation,
        origin: ev.origin,
        pitch: ev.pitch,
        metadata: {
          ...(ev.metadata ?? {}),
          startClock: ev.startClock,
          endClock: ev.endClock,
          loopIterations: ev.loopIterations,
        },
      };
    });
    events.sort((a, b) => a.startSample - b.startSample || a.partId.localeCompare(b.partId));

    const loop = globalSongLoop(expanded.parts);
    const partLoops = expanded.parts
      .filter((p) => p.songLoop)
      .map((p) => ({
        partId: p.partId,
        startSample: toSample(p.songLoop!.startClock),
        endSample: toSample(p.songLoop!.endClock),
      }));

    const precision =
      precisionNotes.length === 0 && tickSamples ? "source-accurate" : "approximate";
    const trace: TraceDocument = {
      sourceHash,
      sampleRate,
      // tick[maxClock] is the start of the final tick; the song ends one
      // sample later in VGM accounting (verified against VGM totals).
      durationSamples: tickSamples ? tickSamples[maxClock] + 1 : toSample(maxClock),
      precision,
      loop: loop
        ? { startSample: toSample(loop.startClock), endSample: toSample(loop.endClock) }
        : undefined,
      partLoops: partLoops.length > 0 ? partLoops : undefined,
      locationSemantics: "macro-definition",
      precisionNotes: precisionNotes.length > 0 ? precisionNotes : undefined,
      events,
    };
    return { trace, diagnostics };
  }
}

export { decodeShiftJis } from "./normalize.ts";

/**
 * Backend Adapter contract (docs/03_BACKEND_ADAPTER_SPEC.md).
 * Adapter API version: 0.1.0 (pre-1.0; breaking changes require an ADR).
 *
 * Common surface is job control / diagnostics / artifacts / trace framing only.
 * Per-format syntax and chip semantics are NOT unified here.
 * `.muc` and `.gwi` are distinct formats with distinct formatIds.
 */

export type FormatId = string; // e.g. "mucom88-muc" | "pmd-mml" | "mml2vgm-gwi"

export interface FormatDescriptor {
  formatId: FormatId;
  displayName: string;
  /** File extensions are hints only; never auto-detect format by extension. */
  extensions: string[];
}

export interface SourceLocation {
  file: string;
  line: number; // 1-based
  column?: number; // 1-based
  endLine?: number;
  endColumn?: number;
}

export interface Diagnostic {
  severity: "info" | "warning" | "error";
  code?: string;
  message: string;
  /** null when the position is unknown. Never fabricate a guessed position. */
  sourceLocation?: SourceLocation | null;
}

export interface ProjectFileInput {
  /** Project-relative path. Must be normalized; `..`, absolute paths,
   *  drive letters and NUL are rejected by the adapter/worker. */
  path: string;
  /** Server-internal safe blob reference (never a host filesystem path). */
  contentRef: string;
}

export interface ProjectInput {
  formatId: FormatId;
  source: string;
  sourceEncoding?: "utf-8" | "shift-jis" | "other";
  files: ProjectFileInput[];
  /** Unknown options must produce a warning or error, never be silently ignored. */
  options: Record<string, unknown>;
}

export type CompileInput = ProjectInput & {
  outputKinds: ArtifactKind[];
};

export type ArtifactKind = "mub" | "vgm" | "wav" | "midi" | "trace" | "other";

export interface ChipDescriptor {
  chip: string; // e.g. "YM2608"
  clockHz?: number;
  count?: number;
}

export interface ArtifactDescriptor {
  kind: ArtifactKind;
  mediaType: string;
  filename: string;
  sizeBytes: number;
  durationSamples?: number;
  sampleRate?: number;
  chipMetadata?: ChipDescriptor[];
  storageRef: string;
}

export type TracePrecision = "source-accurate" | "approximate" | "none";

export interface BackendCapabilities {
  compile: boolean;
  renderAudio: boolean;
  playbackArtifactKinds: ArtifactKind[];
  trace: {
    supported: boolean;
    /** Must reflect measured implementation quality. Approximate trace must
     *  never be presented as source-accurate (docs/04_TRACE_SPEC.md §7). */
    precision: TracePrecision;
    eventKinds: string[];
    multiCursor: boolean;
    loopAware: boolean;
  };
  externalFiles: boolean;
  exportKinds: ArtifactKind[];
  chips: ChipDescriptor[];
}

export interface ValidationResult {
  ok: boolean;
  diagnostics: Diagnostic[];
}

export interface CompileResult {
  status: "success" | "warning" | "error";
  diagnostics: Diagnostic[];
  artifacts: ArtifactDescriptor[];
  /** Trace document when the backend generated one (docs/03 §5, 04).
   *  Type is defined in packages/trace; referenced structurally here to
   *  keep the contract package dependency-free. */
  trace?: import("../../trace/src/index.ts").TraceDocument;
  /** Hash of the exact source this result was compiled from.
   *  A trace/artifact must never be applied to a different source hash. */
  sourceHash: string;
  backend: { id: string; version: string };
  durationMs: number;
}

export interface RenderInput extends ProjectInput {
  outputKinds: ArtifactKind[];
}

export interface RenderResult extends CompileResult {}

export interface MmlBackendAdapter {
  id: string;
  version: string;
  supportedFormats(): FormatDescriptor[];
  validateProject(input: ProjectInput): ValidationResult;
  compile(input: CompileInput): Promise<CompileResult>;
  render?(input: RenderInput): Promise<RenderResult>;
  /** Only capabilities verified by implementation and tests may be true. */
  capabilities(): BackendCapabilities;
}

/** Compile job lifecycle (docs/TECHNICAL_DESIGN.md §2). */
export type CompileJobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export type CompileErrorCode =
  | "compile-error"
  | "timeout"
  | "worker-crash"
  | "missing-dependency"
  | "invalid-input"
  | "output-too-large"
  | "backend-unavailable";

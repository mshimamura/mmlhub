/**
 * Trace types (docs/04_TRACE_SPEC.md).
 * Events are sorted by startSample ascending; simultaneous events are
 * kept as separate events for multi-cursor highlighting.
 */

export interface TraceSourceLocation {
  file: string;
  line: number; // 1-based
  column: number; // 1-based
  endLine?: number;
  endColumn?: number;
}

/** Macro/expansion origin. MUCOM88 (mucomDotNET) currently provides the
 *  definition location only; invocation location is not retained
 *  (docs/PHASE0_VERIFICATION.md §3). */
export interface SourceOrigin {
  definitionLocation?: TraceSourceLocation;
  invocationLocation?: TraceSourceLocation;
  /** Location the UI highlights by default; null when unknown. */
  effectiveLocation: TraceSourceLocation | null;
}

export type TraceEventKind =
  | "note"
  | "rest"
  | "rhythm"
  | "adpcm"
  | "command"
  | "unknown";

export interface TraceEvent {
  id: string;
  partId: string;
  eventKind: TraceEventKind;
  /** Sample positions relative to TraceDocument.sampleRate.
   *  startSample >= 0 and endSample > startSample. */
  startSample: number;
  endSample: number;
  /** null when unknown. Never present a guessed position as exact. */
  sourceLocation: TraceSourceLocation | null;
  origin?: SourceOrigin;
  pitch?: number;
  instrumentId?: string;
  velocityOrVolume?: number;
  metadata?: Record<string, unknown>;
}

export type TracePrecision = "source-accurate" | "approximate" | "none";

export interface TraceLoopRegion {
  startSample: number;
  endSample: number;
}

export interface TracePartLoop extends TraceLoopRegion {
  partId: string;
}

export interface TraceDocument {
  /** Must match the source being displayed; otherwise do not render. */
  sourceHash: string;
  sampleRate: number;
  durationSamples: number;
  precision: TracePrecision;
  /** Song loop region, declared only when every looping part agrees on
   *  the region. Events are not expanded infinitely
   *  (docs/04_TRACE_SPEC.md §5.3). Playback-time correction must use
   *  partLoops when present: non-looping parts must not be resurrected
   *  on the second pass. */
  loop?: TraceLoopRegion;
  /** Per-part song-loop regions. Parts may loop with different lengths
   *  or not at all; correction is applied per part (04 §5.3). */
  partLoops?: TracePartLoop[];
  /** How sourceLocation relates to macro expansion. MUCOM88 retains the
   *  macro definition location only, so the UI must state that the
   *  definition location is being highlighted (04 §4/§7 condition 4). */
  locationSemantics?: "macro-definition" | "macro-invocation" | "exact";
  /** Why precision was downgraded, when it was. Empty/absent when the
   *  declared precision needs no caveat. */
  precisionNotes?: string[];
  events: TraceEvent[];
}

export * from "./expand-mucom.ts";
export * from "./sync.ts";

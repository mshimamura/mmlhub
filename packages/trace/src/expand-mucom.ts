/**
 * MUCOM88 (mucomDotNET) loop-expansion prototype (Phase 0 small verification).
 *
 * Input is the MmlDatum[] stream returned by Compiler.Compile, serialized as
 * plain objects. Measured datum layout (docs/PHASE0_VERIFICATION.md §7):
 *  - typed datums (Note/Rest/Instrument/Volume/...) carry linePos;
 *    Note args=[pitch, clock], Rest args=[clock].
 *  - finite loop start: unknown dat=0xf5 + 2 operand bytes (offset).
 *    Loop commands have NO linePos.
 *  - finite loop end:   unknown dat=0xf6 + rep, rep, offsetLo, offsetHi.
 *  - loop exit '/':     unknown dat=0xfe + 2 operand bytes (offset).
 *    On the last iteration, events after '/' are skipped.
 *  - song loop 'L':     no datum at all. CompilerInfo.loopCount[part]
 *    gives the loop length in clocks; loop start = total - loopCount.
 *  - rep byte 0 is ambiguous (written for both ]0 and ]256) and cannot be
 *    expanded faithfully; it is reported as an error, never guessed.
 *
 * Operand bytes after typed datums: Note/Instrument/Volume are followed by
 * exactly one unknown operand datum in the measured corpus; Rest by none.
 * Unknown typed command types are reported so callers can downgrade
 * precision instead of silently misparsing.
 */
import type { SourceOrigin, TraceEventKind, TracePrecision, TraceSourceLocation } from "./index.ts";

export interface MucomDatum {
  type: string;
  dat: number;
  args: number[];
  linePos: {
    row: number; col: number; length: number;
    part: string; chip: string; ch: number;
    aliesName?: string; aliesDepth?: number;
  } | null;
}

export interface ExpandedEvent {
  partId: string;
  eventKind: TraceEventKind;
  startClock: number;
  endClock: number;
  sourceLocation: TraceSourceLocation | null;
  origin?: SourceOrigin;
  pitch?: number;
  /** 0-based iteration indices of enclosing finite loops, outermost first. */
  loopIterations: number[];
  metadata?: Record<string, unknown>;
}

export interface ExpandedPart {
  partId: string;
  totalClock: number;
  /** Song-loop ('L') region in clocks, or null when the part has no 'L'. */
  songLoop: { startClock: number; endClock: number } | null;
}

export interface ExpandResult {
  events: ExpandedEvent[];
  parts: ExpandedPart[];
  errors: string[];
  /** Precision this expansion can honestly claim for finite loops.
   *  Song-loop/macro conditions are judged by the caller (04 §5.3/§7). */
  finiteLoopPrecision: TracePrecision;
}

const LOOP_START = 0xf5;
const LOOP_END = 0xf6;
const LOOP_EXIT = 0xfe;
const OPERAND_AFTER: Record<string, number> = { Note: 1, Instrument: 1, Volume: 1, Rest: 0 };

interface Frame {
  base: number;                  // part clock at loop start
  events: ExpandedEvent[];       // one iteration, clocks relative to base
  exitIndex: number | null;      // events[exitIndex..] skipped on last iteration
  duration: number;              // clocks of one full iteration
  exitDuration: number | null;   // clocks up to '/'
}

function loc(d: MucomDatum, file: string): TraceSourceLocation | null {
  if (!d.linePos) return null;
  return {
    file,
    line: d.linePos.row,
    column: d.linePos.col,
    endColumn: d.linePos.col + Math.max(1, d.linePos.length),
  };
}

export function expandMucomDatums(
  datums: MucomDatum[],
  opts: {
    file?: string;
    /** CompilerInfo.totalCount / loopCount, indexed by part (ch/10 for chip 0). */
    totalCount?: number[];
    loopCount?: number[];
    /** Safety cap on expanded events (rep<=255, nest<=16 can explode). */
    maxEvents?: number;
  } = {},
): ExpandResult {
  const file = opts.file ?? "main.muc";
  const maxEvents = opts.maxEvents ?? 1_000_000;
  const errors: string[] = [];
  const events: ExpandedEvent[] = [];
  const partClock = new Map<string, number>();
  const partOrder: string[] = [];

  let currentPart: string | null = null;
  const lastInstrument = new Map<string, number>();
  let stack: Frame[] = [];
  let clock = 0; // clock within current frame chain / part

  const partIdOf = (d: MucomDatum) =>
    d.linePos ? `${d.linePos.chip}:${d.linePos.ch}` : currentPart;

  // ev clocks are absolute part clocks; frame storage is base-relative.
  function emit(ev: ExpandedEvent) {
    if (stack.length === 0) {
      events.push(ev);
      if (events.length > maxEvents) throw new Error(`expanded events exceed cap ${maxEvents}`);
    } else {
      const top = stack[stack.length - 1];
      top.events.push({ ...ev, startClock: ev.startClock - top.base, endClock: ev.endClock - top.base });
    }
  }

  function flushPart() {
    if (currentPart !== null) partClock.set(currentPart, clock);
  }

  let i = 0;
  let seenTyped = false;
  while (i < datums.length) {
    const d = datums[i];
    if (d.type === "unknown") {
      // Header/instrument-definition bytes precede the first typed datum
      // and may coincidentally contain loop-command byte values (measured
      // in corpus 04: 0xf5 at datum 12). They are not loop commands.
      if (!seenTyped) { i += 1; continue; }
      if (d.dat === LOOP_START) {
        stack.push({ base: clock, events: [], exitIndex: null, duration: 0, exitDuration: null });
        i += 3; // 0xf5 + offset16
        continue;
      }
      if (d.dat === LOOP_EXIT) {
        const top = stack[stack.length - 1];
        if (!top) { errors.push(`loop exit '/' at datum ${i} without loop start`); i += 3; continue; }
        if (top.exitIndex !== null) errors.push(`second '/' in one loop at datum ${i}`);
        top.exitIndex = top.events.length;
        top.exitDuration = top.duration;
        i += 3; // 0xfe + offset16
        continue;
      }
      if (d.dat === LOOP_END) {
        const rep = datums[i + 1]?.dat;
        const rep2 = datums[i + 2]?.dat;
        const frame = stack.pop();
        if (!frame) { errors.push(`loop end at datum ${i} without loop start`); i += 5; continue; }
        if (rep === undefined || rep !== rep2) {
          errors.push(`loop end at datum ${i}: rep bytes differ (${rep} vs ${rep2})`);
        }
        if (!rep) {
          // ]0 and ]256 both serialize rep=0; expansion would be a guess.
          errors.push(`loop end at datum ${i}: rep=0 is ambiguous (]0 or ]256); not expanded`);
          i += 5;
          continue;
        }
        const before = frame.exitIndex === null ? frame.events : frame.events.slice(0, frame.exitIndex);
        const exitDur = frame.exitDuration ?? frame.duration;
        clock = frame.base;
        for (let it = 0; it < rep; it++) {
          const last = it === rep - 1;
          const src = last && frame.exitIndex !== null ? before : frame.events;
          for (const ev of src) {
            emit({
              ...ev,
              startClock: clock + ev.startClock,
              endClock: clock + ev.endClock,
              loopIterations: [it, ...ev.loopIterations],
            });
          }
          const adv = last && frame.exitIndex !== null ? exitDur : frame.duration;
          clock += adv;
          if (stack.length > 0) stack[stack.length - 1].duration += adv;
        }
        i += 5; // 0xf6 + rep + rep + offset16
        continue;
      }
      i += 1; // header/operand/other driver bytes: not trace events
      continue;
    }

    // Typed datum.
    seenTyped = true;
    const pid = partIdOf(d);
    if (pid && pid !== currentPart) {
      if (stack.length > 0 && currentPart !== null) errors.push(`part change inside loop at datum ${i}`);
      flushPart();
      currentPart = pid;
      clock = partClock.get(pid) ?? 0;
      if (!partOrder.includes(pid)) partOrder.push(pid);
    }
    const dur = d.type === "Note" ? (d.args[1] ?? 0) : d.type === "Rest" ? (d.args[0] ?? 0) : 0;
    // ADPCM parts (K etc., measured 2026-12-22): Note datums carry a
    // fixed dummy pitch (80) and the sample is selected by the preceding
    // Instrument datum (args=[0, pcmNumber]). Report kind "adpcm" with
    // the PCM number in metadata instead of a meaningless pitch.
    const isAdpcm = /^ADPCM/.test(d.linePos?.part ?? "");
    if (d.type === "Instrument" && currentPart) {
      lastInstrument.set(currentPart, d.args[1] ?? d.args[0]);
    }
    const kind: TraceEventKind =
      d.type === "Note"
        ? (isAdpcm ? "adpcm" : d.linePos?.part === "RHYTHM" ? "rhythm" : "note")
        : d.type === "Rest" ? "rest" : "command";
    if (!(d.type in OPERAND_AFTER)) {
      errors.push(`unmeasured typed datum type "${d.type}" at datum ${i}; operand layout unverified`);
    }
    const location = loc(d, file);
    emit({
      partId: currentPart ?? "unknown",
      eventKind: kind,
      startClock: clock,
      endClock: clock + dur,
      sourceLocation: location,
      // mucomDotNET retains the macro definition location only; the
      // invocation location is lost (PHASE0 §3). effective = definition.
      origin: location ? { definitionLocation: location, effectiveLocation: location } : undefined,
      pitch: d.type === "Note" && !isAdpcm ? d.args[0] : undefined,
      loopIterations: [],
      metadata: {
        datumType: d.type,
        args: d.args,
        ...(kind === "adpcm" && currentPart && lastInstrument.has(currentPart)
          ? { pcmNumber: lastInstrument.get(currentPart) }
          : {}),
      },
    });
    clock += dur;
    if (stack.length > 0) stack[stack.length - 1].duration += dur;
    i += 1 + (OPERAND_AFTER[d.type] ?? 0);
  }
  flushPart();
  if (stack.length > 0) errors.push(`${stack.length} unclosed loop(s) at end of datum stream`);

  const parts: ExpandedPart[] = partOrder.map((pid) => {
    const total = partClock.get(pid) ?? 0;
    const ch = Number(pid.split(":")[1]);
    const idx = Number.isInteger(ch) ? ch / 10 : -1;
    const loopLen = idx >= 0 ? (opts.loopCount?.[idx] ?? 0) : 0;
    const compilerTotal = idx >= 0 ? opts.totalCount?.[idx] : undefined;
    if (compilerTotal !== undefined && compilerTotal !== total) {
      errors.push(`part ${pid}: expanded total ${total} != compiler totalCount ${compilerTotal}`);
    }
    return {
      partId: pid,
      totalClock: total,
      songLoop: loopLen > 0 ? { startClock: total - loopLen, endClock: total } : null,
    };
  });

  events.sort((a, b) => a.startClock - b.startClock || a.partId.localeCompare(b.partId));
  return {
    events,
    parts,
    errors,
    finiteLoopPrecision: errors.length === 0 ? "source-accurate" : "approximate",
  };
}

/**
 * Global song-loop region, only when every looping part agrees on total and
 * loop length. Otherwise parts loop independently and the UI must correct
 * playback time per part (docs/04_TRACE_SPEC.md §5.3).
 */
export function globalSongLoop(parts: ExpandedPart[]): { startClock: number; endClock: number } | null {
  const looping = parts.filter((p) => p.songLoop);
  if (looping.length === 0) return null;
  const first = looping[0].songLoop!;
  const agree = looping.every(
    (p) => p.songLoop!.startClock === first.startClock && p.songLoop!.endClock === first.endClock,
  );
  return agree ? first : null;
}

/** Playback-clock correction for song-loop iterations: map a playback clock
 *  (>= loop end) back into [loopStart, loopEnd) plus iteration number. */
export function correctSongLoopClock(
  playbackClock: number,
  loop: { startClock: number; endClock: number },
): { clock: number; iteration: number } {
  const len = loop.endClock - loop.startClock;
  if (len <= 0 || playbackClock < loop.endClock) return { clock: playbackClock, iteration: 0 };
  const over = playbackClock - loop.startClock;
  return { clock: loop.startClock + (over % len), iteration: Math.floor(over / len) };
}

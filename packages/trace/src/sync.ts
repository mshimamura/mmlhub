/**
 * Trace playback synchronization (docs/04_TRACE_SPEC.md §5.3/§6).
 *
 * Pure logic shared by any player UI: given a playback sample position
 * (from the audio engine's real clock, never Date.now() alone), find the
 * events active at that moment, correcting song-loop iterations per part.
 * Seek is the same lookup at the target position; stop is an empty lookup
 * by the caller. A trace whose sourceHash does not match the displayed
 * source must never be rendered.
 */
import type { TraceDocument, TraceEvent, TraceLoopRegion } from "./index.ts";

export interface TraceIndex {
  trace: TraceDocument;
  /** Events sorted by startSample (TraceDocument already guarantees it,
   *  but the index does not rely on caller order). */
  events: TraceEvent[];
  maxDuration: number;
  partLoopById: Map<string, TraceLoopRegion>;
}

export function buildTraceIndex(trace: TraceDocument): TraceIndex {
  const events = [...trace.events].sort(
    (a, b) => a.startSample - b.startSample || a.partId.localeCompare(b.partId),
  );
  let maxDuration = 0;
  for (const ev of events) {
    maxDuration = Math.max(maxDuration, ev.endSample - ev.startSample);
  }
  const partLoopById = new Map<string, TraceLoopRegion>();
  for (const pl of trace.partLoops ?? []) {
    partLoopById.set(pl.partId, { startSample: pl.startSample, endSample: pl.endSample });
  }
  return { trace, events, maxDuration, partLoopById };
}

/** Map a playback sample into [loop.start, loop.end) for iterations >= 1.
 *  Samples before the loop end are returned unchanged (iteration 0). */
export function correctLoopSample(
  sample: number,
  loop: TraceLoopRegion,
): { sample: number; iteration: number } {
  const len = loop.endSample - loop.startSample;
  if (len <= 0 || sample < loop.endSample) return { sample, iteration: 0 };
  const over = sample - loop.startSample;
  return {
    sample: loop.startSample + (over % len),
    iteration: Math.floor(over / len),
  };
}

export interface ActiveEvents {
  events: TraceEvent[];
  /** Song-loop iteration per partId (0 = first pass). Only parts that
   *  have entered their loop region appear. */
  iterationByPart: Record<string, number>;
}

/**
 * Events active at a playback sample position. Simultaneous events are
 * all returned (multi-cursor highlight). Per-part loop correction is
 * used when partLoops are declared; the global loop region is applied
 * to all parts only as a fallback for traces without partLoops.
 * Parts without a loop produce no events beyond their end, even while
 * other parts keep looping.
 */
export function activeEventsAt(index: TraceIndex, playbackSample: number): ActiveEvents {
  const { trace, events, maxDuration, partLoopById } = index;
  const iterationByPart: Record<string, number> = {};
  if (playbackSample < 0) return { events: [], iterationByPart };

  // Corrected position depends on the part, so collect the distinct
  // corrected positions first, then binary-search each.
  const correctedFor = (partId: string): number => {
    const loop = partLoopById.get(partId) ?? (partLoopById.size === 0 ? trace.loop : undefined);
    if (!loop) return playbackSample;
    const { sample, iteration } = correctLoopSample(playbackSample, loop);
    if (iteration > 0 || playbackSample >= loop.startSample) {
      iterationByPart[partId] = iteration;
    }
    return sample;
  };

  const positions = new Set<number>();
  if (partLoopById.size === 0) {
    positions.add(correctedFor(""));
  } else {
    positions.add(playbackSample);
    for (const partId of partLoopById.keys()) positions.add(correctedFor(partId));
  }

  const found = new Map<string, TraceEvent>();
  for (const pos of positions) {
    // Binary search: last event with startSample <= pos.
    let lo = 0;
    let hi = events.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (events[mid].startSample <= pos) lo = mid + 1;
      else hi = mid;
    }
    // Scan backwards while an event could still be active.
    for (let i = lo - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev.startSample < pos - maxDuration) break;
      if (ev.endSample <= pos) continue;
      // The event is active at pos, but pos must be this part's own
      // corrected position, not another part's.
      if (correctedFor(ev.partId) !== pos) continue;
      found.set(ev.id, ev);
    }
  }

  const active = [...found.values()].sort(
    (a, b) => a.startSample - b.startSample || a.partId.localeCompare(b.partId),
  );
  return { events: active, iterationByPart };
}

/** Guard against applying a stale trace to edited source (04 §6). */
export function traceMatchesSource(trace: TraceDocument, sourceHash: string): boolean {
  return trace.sourceHash === sourceHash;
}

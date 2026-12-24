/**
 * Phase 3 Editor/Player (docs/09_ROADMAP.md, ADR-0008).
 * Plain ES module, no framework/CDN. Trace synchronization uses the
 * exact packages/trace/src/sync.ts logic served at /vendor/trace-sync.js.
 * Playback position comes from the audio element's real clock
 * (docs/04_TRACE_SPEC.md §6), never Date.now() alone.
 */
import { buildTraceIndex, activeEventsAt, traceMatchesSource } from "/vendor/trace-sync.js";

const $ = (id) => document.getElementById(id);
const editor = $("editor"), gutter = $("gutter");
const highlightPre = $("highlight"), highlightCode = $("highlight-code");
const tracePre = $("trace-highlight"), traceCode = $("trace-highlight-code");
const audio = $("audio");

const state = {
  result: null,        // last CompileResult from /api/compile
  traceIndex: null,
  compiledSource: null,
  activeKey: "",       // last rendered active-event set (avoid re-render)
  raf: 0,
  partOrder: [],
  // Highlight layer caches (Phase 4 T0): the syntax layer and the trace
  // overlay skeleton are rebuilt only when the source text changes.
  // During playback only the trace lines whose active ranges changed
  // are rewritten, so a long source no longer pays a full syntax
  // recompute + innerHTML rebuild on every note change.
  syntaxSource: null,  // source text the syntax/trace layers reflect
  gutterLineCount: -1,
  traceLineEls: [],    // one <span> per source line in the trace layer
  traceLineTexts: [],
  activeLineSigs: new Map(), // line index -> signature of rendered ranges
  // Phase 4 (site.js): true while the editor shows a published work
  // (read-only) or a server draft, so typing there never overwrites
  // the Phase 3 local draft in localStorage.
  externalMode: false,
};

// Render counters for verifying the T0 fix in a real browser console:
// during playback syntaxRenders must not increase, and
// traceLineUpdates grows only by the number of lines that changed.
const renderStats = { syntaxRenders: 0, gutterRenders: 0, traceLineUpdates: 0 };
globalThis.__mmlRenderStats = renderStats;

// ---------- source hash (must match backend: sha256 of source string) --
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- syntax highlighting (MUCOM88, minimal) ---------------------
// Token classes only; unknown text stays uncolored. This is display-only
// and never affects compilation.
const TOKEN_RE = new RegExp([
  "(?<comment>;.*$)",
  "(?<directive>^\\s*#[^\\s]*|^\\s*@\\d+)",
  "(?<part>^[A-Z](?=[\\s]))",
  "(?<loop>[\\[\\]/]|\\*\\d+)",
  "(?<note>[a-g][+#-]?|r(?![a-z]))",
  "(?<number>\\d+)",
].join("|"), "gm");

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

/**
 * Rebuild the cached layers for a new source text: syntax highlight,
 * line-number gutter (only when the line count changed), and the trace
 * overlay skeleton (one span per line, no active ranges). This is the
 * only place syntax tokenization runs; it is called on edit / sample
 * load / compile, never from the playback tick.
 */
function renderSourceLayers(source) {
  renderStats.syntaxRenders++;
  // Tokens from matchAll are sorted and non-overlapping, so a single
  // linear pass suffices (the old code intersected every segment with
  // every interval, which is quadratic on long sources).
  let html = "";
  let pos = 0;
  TOKEN_RE.lastIndex = 0;
  for (const m of source.matchAll(TOKEN_RE)) {
    const kind = Object.keys(m.groups).find((k) => m.groups[k] !== undefined);
    if (!kind) continue;
    if (m.index > pos) html += escapeHtml(source.slice(pos, m.index));
    html += `<span class="tok-${kind}">${escapeHtml(m[0])}</span>`;
    pos = m.index + m[0].length;
  }
  if (pos < source.length) html += escapeHtml(source.slice(pos));
  highlightCode.innerHTML = html + "\n"; // trailing newline keeps heights equal

  const lines = source.split("\n");
  if (lines.length !== state.gutterLineCount) {
    renderStats.gutterRenders++;
    state.gutterLineCount = lines.length;
    gutter.textContent = lines.map((_, i) => i + 1).join("\n") + "\n";
  }

  traceCode.innerHTML =
    lines.map((line) => `<span class="trace-line">${escapeHtml(line)}</span>`).join("\n") + "\n";
  state.traceLineEls = [...traceCode.children];
  state.traceLineTexts = lines;
  state.activeLineSigs = new Map();
  state.syntaxSource = source;
}

/** Rewrite one trace-overlay line with its active ranges (or plain). */
function renderTraceLine(lineIdx, ranges) {
  const el = state.traceLineEls[lineIdx];
  const text = state.traceLineTexts[lineIdx];
  if (!ranges.length) {
    el.textContent = text;
    return;
  }
  // Ranges on one line are few (at most one per sounding part), so the
  // segment/intersection work here stays tiny regardless of file size.
  const points = new Set([0, text.length]);
  for (const r of ranges) { points.add(r.start); points.add(r.end); }
  const sorted = [...points].sort((a, b) => a - b);
  let html = "";
  for (let i = 0; i + 1 < sorted.length; i++) {
    const [s, e] = [sorted[i], sorted[i + 1]];
    if (s === e) continue;
    const classes = ranges.filter((r) => r.start <= s && r.end >= e).map((r) => r.cls);
    // padEnd covers a range starting at/past end-of-line (rendered as a
    // one-cell marker in the overlay only; layout of other layers is
    // unaffected because the overlay text is transparent).
    const seg = escapeHtml(text.slice(s, e).padEnd(e - s, " "));
    html += classes.length ? `<span class="${classes.join(" ")}">${seg}</span>` : seg;
  }
  el.innerHTML = html;
}

/**
 * Diff-update the trace overlay for the currently active events:
 * only lines whose active-range signature changed are rewritten.
 * Multiple simultaneous ranges and per-part colors are preserved;
 * an empty set clears exactly the lines that were highlighted.
 */
function renderTrace(activeEvents) {
  const byLine = new Map(); // line index -> ranges
  for (const ev of activeEvents) {
    const loc = ev.sourceLocation;
    if (!loc || loc.line < 1 || loc.line > state.traceLineTexts.length) continue;
    const lineIdx = loc.line - 1;
    const lineLength = state.traceLineTexts[lineIdx].length;
    const start = Math.max(0, Math.min(lineLength, loc.column - 1));
    let end = (loc.endColumn ?? loc.column + 1) - 1;
    end = Math.max(end, start + 1);
    end = Math.min(end, lineLength + 1);
    const partIdx = Math.max(0, state.partOrder.indexOf(ev.partId)) % 8;
    const range = { start, end, cls: `trace-active part-${partIdx}` };
    const list = byLine.get(lineIdx);
    if (list) list.push(range); else byLine.set(lineIdx, [range]);
  }

  const nextSigs = new Map();
  for (const [lineIdx, ranges] of byLine) {
    ranges.sort((a, b) => a.start - b.start || a.end - b.end || (a.cls < b.cls ? -1 : 1));
    nextSigs.set(lineIdx, ranges.map((r) => `${r.start}:${r.end}:${r.cls}`).join(","));
  }

  const touched = new Set([...state.activeLineSigs.keys(), ...nextSigs.keys()]);
  for (const lineIdx of touched) {
    if (state.activeLineSigs.get(lineIdx) === nextSigs.get(lineIdx)) continue;
    renderStats.traceLineUpdates++;
    renderTraceLine(lineIdx, byLine.get(lineIdx) ?? []);
  }
  state.activeLineSigs = nextSigs;
}

/**
 * Entry point kept for all existing callers. Rebuilds the syntax layer
 * only if the source changed since it was last rendered; otherwise
 * this is just the trace-overlay diff above.
 */
function renderHighlight(activeEvents = []) {
  const source = editor.value;
  if (source !== state.syntaxSource) renderSourceLayers(source);
  renderTrace(activeEvents);
  syncScroll();
}

function syncScroll() {
  highlightPre.scrollTop = editor.scrollTop;
  highlightPre.scrollLeft = editor.scrollLeft;
  tracePre.scrollTop = editor.scrollTop;
  tracePre.scrollLeft = editor.scrollLeft;
  gutter.scrollTop = editor.scrollTop;
}
editor.addEventListener("scroll", syncScroll);

// ---------- local draft (01 §2.1: don't lose edits on navigation) -----
const DRAFT_KEY = "mml-editor-draft";
editor.addEventListener("input", () => {
  if (!state.externalMode) localStorage.setItem(DRAFT_KEY, editor.value);
  state.activeKey = "";
  renderHighlight();
  updateStale();
});

// ---------- stale trace guard (04 §6) ----------------------------------
async function updateStale() {
  const stale = state.result && editor.value !== state.compiledSource;
  $("stale-notice").hidden = !stale;
  if (stale) renderHighlight(); // clear any trace overlay immediately
  return stale;
}

// ---------- attached append files (#voice/#pcm/#@pcm) ------------------
// Files are sent as base64 with the compile request; the project path
// is the file name (subdirectory references like pcm/kick.wav need the
// source to reference the plain name for now — Phase 4 attachment model
// will carry explicit paths).
function attachedFiles() {
  return [...($("attach-input").files ?? [])];
}
$("attach-input").addEventListener("change", () => {
  const names = attachedFiles().map((f) => f.name);
  $("attach-list").textContent = names.length ? `添付: ${names.join(", ")}` : "";
});
async function fileToBase64(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) {
    bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// ---------- compile ------------------------------------------------------
async function compile() {
  const btn = $("compile-btn");
  btn.disabled = true;
  $("compile-status").textContent = "コンパイル中…";
  stopPlayback();
  try {
    const source = editor.value;
    const files = [];
    for (const f of attachedFiles()) {
      files.push({ path: f.name, contentBase64: await fileToBase64(f) });
    }
    // Logged-in preview compile requires the CSRF token (double-submit
    // cookie, same as site.js); anonymous preview sends none.
    const headers = { "content-type": "application/json" };
    const csrf = document.cookie.match(/(?:^|;\s*)mml_csrf=([^;]*)/);
    if (csrf) headers["x-csrf-token"] = decodeURIComponent(csrf[1]);
    let res = await fetch("/api/compile", {
      method: "POST",
      headers,
      body: JSON.stringify({ source, files }),
    });
    let result = await res.json().catch(() => null);
    // 202: the preview job is still queued/running in the worker
    // (app/worker deployment). Poll until it finishes instead of
    // reporting failure.
    if (res.status === 202 && result?.job?.id) {
      const jobId = result.job.id;
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        $("compile-status").textContent = "コンパイル中…（ワーカー待ち）";
        await new Promise((r) => setTimeout(r, 1000));
        res = await fetch(`/api/compile/${encodeURIComponent(jobId)}`);
        result = await res.json().catch(() => null);
        if (res.status !== 202) break;
      }
      if (res.status === 202) {
        throw new Error("コンパイルが時間内に終わりませんでした。ワーカーが動いているか確認して、もう一度試してください");
      }
    }
    if (!res.ok) {
      // Server errors are { error: { code, message } } (Phase 4) or
      // { error: "message" } (Phase 3); show the readable message,
      // never "[object Object]".
      const message =
        result?.error?.message ??
        (typeof result?.error === "string" ? result.error : null) ??
        `HTTP ${res.status}`;
      throw new Error(message);
    }
    state.result = result;
    state.compiledSource = source;
    state.activeKey = "";

    // Verify the trace belongs to exactly this source before showing it.
    const hash = await sha256Hex(source);
    const trace = result.trace && traceMatchesSource(result.trace, hash) ? result.trace : null;
    state.traceIndex = trace ? buildTraceIndex(trace) : null;
    state.partOrder = trace ? [...new Set(trace.events.map((e) => e.partId))] : [];

    $("compile-status").textContent =
      result.status === "error" ? "コンパイル失敗" :
      result.status === "warning" ? "コンパイル完了（警告あり）" : "コンパイル完了";
    renderDiagnostics(result.diagnostics);
    renderPrecision(trace);
    renderChannels(trace);
    renderExports(result);
    setupPlayer(result, trace);
    renderHighlight();
    updateStale();
  } catch (err) {
    $("compile-status").textContent = `エラー: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}
$("compile-btn").addEventListener("click", compile);

function renderDiagnostics(diagnostics) {
  const ul = $("diagnostics");
  ul.innerHTML = "";
  if (!diagnostics.length) {
    ul.innerHTML = '<li class="muted">診断はありません。</li>';
    return;
  }
  for (const d of diagnostics) {
    const li = document.createElement("li");
    li.className = `diag-${d.severity}`;
    const loc = d.sourceLocation;
    const label = loc ? `${loc.line}行${loc.column ?? "?"}列: ` : "";
    li.textContent = `[${d.severity}] ${label}${d.message}`;
    if (loc) {
      li.classList.add("diag-loc");
      li.title = "クリックで該当位置へ移動";
      li.addEventListener("click", () => jumpTo(loc.line, loc.column ?? 1));
    }
    ul.appendChild(li);
  }
}

function jumpTo(line, column) {
  const lines = editor.value.split("\n");
  let off = 0;
  for (let i = 0; i < line - 1 && i < lines.length; i++) off += lines[i].length + 1;
  const pos = off + column - 1;
  editor.focus();
  editor.setSelectionRange(pos, pos + 1);
}

function renderPrecision(trace) {
  const badge = $("precision-badge");
  const note = $("precision-note");
  if (!trace) {
    badge.hidden = true; note.hidden = true; $("macro-note").hidden = true;
    return;
  }
  badge.hidden = false;
  badge.className = `badge precision-${trace.precision}`;
  badge.textContent = `トレース精度: ${trace.precision}`;
  const notes = trace.precisionNotes ?? [];
  note.hidden = notes.length === 0;
  note.textContent = notes.length ? `精度に関する注記: ${notes.join(" / ")}` : "";
  // 04 §4/§7 condition 4: macro definition location must be disclosed.
  $("macro-note").hidden = trace.locationSemantics !== "macro-definition";
}

function renderChannels(trace) {
  const ul = $("channels");
  ul.innerHTML = "";
  if (!trace || !trace.events.length) {
    ul.innerHTML = '<li class="muted">チャンネル情報はありません。</li>';
    return;
  }
  const loopParts = new Map((trace.partLoops ?? []).map((p) => [p.partId, p]));
  for (const partId of state.partOrder) {
    const evs = trace.events.filter((e) => e.partId === partId);
    const kinds = [...new Set(evs.map((e) => e.eventKind))].join(", ");
    const loop = loopParts.get(partId);
    const li = document.createElement("li");
    li.id = `channel-${partId}`;
    li.textContent = `${partId}: ${evs.length}イベント (${kinds})` +
      (loop ? ` / 曲ループ ${(loop.startSample / trace.sampleRate).toFixed(2)}s〜${(loop.endSample / trace.sampleRate).toFixed(2)}s` : " / ループなし");
    ul.appendChild(li);
  }
}

function renderExports(result) {
  const ul = $("exports");
  ul.innerHTML = "";
  const add = (label, href, download) => {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = href; a.textContent = label;
    if (download) a.download = download;
    li.appendChild(a);
    ul.appendChild(li);
  };
  for (const a of result.artifacts) {
    add(`${a.filename} (${a.kind}, ${a.sizeBytes} bytes)`, a.url, a.filename);
  }
  const blob = URL.createObjectURL(new Blob([editor.value], { type: "text/plain" }));
  add("main.muc (ソース)", blob, "main.muc");
}

// ---------- player -------------------------------------------------------
function setupPlayer(result, trace) {
  const wav = result.artifacts.find((a) => a.kind === "wav");
  const canPlay = Boolean(wav);
  $("play-btn").disabled = !canPlay;
  $("stop-btn").disabled = !canPlay;
  $("seek").disabled = !canPlay;
  if (wav) {
    audio.src = wav.url;
    audio.volume = Number($("volume").value);
  } else {
    audio.removeAttribute("src");
  }
  // Loop toggle only when a single agreed song-loop region exists;
  // per-part differing loops cannot be reproduced by looping the WAV.
  const loopToggle = $("loop-toggle");
  const loopNote = $("loop-note");
  if (trace?.loop) {
    loopToggle.disabled = false;
    loopNote.hidden = true;
  } else {
    loopToggle.disabled = true;
    loopToggle.checked = false;
    loopNote.hidden = !trace?.partLoops?.length;
    loopNote.textContent = trace?.partLoops?.length
      ? "パートごとにループ区間が異なるため、WAV全体のループ再生は提供しません（トレース補正自体はパート別に効きます）。"
      : "";
  }
  updateTimeLabel();
}

function fmtTime(sec) {
  if (!Number.isFinite(sec)) sec = 0;
  const m = Math.floor(sec / 60), s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}
function updateTimeLabel() {
  $("time-label").textContent = `${fmtTime(audio.currentTime)} / ${fmtTime(audio.duration)}`;
  const seek = $("seek");
  if (Number.isFinite(audio.duration)) {
    seek.max = String(audio.duration);
    if (document.activeElement !== seek) seek.value = String(audio.currentTime);
  }
}

function currentActiveEvents() {
  const trace = state.result?.trace;
  if (!state.traceIndex || !trace) return [];
  if (editor.value !== state.compiledSource) return []; // stale guard
  const sample = Math.floor(audio.currentTime * trace.sampleRate);
  return activeEventsAt(state.traceIndex, sample).events;
}

function tick() {
  updateTimeLabel();
  // Song-loop: jump back at the agreed loop end, keeping overshoot.
  const trace = state.result?.trace;
  if ($("loop-toggle").checked && trace?.loop && !audio.paused) {
    const endSec = trace.loop.endSample / trace.sampleRate;
    const startSec = trace.loop.startSample / trace.sampleRate;
    if (audio.currentTime >= endSec) {
      audio.currentTime = startSec + (audio.currentTime - endSec);
    }
  }
  const active = audio.paused && audio.currentTime === 0 ? [] : currentActiveEvents();
  const key = active.map((e) => e.id).join(",");
  if (key !== state.activeKey) {
    state.activeKey = key;
    renderHighlight(active);
    const activeParts = new Set(active.map((e) => e.partId));
    for (const partId of state.partOrder) {
      const el = document.getElementById(`channel-${partId}`);
      if (el) el.classList.toggle("channel-active", activeParts.has(partId));
    }
  }
  if (!audio.paused) state.raf = requestAnimationFrame(tick);
}

$("play-btn").addEventListener("click", async () => {
  if (audio.paused) {
    await audio.play(); // user gesture: satisfies AudioContext policy
    $("play-btn").textContent = "一時停止";
    cancelAnimationFrame(state.raf);
    state.raf = requestAnimationFrame(tick);
  } else {
    audio.pause();
    $("play-btn").textContent = "再生";
    tick();
  }
});
function stopPlayback() {
  audio.pause();
  audio.currentTime = 0;
  $("play-btn").textContent = "再生";
  state.activeKey = "";
  renderHighlight(); // 04 §6: clear highlight on stop
  updateTimeLabel();
}
$("stop-btn").addEventListener("click", stopPlayback);
audio.addEventListener("ended", () => {
  $("play-btn").textContent = "再生";
  state.activeKey = "";
  renderHighlight();
  updateTimeLabel();
});
audio.addEventListener("loadedmetadata", updateTimeLabel);
$("seek").addEventListener("input", (e) => {
  audio.currentTime = Number(e.target.value);
  state.activeKey = "";
  tick(); // seek: immediate highlight update (04 §6)
});
$("volume").addEventListener("input", (e) => { audio.volume = Number(e.target.value); });

// ---------- samples & init ----------------------------------------------
async function init() {
  try {
    const caps = await (await fetch("/api/capabilities")).json();
    $("backend-info").textContent =
      `backend: ${caps.backend.id} ${caps.backend.version} / trace: ${caps.capabilities.trace.precision}`;
  } catch { /* backend info is decorative */ }

  const select = $("sample-select");
  try {
    const { samples } = await (await fetch("/api/samples")).json();
    for (const name of samples) {
      const opt = document.createElement("option");
      opt.value = name; opt.textContent = name;
      select.appendChild(opt);
    }
  } catch { /* samples optional */ }
  select.addEventListener("change", async () => {
    if (!select.value || state.externalMode) return;
    const { source } = await (await fetch(`/api/samples/${encodeURIComponent(select.value)}`)).json();
    if (state.externalMode) return; // a work/draft view took over meanwhile
    editor.value = source.replace(/\r\n/g, "\n");
    localStorage.setItem(DRAFT_KEY, editor.value);
    state.activeKey = "";
    renderHighlight();
    updateStale();
  });

  if (state.externalMode) return; // work/draft view already loaded a source
  const draft = localStorage.getItem(DRAFT_KEY);
  if (draft) {
    editor.value = draft;
  } else if (select.options.length > 1) {
    select.value = select.options[1].value;
    select.dispatchEvent(new Event("change"));
    return;
  }
  renderHighlight();
}
// ---------- Phase 4 integration (site.js) -------------------------------
// site.js moves #editor-wrap/#player-section into the work and draft
// views and drives them through this surface, so playback + trace
// highlighting reuse the exact Phase 3 / T0 rendering above.
function clearPlayback() {
  stopPlayback();
  state.result = null;
  state.traceIndex = null;
  state.compiledSource = null;
  state.partOrder = [];
  state.activeKey = "";
  setupPlayer({ artifacts: [] }, null);
  renderPrecision(null);
  renderChannels(null);
  $("stale-notice").hidden = true;
  $("compile-status").textContent = "";
}

globalThis.__mmlEditor = {
  getSource: () => editor.value,
  getAttachedFiles: () => attachedFiles(),
  jumpTo,
  renderDiagnostics,
  stopPlayback,
  isExternal: () => state.externalMode,

  /** Load a server draft for editing (does not touch localStorage). */
  loadDraftSource(source) {
    state.externalMode = true;
    editor.readOnly = false;
    clearPlayback();
    editor.value = source.replace(/\r\n/g, "\n");
    state.activeKey = "";
    renderHighlight();
  },

  /**
   * Load a published version for viewing/playback. The trace is only
   * applied when its sourceHash matches the version's sourceHash
   * (hash of the decoded source as compiled); a mismatch is reported
   * to the caller and no highlight is shown (04 §6, never relabel).
   * Returns true when the trace was applied.
   */
  loadPublished({ source, trace, expectedSourceHash, audioUrl }) {
    state.externalMode = true;
    editor.readOnly = true;
    stopPlayback();
    editor.value = source.replace(/\r\n/g, "\n");
    const traceOk = Boolean(
      trace && expectedSourceHash && trace.sourceHash === expectedSourceHash,
    );
    const appliedTrace = traceOk ? trace : null;
    state.result = {
      trace: appliedTrace,
      artifacts: audioUrl ? [{ kind: "wav", url: audioUrl }] : [],
    };
    state.compiledSource = editor.value;
    state.traceIndex = appliedTrace ? buildTraceIndex(appliedTrace) : null;
    state.partOrder = appliedTrace
      ? [...new Set(appliedTrace.events.map((e) => e.partId))]
      : [];
    state.activeKey = "";
    renderPrecision(appliedTrace);
    renderChannels(appliedTrace);
    setupPlayer(state.result, appliedTrace);
    $("stale-notice").hidden = true;
    renderHighlight();
    return traceOk;
  },

  /** Back to the standalone editor: restore the Phase 3 local draft. */
  restoreLocalEditor() {
    const wasExternal = state.externalMode;
    state.externalMode = false;
    editor.readOnly = false;
    if (wasExternal) {
      clearPlayback();
      editor.value = localStorage.getItem(DRAFT_KEY) ?? "";
      state.activeKey = "";
      renderHighlight();
    }
  },
};

init();

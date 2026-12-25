/**
 * MUCOM88 input normalization and pre-diagnostics (Phase 1).
 *
 * Measured pitfalls handled here (docs/PHASE0_VERIFICATION.md §4/§7):
 *  - LF-only .muc silently compiles to an empty MUB -> force CRLF.
 *  - Compiler interprets source as Shift_JIS -> encode UTF-8 input to
 *    Shift_JIS; unencodable characters become diagnostics, never dropped.
 *  - Loop repeat `]0` and `]256` both serialize rep byte 0 (ambiguous)
 *    -> diagnose at input stage instead of guessing during expansion.
 */
import type { Diagnostic } from "../../../packages/backend-contract/src/index.ts";

/** Normalize all line endings to CRLF (mucomDotNET splits on "\r\n"). */
export function toCrlf(source: string): string {
  return source.replace(/\r\n|\r|\n/g, "\r\n");
}

let sjisEncodeMap: Map<string, number[]> | null = null;

function buildSjisEncodeMap(): Map<string, number[]> {
  // Reverse-map Shift_JIS decoding (available via TextDecoder/ICU) to get
  // an encoder without adding a dependency. First mapping wins.
  const decoder = new TextDecoder("shift_jis", { fatal: true });
  const map = new Map<string, number[]>();
  for (let b = 0x00; b <= 0x7f; b++) {
    map.set(String.fromCharCode(b), [b]);
  }
  // Halfwidth katakana 0xA1-0xDF.
  for (let b = 0xa1; b <= 0xdf; b++) {
    try {
      const ch = decoder.decode(new Uint8Array([b]));
      if (ch.length === 1 && !map.has(ch)) map.set(ch, [b]);
    } catch { /* unmapped */ }
  }
  for (let lead = 0x81; lead <= 0xfc; lead++) {
    if (lead > 0x9f && lead < 0xe0) continue;
    for (let trail = 0x40; trail <= 0xfc; trail++) {
      if (trail === 0x7f) continue;
      try {
        const ch = decoder.decode(new Uint8Array([lead, trail]));
        if (ch.length === 1 && !map.has(ch)) map.set(ch, [lead, trail]);
      } catch { /* unmapped */ }
    }
  }
  return map;
}

export interface SjisEncodeResult {
  bytes: Uint8Array;
  diagnostics: Diagnostic[];
}

/** Encode a JS string to Shift_JIS bytes. Unencodable chars are errors
 *  with source locations (line/column in the CRLF-normalized source). */
export function encodeShiftJis(source: string, file = "main.muc"): SjisEncodeResult {
  if (!sjisEncodeMap) sjisEncodeMap = buildSjisEncodeMap();
  const out: number[] = [];
  const diagnostics: Diagnostic[] = [];
  let line = 1;
  let column = 1;
  for (const ch of source) {
    const bytes = sjisEncodeMap.get(ch);
    if (bytes) {
      out.push(...bytes);
    } else {
      diagnostics.push({
        severity: "error",
        code: "unencodable-character",
        message: `Character U+${ch.codePointAt(0)!.toString(16).toUpperCase()} cannot be encoded in Shift_JIS`,
        sourceLocation: { file, line, column },
      });
      out.push(0x3f); // '?' placeholder; compile is aborted on error anyway
    }
    if (ch === "\n") { line++; column = 1; } else if (ch !== "\r") { column++; }
  }
  return { bytes: new Uint8Array(out), diagnostics };
}

/** Decode Shift_JIS bytes (for callers/tests holding raw .muc files). */
export function decodeShiftJis(bytes: Uint8Array): string {
  return new TextDecoder("shift_jis").decode(bytes);
}

/**
 * Scan for ambiguous loop repeats `]0` / `]256+` (rep byte wraps to 0).
 * Comments (`;` to end of line) are skipped approximately; this is an
 * input diagnostic, not a full parse.
 */
export function scanLoopRepeats(source: string, file = "main.muc"): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const lines = source.split(/\r\n|\r|\n/);
  lines.forEach((rawLine, idx) => {
    const line = rawLine.split(";")[0];
    const re = /\]\s*(\d+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const rep = Number(m[1]);
      if (rep === 0 || rep >= 256) {
        diagnostics.push({
          severity: "error",
          code: "ambiguous-loop-repeat",
          message: `Loop repeat ]${rep} is ambiguous in mucomDotNET (rep byte wraps to 0); use 1-255`,
          sourceLocation: { file, line: idx + 1, column: m.index + 1 },
        });
      }
    }
  });
  return diagnostics;
}

/** Normalize an append-file reference as written in a .muc tag to the
 *  project-relative path used for attachments: backslashes become
 *  slashes (upstream samples write `.\pcm\Kick1.wav`, which does not
 *  resolve on Linux otherwise — measured 2026-12-22), a leading `./`
 *  is dropped, and surrounding quotes are stripped. */
export function normalizeAppendPath(name: string): string {
  let n = name.trim();
  if (n.length >= 2 && n.startsWith('"') && n.endsWith('"')) n = n.slice(1, -1).trim();
  n = n.replace(/\\/g, "/");
  while (n.startsWith("./")) n = n.slice(2);
  return n;
}

/** Explicitly named append files from #voice / #pcm* / #artwork tags and
 *  #@pcm* sample definitions (`#@pcm 1 , name , file.wav , 100`, where
 *  the third comma field is the WAV file). Default files (voice.dat,
 *  mucompcm*.bin) are optional and excluded. Returned paths are
 *  normalized with normalizeAppendPath so they can be matched against
 *  attached project paths.
 *
 *  Measured pitfall: without the #@pcm* case, a missing sample WAV
 *  compiled silently to a silent ADPCM part with no diagnostic. */
export function explicitAppendFiles(source: string): string[] {
  const names: string[] = [];
  const re = /^#\s*(voice|pcm\w*|artwork)\s+("([^"]+)"|(\S+))/gim;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const name = normalizeAppendPath(m[3] ?? m[4] ?? "");
    if (name) names.push(name);
  }
  const atRe = /^#\s*@pcm\w*\s+(.+)$/gim;
  while ((m = atRe.exec(source)) !== null) {
    const fields = m[1].split(",");
    if (fields.length >= 3) {
      const name = normalizeAppendPath(fields[2]);
      if (name) names.push(name);
    }
  }
  return names;
}

/** Validate a project-relative file path (docs/03 §4, 06 §3). */
export function validateProjectPath(path: string): string | null {
  if (!path || path.includes("\0")) return "empty or NUL-containing path";
  if (path.startsWith("/") || path.startsWith("\\")) return "absolute path";
  if (/^[A-Za-z]:/.test(path)) return "drive letter";
  const parts = path.split(/[\\/]/);
  if (parts.some((p) => p === "..")) return "path traversal (..)";
  if (parts.some((p) => p === "")) return "empty path segment";
  return null;
}

/**
 * Scan for features this backend has not measured and does not declare
 * in capabilities (docs/PHASE0_VERIFICATION.md §9.3): second chip /
 * OPNB ADPCM-A/B (`#pcm_2nd` and later, V/k/v parts) and `#artwork`
 * display. These must not compile silently as if supported (spec 01:
 * never ignore an unsupported feature and report success), so each hit
 * is a warning diagnostic; the caller also downgrades trace precision
 * to "approximate" because part->chip mapping is unverified there.
 * Comments (`;` to end of line) are skipped approximately, as in
 * scanLoopRepeats. `#artwork` attachments are still resolved (missing
 * files remain missing-dependency errors); only display is unsupported.
 */
export function scanUnsupportedFeatures(source: string, file = "main.muc"): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const lines = source.split(/\r\n|\r|\n/);
  lines.forEach((rawLine, idx) => {
    const line = rawLine.split(";")[0];
    const tag = line.match(/^#\s*(@?pcm_2nd\w*|artwork)\b/i);
    if (tag) {
      const isArtwork = /^artwork$/i.test(tag[1]);
      diagnostics.push({
        severity: "warning",
        code: "unsupported-feature",
        message: isArtwork
          ? "#artwork is not supported for display; the attached file is resolved but not shown or reflected in artifacts"
          : `#${tag[1]} (second chip / OPNB ADPCM) is not measured or declared by this backend; playback and trace may be incorrect`,
        sourceLocation: { file, line: idx + 1, column: 1 },
      });
      return;
    }
    const part = line.match(/^([Vkv])\s/);
    if (part) {
      diagnostics.push({
        severity: "warning",
        code: "unsupported-feature",
        message: `Part ${part[1]} (second chip / OPNB) is not measured or declared by this backend; playback and trace may be incorrect`,
        sourceLocation: { file, line: idx + 1, column: 1 },
      });
    }
  });
  return diagnostics;
}

// Generate the self-made attachment fixtures for corpus 10/11
// (#voice / #pcm / #@pcm measurement, docs/PHASE0_VERIFICATION.md §9).
// Run: node tests/corpus/gen-attachments.mjs
// All data is synthesized here; no third-party material.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));

// --- 10-voice.dat -------------------------------------------------------
// MUCOM88 FM voice bank: 32 bytes per voice, @n reads record n.
// Record layout (measured): byte 0 unused, bytes 1..25 parameters
// (6 groups x 4 operators in op1,op3,op2,op4 order: DT/MUL, TL, KS/AR,
// AM/DR, DT2/SR, SL/RR, then FB/ALG), bytes 26..31 name (6 chars,
// space padded; name search starts at record 1, so @0 is unnamed).
function voiceRecord({ mul = 1, tl = 0, ar = 31, alg = 7, name = "" }) {
  const b = Buffer.alloc(32);
  for (let g = 0; g < 4; g++) {
    b[1 + g] = mul;        // DT=0 / MUL
    b[5 + g] = tl;         // TL
    b[9 + g] = ar;         // KS=0 / AR
    b[13 + g] = 0;         // AM=0 / DR
    b[17 + g] = 0;         // DT2=0 / SR
    b[21 + g] = 0x0f;      // SL=0 / RR=15
  }
  b[25] = alg;             // FB=0 / ALG
  b.write(name.padEnd(6).slice(0, 6), 26, "ascii");
  return b;
}
writeFileSync(join(dir, "10-voice.dat"), Buffer.concat([
  voiceRecord({ name: "AAA" }),                 // @0 (name unreachable)
  voiceRecord({ mul: 1, name: "BBB" }),         // @1 / @"BBB"
  voiceRecord({ mul: 3, name: "CCC" }),         // @2 / @"CCC" (different timbre)
  voiceRecord({ ar: 0, name: "MUTE" }),         // @3 silent (AR=0)
]));

// --- 11-kick.wav / 11-snare.wav -----------------------------------------
// #@pcm samples: mono 16-bit signed WAV (8000 Hz here). Decaying sine
// bursts synthesized from scratch.
function wavBurst(freq, seconds = 0.25, sampleRate = 8000) {
  const n = Math.floor(seconds * sampleRate);
  const data = Buffer.alloc(44 + n * 2);
  data.write("RIFF", 0); data.writeUInt32LE(36 + n * 2, 4);
  data.write("WAVEfmt ", 8); data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(sampleRate, 24); data.writeUInt32LE(sampleRate * 2, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write("data", 36); data.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.round(20000 * Math.sin(2 * Math.PI * freq * i / sampleRate) *
      Math.exp(-i / (sampleRate * 0.08)));
    data.writeInt16LE(v, 44 + i * 2);
  }
  return data;
}
writeFileSync(join(dir, "11-kick.wav"), wavBurst(120));
writeFileSync(join(dir, "11-snare.wav"), wavBurst(1800));

// --- 11-packed.bin ------------------------------------------------------
// #pcm packed ADPCM data (mucom88 format): 32 header entries x 32 bytes
// (name 16, dummy 10, volume u16le, start addr u16le, end addr u16le),
// then ADPCM-B nibble data. Entry 0 is selected by @1 on the K part.
// The nibble stream is a synthetic decaying oscillation (alternating
// +7/-7 steps with decreasing magnitude), not an encoded recording.
function packedPcm() {
  const nibbles = [];
  for (let i = 0; i < 2000; i++) {
    const mag = Math.max(0, 7 - Math.floor(i / 300));
    const sign = Math.floor(i / 16) % 2 === 0 ? 0 : 8;
    nibbles.push(sign | mag);
  }
  const data = Buffer.alloc(nibbles.length / 2);
  for (let i = 0; i < data.length; i++) {
    data[i] = (nibbles[i * 2] << 4) | nibbles[i * 2 + 1];
  }
  const header = Buffer.alloc(32 * 32);
  header.write("synth", 0, "ascii");
  header.writeUInt16LE(100, 26);          // volume
  header.writeUInt16LE(0, 28);            // start address
  header.writeUInt16LE(data.length, 30);  // end address (length)
  return Buffer.concat([header, data]);
}
writeFileSync(join(dir, "11-packed.bin"), packedPcm());

// --- 03-sjis.muc --------------------------------------------------------
// Shift_JIS source fixture (title テスト曲). Generated because the raw
// Shift_JIS bytes cannot be carried faithfully as text in some tooling.
writeFileSync(join(dir, "03-sjis.muc"), Buffer.concat([
  Buffer.from("#title ", "ascii"),
  Buffer.from([0x83, 0x65, 0x83, 0x58, 0x83, 0x67, 0x8b, 0xc8]),
  Buffer.from("\r\n#driver mucomDotNET\r\nA C192 T120 o4 l4 cdef\r\n", "ascii"),
]));

console.log("generated 03-sjis.muc, 10-voice.dat, 11-kick.wav, 11-snare.wav, 11-packed.bin");

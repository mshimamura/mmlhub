# テストコーパス (自作のみ)

第三者の著作物は含めない (08_TEST_AND_ACCEPTANCE.md §3)。
生成物 (.mub/.vgm/.wav) は保存せず、検証時に生成する。
.muc は CRLF 改行であること (LFのみだと mucomDotNET が空MUBを成功扱いにする。
docs/PHASE0_VERIFICATION.md §4)。

| ファイル | 目的 | 期待結果 (2026-12-22実測) |
|---|---|---|
| 01-minimal.muc | FM+SSG最小曲 | A:384 / D:192クロック、.mub生成、VGM/WAV生成可 |
| 02-error.muc | コンパイルエラー診断 | row:3 col:16 のエラー、.mub生成されず、終了コード0 |
| 03-sjis.muc | Shift_JIS入力 | A:192クロック、.mub生成 |
| 04-trace-probe.muc | トレース素データ (マクロ/有限ループ/曲ループ/SSG/リズム/休符) | Note/Rest/Instrument/Volume datumに row/col/length/part/ch。マクロは定義位置、有限ループは未展開 |
| 05-loop-finite.muc | 有限ループ/ネスト/脱出`/` | A:384 B:528 C:432クロック。展開総クロック一致 (tests/trace-expand.test.mjs) |
| 06-loop-song.muc | 曲ループ`L` (パート別位置・Lなし混在) | A:384/loop288 B:144/loop0 D:240/loop240 |
| 07-loop-macro.muc | マクロ内ループ/ループ内マクロ呼出/回数省略`[]`/`[fg]1` | A:768 B:384。マクロ音符は定義行を指す |
| 08-tempo-change.muc | テンポ変更 T120→T60→T240 | A:288 B:192。トレース音符開始がVGMキーオン位置と完全一致、source-accurate |
| 09-loop-tempo.muc | 曲ループ+ループ内テンポ変更 (ループ先頭でT120へリセット) | A:288/loop192 B:192/loop0 D:288/loop192。全体ループ区間一致、2周目同期検証 |
| 10-voice-file.muc + 10-voice.dat | #voice外部音色 (@1 / @"CCC") | コンパイル・発音・source-accurate。AR=0レコード(@3)は無音、MUL差分で波形変化 (tests/attachments.test.mjs) |
| 11-adpcm.muc + 11-kick.wav/11-snare.wav/11-packed.bin | #@pcm WAV / #pcm packed、Kパート有限+曲ループ | adpcmイベント5件 (pcmNumber 1,2,1,2,1)、source-accurate。添付は gen-attachments.mjs で合成 |

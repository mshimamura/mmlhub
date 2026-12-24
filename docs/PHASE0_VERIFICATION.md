# Phase 0 / Task 0.1 実現可能性検証レポート

実施日: 2026-12-22
対象: mucomDotNET `f0403762a37028c77afe23193bd674d7bf6efaf7`
(github.com/kuma4649/mucomDotNET、2026-01-17、TAG213、GPL-3.0 LICENSE.txt原文確認済)
環境: Linux (本VM)、.NET SDK 8.0.428 を `.tools/dotnet` に隔離インストール。
mucomDotNET は既存クローン (workspace/mml-counterstrike/mucomDotNET、同一リビジョン) から
`.tools/mucomDotNET` へ隔離コピーしてビルド・実行した。本リポジトリへは同梱していない。

> **後日更新（2026-12-22）**: 本レポート中の「musicDriverInterface.dll /
> MDSound.dll はライセンス未確認」という前提は、作者回答
> （kuma4649/mucomDotNET Issue #21）で解消済み
> （musicDriverInterface.dll=MIT、MDSound.dll=GPL-3.0）。
> ただしGPL依存のバイナリ配布時の対応ソース提供方法は未確定であり、
> 同梱・再配布の保留はその範囲で継続する（`RIGHTS_STATUS_REVIEW.md`）。
> 以下の本文は検証時点の記録として保持する。

## 1. 結論

- **Linuxビルド・実行: 成功**。Console (.muc→.mub)、Vgm (.mub→.vgm)、
  Wav (.mub→.wav) の3経路すべてが Linux 上で動作した。
- **トレース: コンパイラ無改造で実現可能**。`Compiler.Compile(Stream, callback)` が返す
  `MmlDatum[]` の各要素が `type` (Note/Rest/Instrument/Volume等)、`args`、
  `linePos` (row/col/length/part/chip/ch) を保持しており、音符・休符・リズム・SSG の
  ソース位置が実測で正しく取れた。先行調査の「ソース位置APIなし」は
  「MUB/CLI出力には無い」という意味では正しいが、ライブラリAPI経由では取得できる。
- **ライセンスのブロッカー**: `musicDriverInterface.dll` と `MDSound.dll` は
  バイナリのみで単体ライセンス未確認。同梱・再配布は保留 (THIRD_PARTY_NOTICES.md)。
  特に musicDriverInterface は Compiler/Driver の中核参照のため、
  本番形態の決定前に作者確認または代替 (インターフェース再実装等) の検討が必須。

## 2. 検証結果 (実測)

テストコーパス: `tests/corpus/` (すべて自作。生成物 .mub/.vgm/.wav は保存していない)

| # | 項目 | 結果 |
|---|---|---|
| Gate A | Linuxで.NETビルド | 成功。対象 net6.0、SDK 8.0.428。警告 NETSDK1138 (net6.0サポート終了) と未使用変数1件のみ |
| Gate A | CLI実行 | 成功。net6ランタイム不在のため `DOTNET_ROLL_FORWARD=LatestMajor` で .NET 8 上で実行 |
| Gate A | Shift_JIS入力 | 成功 (`03-sjis.muc`、A:192クロック)。タイトル等の日本語も処理可 |
| Gate B | 最小.muc→.mub | 成功 (`01-minimal.muc`、A:384 / D:192クロック、.mub 312バイト) |
| Gate B | エラー行・列 | 取得可。`[ERROR] [row:12 column:22]...` 形式。ただし**終了コードはエラー時も0**、.mubは生成されない |
| Gate C | .mub→.vgm | 成功。VGM 1.71、YM2608クロック7987200、totalSamples 190512 (44100Hz) |
| Gate C | .mub→.wav | 成功 (MDSound.dll、マネージドDLLのためLinuxでも動作)。55467Hz/16bit/2ch、最大振幅7718で無音でないことを確認。**ライセンス未確認のため本番採用は不可** |
| Gate D | トレース素データ | 取得可 (§3)。FM/SSG/リズム/休符/マクロ/有限ループで実測 |

未実施: #voice/#pcm付随ファイル解決の実測、ADPCM発音イベント、巨大入力・無限処理、
外部プレイヤーとの音質比較、2台目/OPNB/OPMパート、net8.0リターゲット。

## 3. トレース用イベントの実測と設計案

プローブ (`.tools/probe`、Compilerをライブラリ参照し `MmlDatum[]` をダンプ) の結果:

- `Note args=[pitch, clock]` 例: `args=[48,48] row:10 col:26 length:1 part:FM chip:YM2608 ch:0`
  (pitch 48 = o4c、clock 48 = C192の4分音符)。列位置は実ソースと一致した。
- SSG は `part:SSG ch:30`、リズムは `part:RHYTHM ch:60` (ch = CHIP_CH*10+page)。
  リズム音符の pitch は 80 固定で、直前の `Instrument args=[0,13]` 等が楽器を区別する。
- `Rest args=[clock]` も row/col/length を持つ。
- **マクロ** (`# *0{cde}` を `*0` で呼出): 音符の位置は**定義位置** (row:9) を指し、
  `aliesName/aliesDepth` は空で呼出位置は保持されない。
  → 仕様04 §4 の SourceOrigin は definitionLocation のみ取得可。
  invocationLocation が必要ならコンパイラ改造か、呼出箇所の別途走査が要る。
  UI標準表示を定義位置にするかは形式別決定として記録する (ADR-0004)。
- **有限ループ** `[fg]2`: datum列には f,g が1回だけ現れ、ループはドライバコマンドとして
  埋め込まれる (型付きdatumには現れない)。→ トレース生成側でループコマンドを解釈して
  イベントを展開する必要がある。MUBバイト列の解釈か、コンパイラ側での展開記録が要る。
- **曲ループ** `L`: 同様にコマンド埋め込み。TraceDocument にはループ区間
  (loopStartSample/loopEndSample) を持たせ、再生側で周回補正する方式を推奨 (04 §5.3)。
- 時刻変換: datumの clock はパート内累積で求まるが、サンプル時刻への変換は
  テンポ/TimerB履歴に依存する。Vgm経路がドライバの WaitSend コールバックで
  実時刻 (44100Hzサンプル) を得ているのと同方式で、Driverを回して
  「クロック境界→サンプル位置」対応表を作り、イベントと突き合わせるのが確実。
  単純BPM換算はしない (04 §5.1)。

設計案 (Phase 2):
1. worker内の .NET ラッパーが Compiler.Compile を呼び、MmlDatum[] から
   型付きイベント (part/ch/pitch/clock長/row/col/length) を抽出する。
2. 同時に Driver を WaitSend 記録付きで実行し、VGM生成と同一経路で
   サンプル時刻対応表を得る (VGM成果物とトレースの時刻系を一致させる)。
3. 有限ループ展開と曲ループ区間の扱いは、まず「ループコマンド位置の特定」を
   小さく検証してから確定する。展開できない範囲は precision を下げて申告し、
   近似を source-accurate と表示しない。

## 4. Adapter実装上の必須注意 (実測で判明)

1. **改行はCRLF必須**。`StoreBasicSource` (compiler.cs:470) が `"\r\n"` で分割するため、
   LFのみの .muc は**エラーにならず総クロック0の空MUBが成功扱い**で生成される。
   → Adapterは入力をCRLFへ正規化し、かつ totalCount>0 等の成果物検査を行う。
2. **終了コードは成功判定に使えない**。コンパイルエラー時も exit 0。
   → 成果物の存在・サイズ・CompilerInfo.errorList で判定する (03 §9の裏付け)。
3. ソースはShift_JIS前提で解釈される (`GetStringFromSjisArray`)。
   UTF-8日本語タイトル等は化ける可能性がある。→ 変換層で UTF-8→Shift_JIS 変換し、
   変換不能文字は診断として返す。列位置は変換後の行内位置と元ソース位置の対応に注意
   (ASCII範囲では一致。日本語を含む行の列は要検証)。
4. 付随ファイルは `appendFileReaderCallback` で解決される設計。
   voice.dat / mucompcm.bin 等が無い場合は null を返してもコンパイルは進んだ
   (最小曲で確認)。不足を黙って無視しないため、Adapter側で事前検出する。
5. WAVのサンプルレートは55467Hz (OPNA系)。ブラウザ再生・トレース同期では
   成果物ごとの sampleRate を TraceDocument に明記する。

## 5. 依存DLLとライセンス

- `musicDriverInterface.dll` (Common_NET5/, lib/): Compiler/Driver/Common/Vgm/Wav
  全プロジェクトが参照。MmlDatum/LinePos/CompilerInfo 等の中核型を含む。
  単体ライセンス文書なし、ソースなし。**未確認のため同梱・再配布禁止**。
- `MDSound.dll` (Wav_NET5/): WAV生成のみが依存。マネージドDLLでLinux動作は確認。
  ライセンス未確認。**本番同梱禁止**。WAV経路は代替 (ymfm等) 検討か作者確認が前提。
- Player64/lib 配下の RealChipCtlWrap/c86ctl/scci/fmgenmodule は実機・プレイヤー用で、
  サーバー経路では不要。採用対象外。
- mucomDotNET本体はGPL-3.0。サーバー実行のみか、改変・配布を伴うかで義務が変わる。
  法的断定はせず、配布形態決定時に整理する (07 §3)。

## 6. 残課題

- musicDriverInterface.dll / MDSound.dll のライセンス作者確認 (最優先ブロッカー)
- 有限ループ・曲ループのトレース展開方法の小検証
- #voice/#pcm 付随ファイル、ADPCMイベントの実測
- net8.0リターゲット可否 (net6.0はサポート終了)
- 日本語を含む行での列位置 (Shift_JIS変換後) の検証

## 7. ループ展開の小検証 (2026-12-22 追記)

コーパス `tests/corpus/05-loop-finite.muc` / `06-loop-song.muc` /
`07-loop-macro.muc` (自作、CRLF) と、全datumをJSONダンプする
`.tools/probe-loop` で実測した。展開プロトタイプは
`packages/trace/src/expand-mucom.ts`、検証は `tests/trace-expand.test.mjs`
(フィクスチャ `tests/fixtures/*.datums.json`)。

### 7.1 datum表現 (実測)

| 構文 | datum表現 | linePos |
|---|---|---|
| `[` ループ開始 | unknown `dat=0xf5` + offset16 (2byte) | なし |
| `]n` ループ終了 | unknown `dat=0xf6` + rep, rep, offset16 | なし |
| `/` ループ脱出 | unknown `dat=0xfe` + offset16 | なし |
| `L` 曲ループ | **datumなし**。`CompilerInfo.loopCount[part]` がループ長クロック | — |
| 音符/休符 | Note `args=[pitch,clock]` / Rest `args=[clock]` (Restのpartは空文字) | あり |

- 有限ループ内の音符は1回だけ現れる。展開はトレース生成側の仕事で、
  上記バイト列の解釈だけで足りる (コンパイラ改造不要)。
- typed datumの後続オペランド: Note/Instrument/Volumeは unknown 1個、
  Restは0個 (実測範囲)。未実測のtypedコマンド型は精度を下げて申告する。
- 回数省略 `[]` は DotNetドライバでは rep=2。`[fg]1` は rep=1。
- **rep=0 は曖昧**: `]0` でも `]256` でも repバイトは0になる。
  `]0` の totalCount は `[cd]0 e` で48 (=eのみ) と実演奏と一致しない疑いがあり、
  `]256` は totalCount 12336 (=256回分) だがバイトは0。
  → 展開側は rep=0 を推測で展開せずエラーとして精度を下げる。
  Adapterは入力段階で `]0` / `]256` 以上を診断するのが望ましい。
- エラー系はコンパイラが診断を返す: 対応しない `]` / `[` なしの `/` /
  1ループ内2個目の `/` / ネスト17段 (>16) / 閉じ忘れ `[`。
  いずれも errorList に row/col 付きで入り、totalCount は空になる。
- `L` を2回書くと後の `L` が有効 (loopCount は最後のL以降の長さ)。
  エラーにはならない。
- マクロ内ループ・ループ内マクロ呼出とも、ループバイト列は通常どおり
  現れ、音符位置はマクロ定義位置を指す (§3の制約どおり)。

### 7.2 展開プロトタイプとクロック一致 (実測)

- 05: 展開後パート総クロック A384 / B528 / C432 が
  CompilerInfo.totalCount と完全一致。脱出 `/` は最終周のみ
  `/` 以後を飛ばす展開で一致 ([cd/e]3 = cde cde cd)。
- 06: 曲ループ開始クロック = totalCount - loopCount
  (A: 384-288=96 = イントロ2音分、D: 240-240=0)。Lなしパートは loopCount=0。
- 07: A768 / B384 一致。マクロ音符は定義行 (row9) を指し続ける。
- VGM長との一致: T120/C192 では1クロック=496.125サンプル
  (TimerB周期11.25ms、44100Hz)。05の最大パート528クロック×496.125
  = 261954 = VGM totalSamples。06は `-L=1` で 384×496.125=190512、
  曲ループ1周追加ごとに +142884 (=288×496.125、Aのループ長)。
  なおVGM生成の既定は曲ループ2周を展開し、VGMヘッダの
  loopOffset/loopSamples は0 (ループポイントは書かれない)。
- 未実施: rep=0 の実ドライバ演奏回数、ADPCM/リズムのループ内イベント、
  2台目チップ/ページ跨ぎパートの totalCount 対応付け、
  テンポ変更を含む曲でのクロック→サンプル変換 (Driver Wait記録方式は未実装)。

### 7.3 設計への反映

- 曲ループはイベントを無限展開せず、パート別ループ区間
  (startClock/endClock) + 再生クロック補正で扱う (04 §5.3)。
  パート間で区間が一致しない場合は単一の全体ループ区間を作らない。
- source-accurate 申告条件を 04 §7 と ADR-0004 に明記した。

## 8. Driver tickタイミング (Phase 2実測、2026-12-22)

- Driver `Rendering()` 1回=1サンプル (44100Hz)。タイマー割込み時に
  `PL_SND()` が全パート1クロック分を処理し、先頭の `updateTimer()` が
  タイマー制御レジスタペア (0x38/0x3a等) を書く。これをtick目印として
  sidecarがtickサンプル列を記録する (ADR-0007)。
- tick数 = 最大パート総クロック+1。tick[k] = クロックkの開始サンプル。
  tick[max]+1 = 単一パスVGM totalSamples (01: 190512、05: 261954、
  08テンポ変更: 162423 で一致)。
- 08 (T120→T60→T240): トレース音符開始サンプルがVGMキーオン
  (reg 0x28) 位置と完全一致。区間長はT120約23814 / T60約44575 /
  T240約12823サンプル (TimerB量子化を含む実タイミング)。
- 06 (曲ループ、パート別長): 2周レンダリングでtick数673
  (=384+288+1)。パート別ループ区間で補正し、全体区間は捏造しない。
- 09 (ループ内テンポ変更+先頭リセット): 2周目の区間長が1周目と一致し
  source-accurate。逆にテンポ持ち越しで2周目の長さが変わる曲は
  approximateへ低下することを確認した。
- 未実測typed datum (Pan) を含む曲は approximate + 理由診断になる。
- 未実施: ADPCMイベントのtick対応、2台目チップ/ページ跨ぎ、
  日本語行の列位置、WAV (55467Hz) 実測との直接照合
  (トレースは44100Hz基準、プレイヤー側で時刻換算)。

## 9. #voice / #pcm / ADPCM 実測 (2026-12-22 追記)

自作フィクスチャ (tests/corpus/gen-attachments.mjs で合成生成、
10-voice-file.muc / 11-adpcm.muc) と tests/attachments.test.mjs で実測。

### 9.1 #voice (外部FM音色ファイル)

- 形式はバイナリ。32バイト/音色で `@n` はレコードnを読む
  (byte0未使用、1..25パラメータ = DT/MUL・TL・KS/AR・AM/DR・DT2/SR・
  SL/RR の6群×4オペレータ (op1,op3,op2,op4順) + FB/ALG、
  26..31は6文字の音色名・空白埋め)。
- 名前指定 `@"BBB"` はレコード1から検索するため、レコード0 (@0) は
  名前では引けない (実測)。名前が無い場合は row/col 付きエラー。
- 音色が実際に反映されることを差分で確認: AR=0のレコードは無音
  (WAV RMS=0)、MUL違いは波形ハッシュが変わる。キャリアTLは
  ボリューム指定で上書きされるため、TL差分だけでは音量差にならない。
- 参照解決: サブディレクトリ・引用符付き・バックスラッシュ区切り
  (`sub\v.dat`)・デフォルト `voice.dat` のいずれも解決する
  (バックスラッシュはsidecar/Adapter側で `/` へ正規化してから解決。
  正規化前はLinuxで無言で解決失敗していた)。
- 明示参照ファイルが未添付なら missing-dependency 診断。
  デフォルト voice.dat が無く @n を使う場合はコンパイルエラー
  (無言の無音にはならない)。ファイルが短くレコード範囲外を読むと
  上流が例外を出し、row/colなしのコンパイルエラーになる。

### 9.2 #@pcm (WAVサンプル) / #pcm (packed) とADPCMパート

- `#@pcm 番号 , 名前 , file.wav , 音量` でWAV (mono 8bit unsigned /
  16bit signed、8000Hzで実測) をADPCM-Bへエンコードして埋め込む。
  Kパートで `@番号` + 音符で発音。`#pcm packed.bin` は
  32エントリ×32バイトヘッダ (名前16/ダミー10/音量/開始/終了アドレス)
  + ADPCMニブルデータで、エントリ0が @1 に対応する。
  どちらもWAVが非無音になり、無音WAV差し替えで無音化することを確認。
- トレース: Kパートは partId `YM2608:100`、Note datumのpitchは
  ダミー固定値80で、サンプル番号は直前のInstrument datum
  (args=[0,番号]) が持つ。展開側で eventKind=`adpcm`、
  metadata.pcmNumber として出し、pitchは申告しない。
  linePosは通常音符と同様に正確。有限ループ内・曲ループ (`L`) でも
  展開・パート別ループ区間が働き、precisionは source-accurate を維持。
- **欠落の無言成功 (修正済み)**: 修正前は `#@pcm` のWAVが未添付でも
  診断なしで成功し、ADPCMパートが無音になっていた。
  explicitAppendFiles が `#@pcm*` の第3フィールドを見ていなかったため。
  現在は missing-dependency エラー。トラバーサル参照 (`../`) も
  検証/読み取り両段階で拒否され、エラーとして失敗する
  (修正前はエラー診断付きでも status=success だった)。
- **上流VGMツールの欠陥 (回避済み)**: ADPCMエントリがちょうど1件だと
  VGMストリームにWaitが一切無く totalSamples=0 の壊れたVGMが出る
  (2件以上では正常)。Adapterは、トレース用単一パスVGM参照が
  壊れている場合でもDriver tick列があればトレース生成を続け
  (警告診断 trace-reference-unavailable)、VGM成果物自体の要求は
  壊れたファイルを公開せずエラーにする。

### 9.3 capability / 添付モデルへの示唆

- capability の trace.eventKinds に `adpcm` を追加 (実測済み)。
  externalFiles は #voice/#pcm/#@pcm で裏付けが取れた。
- Phase 4添付モデル: 添付は「プロジェクト相対パス + 内容」で足りるが、
  (1) 参照はバックスラッシュ・`./`・引用符の正規化が必須、
  (2) 明示参照の欠落は投稿/コンパイル時にエラーとして弾くべき
  (無言無音を防ぐ)、(3) デフォルトファイル名 (voice.dat等) は
  明示参照が無くても使われ得るため、添付一覧に含めてよい、
  (4) サブディレクトリ参照があり得るため、UIはファイル名だけでなく
  相対パスを保持する必要がある (現UIはファイル名のみ)。
- 未実測: 2台目チップ/OPNB ADPCM-A・B (#pcm_2nd以降、V/k/vパート)、
  #artwork、巨大PCM、ADPCMのピッチ変更・リバース等のオプション。

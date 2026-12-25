# MUCOM88 backend (mucomDotNET) — Phase 1 prototype + Phase 2 trace

`packages/backend-contract` の `MmlBackendAdapter` 実装。formatId は
`mucom88-muc`（`.gwi` とは別形式。拡張子で自動判定しない）。

## 構成

- `src/index.ts` — Adapter本体（検証・正規化・ジョブ実行・成果物検査・
  トレース生成・capability申告）
- `src/normalize.ts` — CRLF化、UTF-8→Shift_JIS変換（変換不能文字は診断）、
  `]0`/`]256` 曖昧ループ回数の入力診断、`#voice`/`#pcm*` 参照の検出、
  添付ファイルパスの検証
- `src/runner.ts` — 隔離子プロセス実行（ジョブ一時ディレクトリ、最小環境、
  wall-clockタイムアウト＋プロセスグループkill、prlimit CPU上限、
  stdout/stderr上限）
- `sidecar/` — .NET sidecar。mucomDotNET Compiler をライブラリ参照し、
  診断（row/col）・CompilerInfo・`MmlDatum[]`（linePos付き）をJSONで返し、
  MUBを書き出す。コンパイル成功後はDriverを44100Hzで実行し、tick
  （タイマー割込み）のサンプル位置列も記録する（曲ループ曲は2周分）。
  付随ファイルはジョブディレクトリ内のみ解決し、
  パストラバーサル・外部シンボリックリンクを拒否して記録する

## セットアップ

mucomDotNET本体・DLLはリポジトリへ同梱しない。固定リビジョン
`f0403762a37028c77afe23193bd674d7bf6efaf7` を `.tools/`（gitignore対象）へ
取得してビルドする:

```bash
bash scripts/setup-mucomdotnet.sh
node tests/backend-mucom.test.mjs
node tests/trace-expand.test.mjs
node tests/trace-sync.test.mjs
```

ライセンス: mucomDotNET GPL-3.0、`musicDriverInterface.dll` MIT、
`MDSound.dll` GPL-3.0（作者回答 2026-12-22、
https://github.com/kuma4649/mucomDotNET/issues/21 ）。
台帳は `THIRD_PARTY_NOTICES.md`。MDSoundバイナリを配布物へ同梱する場合は
対応ソースの提供方法を別途確認すること。

## 動作

- 入力: `.muc` ソース（UTF-8文字列）＋添付ファイル。
  添付内容は現状プロトタイプ拡張 `fileContents[contentRef]` で渡す
  （本番はサーバーストレージ解決に差し替え）。
- 出力: `mub` / `vgm` / `wav` / `trace`（trace.json）。
  成果物は `artifactDir/<jobId>/` へコピーされ、`storageRef` は相対パス。
  後始末は呼び出し側の責任。ジョブ一時ディレクトリは常に削除される。
- 成功判定は終了コードでなく診断リスト＋成果物の存在・サイズ・
  ヘッダ検査で行う（mucomDotNETはエラー時もexit 0、LF入力で空MUB成功扱い）。
- オプション: `vgmLoopCount`（1–16、VGM/WAVの曲ループ周回数）。
  未知オプションはエラー。

## Capability申告（実測済みのみ）

compile / renderAudio（WAV 55467Hz）/ export mub・vgm・wav・trace /
externalFiles / YM2608。トレース精度は **source-accurate**
（検証済み最良ケース）: ソース位置・有限ループ展開はコンパイラ由来、
クロック→サンプル変換はDriver tick記録由来で、テンポ変更曲でも
VGMキーオン位置と完全一致することを実測した（ADR-0007）。
docs/04_TRACE_SPEC.md §7 の条件を欠くコンパイル（未実測typed datum、
テンポ持ち越しで2周目の長さが変わる曲ループ等）は
TraceDocument側で `approximate` に下げ、理由を診断として返す。
マクロ音符は定義位置表示（`locationSemantics: "macro-definition"`）。
ADPCMイベントも実測済みで申告する (#voice/#pcm/#@pcm、Kパート、
有限/曲ループ。PHASE0_VERIFICATION.md §9、tests/attachments.test.mjs)。

## 既知の制限（プロトタイプ）

- ネットワーク遮断・非root実行・メモリ上限は未実装（本番コンテナで
  `--network none`・非root・cgroup制限として実施する）。
  prlimit `--as`/`--fsize` は.NETランタイムを殺すため使っていない（実測）。
- 日本語を含む行での列位置（Shift_JIS変換後）は未検証。
- net6.0ターゲットのまま（SDK 8 + `DOTNET_ROLL_FORWARD=LatestMajor` で実行）。
  net8.0リターゲットは未検証。
- 2台目チップ/OPNB ADPCM-A・B（`#pcm_2nd`以降、V/k/vパート）は未実測・
  capability未申告。入力検出で `unsupported-feature` 警告を出し、
  トレース精度は `approximate` に下げる（2026-12-25、
  `tests/unsupported-features.test.mjs`）。
- `#artwork` は表示未対応。添付ファイルの解決のみ行い（欠落は
  missing-dependencyエラー）、表示・成果物へは反映されない。
  使用時は `unsupported-feature` 警告を出す。
- ADPCMのピッチ変更・リバース等のオプション、OPMパートは未実測。
- 巨大PCMは未実測。添付合計上限（既定16MiB）超過は異常入力テストで
  実測済みで、上限内の容量超過時の挙動は未実測。
- net6.0はサポート終了（NETSDK1138警告）。net8.0リターゲットは、
  上流の対応状況が変わった時点で再検討する。
- ADPCMエントリが1件のみの曲では上流VGMツールが壊れたVGM
  (Waitなし・totalSamples=0) を出すため、VGM成果物要求はエラーにし、
  トレースはDriver tick列のみで生成する (警告診断付き)。

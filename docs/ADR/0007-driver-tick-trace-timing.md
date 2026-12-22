# ADR-0007: トレース時刻はDriver tick記録で変換し、条件充足時のみsource-accurateと申告する

状態: 採用 (2026-12-22、Phase 2実装)。ADR-0006の「精度はapproximate申告」を置き換える。

## 文脈
- Phase 1のクロック→サンプル変換は単一パスVGM総尺比で、テンポ変更曲では
  時刻がずれるため `approximate` 申告だった (04 §7 条件5未充足)。
- mucomDotNET Driverは `Rendering()` 1回=1サンプル (44100Hz) でチップ
  タイマーを進め、タイマー割込み時に `PL_SND()` で全パート1クロック分を
  処理する (upstream VGMツールのWait記録と同じ駆動方式)。
- `PL_SND()` は先頭で `updateTimer()` によりタイマー制御レジスタの
  ペア書き込み (PLSET1/PLSET2: 0x38/0x3a, 0x78/0x7a, 0x34/0x35,
  0x74/0x75、addr 0x27 またはOPMの0x14) を行う。これがtickの目印になる。
- 実測: tick数は最大パート総クロック+1、tick[k]がクロックkの開始サンプル、
  tick[max]+1が単一パスVGM totalSamplesと一致。テンポ変更曲では
  VGMキーオン (reg 0x28) サンプル位置とトレース音符開始が完全一致した。

## 決定
- sidecarがコンパイル成功後にDriverを44100Hzで実行し、tickサンプル列を
  記録してAdapterへ返す。曲ループ曲は2周分レンダリングし、2周目の
  ループ区間長が1周目と一致するかAdapterが検証する。
- Adapterはtick列を検証する (単調増加、tick数、単一パスVGM総尺との一致)。
  ユーザーMMLが同じレジスタペアを直接書く等でtick検出が汚染された場合は
  検証で弾き、精度を下げる。推測で補正しない。
- 精度申告は04 §7の5条件をコンパイルごとに判定する。全条件充足時のみ
  `source-accurate`、欠ければ `approximate` + 理由診断
  (`precisionNotes`)。展開自体が失敗した場合は `none`。
  capability申告は検証済みの最良ケースとして `source-accurate` とし、
  個別コンパイルの低下はTraceDocument側で明示する。
- マクロ音符は定義位置のみ保持されるため、`locationSemantics:
  "macro-definition"` をTraceDocumentに明記し、UI表示義務をPhase 3へ渡す。
- 曲ループ補正はパート別区間 (`partLoops`) で行う。全体ループ区間は
  全ループパート一致時のみ申告する。ループしないパートは2周目以降も
  無音のままにする (同期ロジックは `packages/trace/src/sync.ts`)。
- テンポ状態がループを跨いで持ち越され2周目の長さが変わる曲は、
  modulo補正がずれるため `approximate` に下げる。

## 結果
- テンポ変更・有限ループ・曲ループ・マクロを含むコーパス
  (01,04〜09) で `source-accurate` を実測確認。未実測typed datum
  (例: Pan) を含む曲は `approximate` に低下することをテストで確認。
- トレースのsampleRateは44100 (VGM基準)。WAV (55467Hz) 再生時は
  プレイヤー側で時刻換算する。
- 残課題: ADPCMイベント、2台目チップ/ページ跨ぎパート、
  日本語行の列位置、巨大曲でのtick列サイズ (上限で打ち切り精度低下)。

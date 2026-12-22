# ADR-0006: MUCOM88コンパイルは.NET sidecar経由、トレース精度はapproximate申告

状態: 採用 (2026-12-22、Phase 1実装)

## 文脈
- mucomDotNET CLIは終了コード0でも失敗し、ソース位置付きイベントを
  出力しない。診断・CompilerInfo・MmlDatum[] はライブラリAPIでのみ取れる
  (PHASE0_VERIFICATION.md §3/§4)。
- トレースのクロック→サンプル変換はDriver Wait記録由来であることが
  source-accurate申告条件 (04 §7 条件5) だが、未実装。
- ヘッダ領域のバイト列にループコマンド値 (0xf5等) が偶然現れうる
  (コーパス04で実測)。最初のtyped datumより前はループとして解釈しない。
- prlimit `--as`/`--fsize` は.NETランタイムを殺す (実測)。

## 決定
- Adapter (Node/TypeScript) はジョブごとに隔離子プロセスとして
  .NET sidecar (backends/mucomdotnet/sidecar/) を実行し、JSONで
  診断・datum列を受け取る。VGM/WAVはupstreamツール子プロセスで生成。
- 成功判定は診断＋成果物検査のみ。終了コードは使わない。
- トレースはdatum列＋有限ループ展開で生成し、精度は `approximate`
  と申告する。サンプル変換は単一パスVGM (`-L=1`) 総尺比。
  Driver Wait方式が入るまで source-accurate と申告しない。
- 隔離は一時ディレクトリ・最小環境・タイムアウト・CPU上限までを
  プロトタイプ範囲とし、ネットワーク遮断・非root・メモリ上限は
  本番コンテナ側の責務として明記する (未実装を実装済みと表示しない)。

## 結果
Phase 2でDriver Wait記録によるサンプル変換を実装し、04 §7の
全条件を満たした時点で精度申告の引き上げを再評価する。

## 追記 (2026-12-22 Phase 2)

Driver tick記録によるサンプル変換を実装し、精度申告はADR-0007へ移行した。
sidecar経由のコンパイル方式・隔離範囲の決定は本ADRのまま有効。

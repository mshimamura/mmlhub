# ADR-0004: トレースはコンパイラdatum列から生成し、精度を正直に申告する

状態: 採用 (Phase 2実装で確定。時刻変換の詳細はADR-0007)

## 文脈
mucomDotNETの `MmlDatum[]` は Note/Rest等に row/col/length/part/ch を保持する
(実測)。MUBにはソース位置が残らないため、MUB/レジスタ列からの復元はしない。
マクロ音符は定義位置のみ保持し呼出位置は失われる。有限ループは展開されず
ドライバコマンドとして埋め込まれる。

## 決定 (提案)
- トレースイベントはコンパイラdatum列から生成し、DriverのWait記録で
  サンプル時刻へ変換する (単純BPM換算禁止)。
- マクロの標準表示位置は当面 definitionLocation とし、UIにその旨を明示する。
  invocationLocation対応はコンパイラ改造の要否を含めPhase 2で判断する。
- 有限ループ展開・曲ループ区間が未対応の間は precision を
  `source-accurate` と申告しない。近似を正確と表示しない (仕様04 §7)。

## 結果
コンパイラ無改造でFM/SSG/リズム/休符の source-accurate トレースが見込めるが、
ループ・マクロの扱いが精度申告の条件になる。

## 追記 (2026-12-22 ループ展開の小検証)

状態: 提案 → 小検証で裏付け。Phase 2実装時に確定する。

- 有限ループ/脱出は型なしバイト列 (0xf5 / 0xf6+rep,rep,offset16 / 0xfe)
  としてdatum列に現れ、linePosはない。展開プロトタイプ
  (`packages/trace/src/expand-mucom.ts`) で、ネスト・脱出・マクロ跨ぎを
  含め展開総クロックが totalCount およびVGM総サンプルと一致した
  (PHASE0_VERIFICATION.md §7)。
- 曲ループ `L` はdatumに現れず、loopCount から区間を導出する。
  イベントは1周分のみ、再生時刻補正はパート別区間で行う。
  全パート一致時のみ全体ループ区間を申告する。
- rep=0 (`]0`/`]256`) はバイト列から判別不能。推測展開せず
  精度を下げる。入力診断で弾くことをAdapter要件とする。
- マクロは定義位置ハイライトを標準とし、UIに明示する。
  source-accurate 申告条件は 04 §7 の5条件とする。

# ADR-0002: MUCOM88初期バックエンドはmucomDotNETサーバー実行 (条件付き)

状態: 採用 (2026-12-22 ライセンス条件充足。musicDriverInterface=MIT / MDSound=GPL-3.0、作者回答 mucomDotNET issue #21)

## 文脈
Task 0.1実測 (docs/PHASE0_VERIFICATION.md): mucomDotNET f040376 はLinuxで
.muc→.mub / .mub→.vgm / .mub→.wav が動作し、ライブラリAPIから
ソース位置付きイベントが取得できる。GPL-3.0。
musicDriverInterface.dll / MDSound.dll はバイナリのみで、当初はライセンス未確認だった（後に作者回答でMIT／GPL-3.0と確定。kuma4649/mucomDotNET Issue #21）。
mucom88-js (CC BY-NC-SA 4.0) は全体への継承・非商用制約のため標準採用しない。

## 決定
- MUCOM88処理系はサーバー側workerでmucomDotNETをライブラリ/CLI実行する。
  Phase 1でAdapter+sidecar+隔離runnerとして実装済み
  (backends/mucomdotnet/)。本体・DLLはリポジトリへ同梱せず、
  scripts/setup-mucomdotnet.sh で固定リビジョンを取得・ビルドする。
- ライセンス条件は2026-12-22に作者回答で充足
  (musicDriverInterface.dll=MIT、MDSound.dll=GPL-3.0)。
  WAV経路も有効化し、capability `renderAudio: true` と申告する。
- 残る注意: MDSoundバイナリを配布物へ同梱する場合は対応ソースの
  提供方法を確認すること。GPL配布形態の最終整理は公開・配布判断時。

## 結果
Phase 1 prototype完了。公開・配布判断時にGPL配布形態を最終整理する。

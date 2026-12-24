# 調査結果の反映範囲

この仕様書は、2026-12-22までの会話内調査レポートを基に作成した。

参照した主な調査結果：
- kuma版mml2vgmとrjungemann版のOPNA互換性比較
- MUCOM88 `.muc`処理経路、mucomDotNET、トレースイベントの制約
- ブラウザ向けMUCOM88関連コンポーネント、ライセンス、再生方式候補

重要な調査上の制限（仕様書作成時点）：
- 先行レポートはソース・ドキュメントの静的照合が中心。
- 88play本体のライセンス等、一部の既存プロジェクト情報は未確認のまま。

その後の更新（2026-12-22）：
- Linux上のmucomDotNETビルド／実行と `.muc`→`.mub`／`.vgm`／`.wav` の
  各経路、トレース生成、#voice/#pcm・ADPCMはPhase 0で実測済み
  （`PHASE0_VERIFICATION.md`）。実機・外部プレイヤーとの音質比較は未実施。
- MDSound.dllはGPL-3.0、musicDriverInterface.dllはMITと作者回答で確定
  （kuma4649/mucomDotNET Issue #21）。ただしGPL依存の配布時対応ソース
  提供方法等は未確定（`RIGHTS_STATUS_REVIEW.md`）。

したがって、仕様書内で「確認済み」として扱うのは静的調査と上記実測で
確認された範囲に限る。推測や未確認事項は検証タスクとして残す。

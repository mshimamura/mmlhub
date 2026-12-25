# 実装状況

最終更新: 2026-12-24 (N1実機確認済み: 実機で `scripts/verify-real-machine.sh` 自動チェック全項目OK。build、migrate 0001〜0004、Docker内管理者作成、/readyz ready、worker NetworkMode=noneで外部到達不可、HTTPスモーク全OK (ログイン/招待/登録/投稿/worker経由コンパイル/一般公開/一覧/WAV/トレース/耳コピ一般公開403・限定公開可)、ログにパスワード・ソース本文なし。Caddy公開ドメインTLSとN3ブラウザ確認 (再生・トレース追随・シーク・耳コピUI) は未確認。耳コピ方針・案D初期段階とブラウザ内プレビューコンパイル修正（previewジョブ化、migration 0005）を実装、全テスト16件通過。Phase 5実装 S1〜S8完了)

2026-12-24: 耳コピ投稿ポリシー案D（段階導入、初期は案C相当）を採用・初期実装。アレンジ／耳コピ作品は一般公開不可（限定公開／非公開のみ、サーバー側強制、既存の公開中該当作品は保存データを書き換えず外部表示を停止）。緩和は `MML_DERIVATIVE_PUBLIC_ALLOWED=1`（既定0）。拡大条件・収益モデル・申立て窓口手段・暫定非公開の自動／管理者判断・弁護士/JASRAC確認の要否は未決定（`EARCOPY_POLICY_OPTIONS.md` 採用記録）。tests/earcopy-policy.test.mjs 追加、全テストファイル15件通過 (2026-12-24)。
2026-12-24: ブラウザ内プレビューコンパイル修正。app/worker分離（Docker）ではエディタの「コンパイル」がPhase 3経路 `POST /api/compile` の503で常に失敗し、UIには「エラー: [object Object]」と表示されていた。プレビューを `purpose='preview'` のDBキュージジョブ化（migration 0005）し、workerが実行、結果・成果物は`GET /api/compile/:jobId`・`/artifacts/:kind` で取得。匿名プレビューは従来どおり可（IPレート制限）、ログイン時はCSRF＋ユーザーレート制限、キュー上限は他ジョブと共通。UIはサーバーのエラーメッセージを表示し、202（ワーカー待ち）はポーリングする。tests/preview-compile.test.mjs 追加、全テストファイル16件通過 (2026-12-24)。
状態: 未着手 / 実装中 / 完了 / ブロック中

## Phase 0: リポジトリ・技術検証

| 項目 | 状態 | 備考 |
|---|---|---|
| 仕様書を docs/ に配置 | 完了 | 原本は workspace/user/files/ |
| ADR 0001〜0005 | 完了 | docs/ADR/。0002/0004は提案 (条件付き) |
| mucomDotNET リビジョン・ライセンス特定 | 完了 | f040376、GPL-3.0原文確認 |
| Linuxビルド・CLI実行 | 完了 | Console/Vgm/Wav 3経路成功 (PHASE0_VERIFICATION.md) |
| 最小.muc→.mub | 完了 | tests/corpus/01-minimal.muc |
| .mub→.vgm | 完了 | VGM1.71、YM2608 7987200Hz |
| .mub→.wav | 完了 | 動作確認済み。MDSoundはGPL-3.0と作者回答 (2026-12-22 Issue #21)。バイナリ配布時は対応ソース提供方法を要確認 |
| 必要DLL・ライセンス確認 | 完了 | musicDriverInterface.dll=MIT、MDSound.dll=GPL-3.0 (作者回答 2026-12-22、Issue #21) |
| ソース位置管理箇所の調査 | 完了 | MmlDatum.linePos で取得可と実測 |
| トレース用イベント設計案 | 完了 | PHASE0 §3、ADR-0004 |
| ループ展開の小検証 | 完了 | PHASE0 §7。有限/ネスト/脱出/曲ループ/マクロ、展開総クロックとVGM長が一致。rep=0は曖昧として精度低下扱い |
| Backend Adapter型定義 | 完了 | packages/backend-contract (スケルトン) |
| compile job lifecycle / worker隔離 / データモデル | 完了 | docs/TECHNICAL_DESIGN.md |
| TraceEvent形式 | 完了 | packages/trace (スケルトン) |
| 最小テストコーパス | 実装中 | 自作11件 (テンポ変更・ループ+テンポ・#voice・ADPCM追加、添付フィクスチャは gen-attachments.mjs で合成) + datumフィクスチャ。巨大入力等の異常入力は tests/phase5-abnormal.test.mjs で実測済み |

Phase 0の技術検証は完了。本プロジェクト自身のライセンスは2026-12-25に
MITと決定し `LICENSE` を追加した（ADR 0018）。依存ライセンスの確認
（mucomDotNET GPL-3.0、musicDriverInterface MITとの作者回答、MDSound GPL-3.0）
もできている。一方、MDSound等のバイナリ配布時に必要な対応ソース提供方法と、
投稿規約・申立て対応は未確定。コンテナイメージ公開配布と公開インスタンス
開始前に解消する（`docs/RIGHTS_STATUS_REVIEW.md`参照）。

## Phase 1以降

| Phase | 状態 |
|---|---|
| Phase 1: MUCOM88 backend prototype | 完了 | backends/mucomdotnet/ Adapter+sidecar+隔離runner、scripts/setup-mucomdotnet.sh、tests/backend-mucom.test.mjs 全件通過 |
| Phase 2: Trace MVP | 完了 | Driver tick記録によるクロック→サンプル変換 (ADR-0007)、04 §7条件判定でsource-accurate申告、パート別ループ区間、同期ロジック packages/trace/src/sync.ts (複数カーソル/シーク/ループ補正/古いトレース無効化)。ハイライトUIはPhase 3で実装 |
| Phase 3: Editor / Player | 完了 | apps/web (行番号・シンタックスハイライト・診断表示・WAV再生/停止/シーク/音量・複数範囲トレースハイライト・precision/マクロ定義位置明示・チャンネル表示・書き出し・サンプル読込・下書き保持) + apps/api 最小サーバー (ADR-0008)。tests/web-editor.test.mjs 全件通過。2026-12-22にユーザーが実機 WSLで起動し、全サンプルがコンパイルでき大体問題ないことを実機確認 |
| Phase 4: 投稿・共有 | 完了 | T0ハイライト差分更新化、T1 DB基盤・マイグレーション・blob、T2認証/招待/セッション (KDFはscrypt暫定、Argon2idは要判断)、T3プロジェクト/下書き/添付、T4コンパイル統合・publish・成果物/WAVキャッシュ複合キー、T5公開面UI (閲覧/DL/再利用分離)、T6管理者操作・権利侵害申立て記録 (通報機能なし)、T7削除・GC・バックアップ整合性、T8統合テスト。全テストファイル11件通過 (2026-12-22)。差異・暫定は PHASE4_T1_T3/T4_T6/T5/T7_NOTES.md。未確定事項 (法務・GPL配布条件・猶予日数等) は未確定のまま |
| Phase 5: セルフホスト・安定化 | 完了 | S1 Docker Compose app/worker分離 (MML_ROLE、worker network none・非root・read-only FS・cgroup制限、WAVもジョブ経由、イメージ公開配布なし)、S2 異常入力実測 (巨大入力/ループ爆発/深いネスト等。ループ爆発はツール毎timeoutのため実効約25秒、制限内で終了しapp応答継続)、S3 レート制限・キュー上限 (429/503+Retry-After)、S4 バックアップ自動化構成 (backup-loop/systemd/cron、復元訓練は実機待ち)、S5 構造化ログ・/healthz・/readyz・管理者メトリクス、S6 アップグレード/ロールバック手順書 (リハーサルは実機待ち)、S7 E2Eテスト、S8 セルフホスト手順書。全テストファイル14件通過 (2026-12-22)。Docker実機は2026-12-22にローカル環境（WSL＋Docker Desktop、WSL integration有効化後）でCompose build→migrate→up→/readyz ready（worker heartbeat正常）を確認。worker外部接続不可は2026-12-24に実機で実機確認済み (N1、`scripts/verify-real-machine.sh` 全項目OK)。Caddy自動TLS・復元訓練は未確認。GPL配布条件・対応ソース等の未確定事項は未確定のまま |
| Phase 6: 追加MML形式 | 未着手 |

## 要件別 (01_PRODUCT_REQUIREMENTS.md)

P0のうちエディタ (2.1)・コンパイル (2.2)・再生 (2.3)・トレース再生 (2.4) は
Phase 3のEditor/Playerで実装済み。作品ページ・投稿・共有・アカウントは
Phase 4で実装済み。ブラウザ実機では2026-12-22に実機で登録・投稿・再生を確認済み（トレース追随の実機確認は未実施。下記既知課題）。

## 既知課題

- **トレースハイライト描画の遅れ**: Phase 4 T0で修正済み (シンタックス層
  キャッシュ + トレース別レイヤーの行単位差分更新。再生中の構文再描画0回を
  計測確認)。ブラウザ実機での追随確認は未実施で、ユーザー確認待ち。
  編集時の構文再描画は線形化済みだが依然全再構築。
- #voice/#pcm・ADPCM実測は完了 (PHASE0_VERIFICATION.md §9、
  tests/attachments.test.mjs)。capability eventKinds に adpcm を追加。
  残る未実測は2台目チップ/OPNB ADPCM-A・B、#artwork表示、巨大PCM、ADPCMオプション等（検出警告とトレース精度の申告は2026-12-25に実装）。

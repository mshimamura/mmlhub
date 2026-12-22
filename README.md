# MMLコミュニティサイト

複数のMML形式に対応するブラウザMMLエディタ／プレイヤーと作品投稿・共有サイト。
仕様書は `docs/` (まず `docs/README.md` と `docs/00_PROJECT_BRIEF.md`)。

現在の状態: Phase 4 (投稿・共有) まで実施済み。T0ハイライト差分更新化、
T1 DB基盤、T2認証/招待、T3プロジェクト/下書き/添付、T4コンパイル/公開/
成果物/WAVキャッシュ、T5公開面UI、T6管理者操作/権利侵害申立て記録、
T7削除・GC・バックアップ整合性、T8統合テスト (全テスト通過)。
ブラウザ実機確認は未実施。ライセンス等の未確定事項は未確定のまま
(`docs/PHASE4_DECISIONS.md` 参照)。
詳細は `docs/IMPLEMENTATION_STATUS.md`、`docs/PHASE0_VERIFICATION.md`、
`docs/PHASE4_T1_T3_NOTES.md`、`docs/PHASE4_T4_T6_NOTES.md`、
`docs/PHASE4_T5_NOTES.md`、`docs/PHASE4_T7_NOTES.md`。

## ローカル起動

前提: Node.js 22以上、git、curl。

```bash
bash scripts/setup-mucomdotnet.sh   # 初回のみ (.tools/ に mucomDotNET を取得・ビルド)
node scripts/migrate.ts             # 初回のみ (data/ にDBを作成。未適用だと起動停止)
MML_ADMIN_PASSWORD='...' node scripts/create-admin.ts --username admin  # 初回のみ
node apps/api/src/server.ts         # http://127.0.0.1:4173/
```

テスト実行前には生成フィクスチャを作成する:
`node tests/corpus/gen-attachments.mjs`
(Shift_JISコーパスと#voice/#pcm用バイナリを生成。リポジトリには含めない)。

Phase 3エディタのみ使う場合は `MML_PHASE4=0 node apps/api/src/server.ts`。
データ置き場は `MML_DATA_DIR` で変更可能 (既定 `data/`)。
設定一覧と初期管理者・招待コードの手順は `docs/PHASE4_T1_T3_NOTES.md`。

構成:

```text
docs/                        仕様書・ADR・検証レポート・技術設計
apps/web/                    エディタ／プレイヤー (素のHTML/CSS/ESモジュール)
apps/api/                    最小APIサーバー (Node標準httpのみ)
packages/backend-contract/   Backend Adapter 共通型
packages/trace/              トレース型・ループ展開・同期ロジック
backends/mucomdotnet/        MUCOM88 backend (Adapter + .NET sidecar、本体は同梱しない)
scripts/                     mucomDotNET取得・ビルド
tests/                       コーパスと自動テスト
.tools/                      検証用隔離環境 (gitignore対象、同梱しない)
```

依存ライセンスは `THIRD_PARTY_NOTICES.md`。mucomDotNETはGPL-3.0、
musicDriverInterface.dllはMIT、MDSound.dllはGPL-3.0
(2026-12-22、kuma4649/mucomDotNET Issue #21で作者確認)。
本体・DLLはリポジトリへ同梱せず、setupスクリプトで取得する。

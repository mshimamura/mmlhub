# MMLコミュニティサイト

複数のMML形式に対応するブラウザMMLエディタ／プレイヤーと作品投稿・共有サイト。
仕様書は `docs/` (まず `docs/README.md` と `docs/00_PROJECT_BRIEF.md`)。

現在の状態: Phase 5 (セルフホスト・安定化) まで実施済み。Phase 4で
投稿・共有 (認証/招待、プロジェクト/下書き/添付、コンパイル/公開/
成果物/WAVキャッシュ、公開面UI、管理者操作、削除・GC・バックアップ) を、
Phase 5でDocker Compose app/worker分離、レート制限・キュー上限、
構造化ログ・ヘルスチェック・メトリクス、バックアップ自動化構成、
E2E・異常入力テストを実施。2026-12-24に耳コピ方針・案D初期段階（アレンジ／耳コピは限定公開／非公開のみ）と、ブラウザ内プレビューコンパイルのジョブ化（app/worker分離でもエディタのコンパイルが通る。migration 0005）を実装 (全テスト16件通過)。
Docker実機での起動は2026-12-22に実機で確認済み（Compose build→migrate→up→/readyz ready）。worker外部接続不可は2026-12-24に実機確認済み。Caddy公開ドメインTLS・復元訓練・ブラウザ実機確認の一部は未確認。ライセンス等の未確定事項は未確定のまま
(`docs/PHASE4_DECISIONS.md`、`docs/PHASE5_DECISIONS.md` 参照)。
詳細は `docs/IMPLEMENTATION_STATUS.md`、`docs/PHASE0_VERIFICATION.md`、
`docs/PHASE4_T1_T3_NOTES.md`、`docs/PHASE4_T4_T6_NOTES.md`、
`docs/PHASE4_T5_NOTES.md`、`docs/PHASE4_T7_NOTES.md`。

## Docker Compose起動 (セルフホスト推奨)

app (HTTP) と worker (コンパイル、ネットワーク遮断・非root・read-only FS・
リソース制限) を分離する構成。イメージは各運用者がローカルでビルドする
(公開配布はしない。GPL配布条件が未確定のため、`docs/PHASE5_DECISIONS.md` P5-2)。
手順の詳細・TLS/プロキシ注意・バックアップ自動化・障害対応は
`docs/SELF_HOSTING.md`、アップグレードは `docs/UPGRADE.md`。

```bash
cp .env.example .env
docker compose build
docker compose --profile ops run --rm migrate
docker compose --profile ops run --rm -e MML_ADMIN_PASSWORD='...' \
  ops node scripts/create-admin.ts --username admin
docker compose up -d   # http://127.0.0.1:4173/
# 任意: docker compose --profile backup up -d   (定期バックアップ)
# 任意: cp Caddyfile.example Caddyfile && docker compose --profile caddy up -d
```

## ローカル起動 (非Docker)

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
scripts/                     mucomDotNET取得・ビルド、管理/バックアップCLI、運用例
tests/                       コーパスと自動テスト
.tools/                      検証用隔離環境 (gitignore対象、同梱しない)
Dockerfile                   app/workerイメージ定義 (マルチステージ、ローカルビルド専用)
docker-compose.yml           app/worker分離、ops/backup/caddy任意プロファイル
.env.example                 設定項目一覧 (cp .env.example .env)
Caddyfile.example            任意のTLSリバースプロキシ例
```

依存ライセンスは `THIRD_PARTY_NOTICES.md`。mucomDotNETはGPL-3.0、
musicDriverInterface.dllはMIT、MDSound.dllはGPL-3.0
(2026-12-22、kuma4649/mucomDotNET Issue #21で作者確認)。
本体・DLLはリポジトリへ同梱せず、setupスクリプトで取得する。

## ライセンス

ソフトウェア本体のライセンスは**未決定**で、ルートの `LICENSE` ファイルは
まだない。候補比較と草案は `docs/LICENSE_DRAFT.md`、公開までのタスク一覧は
`docs/PUBLIC_RELEASE_TASKS.md`。依存関係のライセンスは
`THIRD_PARTY_NOTICES.md` を参照。投稿作品の権利は投稿者に残り、
ソフトウェアのライセンスとは分けて扱う。

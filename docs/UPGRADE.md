# アップグレード／ロールバック手順（Phase 5）

作成: 2026-12-22。方針は `docs/PHASE5_DECISIONS.md` P5-7:
マイグレーションは明示コマンド実行を必須とし（起動時自動マイグレーションは
しない）、未適用時はappが起動停止する。ダウンマイグレーションは原則作らず、
ロールバックは「旧版＋バックアップ復元」を正とする。
セルフホスト全般は `docs/SELF_HOSTING.md`。

> **検証状態**: 手順は定義・既存CLIとの整合確認までで、Docker実機での
> 旧版→新版→ロールバックのリハーサルは未実施（2026-12-22時点、
> `PHASE5_TASKS.md` S6の完了条件）。

## アップグレード手順（Compose）

順序が重要: **バックアップ → コード取得 → ビルド → migrate → 起動 → verify**。
migrateより前にバックアップを取り、失敗したら戻れる状態にしてから進める。

```bash
# 1. バックアップ（稼働中でも可。purge/GCと同時実行しない）
docker compose --profile ops run --rm ops node scripts/backup.ts
docker compose --profile ops run --rm ops \
  node scripts/verify-backup.ts --from /backups/backup-<timestamp>
#    作成されたセット名は backup.ts の出力で確認する。
#    可能ならこの時点でセットを別ホストへコピーしておく。

# 2. 新しいコードを取得（運用者の取得方法に従う）
git pull   # 例

# 3. .env.example の差分を確認し、.env に新しい設定項目を反映する
git diff HEAD@{1} -- .env.example docker-compose.yml   # 例

# 4. イメージを再ビルド（mucomDotNET取得のためネットワークが必要）
docker compose build

# 5. app/workerを止めてからマイグレーション（明示実行）
docker compose stop app worker
docker compose --profile ops run --rm ops node scripts/migrate.ts --status
docker compose --profile ops run --rm migrate

# 6. 起動して確認
docker compose up -d
docker compose ps
curl -fsS http://127.0.0.1:4173/healthz
curl -fsS http://127.0.0.1:4173/readyz
docker compose logs --tail=100 app worker
```

確認観点: ログインできる、既存作品が表示・再生できる、新規投稿→コンパイル
（worker経由）→publishが通る、管理者操作が効く。問題があれば下記
ロールバックへ。

注意:

- migrateを飛ばして新版appを起動しても、未適用マイグレーション検出で
  起動停止する（データを壊さないための仕様）。慌てず手順5を実行する。
- 旧版app/workerを新スキーマのDBに対して起動しない。互換性は保証しない。
- mucomDotNETのリビジョンが変わる更新では、workerイメージの再ビルドで
  取得スクリプトが再実行される（リビジョンは `scripts/setup-mucomdotnet.sh`
  に固定）。キャッシュが疑わしい場合は `docker compose build --no-cache worker`。
- イメージはローカルビルドのみ。レジストリからの pull 運用はしない（P5-2。
  GPL配布条件が未確定のためイメージ公開配布を行わない）。

## アップグレード手順（非Docker）

```bash
node scripts/backup.ts
node scripts/verify-backup.ts --from <backup-dir>
git pull   # 例
bash scripts/setup-mucomdotnet.sh   # mucomDotNETリビジョン変更時のみ必須
# サーバー停止後:
node scripts/migrate.ts --status
node scripts/migrate.ts
# サーバー起動後、/healthz と /readyz、ログイン・投稿・再生を確認
```

## ロールバック手順

ダウンマイグレーションは提供しない。新版で問題が出たら、旧版コードと
アップグレード前バックアップへ戻す。**アップグレード後に投稿された
データは失われる**ため、実施前に影響範囲を確認すること。

```bash
# 1. 停止
docker compose stop app worker backup

# 2. コードを旧版へ戻し、再ビルド
git checkout <旧版のタグ/コミット>   # 例
docker compose build

# 3. アップグレード前バックアップを復元（dry-run→apply）
docker compose --profile ops run --rm ops \
  node scripts/restore-backup.ts --from /backups/backup-<timestamp>
docker compose --profile ops run --rm ops \
  node scripts/restore-backup.ts --from /backups/backup-<timestamp> --apply --force

# 4. 旧版のスキーマに一致していることを確認して起動
docker compose --profile ops run --rm ops node scripts/migrate.ts --status
docker compose up -d
curl -fsS http://127.0.0.1:4173/readyz
```

復元で退避された新版側データ（`*.pre-restore-<timestamp>`）は、原因調査や
再アップグレードに使える可能性があるため、問題が収束するまで削除しない。

マイグレーションが不要だった更新（コードのみ）で、かつ新版がDBへ
互換性のない書込をしていないと確認できる場合は、コードを戻して再ビルド・
再起動するだけでよい。判断に迷う場合はバックアップ復元まで行う。

## マイグレーション追加規約（開発者向け）

- ファイルは `apps/api/src/migrations/` に `NNNN_<説明>.sql` の連番で追加する。
  既存ファイルは書き換えない（適用済み環境と食い違う）。
- **後方互換を原則とする**: カラム追加はNULL許容またはデフォルト付き、
  テーブル追加は可。カラム削除・型変更・意味変更のような破壊的変更は、
  「追加→移行→旧参照の除去」を複数リリースに分ける2段階で行う。
- ダウンマイグレーションは作らない。戻し方は本書のロールバック手順
  （旧版＋復元）に一本化する。
- マイグレーションを含むリリースでは、リリースノート／変更履歴に
  「migrate必須」と、バックアップ取得の要否を明記する。
- 適用は明示コマンド（`scripts/migrate.ts`）のみ。起動時自動適用を
  追加しない（P5-7）。未適用時の起動停止を維持する。
- blob形式やファイル配置を変える場合は、DBマイグレーションだけでなく
  既存blobの移行・GC・バックアップ／復元との整合（マニフェスト照合）まで
  含めて設計し、`check-blobs.ts` / `verify-backup.ts` で検証できるようにする。
- 追加時は、旧版DB（直前リリースのバックアップ）から migrate して
  起動・主要操作が通ることと、復元訓練が壊れないことを確認する。

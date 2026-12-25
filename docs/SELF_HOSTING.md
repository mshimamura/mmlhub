# セルフホスト手順（Phase 5）

作成: 2026-12-22。設計判断は `docs/PHASE5_DECISIONS.md`（P5-1〜P5-4）を正とする。
アップグレードは `docs/UPGRADE.md`。

> **配布について（P5-2）**: コンテナイメージの公開配布は行わない。workerイメージには
> mucomDotNET（GPL-3.0）と MDSound.dll（GPL-3.0）のバイナリが含まれるが、バイナリ
> 再配布時の対応ソース提供方法が未確定のためである。各運用者が自分の環境で
> ビルドして使うこと。ビルド済みイメージを他者へ渡したりレジストリへ push したり
> しない。詳細は `THIRD_PARTY_NOTICES.md`。

> **検証状態**: Docker実機での起動は2026-12-22にローカル環境（WSL＋Docker Desktop、
> WSL integration有効化後）で確認済み（Compose build→migrate→up→`/readyz`
> ready、worker heartbeat正常）。worker外部接続不可は2026-12-24に実機確認済み
> （`scripts/verify-real-machine.sh` 全項目OK）。バックアップ復元訓練は
> 2026-12-25に非Docker構成で実施済み（作成→検証→別環境へ復元→投稿・再生確認）。
> Caddy自動TLSとDocker構成での復元訓練は未確認。残項目は `docs/NEXT_STEPS_PLAN.md` と
> `docs/IMPLEMENTATION_STATUS.md` の Phase 5 行を参照。

## 構成概要

| サービス | 役割 | ネットワーク |
|---|---|---|
| `app` | HTTPのみ（`MML_ROLE=app`）。コンパイルはDBキューへ投入（エディタのプレビューコンパイル `POST /api/compile` も `purpose='preview'` ジョブとしてworkerが実行。レート制限・キュー上限は他ジョブと共通） | 127.0.0.1:4173 に公開（既定）。前段にTLSプロキシ |
| `worker` | コンパイルキュー実行のみ（`MML_ROLE=worker`、`scripts/worker.ts`）。mucomDotNET同梱 | `network_mode: none`（外部接続不可） |
| `migrate` / `ops` | 明示マイグレーション・管理CLI（profile: `ops`） | なし |
| `backup` | 定期バックアップ（profile: `backup`、任意） | なし |
| `caddy` | TLSリバースプロキシ（profile: `caddy`、任意） | 80/443公開 |

appとworkerは共有ボリューム `data`（SQLite + blob）でのみ連携する。workerは
非root・read-onlyルートFS・cap全drop・cgroup制限（メモリ/CPU/pids）で動き、
書込は `data` ボリュームと tmpfs `/tmp` のみ。制限値は初期値であり、実測で
調整する前提（`PHASE5_TASKS.md` S2）。

## 前提

- Docker Engine + Docker Compose v2.24以上（`env_file` の `required: false` を使用。
  それ未満では空の `.env` を作れば動く）。
- ビルド時にネットワークが必要（mucomDotNETと.NET SDKの取得）。実行時、workerは
  ネットワーク不要（遮断される）。appも外向き接続は不要。
- ディスク: イメージ（workerは.NETランタイム含む）＋データ＋バックアップ分。
- 公開運用では、ドメインとTLS終端（自前プロキシ or Caddyプロファイル）。

## Compose版手順

```bash
cp .env.example .env   # 必要に応じて編集（設定一覧は後述）
docker compose build   # app / worker イメージをローカルビルド

# 初回のみ: DB作成（マイグレーションは明示実行が必須。未適用だとappは起動停止）
docker compose --profile ops run --rm migrate

# 初回のみ: 初期管理者作成（パスワードは.envに書かず、その場で渡す）
docker compose --profile ops run --rm -e MML_ADMIN_PASSWORD='...' \
  ops node scripts/create-admin.ts --username admin

docker compose up -d
docker compose ps      # appが healthy になること
curl -fsS http://127.0.0.1:4173/healthz
```

招待コードの発行（登録は招待制が既定）:

```bash
docker compose --profile ops run --rm ops \
  node scripts/create-invite.ts --created-by admin
```

任意プロファイル:

```bash
docker compose --profile backup up -d   # 定期バックアップ（後述）
cp Caddyfile.example Caddyfile          # ドメイン設定後
docker compose --profile caddy up -d    # TLS終端（後述の注意を先に読む）
```

停止・再開は `docker compose down` / `up -d`。`down -v` はボリューム
（＝サイトの全データとバックアップ）を消すので、通常運用では使わない。

ローカル試行でログインできない場合: イメージは `NODE_ENV=production` のため
セッションCookieに Secure 属性が付く（既定ON）。`http://127.0.0.1` では通常
問題ないが、LANのIP等で平文HTTPアクセスする場合はCookieが送られない。
試行目的に限り `.env` で `MML_COOKIE_SECURE=0` にできるが、公開運用では
必ずHTTPS＋`MML_COOKIE_SECURE=1` にすること。

## 従来版（非Docker）手順

前提: Node.js 22以上、git、curl。

```bash
bash scripts/setup-mucomdotnet.sh   # 初回のみ（.tools/ にmucomDotNET取得・ビルド）
node scripts/migrate.ts             # 初回のみ
MML_ADMIN_PASSWORD='...' node scripts/create-admin.ts --username admin
node apps/api/src/server.ts         # MML_ROLE=all（既定）、http://127.0.0.1:4173/
```

app/workerを分ける場合は、同じ `MML_DATA_DIR` を共有して2プロセス起動する:

```bash
MML_ROLE=app    HOST=127.0.0.1 PORT=4173 node apps/api/src/server.ts
MML_ROLE=worker node scripts/worker.ts
```

注意: 非Dockerではworkerのネットワーク遮断・read-only FS・cgroup制限が効かない
（子プロセス分離・タイムアウト等のアプリ内隔離のみ）。信頼できない利用者に
公開する場合はCompose版を推奨する。

## TLS / リバースプロキシ注意

基本方針（P5-3）: TLS終端は運用者の既存環境に任せ、Caddyは任意プロファイルで
例示する。どちらでも以下は必須。

- **HTTPS必須**: ローカル試行を除き、平文HTTPで公開しない。appの公開ポートは
  既定で `127.0.0.1` バインド（`MML_BIND_ADDR`）。プロキシ経由でのみ到達させる。
- **Secure Cookie**: HTTPS配下では `MML_COOKIE_SECURE=1`（production既定ON）。
- **HSTS**: HTTPSが安定してから `Strict-Transport-Security` を付ける
  （Caddyfile.exampleに含む）。一度付けるとブラウザは `max-age` の間HTTPを拒否する。
- **信頼するプロキシヘッダの範囲**: `MML_TRUST_PROXY=1` は「appポートへ直接
  到達できず、信頼できるプロキシ経由でしか来ない」場合のみ。これを満たさない
  構成で有効にすると `X-Forwarded-For` を詐称でき、IP別レート制限・ログイン
  試行制限を回避される。直接公開する場合は `0` のままにする。
- プロキシ側の上限: アップロード上限（`MML_SOURCE_MAX_BYTES` /
  `MML_ATTACHMENTS_TOTAL_MAX_BYTES`）より小さいボディ上限をプロキシに付けない
  （Caddy例は32MB）。コンパイルはキュー経由の非同期処理なので、長時間の
  リクエスト保持は不要。
- 証明書の自動更新が効いているか定期確認する（Caddyは自動。自前プロキシは
  その仕組みに従う）。

Caddyプロファイルを使う場合: `cp Caddyfile.example Caddyfile` し、`.env` に
`MML_DOMAIN`（公開ホスト名）、`MML_COOKIE_SECURE=1`、`MML_TRUST_PROXY=1` を
設定して `docker compose --profile caddy up -d`。自動証明書にはDNSがこの
ホストを指し、80/443が外部から到達できることが必要。`Caddyfile` が無いまま
起動するとディレクトリが作られて失敗するので、先にコピーすること。

## バックアップ自動化

既存CLI（`scripts/backup.ts` / `verify-backup.ts` / `restore-backup.ts`）を
定期実行する（P5-4。app内蔵スケジューラは持たない）。頻度・世代数・保存先・
暗号化は未確定（B4）で、初期値案は**日次・7世代・ローカル別ディレクトリ**。
設定で変更できる。暗号化は未対応なので、保存先のアクセス制御で守ること。

方法は3つ（どれか1つ）:

1. **Compose任意サービス**: `docker compose --profile backup up -d`。
   `scripts/backup-loop.sh` が作成→検証→世代整理を繰り返す。
   間隔 `MML_BACKUP_INTERVAL_SECONDS`（既定86400）、保持世代
   `MML_BACKUP_KEEP`（既定7、0で無制限）、失敗時リトライ
   `MML_BACKUP_RETRY_SECONDS`（既定3600）。保存先は `data` とは別の
   `backups` ボリューム。
2. **systemd timer**（非Docker、またはComposeをone-shot実行）:
   `scripts/systemd/mmlhub-backup.{service,timer}` を調整して配置。
   `Persistent=true` で停止中の分も後追い実行される。
3. **cron**: `scripts/cron.example`。取りこぼし補填がなく失敗が見えにくいので、
   可能なら1か2を推奨。

世代管理: 検証に成功した新しいセットができた後にのみ、`backup-*` の古い
世代を保持数まで削除する。失敗した回では何も削除しない。

失敗時の確認:

```bash
docker compose logs backup                 # Compose版
systemctl --failed; journalctl -u mmlhub-backup.service   # systemd版
docker compose --profile ops run --rm ops \
  node scripts/verify-backup.ts --from /backups/backup-<timestamp>
```

重要: 同一ホスト上のボリュームは災害対策にならない。バックアップセットを
定期的に別ホスト／別ストレージへコピーすること（方法は運用者任せ）。
復元訓練（別環境へ復元して登録・投稿・再生確認）も定期的に行う
（`PHASE5_TASKS.md` S4）。

### 復元手順（Compose）

```bash
docker compose stop app worker backup   # 書込を止める（必須）
# まずdry-runで検証と計画表示
docker compose --profile ops run --rm ops \
  node scripts/restore-backup.ts --from /backups/backup-<timestamp>
# 適用（既存データは *.pre-restore-<timestamp> に退避され、消えない）
docker compose --profile ops run --rm ops \
  node scripts/restore-backup.ts --from /backups/backup-<timestamp> --apply --force
docker compose --profile ops run --rm migrate   # 旧スキーマのバックアップなら
docker compose up -d
curl -fsS http://127.0.0.1:4173/readyz
```

退避された旧データは復元確認後に手動で削除する。非Dockerでも同様に
サーバー停止→`restore-backup.ts`（dry-run→`--apply --force`）→必要なら
`migrate.ts`→起動、の順。

## 障害対応

- **appが起動しない**: `docker compose logs app`。未適用マイグレーションが
  あると起動停止する仕様なので、`docker compose --profile ops run --rm ops
  node scripts/migrate.ts --status` で確認し、必要なら `migrate` を実行する。
- **worker停止／コンパイルが進まない**: appは応答し続け、ジョブはDBキューに
  残る。`docker compose ps` と `docker compose logs worker` を確認し、
  `docker compose restart worker` で再開する（キューは永続化されている）。
  メモリ上限で落ちる場合は異常入力か上限不足かをログで切り分け、
  `docker-compose.yml` の `mem_limit` 等を実測に基づき調整する。
- **/readyz異常**: `/healthz`（プロセス生存）と違い、`/readyz` はDB・blob・
  worker状態を含む。異常時はまず `docker compose ps`（app health）、
  workerの稼働、ディスク空き容量（`docker system df`、ボリュームの肥大）を
  確認する。
- **キュー滞留**: worker稼働中でも滞留する場合は、同時実行数
  （`MML_COMPILE_CONCURRENCY`）とタイムアウト（`MML_COMPILE_TIMEOUT_MS`）、
  異常入力による長時間ジョブを疑う。複数workerの同時claimで各ジョブが
  1回だけ実行されることは自動テストで確認済みだが、SQLite共有のため
  worker台数を増やす場合はDBロック競合を監視すること。
- **publishが503で返る**: app roleでジョブ完了待ちが
  `MML_JOB_WAIT_TIMEOUT_MS` を超えると503＋Retry-After＋ジョブ情報を返す。
  ジョブ自体はworkerで完了し、`/api/v1/compile-jobs/:id` で追跡できる。
  ただし限定公開の新規トークンはタイムアウト応答では返らないため、
  その場合はトークンの再発行（rotate）が必要。
- **ディスク逼迫**: blobとバックアップ世代が主因。`purge-deleted` /
  `gc-blobs`（いずれもdry-run既定、`--apply`で実行。バックアップと同時実行
  しない）と保持世代数の見直しを行う。
- **ログインできない（Cookie）**: HTTPS化したのに `MML_COOKIE_SECURE` が
  無効、または平文HTTPなのに有効、の不一致を疑う（前述）。
- **ビルド失敗**: ビルド時のみネットワークが必要。mucomDotNET取得や
  .NET SDK取得の失敗はネットワーク／上流リポジトリ状態を確認する。
  キャッシュが疑わしい場合は `docker compose build --no-cache`。

## 設定項目一覧

全項目と既定値は `.env.example` が正。主なもの:

| 変数 | 既定 | 説明 |
|---|---|---|
| `MML_BIND_ADDR` / `MML_HOST_PORT` | `127.0.0.1` / `4173` | Composeの公開アドレス／ポート |
| `MML_DOMAIN` | `localhost` | Caddyプロファイル用ホスト名 |
| `MML_ROLE` | `all` | `all`/`app`/`worker`（Composeではサービス毎に固定） |
| `HOST` / `PORT` | `127.0.0.1` / `4173` | 非Docker用（Composeでは固定） |
| `MML_DATA_DIR` | `./data` | データ置き場（Composeでは `/data` ボリューム） |
| `MML_DB_PATH` / `MML_BLOB_DIR` | data配下 | DB／blobの個別指定 |
| `MML_BACKUP_DIR` | data配下 `backups` | バックアップ保存先（Composeでは `/backups`） |
| `MML_COOKIE_SECURE` | production時ON | Cookie Secure属性。HTTPSでは必須ON |
| `MML_COOKIE_SAMESITE` | `Lax` | `Strict`も可 |
| `MML_TRUST_PROXY` | `0` | 信頼プロキシ配下でのみ `1` |
| `MML_REGISTRATION_MODE` | `invite` | `open`で自由登録 |
| `MML_SESSION_TTL_DAYS` / `MML_INVITE_TTL_DAYS` | `30` / `30` | セッション／招待の有効期間（未確定） |
| `MML_PASSWORD_MIN_LENGTH` | `8` | パスワード最小長（未確定） |
| `MML_LOGIN_MAX_FAILURES` / `MML_LOGIN_IP_MAX_FAILURES` / `MML_LOGIN_WINDOW_MINUTES` | `10` / `50` / `15` | ログイン試行制限 |
| `MML_SOURCE_MAX_BYTES` 等アップロード上限 | `.env.example`参照 | A11初期値 |
| `MML_COMPILE_CONCURRENCY` / `MML_COMPILE_TIMEOUT_MS` | `1` / `15000` | worker同時実行数／ツール別タイムアウト |
| `MML_COMPILE_RATE_*` / `MML_COMPILE_QUEUE_MAX` | `.env.example`参照 | コンパイルのレート制限・キュー上限（超過時429/503） |
| `MML_JOB_WAIT_TIMEOUT_MS` / `MML_WORKER_POLL_INTERVAL_MS` / `MML_STALE_RUNNING_SECONDS` | `120000` / `500` / 自動 | ジョブ待ち・workerポーリング・異常終了ジョブの再キュー |
| `MML_READYZ_*` / `MML_STRUCTURED_LOG` | `.env.example`参照 | /readyz判定と構造化ログ |
| `MML_DELETE_RETENTION_DAYS` / `MML_BLOB_GC_GRACE_DAYS` | `30` / `7` | 削除猶予／GC猶予（未確定） |
| `MML_BACKUP_INTERVAL_SECONDS` / `MML_BACKUP_KEEP` / `MML_BACKUP_RETRY_SECONDS` | `86400` / `7` / `3600` | バックアップ自動化（未確定の初期値案） |
| `MML_PHASE4` | （ON） | `0`でPhase 3エディタのみ |
| `MML_ADMIN_PASSWORD` | — | 初期管理者作成時のみ、その場で渡す。`.env`に保存しない |

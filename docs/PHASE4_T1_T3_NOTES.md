# Phase 4 T1〜T3 実装メモ

作成: 2026-12-22。PHASE4_TASKS.md の T1（DB基盤・マイグレーション・
blobストア）、T2（認証・招待・セッション）、T3（プロジェクト・下書き・
添付）の実装記録。設計正文書は PHASE4_DECISIONS.md /
PHASE4_DB_SCHEMA.md / PHASE4_API.md / PHASE4_SECURITY_AND_RIGHTS.md。
本書は設計との差異・暫定値・未確定のまま残した事項を明記する。
IMPLEMENTATION_STATUS.md の更新は統合時に行う（本タスクでは未変更）。

## 実装したもの

### T1
- SQLite接続（`node:sqlite`、外部依存なし）。WAL・foreign_keys・
  busy_timeout を有効化。`apps/api/src/db.ts`。
- マイグレーション機構: `apps/api/src/migrations/NNNN_*.sql` の連番SQL、
  `schema_migrations(version, name, checksum, applied_at)`、明示コマンド
  `node scripts/migrate.ts`（`--status` で未適用一覧）。
  各マイグレーションはトランザクション内で適用。適用済みファイルの
  改変はchecksum不一致で検出。DBがコードより新しい場合も停止。
  未適用マイグレーションがある状態でサーバーを起動すると停止する
  （設計の初期案どおり）。downマイグレーションは用意せず、
  バックアップ復元を正とする（設計で未確定のまま）。
- PHASE4_DB_SCHEMA §2 の全テーブル＋§3 のインデックス
  （`0001_phase4.sql`。T4〜T6用テーブルも含む）。
- 内容アドレスblobストア `apps/api/src/blob.ts`:
  SHA-256、`<blobDir>/ab/cd/<hash>` 配置、書き込み順序は
  一時ファイル→fsync→rename→DB記録。逆引き `references()` は
  参照しうる全テーブル列を走査。整合性チェック
  `checkIntegrity()` / `node scripts/check-blobs.ts` は
  DB→FS（欠落・サイズ不一致）と FS→DB（孤児）の両方向＋
  参照先blob行の欠落を報告のみ行う（自動修復しない）。
  未参照blobはGC候補として別枠で報告する（GC本体はT7）。
- データ置き場: 既定 `<repo>/data/`（gitignore追加済み）。
  `MML_DATA_DIR` / `MML_DB_PATH` / `MML_BLOB_DIR` で切替可能。

### T2
- `POST /api/v1/auth/register`（招待コード必須が既定、
  `MML_REGISTRATION_MODE=open` で自由登録に切替可能 = A1(d)）、
  `POST /api/v1/auth/login`、`POST /api/v1/auth/logout`、
  `GET/PATCH /api/v1/me`、`POST /api/v1/me/password`
  （現在パスワード確認必須、全セッション失効＋新規発行）。
  username変更は不可（B8）。usernameは大文字小文字を区別せず一意
  （未確定事項への暫定回答。表示は登録時の表記を保持）。
- 招待コード: 平文は発行時のみ表示、DBにはSHA-256ハッシュのみ。
  1回使用（登録トランザクション内で再確認）、有効期限・失効あり。
  発行/一覧/失効は管理者API `POST/GET /api/v1/admin/invites`、
  `DELETE /api/v1/admin/invites/{id}`（失効は理由必須、
  admin_actionsへ記録）。管理者操作の残り（非公開化・投稿停止・
  申立て）はT6。
- セッション: Cookie `mml_session`（HttpOnly、SameSite=Lax既定、
  Secureは設定時。後述）、DBにはトークンのSHA-256ハッシュのみ。
  有効期限・失効（ログアウト／パスワード変更）あり。
- CSRF: 状態変更系の認証済みリクエストは `X-CSRF-Token` ヘッダ必須。
  トークンのハッシュをsessionsに保存し、値は非HttpOnly Cookie
  `mml_csrf`（double-submit）とログイン/登録レスポンスで渡す。
  匿名の状態変更（登録/ログイン）は `Content-Type: application/json`
  必須とし、単純リクエスト型CSRFを塞ぐ。
- ログイン試行制限: ユーザー名単位・IP単位の失敗回数で429。
  存在しないユーザー名でもダミーハッシュ検証を行いタイミング差を消す。
- 初期管理者作成: `scripts/create-admin.ts`（後述の手順）。
  招待発行CLI `scripts/create-invite.ts` も用意。

### T3
- `POST/GET /api/v1/projects`、`GET/PATCH/DELETE /api/v1/projects/{id}`、
  `POST /api/v1/projects/{id}/unlisted-token`（再発行で旧トークン即失効）、
  `GET /api/v1/me/projects`、`GET /api/v1/users/{username}`（公開情報のみ）。
- 下書き: `GET/PUT /api/v1/projects/{id}/draft`（所有者のみ。
  管理者も404）。ソースは文字列（UTF-8）または
  `sourceBase64`＋`sourceEncoding`（utf-8 / shift_jis）で保存し、
  元バイト列を保持する。license_idは下書きに保持し公開時に
  バージョンへ固定される前提（T4）。
- 添付: `POST /api/v1/projects/{id}/draft/files`
  （JSON `{path, contentBase64}`。Phase 3のコンパイルAPIと同じ方式。
  multipartは標準ライブラリに無いため採用していない）、
  `GET/DELETE /api/v1/projects/{id}/draft/files/{path}`。
  相対パスはバックスラッシュ・先頭`./`を正規化した上で
  トラバーサル・絶対パス・ドライブレター・空/予約セグメント・
  深さ超過を拒否（PHASE0 §9の正規化と整合）。
  上限はA11初期値（ソース1MB・添付合計16MB・32ファイル）で設定可能。
  同一パス再アップロードは置換。`detected_type` はマジックバイトから
  推定し申告MIMEを信用しない。
- visibility / work_kind / license_id / source_download_enabled:
  作成・PATCHで設定可能。work_kind申告は作成時に必須（既定値で
  ごまかさない）。license_idの値域は07 §4の候補を
  `all-rights-reserved`（既定）/ `cc-by-4.0` / `cc-by-sa-4.0` /
  `cc-by-nc-4.0` / `cc-by-nc-sa-4.0` / `cc0-1.0` とした（ID表記は暫定）。
  限定公開トークンはハッシュのみ保存、無期限＋再発行可（A9）。
  提示方法は `?token=` または `X-Unlisted-Token` ヘッダ。
- 認可（PHASE4_API §4該当行）: 他人のprivate・トークンなしunlisted・
  管理者非公開・削除済みは存在しない場合と同じ404。
  下書きは所有者のみ（トークン保持者・管理者も不可）。
  管理者非公開でも所有者/管理者には状態（moderationState）を返す。
  ソース本文は下書き経由の所有者のみで、公開メタデータには含まれない。
- 投稿停止ユーザー: ログイン可、プロジェクト作成・visibility拡大・
  限定公開トークン再発行は403。下書き編集の可否は未確定のため
  設定 `MML_SUSPENDED_DRAFT_EDIT`（既定allow）で切替可能。
  削除は可（未確定事項への暫定回答）。
- 削除はソフトデリート（deleted_at＋purge_after）。
  物理削除・GCはT7。公開一覧 `GET /api/v1/projects` は
  公開済み（published_atあり）・public・非表示でないもののみ。
  検索はタイトル/説明/作者のLIKE（ワイルドカードはエスケープ）。
  一覧・検索の本実装はT5。
- バージョン一覧 `GET /api/v1/projects/{id}/versions` は読み取りのみ
  実装（作成＝公開はT4）。publish・compile-jobs・成果物・管理者操作・
  申立ては未実装（T4〜T6）。

## 設計との差異

1. **パスワードKDF: Argon2id → scrypt**（最重要）。
   設計はArgon2idだがNode標準ライブラリに無く、外部依存の追加は
   ライセンス確認が前提（AGENT_INSTRUCTIONS §3）のため、
   弱い方式へ黙って落とすのではなく `node:crypto` の scrypt
   （N=65536, r=8, p=1, 64バイト出力、ランダムソルト）を採用した。
   保存形式は自己記述的（`scrypt$N$r$p$salt$hash`）で、
   将来Argon2id実装を追加すればログイン時に透過的に移行できる
   （`needsRehash` 判定あり）。Argon2id依存の採用可否は
   ライセンス確認の上で別途判断すること。
2. スキーマへの追加カラム/テーブル（T1〜T3に必須のもの）:
   `users.username_lower`（大文字小文字を区別しない一意性）、
   `users.display_name`（PATCH /me の表示名）、
   `sessions.csrf_token_hash`、`invites.created_at`、
   `draft_files`（設計の初期案どおり下書き添付を別テーブル化）、
   `login_attempts`（試行制限の記録。パスワードは含まない）、
   `schema_migrations.checksum`。
3. ID形式はUUID（設計で「ULID/UUID等、実装時に固定」とされていた点の
   暫定固定。URLはIDベース）。
4. CookieのSecure属性は既定OFF（ローカルHTTP開発のため）。
   `MML_COOKIE_SECURE=1` または `NODE_ENV=production` でON。
   HTTPS公開時は必ずONにすること。
5. サーバー起動時のPhase 4有効化: `node apps/api/src/server.ts` は
   既定でPhase 4を有効化し、未適用マイグレーションがあれば停止する。
   Phase 3エディタのみ使う場合は `MML_PHASE4=0`。
   `createAppServer()` をプログラムから呼ぶ場合は既定OFF
   （`MML_PHASE4=1` または `MML_DATA_DIR` 指定時のみON）で、
   既存Phase 3テスト・ツールは影響を受けない。
6. visibility変更と公開判定: 公開（publish、コンパイル成功必須A8）は
   T4のため、現時点では所有者がvisibilityをpublic/unlistedにすると
   メタデータ（タイトル等）はその範囲で見える。ソース本文は
   下書き経由の所有者のみに限られ、公開一覧にも
   published_at が無いものは出ない。T4でpublishフローと
   visibility遷移の関係を確定すること。
7. エラー形式は `{error: {code, message}}`（05 §5）。
   Phase 3 APIの `{error: string}` はそのまま。

## 設定（未確定事項は設定値として切り出し済み）

| 環境変数 | 既定 | 意味 |
|---|---|---|
| `MML_DATA_DIR` | `<repo>/data` | データ置き場 |
| `MML_DB_PATH` / `MML_BLOB_DIR` | data配下 | DB / blobの個別指定 |
| `MML_PHASE4` | （起動時ON） | `0`でPhase 3のみ |
| `MML_REGISTRATION_MODE` | `invite` | `open`で自由登録 |
| `MML_SESSION_TTL_DAYS` | 30 | セッション有効期間（未確定） |
| `MML_INVITE_TTL_DAYS` | 30 | 招待コード有効期間。0で無期限（未確定） |
| `MML_COOKIE_SECURE` | production時のみON | Cookie Secure属性 |
| `MML_COOKIE_SAMESITE` | `Lax` | `Strict`も可 |
| `MML_PASSWORD_MIN_LENGTH` | 8 | パスワード最小長（未確定） |
| `MML_LOGIN_MAX_FAILURES` | 10 | ユーザー名単位の失敗上限 |
| `MML_LOGIN_IP_MAX_FAILURES` | 50 | IP単位の失敗上限 |
| `MML_LOGIN_WINDOW_MINUTES` | 15 | 試行制限の窓 |
| `MML_SOURCE_MAX_BYTES` | 1048576 | ソース上限（A11） |
| `MML_ATTACHMENTS_TOTAL_MAX_BYTES` | 16777216 | 添付合計上限（A11） |
| `MML_ATTACHMENTS_MAX_FILES` | 32 | 添付ファイル数上限（A11） |
| `MML_ATTACHMENT_PATH_MAX_DEPTH` | 8 | 添付パスの深さ上限 |
| `MML_DELETE_RETENTION_DAYS` | 30 | ソフトデリート猶予（未確定） |
| `MML_SUSPENDED_DRAFT_EDIT` | `allow` | 投稿停止時の下書き編集（未確定） |

## 初期管理者の作成手順

```bash
node scripts/migrate.ts                       # DB作成・マイグレーション適用
MML_ADMIN_PASSWORD='...' node scripts/create-admin.ts --username admin
node apps/api/src/server.ts                   # http://127.0.0.1:4173/
```

- パスワードは環境変数 `MML_ADMIN_PASSWORD` で渡すのが推奨
  （シェル履歴に残らない）。`--password` 引数も可だが非推奨。
  平文は保存・表示されない（scryptハッシュのみ）。
- 既に管理者がいる場合は拒否される。追加する場合は
  `--allow-additional-admin` を明示する。
- 招待コードは管理者ログイン後に `POST /api/v1/admin/invites`、
  または `node scripts/create-invite.ts --created-by admin` で発行。
  平文コードは発行時に1回だけ表示される。
- データ置き場を変える場合は全コマンドに同じ `MML_DATA_DIR` を付ける。

## 未確定のまま残した事項

- Argon2id依存の採用（ライセンス確認後）。
- セッション/招待の有効期間、ログイン制限値、パスワードポリシー、
  削除猶予日数、投稿停止時の下書き編集・削除可否（上表の設定値）。
- 成果物ダウンロードの設定分離（artifact_download_enabledは予約のみ）。
- ページネーションはオフセット方式の暫定実装（上限100件）。
- 限定公開トークンを `?token=` で渡すとサーバーログに残りうる。
  ログ設計（06 §5）と合わせてT5/T8で確認すること。
  ヘッダ提示も可能。
- タグ付けAPI、公開フロー、コンパイル統合、管理者操作、申立て、
  削除GC・バックアップはT4〜T7。

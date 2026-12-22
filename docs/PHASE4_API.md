# Phase 4 API一覧と認可ルール

作成: 2026-12-22。設計レビュー用であり、実装は未開始。
前提: PHASE4_DECISIONS.md、05_DATA_MODEL_AND_API.md §3〜§5、
PHASE4_DB_SCHEMA.md。既存Phase 3のローカルAPI
（`/api/samples`、`/api/compile`、`/api/artifacts/...`、`/api/capabilities`）は
開発用として残し、Phase 4の公開APIは `/api/v1/` 配下に新設する。
Backend Adapter契約とトレース形式は変更しない。

## 1. 共通ルール

- JSON APIはUTF-8、日時はUTC ISO 8601、エラーは安定した `code` と
  人間向け `message`（05 §5）。
- 認可失敗時に非公開作品・管理者非公開作品の存在を漏らさない
  （存在しない場合と同じ404を返す。管理者と所有者には状態を返す）。
- ページネーションはカーソル方式かオフセット方式か**未確定**
  （初期案: オフセット＋上限件数）。
- 認証はセッションCookie（A2）。状態変更系はCSRF対策必須（06 §4）。
- レート制限・ログイン試行制限（06 §4）。具体値は未確定（B2）。
- 大きな成果物はストリーミングで返す。署名付きURLの要否は未確定。

## 2. 認可の主体

| 主体 | 説明 |
|---|---|
| 匿名 | 未ログイン |
| トークン保持者 | 限定公開URLのトークンを提示した者（ログイン有無を問わない） |
| 一般ユーザー | ログイン済み、対象作品の所有者ではない |
| 所有者 | 対象作品のowner |
| 投稿停止ユーザー | ログイン可、投稿・公開系操作は不可 |
| 管理者 | role=admin |

作品の可視性は visibility（所有者設定）と moderation_state（管理者措置）の
両方で決まる。`hidden_by_admin` / `deleted_by_admin` の作品は、
所有者と管理者以外には存在しないものとして扱う（限定公開トークンも無効）。

## 3. エンドポイント一覧（案）

### Auth / アカウント
| メソッド・パス | 主体 | 備考 |
|---|---|---|
| POST /api/v1/auth/register | 匿名 | 招待コード必須（A1。設定で自由登録に切替可能な形） |
| POST /api/v1/auth/login | 匿名 | 試行制限あり |
| POST /api/v1/auth/logout | ログイン | セッション失効 |
| GET /api/v1/me | ログイン | 自分の情報。emailは本人のみ |
| PATCH /api/v1/me | ログイン | 表示名等。username変更は初期不可（B8） |
| GET /api/v1/users/{username} | 匿名可 | 公開プロフィール＋公開作品一覧 |
| POST /api/v1/me/password | ログイン | 現在パスワード確認必須。リセット手段は未確定（A2） |

### プロジェクト（作品）
| メソッド・パス | 主体 | 備考 |
|---|---|---|
| GET /api/v1/projects | 匿名可 | 公開作品の新着一覧＋タイトル/作者検索（A15）。管理者非公開は除外 |
| POST /api/v1/projects | ログイン（投稿停止不可） | 下書きとして作成 |
| GET /api/v1/projects/{id} | 可視性に従う | public:誰でも / unlisted:トークン保持者・所有者・管理者 / private:所有者・管理者 |
| PATCH /api/v1/projects/{id} | 所有者 | タイトル・説明・visibility・work_kind・source_download_enabled等 |
| DELETE /api/v1/projects/{id} | 所有者 | ソフトデリート（PHASE4_DB_SCHEMA §6） |
| POST /api/v1/projects/{id}/unlisted-token | 所有者 | トークン再発行（旧トークン失効、A9） |
| GET /api/v1/me/projects | ログイン | 自分の作品一覧（下書き・非公開・管理者非公開状態を含む） |

### 下書き・バージョン
| メソッド・パス | 主体 | 備考 |
|---|---|---|
| GET /api/v1/projects/{id}/draft | 所有者 | |
| PUT /api/v1/projects/{id}/draft | 所有者（投稿停止時は不可か未確定） | 自動保存。ソース＋添付一覧＋license_id |
| POST /api/v1/projects/{id}/draft/files | 所有者 | 添付アップロード。上限A11、相対パス検証 |
| DELETE /api/v1/projects/{id}/draft/files/{path} | 所有者 | |
| POST /api/v1/projects/{id}/publish | 所有者（投稿停止不可） | コンパイル成功必須（A8）。成功時に不変バージョン確定（A10） |
| GET /api/v1/projects/{id}/versions | 可視性に従う | バージョン一覧 |
| GET /api/v1/projects/{id}/versions/{n} | 可視性に従う | バージョン詳細（ライセンス・backendVersion等） |

### ソース・成果物・トレース（閲覧／ダウンロード／再利用の分離、採用時修正4）
| メソッド・パス | 主体 | 備考 |
|---|---|---|
| GET /api/v1/projects/{id}/versions/{n}/source | 可視性に従う | ソース**閲覧**（トレース表示用）。ダウンロード可否とは独立 |
| GET /api/v1/projects/{id}/versions/{n}/source/download | 可視性＋source_download_enabled | ソース＋添付の**ダウンロード**（形式はzip等、未確定） |
| GET /api/v1/projects/{id}/versions/{n}/artifacts | 可視性に従う | 成果物一覧（kind・size・生成条件） |
| GET /api/v1/projects/{id}/versions/{n}/artifacts/{kind} | 可視性＋ダウンロード設定 | MUB/VGM等。WAVはキャッシュ経由（A5） |
| GET /api/v1/projects/{id}/versions/{n}/trace | 可視性に従う | TraceDocument。precisionとsourceHashを含む |
| GET /api/v1/projects/{id}/versions/{n}/audio | 可視性に従う | 再生用WAV（ストリーミング）。ダウンロード可否とは独立に再生は可 |

再利用許可はAPIの認可ではなく作品ライセンス（license_id）の表示で表す。
「ダウンロードできる＝再利用してよい」ではないことをUI文面で明示する。
成果物ダウンロードを設定分離するかは未確定（PHASE4_DECISIONS A7）。

### コンパイル
| メソッド・パス | 主体 | 備考 |
|---|---|---|
| POST /api/v1/compile-jobs | ログイン | 下書き対象。Adapter経由、隔離worker実行（06 §2） |
| GET /api/v1/compile-jobs/{jobId} | 依頼者・管理者 | 状態・診断 |
| GET /api/v1/backends / GET /api/v1/formats | 匿名可 | capability申告（実測済みのみ） |

未ログインの試しコンパイル（Phase 3エディタ相当）を公開APIで許すかは
**未確定**（悪用・負荷対策とセットで判断）。

### 管理者（採用時修正3）
| メソッド・パス | 主体 | 備考 |
|---|---|---|
| GET /api/v1/admin/projects | 管理者 | 全作品（管理者非公開・削除済み含む）検索 |
| POST /api/v1/admin/projects/{id}/hide | 管理者 | 理由必須。admin_actionsへ記録 |
| POST /api/v1/admin/projects/{id}/restore | 管理者 | 非公開化解除。元のvisibilityに戻る |
| POST /api/v1/admin/projects/{id}/delete | 管理者 | deleted_by_admin化。物理削除は猶予・保持規則に従う |
| GET /api/v1/admin/users | 管理者 | |
| POST /api/v1/admin/users/{id}/suspend-posting | 管理者 | 理由必須。既存作品の扱いは未確定（初期案: そのまま） |
| POST /api/v1/admin/users/{id}/unsuspend-posting | 管理者 | |
| POST /api/v1/admin/invites | 管理者 | 招待コード発行（平文は発行時のみ表示） |
| DELETE /api/v1/admin/invites/{id} | 管理者 | 失効 |
| GET /api/v1/admin/actions | 管理者 | 管理操作記録の閲覧（追記のみ、編集・削除APIなし） |
| GET /api/v1/admin/rights-claims | 管理者 | 申立て一覧 |
| PATCH /api/v1/admin/rights-claims/{id} | 管理者 | 状態遷移・判断記録。非公開化操作と連動 |

### 権利侵害申立て（採用時修正1）
| メソッド・パス | 主体 | 備考 |
|---|---|---|
| POST /api/v1/rights-claims | **未確定** | フォーム受付にするか、メール窓口のみにするか未確定。フォーム化する場合は匿名可＋悪用対策（レート制限等）が前提 |

ユーザー向け通報（作品を通報するボタン）は後回し（採用時修正3）。
申立ては権利者からの連絡を想定し、一般ユーザーの通報とは区別する。

## 4. 認可マトリクス（作品操作）

| 操作 | 匿名 | トークン保持者 | 一般ユーザー | 所有者 | 投稿停止（所有者） | 管理者 |
|---|---|---|---|---|---|---|
| public作品の閲覧・再生・ソース閲覧 | ○ | ○ | ○ | ○ | ○ | ○ |
| unlisted作品の閲覧・再生・ソース閲覧 | ×（404） | ○ | ×（404） | ○ | ○ | ○ |
| private作品の閲覧 | ×（404） | ×（404） | ×（404） | ○ | ○ | ○ |
| 管理者非公開作品の閲覧 | ×（404） | ×（404） | ×（404） | ○（状態表示） | ○（状態表示） | ○ |
| ソースDL（設定ON時） | 可視性に従う | 可視性に従う | 可視性に従う | ○ | ○ | ○ |
| ソースDL（設定OFF時） | × | × | × | ○ | ○ | ○ |
| 下書き編集・公開 | × | × | × | ○ | ×（編集可否は未確定） | ×（代理投稿はしない初期案） |
| 作品削除 | × | × | × | ○ | ○か未確定 | ○（管理者削除として記録） |
| 非公開化・復旧・投稿停止 | × | × | × | × | × | ○ |

## 5. 未確定事項

- ページネーション方式、検索の詳細（FTS5導入時期）
- ソースダウンロードの形式（単体ファイル／添付込みzip）
- 成果物ダウンロードの設定分離
- 未ログイン試しコンパイルの可否
- 権利侵害申立ての受付手段
- 投稿停止ユーザーの下書き編集・削除可否
- 署名付きURLの要否、レート制限の具体値

# Phase 4 DBスキーマとマイグレーション計画

作成: 2026-12-22。設計レビュー用であり、実装は未開始。
前提: PHASE4_DECISIONS.md（推奨案採用＋修正6件）、05_DATA_MODEL_AND_API.md。
既存のBackend Adapter契約（packages/backend-contract）、トレースデータ形式
（packages/trace）、コンパイル結果のバージョン管理
（sourceHash＋backendVersionへの紐付け、01 §2.2）は変更しない。

## 1. 方針

- DBはSQLite（A3）。リポジトリ層で抽象化し、PostgreSQL移行余地を残す。
- ファイル実体（ソース・添付・成果物・トレース）はローカルFSの
  内容アドレスblobに置き（A4）、DBにはハッシュ参照とメタデータのみ持つ。
- 公開済みバージョンは不変（A10）。下書きは別テーブルで上書き保存する。
- 所有者の公開設定（visibility）と管理者措置（moderation_state）は
  別カラムで持つ。管理者非公開化を解除すれば元の公開範囲に戻る。
- 削除はソフトデリート→猶予→物理削除の二段階（§6）。猶予日数は未確定。
- 日時はUTC ISO 8601文字列（05 §5）。IDは推測困難なランダムID
  （ULID/UUID等。形式の最終決定は実装時、URLに使うため先に固定する）。

## 2. テーブル定義（案）

### users
| カラム | 型 | 制約・備考 |
|---|---|---|
| id | TEXT | PK |
| username | TEXT | UNIQUE（大文字小文字の扱いは未確定）、初期は変更不可（B8） |
| email | TEXT | NULL可、非公開（A2） |
| password_hash | TEXT | Argon2id |
| role | TEXT | `user` / `admin`（moderatorは将来。05の3値から初期は2値） |
| status | TEXT | `active` / `posting_suspended` / `deleted` |
| posting_suspended_at / posting_suspended_reason | TEXT | 管理者措置（採用時修正3）。理由は管理操作記録にも残す |
| created_at / updated_at | TEXT | |
| deleted_at | TEXT | ソフトデリート時刻 |

### invites（招待制 A1）
| カラム | 型 | 制約・備考 |
|---|---|---|
| id | TEXT | PK |
| code_hash | TEXT | UNIQUE。コード平文は保存しない |
| created_by | TEXT | FK users |
| expires_at | TEXT | NULL可。有効期限の要否は未確定 |
| used_by / used_at | TEXT | 使用済み判定。使用回数は1回を初期案（未確定） |
| revoked_at | TEXT | 失効 |

### sessions
| カラム | 型 | 制約・備考 |
|---|---|---|
| id | TEXT | PK。Cookieにはランダムトークン、DBにはそのハッシュ |
| user_id | TEXT | FK users |
| created_at / expires_at / last_seen_at | TEXT | 有効期間は未確定 |
| revoked_at | TEXT | ログアウト・投稿停止時の失効 |

### projects
| カラム | 型 | 制約・備考 |
|---|---|---|
| id | TEXT | PK。作品URLはIDベース（B8） |
| owner_id | TEXT | FK users |
| title / description | TEXT | |
| format_id | TEXT | 例 `mucom88-muc`。AdapterのFormatIdと一致 |
| visibility | TEXT | `public` / `unlisted` / `private`（所有者設定） |
| moderation_state | TEXT | `normal` / `hidden_by_admin` / `deleted_by_admin`（管理者措置、所有者設定とは独立） |
| work_kind | TEXT | `original` / `arrangement` / `ear_copy`（種別申告 A12） |
| source_download_enabled | INTEGER | 既定1（A7）。閲覧・再利用許可とは別概念 |
| artifact_download_enabled | INTEGER | 成果物DLを別設定にするか**未確定**。分ける場合の置き場として定義 |
| unlisted_token_hash | TEXT | 限定公開トークンのハッシュ。無期限＋再発行可（A9） |
| latest_version_id | TEXT | FK project_versions、NULL可（未公開） |
| created_at / updated_at / published_at | TEXT | |
| deleted_at / purge_after | TEXT | ソフトデリートと物理削除予定（§6） |

ソース閲覧可否は原則visibilityに従う（public/unlistedは閲覧可、
privateは所有者のみ）。閲覧自体をOFFにする設定は初期案では持たない
（トレース表示の前提のため）。持つかどうかは設計レビュー確認事項。

### project_drafts（下書き、A10）
| カラム | 型 | 制約・備考 |
|---|---|---|
| project_id | TEXT | PK、FK projects。1プロジェクト1下書き |
| source_blob_ref | TEXT | FK blobs |
| source_encoding | TEXT | 元ソースの文字コード（01 §2.1） |
| license_id | TEXT | 公開時にバージョンへ固定される |
| updated_at | TEXT | 自動保存のたび更新 |
| last_compile_job_id | TEXT | FK compile_jobs、NULL可 |

### project_versions（公開時に確定する不変バージョン）
| カラム | 型 | 制約・備考 |
|---|---|---|
| id | TEXT | PK |
| project_id | TEXT | FK projects |
| version_number | INTEGER | UNIQUE(project_id, version_number) |
| source_blob_ref / source_hash | TEXT | source_hashはAdapterのCompileResult.sourceHashと一致させる |
| source_encoding | TEXT | |
| dependency_manifest | TEXT | JSON。添付相対パス＋contentHashの一覧（正規化済み） |
| dependency_manifest_hash | TEXT | キャッシュ識別・再現性確認用 |
| license_id | TEXT | このバージョンに固定（A6。変更は新規バージョンのみ） |
| backend_id / backend_version | TEXT | 公開判定に使ったコンパイルの記録 |
| compile_status | TEXT | 公開は成功必須（A8）なので原則 `succeeded` |
| changelog | TEXT | NULL可 |
| created_at | TEXT | |

### project_files（バージョンに属する添付）
| カラム | 型 | 制約・備考 |
|---|---|---|
| id | TEXT | PK |
| project_version_id | TEXT | FK project_versions |
| relative_path | TEXT | 正規化済み相対パス（サブディレクトリ可、`..`・絶対パス禁止） |
| blob_ref | TEXT | FK blobs |
| size_bytes / content_hash | INTEGER / TEXT | |
| detected_type | TEXT | 内容から推定（06 §3。申告MIMEを信用しない） |
| | | UNIQUE(project_version_id, relative_path) |

下書き側の添付は draft_files（同形、project_id参照）として別に持つか、
下書き保存時にバージョン未満のスナップショットを作るかは未確定。
初期案は draft_files を分ける（下書きは上書きされるため）。

### blobs（内容アドレス保存の台帳）
| カラム | 型 | 制約・備考 |
|---|---|---|
| hash | TEXT | PK。内容ハッシュ（アルゴリズムは実装時固定、例SHA-256） |
| size_bytes | INTEGER | |
| storage_path | TEXT | ハッシュから導出可能なら保存不要。移行容易性のため保持も可 |
| created_at | TEXT | |
| last_referenced_at | TEXT | GC判定用（§6） |

参照カウントは保存せず、参照元テーブルからの逆引きで算出する
（カウントずれ防止）。GCは「どのテーブルからも参照されず、
猶予期間を過ぎたblob」を物理削除する。

### compile_jobs
| カラム | 型 | 制約・備考 |
|---|---|---|
| id | TEXT | PK |
| project_version_id / draft_project_id | TEXT | どちらか一方（CHECK制約） |
| requested_by | TEXT | FK users |
| status | TEXT | `queued` / `running` / `succeeded` / `failed` / `cancelled`（05） |
| backend_id / backend_version | TEXT | 実行したAdapterの記録 |
| source_hash / dependency_manifest_hash | TEXT | 入力の固定 |
| options_hash | TEXT | 正規化済みコンパイル設定のハッシュ |
| diagnostics | TEXT | JSON。row/col付き診断（AdapterのDiagnostic形式のまま） |
| error_code | TEXT | 安定したコード（05 §5） |
| queued_at / started_at / finished_at | TEXT | |

### artifacts
| カラム | 型 | 制約・備考 |
|---|---|---|
| id | TEXT | PK |
| compile_job_id | TEXT | FK compile_jobs |
| kind | TEXT | `mub` / `vgm` / `wav` / `trace` / `other`（AdapterのArtifactKind） |
| media_type / filename | TEXT | filenameは安全な内部名＋元名メタデータ（06 §3） |
| blob_ref | TEXT | FK blobs |
| size_bytes | INTEGER | |
| metadata | TEXT | JSON |

### trace_documents
| カラム | 型 | 制約・備考 |
|---|---|---|
| id | TEXT | PK |
| compile_job_id | TEXT | FK compile_jobs |
| source_hash | TEXT | トレースとソースの紐付け（04 §6のhashガード） |
| sample_rate / duration_samples | INTEGER | |
| events_blob_ref | TEXT | FK blobs。TraceDocument JSON実体 |
| precision | TEXT | `source-accurate` / `approximate` / `none`（04 §7） |

### artifact_cache（WAV等オンデマンド生成のキャッシュ、A5＋採用時修正5）
キャッシュ識別子は次をすべて含む複合キーとする。
ソースハッシュ単独では識別しない。

| カラム | 型 | 制約・備考 |
|---|---|---|
| cache_key | TEXT | PK。下記要素の正規化JSONのハッシュ |
| source_hash | TEXT | |
| dependency_manifest_hash | TEXT | 添付集合が変われば別物 |
| backend_id / backend_version | TEXT | バックエンド更新で自動的に別キーになる |
| options_hash | TEXT | コンパイル/レンダリング設定（正規化JSON） |
| output_kind | TEXT | 例 `wav` |
| output_format | TEXT | 例 `wav:55467hz:16bit:stereo`。形式パラメータを明示 |
| blob_ref | TEXT | FK blobs |
| size_bytes / created_at / last_accessed_at | | LRU的失効の材料 |

失効方針（容量上限・保持期間）は未確定。キーが変われば旧キャッシュは
参照されなくなるため、GC（§6）で回収できる。

### tags / project_tags
tags(id, name UNIQUE)、project_tags(project_id, tag_id)。
タグ付けのみ先行し、検索対象化は後（A15）。タグの正規化規則は未確定。

### rights_claims（権利侵害申立て、採用時修正1）
| カラム | 型 | 制約・備考 |
|---|---|---|
| id | TEXT | PK |
| project_id | TEXT | FK projects |
| claimant_contact | TEXT | 申立人の連絡先。公開しない |
| claim_detail | TEXT | 申立て内容 |
| status | TEXT | `received` / `under_review` / `action_taken` / `rejected` / `restored` |
| provisional_hidden_at | TEXT | 暫定非公開化の時刻 |
| decided_by / decided_at / decision_note | TEXT | 判断記録 |
| created_at / updated_at | TEXT | |

申立て受付手段（フォーム／メール）と、申立人情報の保持期間は未確定
（法務確認事項）。

### admin_actions（管理操作記録、採用時修正3）
| カラム | 型 | 制約・備考 |
|---|---|---|
| id | TEXT | PK |
| admin_user_id | TEXT | FK users |
| action | TEXT | `hide_project` / `restore_project` / `delete_project` / `suspend_posting` / `unsuspend_posting` / `revoke_invite` 等 |
| target_type / target_id | TEXT | project / user / invite 等 |
| reason | TEXT | 必須。空文字禁止を初期案とする |
| related_claim_id | TEXT | FK rights_claims、NULL可 |
| created_at | TEXT | 追記のみ。UPDATE/DELETEをアプリ層で禁止する |

## 3. インデックス（初期案）

- projects(visibility, moderation_state, published_at DESC) — 新着一覧
- projects(owner_id, updated_at DESC) — 自分の作品
- project_versions(project_id, version_number DESC)
- compile_jobs(status, queued_at) — キュー取得
- artifacts(compile_job_id), trace_documents(compile_job_id)
- project_files(blob_ref), artifacts(blob_ref) 等 — blob逆引き（GC）
- admin_actions(target_type, target_id, created_at)
- rights_claims(project_id, status)
- タイトル/作者検索（A15）はLIKEから開始。全文検索（FTS5）導入は未確定。

## 4. マイグレーション計画

- マイグレーションは連番SQLファイル（`migrations/0001_*.sql` 形式）を
  リポジトリで管理し、`schema_migrations(version, applied_at)` で適用状態を持つ。
- 適用はアプリ起動時ではなく明示コマンドで行う（セルフホスト運用で
  意図しない変更を避ける）。起動時に未適用マイグレーションがあれば
  警告して停止するか継続するかは未確定（初期案は停止）。
- 各マイグレーションはトランザクション内で実行する（SQLiteのDDLは
  トランザクション可能）。失敗時はロールバックし、DBファイルの
  バックアップから復旧する手順を運用文書に書く（Phase 5）。
- 破壊的変更（カラム削除・型変更）は「追加→移行→削除」の段階を踏み、
  1マイグレーションで完結させない。
- ロールバック用SQLは原則用意せず、バックアップ復元を正とするか、
  downマイグレーションを必須にするかは未確定。
- テスト: 空DBへの全適用、旧バージョンDBへの適用、適用後の
  スキーマ検証を自動テストに含める（PHASE4_TASKS.md）。

## 5. blobとの整合性

- blob書き込みは「一時ファイルへ書く→fsync→ハッシュ名へrename→
  DBトランザクションで参照を記録」の順とし、DBが存在しないblobを
  参照する状態を作らない。逆（参照されないblob）はGCで回収する。
- blob実体が欠けた参照を検出する整合性チェック（DB→FS、FS→DBの
  両方向）を運用コマンドとして用意する。検出時の自動修復はしない
  （報告のみ）ことを初期案とする。

## 6. 削除・保持・物理削除（採用時修正6）

- 作品削除（所有者）: projects.deleted_at を立て、即時に全公開経路
  （一覧・検索・限定公開トークン・成果物URL）から外す。
  猶予期間（日数は**未確定**、例30日）経過後に物理削除する:
  versions/files/artifacts/trace/cacheの参照を外し、参照されなくなった
  blobをGCで消す。プロジェクト行自体も物理削除するか、
  墓標（tombstone）として残すかは未確定。
- 管理者削除: moderation_state=`deleted_by_admin` とし、所有者削除と
  区別する。権利侵害申立て対応中の作品は、判断完了まで物理削除しない
  （証拠保持。保持範囲・期間は法務確認事項で**未確定**）。
- アカウント削除: 初期実装に含めるか未確定（01 §5ではP1）。
  含める場合、所有作品の扱い（同時削除／匿名化して残す）は未確定。
- 管理操作記録（admin_actions）と権利侵害申立て記録は、作品物理削除後も
  保持する（監査のため）。保持期間は未確定。
- バックアップからの物理削除の反映: バックアップ世代が残る間は
  削除済みデータがバックアップ内に存在し得る。この扱い（世代保持期間と
  削除猶予の関係）は未確定であり、規約文面にも関わる（法務確認事項）。

## 7. バックアップ整合性（採用時修正6）

- SQLiteはWALモードとし、バックアップはオンラインバックアップ
  （`VACUUM INTO` または backup API）で一貫したDBスナップショットを取る。
  ファイル単純コピーはしない。
- blobは内容アドレスのため、DBスナップショット時点の参照集合に対して
  「不足なく存在すること」が整合条件になる。手順案:
  1. DBスナップショットを取得し、その時点の参照blob一覧を記録する
     （マニフェスト: hash＋size）。
  2. blobディレクトリを同期する（追記のみでよい。内容アドレスのため
     上書き競合がない）。
  3. マニフェストと実体を照合し、不足があればバックアップを失敗とする。
- 復元時はDBとblobを同一世代で戻し、整合性チェック（§5）を
  通してから公開する。世代保持数・頻度・保存先は未確定（B4）。
- 自動化（定期実行・世代管理）はPhase 5。Phase 4では手順と
  整合性チェックの実装までを範囲とする。

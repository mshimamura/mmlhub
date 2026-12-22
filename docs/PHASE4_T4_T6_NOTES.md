# Phase 4 T4・T6 実装メモ

作成: 2026-12-22。PHASE4_TASKS.md の T4（コンパイル統合・成果物・
WAVキャッシュ）と T6（管理者操作・権利侵害申立て）の実装記録。
設計正文書は PHASE4_DECISIONS.md / PHASE4_DB_SCHEMA.md /
PHASE4_API.md / PHASE4_SECURITY_AND_RIGHTS.md。本書は設計との差異・
暫定値・未確定のまま残した事項を明記する。
IMPLEMENTATION_STATUS.md の更新は統合時に行う（本タスクでは未変更）。
apps/web/（T5）は未変更。パスワードKDFは T1〜T3 の scrypt 暫定のまま。

## 実装したもの

### T4

- 下書きコンパイルジョブ: `POST /api/v1/compile-jobs`（202、所有者のみ。
  他人・管理者は404）、`GET /api/v1/compile-jobs/{id}`（依頼者・管理者。
  状態・診断・成果物メタデータ・確定バージョン番号）。
  `GET /api/v1/backends` / `GET /api/v1/formats`（匿名可、capability申告）。
- ジョブ実行はDBキュー＋同一プロセス内ワーカー。同時実行数は
  `MML_COMPILE_CONCURRENCY`（既定1、WAV生成と共有）。
  既存Adapter＋隔離runner経由で、Adapter契約・トレース形式・
  sourceHash＋backendVersion紐付けは変更していない。
  ジョブには入力スナップショット（ソースblob・依存マニフェスト・
  正規化オプション・公開先visibility・ライセンス・changelog）を
  固定する（マイグレーション `0002_phase4_compile_admin.sql`）ため、
  キュー待ち中に下書きが変わっても投入時点の内容をコンパイルする。
  起動時に `running` のまま残ったジョブは再キューされ、
  バージョン作成は `compile_job_id` で冪等（クラッシュ復旧テストあり）。
- publish: `POST /api/v1/projects/{id}/publish`（所有者のみ、投稿停止不可、
  CSRF必須）。コンパイル成功必須（A8）。成功時に不変バージョンを確定し
  （A10、ライセンス・backendId/Version・options・依存マニフェストhashを
  バージョンに固定）、`latest_version_id` と `published_at`（初回のみ）を
  更新する。失敗時は422＋診断を返し、バージョンもvisibilityも変えない。
  添付欠落（missing-dependency）・空下書き・未対応形式は弾く。
  既定はジョブ完了まで待って201/422を返し、`{wait:false}` で202＋
  ジョブポーリングも可能（応答形式は設計未確定のため暫定）。
  同一プロジェクトのpublish多重投入は409。
- visibility遷移の確定（T1〜T3メモの宿題）: visibilityは「意図する
  公開範囲」であり、非所有者には公開済みバージョンがある場合にのみ
  有効になる。未公開作品はpublic/unlisted設定でもメタデータ含め404で、
  一覧・検索・ユーザーページにも出ない。公開後にvisibilityを広げる
  操作は、コンパイル済みバージョンの公開として即時有効（下書きの
  未公開変更は露出しない）。publish時に `visibility` を指定でき、
  unlistedトークンが未発行なら発行して平文を1回だけ返す
  （DB・ジョブにはハッシュのみ）。
- 成果物・トレース保存: MUB/VGM/traceを `artifacts`、トレースを
  `trace_documents` にblob保存。保存前に実体検証する（空でない、
  VGMヘッダとtotalSamples、traceのsourceHash一致＝04 §6ハッシュガード）。
  壊れた成果物は保存・公開しない。特にADPCMエントリ1件時のVGM欠陥
  （PHASE0 §9.2）は、MUB＋traceの本コンパイルとは分けてVGM生成を試み、
  失敗時は警告診断 `artifact-unavailable` を残してVGM行を作らない。
  曲自体の公開・再生・トレースは可能で、VGMダウンロードは404になる。
- WAVオンデマンド生成＋キャッシュ: `GET .../versions/{n}/audio`
  （再生、Range対応）と成果物DL `artifacts/wav` が、キャッシュミス時に
  生成して `artifact_cache` に保存する。複合キーは
  sourceHash＋依存集合hash＋backendId/backendVersion（生成側の現在値）＋
  設定hash（正規化options）＋出力形式 `wav:55467hz:16bit:stereo`。
  同一条件は再利用（`X-Artifact-Cache: hit/miss` ヘッダで判別可能）、
  backendVersion・設定・形式等が変われば別キーになる（単体テストで
  全要素の差分を確認）。同一キーの同時リクエストは1回の生成を共有。
  生成結果のWAVヘッダが想定形式と違う場合はキャッシュせず502。
- バージョン系エンドポイント（PHASE4_API §3）:
  `GET versions` / `GET versions/{n}`（ライセンス・backend・ファイル・
  成果物一覧付き）/ `GET versions/{n}/source`（閲覧。Shift_JISは
  デコード表示＋元バイト列も返す）/ `GET versions/{n}/source/download` /
  `GET versions/{n}/artifacts` / `GET versions/{n}/artifacts/{kind}` /
  `GET versions/{n}/trace` / `GET versions/{n}/audio`。
  閲覧（ソース・トレース・再生）はvisibilityに従い、
  ダウンロードは追加で `source_download_enabled` に従う（所有者・管理者は
  常時可、OFF時は403 `download_disabled`）。再利用可否はバージョンの
  ライセンス表示で表し、DL可否とは分離した。
  認可はマトリクスどおり（private/トークンなしunlisted/未公開/
  管理者非公開は404で存在を漏らさない）。

### T6

- 管理者API: `GET /api/v1/admin/projects`（全作品検索、moderation/
  visibilityフィルタ）、`POST .../admin/projects/{id}/hide|restore|delete`、
  `GET /api/v1/admin/users`、`POST .../admin/users/{id}/suspend-posting|
  unsuspend-posting`、`GET /api/v1/admin/actions`。
  全操作で理由必須（空文字も400）・CSRF必須・`admin_actions` へ追記。
  監査記録の編集・削除APIは存在しない（試行は404、記録不変をテスト）。
  二重hide・未hideのrestore・二重delete・二重停止等は409。
  管理者は自分自身・他の管理者を投稿停止できない。
- 非公開化（hide）は所有者のvisibilityを変更せず、restoreで元の
  公開範囲（public/unlisted＋既存トークン）に正確に戻る。
  非公開化中は一覧・検索・ユーザーページ・限定公開トークン・
  バージョン/ソース/成果物/trace/audio（キャッシュ済みWAV含む）の
  全経路が所有者・管理者以外404。所有者・管理者は状態と自分の
  コンテンツを確認できる。
- 管理者削除（delete）は `moderation_state=deleted_by_admin` とし
  所有者ソフトデリートと区別する。全経路が管理者以外404で、
  所有者はプロジェクトのメタデータ・状態のみ見え、コンテンツは
  見えない（暫定、下記差異）。restore不可。物理削除はT7で、
  `purge_after` は予定の目安としてのみ設定する。
- 投稿停止ユーザーはログイン・閲覧可だが、プロジェクト作成・
  publish・visibility拡大・トークン再発行が不可（T3分含む）。
  既存公開作品はそのまま残す（設計の初期案）。キュー待ち中に
  停止された場合も、publishジョブ実行時に再確認して失敗させる。
- 権利侵害申立て: 受付手段が未確定のため公開フォームは作らず、
  管理者による記録APIのみ（`POST/GET /api/v1/admin/rights-claims`、
  `GET/PATCH /api/v1/admin/rights-claims/{id}`）。記録しただけでは
  何も非公開化されない。状態遷移は
  received→under_review/action_taken/rejected、
  under_review→action_taken/rejected/restored、
  action_taken→restored（rejected/restoredは終端）で、不正遷移は409。
  暫定非公開化・復旧は `provisionalHide` / `restoreProject` の明示
  フラグによる管理者判断でのみ行い、申立てID付きで監査記録する。
  hide/delete APIの `relatedClaimId` でも連動できる。
  申立人連絡先は管理者API以外に一切出ない。
  ユーザー向け通報エンドポイントは作っていない（404をテスト）。

## 設計との差異・暫定事項

1. **成果物ダウンロードの設定分離は未確定のまま暫定運用**:
   `artifact_download_enabled` 列は予約のみで未使用。成果物DLは
   暫定的に `source_download_enabled` に従う（再生・閲覧は独立）。
   分離が決まれば `requireDownloadAllowed` の判定を差し替える。
2. **ソースダウンロード形式は暫定**: 添付なしは素の `main.muc`
   （元バイト列）、添付ありは `main.muc`＋相対パスのzip
   （無圧縮stored、外部依存なしの自前実装）。設計では未確定。
3. **VGM生成不可時の扱い**: 設計A5「生成できない成果物はエラーと
   して扱い壊れたファイルを保存しない」を、曲全体の公開不可ではなく
   「その成果物を保存・公開せず警告診断を残す」と解釈した。
   MUB/trace/WAVが正常な曲をVGM欠陥だけで公開不可にしないため。
   解釈が違う場合はpublishジョブのVGM段を必須化する。
4. **publish応答形式は暫定**: 既定で完了待ち201/422、`wait:false` で
   202。設計はステータスコード・非同期形を固定していない。
5. **管理者削除後の所有者アクセスは暫定**: メタデータ・状態のみ可、
   コンテンツ不可。異議申立て時の所有者確認手段は未確定（法務）。
6. **hide中の所有者publishは許可（暫定）**: 新バージョンを作っても
   非公開のままなので迂回にはならない。凍結すべきかは未確定。
7. **下書きコンパイルは投稿停止中も許可（暫定）**: 公開行為では
   ないため。下書き編集可否の設定（T3）とは独立。
8. **WAV生成はcompile_jobsに記録しない**: `artifact_cache` が記録を
   兼ねる。バージョン対象ジョブ（project_version_id）は未使用。
9. スキーマ追加はマイグレーション0002のみ（compile_jobsの
   スナップショット列、project_versions.compile_job_id/options、
   インデックス）。既存0001は未変更。
10. `published_at` は初回公開時刻で固定し、再公開では更新しない
    （新着順の意味はT5で確認）。

## 設定（追加分）

| 環境変数 | 既定 | 意味 |
|---|---|---|
| `MML_COMPILE_CONCURRENCY` | 1 | 同時コンパイル/WAV生成数（B2未確定） |
| `MML_COMPILE_TIMEOUT_MS` | 15000 | Adapterのツールタイムアウト |
| `MML_ARTIFACT_MAX_BYTES` | 268435456 | 生成成果物1件の上限 |

コンパイル一時成果物は `<dataDir>/compile-tmp/` に置き、blobへ
取り込んだ後に削除する。

## 未確定のまま残した事項

- 成果物DLの設定分離、ソースDL形式、publish応答形（上記暫定）。
- 権利侵害申立ての受付手段・通知・反論手続き、暫定非公開化の
  自動/手動（現状は管理者判断のみ）、申立て・監査記録の保持期間。
- 投稿停止時の既存作品の扱い、下書き編集・削除可否（T3設定のまま）。
- 削除猶予・物理削除・blob GC・バックアップ（T7）。
- Argon2id採用（scrypt暫定のまま）、GPL-3.0依存物の配布条件。
- レート制限の具体値（コンパイル投入のユーザー別制限は未実装。
  招待制前提で同時実行数1が当面の上限）。
- 署名付きURL、ページネーション方式（オフセット暫定のまま）。

## テスト

- 新規 `tests/phase4-publish.test.mjs`: キャッシュキー全要素差分、
  下書きジョブ、公開フロー、失敗・添付欠落の公開ブロック、
  単一ADPCMの壊れたVGM非保存、閲覧/DL分離、バージョン不変性、
  WAVキャッシュ再利用・Range、unlisted/private認可、Shift_JIS、
  クラッシュ復旧、blob整合性。
- 新規 `tests/phase4-admin.test.mjs`: 管理者認可、理由必須、
  hide全経路遮断（public/unlisted/キャッシュ済みaudio含む）、
  restoreで元visibility、申立て記録・遷移・暫定非公開/復旧、
  投稿停止、admin delete、監査記録の追記のみ性。
- 既存テストの更新: `phase4-projects` のvisibility前提
  （未公開はトークンありでも404、公開シミュレーションに
  バージョン行追加）、`phase4-auth` のマイグレーション件数。

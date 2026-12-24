# Task 0.2 技術設計 (Phase 0)

仕様02/03/04/05/06に基づく設計。型定義の正は `packages/backend-contract` と
`packages/trace`。ここではライフサイクル・隔離・データモデルの決定事項を記す。
技術スタックの最終選定 (フロントエンド/DB等) は未決事項として残し、推測で固定しない。

## 1. Backend Adapter 型定義

`packages/backend-contract/src/index.ts` に最小スケルトンを実ファイル化した。
03の概念型に加え、Phase 0実測を反映した点:

- `Diagnostic.sourceLocation` は null 可 (位置不明を捏造しない)。
- `BackendCapabilities.trace.precision`: `source-accurate | approximate | none`
  (04 §7)。`supported` だけでは精度を表せないため分離した。
- `CompileResult` に `sourceHash` を必須化 (01 §2.2: 結果はソースハッシュと
  バックエンドバージョンに紐付ける)。
- 成果物 `ArtifactDescriptor` に `durationSamples/sampleRate` を持たせ、
  WAV 55467Hz のような形式別レートを明記できるようにした。

MUCOM88 adapter の capability 初期申告 (実測済みのみ true、当時):
compile=true、exportKinds=["mub","vgm"]、renderAudio=false (当時MDSound未確認)、
trace.precision="none" (生成実装が入るまで。素データ取得可は申告に含めない)。
その後、作者回答でMDSound.dll=GPL-3.0／musicDriverInterface.dll=MITが確定し
(kuma4649/mucomDotNET Issue #21)、renderAudio=true、traceは04 §7条件判定で
source-accurate申告、eventKindsにadpcm追加まで進んでいる
(ADR-0002/0007、`IMPLEMENTATION_STATUS.md`)。

## 2. Compile Job Lifecycle

```text
queued ──▶ running ──▶ succeeded (warning含む: statusで区別)
              │    └─▶ failed (errorCodeで区別)
              └──────▶ cancelled (ユーザー取消 / タイムアウトは failed+timeout)
queued ──────────────▶ cancelled
```

- 状態: `queued / running / succeeded / failed / cancelled` (05のCompileJob)。
- `errorCode`: `compile-error | timeout | worker-crash | missing-dependency |
  invalid-input | output-too-large | backend-unavailable`。
  タイムアウト・クラッシュ・依存不足を区別する (03 §9)。
- 冪等性: 同一 (sourceHash, backendId, backendVersion, options正規化) の
  成功ジョブは再利用可。ただし成果物の認可はジョブ単位で確認する。
- 成功判定: 終了コードではなく成果物の存在・サイズ・診断で行う
  (mucomDotNETはエラー時もexit 0、LF入力で空MUB成功扱い。PHASE0 §4)。
- 二重送信防止: クライアントはジョブ作成を冪等キー付きで行い、
  UIは処理中表示を出す (01 §2.2)。
- 保持: ジョブ・成果物・トレースは projectVersion または draft に紐付け、
  ソース編集でハッシュが変わったら古いトレースを新ソースへ適用しない (04 §6)。

## 3. TraceEvent 形式

`packages/trace/src/index.ts`。04 §3の型に加え:

- `TraceDocument` に `sourceHash / sampleRate / durationSamples / precision /
  loop?: { startSample, endSample }` を持たせる (曲ループ2周目補正用、04 §5.3)。
- `SourceOrigin` (definition/invocation/effective) を保持できる形にする。
  MUCOM88現行では definition のみ取得可 (PHASE0 §3)。
- イベントは startSample 昇順ソート済みを契約とし、UIは二分探索+アクティブ集合で
  同期する (04 §6)。同時発音は別イベントとして保持する。

## 4. Worker 隔離

ADR-0003 の具体化 (06 §2):

- ジョブごとに一時ディレクトリを作成し、終了後に削除。非root実行。
- ネットワーク原則禁止。ホスト任意パス・Dockerソケットをマウントしない。
- 上限: CPU時間、wall-clock timeout、メモリ、プロセス数、
  入力合計サイズ、出力サイズ。超過は errorCode で区別して失敗させる。
- 入力ファイル: 相対パス正規化、`..`/絶対パス/ドライブ文字/NUL拒否、
  シンボリックリンク禁止、内部名へ変換し元名はメタデータ保存。
- バックエンド別ヘルスチェックを持ち、無効化できる (01 §6)。
- ログにソース本文・秘密情報を出さない。stderrは内部ログのみ。

MUCOM88 worker 固有:
- 入力 .muc は CRLF へ正規化し、UTF-8→Shift_JIS 変換層を通す。
  変換不能文字は診断として返す (黙って落とさない)。
- 付随ファイル (#voice/#pcm等) は appendFileReaderCallback 相当で
  プロジェクト内ファイルのみ解決し、不足はコンパイル前に検出する。

## 5. データモデル

05のエンティティを採用する。要点のみ再掲し、詳細は05を正とする。

- User / Project (formatId, visibility, licenseId既定all-rights-reserved) /
  ProjectVersion (sourceHash, backendId/Version, compileStatus) /
  ProjectFile / CompileJob / Artifact / TraceDocument / Comment(P2)。
- 作品ライセンスとソフトウェアライセンスは別管理。著作権譲渡は要求しない。
- APIは `/api/v1/...`、エラーは安定した `code` + `message`、
  認可失敗時に非公開作品の存在を漏らさない (05 §5)。
- ストレージはローカルFS互換を必須とし、S3互換へ差し替え可能にする (02 §2)。

未決 (10_OPEN_QUESTIONS由来、ユーザー決定待ち):
DB/フロントエンド等の最終選定、限定公開URLの期限、ダウンロード既定値、
ホスティング・規模・メール手段、投稿規約文面。

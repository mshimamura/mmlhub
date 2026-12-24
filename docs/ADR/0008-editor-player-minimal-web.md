# ADR-0008: Editor/Playerは依存なしの最小Web構成とし、同期ロジックはsync.tsを共有する

状態: 採用 (2026-12-22、Phase 3実装)。

## 文脈
- 02_SYSTEM_ARCHITECTURE.md の推奨 (React系 + Monaco/CodeMirror) は
  拘束力のない推奨案で、フロントエンド技術選定は未固定
  (10_OPEN_QUESTIONS.md)。
- Phase 3の目的はエディタ・コンパイルUI・プレイヤー・トレース
  ハイライトの成立確認であり、投稿・アカウント (Phase 4) や
  セルフホスト配布 (Phase 5) の基盤決定を先取りしない。
- トレース同期ロジックは packages/trace/src/sync.ts に実装・検証済み。
  ブラウザ用に書き直すと二重実装になり、検証済み挙動と乖離する。

## 決定
- `apps/web/` は素のHTML/CSS/ESモジュール (フレームワーク・外部CDNなし)。
  エディタは textarea + ハイライト用 pre の重ね合わせで、行番号・
  シンタックスハイライト・複数範囲トレースハイライトを描画する。
- `apps/api/` はNode標準httpのみの最小サーバー。静的配信、
  サンプル読込、`POST /api/compile` (backend Adapter経由)、
  成果物ダウンロードを提供する。既定で127.0.0.1にbindし、
  本番API (認証・プロジェクト・キュー) ではない。
- ブラウザへは sync.ts を `node:module` の stripTypeScriptTypes で
  型除去して `/vendor/trace-sync.js` として配信し、テストと同一の
  同期ロジックを実行する。
- 再生はサーバー生成WAV + audio要素 (02 §5のフォールバック方式)。
  再生位置は audio.currentTime を基準とし、トレースのsampleRateで
  サンプル換算する。曲ループ再生は全体ループ区間が申告された場合のみ
  ループ端で先頭へ戻す。パート別に区間が異なる場合はWAV全体ループを
  提供せず、その旨をUIに明示する。
- precision申告とマクロ定義位置表示 (04 §4/§7条件4) をUIに明示する。
  ソース編集でhashが変わったら古いトレースを表示しない (04 §6)。

## 結果
- ローカル起動は `node apps/api/src/server.ts` のみ。依存追加なし。
- React/Monaco等の本格選定はPhase 4以降の画面数が増えた時点で再評価する。
  その際もsync.ts共有とAdapter契約は維持する。
- stripTypeScriptTypesはNodeの実験的API。将来のビルド工程導入時に
  通常のトランスパイルへ置き換える。
- ブラウザ実機での描画・再生・ハイライト目視確認は当初未実施
  (ヘッドレスHTTPテストのみ) だったが、その後2026-12-22にミニPCで
  全サンプルのコンパイル・再生、登録・投稿・再生を確認済み。
  トレースハイライト追随の実機確認は未実施（`NEXT_STEPS_PLAN.md` N3）。

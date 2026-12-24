# MMLコミュニティサイト — 開発ドキュメント一式

このリポジトリは、複数のMML形式に対応するブラウザMMLエディタ／プレイヤーと、作品投稿・共有サイトを開発するための仕様書である。

## 最初に読む順番

1. `00_PROJECT_BRIEF.md` — 目的、スコープ、基本方針
2. `01_PRODUCT_REQUIREMENTS.md` — 機能要件・受け入れ条件
3. `02_SYSTEM_ARCHITECTURE.md` — 全体構成・技術方針
4. `03_BACKEND_ADAPTER_SPEC.md` — MMLバックエンド共通インターフェース
5. `04_TRACE_SPEC.md` — トレース再生仕様（重要）
6. `05_DATA_MODEL_AND_API.md` — データモデル・API案
7. `06_SECURITY_AND_OPERATIONS.md` — セキュリティ・運用
8. `07_LICENSE_AND_CONTENT_POLICY.md` — ソフトウェア／投稿作品のライセンス
9. `08_TEST_AND_ACCEPTANCE.md` — テスト計画・受け入れ条件
10. `09_ROADMAP.md` — 実装順序
11. `NEXT_STEPS_PLAN.md` — 次の改善計画
12. `AGENT_INSTRUCTIONS.md` — Museへの実行指示

## 現時点の重要な前提

- これは単一形式のMMLプレイヤーではなく、複数形式を扱う投稿・共有サイトである。
- 初期実装ではMUCOM88 `.muc` を優先する。
- `.muc` と `.gwi` は別言語・別コンパイラ経路として扱う。拡張子だけで互換とみなさない。
- MUCOM88のソース位置付き演奏トレースは既存mucomDotNETにそのまま存在しない。コンパイラ改造等が必要。
- 先行調査はソースコード等の静的照合が中心で、実ビルド／実行による動作検証は未実施。実装初期に必ず検証する。
- MDSoundのライセンス、依存バイナリの再配布条件、mucomDotNETのLinux実動作などは未確認。未確認の依存を本番に組み込まない。
- 仕様にない大規模な機能を勝手に追加しない。迷ったら小さく実装し、決定事項と未決事項を記録する。

## 推奨リポジトリ構成

```text
/
├── apps/
│   ├── web/                 # Web UI
│   └── api/                 # Web API / orchestration
├── services/
│   └── mml-worker/          # コンパイル・レンダリングworker
├── packages/
│   ├── backend-contract/    # 共通型・インターフェース
│   ├── trace/               # トレース型・同期ロジック
│   └── ui/                  # 共通UI
├── backends/
│   ├── mucomdotnet/         # MUCOM88 backend
│   ├── pmd/                 # 将来
│   └── mml2vgm-gwi/         # 将来
├── docs/
├── infra/
└── tests/
```

この構成は提案であり、実際の技術選定後に調整してよい。ただし、バックエンドとサイト本体を疎結合にする原則は維持する。

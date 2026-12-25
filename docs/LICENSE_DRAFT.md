# 本体ライセンス候補比較と草案（決定済み: MIT）

作成: 2026-12-25。**2026-12-25に運用者がMITを決定**し、ルートに
`LICENSE`（Copyright (c) 2026 M.Shimamura）を追加した。決定記録は
`docs/ADR/0018-software-license-and-distribution.md`。本文書は候補比較の
経緯として残す。GPL依存物のバイナリ配布条件（対応ソース提供方法）は
未確定のままで、コンテナイメージの公開配布は当面しない。

## 前提となる依存関係

- 自前コード: apps/、packages/、backends/mucomdotnet/（Adapter＋sidecar）、
  scripts/、docs/。npm依存なし（Node標準のみ）。
- mucomDotNET 本体: GPL-3.0。リポジトリへ同梱せず、取得スクリプト
  （`scripts/setup-mucomdotnet.sh`）とDockerイメージビルド時に利用者が取得する。
- sidecar は mucomDotNET の Compiler/Driver/Common へ ProjectReference で
  結合する。Common（musicDriverInterface）は MIT、Compiler/Driver 本体と
  MDSound.dll は GPL-3.0（作者回答、Issue #21）。
- コンテナイメージは公開配布しない（各運用者がローカルビルド。P5-2）。

この形では、リポジトリ公開＝自前コードのソース配布であり、GPL依存物の
バイナリ配布は発生しない。利用者が自分の環境でビルドした成果物
（sidecar＋GPLライブラリの結合体）を第三者へ渡す場合は、その配布者に
GPL条件がかかる。この境界をREADME/NOTICEに明記することが前提になる。

## 候補比較

| 候補 | 自前コードの扱い | GPL依存との関係 | セルフホスト・改変の自由 | 注意点 |
|---|---|---|---|---|
| **MIT（推奨）** | 許諾が最も単純。再利用・改変・商用可、表示保持のみ | MITはGPLと両立し、結合成果物はGPL条件で配布される形に収まる。自前コード単体はMITのまま | 最大。フォーク・別バックエンド追加の障壁が最小 | 改変版を非公開で運用・配布する自由も与える（コピーレフトなし） |
| Apache-2.0 | MIT＋特許許諾・NOTICE条項 | GPL-3.0と両立（GPL-2.0とは非両立だが本件は3.0） | MITとほぼ同等 | 文面が長く、NOTICE運用が増える。特許条項の実益は現状小さい |
| GPL-3.0 | 自前コードもコピーレフト | 依存と同一ライセンスで境界説明が最も単純 | 改変版の配布時はソース提供必須。サーバー運用のみなら提供義務は一般に発生しない | 将来の別形式バックエンドや部品再利用にもGPLが及ぶ。採用範囲の判断が重くなる |
| AGPL-3.0 | ネットワーク越し利用でもソース提供 | GPL-3.0と両立 | 公開インスタンス改変版にも提供義務 | セルフホスト改変の自由度が下がり、採用障壁が最も高い。現行方針（セルフホスト前提）と相性が悪い |

## 推奨: MIT

理由:

1. 既存の推奨案（ADR 0018「自前コードMIT推奨案」）と一致し、仕様書の
   「ソフトウェアと作品のライセンス分離」「セルフホスト可能」と整合する。
2. GPL依存は取得スクリプト方式で分離されており、自前コードをMITにしても
   GPL側の条件は損なわれない。結合成果物を配布する者はGPLに従う、という
   境界を明記すれば足りる。
3. 投稿作品の権利は投稿者に残す方針であり、ソフトウェア側は自由度を
   高くしてコミュニティの改変・別インスタンスを妨げない方が目的に合う。
4. 文面が短く、NOTICE運用（THIRD_PARTY_NOTICES）で依存表示を管理できる。

ただし次は運用者の価値判断であり、推奨で上書きしない:

- 改変版の非公開配布を許すか（許さないならGPL-3.0）。
- 特許条項が要るか（要るならApache-2.0）。
- docs/（仕様書）も同じライセンスにするか、分けるか。

## MIT草案（決定後にルート `LICENSE` へ置く文面）

```text
MIT License

Copyright (c) 2026 M.Shimamura

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

あわせて、決定時には次も行う:

- READMEにライセンス節を追加し、GPL依存との境界（上記「前提」）を明記。
- `THIRD_PARTY_NOTICES.md` の musicDriverInterface MIT表示の同梱方法を確定。
- ADR 0018 を決定内容で更新し、Blockedを解消するか範囲を絞る。
- package.json の `license` フィールド追加（任意）。

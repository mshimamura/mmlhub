# ADR-0018: ソフトウェアライセンスはMIT、配布は取得スクリプト方式

状態: 採用 (2026-12-25、運用者決定)。候補一覧
`phase4-adr-candidates.md` の0018を起票したもの。
GPL依存物のバイナリ配布条件（対応ソース提供方法）は未確定のまま残し、
その範囲は引き続きBlockedとして扱う。

## 文脈

自前コード（apps/、packages/、backends/mucomdotnet/、scripts/、docs/）の
ライセンスが未決定で、ルートの `LICENSE` がなかった。依存には
GPL-3.0（mucomDotNET本体、MDSound.dll）とMIT（musicDriverInterface.dll、
作者回答 kuma4649/mucomDotNET Issue #21）が混在する。候補比較は
`docs/LICENSE_DRAFT.md`。

## 決定

- 自前コードと文書はMITライセンスとする（ルート `LICENSE`、
  Copyright (c) 2026 M.Shimamura）。
- mucomDotNET本体・DLLはリポジトリへ同梱せず、取得スクリプト
  （`scripts/setup-mucomdotnet.sh`）とDockerイメージビルド時に
  利用者が取得する方式を継続する。
- コンテナイメージの公開配布は当面しない（P5-2、ADR候補0021）。
  各運用者がローカルでビルドする。
- sidecarはmucomDotNETのCompiler/Driver/CommonへProjectReferenceで
  結合する。利用者がビルドした結合成果物（sidecar＋GPLライブラリ）を
  第三者へ配布する場合は、その配布者にGPL-3.0の条件がかかる。
  自前コード単体のMIT許諾はこの境界を変えない。
- 投稿作品の権利は投稿者に残り、ソフトウェアのライセンスとは
  分けて扱う（ADR-0005）。

## 結果

- リポジトリ公開（ソース配布）についてはライセンス面の前提が揃った。
- GPL依存物のバイナリ・コンテナ配布時の対応ソース提供方法は未確定。
  イメージ公開配布を始める場合は、その確定と専門家確認が前提になる。
- musicDriverInterface.dllのMIT表示は `THIRD_PARTY_NOTICES.md` に
  作者回答の記録とともに保持する。

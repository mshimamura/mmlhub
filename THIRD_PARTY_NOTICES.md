# Third Party Notices / 依存関係台帳

07_LICENSE_AND_CONTENT_POLICY.md §2・§7 の審査ゲートに基づく台帳。
「本番組込み可」はライセンス原文確認・配布形態確認・ADR記録が揃ったもののみ。

| 名前 | バージョン/リビジョン | 取得元 | ライセンス | 形態 | 改変 | 再配布 | 状態 |
|---|---|---|---|---|---|---|---|
| mucomDotNET | f0403762a37028c77afe23193bd674d7bf6efaf7 (2026-01-17, TAG213) | github.com/kuma4649/mucomDotNET | GPL-3.0 (LICENSE.txt 原文確認済 2026-12-22) | ソース | なし (検証のみ) | GPL条件で可 | 検証採用。本番形態はADR-0002参照、未確定 |
| musicDriverInterface.dll | mucomDotNET同梱バイナリ (Common_NET5/) | mucomDotNETリポジトリ内 | MIT (作者kuma4649が2026-12-22にIssue #21で明示) | バイナリのみ | なし | 可 (MIT条件: 著作権表示・ライセンス文の同梱) | **確定**: 同梱・再配布可。根拠 https://github.com/kuma4649/mucomDotNET/issues/21#issuecomment-7944543475 |
| MDSound.dll | mucomDotNET同梱バイナリ (Wav_NET5/) | mucomDotNETリポジトリ内 | GPL-3.0 (作者kuma4649が2026-12-22にIssue #21で明示) | バイナリのみ (マネージドDLL) | なし | GPL条件で可 | **確定**: ただしバイナリ配布時は対応ソースの提供方法を別途確認すること。根拠は上記Issue |
| .NET SDK/Runtime | 8.0.428 (ビルド), 対象net6.0 | Microsoft (dotnet-install) | MIT | ツール | なし | 可 | 開発ツール。net6.0はサポート終了 (NETSDK1138) |
| mucom88-js / OPEN MUCOM88 | 未採用 | — | CC BY-NC-SA 4.0 (先行調査) | — | — | 非商用・継承 | 未採用。採用時は全体影響を事前確認 (仕様§3) |
| rjungemann/mml2vgm | 未採用 | — | GPL-3.0 (先行調査) | — | — | — | .muc経路は本物でないため不採用 (仕様§3) |
| Node.js 22 | 22系 (Dockerfile: node:22-bookworm-slim) | Docker Hub公式イメージ | MIT (Node.js本体) / Debianパッケージ各ライセンス | ベースイメージ | なし | イメージ公開配布はしない (P5-2) | ローカルビルド前提。イメージ配布を始める場合は同梱物の表示を再確認 |
| libicu72 / util-linux | Debian bookworm | apt | 各パッケージのライセンス (ICU License等) | workerイメージ内 | なし | 同上 | 同上 |
| ymfm | 未採用 (候補) | — | BSD-3-Clause系 (先行調査、原文未確認) | — | — | — | ブラウザVGM再生候補。採用前に原文確認 |

## 注意

- musicDriverInterface.dll は mucomDotNET の Compiler/Driver/Common が参照する
  中核インターフェース (MmlDatum, LinePos, CompilerInfo 等)。2026-12-22に作者から
  MITライセンスである旨の回答を得た (Issue #21)。同梱時はMITの著作権表示・
  ライセンス文を本台帳等に含めること。作者回答の原文は2026-12-25に
  コメント本文を直接取得して確認済み: 「musicDriverInterface.dllはMITです。
  MDSound.dllはGPL-3.0です。」(kuma4649、2026-12-22、
  https://github.com/kuma4649/mucomDotNET/issues/21#issuecomment-7944543475 )。
  著作権者表記の正確な文面は作者回答に含まれていないため推測で作らず、
  配布形態を広げる際に作者へ確認すること。
- MDSound.dll はGPL-3.0との回答 (同上)。サーバー実行のみなら問題は小さいが、
  コンテナ等のバイナリ配布物へ同梱する場合は対応ソースの入手方法を確認すること。
- 検証作業で取得した mucomDotNET は `.tools/` (gitignore対象) に隔離し、
  本リポジトリへ同梱していない。

## 本体ライセンスとGPL依存の境界

- 本プロジェクトの自前コードと文書はMITライセンス
  (ルート `LICENSE`、Copyright (c) 2026 M.Shimamura。2026-12-25決定、
  `docs/ADR/0018-software-license-and-distribution.md`)。
- mucomDotNET本体とMDSound.dllはGPL-3.0、musicDriverInterface.dllはMIT。
  本体・DLLはリポジトリへ同梱せず、取得スクリプト
  (`scripts/setup-mucomdotnet.sh`) とDockerイメージビルド時に利用者が取得する。
- sidecar (`backends/mucomdotnet/sidecar/`) はmucomDotNETの
  Compiler/Driver/CommonへProjectReferenceで結合する。利用者がビルドした
  結合成果物を第三者へ配布する場合は、その配布者にGPL-3.0の条件
  (対応ソースの提供等) がかかる。自前コード単体のMIT許諾はこの境界を変えない。
- コンテナイメージの公開配布は当面しない。各運用者がローカルでビルドする。
  イメージ配布を始める場合は、対応ソース提供方法の確定と専門家確認が前提。

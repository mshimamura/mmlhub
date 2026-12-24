# ADR-0005: ソフトウェア/投稿作品ライセンスを分離し、未確認依存を同梱しない

状態: 採用 (仕様00/07の不変要件)

## 文脈
投稿作品の著作権は投稿者に残し、サービスへ移転させない。
依存にはGPL-3.0 (mucomDotNET)、CC BY-NC-SA (mucom88-js、未採用)、
当初ライセンス未確認だったバイナリ (musicDriverInterface/MDSound) が混在していた（後に作者回答でMIT／GPL-3.0と確定。kuma4649/mucomDotNET Issue #21）。

## 決定
- 作品ライセンスは投稿者が選択し、既定は all-rights-reserved。
  サービス利用許諾は保存・変換・コンパイル・配信等に必要な非独占的許諾に限る。
- 依存は THIRD_PARTY_NOTICES.md に台帳化し、07 §7の審査ゲート通過まで
  本番組込み・同梱・再配布をしない。
- セルフホスト可能 (Docker Compose目標) を維持し、特定クラウドに依存しない。

## 結果
DLLのライセンスは確定したが、GPL依存（mucomDotNET／MDSound）のバイナリ・コンテナ配布時の対応ソース提供方法が未確定のため、配布物にmucomDotNET一式を含める形態はまだ取れない（`RIGHTS_STATUS_REVIEW.md`）。

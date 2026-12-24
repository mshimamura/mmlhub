# 02. システムアーキテクチャ

## 1. 全体方針

Webアプリケーション、投稿・作品管理、MML処理バックエンドを分離する。MML形式ごとの処理系はプラグイン／アダプターとして追加できるようにする。

```text
Browser
  ├─ Web UI
  │   ├─ Editor
  │   ├─ Player
  │   ├─ Trace View
  │   └─ Project / Publish UI
  │
  └─ HTTPS API
       ├─ Auth / User
       ├─ Project / Version
       ├─ Search / Publish
       └─ Compile Job API
              |
         Job Queue
              |
         MML Worker
          ├─ Backend Registry
          ├─ MUCOM88 adapter
          ├─ PMD adapter (future)
          └─ GWI adapter (future)
              |
         Artifacts / Trace JSON
              |
         Object Storage / Database
```

## 2. 推奨技術方針

技術選定はMuseが実装前に比較し、ADR（Architecture Decision Record）に記録する。以下は拘束力のある決定ではなく推奨案。

- Frontend：TypeScript + React系フレームワーク
- Editor：Monaco EditorまたはCodeMirror。トレース装飾API、サイズ、モバイル対応を比較する。
- Backend API：TypeScript/Node.jsまたは.NET。チームが保守しやすい方を選ぶ。
- MUCOM88 worker：Linux上の.NET実行環境でmucomDotNET CLI／ライブラリを検証する。
- DB：PostgreSQLを第一候補。
- Queue：初期はDBベースのジョブ管理でもよい。高負荷時にRedis等を検討。
- Storage：ローカルファイルシステム互換を必須とし、S3互換ストレージにも差し替え可能にする。
- Deployment：Docker Composeによるセルフホストを第一目標。

特定のクラウドサービスへの依存を避ける。

## 3. コンポーネント境界

### 3.1 Webアプリ
- 編集UI、プレイヤー、作品閲覧、投稿、アカウント。
- コンパイラ実装の詳細を持たない。
- APIから返る共通データモデルだけに依存する。

### 3.2 API／アプリケーションサービス
- 認証・認可
- プロジェクトとバージョン管理
- コンパイルジョブ作成
- ジョブ状態取得
- 成果物のアクセス制御
- 投稿・検索

### 3.3 MML Worker
- コンパイル／レンダリングを隔離して実行する。
- バックエンドごとにワーカーまたはプロセスを分けてもよい。
- CPU・メモリ・実行時間・出力サイズを制限する。
- ユーザー入力を信頼しない。
- 一時ディレクトリをジョブ単位で作成し、終了後に削除する。

### 3.4 Backend Adapter
各MML処理系を共通インターフェースに変換する。詳細は`03_BACKEND_ADAPTER_SPEC.md`。

## 4. MUCOM88初期バックエンド

調査上、mucomDotNETにはCLIコンパイル経路があり、`.muc`から`.mub`を生成できる。VGM変換はMUBをドライバで再生し、OPNAレジスタ書き込みとWaitを記録する経路。WAV変換はMDSoundに依存する。

初期実装では以下の順で実現可能性を確認する。

1. LinuxでmucomDotNET CLIをビルド・実行できるか確認する。
2. 自作の最小`.muc`を`.mub`に変換する。
3. VGM生成・再生・WAV生成の各経路を個別に検証する。
4. 依存DLLのライセンス・再配布条件を調べる。
5. ソース位置付きトレースを生成するためのコンパイラ改造範囲を見積もる。

**実行検証前に本番アーキテクチャを確定しない**という前提で検証した結果、
Linux上の実動作（`.muc`→`.mub`／`.vgm`／`.wav`）はPhase 0で確認済みであり、
現行構成はその実測に基づく（`PHASE0_VERIFICATION.md`）。依存ライセンスは
作者回答で確定済み（musicDriverInterface.dll MIT、MDSound.dll GPL-3.0。
kuma4649/mucomDotNET Issue #21）だが、GPL依存の配布時対応は未確定
（`RIGHTS_STATUS_REVIEW.md`）。

## 5. ブラウザ再生方式

候補：
- VGMをブラウザ側のYM/FMエミュレータで再生
- サーバー生成WAVをブラウザで再生
- 将来、バックエンドが提供するストリーム／イベントをAudioWorkletへ渡す

初期版は再現性と実装容易性を優先し、WAV再生をフォールバックとして用意する。VGM再生を採用する場合、対象チップ、クロック、複数チップ、リズム／ADPCMの対応をテストで確認する。YM2608対応と書かれているだけで、全機能の再現性を保証しない。

## 6. バックエンド拡張

- `formatId`でMML形式を識別する。
- `backendId`と`backendVersion`を記録する。
- 形式別の設定・外部ファイル・チップ情報を保持する。
- 形式固有のメタデータをJSON拡張領域に保持する。
- 既存形式の意味を別形式に変換したと偽らない。
- `.muc`と`.gwi`は別形式として扱う。

## 7. 障害分離

- コンパイルworkerがクラッシュしてもWeb APIを落とさない。
- ジョブごとにプロセスまたは強い隔離を行う。
- タイムアウト、メモリ上限、CPU上限、出力上限を設定する。
- workerの標準出力／標準エラーを利用者にそのまま公開しない。
- バックエンド別にヘルスチェックを持つ。

# 03. MMLバックエンド共通インターフェース仕様

## 1. 目的

複数のMMLコンパイラ／音源処理系を、Webアプリケーションから共通の方法で利用するための契約を定義する。

共通化するのはジョブ制御・診断・成果物・トレースの外枠であり、各MMLの構文や音源仕様を無理に統一しない。

## 2. 識別子

例：
- `formatId: "mucom88-muc"`
- `formatId: "pmd-mml"`
- `formatId: "mml2vgm-gwi"`

拡張子だけで形式を自動判定しない。同じ拡張子が別処理系で使われる場合があるため、プロジェクトに明示的なformatIdを保存する。

## 3. Adapter契約（概念）

```ts
interface MmlBackendAdapter {
  id: string;
  version: string;
  supportedFormats(): FormatDescriptor[];

  validateProject(input: ProjectInput): ValidationResult;

  compile(input: CompileInput): Promise<CompileResult>;

  render?(input: RenderInput): Promise<RenderResult>;

  capabilities(): BackendCapabilities;
}
```

実際の型定義は`packages/backend-contract`に置く。

## 4. 入力

```ts
type ProjectInput = {
  formatId: string;
  source: string;
  sourceEncoding?: "utf-8" | "shift-jis" | "other";
  files: Array<{
    path: string;       // プロジェクト相対パス
    contentRef: string; // サーバー内部の安全なblob参照
  }>;
  options: Record<string, unknown>;
};
```

- 入力ファイルのパスは正規化し、`..`、絶対パス、ドライブ文字、NULを拒否する。
- ソースと添付ファイルの合計サイズを制限する。
- 未知のオプションを黙って解釈しない。警告またはエラーにする。

## 5. コンパイル結果

```ts
type CompileResult = {
  status: "success" | "warning" | "error";
  diagnostics: Diagnostic[];
  artifacts: ArtifactDescriptor[];
  trace?: TraceDocument;
  backend: {
    id: string;
    version: string;
  };
  durationMs: number;
};
```

`Diagnostic`：

```ts
type Diagnostic = {
  severity: "info" | "warning" | "error";
  code?: string;
  message: string;
  sourceLocation?: {
    file: string;
    line: number; // 1-based
    column?: number; // 1-based
    endLine?: number;
    endColumn?: number;
  } | null;
};
```

## 6. 成果物

```ts
type ArtifactDescriptor = {
  kind: "mub" | "vgm" | "wav" | "midi" | "other";
  mediaType: string;
  filename: string;
  sizeBytes: number;
  durationSamples?: number;
  sampleRate?: number;
  chipMetadata?: ChipDescriptor[];
  storageRef: string;
};
```

- 成果物はジョブIDとソースハッシュに紐付ける。
- ダウンロードURLは認可後に短時間有効なものを発行する。
- バックエンドが出力できない形式を、別形式に偽装しない。

## 7. Capabilityモデル

```ts
type BackendCapabilities = {
  compile: boolean;
  renderAudio: boolean;
  playbackArtifactKinds: string[];
  trace: {
    supported: boolean;
    sourceAccurate: boolean;
    eventKinds: string[];
    multiCursor: boolean;
    loopAware: boolean;
  };
  externalFiles: boolean;
  exportKinds: string[];
  chips: ChipDescriptor[];
};
```

Capabilityは実装・テストで確認したものだけtrueにする。未確認はfalseまたは`unknown`相当として扱い、推測で有効化しない。

## 8. MUCOM88 adapter

初期対象：
- `.muc`ソース
- mucomDotNET Compiler／Driver
- MUB出力
- VGM出力（検証後）
- WAV出力（MDSoundライセンス確認後）
- ソース位置付きトレース（コンパイラ改造後）

`.muc`を`.gwi`コンパイラにそのまま渡す実装は禁止。先行調査ではrjungemann版のmucom driverは`.muc` ASTを捨て、`.gwi`コンパイラへ生テキストを渡す経路であり、実際のMUCOM88互換ではないと確認されている。

## 9. エラー処理

- バックエンドプロセスの終了コードだけで成功判定しない。成果物の存在・サイズ・妥当性を検査する。
- stderrは内部ログへ保存し、ユーザー向け診断に変換する。
- タイムアウト、クラッシュ、メモリ不足、依存ファイル不足を区別する。
- 非対応機能を黙って無視するバックエンドは、可能な限り事前検出し警告／エラーにする。

## 10. バージョニング

- Adapter APIにsemantic versionを付ける。
- 作品のコンパイル結果にはbackendId/backendVersionを記録する。
- バックエンド更新後も過去の成果物を識別できるようにする。
- 互換性を壊す変更はADRとマイグレーション手順を伴う。

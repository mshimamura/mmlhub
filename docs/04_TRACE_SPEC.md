# 04. トレース再生仕様

## 1. 重要度

トレース再生は本プロジェクトの必須要件であり、後回しにして「音が鳴るだけ」のMVPを完成扱いにしてはならない。

## 2. 目的

再生中の音符・発音イベントとMMLソース位置を対応付け、エディタ上で現在演奏中の箇所をハイライトする。

## 3. 共通イベント形式

```ts
type TraceEvent = {
  id: string;
  partId: string;
  eventKind:
    | "note"
    | "rest"
    | "rhythm"
    | "adpcm"
    | "command"
    | "unknown";
  startSample: number;
  endSample: number;
  sourceLocation: {
    file: string;
    line: number;
    column: number;
    endLine?: number;
    endColumn?: number;
  } | null;
  pitch?: number;
  instrumentId?: string;
  velocityOrVolume?: number;
  metadata?: Record<string, unknown>;
};
```

- sample位置は出力音声のsampleRateに対するサンプル番号。
- `startSample`は0以上、`endSample`はstartより大きい。
- ソース位置は1-based。
- 元ソース位置が不明な場合はnull。推測で正確な位置を捏造しない。
- 複数ファイルを扱う場合はfileを必須にする。
- 同時発音するイベントは別イベントとして保持する。

## 4. ソース位置の意味

マクロや展開構文がある場合、少なくとも次の情報を保持できるようにする。

```ts
type SourceOrigin = {
  definitionLocation?: SourceLocation;
  invocationLocation?: SourceLocation;
  effectiveLocation: SourceLocation | null;
};
```

UIの標準表示位置は`effectiveLocation`とする。マクロ展開時の定義位置／呼出位置のどちらを標準にするかは形式別に決定し、仕様に記録する。可能ならUIから切り替えられるようにする。

MUCOM88 (mucomDotNET) の決定 (Phase 0実測、PHASE0_VERIFICATION.md §3/§7):
コンパイラdatumはマクロ音符の定義位置のみを保持し、呼出位置は失われる
(`aliesName/aliesDepth` も空)。したがって標準表示は定義位置
(`effectiveLocation = definitionLocation`) とし、UIには「マクロ定義位置を
表示中」であることを明示する。呼出位置ハイライトを約束しない。
呼出位置が必要になった場合はコンパイラ改造か呼出箇所の別途走査を
別タスクとして評価する。

## 5. MUCOM88で必要な実装

Phase 0実測で確認された制約 (PHASE0_VERIFICATION.md §3/§7)：
- MUB/CLI出力にはソース位置が保持されないが、ライブラリAPI
  `Compiler.Compile` が返す `MmlDatum[]` は音符等に row/col/length/part/ch
  を保持する。トレースはこのdatum列から生成する。
- 有限ループ `[ ]n` と脱出 `/` は型なしバイト列
  (0xf5 / 0xf6+rep / 0xfe、linePosなし) として埋め込まれ、音符は1回だけ現れる。
  展開はトレース生成側で行う。repバイト0 (`]0` と `]256` で同一) は曖昧なため
  推測で展開しない。
- 曲ループ `L` はdatumに現れない。`CompilerInfo.loopCount[part]` が
  ループ長クロックで、開始クロック = totalCount - loopCount。
- マクロ音符は定義位置のみ保持し、呼出位置は失われる (§4)。
- レジスタ書き込み列だけから元ソース位置を復元することはできない。
  レジスタ列の解析だけでトレースを実装したことにしてはならない。

### 5.1 推奨実装

mucomDotNETコンパイラにサイドカーイベント出力を追加する。

コンパイル中に各発音命令について次を保持する：
- パートID
- 発音開始クロック
- 発音長／終了クロック
- 音高（取得可能な場合）
- 発音種別
- ソースファイル
- ソース行・列・終了位置
- マクロ定義位置と呼出位置（該当時）

DriverのWait／タイミング情報と照合し、sample位置へ変換する。テンポ・TimerB等の履歴を無視して単純なBPM換算を行わない。

Phase 2実測に基づくMUCOM88の実装方式 (ADR-0007):
sidecarがDriverを44100Hzで実行し (Rendering 1回=1サンプル)、
タイマー割込みtick (PL_SND先頭のタイマー制御レジスタペア書き込み) の
サンプル位置列を記録する。tick[k]がクロックkの開始サンプルであり、
テンポ変更・TimerB量子化を含む実タイミングそのものである。
曲ループ曲は2周分レンダリングし、2周目の区間長一致を検証する。
tick列は単調性・個数・単一パスVGM総尺と照合し、不一致なら精度を下げる。

### 5.2 イベント種別
最低限、FM音符を実装する。次にSSG、リズム、ADPCM等を追加する。
リズム・ADPCMは通常の音符イベントと同じ前提で扱わず、発音コマンドのソース位置を追跡する。

### 5.3 ループ
- 有限ループで繰り返されたイベントは、各演奏時刻のイベントとして出力する。
  各イベントは反復番号 (外側から順の iteration 列) を保持する。
  脱出 `/` 以後のイベントは最終周では出力しない。
- 曲ループの2周目以降も正しい時刻にハイライトする。
- ループ境界でトレースが末尾に張り付かないこと。
- 曲ループ (無限) はイベント配列を無限に展開しない。イベントは
  イントロ+ループ1周分のみ出力し、パート別ループ区間
  (startClock/endClock、サンプル変換後は startSample/endSample) と
  反復番号で再生時刻を補正する:
  `補正後 = loopStart + (再生時刻 - loopStart) mod ループ長`。
- パートごとに `L` の位置・ループ長が異なる場合がある。全パートで
  区間が一致する場合のみ単一の全体ループ区間 (TraceDocument.loop) を
  申告し、一致しない場合はパート別区間で補正する。全体区間を捏造しない。
- 有限ループの展開イベント数には上限を設ける (rep最大255×ネスト16で
  爆発しうる)。上限超過時は精度を下げて申告し、黙って切り捨てない。

## 6. UI同期

- 再生時刻はAudioContext／再生エンジンの実時刻を基準とし、`Date.now()`だけで同期しない。
- 1フレームごとに全イベントを線形走査する設計を避ける。ソート済みイベント＋二分探索／アクティブ集合などを用いる。
- 同時発音箇所を複数ハイライトする。
- 再生停止時にハイライトを解除する。
- シーク時はその時刻のイベント集合へ即時更新する。
- ソースが編集されてコンパイルハッシュが変わった場合、古いトレースを新ソースへ適用しない。
- トレースとソースのhashが一致しない場合は表示しない。

## 7. 精度レベル

バックエンドは次のいずれかを申告する。

- `source-accurate`：コンパイラ由来の正確なソース位置。
- `approximate`：行単位等の近似。UIに近似であることを明示。
- `none`：トレースなし。

MVPのMUCOM88は`source-accurate`を目標とする。近似方式だけで必須要件を満たしたと判定しない。

MUCOM88で `source-accurate` と申告できる条件 (すべて満たすこと):
1. 展開後パート総クロックが CompilerInfo.totalCount と一致する。
2. 有限ループがすべて展開できている (rep=0 の曖昧ケース、未実測の
   typedコマンド型、展開上限超過がない)。
3. 曲ループ区間がパート別に確定し、2周目以降の補正が効く。
4. マクロ音符は定義位置表示であることがUIに明示されている
   (呼出位置の正確さは申告に含めない)。
5. クロック→サンプル変換がDriverのWait記録等、実タイミング由来である
   (単純BPM換算の場合は申告しない)。
いずれか欠ける場合は `approximate` 以下に下げ、理由を診断として返す。

Phase 2時点の状態: 条件1〜3・5はコーパス01,04〜09で実測充足し
`source-accurate` 申告を開始した。条件4はTraceDocumentの
`locationSemantics: "macro-definition"` で明示し、UI表示はPhase 3の
義務とする。未実測typed datum (例: Pan) や、テンポ持ち越しで
2周目の長さが変わる曲ループは `approximate` に下げる (実測確認済み)。

## 8. テスト

- 単音、和音／複数パート同時発音
- 休符
- 音色変更
- テンポ変更
- マクロ
- 有限ループ
- 曲ループ
- SSG／リズム／ADPCM
- ページ／複数パート
- 複数ファイル参照
- シーク、停止、再開
- コンパイル後のソース編集

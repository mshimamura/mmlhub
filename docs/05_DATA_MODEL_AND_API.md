# 05. データモデル・API仕様案

## 1. 主要エンティティ

### User
- id
- username
- email（非公開）
- passwordHash
- role: user / moderator / admin
- createdAt
- updatedAt
- status

### Project
- id
- ownerId
- title
- description
- formatId
- visibility: public / unlisted / private
- licenseId
- tags[]
- createdAt
- updatedAt
- latestVersionId

### ProjectVersion
- id
- projectId
- versionNumber
- sourceBlobRef
- sourceEncoding
- sourceHash
- dependencyManifest
- backendId
- backendVersion
- compileStatus
- createdAt
- changelog

### ProjectFile
- id
- projectVersionId
- relativePath
- blobRef
- sizeBytes
- contentHash
- detectedType

### CompileJob
- id
- projectVersionId or draftId
- requestedBy
- status: queued / running / succeeded / failed / cancelled
- backendId
- backendVersion
- startedAt
- finishedAt
- errorCode
- resultRef

### Artifact
- id
- compileJobId
- kind
- mediaType
- filename
- blobRef
- sizeBytes
- metadata

### TraceDocument
- id
- compileJobId
- sourceHash
- sampleRate
- durationSamples
- eventsRef
- precision: source-accurate / approximate / none

### Comment（P2）
- id
- projectId
- userId
- body
- createdAt
- status

## 2. ライセンス

- ProjectのlicenseIdは投稿者が選択する。
- 既定値は`all-rights-reserved`（全著作権留保）とする。
- 作品ライセンスはソフトウェア本体のライセンスと別管理する。
- 投稿者に著作権譲渡を要求しない。
- 投稿時に必要なサービス利用許諾（保存、バックアップ、変換、コンパイル、音声生成、配信、表示）を規約に明記する。

## 3. API案

### Auth
- `POST /api/v1/auth/register`
- `POST /api/v1/auth/login`
- `POST /api/v1/auth/logout`
- `GET /api/v1/me`

### Projects
- `GET /api/v1/projects`
- `POST /api/v1/projects`
- `GET /api/v1/projects/{projectId}`
- `PATCH /api/v1/projects/{projectId}`
- `DELETE /api/v1/projects/{projectId}`
- `GET /api/v1/projects/{projectId}/versions`
- `POST /api/v1/projects/{projectId}/versions`

### Compile
- `POST /api/v1/compile-jobs`
- `GET /api/v1/compile-jobs/{jobId}`
- `GET /api/v1/compile-jobs/{jobId}/artifacts`
- `GET /api/v1/compile-jobs/{jobId}/trace`

### Backend registry
- `GET /api/v1/backends`
- `GET /api/v1/formats`

## 4. コンパイルジョブ要求例

```json
{
  "formatId": "mucom88-muc",
  "source": "#title Example\nA cdefgab",
  "sourceEncoding": "utf-8",
  "files": [],
  "options": {
    "outputKinds": ["mub", "vgm", "wav", "trace"]
  }
}
```

実装上は大きなソースや添付ファイルをJSONに直接含めず、アップロード済みblob参照を利用してよい。

## 5. API共通ルール

- JSON APIはUTF-8。
- 日時はUTC ISO 8601。
- エラーは安定した`code`と人間向け`message`を持つ。
- ページネーションを実装する。
- 認可失敗時に非公開作品の存在を漏らさない。
- APIバージョンをURLに含める。
- 大きな成果物はストリーミングまたは署名付きURLで返す。

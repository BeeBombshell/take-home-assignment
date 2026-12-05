# Architecture

The application turns each PDF version into a set of reviewable fields. Postgres is the source of truth for PDFs, extracted values, reviews, and job outcomes. BullMQ uses Redis to deliver work, with only the version ID in the job payload. The API can accept uploads while extraction is running or Redis is unavailable.

## Runtime and workspace

```mermaid
flowchart LR
    Browser["Browser · React and TanStack Query"]
    Provider["Selected LLM provider · Anthropic, OpenAI, or Gemini"]

    subgraph Stack["Docker Compose"]
        Proxy["web · Vite server and /api proxy"]
        API["api · Express routes"]
        Seed["migrate · Prisma migrations and v1 seed"]
        DB[("postgres · PDFs, state, values, reviews, runs")]
        Disk[("postgres_data volume")]
        Queue[("redis · BullMQ delivery")]
        Fixtures["Fixture manifest and v1 PDFs"]
        Catalog["Expected fields by document type"]

        subgraph Worker["worker · extraction process"]
            Reconcile["Reconciler · boot and every 15 s"]
            Claim["Consumer · claim and renew lease"]
            Extract["PDF parsing, model call, evidence checks"]
            Commit["Atomic result and review carry-over"]
        end

        Fixtures --> Seed
        DB -.->|"Health check gates startup"| Seed
        Seed -->|"Migrate and insert queued v1 rows"| DB
        Seed -.->|"Successful exit gates startup"| API
        Seed -.->|"Successful exit gates startup"| Reconcile
        Queue -.->|"Health check gates worker startup"| Reconcile
        API -.->|"Health check gates web startup"| Proxy
        DB --- Disk

        Proxy -->|"Forward /api requests without prefix"| API
        Catalog --> API
        Catalog --> Extract
        API -->|"Save PDF or review, queue a retry, read snapshots"| DB
        API -->|"Best-effort enqueue after Postgres commit"| Queue
        Reconcile -->|"Find queued rows and recover expired claims"| DB
        Reconcile -->|"Enqueue eligible version IDs"| Queue
        Queue -->|"Version ID payload and attempt in job ID"| Claim
        Claim -->|"Claim eligible version, load PDF, renew lease"| DB
        Claim --> Extract
        Extract -->|"Validated fields or failure"| Commit
        Commit -->|"Commit only while the attempt owns the lease"| DB
        Commit -->|"Best-effort handoff to next queued version"| Queue
    end

    Browser -->|"Load UI, read status, upload, review, retry"| Proxy
    Proxy -->|"Assets and API responses"| Browser
    Extract <-->|"Delimited PDF text and schema / structured response"| Provider
```

Solid arrows show runtime data and requests. Dashed arrows show Compose startup dependencies. The browser polls the API while work is active, and the API reads the same Postgres state the worker writes.

| Workspace | Responsibility |
| --- | --- |
| [`apps/web`](apps/web/README.md) | Vite, React, and TanStack Query show status and history, and let reviewers upload revisions and review fields. |
| [`apps/api`](apps/api/README.md) | Express validates requests, writes durable state, and serves consistent snapshots from Postgres. |
| [`apps/worker`](apps/worker/README.md) | BullMQ runs extraction independently of HTTP requests. The worker parses PDFs, calls providers, commits results, and reconciles the queue. |
| [`packages/core`](packages/core) | Pure evidence checks, extraction schema, review rules, and job options. |
| [`packages/contracts`](packages/contracts) | Shared request and response schemas and types. |
| [`packages/db`](packages/db/README.md) | Prisma client and schema, migrations, and fixture seeding. |

pnpm workspaces link the packages, and Turborepo runs build, test, and lint with Prisma client generation in the task graph. Compose waits for migrations and seeding before starting the API and worker. The seed is idempotent by manifest ID and writes queued fixture version 1 rows directly to Postgres. Invoice v2 stays available for manual upload. [Turbo configuration](turbo.json) · [Compose configuration](docker-compose.yml) · [Seeder](packages/db/src/seed.ts)

## Upload and extraction

```mermaid
sequenceDiagram
    participant UI as Browser
    participant API as Express API
    participant DB as Postgres
    participant Q as BullMQ / Redis
    participant W as Worker
    participant LLM as LLM provider

    UI->>API: POST /documents or /documents/:id/versions
    API->>DB: Commit PDF bytes and queued version
    API->>Q: Try to enqueue version ID
    API-->>UI: 201 with queued version metadata
    Q->>W: Deliver version ID and job ID
    W->>DB: Claim eligible version and read its PDF
    W->>W: Parse PDF text and build prompt
    alt Parsing succeeds
        W->>LLM: Request structured fields and evidence
        LLM-->>W: Return response or provider error
        W->>W: Validate response schema and evidence
    end
    alt Valid response
        W->>DB: Commit extracted status, run, fields, and carry-over
    else Parse, provider, or response schema fails
        W->>DB: Commit failed status, error, and available run diagnostics
    end
    UI->>API: Poll document detail or list
    API->>DB: Read a consistent snapshot
    API-->>UI: Return persisted status and results
```

1. **Intake.** The API validates the document type for a new document and accepts a PDF up to 10 MiB with a leading `%PDF-` header. Later uploads inherit the document type. Version allocation locks the parent document row so concurrent uploads get distinct numbers. The API returns after the durable write and a bounded enqueue attempt. The worker handles parsing and LLM latency. [Upload routes](apps/api/src/app.ts) · [Document transactions](apps/api/src/documents.ts)
2. **Claim.** The job ID is `extract:<versionId>:<nextAttempt>`. The worker locks the parent document and uses a compare-and-set update. The version must be queued, the job must target the next attempt, and the document must have neither an active extraction nor an earlier queued version. The worker can process two different documents concurrently. A new upload queues behind earlier work. If an older failed version is retried during a newer extraction, the active extraction finishes first. [Claim and write logic](apps/worker/src/extraction-store.ts)
3. **Parse and extract.** The worker reads the claimed version's PDF from Postgres, uses unpdf to extract text in page order, and rejects empty text or text over 80,000 JavaScript string code units. It delimits the text as untrusted data and supplies the expected fields from the shared catalog. One schema drives Anthropic forced tool output, OpenAI strict structured output, and Gemini structured JSON. The worker selects the adapter and model from `LLM_PROVIDER` and `LLM_MODEL`. [Extraction pipeline](apps/worker/src/extract.ts) · [Provider configuration](apps/worker/src/provider.ts) · [Field catalog](fixtures/expected-fields.json)
4. **Validate and commit.** After NFKC and whitespace normalization, the quote must occur in that version's parsed text and the value must occur in the quote. Both are exact, case-sensitive substring checks. Missing fields and unsupported evidence become pending gaps with a null value and a reason. PDF, provider, and malformed or schema-invalid response errors fail the run. One transaction commits terminal status and run diagnostics, plus parsed text, values, and carried reviews on success. Run diagnostics include provider, model, temperature, prompt, and response body when available. [Evidence rules](packages/core/src/evidence.ts) · [Extraction schema](packages/core/src/extraction-output.ts) · [Extraction persistence](apps/worker/src/extraction-store.ts)

## Job lifecycle and recovery

```mermaid
stateDiagram-v2
    [*] --> queued: Upload or fixture seed
    queued --> extracting: Eligible Postgres claim
    extracting --> extracted: Atomic success commit
    extracting --> failed: Atomic failure commit
    extracting --> queued: Worker boot or lease expiry
    failed --> queued: Retry endpoint
```

- **Lease and attempt.** A claim advances the durable attempt and grants a 30-second lease. The worker renews it every 10 seconds. Heartbeats and completion require the matching attempt and a live lease, so an interrupted worker's late result cannot overwrite newer work. Unique keys on version and field, and on version and attempt, protect values and run history. [Lease and persistence logic](apps/worker/src/extraction-store.ts) · [Prisma schema](packages/db/prisma/schema.prisma)
- **Reconciliation.** The single Compose worker resets extracting rows at boot before consuming jobs. That reset assumes the previous worker has stopped. Every 15 seconds it checks Postgres, requeues expired claims, and attempts to enqueue eligible queued versions after a five-second grace period from the last enqueue acknowledgement or creation. Reset claims are eligible immediately, subject to version order. This recovers work after Redis outages, `FLUSHALL`, and worker kills. A terminal commit also triggers a best-effort handoff to the next queued version. [Worker lifecycle](apps/worker/src/extraction-worker.ts) · [Reconciliation query](apps/worker/src/extraction-store.ts)
- **Retry.** BullMQ gets one attempt per job. The provider layer allows up to two SDK retries for rate limits and server errors within a 75-second deadline. The API exposes failed versions through `POST /versions/:versionId/retry`, which atomically changes failed to queued and retains the previous run. Repeated requests are no-ops once the version has left failed. The next claim advances the attempt, so recovery and user retries use a fresh job ID. [Provider retry settings](apps/worker/src/providers/shared.ts) · [Retry transaction](apps/api/src/documents.ts)

## Data model

```mermaid
erDiagram
    DOCUMENT ||--o{ DOCUMENT_VERSION : has
    DOCUMENT_VERSION ||--o{ EXTRACTION_RUN : records
    DOCUMENT_VERSION ||--o{ EXTRACTED_VALUE : contains
    EXTRACTED_VALUE ||--o{ REVIEW : receives
    EXTRACTED_VALUE o|--o{ EXTRACTED_VALUE : "is previous value for"
    REVIEW o|--o{ REVIEW : "is carried source for"
```

| Entity | Durable data and constraints |
| --- | --- |
| `Document` | Public ID, type, title, and optional unique fixture manifest ID. |
| `DocumentVersion` | Unique document and version number, PDF bytes, parsed text on success, status, error, attempt, and lease timestamps. |
| `ExtractionRun` | Unique version and attempt, with outcome and available provider diagnostics for each committed run. |
| `ExtractedValue` | Unique version and field key, original value or gap reason, evidence quote, review state, and optional previous-value link. |
| `Review` | Append-only approval or correction, with optional note and optional link to the source review when carried. |

[Prisma schema](packages/db/prisma/schema.prisma)

## Review, version comparison, and UI freshness

```mermaid
sequenceDiagram
    participant UI as Review UI
    participant API as Express API
    participant DB as Postgres

    UI->>API: POST /values/:valueId/review
    API->>DB: Lock document and check version eligibility
    alt Selected version is reviewable
        API->>DB: Append review and update field state in one transaction
        API-->>UI: 201 with saved review
        UI->>API: Refetch document detail and list
        API->>DB: Read effective values, history, and progress
        API-->>UI: Updated review and progress
    else Version became read-only
        API-->>UI: 409 Conflict
        UI->>API: Refetch to show the current version state
    end
```

- **Carry-over.** Each successfully extracted version links its fields to the corresponding values in the latest earlier extracted version. A reviewed field carries when its original extracted value is exactly equal and the old evidence quote still occurs in the new version's normalized text. This survives page and text position changes. A reviewed gap carries when both values are null and the stored reasons match exactly. The worker copies the previous review action, correction, and note and links back to the source review. Fields that fail these checks start pending with their previous value and review available. For the supplied invoice, reviewing all of v1 before uploading v2 leaves `due_date` and `total_amount` pending and carries the other three reviews. [Carry-over rules](packages/core/src/carry.ts) · [Carry-over writes](apps/worker/src/extraction-store.ts)
- **Review writes.** `POST /values/:valueId/review` appends an approval or a correction. A correction requires a non-blank replacement and accepts an optional note. The latest review determines the effective value, and the original extraction remains available. A direct review clears the carried marker and preserves history. The API checks eligibility under the same document lock used for uploads and retries. A stale write receives HTTP 409. [Review API](apps/api/src/app.ts) · [Review transaction](apps/api/src/documents.ts)
- **Version selection.** `GET /documents/:id` identifies the latest upload as `currentVersion` and accepts `?versionId=<uuid>` to select historical values and review history. `reviewableVersionId` identifies the latest extracted version if no newer version is queued or extracting. A failed newer upload lets review resume on an earlier extracted version. [Version rules](packages/core/src/review.ts) · [Document reads](apps/api/src/documents.ts)
- **Progress and freshness.** List, detail, and `GET /documents/:id/progress` count the latest upload. The UI can also show progress for the selected historical version. Each value contributes to one bucket, with carried-over taking precedence over the underlying approval or correction. TanStack Query polls every two seconds while the response contains any queued or extracting version, including an older retry. Polling stops when those versions settle. Upload, retry, and review mutations invalidate affected queries. [Progress counts](packages/core/src/index.ts) · [Query configuration](apps/web/src/api.ts) · [Detail screen](apps/web/src/document-detail.tsx)

At higher volume, PDFs can move to object storage while Postgres retains metadata and review history. Multiple workers would require expired-lease recovery at boot in place of the single-worker reset. Pagination, measured query indexes, and provider rate limits would address growth in document count and parallel work. [Scale notes](README.md#at-10000-documents) · [Decision register](DECISIONS.md)

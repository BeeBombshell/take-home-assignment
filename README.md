# Lomi Labs document review

Upload a PDF, extract fields with an LLM, and review each value against its source quote. When a revised PDF arrives, eligible reviews carry forward. [Assignment brief](docs/ASSIGNMENT.md)

## Run it

From the repository root, with Docker Compose installed:

```sh
cp .env.example .env
# Set GEMINI_API_KEY in .env.
docker compose up -d --build
```

Only the selected provider's key is needed. The template selects Gemini and the model used in the live smoke test. To switch, set `LLM_PROVIDER` and `LLM_MODEL` for that provider and uncomment and fill its key.

| Service | Default address |
| --- | --- |
| Review UI | <http://127.0.0.1:5173> |
| API | <http://127.0.0.1:3000/health> |
| Worker health | <http://127.0.0.1:3002/health> |
| Postgres and Redis | Internal Compose ports 5432 and 6379 |

Compose applies migrations and seeds version 1 of each fixture. Open **Invoice — Meridian Office Supplies**, wait for **Extracted**, and review all five fields. Click **Upload new version**, choose [invoice-001.v2.pdf](fixtures/documents/invoice-001.v2.pdf), and click **Upload PDF**. Expect three carried-over reviews and two pending fields, `due_date` and `total_amount`, with their previous values and reviews alongside.

Without the selected key, versions visibly fail. Add the key to `.env`, run `docker compose up -d --force-recreate worker`, and click **Retry** on the failed version.

## Monorepo

- [API service](apps/api/README.md) handles Express uploads, reads, reviews, and retry requests.
- [Extraction worker](apps/worker/README.md) consumes BullMQ jobs, parses PDFs, calls providers, and persists results independently of HTTP requests.
- [Reviewer web app](apps/web/README.md) uses React and TanStack Query. Vite proxies its same-origin API requests.
- [Database and migration service](packages/db/README.md) owns Prisma, migrations, and seeding.
- [Core](packages/core/README.md) holds pure evidence, extraction-output, and review logic.
- [Contracts](packages/contracts/README.md) shares API schemas, types, and fixture validation.

pnpm workspaces link the packages. Turborepo runs build, test, and lint with Prisma generation wired into the task graph. [Turbo config](turbo.json)

See [Architecture](ARCHITECTURE.md) for the full system diagram, extraction and review flows, recovery states, and database relationships.

## Schema

A document owns numbered versions. Each version stores its PDF bytes, parsed text when extraction succeeds, status, and error. It owns one value row per expected field on successful extraction and a run row per committed attempt. Runs record provider, model, outcome, prompt, and raw response when available.

A value owns append-only reviews. Its previous-value link points to the same field in the latest earlier extracted version, when available. A carried review copies the prior action, correction, and note and links back to that review. The version picker shows historical values and review states. The document detail API returns the selected version's full review history. [Prisma schema](packages/db/prisma/schema.prisma)

### Postgres indexes

The schema has 12 B-tree indexes, including six primary-key indexes on `id`. The primary keys enforce row identity and support direct lookups and joins. Prisma's migration history accounts for one of the six.

| Table | Indexed columns | Why it exists |
| --- | --- | --- |
| `documents` | Unique `(manifest_id)` | Lets fixture seeding skip a manifest ID that already exists. |
| `document_versions` | Unique `(document_id, version_no)` | Prevents duplicate version numbers for a document and supports reading its versions in order. |
| `document_versions` | Partial `(status)` for `queued` and `extracting` | Gives the worker an index over active versions for reconciliation. Queue age and lease expiry are checked separately. |
| `extracted_values` | Unique `(version_id, field_key)` | Enforces one row per field per version across retries and supports reading a version's values in field order. |
| `extraction_runs` | Unique `(version_id, attempt)` | Enforces one run per numbered attempt and supports finding runs by version. |
| `reviews` | `(value_id, created_at)` | Supports fetching review history and finding the latest review for each value. |

[SQL migrations](packages/db/prisma/migrations/) include the partial recovery index.

## Redis and Postgres

Postgres owns everything users can see. The API commits uploads before enqueueing in Redis. BullMQ receives only the version ID as payload. Jobs use `extract:<versionId>:<nextAttempt>` for deduplication and get one BullMQ attempt.

The worker locks the parent document and uses a compare-and-set update to claim an eligible version and increment its attempt. It takes a 30-second lease and renews it every 10 seconds. Heartbeats and completion require the same attempt and a live lease. Final status, run, values, and carry-over writes commit together. The unique version/field key prevents duplicate values.

The reconciler runs at boot and every 15 seconds to enqueue eligible queued versions and recover stale work. `FLUSHALL` removes Redis jobs and queue bookkeeping. Postgres retains PDFs, values, reviews, and visible outcomes, so interrupted work can be re-enqueued and failures remain retryable.

## Decisions

### Decisions the brief left open

#### Redis and Postgres consistency

Postgres commits the PDF and queued status before the API attempts to enqueue the version ID in Redis. Results, reviews, and visible outcomes stay in Postgres. Keeping outcomes in Redis would lose them on `FLUSHALL`. The worker reconciles eligible queued rows at boot and every 15 seconds, reclaiming expired leases during periodic scans. A missed enqueue can wait for the next eligible scan. Boot resets all extracting leases, which assumes a single worker process. [Redis outage integration test](apps/api/test/document-flow.integration.ts) · [Lease recovery integration test](apps/worker/test/extraction.integration.ts) · [Redis flush drill](scripts/drills/02-redis-flush.sh)

#### How extraction runs

Inline extraction would tie upload latency to the provider. The worker runs separately, although recovery can repeat a model call interrupted before commit.

- **Prompt upload.** Commit, attempt enqueue, then return `201` while extraction runs separately. [Upload with worker stopped](scripts/drills/03-duplicate-enqueue.sh) · [Timed API outage test](apps/api/test/document-flow.integration.ts)
- **Restart recovery.** A leased Postgres claim lets the worker replace interrupted attempts. [Kill drill](scripts/drills/01-worker-kill.sh)
- **No duplicate values.** Attempt-specific job IDs, compare-and-set claims, and a unique version/field key protect atomic writes. [Duplicate enqueue drill](scripts/drills/03-duplicate-enqueue.sh)
- **Visible failure.** Persist `failed` and an error. Retry explicitly. [LLM retry drill](scripts/drills/04-llm-retry.sh) · [PDF failure test](apps/worker/test/extraction.integration.ts)
- **Redis loss.** Rebuild queued work from Postgres and preserve existing outcomes. [Flush and restart drill](scripts/drills/02-redis-flush.sh)

#### A new version arriving mid-extraction

Accept the upload and queue it. One version per document extracts at a time. The earliest eligible queued version runs next, and carry-over uses the latest earlier extracted version. Retrying an older failure leaves any active extraction running. Rejecting the upload would make users resubmit. Superseding would risk discarding useful work and require cancellation. Queueing means a slow extraction delays its revisions. [Version handoff drill](scripts/drills/05-version-handoff.sh) · [Worker integration tests](apps/worker/test/extraction.integration.ts)

#### What unchanged evidence means

Carry a prior review only if the raw extracted value matches exactly and the old quote appears in the new version’s parsed text. Reviewed gaps carry when both values are null and their reasons match. Pending fields retain previous context where available. Even harmless edits can trigger re-review. Value-only or fuzzy matching could miss changes, while offsets break when text moves. “Verbatim” means an exact, case-sensitive substring after NFKC and whitespace normalization, so ligatures and line breaks can differ. A short quote can match unrelated text. [Evidence tests](packages/core/test/evidence.test.ts) · [Carry-over tests](packages/core/test/carry.test.ts) · [Two-field invoice revision test](apps/worker/test/extraction.integration.ts)

#### How the UI loads data

TanStack Query fetches the list and selected detail. Each query polls every two seconds while its response reports active work and refetches after local mutations. Streaming would add connection management for short jobs. Refresh-on-demand would make reviewers check for completion themselves. A terminal view can miss work started elsewhere until its next fetch. At scale, paginate the list and poll lightweight status data before considering server-sent events for many active reviewers. [Polling and review refresh tests](apps/web/test/document-review.test.tsx)

### Review decisions

- **Reviewability.** Only the latest extracted version is editable, and only when no later version is queued or extracting. A failed newer upload lets review resume on the earlier extracted version. Upload and review writes share a document lock.
- **Corrections.** Approval uses the extracted value. Correction requires a replacement value and accepts an optional note. The latest review determines the effective value while the original extraction and review history remain available.
- **Evidence and gaps.** Normalize Unicode to NFKC and collapse whitespace, then require exact, case-sensitive substring matches. The quote must occur in that version's parsed text and the value must occur in the quote. Missing values and invalid evidence become pending null values with reasons. Reviewers can approve or correct gaps. Malformed or schema-invalid responses fail the run.

[Decision register](DECISIONS.md)

## LLM providers

Gemini uses structured JSON, Anthropic uses forced tool output, and OpenAI uses strict structured output. The shared prompt places PDF text between generated delimiters and instructs the model to treat it as untrusted data and ignore instructions inside it. The worker validates returned evidence against the parsed PDF.

- **2026-11-27 · `gemini-4-hydrogen`** · Live invoice smoke test extracted all five fields with validated evidence and zero gaps.
- Anthropic and OpenAI are covered by mocked tests only.

## Tests and drills

For host commands, use Node 24 and pnpm 10.33.0. Run `pnpm install --frozen-lockfile` first. `pnpm build` compiles the workspaces, `pnpm lint` runs ESLint, and `pnpm test` checks evidence, carry-over, provider contracts with mocked transports, and reviewer UI behavior.

Use a fresh, disposable Compose project for each integration suite, with the normal worker stopped. Run from the repo root.

| Suite | Commands | Coverage |
| --- | --- | --- |
| API and web proxy | `docker compose up -d --build --wait api redis web`, then `pnpm build` and `pnpm --filter @lomi/api test:integration` | Seeding, upload validation, version numbering, progress, proxy responses, and intake during a Redis outage |
| Worker | `docker compose up -d --build --wait api redis`, then `docker compose run --rm --no-deps worker pnpm --filter @lomi/worker test:integration` | Real fixture PDFs, Postgres, Redis, and a fake provider exercise claims, recovery, evidence, review history, and the two-field invoice re-review |
| Live smoke test | `pnpm smoke:llm gemini` | Sends the default invoice to the configured Gemini model and reports validated values and gaps |

Run the drills in order from the repo root on a running disposable Compose stack with Bash, curl, jq, and a working extraction provider. The recorded drill run used a local fixture LLM endpoint supplied via a temporary Compose override outside the repo. The kill and handoff drills need enough extraction latency to observe an active job.

| Run | What it checks |
| --- | --- |
| [`scripts/drills/01-worker-kill.sh`](scripts/drills/01-worker-kill.sh) | SIGKILL leaves a durable in-flight claim. Restart replaces the attempt and reaches a terminal outcome. |
| [`scripts/drills/02-redis-flush.sh`](scripts/drills/02-redis-flush.sh) | A flush and restart preserve prior values, reviews, statuses, and run outcomes and recover queued work. |
| [`scripts/drills/03-duplicate-enqueue.sh`](scripts/drills/03-duplicate-enqueue.sh) | Repeated adds for the same attempt produce one job and one run. |
| [`scripts/drills/04-llm-retry.sh`](scripts/drills/04-llm-retry.sh) | A local HTTP 404 produces visible failure. Concurrent retries enqueue one new attempt, which completes after restoring the provider. |
| [`scripts/drills/05-version-handoff.sh`](scripts/drills/05-version-handoff.sh) | Uploading v2 while v1 extracts keeps v2 queued and then extracts it automatically. |

## Scope and next steps

Live deployment was cut to focus on reproducible local setup and recovery. The UI displays quote text beside each field. A PDF viewer with in-page highlighting would require retaining quote locations. Auth and reviewer identity belong together before shared use. Extraction reads the PDF text layer, so scanned PDFs need an OCR step. The UI has responsive light and dark styling focused on review state.

## At 10,000 documents

Document count sets the size of the review list. Versions per document, PDF size, upload bursts, and concurrent reviewers determine storage and processing load. The service guides cover their specific bottlenecks and failure modes. [API](apps/api/README.md#at-10000-documents) · [Worker and Redis](apps/worker/README.md#at-10000-documents) · [Review UI](apps/web/README.md#at-10000-documents) · [Postgres and migrations](packages/db/README.md#at-10000-documents)

- Move PDFs to object storage and keep version metadata and parsed text in Postgres.
- Measure query plans and extend indexes for recovery and reviewer queries where needed. Paginate document and version lists.
- Run multiple workers with expired-lease recovery at boot and during reconciliation. Add provider rate limits, per-run usage and cost tracking, and a durable dead-letter state for exhausted retry policies.
- Assign review queues to identified reviewers and track outstanding work by assignee.

## How this was built

The project used a coding agent in phases, from workspace and ingestion through recovery, carry-over, and the review UI. Each phase used the assignment checklist and decision register to constrain changes, with focused verification and small commits.

## Verification notes

The commands and paths above were checked against the repo and Compose configuration. The suites and drills were not rerun for this documentation change. The Gemini smoke result applies to the invoice and model listed above.

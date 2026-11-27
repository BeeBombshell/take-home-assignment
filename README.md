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

- [`apps/api`](apps/api) handles Express uploads, reads, reviews, and retry requests.
- [`apps/worker`](apps/worker) consumes BullMQ jobs, parses PDFs, calls providers, and persists results. Its lifecycle is independent of HTTP requests.
- [`apps/web`](apps/web) is the React reviewer UI. Vite proxies its same-origin API requests and TanStack Query refreshes the data.
- [`packages/core`](packages/core) holds pure evidence, extraction-output, and review logic with no I/O. [`packages/contracts`](packages/contracts) shares API schemas and types. [`packages/db`](packages/db) owns Prisma, migrations, and seeding.

pnpm workspaces link the packages. Turborepo runs build, test, and lint with Prisma generation wired into the task graph. [Turbo config](turbo.json)

## Schema

A document owns numbered versions. Each version stores its PDF bytes, parsed text when extraction succeeds, status, and error. It owns one value row per expected field on successful extraction and a run row per committed attempt. Runs record provider, model, outcome, prompt, and raw response when available.

A value owns append-only reviews. Its previous-value link points to the same field in the latest earlier extracted version, when available. A carried review copies the prior action, correction, and note and links back to that review. The version picker shows historical values and review states. The document detail API returns the selected version's full review history. [Prisma schema](packages/db/prisma/schema.prisma)

## Redis and Postgres

Postgres owns everything users can see. The API commits uploads before enqueueing in Redis. BullMQ receives only the version ID as payload. Jobs use `extract:<versionId>:<nextAttempt>` for deduplication and get one BullMQ attempt.

The worker locks the parent document and uses a compare-and-set update to claim an eligible version and increment its attempt. It takes a 30-second lease and renews it every 10 seconds. Heartbeats and completion require the same attempt and a live lease. Final status, run, values, and carry-over writes commit together. The unique version/field key prevents duplicate values.

The reconciler runs at boot and every 15 seconds to enqueue eligible queued versions and recover stale work. `FLUSHALL` removes Redis jobs and queue bookkeeping. Postgres retains PDFs, values, reviews, and visible outcomes, so interrupted work can be re-enqueued and failures remain retryable.

## Decisions

- **Version order.** A new upload queues behind work already in progress. A document runs one extraction at a time. The worker takes the earliest eligible queued version and lets active work finish, including when an older failed version is retried.
- **Reviewability.** Only the latest extracted version is editable, and only when no later version is queued or extracting. A failed newer upload lets review resume on the earlier extracted version. Upload and review writes share a document lock.
- **Corrections.** Approval uses the extracted value. Correction requires a replacement value and accepts an optional note. The latest review determines the effective value while the original extraction and review history remain available.
- **Evidence and gaps.** Normalize Unicode to NFKC and collapse whitespace, then require exact, case-sensitive substring matches. The quote must occur in that version's parsed text and the value must occur in the quote. Missing values and invalid evidence become pending null values with reasons. Reviewers can approve or correct gaps. Malformed or schema-invalid responses fail the run.
- **Carry-over.** Carry a review when the raw extracted values match exactly and the old quote still appears in the new text after normalization. Matching the quote by text survives position shifts, though a short quote can also match elsewhere. Reviewed gaps carry when both values are null and the reasons match. Changed fields return to pending with the previous value and review available.
- **Freshness and boot.** The UI polls every two seconds while its list or detail response contains active versions and refreshes after mutations. This fits short extractions with ordinary HTTP requests. Compose starts one worker process, so worker boot resets all extracting leases on the assumption that the previous process has stopped. Periodic recovery resets expired leases only. [Decision register](DECISIONS.md)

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

- Move PDFs to object storage and keep version metadata and parsed text in Postgres.
- Measure query plans and extend indexes for recovery and reviewer queries where needed. Paginate document and version lists.
- Run multiple workers with expired-lease recovery at boot and during reconciliation. Add provider rate limits, per-run usage and cost tracking, and a durable dead-letter state for exhausted retry policies.
- Assign review queues to identified reviewers and track outstanding work by assignee.

## How this was built

The project used a coding agent in phases, from workspace and ingestion through recovery, carry-over, and the review UI. Each phase used the assignment checklist and decision register to constrain changes, with focused verification and small commits.

## Verification notes

The commands and paths above were checked against the repo and Compose configuration. The suites and drills were not rerun for this documentation change. The Gemini smoke result applies to the invoice and model listed above.

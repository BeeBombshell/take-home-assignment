# Extraction worker

The worker consumes BullMQ jobs containing version IDs, reads the matching PDFs from Postgres, and extracts the fields in the [expected-fields catalog](../../fixtures/expected-fields.json). It validates the model response and evidence, then saves the status, results, and carried reviews in one transaction.

## Run and test

Set `LLM_PROVIDER`, `LLM_MODEL`, and the selected provider's API key in the root `.env` using [.env.example](../../.env.example). From the root, run `docker compose up -d worker`. The worker starts after Postgres, Redis, and the migration service are ready. Its process health endpoint is <http://127.0.0.1:3002/health>. Check document status in the UI to confirm an extraction succeeded.

Run `pnpm --filter @lomi/worker test` after building the workspace. The [integration suite and recovery drills](../../README.md#tests-and-drills) cover crashes, Redis loss, retries, and invoice review carry-over. Use the disposable-stack instructions when running them.

## How a job runs

1. Claim the queued version in Postgres. The attempt number and live lease identify the worker allowed to commit. One version per document can extract at a time.
2. Read the PDF text and request structured fields from Anthropic, OpenAI, or Gemini. Validate response shape and match quotes against the version's own text.
3. Commit values, gaps, carried reviews, and diagnostics together. Parsing, provider, and malformed-output failures become visible failed states that can be retried.
4. Try to enqueue the next revision. Reconciliation runs at boot and every 15 seconds to recover missing queue work and expired leases. The immediate boot reset assumes a single worker process.

## Technical decisions and trade-offs

- **Redis delivers work, Postgres owns the claim.** Attempt-specific jobs, a renewable lease, and a guarded final write let the worker recover from lost jobs and reject stale results. A crash after a provider call and before commit can repeat the call and its cost.
- **Order versions within each document.** One worker process runs up to two jobs concurrently across documents. A revision waits behind earlier active work so carry-over has a stable base, which means a slow extraction can delay that document's later versions.
- **Validate before persisting.** Structured output and exact quote checks make missing or unsupported values visible as gaps. A matching quote can still refer to the wrong field, and minor source edits can send a field back to review.

## Where it can break

- Image-only PDFs have no text layer. Empty or oversized text, provider outages, and malformed output can fail a version. BullMQ allows one attempt per job, with bounded SDK retries for transient provider errors and a visible retry action after failure.
- A new worker currently resets all extracting rows at boot. With multiple worker processes, that would invalidate healthy claims. A Redis flush can leave the queue empty while Postgres still shows a backlog.

## At 10,000 documents

Before adding replicas, make boot recovery respect unexpired leases. Bound reconciliation batches and coordinate scans across replicas. Scale concurrency across documents within provider rate limits. Track oldest queued version, lease expirations, provider latency and token cost, and failure rates to distinguish a backlog from a provider or parser problem.

## Where to read the code

- [extraction-worker.ts](src/extraction-worker.ts) manages consumption, heartbeats, handoff, and reconciliation.
- [extraction-store.ts](src/extraction-store.ts) claims work, enforces ordering, and commits results.
- [extract.ts](src/extract.ts) parses PDF text, builds the prompt, and validates the result.
- [provider.ts](src/provider.ts) selects the provider adapter and model.

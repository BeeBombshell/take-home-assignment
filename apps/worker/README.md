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

## Where to read the code

- [extraction-worker.ts](src/extraction-worker.ts) manages consumption, heartbeats, handoff, and reconciliation.
- [extraction-store.ts](src/extraction-store.ts) claims work, enforces ordering, and commits results.
- [extract.ts](src/extract.ts) parses PDF text, builds the prompt, and validates the result.
- [provider.ts](src/provider.ts) selects the provider adapter and model.

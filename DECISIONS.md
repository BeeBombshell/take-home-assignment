# Decisions

Copy the template for each new entry and append it below.

## Decision

## Options considered

## Choice

## Why

## Revisit at 10,000 documents

## Decision

Phase 1 workspace boundaries and build tasks.

## Options considered

Run the HTTP server and worker from one app, or give each process its own app in one workspace. Share utilities through app-to-app imports, or give each shared concern its own package.

## Choice

Use `apps/api` for HTTP, `apps/worker` for background processing, and `apps/web` for the reviewer UI. Use `packages/db` for Prisma and migrations, `packages/core` for pure logic, and `packages/contracts` for shared API types. Run package-level build, lint, and test through Turbo, with Prisma generation as a dependency of all three. In Compose, run migrations once after Postgres is healthy, and start the API and worker after migrations succeed. Publish the app ports on loopback, with the worker defaulting to 3002 because 3001 was occupied during local verification.

## Why

The API and worker have independent lifecycles and can still reuse one Docker image. A separate migration service ensures schema changes finish before either process starts and avoids running the same migration in both. Keeping Prisma out of core and contracts lets the pure logic and shared types run without a database. Turbo gives local and container builds an explicit dependency on the generated client.

## Revisit at 10,000 documents

Measure API and worker resource usage independently and decide whether smaller, separately deployed images would improve startup or scaling.

## Decision

Phase 1 relational schema, queue recovery index, and review history.

## Options considered

Store the latest PDF on the document or preserve each version as its own row. Store field values as structured JSON or nullable text. Scan all version statuses or index only active statuses. Enforce append-only reviews in the application or at the database boundary.

## Choice

Keep document identity separate from numbered version rows. Document IDs are text so fixture IDs can be used directly. Each version owns its PDF bytes, parsed text, status, error, attempt, and queue and lease timestamps. Enforce unique document/version and version/field pairs. Store LLM attempts in `extraction_runs` so each run can record its prompt, raw response, model, and error. Keep extracted values and review corrections as nullable PostgreSQL `text`. Track gap and review state on each extracted row, and link previous values and carried reviews by foreign key.

Use the migration's partial `document_versions_active_status_idx` on `status` for queued and extracting versions. Use the `reviews_append_only` trigger to reject updates, deletes, and truncation. Time-box the trigger to 20 minutes for implementation and a PostgreSQL smoke check in Phase 1. Use restrictive delete foreign keys for history. If a later migration adds `ON DELETE CASCADE` into reviews, the trigger will reject the cascading delete, so retention or purging needs a separate design.

## Why

Per-version storage keeps evidence tied to the source PDF and preserves history. Unique keys establish version order and give extraction retries a database guard against duplicate fields. Nullable text preserves the original strings and distinguishes gaps from present values. Run history separates debugging data from reviewable results. The partial index keeps terminal versions out of the recovery index. The trigger protects audit history even when SQL bypasses the application.

## Revisit at 10,000 documents

Measure PDF storage growth and recovery query plans. Consider object storage for PDF bytes, more selective recovery indexes based on those plans, and an explicit retention procedure for review and run history.

## Phase 2 document ingestion and reads

Uploads use multipart form data. `POST /documents` takes `type` from the expected fields fixture and uses the PDF filename as the document title. Later versions inherit the original type and title. Buffer one PDF up to 10 MiB and require a leading `%PDF-` header. The header is an intake check. Parsing and readability checks belong to extraction. Public document IDs are UUIDs for uploads and the original fixture IDs for seeded documents. Document routes accept letters, digits, hyphens, and underscores, with a 128-character limit and a letter or digit first.

A new version locks its parent document row while allocating the next number. Concurrent requests can both succeed with distinct numbers, even while an earlier version is queued or extracting. The worker will enforce extraction order independently of Redis job arrival order. Reads use the highest version number for status and progress. Detail lists version metadata newest first and includes only the latest version’s values. Reads use a repeatable-read snapshot so version metadata and progress agree during concurrent updates. API queries explicitly select metadata and value fields. A document without a version has null current version and status and zero progress.

Progress counts each value once. Values with `carriedOver` set go in the carried-over count, and the rest go in pending, approved, or corrected according to their review state. An empty values list produces four zeroes.

Enqueue to the `extraction` queue after the Postgres transaction commits, using job name `extract`, ID `extract:<versionId>:<attempt>`, one BullMQ attempt, and a payload containing only `versionId`. The producer uses a 1.5-second deadline, disables offline command buffering and automatic command replay, and logs outcome failures with the version ID. It records `enqueued_at` for the matching attempt after Redis acknowledges the job. If the acknowledgement or timestamp update fails, the durable queued version is still the successful HTTP result. A job can reach Redis when its acknowledgement times out, so later recovery must tolerate the same job ID.

## Phase 2 fixture seeding and startup

The nullable unique `documents.manifest_id` identifies seeded documents and preserves their existing public IDs. The `migrate` service runs the seed after applying migrations. A manifest-ID conflict skips the document. A new fixture document and its version 1 commit together. The backend image includes the fixtures at `FIXTURES_DIR=/app/fixtures`. The seed command only uses Postgres. Invoice version 2 stays available for manual upload.

Phase 3 must discover seeded queued rows in Postgres at worker startup and schedule them for extraction. The Phase 4 reconciler will take over ongoing recovery. Until extraction is wired, Phase 2 keeps the fixtures and uploads queued.

Run `pnpm --filter @lomi/api test:integration` after `pnpm build` against a fresh, disposable Compose project. The test uploads PDFs, creates review-state sample rows to verify progress, temporarily stops Redis, and reruns the migration service.

## Phase 3 extraction claims and handoff

Only the Postgres claim increments the durable attempt. Every producer names the Redis job `extract:<versionId>:<attempt+1>`, using the attempt currently stored in Postgres. Phase 4's retry endpoint must leave the attempt unchanged when re-queuing. The payload contains only the version ID and BullMQ gets one attempt. The worker runs two jobs concurrently. Its claim atomically changes a queued version to extracting only if no lower version for that document is queued or extracting.

Postgres starts a 30-second lease on claim, and the worker renews it every 10 seconds. The claim's attempt identifies its owner. Heartbeats and final writes require the matching attempt, extracting status, and an unexpired lease. The success and failure transactions fence the status update first and roll back if it updates zero rows. Success writes parsed text and pending rows, ignoring conflicts on the version and field key. Both outcomes write a run with a unique version and attempt. Phase 5 has an explicit insertion point inside the transaction for carry-over.

Startup discovery enqueues eligible queued heads from Postgres. After a terminal commit, the worker attempts to enqueue the lowest queued version for the document and logs enqueue failures. BullMQ removes jobs when they finish. After a skipped job has been removed, the worker checks if the version is now eligible, which closes the race where a predecessor's enqueue meets an out-of-order job still active under the same ID. Periodic reconciliation and stale-lease recovery are Phase 4 work. At higher volume, measure startup discovery and claim query plans before adding batching or indexes.

## Phase 3 PDF parsing and evidence

Use unpdf's bundled PDF.js build for Node text extraction in the Debian image. Read pages in order and preserve text item line endings and page boundaries. Everything after parsing uses only the claimed version's parsed text. Reject empty text and text over 80,000 JavaScript string code units before calling the provider. This limits model input while preserving the full accepted source for evidence. Image-only PDFs need OCR in a later phase.

Validate the quote against normalized source text, and validate the value against the normalized quote. Both checks are case-sensitive exact substring searches after NFKC and whitespace normalization. Store accepted strings as supplied. Ignore fields outside the manifest and use the first response for a duplicate field. Missing or invalid entries produce a pending gap with a reason. The market report fixture omits median household income, so the expected result includes that gap.

Run the worker integration test against a fresh, disposable Compose project with the normal worker stopped. Build the backend image and start the API and Redis with `docker compose up -d --wait api redis`. This also starts Postgres and runs the migration and seed service. Then run `docker compose run --rm --no-deps worker pnpm --filter @lomi/worker test:integration` in the same project. The test uses the API, fixture PDFs, Postgres, and Redis with a fake provider. It flushes the test Redis database to exercise boot recovery.

## Decision 13. LLM providers and structured extraction

Use the official pinned Anthropic, OpenAI, and Gemini SDKs. Choose the provider and model with `LLM_PROVIDER` and `LLM_MODEL`, and set the corresponding `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY`. A single provider interface lets the worker and smoke command use the same extraction path and lets pipeline tests use a fake. One Zod definition generates the inline JSON Schema for Anthropic forced tool use, OpenAI strict structured outputs, and Gemini JSON responses. The shared prompt delimits untrusted document text, and the shared pipeline validates the response shape and evidence. A malformed or schema-invalid response fails the run. Missing fields and unsupported evidence in a schema-valid response become reviewable gaps.

Requests share a 75-second deadline and up to two SDK retries for rate limits and server errors. The default temperature is zero and the default output limit is 8,192 tokens. Set `LLM_TEMPERATURE=omit` for models that reject a temperature parameter, or use `LLM_MAX_OUTPUT_TOKENS` to change the output budget. Use low reasoning effort or a small thinking budget on supported model families. Anthropic's forced tool choice requires extended thinking to stay disabled. The worker records the provider, model, and effective temperature for each run. A null temperature represents an omitted parameter or an invalid setting that prevented a request. The migration backfills existing runs as Anthropic at temperature zero.

Run records retain the prompt and HTTP response body when available. If a response echoes the selected credential, replace it with a redaction marker. Transport and configuration errors can fail before a response arrives. The worker logs the selected provider and model on boot. At higher volume, revisit prompt and response retention, provider rate limits, and how model choice affects extraction accuracy and cost.

Run `pnpm smoke:llm <anthropic|openai|gemini> [--fixture <manifest id or PDF filename>]` to send a fixture to the selected live API. It reads the model and key from the environment or local `.env` and uses the invoice by default. It prints extracted and gap counts and the per-field results. It uses neither Postgres nor Redis.

## Phase 4 extraction recovery and retry

Compose runs one worker process. Before that process starts consuming jobs, it resets every extracting row to queued and clears its lease and enqueue timestamp. A boot reset of all leases assumes the prior worker process has stopped. For multiple worker processes, drop that boot reset and use the expired-lease rule at boot and during periodic reconciliation.

The worker checks Postgres at boot and every 15 seconds. The periodic pass resets only extracting versions whose lease has expired. Reset versions are eligible for immediate enqueue subject to document version order. Other queued versions are eligible after a five-second grace period from the most recent enqueue acknowledgement or, for versions without an acknowledgement, from creation. Passes within a worker do not overlap. Redis errors leave rows in Postgres for the next pass.

The Redis payload still contains only the version ID. Upload, retry, handoff, and reconciliation use the shared `extractionJobOptions` helper to name jobs `extract:<versionId>:<attempt+1>` from the stored attempt. The worker uses that number in its Postgres claim predicate so an old job cannot claim a newer attempt. A lease reset keeps the interrupted claim's attempt in Postgres, which gives the replacement job a different ID.

`POST /versions/:id/retry` atomically changes failed to queued and clears the error and queue and lease timestamps. Only a successful Postgres claim advances the stored attempt. A failed run at attempt `N` used job ID `extract:<versionId>:N`. A retry of that row enqueues `extract:<versionId>:N+1`, so BullMQ can accept it even when it retains the finished job for attempt `N`. The API returns HTTP 200 with `{ documentId, version }` for retries and no-ops, and HTTP 404 for unknown or invalid IDs. The winning request enqueues after the database update commits.

Claims lock the parent document while checking eligibility. An already extracting newer version finishes if an earlier failed version is retried while it runs. The retried version then takes precedence over later queued versions. This keeps at most one extraction per document in progress and allows two different documents to extract concurrently.

A newer version's job can arrive before its predecessor finishes. The claim returns skipped and leaves the attempt unchanged. If the predecessor's handoff tries to add the same ID while the skipped job exists, BullMQ deduplicates the add. The skipped job's completion handler rechecks eligibility after BullMQ removes it and adds the same ID again if the version is now eligible. Periodic reconciliation picks up eligible versions if that enqueue fails.

Run `scripts/drills/01-worker-kill.sh` through `scripts/drills/05-version-handoff.sh` in order against a disposable Compose project with `curl` and `jq` installed and a working extraction provider. The scripts use the project's host API port from `API_PORT` when exported, or an explicit `API_URL`. The kill and handoff drills need enough provider latency to observe an in-flight extraction. The flush drill creates a sample correction via the review API, issues Redis `FLUSHALL`, and compares Postgres snapshots around service restarts. The failure drill temporarily routes OpenAI requests to a local endpoint that returns HTTP 404, restores the configured provider, and checks concurrent retries and consecutive run attempts.

## Phase 5 version comparison and reviews

Use the latest earlier extracted version as the base, skipping failed versions. Link each field to the corresponding base value, including pending fields. An existing review carries when the stored extracted values are exactly equal and the base evidence quote still appears in the new parsed text after NFKC and whitespace normalization. For gaps, both extracted values must be null and their stored gap reasons must match exactly. Both gap approvals and reviewer-supplied gap corrections can carry. Each carried review copies the action, correction, and note and points to the immediate source review, so the chain remains auditable across multiple versions.

The worker inserts values and carry reviews in the fenced extraction transaction. Only newly inserted values get carry reviews. Conflicts on the version and field key preserve existing values and review history.

The reviewable version is the latest extracted version with no later queued or extracting version. Later failed versions allow review to resume on the latest extracted version. Uploads, retries and review writes acquire the same document row lock. The review transaction checks eligibility after acquiring the lock, and returns HTTP 409 for read-only versions. A successful review appends a row and returns it with HTTP 201. An unknown value returns HTTP 404 and an invalid review body returns HTTP 400. The JSON body uses `action: "approve"` or `action: "correct"` with a non-blank `correctedValue` and optional `note`.

The latest review determines the effective value. Approval uses the original extracted value, including null for a gap. Correction uses the reviewer-supplied value. A fresh review of a carried value clears its carried flag while retaining its previous-value link and carried review row. Progress assigns each extracted field to exactly one bucket. Carried values count in the carried-over bucket even when their review state is approved or corrected.

`GET /documents/:id` returns the latest upload as `currentVersion` and exposes `reviewableVersionId` separately. Pass `?versionId=<uuid>` to select historical values. The response identifies that selection with `selectedVersionId` and includes each selected value's effective value, review history, and linked previous value with its latest review. The list, detail progress, and `GET /documents/:id/progress` count fields on the latest upload, which has zero stored fields while queued, extracting, or failed.

## Phase 6 API and web audit

Browser requests use the same-origin `/api/` prefix. Vite's dev and preview servers strip `/api` and forward the request to the API. Compose sets `API_PROXY_TARGET` to `http://api:3000`. Local Vite defaults to `http://127.0.0.1:3000`. The proxy preserves the API response status and body, including the readable JSON error `{"error":"PDF exceeds the 10 MiB limit"}` for oversized PDFs.

`GET /document-types` returns an array of `{ key, fieldKeys }` objects in fixture order. The API loads the catalog from `fixtures/expected-fields.json` at startup and uses the same keys to validate new uploads.

Document routes use `documents.id`, a public text identifier. For a seeded document, the seeder writes the manifest ID into both `id` and `manifest_id`. For example, `doc-invoice-001` is the public ID and also the seed's unique key. A user upload receives a generated UUID in `id` and leaves `manifest_id` null. The UI treats document IDs as opaque strings. Version, value, and review IDs are UUIDs.

`deriveValueState` gives the UI one display state in priority order. Carried values display as carried. Direct approvals and corrections display their review state. Pending gaps display as gaps. A pending value with a previous review displays as changed. Other pending values display as pending. The persisted review state and carried flag still determine progress. The API exposes the stored evidence quote for each value. Parsed text stays in Postgres, and quote highlighting is outside this phase.

Run the API integration suite against a fresh Compose project with `docker compose up -d --build --wait api redis web` and the worker stopped. Use the same `COMPOSE_PROJECT_NAME`, `API_PORT`, and `WEB_PORT` when running `pnpm --filter @lomi/api test:integration` on the host. The suite checks the catalog and multipart uploads through the web origin. The worker integration suite pins v2 in queued and extracting states and verifies that a rejected v1 review leaves its rows, review states, and progress intact.

## Phase 7 review UI

The document list puts items needing review or retry first when it opens. The detail screen starts with pending fields first for each selected version. Both screens retain their initial row order as data refreshes, so submitting a review keeps the field in place. Document routes use opaque document IDs. The detail URL can pin a version with `?versionId=`; without it, the server selects the latest upload. A successful upload selects the returned version. Historical review progress is counted from the selected values using the same exclusive counting rule as the API.

Enable review only when the selected version matches the non-null `reviewableVersionId`. A failed upload shows its error, Retry, and, when available, a link to review the earlier extracted version. While a newer version is queued or extracting, earlier values remain viewable with read-only controls. The version badge names the exact status. Mutations disable Approve, Correct and Save until the request and refresh settle. A stale review displays “This version changed; refreshed” and invalidates the document and list queries. Other failures show the API's error message when available.

List and detail queries poll every two seconds while their response reports an active version. `hasActiveVersions` checks all versions of a document, including retries of older failed uploads. The interval stops once everything in that query is terminal. Mutations also invalidate affected reads so work started in the UI is reflected immediately. Extraction usually takes seconds, and the workflow does not require live updates after extraction settles. Polling fits this cadence with ordinary HTTP requests and avoids a persistent streaming connection.

Evidence appears beside each field as a stored source quote or a gap reason. Changed fields show the previous effective value, review, and quote alongside the new result. The UI uses neutral surfaces and reserves the strongest emphasis for pending work. It stacks evidence and previous values on narrow screens.

## Review UI restyle

The list subline counts each document once if it has pending values or a failed extraction. It uses the same attention rule as the table and appears only after list data is available. The theme follows the operating system through `prefers-color-scheme`. Pending gets the only colored row fill and left bar. Carried and approved use text labels without a fill.

## Phase 8 verification

The stale-review web test reproduced a read-only notice that reported queued v2 as extracting. The notice now uses the blocking version's actual status, and the test checks both queued and extracting notices.

## Review UI styling refinement

The review count sits below the page title at body scale. The same blue fill marks review work in the list and on pending field cards, while the detail progress totals use neutral text. The narrow list scrolls horizontally to preserve the table's column headings and alignment. Changed fields stack their previous value and review below the current field and evidence on narrow screens.

## Document review layout polish

The selected version reserves a previous-value column only when its data includes a previous value. Individual rows keep the existing rules for displaying that value. The segmented bar uses the same counts as the adjacent text, with each segment sized to its share of the total.

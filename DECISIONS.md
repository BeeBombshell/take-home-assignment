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

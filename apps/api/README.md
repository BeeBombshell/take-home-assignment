# Document API

The Express API accepts PDF uploads, serves document history and progress, and records reviewer decisions. Postgres stores all user-visible state. Uploads and retries commit there before the API attempts to enqueue work in Redis. The worker reconciles queued versions if the enqueue fails.

## Run and test

From the [repository root](../../README.md), run `docker compose up -d api`. Compose starts Postgres and runs migrations and seeding. Start the full stack for background extraction. The API serves `GET /health` at <http://127.0.0.1:3000/health> by default.

Run `pnpm --filter @lomi/api test` after building the workspace. The [integration suite](../../README.md#tests-and-drills) uses a disposable Compose project and covers uploads, version numbering, the web proxy, and Redis outages.

## Endpoints

| Method and path | Request and result |
| --- | --- |
| `GET /documents` | Lists documents with the latest version, extraction status, and progress. |
| `GET /document-types` | Lists supported document types and their expected field keys. |
| `POST /documents` | Accepts multipart `file` and `type`. Returns `201` with the document ID and queued v1. |
| `POST /documents/:id/versions` | Accepts multipart `file`. Returns `201` with the next queued version. |
| `GET /documents/:id` | Returns the latest upload status and selected version's values and review history. Pass `?versionId=<uuid>` to select a historical version. |
| `GET /documents/:id/progress` | Returns pending, approved, corrected, and carried-over counts for the latest upload. |
| `POST /values/:valueId/review` | Appends an approval or correction. Returns `201`, or `409` if the version is read-only. |
| `POST /versions/:versionId/retry` | Returns `200` with the version. A failed version moves to queued. Other states are returned as-is. |

Uploads require a PDF with a leading `%PDF-` header and a maximum size of 10 MiB. Approval uses `{"action":"approve"}`. Correction uses `{"action":"correct","correctedValue":"14 Sep 2025","note":"Display format only"}`, with an optional note.

## Technical decisions and trade-offs

- **Commit before enqueue.** A successful upload means the PDF and queued version are in Postgres. Redis gets a bounded, best-effort enqueue after commit. This keeps uploads available during a Redis outage, with a possible wait for reconciliation before extraction starts.
- **Lock per document for writes.** Concurrent uploads get distinct version numbers, and a review racing an upload is checked against the current state under the same lock. Writes to one busy document can wait behind each other.
- **Read a consistent snapshot.** The list and detail use repeatable-read transactions so progress and version metadata agree within a response. The list currently loads all documents and derives progress from the latest version's fields. The cost grows with the number of rows returned.

## Where it can break

- A Postgres outage blocks reads and writes. A Redis outage can leave successful uploads queued until Redis and the worker are available.
- Uploads are buffered in memory. The 10 MiB limit bounds each file, but simultaneous uploads still add up. Repeating an upload after losing the HTTP response can create another document or version because uploads have no client idempotency key.

## At 10,000 documents

Start with cursor pagination for the document and version lists. Measure list latency, response size, and database time before deciding whether progress needs a stored summary. For upload bursts, move to direct object-storage uploads with a verified finalize step and an idempotency key. Keep the queued version write as the durable handoff.

## Where to read the code

- [app.ts](src/app.ts) defines routes, input validation, and enqueue handling.
- [documents.ts](src/documents.ts) implements database reads and transactions. Uploads, retries, and reviews share a document row lock.
- [extraction-queue.ts](src/extraction-queue.ts) configures the Redis producer and its bounded enqueue attempt.

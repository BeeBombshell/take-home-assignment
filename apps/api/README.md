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

## Where to read the code

- [app.ts](src/app.ts) defines routes, input validation, and enqueue handling.
- [documents.ts](src/documents.ts) implements database reads and transactions. Uploads, retries, and reviews share a document row lock.
- [extraction-queue.ts](src/extraction-queue.ts) configures the Redis producer and its bounded enqueue attempt.

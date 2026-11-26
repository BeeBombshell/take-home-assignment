# Lomi Labs take-home

## Required behavior checklist

### Monorepo and local startup

- [ ] Use one Turborepo monorepo with pnpm workspaces and wire build, test, and lint through `turbo.json`.
- [ ] Run the entire stack with `docker compose up` from the repository root, including migrations and fixture seeding.
- [ ] Seed only version 1 of each document in `fixtures/documents.json`. Use invoice version 2 as a manual upload to exercise re-extraction.

### API and durable state

- [ ] `POST /documents` accepts a PDF and document type and responds promptly without waiting for the LLM.
- [ ] `POST /documents/:id/versions` accepts a new PDF for an existing document.
- [ ] `GET /documents/:id` returns the current version, its status (`queued`, `extracting`, `extracted`, or `failed`), and its values when ready.
- [ ] `POST /values/:id/review` lets reviewers approve a value as-is or correct it. Use the same correction model in the API and UI.
- [ ] `GET /documents/:id/progress` returns pending, approved, corrected, and carried-over counts.
- [ ] Store documents, extracted values, reviews, and user-visible outcomes in Postgres. Run extraction through a Redis-backed queue.

### Extraction and recovery

- [ ] Parse PDF text and use structured LLM output to extract the expected fields for each document type from `fixtures/expected-fields.json`.
- [ ] Validate each evidence quote against the parsed text of the version being extracted, using the matching rule in the decision register.
- [ ] Store missing values and values with invalid evidence as gaps with `value: null` and a reason.
- [ ] Keep evidence validation and review tied to the correct version's text, even after newer versions exist.
- [ ] Store or log the prompt and raw LLM response per extraction for debugging.
- [ ] Recover from restarts and container kills during extraction. Affected versions must complete or become visibly retryable.
- [ ] Prevent duplicate values when the same version is extracted twice, including retries, crash recovery, and repeated user requests.
- [ ] Make PDF parsing and LLM failures visibly `failed` and retryable.
- [ ] Preserve extracted values, reviews, and visible job outcomes after Redis `FLUSHALL` and a stack restart. Interrupted work must complete or become visibly retryable.

### Versions and review

- [ ] Carry forward qualifying approvals and corrections and mark them carried over. Evidence matching must survive shifts in text position.
- [ ] Return changed values to pending and show the previous version's value and review beside them.
- [ ] Keep earlier versions and their reviews queryable.
- [ ] Handle new uploads while a prior version is extracting and document the chosen behavior.
- [ ] After reviewing invoice version 1 and uploading version 2, verify that exactly the two changed expected values need re-review.

### Review UI

- [ ] Show the document list with extraction status, current version, and review progress.
- [ ] Show each value beside its source quote and show gaps with their reasons.
- [ ] Offer approve and correct actions per value. Corrections require a value and allow an optional note.
- [ ] Make carried-over and newly pending values distinguishable, and show the previous value and review for changed values.
- [ ] Make it clear within five seconds which items need the reviewer's attention.

### Tests, README, and submission

- [ ] Test the behaviors most likely to break.
- [ ] Explain how to run the app and what to click first.
- [ ] Explain the monorepo layout, schema relationships, and Redis/Postgres coordination and recovery.
- [ ] Explain the choices left open by the brief, including how evidence is compared across versions, how concurrent version uploads behave, and how the UI stays current.
- [ ] Document scope cuts, next steps, and what would change at 10,000 documents.
- [ ] Submit the accessible code repository through the Lomi Labs portal by 28 November 2026 at 23:59 UTC. Include the live link if deployed.
- [ ] Submit coding agent session logs as a public GitHub Gist with one file per session. Keep raw logs out of the repository and verify submitted links are accessible.

## Working rules

- Make small commits per phase.
- Never add features outside the current phase.
- Put pure logic in `packages/core` with no IO.
- Ask before deviating from a decision.
- Append every non-obvious choice to `DECISIONS.md`.

## Decision register

```text
#
Decision
Choice
Why
1
Source of truth
Postgres holds everything user-visible. Redis carries only version ids.
The FLUSHALL test. Losing Redis must cause delay, never data loss.
2
Recovery
One reconciler in the worker. On boot and every 15s it re-enqueues versions that are queued too long, or extracting with a stale lease.
One mechanism covers a crash, a restart, a Redis flush and a failed enqueue.
3
Claiming work
A compare-and-set UPDATE in Postgres before any work starts.
Stops BullMQ stalled-job recovery and the reconciler from both running the same version. The unique key stays as the safety net.
4
Retries
BullMQ attempts = 1. The LLM SDK retries transient 429/5xx inside the call. Any other error sets failed. The user retries through an endpoint.
One retry layer, and failure is a visible state, not a hidden loop.
5
Atomic writes
All values from a run are written in one transaction at the end.
A failed run leaves no partial rows to clean up.
6
Idempotency
Unique (version_id, field_key) with ON CONFLICT DO NOTHING. Reviews are never overwritten.
Retries, crash recovery and double clicks all land on the same rows.
7
Evidence check
Normalize Unicode (NFKC) and whitespace only, then require an exact, case-sensitive substring match in that version's own stored text. No fuzzy matching.
The brief says verbatim. Fuzzy matching weakens the hallucination defense.
8
Gaps
Missing value, bad evidence or schema-invalid output becomes value null plus a reason. Gaps start pending. A reviewer can approve (confirm it is truly missing) or correct (supply a value).
Gaps stay visible and reviewable, never hidden.
9
Correction model
A correction replaces the effective value. The original LLM value and every review are kept in an append-only history.
One simple model for API and UI, fully auditable.
10
Carry-over rule
Carry a review only if the old value was reviewed, the new extracted value equals the old one, and the old evidence quote still appears (normalized) in the new version's text. Otherwise the value is pending and links to the previous value.
Based on evidence text, not offsets, so it survives page shifts. The LLM never decides what changed.
11
Version during extraction
Queue it, never supersede. A document's versions are processed strictly in order. The carry base is the latest earlier version with status extracted.
Easiest to explain, no cancellation logic, no lost review work.
12
PDF storage
PDF bytes (bytea) and parsed text are stored per version in Postgres.
One system of record, and old versions stay fully queryable. At scale, move PDFs to object storage.
13
LLM usage
Anthropic API with tool use for structured output, temperature 0, model name from env. Provider sits behind an interface so tests use a fake. Document text is wrapped as untrusted data.
The JD names this skill. Deterministic output makes carry-over stable. Wrapping defends against prompt injection.
14
Stack
Express and TypeScript, Prisma for schema and migrations with raw SQL for the claim, Vite and React with TanStack Query, pnpm and Turborepo.
Matches the JD stack. Vite avoids SSR we do not need.
15
UI freshness
Poll every 2s, and only while something is non-terminal.
Extraction takes seconds. Streaming adds infrastructure for no gain here.
16
Seeding
Idempotent and keyed on the manifest id. It inserts queued rows without touching Redis, and the reconciler enqueues them.
Works even if Redis is down at boot, and reuses the recovery path.
```

# Reviewer web app

The React app shows extraction status and review progress, with pending fields and failures easy to find. Reviewers can approve a field, correct it, inspect earlier versions, upload a revision, and retry a failed extraction.

## Run and test

From the [repository root](../../README.md), run `docker compose up -d` and open <http://127.0.0.1:5173/>. Vite forwards same-origin `/api/` requests to Express. Run `pnpm --filter @lomi/web test` after building the workspace to check polling and review interactions.

## Try the review flow

Open **Invoice — Meridian Office Supplies** and review all five fields in v1. Use **Upload new version** with [invoice-001.v2.pdf](../../fixtures/documents/invoice-001.v2.pdf). When extraction finishes, the due date and total amount should be pending and the other three reviews should carry over. The version picker lets you inspect v1 again.

## Technical decisions and trade-offs

- **Poll while work is active.** TanStack Query refreshes every two seconds while a response reports queued or extracting work, and refetches after local mutations. This keeps the client simple, with repeated requests and a short delay before new states appear.
- **Use the API's reviewable version.** The UI can display a historical version in place while the API remains responsible for accepting writes. Local mutations refresh the list and detail, so updating a field also refreshes its document's progress.
- **Show evidence beside the field.** Quotes and previous reviews make comparisons quick. A reviewer who needs surrounding PDF layout or the exact page location has only the stored quote in the UI.

## Where it can break

- An idle view can miss a job started elsewhere until the next fetch, such as on window focus. If another upload makes the selected version read-only, a stale review gets a `409` and the UI refreshes.
- One active version can keep the entire list polling. A large list increases transfer and rendering work, especially when several reviewers leave it open.

## At 10,000 documents

Use server-side pages and filters for pending review and failed extraction. Fetch history on demand and poll compact status data for the visible page. Measure response size, render time, and polling traffic with concurrent reviewers before adding server-sent events.

## Where to read the code

- [document-list.tsx](src/document-list.tsx) shows status, latest version, and progress across documents.
- [document-detail.tsx](src/document-detail.tsx) manages version selection, upload, retry, and review actions.
- [review-fields.tsx](src/review-fields.tsx) renders current values, quotes, gaps, and previous reviews.
- [api.ts](src/api.ts) validates API responses and polls every two seconds while work is active. Local mutations refresh the affected views.

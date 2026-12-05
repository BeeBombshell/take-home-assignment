# Reviewer web app

The React app shows extraction status and review progress, with pending fields and failures easy to find. Reviewers can approve a field, correct it, inspect earlier versions, upload a revision, and retry a failed extraction.

## Run and test

From the [repository root](../../README.md), run `docker compose up -d` and open <http://127.0.0.1:5173/>. Vite forwards same-origin `/api/` requests to Express. Run `pnpm --filter @lomi/web test` after building the workspace to check polling and review interactions.

## Try the review flow

Open **Invoice — Meridian Office Supplies** and review all five fields in v1. Use **Upload new version** with [invoice-001.v2.pdf](../../fixtures/documents/invoice-001.v2.pdf). When extraction finishes, the due date and total amount should be pending and the other three reviews should carry over. The version picker lets you inspect v1 again.

## Where to read the code

- [document-list.tsx](src/document-list.tsx) shows status, latest version, and progress across documents.
- [document-detail.tsx](src/document-detail.tsx) manages version selection, upload, retry, and review actions.
- [review-fields.tsx](src/review-fields.tsx) renders current values, quotes, gaps, and previous reviews.
- [api.ts](src/api.ts) validates API responses and polls every two seconds while work is active. Local mutations refresh the affected views.

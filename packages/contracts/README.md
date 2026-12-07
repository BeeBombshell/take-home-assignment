# Contracts

`@lomi/contracts` defines the shared Zod schemas and TypeScript types for the API and web app. The API validates request fields with these schemas, and the web client validates JSON responses before rendering. The worker and database seeder also use the package to validate fixture configuration.

## What lives here

- Document IDs, upload metadata, version status, document list and detail responses, progress counts, and API errors.
- Review requests and history. Approval carries only the action. Correction requires a replacement value and accepts an optional note.
- Expected-field configuration and the fixture manifest.
- The field badge helper, which maps response data to the review state shown in the UI.

Update the [shared schemas](src/index.ts) when a request or response changes so both sides use the same shape. Evidence validation and carry-over rules live in [Core](../core/README.md).

Run the package tests from the repository root with `pnpm --filter @lomi/contracts test`.

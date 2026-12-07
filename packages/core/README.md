# Core

`@lomi/core` contains pure document-processing and review rules. The API and worker supply inputs and handle database, queue, PDF parsing, and provider calls. The web app uses the same progress counting logic as the API.

## What lives here

- [Evidence validation](src/evidence.ts) normalizes Unicode and whitespace, checks quotes against the version's parsed text, and turns missing or invalid fields into gaps.
- [Extraction output](src/extraction-output.ts) defines the structured response schema for providers and validates their returned data.
- [Carry-over rules](src/carry.ts) decide whether a previous review can carry forward using the extracted value and evidence or the gap reason.
- [Review rules](src/review.ts) compute the effective value after a correction and identify the version currently open for review.
- [Package entry point](src/index.ts) exports these rules along with progress counts, PDF signature and size checks, and the shared extraction job ID convention.

Run the package tests from the repository root with `pnpm --filter @lomi/core test`.

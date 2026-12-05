# Database and migration service

This workspace owns the Prisma client, Postgres schema, migrations, and fixture seeder. The API and worker use the same client. Postgres retains PDFs, parsed text, extraction attempts, values, and review history across Redis resets.

## Run and inspect

The Compose `migrate` service uses `pnpm --filter @lomi/db migrate:seed` to apply migrations and seed version 1 of each fixture. From the root, `docker compose up migrate` runs that one-shot service. Seeding uses the manifest ID to keep repeated runs safe. It creates queued versions in Postgres for the worker to discover.

## Technical decisions and trade-offs

- **Store PDF bytes with the version.** The upload and queued state commit together, and the worker can always read the correct version's source. PDF bytes, parsed text, prompts, and responses all add to database size and backup cost.
- **Enforce invariants in Postgres.** Unique keys guard version numbers, field keys per version, and run attempts. A trigger keeps reviews append-only even when SQL bypasses the API. History stays auditable, and purging it requires an explicit retention design.
- **Run migrations and seeding before app startup.** A one-shot service applies one schema before the API and worker connect. Seeding is idempotent by manifest ID, so rerunning it preserves existing fixtures and reviews.

## Where it can break

- A failed migration or unreadable fixture blocks startup through Compose. Losing the Postgres volume loses durable records unless a backup exists. Redis cannot restore them.
- Frequent uploads and reviews on the same document contend for its row lock. A large active backlog can still make reconciliation expensive even with the partial index on queued and extracting rows.

## At 10,000 documents

Measure database size by table, restore time, lock waits, and query plans. Move PDFs to object storage with checksums and keep version metadata, parsed text, and review history in Postgres. Size connection pools across replicas and evaluate indexes for measured list and recovery queries. Define retention and access controls for diagnostics because prompts can contain document text.

## Where to read the code

- [schema.prisma](prisma/schema.prisma) defines relationships and unique keys, including one extracted value per version and field.
- [Migrations](prisma/migrations/) create the schema, recovery index, and database trigger that keeps reviews append-only.
- [seed.ts](src/seed.ts) loads the fixture manifest and inserts initial versions.
- [Architecture data model](../../ARCHITECTURE.md#data-model) shows how documents, versions, runs, values, and reviews connect.

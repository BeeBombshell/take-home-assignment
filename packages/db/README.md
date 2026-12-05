# Database and migration service

This workspace owns the Prisma client, Postgres schema, migrations, and fixture seeder. The API and worker use the same client. Postgres retains PDFs, parsed text, extraction attempts, values, and review history across Redis resets.

## Run and inspect

The Compose `migrate` service uses `pnpm --filter @lomi/db migrate:seed` to apply migrations and seed version 1 of each fixture. From the root, `docker compose up migrate` runs that one-shot service. Seeding uses the manifest ID to keep repeated runs safe. It creates queued versions in Postgres for the worker to discover.

- [schema.prisma](prisma/schema.prisma) defines relationships and unique keys, including one extracted value per version and field.
- [Migrations](prisma/migrations/) create the schema, recovery index, and database trigger that keeps reviews append-only.
- [seed.ts](src/seed.ts) loads the fixture manifest and inserts initial versions.
- [Architecture data model](../../ARCHITECTURE.md#data-model) shows how documents, versions, runs, values, and reviews connect.

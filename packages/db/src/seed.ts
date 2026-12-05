import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fixtureManifestSchema } from '@lomi/contracts'
import pino from 'pino'
import { createDatabase } from './client.js'

const logger = pino({ base: { service: 'seed' } })

/** Insert a queued v1 for each new manifest ID so the worker can discover it later. */
async function seed() {
  const directory = process.env.FIXTURES_DIR ?? fileURLToPath(new URL('../../../fixtures', import.meta.url))
  const manifest = fixtureManifestSchema.parse(JSON.parse(await readFile(join(directory, 'documents.json'), 'utf8')))
  const db = createDatabase()
  try {
    for (const document of manifest) {
      const firstVersion = document.versions.find(({ version }) => version === 1)
      if (!firstVersion) throw new Error(`Fixture ${document.id} has no version 1`)

      const versionId = await db.$transaction(async (transaction) => {
        const inserted = await transaction.$queryRaw<{ id: string }[]>`
          INSERT INTO documents (id, manifest_id, type, title)
          VALUES (${document.id}, ${document.id}, ${document.type}, ${document.title})
          ON CONFLICT (manifest_id) DO NOTHING
          RETURNING id
        `
        if (!inserted.length) return

        const version = await transaction.documentVersion.create({
          data: {
            documentId: inserted[0].id,
            versionNo: 1,
            pdf: await readFile(join(directory, firstVersion.file)),
            status: 'queued',
          },
          select: { id: true },
        })
        return version.id
      })

      if (versionId) logger.info({ versionId, documentId: document.id }, 'Seeded queued fixture')
    }
  } finally {
    await db.$disconnect()
  }
}

seed().catch((err: unknown) => {
  logger.error({ err, versionId: null }, 'Fixture seeding failed')
  process.exitCode = 1
})

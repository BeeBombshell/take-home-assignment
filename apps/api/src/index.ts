import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expectedFieldsSchema } from '@lomi/contracts'
import { createDatabase } from '@lomi/db'
import pino from 'pino'
import { createApp } from './app.js'
import { createExtractionQueue } from './extraction-queue.js'

const logger = pino({ base: { service: 'api' } })

/** Load the field catalog, connect the API dependencies, and start the HTTP listener. */
async function start() {
  const directory = process.env.FIXTURES_DIR ?? fileURLToPath(new URL('../../../fixtures', import.meta.url))
  const expectedFields = expectedFieldsSchema.parse(JSON.parse(await readFile(join(directory, 'expected-fields.json'), 'utf8')))
  const db = createDatabase()
  const queue = createExtractionQueue(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379')
  const app = createApp({
    db,
    expectedFields,
    enqueue: queue.enqueue,
    logger,
  })
  const server = app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0')

  // Let open requests finish before disconnecting their database and queue clients.
  function shutdown() {
    server.close(async () => {
      await Promise.all([db.$disconnect(), queue.close()])
    })
  }

  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

start().catch((err: unknown) => {
  logger.error({ err, versionId: null }, 'API startup failed')
  process.exitCode = 1
})

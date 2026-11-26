import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expectedFieldsSchema } from '@lomi/contracts'
import { createDatabase } from '@lomi/db'
import pino from 'pino'
import { startExtractionWorker } from './extraction-worker.js'
import { createHealthServer } from './health-server.js'
import { createAnthropicProvider } from './provider.js'

const logger = pino({ base: { service: 'worker' } })

async function start() {
  const directory = process.env.FIXTURES_DIR ?? fileURLToPath(new URL('../../../fixtures', import.meta.url))
  const expectedFields = expectedFieldsSchema.parse(JSON.parse(await readFile(join(directory, 'expected-fields.json'), 'utf8')))
  const db = createDatabase()
  const extraction = startExtractionWorker({
    db,
    expectedFields,
    logger,
    redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
    provider: createAnthropicProvider(process.env.ANTHROPIC_API_KEY, process.env.ANTHROPIC_MODEL),
  })
  const server = createHealthServer().listen(Number(process.env.PORT ?? 3002), '0.0.0.0')

  function shutdown() {
    server.close()
    void extraction.close().then(() => db.$disconnect()).catch((err: unknown) => {
      logger.error({ err }, 'Worker shutdown failed')
      process.exitCode = 1
    })
  }

  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

start().catch((err: unknown) => {
  logger.error({ err }, 'Worker startup failed')
  process.exitCode = 1
})

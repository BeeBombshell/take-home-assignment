import { fileURLToPath } from 'node:url'
import { createDatabase } from '@lomi/db'
import pino from 'pino'
import { startExtractionWorker } from './extraction-worker.js'
import { loadExpectedFields } from './fixture-config.js'
import { createHealthServer } from './health-server.js'
import { createExtractionProvider, readProviderConfiguration, redactProviderKeys } from './provider.js'

const logger = pino({ base: { service: 'worker' } })

/** Configure extraction and wait for startup reconciliation before exposing health. */
async function start() {
  const directory = process.env.FIXTURES_DIR ?? fileURLToPath(new URL('../../../fixtures', import.meta.url))
  const expectedFields = await loadExpectedFields(directory)
  const db = createDatabase()
  const provider = createExtractionProvider(readProviderConfiguration(process.env))
  logger.info({ provider: provider.provider, model: redactProviderKeys(provider.model, process.env) }, 'Extraction provider configured')
  const extraction = startExtractionWorker({
    db,
    expectedFields,
    logger,
    redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
    provider,
  })
  try {
    await extraction.ready
  } catch (err) {
    await Promise.allSettled([extraction.close(), db.$disconnect()])
    throw err
  }
  const server = createHealthServer().listen(Number(process.env.PORT ?? 3002), '0.0.0.0')

  // Stop the consumer before disconnecting Postgres so active jobs can finish their writes.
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

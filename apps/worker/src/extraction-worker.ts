import { extractionJobOptions } from '@lomi/core'
import type { PrismaClient } from '@lomi/db'
import { Queue, Worker } from 'bullmq'
import { Redis } from 'ioredis'
import type { Logger } from 'pino'
import { extractPdfFields } from './extract.js'
import type { ExpectedField, RunDiagnostics } from './extract.js'
import {
  claimVersion,
  findEligibleQueuedVersions,
  findNextQueuedVersion,
  findVersionsToReconcile,
  persistExtraction,
  renewLease,
} from './extraction-store.js'
import type { QueuedAttempt } from './extraction-store.js'
import type { ExtractionProvider, ProviderMetadata } from './provider.js'

type JobData = { versionId: string }
type Dependencies = {
  db: PrismaClient
  redisUrl: string
  expectedFields: Readonly<Record<string, readonly ExpectedField[]>>
  provider: ExtractionProvider
  logger: Logger
}

/** Reconcile before consuming jobs, then keep recovering work while the consumer runs. */
export function startExtractionWorker({ db, redisUrl, expectedFields, provider, logger }: Dependencies) {
  const consumer = new Redis(redisUrl, { maxRetriesPerRequest: null })
  const producer = new Redis(redisUrl, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    autoResendUnfulfilledCommands: false,
    commandTimeout: 1_500,
  })
  const queue = new Queue<JobData>('extraction', { connection: producer })
  let closing = false

  // Record the Redis acknowledgement only if this attempt is still queued.
  async function enqueue({ id, attempt }: QueuedAttempt) {
    try {
      if (producer.status !== 'ready') throw new Error('Redis connection is unavailable')
      await queue.add('extract', { versionId: id }, extractionJobOptions(id, attempt))
      await db.documentVersion.updateMany({
        where: { id, status: 'queued', attempt },
        data: { enqueuedAt: new Date() },
      })
    } catch (err) {
      logger.warn({ err, versionId: id, attempt }, 'Could not enqueue or record queued version')
    }
  }

  // A skipped job can become eligible while its predecessor is finishing.
  async function discoverEligible(versionId: string) {
    try {
      for (const queued of await findEligibleQueuedVersions(db, versionId)) {
        if (closing) return
        await enqueue(queued)
      }
    } catch (err) {
      logger.warn({ err, versionId }, 'Could not discover eligible queued versions')
    }
  }

  // Jobs only suggest work. Claim the exact attempt in Postgres before parsing or calling the model.
  const worker = new Worker<JobData, 'skipped' | 'processed'>('extraction', async ({ data, id }) => {
    const attempt = Number(id?.split(':').at(-1))
    if (!Number.isSafeInteger(attempt) || attempt < 1) return 'skipped'
    const version = await claimVersion(db, data.versionId, attempt)
    if (!version) return 'skipped'

    const log = logger.child({ versionId: version.id, attempt: version.attempt })
    let heartbeatPending = false
    const heartbeat = setInterval(() => {
      if (heartbeatPending) return
      heartbeatPending = true
      void renewLease(db, version)
        .catch((err: unknown) => log.warn({ err }, 'Could not renew extraction lease'))
        .finally(() => { heartbeatPending = false })
    }, 10_000)

    const run: RunDiagnostics & ProviderMetadata = {
      provider: provider.provider,
      model: provider.model,
      temperature: provider.temperature,
      prompt: null,
      rawResponse: null,
    }
    let committed: boolean
    try {
      const fields = Object.hasOwn(expectedFields, version.documentType) ? expectedFields[version.documentType] : undefined
      if (!fields) throw new Error(`No expected fields for document type ${version.documentType}`)
      const extracted = await extractPdfFields(version.pdf, version.documentType, fields, provider, run)
      committed = await persistExtraction(db, version, run, { status: 'extracted', ...extracted })
    } catch (err) {
      const error = (err instanceof Error ? err.message : String(err)).replaceAll('\0', '')
      committed = await persistExtraction(db, version, run, { status: 'failed', error })
      if (committed) log.warn({ error }, 'Extraction failed')
    } finally {
      clearInterval(heartbeat)
    }

    if (committed) {
      try {
        const next = await findNextQueuedVersion(db, version.documentId)
        if (next) await enqueue(next)
      } catch (err) {
        log.warn({ err }, 'Could not find the next queued version')
      }
    }
    return 'processed'
  }, { connection: consumer, concurrency: 2, autorun: false })

  worker.on('error', (err) => logger.error({ err }, 'Extraction worker error'))
  worker.on('failed', (job, err) => logger.error({ err, versionId: job?.data.versionId }, 'Extraction job failed'))
  queue.on('error', (err) => logger.warn({ err }, 'Extraction queue error'))

  // A predecessor can finish while this skipped job still holds the same Redis job ID.
  // Check again after BullMQ has removed the skipped job so that handoff cannot be lost.
  const discoveries = new Set<Promise<void>>()
  worker.on('completed', (job, result) => {
    if (closing || result !== 'skipped') return
    const discovery = discoverEligible(job.data.versionId)
    discoveries.add(discovery)
    void discovery.finally(() => discoveries.delete(discovery))
  })

  // Read the durable queue state so recovery also works after Redis loses its jobs.
  async function reconcile(boot: boolean) {
    for (const version of await findVersionsToReconcile(db, boot)) {
      if (closing) return
      await enqueue(version)
    }
  }

  let timer: ReturnType<typeof setInterval> | undefined
  let reconciliation: Promise<void> | undefined
  const ready = (async () => {
    await reconcile(true)
    if (closing) return
    void worker.run().catch((err: unknown) => logger.error({ err }, 'Extraction worker stopped'))
    timer = setInterval(() => {
      if (reconciliation) return
      reconciliation = reconcile(false)
        .catch((err: unknown) => logger.warn({ err }, 'Extraction reconciliation failed'))
        .finally(() => { reconciliation = undefined })
    }, 15_000)
  })()

  return {
    ready,
    // Drain consumption and recovery tasks before closing their Redis connections.
    async close() {
      closing = true
      clearInterval(timer)
      await worker.close()
      await Promise.allSettled([ready, reconciliation, ...discoveries])
      producer.disconnect()
      await queue.close()
      consumer.disconnect()
    },
  }
}

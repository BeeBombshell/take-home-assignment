import { extractionJobOptions } from '@lomi/core'
import { Queue } from 'bullmq'
import { Redis } from 'ioredis'

const enqueueTimeoutMs = 1_500

/** Create the API's enqueue-only Redis client with a deadline for each handoff. */
export function createExtractionQueue(redisUrl: string) {
  const connection = new Redis(redisUrl, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    autoResendUnfulfilledCommands: false,
    connectTimeout: enqueueTimeoutMs,
    commandTimeout: enqueueTimeoutMs,
  })
  const queue = new Queue<{ versionId: string }>('extraction', { connection })

  // Producer errors are reported by the upload handler with the affected version ID.
  queue.on('error', () => {})

  return {
    // A timeout can occur before Redis is ready. In that case, leave the work to reconciliation.
    async enqueue(versionId: string, attempt: number) {
      let timeout: ReturnType<typeof setTimeout> | undefined
      let timedOut = false
      try {
        const deadline = new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            timedOut = true
            reject(new Error('Redis enqueue timed out'))
          }, enqueueTimeoutMs)
        })
        // Skip a late enqueue if the deadline passed during connection setup.
        const enqueue = async () => {
          if (connection.status === 'reconnecting' || connection.status === 'close' || connection.status === 'end') {
            throw new Error('Redis connection is unavailable')
          }
          await queue.waitUntilReady()
          if (timedOut) return

          await queue.add('extract', { versionId }, extractionJobOptions(versionId, attempt))
        }
        await Promise.race([enqueue(), deadline])
      } finally {
        clearTimeout(timeout)
      }
    },
    // Disconnect Redis to release pending readiness waits during shutdown.
    async close() {
      connection.disconnect()
      await queue.close()
    },
  }
}

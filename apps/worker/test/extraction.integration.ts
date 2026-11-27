import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { documentUploadResponseSchema } from '@lomi/contracts'
import { extractionJobOptions } from '@lomi/core'
import { createDatabase } from '@lomi/db'
import { Queue } from 'bullmq'
import { Redis } from 'ioredis'
import pino from 'pino'
import { claimVersion, persistExtraction, renewLease } from '../src/extraction-store.js'
import { startExtractionWorker } from '../src/extraction-worker.js'
import { createExtractionProvider, readProviderConfiguration } from '../src/provider.js'
import { fakeProvider, fixtureCases, invoiceFields, readExpectedFields, readPdf } from './fixture-cases.js'

async function until(condition: () => Promise<boolean>, message: string) {
  const deadline = Date.now() + 25_000
  do {
    if (await condition()) return
    await delay(50)
  } while (Date.now() < deadline)
  assert.fail(message)
}

test('Worker on a fresh, dedicated Compose database and queue', async (t) => {
  const db = createDatabase()
  const redisUrl = process.env.REDIS_URL
  assert.ok(redisUrl, 'REDIS_URL is required')
  const connection = new Redis(redisUrl)
  const queue = new Queue<{ versionId: string }>('extraction', { connection })
  const expectedFields = await readExpectedFields()
  const logger = pino({ level: 'silent' })
  const invoice = await readPdf('invoice-001.pdf')
  const revised = await readPdf('invoice-001.v2.pdf')
  const run = { provider: 'fake', model: 'fake', temperature: 0, prompt: 'test prompt', rawResponse: 'test response' }
  const apiUrl = process.env.API_URL ?? 'http://api:3000'

  async function makeDocument(...pdfs: Uint8Array<ArrayBuffer>[]) {
    return db.document.create({
      data: {
        type: 'invoice',
        title: 'Integration test',
        versions: { create: pdfs.map((pdf, index) => ({ pdf, versionNo: index + 1 })) },
      },
      include: { versions: { orderBy: { versionNo: 'asc' } } },
    })
  }

  function readVersion(id: string) {
    return db.documentVersion.findUniqueOrThrow({
      where: { id },
      include: { extractionRuns: true, values: true },
    })
  }

  async function uploadInvoice() {
    const form = new FormData()
    form.set('type', 'invoice')
    form.set('file', new Blob([invoice], { type: 'application/pdf' }), 'invoice.pdf')
    const response = await fetch(`${apiUrl}/documents`, { method: 'POST', body: form })
    assert.equal(response.status, 201)
    return documentUploadResponseSchema.parse(await response.json()).version
  }

  async function retry(id: string) {
    const response = await fetch(`${apiUrl}/versions/${id}/retry`, { method: 'POST' })
    assert.equal(response.status, 200)
    const { version } = documentUploadResponseSchema.parse(await response.json())
    assert.equal(version.id, id)
    assert.equal(version.status, 'queued')
    assert.equal(version.error, null)
  }

  try {
    assert.equal(await db.documentVersion.count({ where: { status: 'queued' } }), 3)
    assert.equal(await db.documentVersion.count(), 3)
    await queue.waitUntilReady()

    await t.test('rejects duplicate claims and rolls back both stale terminal outcomes', async () => {
      const { versions: [{ id }] } = await makeDocument(invoice)
      const claims = await Promise.all([claimVersion(db, id, 1), claimVersion(db, id, 1)])
      const claimed = claims.filter((claim) => claim !== undefined)
      assert.equal(claimed.length, 1)
      const [old] = claimed
      assert.equal(old.attempt, 1)
      assert.equal(await renewLease(db, old), 1)
      await db.$executeRaw`UPDATE document_versions SET lease_expires_at = now() - interval '1 second' WHERE id = ${id}::uuid`

      const result = {
        status: 'extracted' as const,
        parsedText: 'test text',
        values: [{ fieldKey: 'vendor_name', value: 'test text', evidenceQuote: 'test text', gapReason: null }],
      }
      assert.equal(await renewLease(db, old), 0)
      assert.equal(await persistExtraction(db, old, run, result), false)
      assert.equal(await persistExtraction(db, old, run, { status: 'failed', error: 'stale error' }), false)
      const expired = await readVersion(id)
      assert.equal(expired.status, 'extracting')
      assert.equal(expired.error, null)
      assert.equal(expired.parsedText, null)
      assert.deepEqual(expired.values, [])
      assert.deepEqual(expired.extractionRuns, [])

      await db.documentVersion.update({ where: { id }, data: { status: 'queued' } })
      assert.equal(await claimVersion(db, id, 1), undefined)
      const current = await claimVersion(db, id, 2)
      assert.ok(current)
      assert.equal(current.attempt, 2)
      assert.equal(await persistExtraction(db, old, run, result), false)
      await db.extractedValue.create({ data: { versionId: id, fieldKey: 'vendor_name', value: 'keep me' } })
      assert.equal(await persistExtraction(db, current, run, result), true)
      const finished = await readVersion(id)
      assert.deepEqual(finished.values.map(({ value }) => value), ['keep me'])
      assert.deepEqual(finished.extractionRuns.map(({ attempt }) => attempt), [2])
      await assert.rejects(db.extractionRun.create({ data: { versionId: id, attempt: 2, ...run } }), { code: 'P2002' })
    })

    await t.test('discovers seeded PDFs and hands off after an out-of-order delivery', async () => {
      const worker = startExtractionWorker({
        db, redisUrl, expectedFields, logger,
        provider: {
          ...fakeProvider(invoiceFields),
          extract(prompt) {
            const fields = prompt.includes('market_report')
              ? fixtureCases[3].fields
              : prompt.includes('this lease') ? fixtureCases[2].fields : invoiceFields
            return fakeProvider(fields).extract(prompt)
          },
        },
      })
      try {
        await worker.ready
        const seeds = await db.documentVersion.findMany({
          where: { document: { manifestId: { not: null } } },
          select: { id: true },
        })
        await until(async () => (await Promise.all(seeds.map(({ id }) => readVersion(id))))
          .every(({ status, extractionRuns }) => status === 'extracted' && extractionRuns.length === 1),
        'Seeded versions did not extract')

        const { versions: [first, next] } = await makeDocument(invoice, revised)
        const nextOptions = extractionJobOptions(next.id, next.attempt)
        assert.equal(nextOptions.jobId, `extract:${next.id}:1`)
        const earlyJob = await queue.add('extract', { versionId: next.id }, nextOptions)
        assert.deepEqual(earlyJob.data, { versionId: next.id })
        assert.equal(earlyJob.opts.attempts, 1)
        await until(async () => !(await queue.getJob(nextOptions.jobId)), 'Out-of-order job did not complete')
        assert.equal((await readVersion(next.id)).attempt, 0)
        await queue.add('extract', { versionId: first.id }, extractionJobOptions(first.id, first.attempt))
        await until(async () => (await readVersion(next.id)).status === 'extracted', 'Next version did not extract')

        const [original, current] = await Promise.all([readVersion(first.id), readVersion(next.id)])
        for (const version of [original, current]) {
          assert.equal(version.status, 'extracted')
          assert.equal(version.attempt, 1)
          assert.equal(version.extractionRuns.length, 1)
          assert.equal(version.extractionRuns[0].provider, 'fake')
          assert.equal(version.extractionRuns[0].model, 'fake')
          assert.equal(version.extractionRuns[0].temperature, null)
          assert.ok(version.extractionRuns[0].prompt?.includes(version.parsedText ?? 'invalid'))
          assert.equal(version.extractionRuns[0].rawResponse, JSON.stringify({ fields: invoiceFields }))
          assert.equal(version.values.length, expectedFields.invoice.length)
          assert.ok(version.values.every(({ reviewState, carriedOver, previousValueId }) =>
            reviewState === 'pending' && !carriedOver && previousValueId === null))
        }
        assert.ok(original.values.every(({ gapReason }) => gapReason === null))
        assert.deepEqual(current.values.filter(({ gapReason }) => gapReason !== null)
          .map(({ fieldKey, value, gapReason }) => [fieldKey, value, gapReason]).sort(), [
          ['due_date', null, 'evidence_not_in_text'],
          ['total_amount', null, 'evidence_not_in_text'],
        ])
      } finally {
        await worker.close()
      }
    })

    await t.test('records PDF and missing-key failures and advances after a failed version', async () => {
      const { versions: [broken, next] } = await makeDocument(Buffer.from('%PDF-1.4\ninvalid'), invoice)
      const worker = startExtractionWorker({
        db, redisUrl, expectedFields, logger, provider: createExtractionProvider(readProviderConfiguration({
          LLM_PROVIDER: 'anthropic', LLM_MODEL: 'test-model', LLM_TEMPERATURE: 'omit', ANTHROPIC_API_KEY: '',
        })),
      })
      try {
        await worker.ready
        await until(async () => (await readVersion(next.id)).status === 'failed', 'Failed version did not hand off')
        const [brokenVersion, nextVersion] = await Promise.all([readVersion(broken.id), readVersion(next.id)])
        assert.equal(brokenVersion.status, 'failed')
        assert.equal(brokenVersion.extractionRuns[0].prompt, null)
        assert.ok(brokenVersion.error)
        assert.equal(nextVersion.error, 'ANTHROPIC_API_KEY is required for extraction')
        assert.ok(nextVersion.extractionRuns[0].prompt)
        for (const version of [brokenVersion, nextVersion]) {
          assert.equal(version.extractionRuns.length, 1)
          assert.equal(version.extractionRuns[0].error, version.error)
          assert.equal(version.extractionRuns[0].provider, 'anthropic')
          assert.equal(version.extractionRuns[0].model, 'test-model')
          assert.equal(version.extractionRuns[0].temperature, null)
          assert.equal(version.extractionRuns[0].rawResponse, null)
          assert.deepEqual(version.values, [])
        }
      } finally {
        await worker.close()
      }
    })

    await t.test('stores a malformed model result with provider metadata and zero values', async () => {
      const { versions: [version] } = await makeDocument(invoice)
      const body = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"fields":[' } }] })
      const config = readProviderConfiguration({
        LLM_PROVIDER: 'openai', LLM_MODEL: 'test-model', LLM_TEMPERATURE: '0.25', OPENAI_API_KEY: 'fake-secret',
      })
      const provider = createExtractionProvider(config, async () => new Response(body, {
        headers: { 'content-type': 'application/json', 'x-private-header': 'not part of the body' },
      }))
      const worker = startExtractionWorker({ db, redisUrl, expectedFields, logger, provider })
      try {
        await worker.ready
        await until(async () => (await readVersion(version.id)).status === 'failed', 'Malformed output did not fail')
        const failed = await readVersion(version.id)
        assert.equal(failed.error, 'LLM returned malformed extraction JSON')
        assert.deepEqual(failed.values, [])
        assert.equal(failed.extractionRuns.length, 1)
        const [run] = failed.extractionRuns
        assert.equal(run.provider, 'openai')
        assert.equal(run.model, 'test-model')
        assert.equal(run.temperature, 0.25)
        assert.equal(run.rawResponse, body)
      } finally {
        await worker.close()
      }
    })

    await t.test('upload, retry and boot reconciliation enqueue the same ID from the same stored attempt after Redis loss', async () => {
      const queued = await uploadInvoice()
      const queuedJobId = `extract:${queued.id}:1`
      const uploadedJob = await queue.getJob(queuedJobId)
      assert.ok(uploadedJob)
      assert.equal((await readVersion(queued.id)).attempt, 0)
      await uploadedJob.remove()

      // Set up the same version ID and stored attempt to compare the three producers.
      await db.documentVersion.update({ where: { id: queued.id }, data: { status: 'failed', error: 'test failure' } })
      await retry(queued.id)
      assert.equal((await readVersion(queued.id)).attempt, 0)
      assert.ok(await queue.getJob(queuedJobId))
      const interrupted = await uploadInvoice()
      const interruptedJobId = `extract:${interrupted.id}:1`
      assert.ok(await queue.getJob(interruptedJobId))
      assert.ok(await claimVersion(db, interrupted.id, 1))
      await db.$executeRaw`UPDATE document_versions SET enqueued_at = now() - interval '6 seconds' WHERE id = ${queued.id}::uuid`

      // This suite requires a disposable Redis instance. Simulate FLUSHALL on its queue database.
      await connection.flushdb()
      assert.equal(await queue.getJob(queuedJobId), undefined)
      assert.equal(await queue.getJob(interruptedJobId), undefined)
      assert.equal((await readVersion(queued.id)).status, 'queued')
      assert.equal((await readVersion(interrupted.id)).status, 'extracting')

      await queue.pause()
      const worker = startExtractionWorker({ db, redisUrl, expectedFields, logger, provider: fakeProvider(invoiceFields) })
      try {
        await worker.ready
        await until(async () => Boolean(await queue.getJob(queuedJobId))
          && Boolean(await queue.getJob(`extract:${interrupted.id}:2`)), 'Boot did not rebuild the flushed jobs')
        assert.equal((await readVersion(queued.id)).attempt, 0)
        assert.equal((await readVersion(interrupted.id)).status, 'queued')
        assert.equal((await readVersion(interrupted.id)).attempt, 1)
        await queue.resume()
        for (const [id, expectedAttempt] of [[queued.id, 1], [interrupted.id, 2]] as const) {
          await until(async () => (await readVersion(id)).status === 'extracted', `Version ${id} did not recover`)
          const recovered = await readVersion(id)
          assert.deepEqual(recovered.extractionRuns.map(({ attempt }) => attempt), [expectedAttempt])
          assert.equal(recovered.values.length, expectedFields.invoice.length)
        }
      } finally {
        await worker.close()
        await queue.resume()
      }
    })

    await t.test('retry records attempts 1 and 2 and uses a fresh ID even when BullMQ retains the first job', async () => {
      const version = await uploadInvoice()
      const firstJob = await queue.getJob(`extract:${version.id}:1`)
      assert.ok(firstJob)
      await firstJob.remove()
      // Keep the completed job to verify that it cannot block attempt 2.
      const retained = await queue.add('extract', firstJob.data, { ...firstJob.opts, removeOnComplete: false })
      const provider = fakeProvider(invoiceFields)
      let fail = true
      const worker = startExtractionWorker({
        db, redisUrl, expectedFields, logger,
        provider: {
          ...provider,
          async extract(prompt) {
            if (fail) {
              fail = false
              throw new Error('Forced failure')
            }
            return provider.extract(prompt)
          },
        },
      })
      try {
        await worker.ready
        await until(async () => await retained.getState() === 'completed', 'The failed attempt did not finish')
        const failed = await readVersion(version.id)
        assert.equal(failed.status, 'failed')
        assert.equal(failed.attempt, 1)
        assert.equal(failed.error, 'Forced failure')

        await queue.pause()
        await Promise.all([retry(version.id), retry(version.id)])
        assert.equal((await readVersion(version.id)).attempt, 1)
        assert.ok(await queue.getJob(`extract:${version.id}:2`))
        assert.equal(await retained.getState(), 'completed')
        await queue.resume()

        await until(async () => (await readVersion(version.id)).status === 'extracted', 'Retry did not extract')
        const extracted = await readVersion(version.id)
        assert.equal(extracted.attempt, 2)
        const attempts = extracted.extractionRuns.sort((left, right) => left.attempt - right.attempt)
          .map(({ attempt, error }) => [attempt, error])
        assert.deepEqual(attempts, [[1, 'Forced failure'], [2, null]])
      } finally {
        await worker.close()
        await queue.resume()
      }
    })

    await t.test('periodically recovers missing jobs and expired leases while respecting live leases', async () => {
      const worker = startExtractionWorker({ db, redisUrl, expectedFields, logger, provider: fakeProvider(invoiceFields) })
      try {
        await worker.ready
        const { versions: [missingJob] } = await makeDocument(invoice)
        const { versions: [expired] } = await makeDocument(invoice)
        const { versions: [live] } = await makeDocument(invoice)
        assert.ok(await claimVersion(db, expired.id, 1))
        assert.ok(await claimVersion(db, live.id, 1))
        await db.$executeRaw`UPDATE document_versions SET lease_expires_at = now() - interval '1 second' WHERE id = ${expired.id}::uuid`

        await until(async () => (await readVersion(expired.id)).status === 'extracted'
          && (await readVersion(missingJob.id)).status === 'extracted', 'Periodic reconciliation did not recover both versions')
        assert.equal((await readVersion(expired.id)).attempt, 2)
        assert.equal((await readVersion(missingJob.id)).attempt, 1)
        assert.equal((await readVersion(live.id)).status, 'extracting')
        assert.equal((await readVersion(live.id)).attempt, 1)
      } finally {
        await worker.close()
      }
    })
  } finally {
    await Promise.all([queue.close(), db.$disconnect()])
    connection.disconnect()
  }
})

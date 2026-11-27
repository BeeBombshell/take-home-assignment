import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { documentDetailSchema, documentUploadResponseSchema, progressSchema, reviewSchema } from '@lomi/contracts'
import type { ReviewRequest } from '@lomi/contracts'
import { countProgress, extractionJobOptions } from '@lomi/core'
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

  async function uploadRevision(documentId: string) {
    const form = new FormData()
    form.set('file', new Blob([revised], { type: 'application/pdf' }), 'invoice-001.v2.pdf')
    const response = await fetch(`${apiUrl}/documents/${documentId}/versions`, { method: 'POST', body: form })
    assert.equal(response.status, 201)
    return documentUploadResponseSchema.parse(await response.json()).version
  }

  async function detail(documentId: string, versionId?: string) {
    const url = new URL(`/documents/${documentId}`, apiUrl)
    if (versionId) url.searchParams.set('versionId', versionId)
    const response = await fetch(url)
    assert.equal(response.status, 200)
    return documentDetailSchema.parse(await response.json())
  }

  async function checkProgress(documentId: string, ...counts: [number, number, number, number]) {
    const [pending, approved, corrected, carriedOver] = counts
    const current = await detail(documentId)
    const response = await fetch(`${apiUrl}/documents/${documentId}/progress`)
    assert.equal(response.status, 200)
    const expected = { pending, approved, corrected, carriedOver }
    assert.deepEqual(progressSchema.parse(await response.json()), expected)
    assert.deepEqual(current.progress, expected)
    assert.equal(Object.values(current.progress).reduce((sum, count) => sum + count, 0), current.values.length)
    return current
  }

  function postReview(valueId: string, body: ReviewRequest) {
    return fetch(`${apiUrl}/values/${valueId}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  async function review(valueId: string, body: ReviewRequest) {
    const response = await postReview(valueId, body)
    assert.equal(response.status, 201)
    return reviewSchema.parse(await response.json())
  }

  function extractInvoice(prompt: string) {
    const fields = prompt.includes('2025-11-13') ? fixtureCases[1].fields : invoiceFields
    return fakeProvider(fields).extract(prompt)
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
          select: { id: true, documentId: true },
        })
        await until(async () => (await Promise.all(seeds.map(({ id }) => readVersion(id))))
          .every(({ status, extractionRuns }) => status === 'extracted' && extractionRuns.length === 1),
        'Seeded versions did not extract')

        for (const { documentId, id } of seeds) {
          const seeded = await detail(documentId)
          assert.equal(seeded.selectedVersionId, id)
          assert.equal(seeded.reviewableVersionId, id)
          assert.equal(seeded.values.length, expectedFields[seeded.type].length)
          assert.deepEqual(seeded.values.filter(({ gapReason }) => gapReason !== null).map(({ fieldKey }) => fieldKey),
            seeded.type === 'market_report' ? ['median_household_income'] : [])
        }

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
          assert.ok(version.values.every(({ reviewState, carriedOver }) => reviewState === 'pending' && !carriedOver))
        }
        assert.ok(original.values.every(({ previousValueId }) => previousValueId === null))
        const previousIds = new Map(original.values.map(({ fieldKey, id }) => [fieldKey, id]))
        assert.ok(current.values.every(({ fieldKey, previousValueId }) => previousValueId === previousIds.get(fieldKey)))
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

    await t.test('carries seeded invoice reviews through revisions and repeated persistence', async () => {
      const documentId = 'doc-invoice-001'
      const worker = startExtractionWorker({
        db, redisUrl, expectedFields, logger,
        provider: { ...fakeProvider(invoiceFields), extract: extractInvoice },
      })
      try {
        await worker.ready
        const original = await checkProgress(documentId, 5, 0, 0, 0)
        const first = original.currentVersion
        assert.ok(first)
        assert.equal(first.versionNo, 1)
        assert.equal(original.reviewableVersionId, first.id)
        const vendor = original.values.find(({ fieldKey }) => fieldKey === 'vendor_name')
        assert.ok(vendor?.value)
        assert.equal((await postReview(randomUUID(), { action: 'approve' })).status, 404)
        assert.equal((await postReview(vendor.id, { action: 'correct', correctedValue: ' \t ' })).status, 400)
        await checkProgress(documentId, 5, 0, 0, 0)

        const correction = { action: 'correct', correctedValue: 'Meridian Office Supplies', note: 'Reviewed spelling' } as const
        const approve = await review(vendor.id, { action: 'approve' })
        await checkProgress(documentId, 4, 1, 0, 0)
        const superseded = await review(vendor.id, correction)
        let state = await checkProgress(documentId, 4, 0, 1, 0)
        assert.equal(state.values.find(({ id }) => id === vendor.id)?.effectiveValue, correction.correctedValue)
        const approveAgain = await review(vendor.id, { action: 'approve' })
        state = await checkProgress(documentId, 4, 1, 0, 0)
        const approved = state.values.find(({ id }) => id === vendor.id)
        assert.equal(approved?.effectiveValue, vendor.value)
        assert.deepEqual(approved?.reviews, [approveAgain, superseded, approve])
        const originalCorrection = await review(vendor.id, correction)
        await checkProgress(documentId, 4, 0, 1, 0)

        let approvedCount = 0
        for (const { id } of original.values.filter(({ id }) => id !== vendor.id)) {
          await review(id, { action: 'approve' })
          approvedCount++
          await checkProgress(documentId, 4 - approvedCount, approvedCount, 1, 0)
        }
        const reviewedV1 = await detail(documentId)

        const second = await uploadRevision(documentId)
        await until(async () => (await readVersion(second.id)).status === 'extracted', 'Invoice v2 did not extract')
        const v2 = await checkProgress(documentId, 2, 0, 0, 3)
        assert.equal(v2.reviewableVersionId, second.id)
        const pending = v2.values.filter(({ reviewState }) => reviewState === 'pending')
        assert.deepEqual(pending.map(({ fieldKey }) => fieldKey), ['due_date', 'total_amount'])
        for (const value of v2.values) {
          const previous = reviewedV1.values.find(({ fieldKey }) => fieldKey === value.fieldKey)
          assert.ok(previous)
          assert.equal(value.previousValueId, previous.id)
          assert.equal(value.previousValue?.value, previous.value)
          assert.deepEqual(value.previousValue?.review, previous.review)
          if (value.reviewState === 'pending') {
            assert.notEqual(value.value, previous.value)
            assert.equal(value.carriedOver, false)
            assert.deepEqual(value.reviews, [])
          } else {
            assert.equal(value.carriedOver, true)
            assert.equal(value.effectiveValue, previous.effectiveValue)
            assert.equal(value.reviews.length, 1)
            assert.equal(value.review?.carriedFromReviewId, previous.review?.id)
          }
        }
        const historic = await detail(documentId, first.id)
        assert.equal(historic.currentVersion?.id, second.id)
        assert.equal(historic.selectedVersionId, first.id)
        assert.deepEqual(historic.values, reviewedV1.values)
        assert.equal((await postReview(vendor.id, { action: 'approve' })).status, 409)
        for (const [index, { id }] of pending.entries()) {
          await review(id, { action: 'approve' })
          await checkProgress(documentId, 1 - index, index + 1, 0, 3)
        }
        const reviewedV2 = await detail(documentId)

        const third = await uploadRevision(documentId)
        await until(async () => (await readVersion(third.id)).status === 'extracted', 'Invoice v3 did not extract')
        const v3 = await checkProgress(documentId, 0, 0, 0, 5)
        for (const value of v3.values) {
          const previous = reviewedV2.values.find(({ fieldKey }) => fieldKey === value.fieldKey)
          assert.ok(previous?.review)
          assert.equal(value.previousValueId, previous.id)
          assert.equal(value.carriedOver, true)
          assert.equal(value.reviews.length, 1)
          assert.equal(value.review?.carriedFromReviewId, previous.review.id)
        }
        const v3Vendor = v3.values.find(({ fieldKey }) => fieldKey === 'vendor_name')
        assert.ok(v3Vendor)
        assert.equal(v3Vendor.effectiveValue, correction.correctedValue)
        assert.equal(v3Vendor.review?.note, correction.note)
        assert.equal(v3Vendor.previousValue?.review?.carriedFromReviewId, originalCorrection.id)

        const { parsedText } = await readVersion(third.id)
        assert.ok(parsedText)
        const result = {
          status: 'extracted' as const,
          parsedText,
          values: v3.values.map(({ fieldKey, value, evidenceQuote, gapReason }) => ({ fieldKey, value, evidenceQuote, gapReason })),
        }
        // Force a second valid claim to exercise insertion conflicts in addition to claim fencing.
        await db.documentVersion.update({ where: { id: third.id }, data: { status: 'queued', enqueuedAt: new Date() } })
        const replay = await claimVersion(db, third.id, 2)
        assert.ok(replay)
        assert.equal(await persistExtraction(db, replay, run, result), true)
        assert.equal(await persistExtraction(db, replay, run, result), false)
        assert.deepEqual((await checkProgress(documentId, 0, 0, 0, 5)).values, v3.values)

        const fresh = await review(v3Vendor.id, { action: 'approve' })
        const updated = (await checkProgress(documentId, 0, 1, 0, 4)).values.find(({ id }) => id === v3Vendor.id)
        assert.equal(updated?.previousValueId, v3Vendor.previousValueId)
        assert.equal(updated?.carriedOver, false)
        assert.equal(updated?.effectiveValue, vendor.value)
        assert.deepEqual(updated?.reviews, [fresh, ...v3Vendor.reviews])
        assert.deepEqual((await detail(documentId, first.id)).values, reviewedV1.values)
        assert.deepEqual((await detail(documentId, second.id)).values, reviewedV2.values)
      } finally {
        await worker.close()
      }
    })

    await t.test('leaves an uploaded revision queued while v1 is extracting', async () => {
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const worker = startExtractionWorker({
        db, redisUrl, expectedFields, logger,
        provider: {
          ...fakeProvider(invoiceFields),
          async extract(prompt) {
            if (!prompt.includes('2025-11-13')) {
              entered.resolve()
              await release.promise
            }
            return extractInvoice(prompt)
          },
        },
      })
      try {
        await worker.ready
        const first = await uploadInvoice()
        await until(async () => (await readVersion(first.id)).status === 'extracting', 'Invoice v1 did not start')
        const { documentId } = await readVersion(first.id)
        const second = await uploadRevision(documentId)
        const jobId = extractionJobOptions(second.id, 0).jobId
        await until(async () => !(await queue.getJob(jobId)), 'The early v2 job did not finish')
        const both = await checkProgress(documentId, 0, 0, 0, 0)
        assert.equal(both.reviewableVersionId, null)
        assert.deepEqual(both.versions.map(({ id, status }) => [id, status]), [[second.id, 'queued'], [first.id, 'extracting']])
        assert.equal((await readVersion(second.id)).attempt, 0)
        await entered.promise

        release.resolve()
        await until(async () => (await readVersion(second.id)).status === 'extracted', 'v2 did not extract after v1')
        assert.equal((await readVersion(first.id)).status, 'extracted')
        assert.equal((await readVersion(second.id)).attempt, 1)
        const completed = await checkProgress(documentId, 5, 0, 0, 0)
        assert.equal(completed.reviewableVersionId, second.id)
        assert.ok(completed.values.every(({ previousValueId }) => previousValueId))
      } finally {
        release.resolve()
        await worker.close()
      }
    })

    await t.test('serializes an upload against a stale review and reopens v1 after v2 fails', async () => {
      const failRevision = Promise.withResolvers<void>()
      const allowRetry = Promise.withResolvers<void>()
      let revisionCalls = 0
      const worker = startExtractionWorker({
        db, redisUrl, expectedFields, logger,
        provider: {
          ...fakeProvider(invoiceFields),
          async extract(prompt) {
            if (prompt.includes('2025-11-13')) {
              revisionCalls++
              if (revisionCalls === 1) {
                await failRevision.promise
                throw new Error('Fail first revision attempt')
              }
              await allowRetry.promise
            }
            return extractInvoice(prompt)
          },
        },
      })
      try {
        await worker.ready
        const first = await uploadInvoice()
        await until(async () => (await readVersion(first.id)).status === 'extracted', 'Invoice v1 did not extract')
        const { documentId } = await readVersion(first.id)
        const initial = await checkProgress(documentId, 5, 0, 0, 0)
        const dueDate = initial.values.find(({ fieldKey }) => fieldKey === 'due_date')
        assert.ok(dueDate)
        await review(dueDate.id, { action: 'approve' })
        const v1 = await checkProgress(documentId, 4, 1, 0, 0)
        const vendor = v1.values.find(({ fieldKey }) => fieldKey === 'vendor_name')
        assert.ok(vendor)

        const readV1ReviewState = () => db.extractedValue.findMany({
          where: { versionId: first.id },
          orderBy: { fieldKey: 'asc' },
          select: { id: true, reviewState: true, carriedOver: true, reviews: { orderBy: { id: 'asc' } } },
        })
        const before = await readV1ReviewState()
        async function assertReadOnly(status: 'queued' | 'extracting', rejection: Response) {
          assert.equal(rejection.status, 409)
          assert.deepEqual(await rejection.json(), { error: 'This version is currently read-only' })
          const current = await checkProgress(documentId, 0, 0, 0, 0)
          assert.equal(current.currentVersion?.versionNo, 2)
          assert.equal(current.currentVersion.status, status)
          assert.equal(current.reviewableVersionId, null)
          const after = await readV1ReviewState()
          assert.deepEqual(after, before, 'Rejected review changed v1 review rows or review state')
          assert.deepEqual(countProgress(after), v1.progress)
          assert.deepEqual((await detail(documentId, first.id)).values, v1.values)
        }

        await queue.pause()
        // Queue the upload on a held document lock, then queue the review behind it.
        const locked = Promise.withResolvers<void>()
        const unlock = Promise.withResolvers<void>()
        const hold = db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM documents WHERE id = ${documentId} FOR UPDATE`
          locked.resolve()
          await unlock.promise
        })
        function waitForApiLocks(count: number) {
          return until(async () => {
            const [row] = await db.$queryRaw<{ waiting: number }[]>`
              SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND query LIKE '%SELECT id FROM documents WHERE id = % FOR UPDATE%'
            `
            return row.waiting === count
          }, 'Requests did not contend for the same document lock')
        }
        let upload: ReturnType<typeof uploadRevision> | undefined
        let staleReview: ReturnType<typeof postReview> | undefined
        try {
          await locked.promise
          upload = uploadRevision(documentId)
          await waitForApiLocks(1)
          staleReview = postReview(vendor.id, { action: 'approve' })
          await waitForApiLocks(2)
        } finally {
          unlock.resolve()
          await hold
          await Promise.allSettled([upload, staleReview])
        }
        assert.ok(upload && staleReview)
        const second = await upload
        assert.equal((await readVersion(second.id)).status, 'queued')
        await assertReadOnly('queued', await staleReview)

        await queue.resume()
        await until(async () => (await readVersion(second.id)).status === 'extracting', 'Invoice v2 did not start')
        await assertReadOnly('extracting', await postReview(vendor.id, { action: 'approve' }))

        failRevision.resolve()
        await until(async () => (await readVersion(second.id)).status === 'failed', 'Invoice v2 did not fail')
        const failed = await checkProgress(documentId, 0, 0, 0, 0)
        assert.equal(failed.currentVersion?.status, 'failed')
        assert.equal(failed.reviewableVersionId, first.id)
        const reopened = await review(vendor.id, { action: 'correct', correctedValue: 'Updated Vendor' })
        const historical = await detail(documentId, first.id)
        assert.deepEqual(historical.values.find(({ id }) => id === vendor.id)?.reviews, [reopened])
        assert.deepEqual(countProgress(historical.values), { pending: 3, approved: 1, corrected: 1, carriedOver: 0 })
        assert.equal((await checkProgress(documentId, 0, 0, 0, 0)).reviewableVersionId, first.id)

        await retry(second.id)
        assert.equal((await checkProgress(documentId, 0, 0, 0, 0)).reviewableVersionId, null)
        assert.equal((await postReview(vendor.id, { action: 'approve' })).status, 409)
        allowRetry.resolve()
        await until(async () => (await readVersion(second.id)).status === 'extracted', 'Invoice v2 retry did not extract')
        const completed = await checkProgress(documentId, 4, 0, 0, 1)
        assert.equal(completed.reviewableVersionId, second.id)
        const carried = completed.values.find(({ fieldKey }) => fieldKey === 'vendor_name')
        assert.equal(carried?.effectiveValue, 'Updated Vendor')
        assert.equal(carried.review?.carriedFromReviewId, reopened.id)
        assert.deepEqual((await detail(documentId, first.id)).values, historical.values)
      } finally {
        failRevision.resolve()
        allowRetry.resolve()
        try {
          await worker.close()
        } finally {
          await queue.resume()
        }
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

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  documentDetailSchema,
  documentListSchema,
  documentTypesResponseSchema,
  documentUploadResponseSchema,
  expectedFieldsSchema,
  versionIdSchema,
} from '@lomi/contracts'

const root = new URL('../../../', import.meta.url)
const baseUrl = `http://127.0.0.1:${process.env.API_PORT ?? '3000'}`
const proxyUrl = `http://127.0.0.1:${process.env.WEB_PORT ?? '5173'}/api`
const invoiceId = 'doc-invoice-001'

function compose(...args: string[]) {
  return execFileSync('docker', ['compose', ...args], { cwd: fileURLToPath(root), encoding: 'utf8' }).trim()
}

function sql(query: string) {
  return compose('exec', '-T', 'postgres', 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'lomi', '-d', 'lomi', '-c', query)
}

async function upload(path: string, bytes: Uint8Array<ArrayBuffer>, type?: string, origin = baseUrl) {
  const form = new FormData()
  if (type !== undefined) form.set('type', type)
  form.set('file', new Blob([bytes], { type: 'application/pdf' }), 'test.pdf')
  return fetch(`${origin}${path}`, { method: 'POST', body: form })
}

async function detail(id: string) {
  const response = await fetch(`${baseUrl}/documents/${id}`)
  assert.equal(response.status, 200)
  const body = await response.json()
  for (const version of [body.currentVersion, ...body.versions]) {
    assert.deepEqual(Object.keys(version).sort(), ['createdAt', 'error', 'id', 'status', 'versionNo'])
  }
  return documentDetailSchema.parse(body)
}

test('Document API and web proxy on a fresh Compose project', async (t) => {
  const firstPdf = await readFile(new URL('fixtures/documents/invoice-001.pdf', root))
  const secondPdf = await readFile(new URL('fixtures/documents/invoice-001.v2.pdf', root))
  const isFresh = sql('SELECT count(*) FROM documents') === '3' && sql('SELECT count(*) FROM document_versions') === '3'
  assert.ok(isFresh, 'Run against a fresh Compose project with the worker stopped')

  await t.test('seeds version 1 without creating Redis jobs', async () => {
    const response = await fetch(`${baseUrl}/documents`)
    assert.equal(response.status, 200)
    const documents = documentListSchema.parse(await response.json())
    assert.deepEqual(documents.map(({ id }) => id).sort(), [invoiceId, 'doc-lease-001', 'doc-report-001'])
    assert.equal(sql('SELECT count(*) FROM documents WHERE manifest_id = id'), '3')
    assert.equal(sql('SELECT count(*) FROM document_versions WHERE version_no = 1'), '3')
    for (const { status, currentVersion, progress } of documents) {
      assert.equal(status, 'queued')
      assert.equal(currentVersion?.versionNo, 1)
      assert.deepEqual(progress, { pending: 0, approved: 0, corrected: 0, carriedOver: 0 })
    }
    assert.equal(compose('exec', '-T', 'redis', 'redis-cli', 'LLEN', 'bull:extraction:wait'), '0')
    assert.equal(sql('SELECT count(*) FROM document_versions WHERE enqueued_at IS NOT NULL'), '0')
  })

  await t.test('parses the real seeded list and every seeded detail through the web proxy', async () => {
    const response = await fetch(`${proxyUrl}/documents`)
    assert.equal(response.status, 200)
    const documents = documentListSchema.parse(await response.json())
    assert.equal(documents.length, 3)
    for (const document of documents) {
      const response = await fetch(`${proxyUrl}/documents/${encodeURIComponent(document.id)}`)
      assert.equal(response.status, 200)
      const detail = documentDetailSchema.parse(await response.json())
      assert.equal(detail.id, document.id)
      assert.deepEqual(detail.currentVersion, document.currentVersion)
      assert.equal(detail.selectedVersionId, document.currentVersion?.id)
      assert.deepEqual(detail.versions, [document.currentVersion])
    }
  })
  const { currentVersion: seededInvoiceVersion } = await detail(invoiceId)
  assert.ok(seededInvoiceVersion)

  await t.test('lists all configured document types and their expected field keys through the proxy', async () => {
    const manifest = expectedFieldsSchema.parse(JSON.parse(await readFile(new URL('fixtures/expected-fields.json', root), 'utf8')))
    const response = await fetch(`${proxyUrl}/document-types`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/)
    assert.deepEqual(documentTypesResponseSchema.parse(await response.json()),
      Object.entries(manifest).map(([key, fields]) => ({ key, fieldKeys: fields.map(({ field }) => field) })))
  })

  await t.test('validates document type, file contents, size and IDs', async () => {
    assert.equal((await upload('/documents', firstPdf, 'toString')).status, 400)
    assert.equal((await upload('/documents', new Uint8Array(), 'invoice')).status, 400)
    assert.equal((await upload('/documents', Buffer.from('not a PDF'), 'invoice')).status, 400)
    const oversized = new Uint8Array(10 * 1024 * 1024 + 1)
    oversized.set(firstPdf)
    assert.equal((await upload('/documents', oversized, 'invoice')).status, 413)
    assert.equal((await fetch(`${baseUrl}/documents/bad.id`)).status, 404)
    assert.equal((await fetch(`${baseUrl}/documents/%ZZ`)).status, 404)
    assert.equal((await upload('/documents/bad.id/versions', firstPdf)).status, 404)
    assert.equal((await upload('/documents/missing-document/versions', firstPdf)).status, 404)
    assert.equal((await upload(`/documents/${invoiceId}/versions`, new Uint8Array())).status, 400)
    assert.equal(sql('SELECT count(*) FROM document_versions'), '3')
  })

  await t.test('uploads invoice version 2 while version 1 is queued', async () => {
    const response = await upload(`/documents/${invoiceId}/versions`, secondPdf)
    assert.equal(response.status, 201)
    const { documentId, version } = documentUploadResponseSchema.parse(await response.json())
    assert.equal(documentId, invoiceId)
    assert.equal(version.versionNo, 2)
    assert.equal(version.status, 'queued')

    const jobKey = `bull:extraction:extract:${version.id}:1`
    const [payload, options] = compose('exec', '-T', 'redis', 'redis-cli', 'HMGET', jobKey, 'data', 'opts').split('\n')
    assert.deepEqual(JSON.parse(payload), { versionId: version.id })
    assert.equal(JSON.parse(options).attempts, 1)
    assert.equal(sql(`SELECT enqueued_at IS NOT NULL FROM document_versions WHERE id = '${version.id}'`), 't')

    const body = await detail(invoiceId)
    assert.deepEqual(body.versions.map(({ versionNo, status }) => [versionNo, status]), [[2, 'queued'], [1, 'queued']])
    assert.equal(body.currentVersion?.id, version.id)
    assert.deepEqual(body.values, [])
  })

  await t.test('accepts a small PDF and preserves readable 413 errors through the proxy', async () => {
    const response = await upload('/documents', firstPdf, 'invoice', proxyUrl)
    assert.equal(response.status, 201)
    const { documentId, version } = documentUploadResponseSchema.parse(await response.json())
    assert.ok(versionIdSchema.safeParse(documentId).success)
    assert.equal(version.versionNo, 1)
    assert.equal(version.status, 'queued')
    const detailResponse = await fetch(`${proxyUrl}/documents/${documentId}`)
    assert.equal(detailResponse.status, 200)
    const uploaded = documentDetailSchema.parse(await detailResponse.json())
    assert.deepEqual(uploaded.currentVersion, version)

    const oversized = new Uint8Array(10 * 1024 * 1024 + 1)
    oversized.set(firstPdf)
    const rejected = await Promise.all([
      upload('/documents', oversized, 'invoice', proxyUrl),
      upload(`/documents/${documentId}/versions`, oversized, undefined, proxyUrl),
    ])
    for (const rejection of rejected) {
      assert.equal(rejection.status, 413)
      assert.deepEqual(await rejection.json(), { error: 'PDF exceeds the 10 MiB limit' })
    }
    assert.equal((await detail(documentId)).versions.length, 1)
  })

  await t.test('numbers concurrent uploads and reads progress from the latest version only', async () => {
    const response = await upload('/documents', firstPdf, 'invoice')
    assert.equal(response.status, 201)
    const { documentId, version: original } = documentUploadResponseSchema.parse(await response.json())
    const responses = await Promise.all([
      upload(`/documents/${documentId}/versions`, secondPdf),
      upload(`/documents/${documentId}/versions`, secondPdf),
    ])
    assert.deepEqual(responses.map(({ status }) => status), [201, 201])
    const versions = await Promise.all(responses.map(async (result) => documentUploadResponseSchema.parse(await result.json()).version))
    assert.deepEqual(versions.map(({ versionNo }) => versionNo).sort(), [2, 3])
    const latest = versions.find(({ versionNo }) => versionNo === 3)
    assert.ok(latest)

    sql(`
      UPDATE document_versions SET status = 'extracted' WHERE id = '${latest.id}';
      INSERT INTO extracted_values (version_id, field_key, value, gap_reason, review_state, carried_over) VALUES
        ('${original.id}', 'old', 'old value', NULL, 'pending', false),
        ('${latest.id}', 'gap', NULL, 'missing', 'pending', false),
        ('${latest.id}', 'approve', 'approved value', NULL, 'approved', false),
        ('${latest.id}', 'correct', 'corrected value', NULL, 'corrected', false),
        ('${latest.id}', 'carry_approved', 'carried approval', NULL, 'approved', true),
        ('${latest.id}', 'carry_corrected', 'carried correction', NULL, 'corrected', true);
    `)
    const expected = { pending: 1, approved: 1, corrected: 1, carriedOver: 2 }
    const body = await detail(documentId)
    assert.equal(body.title, 'test.pdf')
    assert.equal(body.status, 'extracted')
    assert.equal(body.currentVersion?.id, latest.id)
    assert.deepEqual(body.progress, expected)
    assert.equal(body.values.length, 5)
    assert.equal(body.values.find(({ fieldKey }) => fieldKey === 'gap')?.gapReason, 'missing')

    const list = documentListSchema.parse(await (await fetch(`${baseUrl}/documents`)).json())
    const entry = list.find(({ id }) => id === documentId)
    assert.equal(entry?.status, 'extracted')
    assert.equal(entry?.currentVersion?.id, latest.id)
    assert.deepEqual(entry?.progress, expected)
  })

  await t.test('reports active versions after retrying an older failed version', async () => {
    const original = documentUploadResponseSchema.parse(await (await upload('/documents', firstPdf, 'invoice')).json())
    const latest = documentUploadResponseSchema.parse(await (
      await upload(`/documents/${original.documentId}/versions`, secondPdf)
    ).json())
    sql(`
      UPDATE document_versions SET status = 'failed' WHERE id = '${original.version.id}';
      UPDATE document_versions SET status = 'extracted' WHERE id = '${latest.version.id}';
    `)
    async function assertActivity(active: boolean) {
      const list = documentListSchema.parse(await (await fetch(`${baseUrl}/documents`)).json())
      const summary = list.find(({ id }) => id === original.documentId)
      assert.equal(summary?.status, 'extracted')
      assert.equal(summary.hasActiveVersions, active)
      assert.equal((await detail(original.documentId)).hasActiveVersions, active)
    }
    await assertActivity(false)
    const response = await fetch(`${baseUrl}/versions/${original.version.id}/retry`, { method: 'POST' })
    assert.equal(response.status, 200)
    assert.equal(documentUploadResponseSchema.parse(await response.json()).version.status, 'queued')
    await assertActivity(true)
  })

  await t.test('preserves the upload and logs the failure while Redis is stopped', async (outage) => {
    compose('stop', 'redis')
    try {
      const started = performance.now()
      const response = await upload('/documents', firstPdf, 'invoice')
      const elapsedMs = performance.now() - started
      assert.equal(response.status, 201)
      assert.ok(elapsedMs < 3_000, `Upload took ${Math.round(elapsedMs)}ms with Redis stopped`)
      outage.diagnostic(`Upload returned 201 in ${Math.round(elapsedMs)}ms with Redis stopped`)
      const { documentId, version } = documentUploadResponseSchema.parse(await response.json())
      assert.equal((await detail(documentId)).status, 'queued')
      assert.equal(sql(`
        SELECT concat(status, ':', enqueued_at IS NULL)
        FROM document_versions WHERE id = '${version.id}'
      `), 'queued:t')
      const log = compose('logs', '--no-color', '--no-log-prefix', 'api').split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line))
        .find((entry) => entry.versionId === version.id && entry.msg === 'Failed to enqueue document version')
      assert.ok(log, `Missing enqueue failure log for ${version.id}`)

      compose('run', '--rm', '--no-deps', '-T', 'migrate')
      assert.equal(sql('SELECT count(*) FROM documents WHERE manifest_id IS NOT NULL'), '3')
      const seeded = await detail(invoiceId)
      assert.equal(seeded.versions.length, 2)
      assert.equal(seeded.versions.find(({ versionNo }) => versionNo === 1)?.id, seededInvoiceVersion.id)
    } finally {
      compose('start', 'redis')
    }
  })
})

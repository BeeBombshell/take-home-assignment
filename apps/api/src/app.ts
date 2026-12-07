import { documentIdSchema, documentUploadFieldsSchema, reviewRequestSchema, versionIdSchema } from '@lomi/contracts'
import type { DocumentTypesResponse, DocumentUploadResponse, ExpectedFields } from '@lomi/contracts'
import { hasPdfMagic, maxPdfBytes } from '@lomi/core'
import type { PrismaClient } from '@lomi/db'
import express from 'express'
import type { ErrorRequestHandler, Request, RequestHandler } from 'express'
import multer from 'multer'
import type { Logger } from 'pino'
import {
  createDocument, createVersion, getDocument, getDocumentProgress, listDocuments, retryVersion, reviewValue,
} from './documents.js'
import type { QueuedVersion } from './documents.js'

const parseUpload = multer({
  limits: { fileSize: maxPdfBytes + 1, files: 1, fields: 1 },
}).single('file')

/** Reject oversized files separately from malformed multipart requests. */
const upload: RequestHandler<{ id: string }> = (request, response, next) => {
  parseUpload(request, response, (err: unknown) => {
    const oversized = (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE')
      || (request.file?.size ?? 0) > maxPdfBytes
    if (oversized) {
      response.status(413).json({ error: 'PDF exceeds the 10 MiB limit' })
    } else if (err) {
      response.status(400).json({ error: 'Invalid upload' })
    } else {
      next()
    }
  })
}

/** Check the PDF signature at intake. The worker checks whether the file can be parsed. */
function uploadedPdf(request: Request) {
  if (!request.file || !hasPdfMagic(request.file.buffer)) return null
  return request.file
}

type AppDependencies = {
  db: PrismaClient
  expectedFields: ExpectedFields
  enqueue: (versionId: string, attempt: number) => Promise<void>
  logger: Logger
}

/** Register upload, status, retry, and review routes with injectable dependencies. */
export function createApp({ db, expectedFields, enqueue, logger }: AppDependencies) {
  const app = express()
  const documentTypes: DocumentTypesResponse = Object.entries(expectedFields).map(([key, fields]) => ({
    key,
    fieldKeys: fields.map(({ field }) => field),
  }))

  app.get('/health', (_request, response) => {
    response.json({ status: 'ok' })
  })

  app.param('id', (_request, response, next, id: string) => {
    if (!documentIdSchema.safeParse(id).success) {
      response.status(404).json({ error: 'Document not found' })
      return
    }
    next()
  })

  // Postgres already owns the queued version. The worker can recover it if either step here fails.
  async function enqueueVersion({ documentId, version, attempt }: QueuedVersion) {
    const log = logger.child({ versionId: version.id, documentId })
    log.info({ versionNo: version.versionNo }, 'Persisted queued document version')
    try {
      await enqueue(version.id, attempt)
    } catch (err) {
      log.warn({ err, attempt }, 'Failed to enqueue document version')
      return
    }

    try {
      await db.documentVersion.updateMany({
        where: { id: version.id, attempt, status: 'queued' },
        data: { enqueuedAt: new Date() },
      })
    } catch (err) {
      log.warn({ err, attempt }, 'Failed to record enqueue timestamp')
    }
  }

  app.post('/documents', upload, async (request, response) => {
    const fields = documentUploadFieldsSchema.safeParse(request.body)
    if (!fields.success || !Object.hasOwn(expectedFields, fields.data.type)) {
      response.status(400).json({ error: 'Unsupported document type' })
      return
    }

    const file = uploadedPdf(request)
    if (!file) {
      response.status(400).json({ error: 'A non-empty PDF file is required' })
      return
    }

    const created = await createDocument(db, fields.data.type, file.originalname, file.buffer)
    await enqueueVersion(created)
    const body: DocumentUploadResponse = { documentId: created.documentId, version: created.version }
    response.status(201).json(body)
  })

  app.post<{ id: string }>('/documents/:id/versions', upload, async (request, response) => {
    const file = uploadedPdf(request)
    if (!file) {
      response.status(400).json({ error: 'A non-empty PDF file is required' })
      return
    }

    const created = await createVersion(db, request.params.id, file.buffer)
    if (!created) {
      response.status(404).json({ error: 'Document not found' })
      return
    }

    await enqueueVersion(created)
    const body: DocumentUploadResponse = { documentId: created.documentId, version: created.version }
    response.status(201).json(body)
  })

  app.get('/documents', async (_request, response) => {
    response.json(await listDocuments(db))
  })

  app.get('/document-types', (_request, response) => {
    response.json(documentTypes)
  })

  app.post('/versions/:versionId/retry', async (request, response) => {
    const id = versionIdSchema.safeParse(request.params.versionId)
    const result = id.success ? await retryVersion(db, id.data) : null
    if (!result) {
      response.status(404).json({ error: 'Version not found' })
      return
    }

    const { documentId, version, attempt } = result
    if (attempt !== null) await enqueueVersion({ documentId, version, attempt })
    const body: DocumentUploadResponse = { documentId, version }
    response.json(body)
  })

  app.get('/documents/:id', async (request, response) => {
    const versionId = versionIdSchema.optional().safeParse(request.query.versionId)
    if (!versionId.success) {
      response.status(400).json({ error: 'Invalid version ID' })
      return
    }
    const document = await getDocument(db, request.params.id, versionId.data)
    if (!document) {
      response.status(404).json({ error: versionId.data ? 'Document or version not found' : 'Document not found' })
      return
    }
    response.json(document)
  })

  app.get('/documents/:id/progress', async (request, response) => {
    const progress = await getDocumentProgress(db, request.params.id)
    if (!progress) {
      response.status(404).json({ error: 'Document not found' })
      return
    }
    response.json(progress)
  })

  app.post('/values/:valueId/review', express.json(), async (request, response) => {
    const id = versionIdSchema.safeParse(request.params.valueId)
    if (!id.success) {
      response.status(404).json({ error: 'Value not found' })
      return
    }
    const body = reviewRequestSchema.safeParse(request.body)
    if (!body.success) {
      response.status(400).json({ error: 'Choose approve or supply a non-blank correction and optional note' })
      return
    }
    const result = await reviewValue(db, id.data, body.data)
    if (result.status === 'not_found') {
      response.status(404).json({ error: 'Value not found' })
    } else if (result.status === 'conflict') {
      response.status(409).json({ error: 'This version is currently read-only' })
    } else {
      response.status(201).json(result.review)
    }
  })

  // Return readable validation errors and log unexpected failures without exposing internal details.
  const handleError: ErrorRequestHandler = (err, _request, response, next) => {
    if (response.headersSent) {
      next(err)
    } else if (err instanceof URIError) {
      response.status(404).json({ error: 'Document not found' })
    } else if (err?.type === 'entity.parse.failed') {
      response.status(400).json({ error: 'Invalid JSON' })
    } else if (err?.type === 'entity.too.large') {
      response.status(413).json({ error: 'Review body is too large' })
    } else {
      logger.error({ err, versionId: null }, 'Request failed')
      response.status(500).json({ error: 'Internal server error' })
    }
  }
  app.use(handleError)

  return app
}

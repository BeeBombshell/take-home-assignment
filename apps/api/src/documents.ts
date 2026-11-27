import type { DocumentDetail, DocumentSummary, Version } from '@lomi/contracts'
import { countProgress } from '@lomi/core'
import { Prisma } from '@lomi/db'
import type { PrismaClient } from '@lomi/db'

const documentColumns = { id: true, type: true, title: true, createdAt: true } as const
const versionColumns = { id: true, versionNo: true, status: true, createdAt: true, error: true } as const
const progressColumns = { reviewState: true, carriedOver: true } as const
const valueColumns = {
  id: true,
  fieldKey: true,
  value: true,
  evidenceQuote: true,
  gapReason: true,
  previousValueId: true,
  ...progressColumns,
} as const

type DocumentRow = Prisma.DocumentGetPayload<{ select: typeof documentColumns }>
type VersionRow = Prisma.DocumentVersionGetPayload<{ select: typeof versionColumns }>
type ProgressRow = Prisma.ExtractedValueGetPayload<{ select: typeof progressColumns }>

function versionResponse(version: VersionRow): Version {
  return { ...version, createdAt: version.createdAt.toISOString() }
}

function summary(document: DocumentRow, version: VersionRow | undefined, values: ProgressRow[]): DocumentSummary {
  return {
    id: document.id,
    type: document.type,
    title: document.title,
    createdAt: document.createdAt.toISOString(),
    currentVersion: version ? versionResponse(version) : null,
    status: version?.status ?? null,
    progress: countProgress(values),
  }
}

async function insertVersion(transaction: Prisma.TransactionClient, documentId: string, versionNo: number, pdf: Buffer) {
  const { attempt, ...record } = await transaction.documentVersion.create({
    data: { documentId, versionNo, pdf: new Uint8Array(pdf), status: 'queued' },
    select: { ...versionColumns, attempt: true },
  })
  return { documentId, version: versionResponse(record), attempt }
}

export type QueuedVersion = Awaited<ReturnType<typeof insertVersion>>

export async function retryVersion(db: PrismaClient, id: string) {
  const record = await db.documentVersion.updateManyAndReturn({
    where: { id, status: 'failed' },
    data: {
      status: 'queued', attempt: { increment: 1 }, error: null, enqueuedAt: null, leaseExpiresAt: null,
    },
    select: { ...versionColumns, documentId: true, attempt: true },
  })
  const [retried] = record
  if (retried) {
    const { attempt, documentId, ...version } = retried
    return { documentId, version: versionResponse(version), attempt }
  }
  const current = await db.documentVersion.findUnique({
    where: { id }, select: { ...versionColumns, documentId: true },
  })
  if (!current) return null
  const { documentId, ...version } = current
  return { documentId, version: versionResponse(version), attempt: null }
}

export function createDocument(db: PrismaClient, type: string, title: string, pdf: Buffer) {
  return db.$transaction(async (transaction) => {
    const { id } = await transaction.document.create({ data: { type, title }, select: { id: true } })
    return insertVersion(transaction, id, 1, pdf)
  })
}

export function createVersion(db: PrismaClient, documentId: string, pdf: Buffer) {
  return db.$transaction(async (transaction) => {
    const [document] = await transaction.$queryRaw<{ id: string }[]>`
      SELECT id FROM documents WHERE id = ${documentId} FOR UPDATE
    `
    if (!document) return null
    const latest = await transaction.documentVersion.findFirst({
      where: { documentId },
      orderBy: { versionNo: 'desc' },
      select: { versionNo: true },
    })
    return insertVersion(transaction, document.id, (latest?.versionNo ?? 0) + 1, pdf)
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

export function listDocuments(db: PrismaClient): Promise<DocumentSummary[]> {
  return db.$transaction(async (transaction) => {
    const documents = await transaction.document.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: {
        ...documentColumns,
        versions: {
          orderBy: { versionNo: 'desc' },
          take: 1,
          select: { ...versionColumns, values: { select: progressColumns } },
        },
      },
    })
    return documents.map(({ versions: [current], ...document }) => {
      if (!current) return summary(document, undefined, [])
      const { values, ...version } = current
      return summary(document, version, values)
    })
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

export function getDocument(db: PrismaClient, id: string): Promise<DocumentDetail | null> {
  return db.$transaction(async (transaction) => {
    const row = await transaction.document.findUnique({
      where: { id },
      select: {
        ...documentColumns,
        versions: { orderBy: { versionNo: 'desc' }, select: versionColumns },
      },
    })
    if (!row) return null

    const { versions, ...document } = row
    const [current] = versions
    const values = current ? await transaction.extractedValue.findMany({
      where: { versionId: current.id },
      orderBy: { fieldKey: 'asc' },
      select: valueColumns,
    }) : []
    return {
      ...summary(document, current, values),
      versions: versions.map(versionResponse),
      values,
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

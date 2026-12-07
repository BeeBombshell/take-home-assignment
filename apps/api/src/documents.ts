import { activeVersionStatuses } from '@lomi/contracts'
import type { DocumentDetail, DocumentSummary, ExtractedValue, Review, ReviewRequest, Version } from '@lomi/contracts'
import { countProgress, effectiveValue, reviewableVersionId } from '@lomi/core'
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
const reviewColumns = {
  id: true, action: true, correctedValue: true, note: true, carriedFromReviewId: true, createdAt: true,
} as const
const orderedReviews = {
  orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
  select: reviewColumns,
}
const detailValueColumns = {
  ...valueColumns,
  reviews: orderedReviews,
  previousValue: { select: { ...valueColumns, reviews: { ...orderedReviews, take: 1 } } },
} as const

type DocumentRow = Prisma.DocumentGetPayload<{ select: typeof documentColumns }>
type VersionRow = Prisma.DocumentVersionGetPayload<{ select: typeof versionColumns }>
type ProgressRow = Prisma.ExtractedValueGetPayload<{ select: typeof progressColumns }>
type ReviewRow = Prisma.ReviewGetPayload<{ select: typeof reviewColumns }>
type DetailValueRow = Prisma.ExtractedValueGetPayload<{ select: typeof detailValueColumns }>

/** Serialize the review timestamp for both review writes and document history reads. */
function reviewResponse(review: ReviewRow): Review {
  return { ...review, createdAt: review.createdAt.toISOString() }
}

/** Use the first (newest) review to derive the effective value without changing the extraction. */
function valueWithReview({ reviews, ...value }: NonNullable<DetailValueRow['previousValue']>) {
  const [latest] = reviews
  return {
    ...value,
    effectiveValue: effectiveValue(value.value, latest),
    review: latest ? reviewResponse(latest) : null,
  }
}

/** Include this value's review history and the previous version's latest review for comparison. */
function valueResponse({ previousValue, ...value }: DetailValueRow): ExtractedValue {
  return {
    ...valueWithReview(value),
    reviews: value.reviews.map(reviewResponse),
    previousValue: previousValue ? valueWithReview(previousValue) : null,
  }
}

/** Serialize decisions about version numbering, extraction order, and review eligibility. */
async function lockDocument(transaction: Prisma.TransactionClient, documentId: string) {
  const [document] = await transaction.$queryRaw<{ id: string }[]>`
    SELECT id FROM documents WHERE id = ${documentId} FOR UPDATE
  `
  return document
}

/** Share one version format across upload, retry, and document reads. */
function versionResponse(version: VersionRow): Version {
  return { ...version, createdAt: version.createdAt.toISOString() }
}

/** Build the shared list and detail summary from the latest upload and its field states. */
function summary(
  document: DocumentRow, version: VersionRow | undefined, values: ProgressRow[], hasActiveVersions: boolean,
): DocumentSummary {
  return {
    id: document.id,
    type: document.type,
    title: document.title,
    createdAt: document.createdAt.toISOString(),
    currentVersion: version ? versionResponse(version) : null,
    status: version?.status ?? null,
    hasActiveVersions,
    progress: countProgress(values),
  }
}

/** Store the PDF and initial queue state together for both first and subsequent versions. */
async function insertVersion(transaction: Prisma.TransactionClient, documentId: string, versionNo: number, pdf: Buffer) {
  const { attempt, ...record } = await transaction.documentVersion.create({
    data: { documentId, versionNo, pdf: new Uint8Array(pdf), status: 'queued' },
    select: { ...versionColumns, attempt: true },
  })
  return { documentId, version: versionResponse(record), attempt }
}

export type QueuedVersion = Awaited<ReturnType<typeof insertVersion>>

/** Requeue a failed version and leave the attempt increment to the next worker claim. */
export async function retryVersion(db: PrismaClient, id: string) {
  return db.$transaction(async (transaction) => {
    const target = await transaction.documentVersion.findUnique({ where: { id }, select: { documentId: true } })
    if (!target) return null
    await lockDocument(transaction, target.documentId)
    const [retried] = await transaction.documentVersion.updateManyAndReturn({
      where: { id, status: 'failed' },
      data: { status: 'queued', error: null, enqueuedAt: null, leaseExpiresAt: null },
      select: { ...versionColumns, attempt: true },
    })
    if (retried) {
      const { attempt, ...version } = retried
      return { ...target, version: versionResponse(version), attempt }
    }
    const current = await transaction.documentVersion.findUniqueOrThrow({ where: { id }, select: versionColumns })
    return { ...target, version: versionResponse(current), attempt: null }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

/** Create the document and its first queued version in the same transaction. */
export function createDocument(db: PrismaClient, type: string, title: string, pdf: Buffer) {
  return db.$transaction(async (transaction) => {
    const { id } = await transaction.document.create({ data: { type, title }, select: { id: true } })
    return insertVersion(transaction, id, 1, pdf)
  })
}

/** Allocate the next version number and save the PDF while holding the document lock. */
export function createVersion(db: PrismaClient, documentId: string, pdf: Buffer) {
  return db.$transaction(async (transaction) => {
    const document = await lockDocument(transaction, documentId)
    if (!document) return null
    const latest = await transaction.documentVersion.findFirst({
      where: { documentId },
      orderBy: { versionNo: 'desc' },
      select: { versionNo: true },
    })
    return insertVersion(transaction, document.id, (latest?.versionNo ?? 0) + 1, pdf)
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

/** Summarize the latest upload and flag active work across all versions, including older retries. */
export function listDocuments(db: PrismaClient): Promise<DocumentSummary[]> {
  return db.$transaction(async (transaction) => {
    const documents = await transaction.document.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: {
        ...documentColumns,
        _count: { select: { versions: { where: { status: { in: [...activeVersionStatuses] } } } } },
        versions: {
          orderBy: { versionNo: 'desc' },
          take: 1,
          select: { ...versionColumns, values: { select: progressColumns } },
        },
      },
    })
    return documents.map(({ versions: [current], _count, ...document }) => {
      if (!current) return summary(document, undefined, [], false)
      const { values, ...version } = current
      return summary(document, version, values, _count.versions > 0)
    })
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

/** Read the current upload, selected version history, and progress from one database snapshot. */
export function getDocument(db: PrismaClient, id: string, versionId?: string): Promise<DocumentDetail | null> {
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
    const selected = versionId ? versions.find((version) => version.id === versionId) : current
    if (versionId && !selected) return null
    const values = selected ? await transaction.extractedValue.findMany({
      where: { versionId: selected.id },
      orderBy: { fieldKey: 'asc' },
      select: detailValueColumns,
    }) : []
    const currentValues = current && selected?.id !== current.id
      ? await transaction.extractedValue.findMany({ where: { versionId: current.id }, select: progressColumns })
      : values
    return {
      ...summary(document, current, currentValues, versions.some(({ status }) =>
        status === 'queued' || status === 'extracting')),
      reviewableVersionId: reviewableVersionId(versions),
      selectedVersionId: selected?.id ?? null,
      versions: versions.map(versionResponse),
      values: values.map(valueResponse),
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

/** Count fields on the latest upload, which has no saved values until extraction succeeds. */
export async function getDocumentProgress(db: PrismaClient, id: string) {
  const [document] = await db.$transaction([db.document.findUnique({
    where: { id },
    select: {
      versions: {
        orderBy: { versionNo: 'desc' },
        take: 1,
        select: { values: { select: progressColumns } },
      },
    },
  })], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
  return document ? countProgress(document.versions[0]?.values ?? []) : null
}

/** Check eligibility under the document lock, then append a review and update the field's progress state. */
export function reviewValue(db: PrismaClient, id: string, review: ReviewRequest) {
  return db.$transaction(async (transaction) => {
    const target = await transaction.extractedValue.findUnique({
      where: { id }, select: { versionId: true, version: { select: { documentId: true } } },
    })
    if (!target) return { status: 'not_found' } as const
    const { documentId } = target.version
    await lockDocument(transaction, documentId)
    const candidate = await transaction.documentVersion.findFirst({
      where: { documentId, status: { not: 'failed' } },
      orderBy: { versionNo: 'desc' },
      select: { id: true, status: true },
    })
    if (!candidate || reviewableVersionId([candidate]) !== target.versionId) return { status: 'conflict' } as const

    const latest = await transaction.review.findFirst({ where: { valueId: id }, ...orderedReviews })
    // The document lock serializes clicks. Advance the timestamp even if two reviews share a clock tick.
    const createdAt = new Date(Math.max(Date.now(), latest ? latest.createdAt.getTime() + 1 : 0))
    const corrected = review.action === 'correct'
    const created = await transaction.review.create({
      data: {
        valueId: id,
        action: review.action,
        correctedValue: corrected ? review.correctedValue : null,
        note: corrected ? review.note : null,
        createdAt,
      },
      select: reviewColumns,
    })
    await transaction.extractedValue.update({
      where: { id },
      data: { reviewState: corrected ? 'corrected' : 'approved', carriedOver: false },
    })
    return { status: 'created', review: reviewResponse(created) } as const
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

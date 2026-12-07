import { decideCarry } from '@lomi/core'
import type { ExtractedField } from '@lomi/core'
import { Prisma } from '@lomi/db'
import type { PrismaClient } from '@lomi/db'
import type { RunDiagnostics } from './extract.js'
import type { ProviderMetadata } from './provider.js'

type ClaimedVersion = {
  id: string
  documentId: string
  versionNo: number
  documentType: string
  pdf: Uint8Array
  attempt: number
}

const noBlockingVersion = Prisma.sql`
  NOT EXISTS (
    SELECT 1
    FROM document_versions AS other
    WHERE other.document_id = candidate.document_id
      AND other.id <> candidate.id
      AND (other.status = 'extracting'
        OR (other.version_no < candidate.version_no AND other.status = 'queued'))
  )
`

/** Claim the requested attempt only when this version is next in line for its document. */
export function claimVersion(db: PrismaClient, versionId: string, attempt: number) {
  return db.$transaction(async (tx) => {
    // A retry of an older version can arrive while a newer version is being claimed.
    await tx.$queryRaw`
      SELECT id FROM documents
      WHERE id = (SELECT document_id FROM document_versions WHERE id = ${versionId}::uuid)
      FOR UPDATE
    `
    const [version] = await tx.$queryRaw<ClaimedVersion[]>`
      UPDATE document_versions AS candidate
      SET status = 'extracting',
          attempt = ${attempt},
          error = NULL,
          lease_expires_at = clock_timestamp() + interval '30 seconds'
      WHERE candidate.id = ${versionId}::uuid
        AND candidate.status = 'queued'
        AND candidate.attempt = ${attempt - 1}
        AND ${noBlockingVersion}
      RETURNING candidate.id, candidate.document_id AS "documentId", candidate.version_no AS "versionNo",
        candidate.pdf, candidate.attempt,
        (SELECT type FROM documents WHERE id = candidate.document_id) AS "documentType"
    `
    return version
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

/** Apply the same ownership check to both heartbeats and final writes. */
function activeClaim({ id, attempt }: Pick<ClaimedVersion, 'id' | 'attempt'>) {
  return Prisma.sql`
    id = ${id}::uuid AND status = 'extracting' AND attempt = ${attempt}
    AND lease_expires_at > clock_timestamp()
  `
}

/** Extend the lease only if the same attempt still owns it and it has yet to expire. */
export function renewLease(db: PrismaClient, version: ClaimedVersion) {
  return db.$executeRaw`
    UPDATE document_versions
    SET lease_expires_at = clock_timestamp() + interval '30 seconds'
    WHERE ${activeClaim(version)}
  `
}

type ExtractionResult =
  | { status: 'extracted'; parsedText: string; values: ExtractedField[] }
  | { status: 'failed'; error: string }

class StaleClaim extends Error {}

/** Link fields to the latest earlier extraction and copy eligible reviews to newly inserted rows. */
async function persistValues(
  tx: Prisma.TransactionClient,
  version: ClaimedVersion,
  { parsedText, values }: Extract<ExtractionResult, { status: 'extracted' }>,
) {
  if (!values.length) return
  const base = await tx.documentVersion.findFirst({
    where: { documentId: version.documentId, versionNo: { lt: version.versionNo }, status: 'extracted' },
    orderBy: { versionNo: 'desc' },
    select: {
      values: { include: { reviews: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 } } },
    },
  })
  const previousByField = new Map(base?.values.map((value) => [value.fieldKey, value]))
  const data = values.map((value) => {
    const previous = previousByField.get(value.fieldKey) ?? null
    const review = previous?.reviews[0] ?? null
    const next = { ...value, gapReason: value.gapReason?.replaceAll('\0', '') ?? null }
    const { carry } = decideCarry(previous, review, next, parsedText)
    return {
      ...next,
      versionId: version.id,
      previousValueId: previous?.id ?? null,
      carriedOver: carry,
      reviewState: carry && previous ? previous.reviewState : 'pending' as const,
    }
  })
  const inserted = await tx.extractedValue.createManyAndReturn({
    data,
    skipDuplicates: true,
    select: { id: true, fieldKey: true, carriedOver: true },
  })
  const reviews = inserted.flatMap(({ id, fieldKey, carriedOver }) => {
    const review = carriedOver ? previousByField.get(fieldKey)?.reviews[0] : null
    return review ? [{
      valueId: id,
      action: review.action,
      correctedValue: review.correctedValue,
      note: review.note,
      carriedFromReviewId: review.id,
    }] : []
  })
  if (reviews.length) await tx.review.createMany({ data: reviews })
}

/** Commit the terminal outcome, diagnostics, and any new values together while the lease is valid. */
export async function persistExtraction(
  db: PrismaClient,
  version: ClaimedVersion,
  run: RunDiagnostics & ProviderMetadata,
  result: ExtractionResult,
) {
  try {
    await db.$transaction(async (tx) => {
      const error = result.status === 'failed' ? result.error : null
      const updated = await tx.$executeRaw`
        UPDATE document_versions
        SET status = ${result.status}::document_version_status, error = ${error}, lease_expires_at = NULL
        WHERE ${activeClaim(version)}
      `
      if (updated === 0) throw new StaleClaim()

      if (result.status === 'extracted') {
        await tx.documentVersion.update({ where: { id: version.id }, data: { parsedText: result.parsedText } })
        await persistValues(tx, version, result)
      }

      await tx.extractionRun.create({
        data: {
          prompt: run.prompt,
          rawResponse: run.rawResponse,
          provider: run.provider,
          model: run.model,
          temperature: run.temperature,
          error,
          versionId: version.id,
          attempt: version.attempt,
        },
      })
    })
    return true
  } catch (err) {
    if (err instanceof StaleClaim) return false
    throw err
  }
}

export type QueuedAttempt = { id: string; attempt: number }

/** Share the claim's version-order rule between targeted rechecks and periodic recovery. */
function eligibleQueuedVersions(db: PrismaClient, filter: Prisma.Sql) {
  return db.$queryRaw<QueuedAttempt[]>`
    SELECT id, attempt
    FROM document_versions AS candidate
    WHERE status = 'queued' AND ${noBlockingVersion} AND ${filter}
  `
}

/** Recheck whether a specific version can run after its earlier job was skipped. */
export function findEligibleQueuedVersions(db: PrismaClient, versionId: string) {
  return eligibleQueuedVersions(db, Prisma.sql`id = ${versionId}::uuid`)
}

/** Recover interrupted claims, then find eligible versions ready for another enqueue attempt. */
export async function findVersionsToReconcile(db: PrismaClient, boot: boolean) {
  // Clearing live leases on boot is safe only with the single worker process in Compose.
  const reset = await db.$queryRaw<{ id: string }[]>`
    UPDATE document_versions
    SET status = 'queued', enqueued_at = NULL, lease_expires_at = NULL
    WHERE status = 'extracting'
      AND (${boot} OR lease_expires_at <= clock_timestamp())
    RETURNING id
  `
  const resetIds = reset.length
    ? Prisma.sql`OR id IN (${Prisma.join(reset.map(({ id }) => Prisma.sql`${id}::uuid`))})`
    : Prisma.empty
  return eligibleQueuedVersions(db, Prisma.sql`(
    COALESCE(enqueued_at, created_at) <= clock_timestamp() - interval '5 seconds'
    ${resetIds}
  )`)
}

/** Pick the earliest queued revision for handoff. The claim rechecks eligibility when it runs. */
export function findNextQueuedVersion(db: PrismaClient, documentId: string) {
  return db.documentVersion.findFirst({
    where: { documentId, status: 'queued' },
    orderBy: { versionNo: 'asc' },
    select: { id: true, attempt: true },
  })
}

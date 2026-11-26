import type { ExtractedField } from '@lomi/core'
import { Prisma } from '@lomi/db'
import type { PrismaClient } from '@lomi/db'
import type { RunDiagnostics } from './extract.js'
import type { ProviderMetadata } from './provider.js'

type ClaimedVersion = {
  id: string
  documentId: string
  documentType: string
  pdf: Uint8Array
  attempt: number
}

const noEarlierActive = Prisma.sql`
  NOT EXISTS (
    SELECT 1
    FROM document_versions AS earlier
    WHERE earlier.document_id = candidate.document_id
      AND earlier.version_no < candidate.version_no
      AND earlier.status IN ('queued', 'extracting')
  )
`

export async function claimVersion(db: PrismaClient, versionId: string) {
  const [version] = await db.$queryRaw<ClaimedVersion[]>`
    UPDATE document_versions AS candidate
    SET status = 'extracting',
        attempt = candidate.attempt + 1,
        error = NULL,
        lease_expires_at = clock_timestamp() + interval '30 seconds'
    WHERE candidate.id = ${versionId}::uuid
      AND candidate.status = 'queued'
      AND ${noEarlierActive}
    RETURNING candidate.id, candidate.document_id AS "documentId", candidate.pdf, candidate.attempt,
      (SELECT type FROM documents WHERE id = candidate.document_id) AS "documentType"
  `
  return version
}

function activeClaim({ id, attempt }: Pick<ClaimedVersion, 'id' | 'attempt'>) {
  return Prisma.sql`
    id = ${id}::uuid AND status = 'extracting' AND attempt = ${attempt}
    AND lease_expires_at > clock_timestamp()
  `
}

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
        if (result.values.length) {
          const rows = result.values.map(({ fieldKey, value, evidenceQuote, gapReason }) => Prisma.sql`
            (${version.id}::uuid, ${fieldKey}, ${value}, ${evidenceQuote}, ${gapReason?.replaceAll('\0', '') ?? null},
             'pending', false, NULL)
          `)
          await tx.$executeRaw`
            INSERT INTO extracted_values
              (version_id, field_key, value, evidence_quote, gap_reason, review_state, carried_over, previous_value_id)
            VALUES ${Prisma.join(rows)}
            ON CONFLICT (version_id, field_key) DO NOTHING
          `
        }
        // Phase 5: link previous values and apply qualifying carry-over in this transaction.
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

export function findEligibleQueuedVersions(db: PrismaClient, versionId?: string) {
  return db.$queryRaw<{ id: string; attempt: number }[]>`
    SELECT id, attempt
    FROM document_versions AS candidate
    WHERE status = 'queued' AND ${noEarlierActive}
    ${versionId === undefined ? Prisma.empty : Prisma.sql`AND id = ${versionId}::uuid`}
  `
}

export function findNextQueuedVersion(db: PrismaClient, documentId: string) {
  return db.documentVersion.findFirst({
    where: { documentId, status: 'queued' },
    orderBy: { versionNo: 'asc' },
    select: { id: true, attempt: true },
  })
}

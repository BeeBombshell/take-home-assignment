export { normalize, validateEvidence, validateExtractedFields } from './evidence.js'
export { decideCarry } from './carry.js'
export { effectiveValue, reviewableVersionId } from './review.js'
export type { ExtractedField } from './evidence.js'
export { parseExtractionOutput, responseJsonSchema } from './extraction-output.js'
export type { ExtractionOutput, ProviderOutput } from './extraction-output.js'

/** Give every producer the same BullMQ job ID for a version's next attempt. */
export function extractionJobOptions(versionId: string, storedAttempt: number) {
  return {
    // BullMQ ignores re-adds while a finished job with the same ID still exists.
    // Postgres keeps the last claim attempt, so use the next attempt for every enqueue.
    jobId: `extract:${versionId}:${storedAttempt + 1}`,
    attempts: 1,
    removeOnComplete: true,
    removeOnFail: true,
  }
}

const pdfMagic = new TextEncoder().encode('%PDF-')
export const maxPdfBytes = 10 * 1024 * 1024

/** Check the leading PDF signature before the worker attempts full parsing. */
export function hasPdfMagic(bytes: Uint8Array): boolean {
  return pdfMagic.every((byte, index) => bytes[index] === byte)
}

type ReviewProgressValue = {
  reviewState: 'pending' | 'approved' | 'corrected'
  carriedOver: boolean
}

/** Count each field once, giving carried reviews their own bucket. */
export function countProgress(values: readonly ReviewProgressValue[]) {
  const counts = { pending: 0, approved: 0, corrected: 0, carriedOver: 0 }
  for (const value of values) {
    counts[value.carriedOver ? 'carriedOver' : value.reviewState]++
  }
  return counts
}

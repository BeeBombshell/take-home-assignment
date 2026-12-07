type Version = { id: string; status: 'queued' | 'extracting' | 'extracted' | 'failed' }
type Review = { action: 'approve' | 'correct'; correctedValue: string | null }

/** Skip failed uploads. A newer queued or extracting version blocks review. */
export function reviewableVersionId(newestFirst: readonly Version[]) {
  const candidate = newestFirst.find(({ status }) => status !== 'failed')
  return candidate?.status === 'extracted' ? candidate.id : null
}

/** Show the latest correction when present. An approval uses the original extracted value. */
export function effectiveValue(extractedValue: string | null, latestReview: Review | undefined) {
  return latestReview?.action === 'correct' ? latestReview.correctedValue : extractedValue
}

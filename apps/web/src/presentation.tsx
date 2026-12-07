import type { DocumentSummary, Version } from '@lomi/contracts'

export const statusLabels = { queued: 'Queued', extracting: 'Extracting', extracted: 'Extracted', failed: 'Failed' }
export const progressLabels = {
  pending: 'Pending', approved: 'Approved', corrected: 'Corrected', carriedOver: 'Carried over',
} as const
export const progressKeys = ['pending', 'approved', 'corrected', 'carriedOver'] as const
/** Turn catalog keys such as total_amount into reviewer-facing labels. */
export const typeLabel = (key: string) => key.replaceAll('_', ' ').replace(/^./, (letter) => letter.toUpperCase())

/** Show the extraction state, with a spinner only while the worker is extracting. */
export function StatusBadge({ status }: { status: Version['status'] | null }) {
  return (
    <span className={`badge status-${status ?? 'none'}`}>
      {status === 'extracting' && <span className="spinner" aria-hidden="true" />}
      {status ? statusLabels[status] : 'No version'}
    </span>
  )
}

/** Give the list one attention message per document, prioritizing a failed extraction. */
export function attention(document: DocumentSummary) {
  if (document.status === 'failed') return 'Retry needed'
  const pending = document.progress.pending
  return pending ? `${pending} to review` : null
}

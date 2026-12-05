import { validateEvidence } from './evidence.js'
import type { ExtractedField } from './evidence.js'

type Value = Pick<ExtractedField, 'value' | 'evidenceQuote' | 'gapReason'>
type Review = { action: 'approve' | 'correct' }

/** Compare original extracted values and verify the old evidence in the new version's text. */
export function decideCarry(
  prevValue: Value | null,
  prevReview: Review | null,
  newValue: Value,
  newParsedText: string,
) {
  if (!prevValue) return { carry: false, reason: 'no_previous_value' }
  if (!prevReview) return { carry: false, reason: 'previous_value_unreviewed' }
  if (newValue.value !== prevValue.value) return { carry: false, reason: 'extracted_value_changed' }
  // Gaps have no quote to recheck, so compare their stored reasons.
  if (prevValue.value === null) {
    return newValue.gapReason === prevValue.gapReason
      ? { carry: true, reason: 'gap_unchanged' }
      : { carry: false, reason: 'gap_reason_changed' }
  }
  const evidence = validateEvidence(newParsedText, prevValue.evidenceQuote ?? '')
  return evidence.ok
    ? { carry: true, reason: 'value_and_evidence_unchanged' }
    : { carry: false, reason: evidence.reason }
}

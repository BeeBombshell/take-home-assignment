/** Fold Unicode compatibility characters and whitespace while preserving case. */
export function normalize(text: string): string {
  return text.normalize('NFKC').replace(/[\s\p{White_Space}]+/gu, ' ').trim()
}

/** Require a non-empty, case-sensitive quote match after Unicode and whitespace normalization. */
export function validateEvidence(parsedText: string, quote: string):
  { ok: true } | { ok: false; reason: 'missing_evidence' | 'evidence_not_in_text' } {
  const normalizedQuote = normalize(quote)
  if (!normalizedQuote) return { ok: false, reason: 'missing_evidence' }
  if (!normalize(parsedText).includes(normalizedQuote)) return { ok: false, reason: 'evidence_not_in_text' }
  return { ok: true }
}

export type ExtractedField = {
  fieldKey: string
  value: string | null
  evidenceQuote: string | null
  gapReason: string | null
}

/** Produce one result per expected field, with a reviewable gap for missing or unsupported values. */
export function validateExtractedFields(
  parsedText: string,
  expectedKeys: readonly string[],
  output: ExtractionOutput,
): ExtractedField[] {
  const expected = new Set(expectedKeys)
  const firstByKey = new Map<string, ExtractionOutput['fields'][number]>()
  for (const item of output.fields) {
    if (expected.has(item.field_key) && !firstByKey.has(item.field_key)) firstByKey.set(item.field_key, item)
  }
  return [...expected].map((fieldKey) => {
    const gap = (gapReason: string): ExtractedField => ({ fieldKey, value: null, evidenceQuote: null, gapReason })
    const field = firstByKey.get(fieldKey)
    if (!field) return gap('field_not_returned')
    const { value, evidence_quote: quote, reason_if_missing: reason } = field
    if (value === null || !normalize(value)) {
      return gap(reason && normalize(reason) ? `missing_value: ${reason}` : 'missing_value')
    }
    const evidenceQuote = quote ?? ''
    const evidence = validateEvidence(parsedText, evidenceQuote)
    if (!evidence.ok) return gap(evidence.reason)
    if (!normalize(evidenceQuote).includes(normalize(value))) return gap('value_not_in_quote')
    return { fieldKey, value, evidenceQuote, gapReason: null }
  })
}
import type { ExtractionOutput } from './extraction-output.js'

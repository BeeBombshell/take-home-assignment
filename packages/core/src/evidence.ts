export function normalize(text: string): string {
  return text.normalize('NFKC').replace(/[\s\p{White_Space}]+/gu, ' ').trim()
}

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function validateExtractedFields(
  parsedText: string,
  expectedKeys: readonly string[],
  toolInput: unknown,
): ExtractedField[] {
  const expected = new Set(expectedKeys)
  const output = isRecord(toolInput) && Array.isArray(toolInput.fields) ? toolInput.fields : null
  const firstByKey = new Map<string, Record<string, unknown>>()
  for (const item of output ?? []) {
    if (isRecord(item) && typeof item.field === 'string' && expected.has(item.field) && !firstByKey.has(item.field)) {
      firstByKey.set(item.field, item)
    }
  }
  return [...expected].map((fieldKey) => {
    const gap = (gapReason: string): ExtractedField => ({ fieldKey, value: null, evidenceQuote: null, gapReason })
    if (!output) return gap('invalid_model_output')
    const field = firstByKey.get(fieldKey)
    if (!field) return gap('field_not_returned')
    const { value, quote, reason } = field
    if ((quote != null && typeof quote !== 'string') || (reason != null && typeof reason !== 'string')) {
      return gap('invalid_model_output')
    }
    if (value === null || (typeof value === 'string' && !normalize(value))) {
      return gap(reason && normalize(reason) ? `missing_value: ${reason}` : 'missing_value')
    }
    if (typeof value !== 'string') return gap('invalid_model_output')
    const evidenceQuote = quote ?? ''
    const evidence = validateEvidence(parsedText, evidenceQuote)
    if (!evidence.ok) return gap(evidence.reason)
    if (!normalize(evidenceQuote).includes(normalize(value))) return gap('value_not_in_quote')
    return { fieldKey, value, evidenceQuote, gapReason: null }
  })
}

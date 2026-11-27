import { expect, test } from 'vitest'
import { normalize, validateEvidence, validateExtractedFields } from '../src/index.js'

test('normalizes compatibility characters and collapses whitespace', () => {
  expect(normalize('  Ｔotal\n\t€\u00a0１２０  ')).toBe('Total € 120')
  expect(normalize('two\u0085lines')).toBe('two lines')
  expect(validateEvidence('Amount\r\nTotal:１２３', 'Total:123')).toEqual({ ok: true })
  expect(validateEvidence('Amount\nＴotal:\r\n\t１２３', 'Total: 123')).toEqual({ ok: true })
  expect(validateEvidence('Total:123', 'total:123')).toEqual({ ok: false, reason: 'evidence_not_in_text' })
  expect(validateEvidence('Total:123', 'Total 123')).toEqual({ ok: false, reason: 'evidence_not_in_text' })
  expect(validateEvidence('Total:123', '\t ')).toEqual({ ok: false, reason: 'missing_evidence' })
})

test('writes one result per expected field and uses only its first model entry', () => {
  const fields = validateExtractedFields(
    'Amount: ＄１００\nCurrency: USD\nItem: Box',
    ['amount', 'currency', 'item', 'missing'],
    { fields: [
      { field_key: 'amount', value: '＄１００', evidence_quote: 'Amount: ＄１００', reason_if_missing: null },
      { field_key: 'currency', value: 'usd', evidence_quote: 'Currency: USD', reason_if_missing: null },
      { field_key: 'currency', value: 'USD', evidence_quote: 'Currency: USD', reason_if_missing: null },
      { field_key: 'item', value: '\t', evidence_quote: 'Item: Box', reason_if_missing: 'Blank' },
      { field_key: 'unrequested', value: 'Box', evidence_quote: 'Item: Box', reason_if_missing: null },
    ] },
  )
  expect(fields.map(({ fieldKey, value, gapReason }) => [fieldKey, value, gapReason])).toEqual([
    ['amount', '＄１００', null],
    ['currency', null, 'value_not_in_quote'],
    ['item', null, 'missing_value: Blank'],
    ['missing', null, 'field_not_returned'],
  ])
  expect(fields[0].evidenceQuote).toBe('Amount: ＄１００')
})

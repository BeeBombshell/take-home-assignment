import { expect, test } from 'vitest'
import { normalize, validateEvidence, validateExtractedFields } from '../src/index.js'

test('normalizes compatibility characters and collapses whitespace', () => {
  expect(normalize('  Ｔotal\n\t€\u00a0１２０  ')).toBe('Total € 120')
  expect(normalize('two\u0085lines')).toBe('two lines')
  expect(validateEvidence('Amount\r\nTotal:１２３', 'Total:123')).toEqual({ ok: true })
  expect(validateEvidence('Total:123', 'total:123')).toEqual({ ok: false, reason: 'evidence_not_in_text' })
  expect(validateEvidence('Total:123', 'Total 123')).toEqual({ ok: false, reason: 'evidence_not_in_text' })
  expect(validateEvidence('Total:123', '\t ')).toEqual({ ok: false, reason: 'missing_evidence' })
})

test('writes one result per expected field and uses only its first model entry', () => {
  const fields = validateExtractedFields(
    'Amount: ＄１００\nCurrency: USD\nItem: Box',
    ['amount', 'currency', 'item', 'missing', 'malformed'],
    { fields: [
      { field: 'amount', value: '＄１００', quote: 'Amount: ＄１００' },
      { field: 'currency', value: 'usd', quote: 'Currency: USD' },
      { field: 'currency', value: 'USD', quote: 'Currency: USD' },
      { field: 'item', value: '\t', quote: 'Item: Box', reason: 'Blank' },
      { field: 'malformed', value: 13, quote: 'Item: Box' },
      { field: 'unrequested', value: 'Box', quote: 'Item: Box' },
    ] },
  )
  expect(fields.map(({ fieldKey, value, gapReason }) => [fieldKey, value, gapReason])).toEqual([
    ['amount', '＄１００', null],
    ['currency', null, 'value_not_in_quote'],
    ['item', null, 'missing_value: Blank'],
    ['missing', null, 'field_not_returned'],
    ['malformed', null, 'invalid_model_output'],
  ])
  expect(fields[0].evidenceQuote).toBe('Amount: ＄１００')
  expect(validateExtractedFields('', ['amount'], null)[0].gapReason).toBe('invalid_model_output')
})

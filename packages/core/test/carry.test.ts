import { describe, expect, it } from 'vitest'
import { countProgress, decideCarry } from '../src/index.js'

const present = { value: 'ABC', evidenceQuote: 'Code: ＡＢＣ\nissued', gapReason: null }
const gap = { value: null, evidenceQuote: null, gapReason: 'field_not_returned' }
const approve = { action: 'approve' } as const
const correct = { action: 'correct' } as const
const shiftedText = 'New page here.   Code: ABC\tissued.'

describe('decideCarry', () => {
  it('checks the old quote in the new text with no dependence on offsets or the new quote', () => {
    const next = { ...present, evidenceQuote: 'ABC' }
    expect(decideCarry(present, correct, next, shiftedText)).toEqual({
      carry: true, reason: 'value_and_evidence_unchanged',
    })
    expect(decideCarry(present, approve, next, 'code: ABC issued').reason).toBe('evidence_not_in_text')
    expect(decideCarry({ ...present, evidenceQuote: ' ' }, approve, next, shiftedText).reason).toBe('missing_evidence')
    expect(decideCarry(present, approve, { ...next, value: 'ＡＢＣ' }, shiftedText).reason).toBe('extracted_value_changed')
  })

  it('requires a prior review and carries either kind of gap review only when the reason matches', () => {
    expect(decideCarry(null, null, gap, '').reason).toBe('no_previous_value')
    expect(decideCarry(gap, null, gap, '').reason).toBe('previous_value_unreviewed')
    expect(decideCarry(gap, approve, gap, '').carry).toBe(true)
    expect(decideCarry(gap, correct, gap, '').carry).toBe(true)
    expect(decideCarry(gap, correct, { ...gap, gapReason: 'missing_value' }, '')).toEqual({
      carry: false, reason: 'gap_reason_changed',
    })
    expect(decideCarry(gap, correct, present, shiftedText).reason).toBe('extracted_value_changed')
    expect(decideCarry(present, correct, gap, shiftedText).reason).toBe('extracted_value_changed')
  })
})

it('counts carried approvals and corrections only once', () => {
  expect(countProgress([
    { carriedOver: false, reviewState: 'pending' },
    { carriedOver: false, reviewState: 'approved' },
    { carriedOver: false, reviewState: 'corrected' },
    { carriedOver: true, reviewState: 'approved' },
    { carriedOver: true, reviewState: 'corrected' },
  ])).toEqual({ pending: 1, approved: 1, corrected: 1, carriedOver: 2 })
})

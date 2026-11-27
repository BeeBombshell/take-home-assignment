import { describe, expect, test } from 'vitest'
import { deriveValueState } from '../src/index.js'
import type { Review, ValueState } from '../src/index.js'

const review: Review = {
  id: '10000000-0000-4000-8000-000000000001',
  action: 'approve',
  correctedValue: null,
  note: null,
  carriedFromReviewId: null,
  createdAt: '2026-11-27T10:00:00.000Z',
}
const pending = { carriedOver: false, reviewState: 'pending', gapReason: null, previousValue: null } as const
const gap = { ...pending, gapReason: 'field_not_returned' }
const changed = { ...pending, previousValue: { review } }

describe('deriveValueState', () => {
  test.each<[string, Parameters<typeof deriveValueState>[0], ValueState]>([
    ['carried approval', { ...pending, carriedOver: true, reviewState: 'approved' }, 'carried'],
    ['carried gap correction', { ...gap, carriedOver: true, reviewState: 'corrected' }, 'carried'],
    ['approved gap', { ...gap, reviewState: 'approved' }, 'approved'],
    ['direct correction with a previous review', { ...changed, reviewState: 'corrected' }, 'corrected'],
    ['pending gap with a previous review', { ...changed, gapReason: gap.gapReason }, 'gap'],
    ['pending value with a previous review', changed, 'changed'],
    ['pending value with an unreviewed predecessor', { ...pending, previousValue: { review: null } }, 'pending'],
    ['pending value without a predecessor', pending, 'pending'],
  ])('%s', (_name, value, expected) => {
    expect(deriveValueState(value)).toBe(expected)
  })
})

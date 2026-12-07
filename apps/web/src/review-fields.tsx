import { useState } from 'react'
import type { FormEvent } from 'react'
import { deriveValueState } from '@lomi/contracts'
import type { ExtractedValue, ReviewRequest, ValueState } from '@lomi/contracts'
import { typeLabel } from './presentation'

const stateLabels: Record<ValueState, string> = {
  pending: 'Pending', approved: 'Approved', corrected: 'Corrected',
  carried: 'Carried over', changed: 'Changed', gap: 'Gap',
}

const gapLabels = new Map([
  ['field_not_returned', 'Extraction did not return this field.'],
  ['missing_value', 'No value was found in the document.'],
  ['missing_evidence', 'Extraction did not return an evidence quote.'],
  ['evidence_not_in_text', 'The evidence quote could not be found in this version.'],
  ['value_not_in_quote', 'The extracted value did not appear in its evidence quote.'],
])

type ReviewFieldsProps = {
  values: ExtractedValue[]
  canReview: boolean
  saving: boolean
  editingId: string | null
  setEditingId: (id: string | null) => void
  submit: (id: string, review: ReviewRequest) => void
}

/** Start from the current effective value and submit a non-blank correction with an optional note. */
function CorrectionForm({ value, saving, onCancel, submit }: {
  value: ExtractedValue
  saving: boolean
  onCancel: () => void
  submit: ReviewFieldsProps['submit']
}) {
  const [correction, setCorrection] = useState(value.effectiveValue ?? '')
  const [note, setNote] = useState('')

  // Omit a blank note and keep the correction text for validation by the shared schema.
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || !correction.trim()) return
    submit(value.id, { action: 'correct', correctedValue: correction, note: note.trim() || undefined })
  }

  return (
    <form className="correction-form" onSubmit={save} aria-label={`Correct ${typeLabel(value.fieldKey)}`}>
      <label>Corrected value
        <input required value={correction} onChange={(event) => setCorrection(event.target.value)} />
      </label>
      <label>Note (optional)
        <textarea rows={2} value={note} onChange={(event) => setNote(event.target.value)} />
      </label>
      <div className="actions">
        <button className="primary" disabled={saving || !correction.trim()}>Save correction</button>
        <button type="button" disabled={saving} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  )
}

/** Render current evidence and show previous-version context for pending fields. */
export function ReviewFields({ values, canReview, saving, editingId, setEditingId, submit }: ReviewFieldsProps) {
  // Keep rows from jumping when a review saves and progress refreshes.
  const [order] = useState(() => new Map([...values]
    .sort((a, b) => Number(b.reviewState === 'pending') - Number(a.reviewState === 'pending'))
    .map(({ id }, index) => [id, index])))
  const sorted = [...values].sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size))
  const hasPrevious = values.some(({ previousValue }) => previousValue !== null)

  return (
    <section className={hasPrevious ? 'field-sheet with-previous' : 'field-sheet'} aria-label="Extracted values">
      <div className="field-grid field-head" aria-hidden="true">
        <span>Field and value</span><span>Evidence</span>{hasPrevious && <span>Previous version</span>}
      </div>
      {sorted.map((value) => {
        const state = deriveValueState(value)
        const previous = value.reviewState === 'pending' ? value.previousValue : null
        return (
          <article className={`field-row value-${state}`} key={value.id} aria-labelledby={`field-${value.id}`}>
            <div className="field-grid">
              <div>
                <div className="field-heading">
                  <h2 id={`field-${value.id}`}>{typeLabel(value.fieldKey)}</h2>
                  <span className={`badge value-badge-${state}`}>{stateLabels[state]}</span>
                </div>
                <p className="field-value">{value.effectiveValue ?? 'No value extracted'}</p>
                {value.value !== value.effectiveValue && <p className="secondary">Extracted: {value.value ?? 'No value'}</p>}
                {value.review?.note && <p className="secondary">Note: {value.review.note}</p>}
                <div className="actions">
                  <button disabled={!canReview || saving} onClick={() => submit(value.id, { action: 'approve' })}>Approve</button>
                  <button disabled={!canReview || saving} onClick={() => setEditingId(value.id)}>Correct</button>
                </div>
              </div>
              <div className="field-evidence">
                <span className="mobile-label">Evidence</span>
                {value.evidenceQuote ? <blockquote>{value.evidenceQuote}</blockquote>
                  : <p className="secondary">{value.gapReason
                    ? (gapLabels.get(value.gapReason) ?? value.gapReason.replace(/^missing_value: /, ''))
                    : 'No evidence quote'}</p>}
              </div>
              {hasPrevious && <div className="field-previous">
                {previous && <>
                  <span className="mobile-label">Previous version</span>
                  <p className="previous-value">{previous.effectiveValue ?? 'No value extracted'}</p>
                  <p className="secondary">{previous.review?.action === 'approve' ? 'Approved'
                    : previous.review?.action === 'correct' ? 'Corrected' : 'Pending'}</p>
                  {previous.review?.note && <p className="secondary">Note: {previous.review.note}</p>}
                  {previous.evidenceQuote && <blockquote>{previous.evidenceQuote}</blockquote>}
                </>}
              </div>}
            </div>
            {canReview && editingId === value.id && (
              <CorrectionForm value={value} saving={saving} submit={submit} onCancel={() => setEditingId(null)} />
            )}
          </article>
        )
      })}
    </section>
  )
}

import { useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useParams, useSearchParams } from 'react-router'
import type { DocumentDetail, ReviewRequest, Version } from '@lomi/contracts'
import { countProgress } from '@lomi/core'
import { ApiError, documentKey, documentQuery, documentsKey, errorMessage, retryVersion, submitReview, uploadVersion } from './api'
import { progressKeys, progressLabels, StatusBadge, statusLabels, typeLabel } from './presentation'
import { ReviewFields } from './review-fields'

/** Build a link that selects a version on the current document route. */
function versionSearch(id: string) {
  return `?${new URLSearchParams({ versionId: id })}`
}

/** Treat queued and extracting versions as active when checking review blockers. */
function versionInProgress(version: Version) {
  return version.status === 'queued' || version.status === 'extracting'
}

/** Identify both the active version and the earlier version it makes read-only. */
function readOnlyNotice(active: Version, earlier: Version) {
  return `v${active.versionNo} is ${active.status}; v${earlier.versionNo} is read-only`
}

/** Show extraction status, retry controls, and a link to another version when available. */
function VersionPanel({ detail, selected, retrying, onRetry }: {
  detail: DocumentDetail
  selected: Version
  retrying: boolean
  onRetry: () => void
}) {
  const earlierExtracted = detail.versions.find((version) => version.versionNo < selected.versionNo && version.status === 'extracted')
  if (selected.status === 'failed') {
    const reviewable = detail.versions.find(({ id }) => id === detail.reviewableVersionId)
    return (
      <div className="notice error">
        <p>{selected.error ?? 'Extraction failed.'}</p>
        <div className="actions">
          <button className="primary" disabled={retrying} onClick={onRetry}>{retrying ? 'Retrying…' : 'Retry'}</button>
          {!detail.values.length && reviewable && <Link to={versionSearch(reviewable.id)}>
            Review v{reviewable.versionNo} in the meantime
          </Link>}
        </div>
      </div>
    )
  }
  if (versionInProgress(selected)) {
    const message = `v${selected.versionNo} is ${selected.status}`
    return (
      <div className="notice" role="status">
        <p>{earlierExtracted ? readOnlyNotice(selected, earlierExtracted) : message}</p>
        {earlierExtracted && <Link to={versionSearch(earlierExtracted.id)}>View v{earlierExtracted.versionNo}</Link>}
      </div>
    )
  }
  return detail.values.length ? null : <p className="notice">This version has no extracted values.</p>
}

/** Keep the selected version in the URL and coordinate uploads, retries, and reviews. */
function DocumentPage({ id }: { id: string }) {
  const [params, setParams] = useSearchParams()
  const client = useQueryClient()
  const versionSelectId = useId()
  const query = useQuery(documentQuery(id, params.get('versionId')))
  const [editingId, setEditingId] = useState<string | null>(null)
  const [uploadOpen, setUploadOpen] = useState(false)
  const submittingReview = useRef(false)

  // The list and detail each show progress, so refresh both after a write.
  function refresh() {
    return Promise.all([
      client.invalidateQueries({ queryKey: documentKey(id) }),
      client.invalidateQueries({ queryKey: documentsKey }),
    ])
  }

  const review = useMutation({
    mutationFn: submitReview,
    onSuccess: async () => {
      setEditingId(null)
      await refresh()
    },
    onError: async (error) => {
      if (error instanceof ApiError && error.status === 409) {
        setEditingId(null)
        await refresh()
      }
    },
    onSettled: () => { submittingReview.current = false },
  })
  const upload = useMutation({
    mutationFn: (data: FormData) => uploadVersion(id, data),
    onSuccess: async ({ version }) => {
      setUploadOpen(false)
      setEditingId(null)
      setParams({ versionId: version.id })
      await refresh()
    },
  })
  const retry = useMutation({ mutationFn: retryVersion, onSuccess: refresh })
  const mutationPending = review.isPending || upload.isPending || retry.isPending
  const detail = query.data
  const selected = detail?.versions.find(({ id }) => id === detail.selectedVersionId)
  const progress = detail && countProgress(detail.values)
  const progressCounts = progress && progressKeys.map((key) => ({
    key, count: progress[key], label: `${progress[key]} ${progressLabels[key].toLowerCase()}`,
  }))
  const canReview = Boolean(selected && selected.id === detail?.reviewableVersionId)
  const blockers = selected && detail?.versions.find((version) =>
    version.versionNo > selected.versionNo && versionInProgress(version))

  // The ref guards a second click before React renders the mutation's pending state.
  function saveReview(id: string, request: ReviewRequest) {
    if (!canReview || mutationPending || submittingReview.current) return
    submittingReview.current = true
    review.mutate({ id, review: request })
  }

  // Keep the file input's field name and let the mutation send it without navigating away.
  function sendUpload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!upload.isPending) upload.mutate(new FormData(event.currentTarget))
  }

  return (
    <>
      <Link className="back-link" to="/">← Documents</Link>
      {query.isPending && <p role="status">Loading document…</p>}
      {query.isError && <p className="notice error" role="alert">{errorMessage(query.error)}{' '}
        <button onClick={() => void query.refetch()} disabled={query.isFetching}>Reload</button>
      </p>}
      {review.error && <p className="notice error" role="alert">{
        review.error instanceof ApiError && review.error.status === 409
          ? 'This version changed; refreshed' : errorMessage(review.error)
      }</p>}
      {detail && <>
        <div className="detail-header">
          <div><h1>{detail.title}</h1><p className="secondary">{typeLabel(detail.type)}</p></div>
          <div className="actions version-controls">
            <div className="version-select">
              <label htmlFor={versionSelectId}>Version</label>
              <select id={versionSelectId} value={selected?.id ?? ''} disabled={!detail.versions.length} onChange={(event) => {
                setEditingId(null)
                setParams({ versionId: event.target.value })
              }}>
                {!detail.versions.length && <option value="">No version</option>}
                {detail.versions.map((version) => (
                  <option key={version.id} value={version.id}>v{version.versionNo} · {statusLabels[version.status]}</option>
                ))}
              </select>
            </div>
            <button className="primary" aria-expanded={uploadOpen} disabled={upload.isPending} onClick={() => {
              upload.reset()
              setUploadOpen(!uploadOpen)
            }}>Upload new version</button>
          </div>
        </div>
        {uploadOpen && <form className="upload-form" onSubmit={sendUpload}>
          <label>PDF file <input type="file" name="file" accept="application/pdf,.pdf" required /></label>
          <button className="primary" disabled={upload.isPending}>{upload.isPending ? 'Uploading…' : 'Upload PDF'}</button>
          {upload.error && <span className="error-text" role="alert">{errorMessage(upload.error)}</span>}
        </form>}
        {selected && <>
          <div className="version-summary">
            <StatusBadge status={selected.status} />
            {selected.status === 'extracted' && progressCounts && <div className="progress" aria-label="Selected version review progress">
              {progressCounts.map(({ key, label }) => <span key={key}>{label}</span>)}
              {progressCounts.some(({ count }) => count > 0) && (
                <div className="progress-track" role="img" aria-label={progressCounts.map(({ label }) => label).join(', ')}>
                  {progressCounts.map(({ key, count }) => count > 0 && (
                    <span key={key} className={`segment-${key}`} style={{ flexGrow: count }} />
                  ))}
                </div>
              )}
            </div>}
          </div>
          {selected.status === 'extracted' && !canReview && <p className="notice">
            {blockers ? readOnlyNotice(blockers, selected)
              : `v${selected.versionNo} is read-only.`}
          </p>}
          <VersionPanel detail={detail} selected={selected} retrying={retry.isPending} onRetry={() => retry.mutate(selected.id)} />
          {retry.error && <p className="notice error" role="alert">{errorMessage(retry.error)}</p>}
          {detail.values.length > 0 && (
            <ReviewFields key={selected.id} values={detail.values} canReview={canReview} saving={mutationPending}
              editingId={editingId} setEditingId={setEditingId} submit={saveReview} />
          )}
        </>}
      </>}
    </>
  )
}

/** Reset document-specific form state when navigation changes the document ID. */
export function DocumentDetailPage() {
  const { id } = useParams()
  return id ? <DocumentPage key={id} id={id} /> : null
}

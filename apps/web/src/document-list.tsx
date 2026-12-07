import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import type { DocumentSummary } from '@lomi/contracts'
import { documentsQuery, errorMessage } from './api'
import { attention, progressKeys, progressLabels, StatusBadge, typeLabel } from './presentation'

/** Put work needing attention first on mount, then keep rows in place during polling. */
function DocumentTable({ documents }: { documents: DocumentSummary[] }) {
  const [order] = useState(() => new Map([...documents]
    .sort((a, b) => Number(Boolean(attention(b))) - Number(Boolean(attention(a))))
    .map(({ id }, index) => [id, index])))
  const sorted = [...documents].sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size))
  return (
    <div className="table-scroll">
      <table>
        <thead><tr>
          <th scope="col">Document</th>
          <th scope="col">Extraction</th>
          <th scope="col">Version</th>
          {progressKeys.map((key) => <th scope="col" className="numeric" key={key}>{progressLabels[key]}</th>)}
          <th scope="col">Attention</th>
        </tr></thead>
        <tbody>
          {sorted.map((document) => {
            const notice = attention(document)
            return (
              <tr key={document.id}>
                <th scope="row">
                  <Link className="document-link" to={`/documents/${encodeURIComponent(document.id)}`}>{document.title}</Link>
                  <span className="secondary">{typeLabel(document.type)}</span>
                </th>
                <td>
                  <StatusBadge status={document.status} />
                  {document.hasActiveVersions && document.status !== 'queued' && document.status !== 'extracting' &&
                    <span className="secondary">Earlier version active</span>}
                </td>
                <td className="version-label">{document.currentVersion ? `v${document.currentVersion.versionNo}` : '—'}</td>
                {progressKeys.map((key) => (
                  <td className={`numeric${key === 'pending' && document.progress.pending ? ' attention' : ''}`} key={key}>
                    {document.status === 'extracted' ? document.progress[key] : '—'}
                  </td>
                ))}
                <td>{notice ? <span className={document.status === 'failed' ? 'error-text' : 'attention'}>{notice}</span> : '—'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/** Fetch the document queue and show how many documents need review or a retry. */
export function DocumentList() {
  const query = useQuery(documentsQuery)
  const needsReview = query.data?.filter(attention).length
  return (
    <>
      <div className="list-heading">
        <h1>Documents</h1>
        {needsReview !== undefined && <p>{needsReview ? `${needsReview} need review` : 'All caught up'}</p>}
      </div>
      {query.isPending && <p role="status">Loading documents…</p>}
      {query.isError && <p role="alert" className="notice error">{errorMessage(query.error)}{' '}
        <button onClick={() => void query.refetch()} disabled={query.isFetching}>Reload</button>
      </p>}
      {query.data && (query.data.length ? <DocumentTable documents={query.data} /> : <p>No documents yet.</p>)}
    </>
  )
}

// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { DocumentDetail, DocumentSummary, ExtractedValue, Review, Version } from '@lomi/contracts'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, test, vi } from 'vitest'
import { App } from '../src/app'
import { documentsQuery } from '../src/api'

const id = 'doc-invoice-001'
const date = '2026-11-27T09:00:00.000Z'
const uuid = (number: number) => `10000000-0000-4000-8000-${String(number).padStart(12, '0')}`
const v1: Version = { id: uuid(1), versionNo: 1, status: 'extracted', createdAt: date, error: null }
const v2: Version = { ...v1, id: uuid(2), versionNo: 2 }
const approve: Review = {
  id: uuid(5), action: 'approve', correctedValue: null, note: null, carriedFromReviewId: null, createdAt: date,
}
const pending: ExtractedValue = {
  id: uuid(10), fieldKey: 'due_date', value: '2025-11-13', effectiveValue: '2025-11-13',
  evidenceQuote: 'Due Date: 2025-11-13', gapReason: null, reviewState: 'pending', carriedOver: false,
  previousValueId: null, review: null, reviews: [], previousValue: null,
}
const summary: DocumentSummary = {
  id, title: 'Invoice — Meridian Office Supplies', type: 'invoice', createdAt: date, currentVersion: v2,
  status: 'extracted', hasActiveVersions: false, progress: { pending: 1, approved: 0, corrected: 0, carriedOver: 0 },
}
const detail: DocumentDetail = {
  ...summary, selectedVersionId: v2.id, reviewableVersionId: v2.id, versions: [v2, v1], values: [pending],
}
const clients = new Set<QueryClient>()

function queryClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.add(client)
  return client
}

function renderDocument(path = `/documents/${id}`) {
  return render(
    <QueryClientProvider client={queryClient()}>
      <MemoryRouter initialEntries={[path]}><App /></MemoryRouter>
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  for (const client of clients) client.clear()
  clients.clear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('counts each document with pending work or a failed extraction once', async () => {
  const clear = { ...summary, progress: { ...summary.progress, pending: 0 } }
  const failed = { ...v2, status: 'failed' as const }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json([
      { ...summary, progress: { ...summary.progress, pending: 4 } },
      { ...clear, id: 'failed-only', status: failed.status, currentVersion: failed },
      { ...summary, id: 'failed-with-pending', status: failed.status, currentVersion: failed },
      { ...clear, id: 'clear' },
    ]))
    .mockResolvedValueOnce(Response.json([clear]))
  vi.stubGlobal('fetch', fetch)

  const first = renderDocument('/')
  expect(await screen.findByText('3 need review')).toBeTruthy()
  first.unmount()

  renderDocument('/')
  expect(await screen.findByText('All caught up')).toBeTruthy()
})

test('approves a pending field once, refreshes progress, and keeps its row in place', async () => {
  const save = Promise.withResolvers<Response>()
  const second = { ...pending, id: uuid(11), fieldKey: 'issue_date' }
  let result = { ...detail, values: [pending, second] }
  const fetch = vi.fn((url: string, options?: RequestInit) => {
    if (url === `/api/values/${pending.id}/review` && options?.method === 'POST') return save.promise
    expect(url).toBe(`/api/documents/${id}`)
    return Promise.resolve(Response.json(result))
  })
  vi.stubGlobal('fetch', fetch)
  renderDocument()
  const field = await screen.findByRole('article', { name: 'Due date' })
  expect(within(field).getByText('Pending')).toBeTruthy()
  const user = userEvent.setup()
  await user.click(within(field).getByRole('button', { name: 'Approve' }))
  await waitFor(() => expect((within(field).getByRole('button', { name: 'Correct' }) as HTMLButtonElement).disabled).toBe(true))
  await user.click(within(field).getByRole('button', { name: 'Approve' }))
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1)
  expect(fetch.mock.calls.find(([, options]) => options?.method === 'POST')?.[1]?.body)
    .toBe(JSON.stringify({ action: 'approve' }))
  result = { ...result, values: [{ ...pending, reviewState: 'approved', review: approve, reviews: [approve] }, second] }
  save.resolve(Response.json(approve, { status: 201 }))
  expect(await within(field).findByText('Approved')).toBeTruthy()
  expect(screen.getByText('1 approved')).toBeTruthy()
  expect(screen.getAllByRole('article')[0]).toBe(field)
})

test('shows the carried-over badge on a carried value', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...detail, values: [{ ...pending, carriedOver: true, reviewState: 'approved', review: approve, reviews: [approve] }],
  })))
  renderDocument()
  const field = await screen.findByRole('article', { name: 'Due date' })
  expect(within(field).getByText('Carried over').classList.contains('badge')).toBe(true)
  expect(within(field).getByText(pending.evidenceQuote!)).toBeTruthy()
})

test('shows the previous value and previous review beside a changed field', async () => {
  const previous = {
    ...pending, id: uuid(13), value: '2025-10-14', effectiveValue: '2025-10-14',
    evidenceQuote: 'Due Date: 2025-10-14', reviewState: 'approved', review: { ...approve, note: 'Checked on v1' },
  }
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...detail, values: [{ ...pending, previousValueId: previous.id, previousValue: previous }],
  })))
  renderDocument()
  const field = await screen.findByRole('article', { name: 'Due date' })
  expect(within(field).getByText('Changed')).toBeTruthy()
  expect(within(field).getByText('2025-11-13')).toBeTruthy()
  expect(within(field).getByText('2025-10-14')).toBeTruthy()
  expect(within(field).getByText('Approved')).toBeTruthy()
  expect(within(field).getByText('Note: Checked on v1')).toBeTruthy()
})

test.each(['queued', 'extracting'] as const)('refreshes a stale review when the newer version is %s', async (status) => {
  const busy = { ...v2, status }
  const previous = { ...detail, selectedVersionId: v1.id, reviewableVersionId: v1.id, currentVersion: v1, versions: [v1] }
  let result = previous
  const fetch = vi.fn(async (_url: string, options?: RequestInit) => {
    if (options?.method === 'POST') {
      result = {
        ...previous, reviewableVersionId: null, currentVersion: busy, versions: [busy, v1],
        status, hasActiveVersions: true,
      }
      return Response.json({ error: 'This version is currently read-only' }, { status: 409 })
    }
    return Response.json(result)
  })
  vi.stubGlobal('fetch', fetch)
  renderDocument(`/documents/${id}?versionId=${v1.id}`)
  const approve = await screen.findByRole('button', { name: 'Approve' })
  await userEvent.click(approve)
  expect(await screen.findByText('This version changed; refreshed')).toBeTruthy()
  expect(screen.getByText('v2 is extracting; v1 is read-only')).toBeTruthy()
  expect((approve as HTMLButtonElement).disabled).toBe(true)
  expect(fetch.mock.calls.filter(([, options]) => options?.method !== 'POST')).toHaveLength(2)
})

test('polls for an active older version and stops on a terminal response', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn()
    .mockImplementationOnce(async () => Response.json([{ ...summary, hasActiveVersions: true }]))
    .mockImplementation(async () => Response.json([summary]))
  vi.stubGlobal('fetch', fetch)
  const observer = new QueryObserver(queryClient(), documentsQuery)
  const unsubscribe = observer.subscribe(() => {})
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(observer.getCurrentResult().data?.[0].hasActiveVersions).toBe(false)
    await vi.advanceTimersByTimeAsync(8_000)
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally {
    unsubscribe()
  }
})

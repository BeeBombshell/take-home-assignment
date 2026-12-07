import { queryOptions } from '@tanstack/react-query'
import {
  apiErrorSchema, documentDetailSchema, documentListSchema, documentUploadResponseSchema,
  reviewRequestSchema, reviewSchema,
} from '@lomi/contracts'
import type { ReviewRequest } from '@lomi/contracts'

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** Validate successful API responses and preserve the server's error message for the UI. */
async function request<T>(path: string, schema: { parse: (input: unknown) => T }, options?: RequestInit) {
  const response = await fetch(`/api${path}`, options)
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const parsed = apiErrorSchema.safeParse(body)
    throw new ApiError(response.status, parsed.success ? parsed.data.error : `Request failed (${response.status})`)
  }
  return schema.parse(body)
}

/** Show API validation messages and use a generic message for network or parsing errors. */
export function errorMessage(error: unknown) {
  return error instanceof ApiError ? error.message : 'Could not complete the request. Try again.'
}

export const documentsKey = ['documents'] as const
/** Use a common key prefix so a write can invalidate every cached version of a document. */
export const documentKey = (id: string) => ['document', id] as const

/** Poll the list while any document has a version waiting for extraction or in progress. */
export const documentsQuery = queryOptions({
  queryKey: documentsKey,
  queryFn: ({ signal }) => request('/documents', documentListSchema, { signal }),
  refetchInterval: ({ state }) => state.data?.some(({ hasActiveVersions }) => hasActiveVersions) ? 2_000 : false,
})

/** Cache each selected version separately and poll while any version of the document is active. */
export function documentQuery(id: string, versionId: string | null) {
  const search = versionId ? `?${new URLSearchParams({ versionId })}` : ''
  return queryOptions({
    queryKey: [...documentKey(id), versionId],
    queryFn: ({ signal }) => request(`/documents/${encodeURIComponent(id)}${search}`, documentDetailSchema, { signal }),
    refetchInterval: ({ state }) => state.data?.hasActiveVersions ? 2_000 : false,
  })
}

/** Validate the approval or correction payload before posting it as JSON. */
export function submitReview({ id, review }: { id: string; review: ReviewRequest }) {
  return request(`/values/${encodeURIComponent(id)}/review`, reviewSchema, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reviewRequestSchema.parse(review)),
  })
}

/** Send a revision as multipart form data, letting the browser set its boundary. */
export function uploadVersion(id: string, body: FormData) {
  return request(`/documents/${encodeURIComponent(id)}/versions`, documentUploadResponseSchema, { method: 'POST', body })
}

/** Retry the selected extraction version by its version ID. */
export function retryVersion(id: string) {
  return request(`/versions/${encodeURIComponent(id)}/retry`, documentUploadResponseSchema, { method: 'POST' })
}

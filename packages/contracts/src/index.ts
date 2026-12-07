import { z } from 'zod'

export const documentIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/)
export const versionIdSchema = z.uuid()

export const expectedFieldsSchema = z.record(z.string(), z.array(z.object({
  field: z.string().min(1),
  type: z.string().min(1),
})))
export type ExpectedFields = z.infer<typeof expectedFieldsSchema>

export const documentTypeSchema = z.object({
  key: z.string(),
  fieldKeys: z.array(z.string()),
})
export const documentTypesResponseSchema = z.array(documentTypeSchema)
export type DocumentType = z.infer<typeof documentTypeSchema>
export type DocumentTypesResponse = z.infer<typeof documentTypesResponseSchema>

export const documentUploadFieldsSchema = z.object({ type: z.string().min(1) })

export const versionStatusSchema = z.enum(['queued', 'extracting', 'extracted', 'failed'])
export const activeVersionStatuses = ['queued', 'extracting'] as const
const reviewStateSchema = z.enum(['pending', 'approved', 'corrected'])

export const progressSchema = z.object({
  pending: z.int().nonnegative(),
  approved: z.int().nonnegative(),
  corrected: z.int().nonnegative(),
  carriedOver: z.int().nonnegative(),
})

export const versionSchema = z.object({
  id: versionIdSchema,
  versionNo: z.int().positive(),
  status: versionStatusSchema,
  createdAt: z.iso.datetime(),
  error: z.string().nullable(),
})

const documentSchema = z.object({
  id: documentIdSchema,
  type: z.string(),
  title: z.string(),
  createdAt: z.iso.datetime(),
})

export const documentSummarySchema = documentSchema.extend({
  currentVersion: versionSchema.nullable(),
  status: versionStatusSchema.nullable(),
  hasActiveVersions: z.boolean(),
  progress: progressSchema,
})

export const documentListSchema = z.array(documentSummarySchema)

const reviewTextSchema = z.string().trim().min(1).refine((text) => !text.includes('\0'))

export const reviewRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('approve') }),
  z.strictObject({
    action: z.literal('correct'),
    correctedValue: reviewTextSchema,
    note: z.string().refine((text) => !text.includes('\0')).optional(),
  }),
])

export const reviewSchema = z.object({
  id: z.uuid(),
  action: z.enum(['approve', 'correct']),
  correctedValue: z.string().nullable(),
  note: z.string().nullable(),
  carriedFromReviewId: z.uuid().nullable(),
  createdAt: z.iso.datetime(),
})

const valueWithReviewSchema = z.object({
  id: z.uuid(),
  fieldKey: z.string(),
  value: z.string().nullable(),
  evidenceQuote: z.string().nullable(),
  gapReason: z.string().nullable(),
  reviewState: reviewStateSchema,
  carriedOver: z.boolean(),
  previousValueId: z.uuid().nullable(),
  effectiveValue: z.string().nullable(),
  review: reviewSchema.nullable(),
})

export const extractedValueSchema = valueWithReviewSchema.extend({
  reviews: z.array(reviewSchema),
  previousValue: valueWithReviewSchema.nullable(),
})

export const documentDetailSchema = documentSummarySchema.extend({
  reviewableVersionId: versionIdSchema.nullable(),
  selectedVersionId: versionIdSchema.nullable(),
  versions: z.array(versionSchema),
  values: z.array(extractedValueSchema),
})

export const documentUploadResponseSchema = z.object({
  documentId: documentIdSchema,
  version: versionSchema,
})

export const apiErrorSchema = z.object({ error: z.string() })

export type DocumentSummary = z.infer<typeof documentSummarySchema>
export type DocumentDetail = z.infer<typeof documentDetailSchema>
export type DocumentUploadResponse = z.infer<typeof documentUploadResponseSchema>
export type Version = z.infer<typeof versionSchema>
export type ExtractedValue = z.infer<typeof extractedValueSchema>
export type Review = z.infer<typeof reviewSchema>
export type ReviewRequest = z.infer<typeof reviewRequestSchema>

export type ValueState = 'carried' | 'approved' | 'corrected' | 'gap' | 'changed' | 'pending'

type ValueForState = Pick<ExtractedValue, 'carriedOver' | 'reviewState' | 'gapReason'> & {
  previousValue: Pick<NonNullable<ExtractedValue['previousValue']>, 'review'> | null
}

/** Pick one display badge, giving carry-over and completed reviews priority over pending states. */
export function deriveValueState(value: ValueForState): ValueState {
  if (value.carriedOver) return 'carried'
  if (value.reviewState !== 'pending') return value.reviewState
  if (value.gapReason !== null) return 'gap'
  if (value.previousValue?.review) return 'changed'
  return 'pending'
}

export const fixtureManifestSchema = z.array(z.object({
  id: documentIdSchema,
  type: z.string().min(1),
  title: z.string().min(1),
  versions: z.array(z.object({ version: z.int().positive(), file: z.string().min(1) })),
}))

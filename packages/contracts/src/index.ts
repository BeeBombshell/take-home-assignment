import { z } from 'zod'

export const documentIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/)
export const versionIdSchema = z.uuid()

export const expectedFieldsSchema = z.record(z.string(), z.array(z.object({
  field: z.string().min(1),
  type: z.string().min(1),
})))

export const documentUploadFieldsSchema = z.object({ type: z.string().min(1) })

export const versionStatusSchema = z.enum(['queued', 'extracting', 'extracted', 'failed'])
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
  progress: progressSchema,
})

export const documentListSchema = z.array(documentSummarySchema)

export const extractedValueSchema = z.object({
  id: z.uuid(),
  fieldKey: z.string(),
  value: z.string().nullable(),
  evidenceQuote: z.string().nullable(),
  gapReason: z.string().nullable(),
  reviewState: reviewStateSchema,
  carriedOver: z.boolean(),
  previousValueId: z.uuid().nullable(),
})

export const documentDetailSchema = documentSummarySchema.extend({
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

export const fixtureManifestSchema = z.array(z.object({
  id: documentIdSchema,
  type: z.string().min(1),
  title: z.string().min(1),
  versions: z.array(z.object({ version: z.int().positive(), file: z.string().min(1) })),
}))

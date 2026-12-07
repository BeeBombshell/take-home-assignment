import { z } from 'zod'

const extractionOutput = z.strictObject({
  fields: z.array(z.strictObject({
    field_key: z.string(),
    value: z.string().nullable(),
    evidence_quote: z.string().nullable(),
    reason_if_missing: z.string().nullable(),
  })),
})

export type ExtractionOutput = z.infer<typeof extractionOutput>
export type ProviderOutput = { kind: 'json'; text: string } | { kind: 'object'; value: unknown }

// This schema is inline. The providers need the schema itself, without its draft identifier.
const { $schema, ...responseJsonSchema } = z.toJSONSchema(extractionOutput, { reused: 'inline' })
void $schema
export { responseJsonSchema }

/** Validate provider JSON text and tool payloads against the same field schema. */
export function parseExtractionOutput(output: ProviderOutput): ExtractionOutput {
  let input: unknown
  if (output.kind === 'json') {
    try {
      input = JSON.parse(output.text)
    } catch {
      throw new Error('LLM returned malformed extraction JSON')
    }
  } else {
    input = output.value
  }
  const parsed = extractionOutput.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue.path.join('.') || 'root'
    throw new Error(`LLM output does not match the extraction schema at ${path} (${issue.code})`)
  }
  return parsed.data
}

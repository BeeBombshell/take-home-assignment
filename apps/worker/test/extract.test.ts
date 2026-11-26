import { expect, test, vi } from 'vitest'
import { extractPdfFields } from '../src/extract.js'
import { createAnthropicProvider } from '../src/provider.js'
import { fakeProvider, fixtureCases, readExpectedFields, readPdf } from './fixture-cases.js'

test.each(fixtureCases)('extracts original strings from $file with no false gaps', async ({ file, type, fields, missingKeys }) => {
  const expectedFields = await readExpectedFields()
  const pdf = await readPdf(file)
  const run = { prompt: null, rawResponse: null }
  const { values } = await extractPdfFields(pdf, type, expectedFields[type], fakeProvider(fields), run)
  expect(values).toHaveLength(expectedFields[type].length)
  expect(new Set(values.map(({ fieldKey }) => fieldKey))).toEqual(new Set(expectedFields[type].map(({ field }) => field)))
  expect(values.filter(({ gapReason }) => gapReason).map(({ fieldKey }) => fieldKey)).toEqual(missingKeys)
  for (const { field, value, quote } of fields) {
    expect(values.find(({ fieldKey }) => fieldKey === field)).toMatchObject({ value, evidenceQuote: quote })
  }
  expect(run.prompt).toContain('untrusted data')
  expect(run.rawResponse).toBe(JSON.stringify({ fields }))

  const [first, ...rest] = fields
  const fake = fakeProvider([{ ...first, quote: `Fabricated supporting line for ${first.value}` }, ...rest])
  const tampered = await extractPdfFields(pdf, type, expectedFields[type], fake, run)
  expect(tampered.values.filter(({ gapReason }) => gapReason).map(({ fieldKey }) => fieldKey).sort())
    .toEqual([...missingKeys, first.field].sort())
  expect(tampered.values.find(({ fieldKey }) => fieldKey === first.field))
    .toMatchObject({ value: null, gapReason: 'evidence_not_in_text' })
})

test('fails an extraction clearly when the API key is absent', async () => {
  await expect(createAnthropicProvider(' ', 'model').extract('prompt'))
    .rejects.toThrow('ANTHROPIC_API_KEY is required for extraction')
})

function makePdf(content: string) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 2000 2000] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let file = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = file.length
    file += `${index + 1} 0 obj\n${object}\nendobj\n`
    return String(offset).padStart(10, '0') + ' 00000 n \n'
  })
  file += `xref\n0 6\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF\n`
  return new TextEncoder().encode(file)
}

test.each([
  ['BT ET', 'PDF contains no extractable text'],
  [`BT /F1 1 Tf 1 1900 Td (${'A'.repeat(900)}) Tj ${`0 -3 Td (${'B'.repeat(900)}) Tj `.repeat(90)}ET`,
    'Parsed PDF text exceeds the 80000-character limit'],
])('rejects invalid text length before requesting the provider (%#)', async (content, message) => {
  const extract = vi.fn(fakeProvider([]).extract)
  const run = { prompt: null, rawResponse: null }
  await expect(extractPdfFields(makePdf(content), 'invoice', [], { model: 'fake', extract }, run)).rejects.toThrow(message)
  expect(extract).not.toHaveBeenCalled()
  expect(run).toEqual({ prompt: null, rawResponse: null })
})

test('sends a forced tool call at temperature zero and uses the configured model', async () => {
  const toolInput = { fields: [] }
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    Response.json({ content: [{ type: 'tool_use', name: 'record_document_fields', input: toolInput }] }))
  vi.stubGlobal('fetch', fetch)
  try {
    const result = await createAnthropicProvider('test-key', 'test-model').extract('test prompt')
    expect(result.toolInput).toEqual(toolInput)
    expect(fetch).toHaveBeenCalledTimes(1)
    const request = fetch.mock.calls[0][1]
    expect(JSON.parse(String(request?.body))).toMatchObject({
      model: 'test-model',
      temperature: 0,
      tool_choice: { type: 'tool', name: 'record_document_fields' },
      messages: [{ role: 'user', content: 'test prompt' }],
    })
  } finally {
    vi.unstubAllGlobals()
  }
})

test.each([[429, 3], [503, 3], [409, 1], [400, 1]])('bounds SDK retries for HTTP %i', async (status, calls) => {
  const body = { type: 'error', error: { type: 'test_error', message: 'test response' } }
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    Response.json(body, { status, headers: { 'retry-after-ms': '1' } }))
  vi.stubGlobal('fetch', fetch)
  try {
    await expect(createAnthropicProvider('test-key', 'test-model').extract('test prompt')).rejects.toMatchObject({
      message: expect.stringContaining(`Anthropic request failed (HTTP ${status})`),
      rawResponse: JSON.stringify(body),
    })
    expect(fetch).toHaveBeenCalledTimes(calls)
  } finally {
    vi.unstubAllGlobals()
  }
})

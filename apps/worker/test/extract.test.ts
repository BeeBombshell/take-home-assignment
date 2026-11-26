import { expect, test, vi } from 'vitest'
import { extractPdfFields } from '../src/extract.js'
import { fakeProvider, fixtureCases, readExpectedFields, readPdf } from './fixture-cases.js'

test.each(fixtureCases)('extracts original strings from $file with no false gaps', async ({ file, type, fields, missingKeys }) => {
  const expectedFields = await readExpectedFields()
  const pdf = await readPdf(file)
  const run = { prompt: null, rawResponse: null }
  const { values } = await extractPdfFields(pdf, type, expectedFields[type], fakeProvider(fields), run)
  expect(values).toHaveLength(expectedFields[type].length)
  expect(new Set(values.map(({ fieldKey }) => fieldKey))).toEqual(new Set(expectedFields[type].map(({ field }) => field)))
  expect(values.filter(({ gapReason }) => gapReason).map(({ fieldKey }) => fieldKey)).toEqual(missingKeys)
  for (const { field_key: field, value, evidence_quote: quote } of fields) {
    expect(values.find(({ fieldKey }) => fieldKey === field)).toMatchObject({ value, evidenceQuote: quote })
  }
  expect(run.prompt).toContain('untrusted data')
  expect(run.rawResponse).toBe(JSON.stringify({ fields }))

  const [first, ...rest] = fields
  const fake = fakeProvider([{ ...first, evidence_quote: `Fabricated supporting line for ${first.value}` }, ...rest])
  const tampered = await extractPdfFields(pdf, type, expectedFields[type], fake, run)
  expect(tampered.values.filter(({ gapReason }) => gapReason).map(({ fieldKey }) => fieldKey).sort())
    .toEqual([...missingKeys, first.field_key].sort())
  expect(tampered.values.find(({ fieldKey }) => fieldKey === first.field_key))
    .toMatchObject({ value: null, gapReason: 'evidence_not_in_text' })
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
  await expect(extractPdfFields(makePdf(content), 'invoice', [], { ...fakeProvider([]), extract }, run)).rejects.toThrow(message)
  expect(extract).not.toHaveBeenCalled()
  expect(run).toEqual({ prompt: null, rawResponse: null })
})

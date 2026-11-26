import { expect, test } from 'vitest'
import { parseExtractionOutput, responseJsonSchema } from '../src/index.js'

test('generates an inline strict schema with all properties required at every object', () => {
  function check(node: unknown) {
    if (node === null || typeof node !== 'object') return
    const schema = node as Record<string, unknown>
    for (const forbidden of ['$schema', '$ref', '$defs', 'definitions', 'default']) {
      expect(Object.hasOwn(schema, forbidden)).toBe(false)
    }
    if (schema.type === 'object') {
      expect(schema.additionalProperties).toBe(false)
      expect(schema.required).toEqual(Object.keys(schema.properties as object))
    }
    for (const nested of Object.values(schema)) check(nested)
  }

  check(responseJsonSchema)
  expect(responseJsonSchema.properties?.fields).toMatchObject({
    items: { properties: {
      field_key: { type: 'string' },
      value: { type: ['string', 'null'] },
      evidence_quote: { type: ['string', 'null'] },
      reason_if_missing: { type: ['string', 'null'] },
    } },
  })
})

test('distinguishes malformed JSON and schema-invalid responses', () => {
  expect(() => parseExtractionOutput({ kind: 'json', text: '{' })).toThrow('malformed extraction JSON')
  for (const fields of [[{ field_key: 'total', value: '$5' }], [{ field_key: 'total', value: 5 }]]) {
    expect(() => parseExtractionOutput({ kind: 'object', value: { fields } })).toThrow('extraction schema at fields.0')
  }
  expect(() => parseExtractionOutput({ kind: 'object', value: { fields: [], extra: '' } })).toThrow('extraction schema at root')
})
